"use strict";
// AUTO-COMPRESS: a history past most of the context window goes to the model with its older
// part replaced by a summary the model writes of it. The page is told (chat-compressed) and
// keeps the summary and what it replaced in the chat.

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadMain } = require("./helpers/electron-stub");
const { sleep, waitFor, listen, close, ollamaServer, openaiServer } = require("./helpers/mock-servers");

const main = loadMain();
const comp = main.compress; // historyTokens, compressionSplit, the constants

const filler = (n) => "x".repeat(n);
// A history of n user/assistant exchanges, each about 400 characters (about 100 tokens).
function longHistory(n) {
  const out = [{ role: "system", content: "You are helpful." }];
  for (let i = 0; i < n; i++) {
    out.push({ role: "user", content: "Q" + i + " " + filler(380) });
    out.push({ role: "assistant", content: "A" + i + " " + filler(380) });
  }
  return out;
}

async function runTurn(t, server, backend, payload) {
  await main.ready;
  const port = await listen(server);
  t.after(() => close(server));
  const id = "cmp-" + Math.random().toString(36).slice(2);
  const mine = () => main.sent.filter((e) => e.data && e.data.id === id);
  const count = (channel) => mine().filter((e) => e.channel === channel).length;
  await main.invoke("chat:start", Object.assign({
    id, baseUrl: "http://127.0.0.1:" + port, backend, model: "mock",
    temperature: 0.7, compress: true,
  }, payload));
  await waitFor(() => count("chat-done") + count("chat-error") > 0);
  await sleep(50);
  return {
    text: mine().filter((e) => e.channel === "chat-token").map((e) => e.data.text).join(""),
    done: count("chat-done"),
    errors: mine().filter((e) => e.channel === "chat-error").map((e) => e.data.error),
    compressed: mine().filter((e) => e.channel === "chat-compressed").map((e) => e.data),
    notices: mine().filter((e) => e.channel === "chat-notice").map((e) => e.data.text),
    server,
  };
}

test("historyTokens and compressionSplit: what is old enough to summarize", () => {
  const msgs = longHistory(5); // system + 10 messages
  assert.ok(comp.historyTokens(msgs) > 800);
  const split = comp.compressionSplit(msgs);
  assert.equal(split.from, msgs.length - comp.COMPRESS_KEEP_MESSAGES);
  // The system prompt and the last exchanges are not in the summary request.
  assert.ok(!split.text.includes("You are helpful."));
  assert.ok(!split.text.includes("A9"));
  assert.ok(split.text.includes("Q0"));
  // Roles are marked, so the model knows who said what.
  assert.match(split.text, /^User: Q0/);
  // Nothing old enough: a short history.
  assert.equal(comp.compressionSplit([{ role: "user", content: "hi" }]), null);
  // Tool calls and results are never summarized.
  const withTools = [{ role: "user", content: filler(400) }, { role: "assistant", content: "", tool_calls: [{ id: "c1" }] },
    { role: "tool", tool_call_id: "c1", content: filler(400) }, { role: "user", content: filler(400) },
    { role: "user", content: filler(400) }, { role: "user", content: filler(400) },
    { role: "user", content: filler(400) }, { role: "user", content: filler(400) }];
  const s2 = comp.compressionSplit(withTools);
  assert.ok(!s2.text.includes("tool"));
});

test("a long history is sent with a summary of its older part; the page is told", async (t) => {
  const server = ollamaServer("done");
  const r = await runTurn(t, server, "ollama", {
    messages: longHistory(10), contextLength: 1024, // 1024 * 0.8 = 819 tokens; the history is about 2000
  });
  assert.equal(r.done, 1);
  assert.deepEqual(r.errors, []);
  assert.equal(r.text, "Hello, world");
  assert.equal(r.compressed.length, 1);
  const c = r.compressed[0];
  assert.match(c.note, /^\[Summary of the earlier part of this chat\]/);
  // 21 messages: system + 10 exchanges. The last 6 messages (3 exchanges) are kept; the
  // other 15 (the system prompt and 7 exchanges) are what the summary replaced.
  assert.equal(c.replaced.from, 15);
  assert.equal(c.replaced.to, 21);
  assert.ok(c.replaced.text.includes("Q0"));
  // The summary request: non-streaming, with the prompt and the old messages, no tools.
  const summaryReq = server.bodies.find((b) => b.stream === false);
  assert.ok(summaryReq, "the model was asked for a summary");
  assert.match(summaryReq.messages[summaryReq.messages.length - 1].content, /Write a summary of the conversation/);
  // The chat request that followed: the summary in place of the old part, and the tail whole.
  const chatReq = server.bodies.find((b) => b.stream === true);
  const contents = chatReq.messages.map((m) => (typeof m.content === "string" ? m.content : ""));
  assert.ok(contents.some((c2) => c2.startsWith("[Summary of the earlier part of this chat]")));
  assert.ok(contents.some((c2) => c2.includes("Q9"))); // the kept tail
  assert.ok(!contents.some((c2) => c2.includes("Q0 ")), "the summarized part is gone");
});

test("a short history is not compressed, and compress:false never is", async (t) => {
  const s1 = ollamaServer("done");
  const r1 = await runTurn(t, s1, "ollama", { messages: longHistory(2), contextLength: 1024 });
  assert.equal(r1.compressed.length, 0);
  assert.ok(s1.bodies.every((b) => b.stream !== false), "no summary request");

  const s2 = openaiServer("done");
  const r2 = await runTurn(t, s2, "openai", { messages: longHistory(10), contextLength: 1024, compress: false });
  assert.equal(r2.compressed.length, 0);
  assert.ok(s2.bodies.every((b) => b.stream !== false));
});

test("OpenAI-compatible: the same, over /v1/chat/completions", async (t) => {
  const server = openaiServer("done");
  const r = await runTurn(t, server, "openai", { messages: longHistory(10), contextLength: 1024 });
  assert.equal(r.done, 1);
  assert.equal(r.compressed.length, 1);
  const summaryReq = server.bodies.find((b) => b.stream === false);
  assert.ok(summaryReq);
});

test("a failed summary leaves the request as it is, with a notice", async (t) => {
  const server = ollamaServer("http500");
  const r = await runTurn(t, server, "ollama", { messages: longHistory(10), contextLength: 1024 });
  // The summary request fails (500): a notice, and no compression; the chat request also
  // fails, and the turn ends with its error.
  assert.equal(r.compressed.length, 0);
  assert.ok(r.notices.some((n) => /could not be summarized/.test(n)));
  assert.equal(r.errors.length, 1);
});
