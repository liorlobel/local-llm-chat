"use strict";
// Every chat turn must end with exactly one terminal event (chat-done or chat-error),
// however the stream stops. The renderer stays in its "generating" state until it
// receives one, so a missing event locks the whole UI.

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadMain } = require("./helpers/electron-stub");
const { sleep, waitFor, listen, close, ollamaServer, openaiServer } = require("./helpers/mock-servers");

const main = loadMain();

async function runTurn(t, server, backend, { stopAfterMs } = {}) {
  await main.ready;
  const port = await listen(server);
  t.after(() => close(server));

  const id = "turn-" + Math.random().toString(36).slice(2);
  const mine = () => main.sent.filter((e) => e.data && e.data.id === id);
  const count = (channel) => mine().filter((e) => e.channel === channel).length;

  await main.invoke("chat:start", {
    id, baseUrl: "http://127.0.0.1:" + port, backend, model: "mock",
    messages: [{ role: "user", content: "hi" }], temperature: 0.7,
  });
  if (stopAfterMs) {
    await waitFor(() => count("chat-token") > 0);
    await sleep(stopAfterMs);
    await main.invoke("chat:stop", id);
  }

  await waitFor(() => count("chat-done") + count("chat-error") > 0);
  await sleep(50); // long enough for a duplicate terminal event to show up

  return {
    text: mine().filter((e) => e.channel === "chat-token").map((e) => e.data.text).join(""),
    done: count("chat-done"),
    errors: mine().filter((e) => e.channel === "chat-error").map((e) => e.data.error),
  };
}

test("Ollama: stream ending with done:true sends chat-done", async (t) => {
  assert.deepEqual(await runTurn(t, ollamaServer("done"), "ollama"),
    { text: "Hello, world", done: 1, errors: [] });
});

test("Ollama: connection closing without done:true sends chat-done", async (t) => {
  assert.deepEqual(await runTurn(t, ollamaServer("truncated"), "ollama"),
    { text: "Hello, world", done: 1, errors: [] });
});

test("OpenAI-compatible: stream ending with [DONE] sends chat-done", async (t) => {
  assert.deepEqual(await runTurn(t, openaiServer("done"), "openai"),
    { text: "Hello, world", done: 1, errors: [] });
});

test("OpenAI-compatible: stream closing without [DONE] sends chat-done", async (t) => {
  assert.deepEqual(await runTurn(t, openaiServer("nodone"), "openai"),
    { text: "Hello, world", done: 1, errors: [] });
});

test("HTTP error sends chat-error and no chat-done", async (t) => {
  const r = await runTurn(t, ollamaServer("http500"), "ollama");
  assert.equal(r.done, 0);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /^HTTP 500: /);
  assert.match(r.errors[0], /model failed to load/);
});

test("Stop (chat:stop) ends the turn with chat-done and keeps the partial text", async (t) => {
  const r = await runTurn(t, ollamaServer("slow"), "ollama", { stopAfterMs: 120 });
  assert.equal(r.done, 1);
  assert.deepEqual(r.errors, []);
  assert.ok(r.text.startsWith("Hello"), "partial text should have arrived before the stop");
  assert.ok(r.text.length < 200 * 5, "stream should have been cut short");
});
