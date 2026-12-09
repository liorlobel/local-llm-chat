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

  const doneEvents = mine().filter((e) => e.channel === "chat-done").map((e) => e.data);
  return {
    text: mine().filter((e) => e.channel === "chat-token").map((e) => e.data.text).join(""),
    done: count("chat-done"),
    errors: mine().filter((e) => e.channel === "chat-error").map((e) => e.data.error),
    // TOKENS: what chat-done carried as usage (undefined when the server said nothing).
    tokens: doneEvents.length ? doneEvents[doneEvents.length - 1].usage : undefined,
  };
}

test("Ollama: stream ending with done:true sends chat-done", async (t) => {
  assert.deepEqual(await runTurn(t, ollamaServer("done"), "ollama"),
    { text: "Hello, world", done: 1, errors: [], tokens: { prompt: 42, completion: 7 } });
});

test("Ollama: connection closing without done:true sends chat-done", async (t) => {
  // The truncated stream never sent its done object, so no counts came with it.
  assert.deepEqual(await runTurn(t, ollamaServer("truncated"), "ollama"),
    { text: "Hello, world", done: 1, errors: [], tokens: undefined });
});

test("OpenAI-compatible: stream ending with [DONE] sends chat-done", async (t) => {
  assert.deepEqual(await runTurn(t, openaiServer("done"), "openai"),
    { text: "Hello, world", done: 1, errors: [], tokens: { prompt: 42, completion: 7 } });
});

test("OpenAI-compatible: stream closing without [DONE] sends chat-done", async (t) => {
  assert.deepEqual(await runTurn(t, openaiServer("nodone"), "openai"),
    { text: "Hello, world", done: 1, errors: [], tokens: { prompt: 42, completion: 7 } });
});

test("HTTP error sends chat-error and no chat-done", async (t) => {
  const r = await runTurn(t, ollamaServer("http500"), "ollama");
  assert.equal(r.done, 0);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /^HTTP 500: /);
  assert.match(r.errors[0], /model failed to load/);
});

// TOKENS: the counts the server reported go to the page with chat-done as usage.
test("Ollama: prompt_eval_count and eval_count reach chat-done as usage", async (t) => {
  const r = await runTurn(t, ollamaServer("done"), "ollama");
  assert.deepEqual(r.tokens, { prompt: 42, completion: 7 });
});

test("OpenAI: the usage chunk reaches chat-done as usage", async (t) => {
  const r = await runTurn(t, openaiServer("done"), "openai");
  assert.deepEqual(r.tokens, { prompt: 42, completion: 7 });
});

// The mock's usage chunk comes even when the stream ends without [DONE]; a server that
// says nothing about tokens at all sends chat-done without usage (the reply shows no meter).
test("a stream ending without [DONE] still carries the usage it was sent", async (t) => {
  const r = await runTurn(t, openaiServer("nodone"), "openai");
  assert.equal(r.done, 1);
  assert.deepEqual(r.tokens, { prompt: 42, completion: 7 });
});

test("Stop (chat:stop) ends the turn with chat-done and keeps the partial text", async (t) => {
  const r = await runTurn(t, ollamaServer("slow"), "ollama", { stopAfterMs: 120 });
  assert.equal(r.done, 1);
  assert.deepEqual(r.errors, []);
  assert.ok(r.text.startsWith("Hello"), "partial text should have arrived before the stop");
  assert.ok(r.text.length < 200 * 5, "stream should have been cut short");
});
