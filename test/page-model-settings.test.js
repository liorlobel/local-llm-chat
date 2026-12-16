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

test("reasoning tokens go into a Thinking block that is folded once the answer starts, and is sent back with the answer", T, async () => {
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
  // the next request has the answer and, in a field of its own, the thinking
  await h.send("again");
  const sent = h.lastStart().messages.filter((x) => x.role === "assistant");
  assert.equal(JSON.stringify(sent), JSON.stringify([{ role: "assistant", content: "It is 4.", reasoning_content: "Let me think. Two plus two." }]));
});

const thoughtChat = (more) => ({
  disk: { conversations: JSON.stringify([{ id: 1, title: "t", createdAt: 1, messages: [
    { role: "user", content: "why?" }, { role: "assistant", content: "It is 4.", reasoning: "Two plus two." }, ...(more || []),
  ] }]) },
});
const requestOf = (h) => JSON.parse(h.run("JSON.stringify(buildApiMessages(currentConv(), currentConv().messages.length, false))"));
async function openFirst(opts) {
  const h = await load(opts);
  h.doc.querySelectorAll(".conv-item")[0].click();
  await h.settle();
  return h;
}

test("Ollama is not sent the thinking", T, async () => {
  const h = await openFirst(Object.assign(thoughtChat(), { server: { baseUrl: "http://127.0.0.1:11434", backend: "ollama", models: ["m1"] } }));
  assert.ok(!JSON.stringify(requestOf(h)).includes("Two plus two."));
});

test("two replies in a row are joined with the thinking of both", T, async () => {
  const h = await openFirst(thoughtChat([{ role: "assistant", content: "Surely.", reasoning: "Checked again." }]));
  const replies = requestOf(h).filter((x) => x.role === "assistant");
  assert.deepEqual(replies, [{ role: "assistant", content: "It is 4.\n\nSurely.", reasoning_content: "Two plus two.\n\nChecked again." }]);
});

test("the context meter counts the thinking that a request carries", T, async () => {
  const tokens = async (reasoning) => {
    const opts = { disk: { conversations: JSON.stringify([{ id: 1, title: "t", createdAt: 1, messages: [
      { role: "user", content: "why?" }, { role: "assistant", content: "It is 4.", reasoning }] }]) } };
    const h = await openFirst(opts);
    const [, n, k] = /~([\d.]+)(k?)/.exec(h.doc.getElementById("ctxMeter").textContent);
    return Number(n) * (k ? 1000 : 1);
  };
  const without = await tokens("");
  const withIt = await tokens("thinking about it ".repeat(50));
  assert.ok(withIt > without + 100, withIt + " against " + without);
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

// ---------- full browser storage (F132) ----------

const fillStorage = (h) => {
  h.run("localStorage").setItem = () => { throw Object.assign(new Error("QuotaExceededError"), { name: "QuotaExceededError" }); };
};
const toastOf = (h) => (h.doc.querySelector(".toast") ? h.doc.querySelector(".toast").textContent : "");

test("with the browser storage full, Settings still closes and says why", T, async () => {
  const h = await load({});
  await openSettings(h);
  fillStorage(h);
  field(h, "setSystem").value = "x".repeat(5000);
  field(h, "settingsDone").click();
  assert.ok(field(h, "settingsOverlay").classList.contains("hidden"), "the dialog closes");
  assert.match(toastOf(h), /storage is full/i);
  assert.equal(h.run("settings.system.length"), 5000, "what was typed is kept for this session");
  await openSettings(h);
  await h.escape();
  assert.ok(field(h, "settingsOverlay").classList.contains("hidden"), "Esc closes it too");
});

test("with the browser storage full, picking another model still applies to the chat", T, async () => {
  const h = await load({ server: { baseUrl: "http://127.0.0.1:8080", backend: "openai", models: ["m1", "m2"] } });
  await h.send("hi");
  await h.done();
  fillStorage(h);
  await change(h, "modelSelect", "m2");
  assert.equal(h.run("model"), "m2");
  assert.equal(h.run("currentConv().model"), "m2", "the chat's own model follows the pick");
  await h.send("again");
  assert.equal(h.lastStart().model, "m2");
  // The theme button is a write to the same storage.
  field(h, "themeBtn").click();
  assert.equal(h.doc.documentElement.getAttribute("data-theme"), "light");
});

// ---------- the start-up scan must not undo a server chosen meanwhile (F178) ----------

test("a server connected from Settings while the first scan is still running is not replaced by its result", T, async () => {
  const h = await load({});
  const mine = { baseUrl: "http://127.0.0.1:9090", backend: "openai", models: ["custom"] };
  const other = { baseUrl: "http://127.0.0.1:11434", backend: "ollama", models: ["llama3:8b"] };
  h.run("window.api.detect = () => new Promise((r) => { window.finishDetect = r; });");
  h.run("window.api.probe = async () => (" + JSON.stringify(mine) + ")");
  h.run("boot()");
  await h.settle();
  await openSettings(h);
  field(h, "setServerUrl").value = mine.baseUrl;
  field(h, "connectBtn").click();
  await h.settle();
  assert.equal(h.run("server.baseUrl"), mine.baseUrl);
  h.run("window.finishDetect(" + JSON.stringify(other) + ")");
  await h.settle();
  assert.equal(h.run("server.baseUrl"), mine.baseUrl, "the scan's answer came too late");
  assert.deepEqual(JSON.parse(h.run("JSON.stringify(models)")), ["custom"]);
  // With nothing connected meanwhile, the scan's answer is used as before.
  const plain = await load({});
  plain.run("window.api.detect = async () => (" + JSON.stringify(other) + ")");
  plain.run("boot()");
  await plain.settle();
  assert.equal(plain.run("server.baseUrl"), other.baseUrl);
});

// ---------- the boxes follow the picked model (F016) ----------

test("the model settings follow the picked model whichever way it changes while Settings is open", T, async () => {
  const h = await load({ server: { baseUrl: "http://127.0.0.1:8080", backend: "openai", models: ["m1", "m2"] } });
  await openSettings(h);
  assert.match(field(h, "smpText").textContent, /For m1 /);
  await change(h, "smp_top_p", "0.9");
  // Connect, Auto-detect, or a model loaded from the Models menu: another server, other models.
  h.run("setServer({ baseUrl: 'http://127.0.0.1:9090', backend: 'openai', models: ['x1', 'x2'] })");
  assert.match(field(h, "smpText").textContent, /For x1 /);
  assert.equal(field(h, "smp_top_p").value, "", "x1 has no values of its own");
  // The drop-down at the top.
  await change(h, "modelSelect", "x2");
  assert.match(field(h, "smpText").textContent, /For x2 /);
  await change(h, "smp_top_k", "20");
  assert.deepEqual(JSON.parse(h.run("JSON.stringify(settings.sampling)")), { m1: { top_p: 0.9 }, x2: { top_k: 20 } }, "each edit went to the model the boxes showed");
  // The server goes away: the boxes are asked to follow that too (the pick itself stays as it was).
  h.run("window.refreshes = 0; window.refreshSampling = ((f) => () => { window.refreshes++; f(); })(window.refreshSampling)");
  h.run("clearServer()");
  assert.equal(h.run("window.refreshes"), 1);
  assert.match(field(h, "smpText").textContent, /For x2 /);
  // And comes back with the model the first one had: its values are in the boxes again.
  h.run("setServer({ baseUrl: 'http://127.0.0.1:8080', backend: 'openai', models: ['m1'] })");
  assert.match(field(h, "smpText").textContent, /For m1 /);
  assert.equal(field(h, "smp_top_p").value, "0.9");
});

// ---------- Connect that finds nothing (F241) ----------

test("when Connect finds nothing, it says that an address which redirects is not followed", T, async () => {
  const h = await load({});
  h.run("window.api.probe = async () => null");
  await openSettings(h);
  field(h, "setServerUrl").value = "http://example.test:8080";
  field(h, "connectBtn").click();
  await h.settle();
  assert.match(h.doc.getElementById("statusText").textContent, /Could not connect to http:\/\/example\.test:8080/);
  assert.match(toastOf(h), /redirect/i);
  assert.match(toastOf(h), /address it (leads|points) to/i);
  assert.equal(h.run("server.baseUrl"), "http://127.0.0.1:8080", "the server that was connected stays");
});

test("a server that was cleared while the first scan was still running does not come back with the scan's answer", T, async () => {
  const h = await load({});
  assert.ok(h.run("server"), "a server was found at start");
  h.run("window.api.detect = () => new Promise((r) => { window.finishDetect = r; });");
  h.run("boot()");
  await h.settle();
  h.run("clearServer()"); // the model it served was unloaded from here while the scan ran
  h.run("window.finishDetect({ baseUrl: 'http://127.0.0.1:8080', backend: 'openai', models: ['m1'] })");
  await h.settle();
  assert.equal(h.run("server"), null, "the scan's answer came too late");
  assert.equal(h.doc.getElementById("statusText").textContent, "No server");
});
