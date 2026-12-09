"use strict";
// Settings > Model settings (sampling-ui.js), reasoning blocks, and the speed line under a
// reply (speed.js) with its warning when decoding falls far below the chat's usual.

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers/page");

const T = { timeout: 15000 };

const field = (h, id) => h.doc.getElementById(id);
async function change(h, id, value) {
  const f = field(h, id);
  f.value = value;
  (f.listeners && f.listeners.change ? f.listeners.change : []).forEach((fn) => fn({ target: f }));
  if (typeof f.dispatchEvent === "function") f.dispatchEvent({ type: "change", target: f });
  await h.settle();
}
const openSettings = async (h) => { h.doc.getElementById("settingsBtn").click(); await h.settle(); };
const stored = (h) => JSON.parse(h.run("localStorage").getItem("llmchat.settings.v1") || "{}");

test("a model's sampling boxes are saved for that model, and only they are sent", T, async () => {
  const h = await load({});
  const name = h.run("model");
  assert.ok(name, "the page has a model");
  await openSettings(h);
  assert.match(field(h, "smpText").textContent, new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  await change(h, "smp_top_p", "0.9");
  await change(h, "smp_top_k", "40.6");
  await change(h, "smp_presence_penalty", "9");
  await change(h, "smp_thinking", "off");
  const mine = JSON.parse(h.run("JSON.stringify(settings.sampling)"))[name];
  assert.deepEqual(mine, { top_p: 0.9, top_k: 41, presence_penalty: 2, thinking: "off" });
  assert.deepEqual(JSON.parse(h.run("JSON.stringify(Sampling.forModel(model))")), { sampling: { top_p: 0.9, top_k: 41, presence_penalty: 2 }, thinking: "off" });
  assert.deepEqual(JSON.parse(h.run("JSON.stringify(Sampling.forModel('another-model'))")), { sampling: {} });

  h.doc.getElementById("settingsDone").click();
  await h.settle();
  await h.send("hello");
  const sent = h.lastStart();
  assert.deepEqual(sent.sampling, { top_p: 0.9, top_k: 41, presence_penalty: 2 });
  assert.equal(sent.thinking, "off");
  assert.equal(sent.model, name);
});

test("an empty box sends nothing, and Use the server's own values clears the model", T, async () => {
  const h = await load({});
  await openSettings(h);
  await h.send("first");
  const first = h.lastStart();
  assert.deepEqual(first.sampling, {});
  assert.equal(first.thinking, undefined);
  await h.done();
  await change(h, "smp_min_p", "0.05");
  assert.equal(h.run("Sampling.forModel(model).sampling.min_p"), 0.05);
  await change(h, "smp_min_p", "");
  assert.equal(h.run("JSON.stringify(settings.sampling)"), "{}");
  await change(h, "smp_min_p", "0.1");
  field(h, "smpReset").click();
  await h.settle();
  assert.equal(h.run("JSON.stringify(settings.sampling)"), "{}");
  assert.equal(field(h, "smp_min_p").value, "");
});

test("reasoning tokens go into a Thinking block that is folded once the answer starts, and is not sent back", T, async () => {
  const h = await load({});
  await h.send("why?");
  const id = h.run("streamId");
  h.cbs.token({ id, text: "Let me think. ", kind: "reasoning" });
  h.cbs.token({ id, text: "Two plus two.", kind: "reasoning" });
  await h.settle();
  await h.sleep(50);
  const det = h.doc.querySelectorAll(".reasoning")[0];
  assert.ok(det, "a Thinking block appears while the model thinks");
  assert.equal(det.open, true);
  assert.equal(det.querySelector(".reasoning-text").textContent, "Let me think. Two plus two.");
  assert.equal(h.run("currentConv().messages[1].content"), "");
  h.cbs.token({ id, text: "It is 4." });
  await h.settle();
  await h.sleep(50);
  assert.equal(h.doc.querySelectorAll(".reasoning")[0].open, false, "folded when the answer begins");
  await h.done();
  const reply = JSON.parse(h.run("JSON.stringify(currentConv().messages[1])"));
  assert.equal(reply.content, "It is 4.");
  assert.equal(reply.reasoning, "Let me think. Two plus two.");
  assert.equal(h.doc.querySelectorAll(".reasoning")[0].open, false);
  // the next request has the answer but not the thinking
  await h.send("again");
  const sent = JSON.stringify(h.lastStart().messages);
  assert.ok(sent.includes("It is 4."));
  assert.ok(!sent.includes("Two plus two"));
});

test("a reply that only thought (cut off) is kept; one with nothing at all is still dropped", T, async () => {
  const h = await load({});
  await h.send("q");
  h.cbs.token({ id: h.run("streamId"), text: "hmm", kind: "reasoning" });
  await h.done();
  assert.equal(h.run("currentConv().messages.length"), 2);
  assert.equal(h.run("currentConv().messages[1].reasoning"), "hmm");
  await h.send("q2");
  await h.done();
  assert.equal(h.run("currentConv().messages.length"), 3, "the empty reply is gone");
});

const withSpeed = (decode, extra) => ({
  role: "assistant", content: "x",
  speed: Object.assign({ decode, prefill: 900, n: 100, promptN: 2000, est: false, model: "m" }, extra),
});

test("the speed line shows prefill and decode; a sharp drop below the chat's usual gets a warning", T, async () => {
  const conv = {
    id: 1, title: "t", createdAt: 1, messages: [
      { role: "user", content: "a" }, withSpeed(50),
      { role: "user", content: "b" }, withSpeed(48),
      { role: "user", content: "c" }, withSpeed(52),
      { role: "user", content: "d" }, withSpeed(3.1),
    ],
  };
  const h = await load({ disk: { conversations: JSON.stringify([conv]) } });
  h.doc.querySelectorAll(".conv-item")[0].click();
  await h.settle();
  const lines = h.doc.querySelectorAll(".speed-meter").map((e) => e.textContent);
  assert.equal(lines.length, 4);
  assert.equal(lines[0], "prefill 900 tok/s, decode 50 tok/s");
  assert.equal(lines[3], "prefill 900 tok/s, decode 3.1 tok/s");
  const warns = h.doc.querySelectorAll(".speed-warn");
  assert.equal(warns.length, 1, "only the slow reply is flagged");
  assert.match(warns[0].textContent, /Decoding slowed to 3\.1 tok\/s \(usually about 5\d\)/);
  assert.match(warns[0].textContent, /spilling into system RAM/);
});

test("no warning without enough earlier replies, for short replies, another model, or a mild change", T, async () => {
  const Speed = require("../speed.js");
  const mk = (...speeds) => speeds.map((s) => Object.assign({ role: "assistant" }, s));
  // one earlier reply only
  let list = mk(withSpeed(50), withSpeed(2));
  assert.equal(Speed.slowdown(list, list[1]), null);
  // a short reply
  list = mk(withSpeed(50), withSpeed(50), withSpeed(2, { n: 10 }));
  assert.equal(Speed.slowdown(list, list[2]), null);
  // earlier replies were by another model
  list = mk(withSpeed(50, { model: "a" }), withSpeed(50, { model: "a" }), withSpeed(2, { model: "b" }));
  assert.equal(Speed.slowdown(list, list[2]), null);
  // 60% of the usual speed is not a slowdown
  list = mk(withSpeed(50), withSpeed(50), withSpeed(30));
  assert.equal(Speed.slowdown(list, list[2]), null);
  // an estimate is compared with estimates only
  list = mk(withSpeed(50), withSpeed(50), withSpeed(2, { est: true }));
  assert.equal(Speed.slowdown(list, list[2]), null);
  // and the real thing is found
  list = mk(withSpeed(50), withSpeed(50), withSpeed(10));
  assert.equal(Speed.slowdown(list, list[2]).usual, 50);
});

test("describe leaves out a prefill of a few tokens, and says 'about' for an estimate", T, async () => {
  const Speed = require("../speed.js");
  assert.equal(Speed.describe({ decode: 41.234, prefill: 800, n: 100, promptN: 5 }), "decode 41.2 tok/s");
  assert.equal(Speed.describe({ decode: 250.4, prefill: 0, n: 100, promptN: 0, est: true }), "decode about 250 tok/s");
  assert.equal(Speed.describe({ decode: 0, prefill: 0 }), "");
  assert.equal(Speed.describe(null), "");
});

test("the done event's speed is stored with the model that made the reply", T, async () => {
  const h = await load({});
  await h.send("hi");
  h.token("ok");
  await h.done(null, { speed: { decode: 40, prefill: 700, n: 60, promptN: 300, est: false } });
  const reply = JSON.parse(h.run("JSON.stringify(currentConv().messages[1])"));
  assert.equal(reply.model, h.run("model"));
  assert.deepEqual(reply.speed, { decode: 40, prefill: 700, n: 60, promptN: 300, est: false, model: h.run("model") });
  assert.equal(h.doc.querySelectorAll(".speed-meter").length, 1);
});
