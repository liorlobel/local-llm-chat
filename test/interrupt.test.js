"use strict";
// The interrupt: words a user hands a reply that is going on must reach the model on the NEXT
// request the turn makes, and must not be carried into a later chat turn.
//
// The point of these tests is that a request already mid-answer cannot be changed -- the server has
// already been asked. So what is proved here is that the words are in the body of a request made
// AFTER they arrived. That is the whole of what "mildly interrupt" can mean against a streaming
// server, and it is what the feature is for: a tool round or a retry that has not happened yet can
// still be turned aside.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { loadMain } = require("./helpers/electron-stub");
const { sleep, waitFor, listen, close } = require("./helpers/mock-servers");

const main = loadMain();
const T = { timeout: 20000 };

// A server of the test's own making: it records every request body, and answers each one by hand.
async function custom(t, handler) {
  const server = http.createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    let body = null;
    try { body = JSON.parse(text); } catch (e) { /* none */ }
    server.requests.push(body);
    handler(req, res, body, server.requests.length);
  });
  server.requests = [];
  const port = await listen(server);
  t.after(() => close(server));
  // `requests` is handed out directly, so a test reads it without reaching into the server.
  return { server, port, url: "http://127.0.0.1:" + port, requests: server.requests };
}

// The bodies of a chat request: `messages` for ollama, the top level for openai.
function askedMessages(body) {
  if (!body) return [];
  if (Array.isArray(body.messages)) return body.messages;
  return Array.isArray(body.prompt) ? [{ role: "user", content: body.prompt }] : [];
}

// An SSE answer that says one thing and stops, which is what a first request looks like.
function say(res, text) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write("data: " + JSON.stringify({ message: { content: text, role: "assistant" }, done: false }) + "\n\n");
  res.end();
}

// File access turned on, so that the model is offered tools and a tool call makes the turn ask
// again. Without a folder in the list no tool is offered, and a tool call ends the turn instead of
// starting another request -- which is how this test first failed for the wrong reason.
function enableFileTools(root) {
  const file = path.join(main.paths.userData, "file-access.json");
  fs.writeFileSync(file, JSON.stringify({ enabled: true, roots: [root], writable: [], ask: false, askWrite: false }));
}

// The main process never makes a second request of its own: a reply that calls tools ends with
// its calls handed to the page (chat-done.toolCalls), and the page starts the next request
// (FileAccess.continueWithTools in renderer.js). So the request that carries the words is a
// request the page makes, and what is proved here is that the words handed over before the reply
// ended are in the very next request -- which is what the feature is for.
test("words handed over while a reply goes on are in the next request the turn makes", T, async (t) => {
  await main.ready;
  const id = "next-" + Math.random().toString(36).slice(2);
  // The first reply is held open, so that it is going on while the words are handed over; the
  // later ones answer and end, because each of those asks is its own turn.
  const srv = await custom(t, (req, res, body, n) => {
    if (n === 1) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: " + JSON.stringify({ choices: [{ delta: { content: "looking" } }] }) + "\n\n");
      // Deliberately not ended: the reply is still going when the words arrive.
      return;
    }
    say(res, "ok");
  });

  await main.invoke("chat:start", {
    id, baseUrl: srv.url, backend: "openai", model: "mock",
    messages: [{ role: "user", content: "first" }], temperature: 0.7,
  });
  await waitFor(() => srv.requests.length >= 1, 5000);

  // The words are handed over while the reply is going on. It is accepted: the reply is live.
  const ack = await main.invoke("chat:interrupt", id, "use the smaller file instead");
  assert.equal(ack.ok, true, "the words were taken while the reply went on");

  // The held-open reply is ended, as the page's Stop would end it.
  await main.invoke("chat:stop", id);
  await sleep(60);

  // The next request the page makes for this chat, the way continueWithTools does.
  await main.invoke("chat:start", {
    id, baseUrl: srv.url, backend: "openai", model: "mock",
    messages: [{ role: "user", content: "first" }, { role: "assistant", content: "looking" }], temperature: 0.7,
  });
  await sleep(60);

  assert.ok(srv.requests.length >= 2, "the next request was made");
  const second = JSON.stringify(askedMessages(srv.requests[1]));
  assert.match(second, /use the smaller file instead/, "the words are in what the model is asked next");
  assert.match(second, /Interrupted while you were answering/, "and they are marked as an update");

  // And they are owed once: a later request does not carry them again.
  await main.invoke("chat:start", {
    id, baseUrl: srv.url, backend: "openai", model: "mock",
    messages: [{ role: "user", content: "first" }], temperature: 0.7,
  });
  await sleep(60);
  const third = JSON.stringify(askedMessages(srv.requests[2]));
  assert.ok(!/Interrupted while you were answering/.test(third), "the words were taken once, not every turn");
});

test("words are not carried into a chat turn that comes after", T, async (t) => {
  const srv2 = await custom(t, (req, res, body, n) => say(res, "ok"));

  await main.ready;
  const id = "after-" + Math.random().toString(36).slice(2);
  // Hand words over to a chat that is not going on: they are refused, and nothing is owed.
  const refused = await main.invoke("chat:interrupt", id, "too late");
  assert.equal(refused.ok, false, "a reply that is not going on cannot be updated");

  await main.invoke("chat:start", {
    id, baseUrl: srv2.url, backend: "openai", model: "mock",
    messages: [{ role: "user", content: "hi" }], temperature: 0.7,
  });
  await sleep(60);
  const asked = JSON.stringify(askedMessages(srv2.requests[0]));
  assert.ok(!/Interrupted while you were answering/.test(asked), "nothing was owed to this turn");
});

test("nothing written is refused, and a long paste is cut so it cannot fill the context", T, async (t) => {
  await main.ready;
  const id = "edge-" + Math.random().toString(36).slice(2);
  const empty = await main.invoke("chat:interrupt", id, "   ");
  assert.equal(empty.ok, false, "nothing was written to send");

  // A paste far longer than a note needs is cut, so that one message cannot crowd out the
  // conversation. The cut is measured on what the main process keeps, through the next request.
  const held = "y".repeat(6000);
  const srv = await custom(t, (req, res, body, n) => {
    if (n === 1) { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write("data: " + JSON.stringify({ choices: [{ delta: { content: "a" } }] }) + "\n\n"); return; }
    say(res, "ok");
  });
  const id2 = "long-" + Math.random().toString(36).slice(2);
  main.invoke("chat:start", { id: id2, baseUrl: srv.url, backend: "openai", model: "mock", messages: [{ role: "user", content: "first" }], temperature: 0.7 });
  await waitFor(() => srv.requests.length >= 1, 5000);
  const ack = await main.invoke("chat:interrupt", id2, held);
  assert.equal(ack.ok, true, "the paste was taken");
  await main.invoke("chat:stop", id2);
  await sleep(60);
  await main.invoke("chat:start", { id: id2, baseUrl: srv.url, backend: "openai", model: "mock", messages: [{ role: "user", content: "first" }], temperature: 0.7 });
  await sleep(80);
  const body = JSON.stringify(askedMessages(srv.requests[1] || {}));
  const carried = (body.match(/y/g) || []).length;
  assert.ok(carried <= 4010, "the paste was cut, not carried whole: " + carried + " characters");
  assert.match(body, /\.\.\.\]/, "and the cut is marked, so the model knows");
});

test("the interrupt is reported to the page while the reply goes on", T, async (t) => {
  const srv = await custom(t, (req, res, body, n) => {
    // Hold the first request open so that the reply is going on while the words are handed over.
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: " + JSON.stringify({ choices: [{ delta: { content: "thinking" } }] }) + "\n\n");
    // Not ended: the generation is still going.
  });

  await main.ready;
  const id = "live-" + Math.random().toString(36).slice(2);
  const started = main.invoke("chat:start", {
    id, baseUrl: srv.url, backend: "openai", model: "mock",
    messages: [{ role: "user", content: "hi" }], temperature: 0.7,
  });
  await waitFor(() => srv.requests.length >= 1, 5000);

  const before = main.sent.filter((e) => e.channel === "chat-interrupt").length;
  const ack = await main.invoke("chat:interrupt", id, "that is the wrong file");
  assert.equal(ack.ok, true);
  await waitFor(() => main.sent.filter((e) => e.channel === "chat-interrupt").length > before, 5000);

  const ev = main.sent.filter((e) => e.channel === "chat-interrupt").slice(-1)[0];
  assert.equal(ev.data.id, id, "the page is told which reply");
  assert.equal(ev.data.text, "that is the wrong file", "and what was said");

  // End the reply so that the test does not leave a generation going.
  await main.invoke("chat:stop", id);
  await started;
});
