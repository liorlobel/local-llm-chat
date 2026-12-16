"use strict";
// sampling.js (the settings sent with a request, and the speed figures) and how the main
// process streams a reply with them: reasoning pieces, the server's timings, the extra
// settings in the request body, and the retry without them when a server refuses them.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

const S = require("../sampling");
const { loadMain } = require("./helpers/electron-stub");
const { waitFor, listen, close } = require("./helpers/mock-servers");

const T = { timeout: 15000 };
const main = loadMain();

test("cleanSampling keeps only numbers within range, rounds top_k, drops the rest", T, () => {
  assert.deepEqual(S.cleanSampling({ top_p: "0.9", top_k: 40.6, min_p: "", presence_penalty: 5, junk: 1 }), { top_p: 0.9, top_k: 41, presence_penalty: 2 });
  assert.deepEqual(S.cleanSampling({ top_p: -3, min_p: 7, presence_penalty: -9 }), { top_p: 0, min_p: 1, presence_penalty: -2 });
  assert.deepEqual(S.cleanSampling({ top_p: "abc", top_k: null, min_p: true }), {});
  assert.deepEqual(S.cleanSampling(null), {});
  assert.deepEqual(S.cleanSampling("x"), {});
});

test("thinkingOf: on and off are answers, anything else leaves it to the model", T, () => {
  assert.equal(S.thinkingOf("on"), true);
  assert.equal(S.thinkingOf("off"), false);
  assert.equal(S.thinkingOf(""), undefined);
  assert.equal(S.thinkingOf("auto"), undefined);
  assert.equal(S.thinkingOf(undefined), undefined);
});

test("speed figures from llama-server timings, from Ollama durations, and from the clock", T, () => {
  assert.deepEqual(S.speedFromTimings({ predicted_per_second: 41.234, predicted_n: 100, prompt_per_second: 812.66, prompt_n: 500 }),
    { decode: 41.2, prefill: 812.7, n: 100, promptN: 500, est: false });
  assert.equal(S.speedFromTimings({}), null);
  assert.equal(S.speedFromTimings(null), null);
  assert.deepEqual(S.speedFromOllama({ eval_count: 100, eval_duration: 2e9, prompt_eval_count: 400, prompt_eval_duration: 1e9 }),
    { decode: 50, prefill: 400, n: 100, promptN: 400, est: false });
  assert.equal(S.speedFromOllama({ done: true }), null);
  assert.deepEqual(S.speedFromClock(60, 1000, 3000), { decode: 30, prefill: 0, n: 60, promptN: 0, est: true });
  assert.equal(S.speedFromClock(10, 1000, 3000), null, "too few tokens to time");
  assert.equal(S.speedFromClock(60, 1000, 1200), null, "too short a time");
});

// A server that answers every POST with what `reply` writes, and records the request bodies.
async function serve(t, reply) {
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.method !== "POST") { res.writeHead(404); res.end(); return; }
    server.bodies.push(JSON.parse(body));
    await reply(res, server.bodies.length, JSON.parse(body));
  });
  server.bodies = [];
  const port = await listen(server);
  t.after(() => close(server));
  server.url = "http://127.0.0.1:" + port;
  return server;
}

const sse = (res, ...chunks) => {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const c of chunks) res.write("data: " + JSON.stringify(c) + "\n\n");
  res.end("data: [DONE]\n\n");
};
const delta = (d, extra) => Object.assign({ choices: [{ index: 0, delta: d }] }, extra);

async function chat(server, backend, extra) {
  await main.ready;
  const id = "smp-" + Math.random().toString(36).slice(2);
  const mine = () => main.sent.filter((e) => e.data && e.data.id === id);
  await main.invoke("chat:start", Object.assign({
    id, baseUrl: server.url, backend, model: "m", temperature: 0.5, messages: [{ role: "user", content: "hi" }],
  }, extra));
  await waitFor(() => mine().some((e) => e.channel === "chat-done" || e.channel === "chat-error"));
  return {
    events: mine(),
    done: (mine().find((e) => e.channel === "chat-done") || {}).data,
    error: (mine().find((e) => e.channel === "chat-error") || {}).data,
    notices: mine().filter((e) => e.channel === "chat-notice").map((e) => e.data.text),
  };
}

test("llama-server: reasoning_content comes as reasoning pieces, the answer as plain ones, and the timings as speed", T, async (t) => {
  const server = await serve(t, (res) => sse(res,
    delta({ reasoning_content: "Let me " }), delta({ reasoning_content: "think." }),
    delta({ content: "Four." }),
    delta({}, { timings: { prompt_n: 500, prompt_per_second: 812.66, predicted_n: 100, predicted_per_second: 41.234 } })));
  const r = await chat(server, "openai");
  assert.equal(r.error, undefined);
  const tokens = r.events.filter((e) => e.channel === "chat-token").map((e) => [e.data.kind || "", e.data.text]);
  assert.deepEqual(tokens, [["reasoning", "Let me "], ["reasoning", "think."], ["", "Four."]]);
  assert.deepEqual(r.done.speed, { decode: 41.2, prefill: 812.7, n: 100, promptN: 500, est: false });
});

test("vLLM-style 'reasoning' pieces are also reasoning", T, async (t) => {
  const server = await serve(t, (res) => sse(res, delta({ reasoning: "hmm" }), delta({ content: "ok" })));
  const r = await chat(server, "openai");
  assert.deepEqual(r.events.filter((e) => e.channel === "chat-token").map((e) => [e.data.kind || "", e.data.text]), [["reasoning", "hmm"], ["", "ok"]]);
});

test("nothing extra is sent unless the user set it; set values and thinking go in the body", T, async (t) => {
  const server = await serve(t, (res) => sse(res, delta({ content: "ok" })));
  await chat(server, "openai");
  const plain = server.bodies[0];
  for (const k of ["top_p", "top_k", "min_p", "presence_penalty", "chat_template_kwargs", "think"]) assert.ok(!(k in plain), k + " not sent");

  await chat(server, "openai", { sampling: { top_p: 0.9, top_k: 40, min_p: 0, presence_penalty: 1.5, bogus: 1 }, thinking: "off" });
  const set = server.bodies[1];
  assert.equal(set.top_p, 0.9);
  assert.equal(set.top_k, 40);
  assert.equal(set.min_p, 0);
  assert.equal(set.presence_penalty, 1.5);
  assert.ok(!("bogus" in set));
  assert.deepEqual(set.chat_template_kwargs, { enable_thinking: false });
  assert.equal(set.temperature, 0.5);
});

test("a server that refuses the extra settings gets the request again without them, and the user is told", T, async (t) => {
  const server = await serve(t, (res, n) => {
    if (n === 1) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: { message: "Unrecognized request argument supplied: top_k" } })); return; }
    sse(res, delta({ content: "fine" }));
  });
  const r = await chat(server, "openai", { sampling: { top_k: 40 }, thinking: "on" });
  assert.equal(r.error, undefined);
  assert.equal(server.bodies.length, 2);
  assert.equal(server.bodies[0].top_k, 40);
  assert.ok(!("top_k" in server.bodies[1]) && !("chat_template_kwargs" in server.bodies[1]));
  assert.match(r.notices.join("|"), /did not accept the sampling or thinking settings/);
  assert.equal(r.events.filter((e) => e.channel === "chat-token").map((e) => e.data.text).join(""), "fine");
});

const THOUGHT = [
  { role: "user", content: "why?" },
  { role: "assistant", content: "It is 4.", reasoning_content: "Two plus two." },
  { role: "user", content: "again" },
];
const refuse = (res, message) => { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: { message } })); };

test("a server that refuses earlier reasoning gets the request again without it, and keeps the user's settings", T, async (t) => {
  const server = await serve(t, (res, n) => (n === 1
    ? refuse(res, "messages[1].reasoning_content: Extra inputs are not permitted")
    : sse(res, delta({ content: "fine" }))));
  const r = await chat(server, "openai", { messages: THOUGHT, sampling: { top_k: 40 } });
  assert.equal(r.error, undefined);
  assert.equal(server.bodies.length, 2);
  assert.deepEqual(server.bodies[0].messages, THOUGHT);
  assert.deepEqual(server.bodies[1].messages[1], { role: "assistant", content: "It is 4." });
  assert.equal(server.bodies[1].top_k, 40);
  assert.deepEqual(r.notices, []);
});

test("a server that refuses the token count, the reasoning and the settings, one at a time, still answers", T, async (t) => {
  const no = ["Unknown field: stream_options", "Unknown field: reasoning_content", "Unknown field: top_k"];
  const server = await serve(t, (res, n) => (n <= 3 ? refuse(res, no[n - 1]) : sse(res, delta({ content: "fine" }))));
  const r = await chat(server, "openai", { messages: THOUGHT, sampling: { top_k: 40 } });
  assert.equal(r.error, undefined);
  assert.equal(server.bodies.length, 4);
});

test("a 400 that names reasoning is an error when the request carried none", T, async (t) => {
  const server = await serve(t, (res) => refuse(res, "reasoning is broken"));
  const r = await chat(server, "openai");
  assert.match(r.error.message || r.error.error || JSON.stringify(r.error), /reasoning is broken/);
  assert.equal(server.bodies.length, 1);
});

test("an unrelated 400 is still an error, and is not retried without the settings", T, async (t) => {
  const server = await serve(t, (res) => { res.writeHead(400); res.end("model not found"); });
  const r = await chat(server, "openai", { sampling: { top_p: 0.5 } });
  assert.match(r.error.error, /HTTP 400: model not found/);
  assert.equal(server.bodies.length, 1);
});

test("Ollama: message.thinking is reasoning, settings go in options and think, durations become speed", T, async (t) => {
  const server = await serve(t, (res) => {
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    res.write(JSON.stringify({ message: { role: "assistant", thinking: "plan" }, done: false }) + "\n");
    res.write(JSON.stringify({ message: { role: "assistant", content: "answer" }, done: false }) + "\n");
    res.end(JSON.stringify({ message: { role: "assistant", content: "" }, done: true, done_reason: "stop",
      eval_count: 100, eval_duration: 2e9, prompt_eval_count: 400, prompt_eval_duration: 1e9 }) + "\n");
  });
  const r = await chat(server, "ollama", { sampling: { top_p: 0.8, min_p: 0.05 }, thinking: "off" });
  assert.equal(r.error, undefined);
  assert.deepEqual(r.events.filter((e) => e.channel === "chat-token").map((e) => [e.data.kind || "", e.data.text]), [["reasoning", "plan"], ["", "answer"]]);
  assert.equal(server.bodies[0].options.top_p, 0.8);
  assert.equal(server.bodies[0].options.min_p, 0.05);
  assert.equal(server.bodies[0].options.temperature, 0.5);
  assert.equal(server.bodies[0].think, false);
  assert.deepEqual(r.done.speed, { decode: 50, prefill: 400, n: 100, promptN: 400, est: false });
});

test("a server with no timings gets a clock-based figure, marked as an estimate", T, async (t) => {
  const server = await serve(t, async (res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: " + JSON.stringify(delta({ content: "a" })) + "\n\n");
    await new Promise((ok) => setTimeout(ok, 800));
    res.write("data: " + JSON.stringify(delta({ content: "b" })) + "\n\n");
    res.write("data: " + JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 80 } }) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  const r = await chat(server, "openai");
  assert.equal(r.done.speed.est, true);
  assert.equal(r.done.speed.n, 80);
  assert.ok(r.done.speed.decode > 20 && r.done.speed.decode < 200, "about 80 tokens over 0.8 s: " + r.done.speed.decode);
});

test("no clock-based speed for a reply too short to time", T, async (t) => {
  const server = await serve(t, (res) => sse(res, delta({ content: "hi" }), { choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } }));
  const r = await chat(server, "openai");
  assert.equal(r.done.speed, undefined);
});
