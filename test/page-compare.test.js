"use strict";
// Compare (compare-ui.js): the same prompt to another model, one after the other. The answer is
// kept beside the first (alt), marked with its model, and never sent with later requests.

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers/page");

const T = { timeout: 15000 };
const m = (role, content, extra) => Object.assign({ role, content }, extra);
const SERVER = { baseUrl: "http://127.0.0.1:8080", backend: "openai", models: ["m1", "m2"] };

const base = () => ({
  id: 1, title: "t", createdAt: 1, model: "m1", messages: [m("user", "first"), m("assistant", "A1", { model: "m1" }), m("user", "second prompt"), m("assistant", "A2", { model: "m1" })],
});

async function open(conv, opts) {
  const h = await load(Object.assign({ server: SERVER, disk: { conversations: JSON.stringify([conv]) } }, opts));
  h.doc.querySelectorAll(".conv-item")[0].click();
  await h.settle();
  return h;
}
const buttons = (h) => h.doc.querySelectorAll(".msg-actions").map((bar) => bar.querySelectorAll("button").map((b) => b.textContent));
const pressIn = async (h, bar, label) => {
  bar.querySelectorAll("button").find((b) => b.textContent === label).click();
  await h.settle();
  await h.sleep(20);
};
const lastBar = (h) => { const bars = h.doc.querySelectorAll(".msg-actions"); return bars[bars.length - 1]; };

test("only the last reply has a Compare button", T, async () => {
  const h = await open(base());
  const all = buttons(h);
  assert.equal(all.length, 4);
  assert.ok(all[3].includes("Compare") && all[3].includes("Regenerate"));
  assert.ok(!all[1].includes("Compare"));
});

test("Compare lists the server's other models and runs the prompt on the one picked, without tools", T, async () => {
  const h = await open(base());
  await pressIn(h, lastBar(h), "Compare");
  const menu = h.doc.querySelectorAll(".cmp-menu")[0];
  assert.deepEqual(menu.querySelectorAll("button").map((b) => b.textContent), ["m2"], "not the model that wrote the reply");
  menu.querySelectorAll("button")[0].click();
  await h.settle();

  const sent = h.lastStart();
  assert.equal(sent.model, "m2");
  assert.equal(sent.useTools, false);
  const texts = sent.messages.filter((x) => x.role !== "system").map((x) => x.role + ": " + x.content);
  assert.deepEqual(texts, ["user: first", "assistant: A1", "user: second prompt"], "the prompt, without the first answer to it");

  h.token("B2");
  await h.done();
  const msgs = JSON.parse(h.run("JSON.stringify(currentConv().messages)"));
  assert.equal(msgs.length, 5);
  assert.deepEqual([msgs[3].alt, msgs[3].content], [undefined, "A2"]);
  assert.deepEqual([msgs[4].alt, msgs[4].content, msgs[4].model], [true, "B2", "m2"]);
  const labels = h.doc.querySelectorAll(".msg .who").map((e) => e.textContent);
  assert.ok(labels.includes("Assistant (m1)"), labels.join("|"));
  assert.ok(labels.includes("Assistant (m2) - to compare"), labels.join("|"));
});

test("the other answer is not sent with later requests, and Regenerate removes both", T, async () => {
  const conv = base();
  conv.messages.push(m("assistant", "B2", { model: "m2", alt: true }));
  const h = await open(conv);
  assert.deepEqual(buttons(h)[4].sort(), ["Copy", "Discard", "Keep this one"].sort(), "no Regenerate or Compare on the other answer");
  assert.ok(buttons(h)[3].includes("Regenerate"), "the first answer keeps Regenerate");
  await h.send("third");
  const sent = h.lastStart().messages.filter((x) => x.role !== "system").map((x) => x.role + ": " + x.content);
  assert.deepEqual(sent, ["user: first", "assistant: A1", "user: second prompt", "assistant: A2", "user: third"]);
  await h.done();

  const h2 = await open(Object.assign(base(), { messages: base().messages.concat([m("assistant", "B2", { model: "m2", alt: true })]) }));
  await pressIn(h2, h2.doc.querySelectorAll(".msg-actions")[3], "Regenerate");
  assert.equal(h2.run("currentConv().messages.some((x) => x.alt)"), false);
});

test("Keep this one makes the other answer the answer; Discard drops it", T, async () => {
  const withAlt = () => Object.assign(base(), { messages: base().messages.concat([m("assistant", "B2", { model: "m2", alt: true })]) });
  const h = await open(withAlt());
  await pressIn(h, lastBar(h), "Keep this one");
  const kept = JSON.parse(h.run("JSON.stringify(currentConv().messages)"));
  assert.deepEqual(kept.map((x) => x.content), ["first", "A1", "second prompt", "B2"]);
  assert.equal(kept[3].alt, undefined);
  assert.equal(h.run("currentConv().model"), "m2");

  const h2 = await open(withAlt());
  await pressIn(h2, lastBar(h2), "Discard");
  assert.deepEqual(JSON.parse(h2.run("JSON.stringify(currentConv().messages.map((x) => x.content))")), ["first", "A1", "second prompt", "A2"]);
});

test("a second Compare replaces the first comparison for that prompt", T, async () => {
  const conv = base();
  conv.messages.push(m("assistant", "B2", { model: "m2", alt: true }));
  const h = await open(conv, { server: Object.assign({}, SERVER, { models: ["m1", "m2", "m3"] }) });
  await pressIn(h, h.doc.querySelectorAll(".msg-actions")[3], "Compare");
  h.doc.querySelectorAll(".cmp-menu")[0].querySelectorAll("button").find((b) => b.textContent === "m3").click();
  await h.settle();
  h.token("C2");
  await h.done();
  const alts = JSON.parse(h.run("JSON.stringify(currentConv().messages.filter((x) => x.alt).map((x) => [x.model, x.content]))"));
  assert.deepEqual(alts, [["m3", "C2"]]);
});

test("with one model and no launchers there is nothing to compare with, and it says so", T, async () => {
  const h = await open(base(), { server: Object.assign({}, SERVER, { models: ["m1"] }) });
  await pressIn(h, lastBar(h), "Compare");
  assert.equal(h.doc.querySelectorAll(".cmp-menu").length, 0);
  assert.match(h.doc.querySelectorAll(".toast").map((t) => t.textContent).join(" "), /no other model to compare with/);
});

test("a launcher that is not loaded is offered; the model is loaded first, then asked", T, async () => {
  const h = await open(base(), { server: Object.assign({}, SERVER, { models: ["m1"] }) });
  h.run(`window.switched = [];
    window.Launchers = {
      list: async () => [{ id: "qwen4", name: "Qwen4", loaded: true }, { id: "inkling", name: "Inkling-2-Mini", loaded: false }],
      switchTo: async (id) => { window.switched.push(id); models = ["inkling.gguf"]; model = "inkling.gguf"; return true; },
    };`);
  await pressIn(h, lastBar(h), "Compare");
  const items = h.doc.querySelectorAll(".cmp-menu")[0].querySelectorAll("button").map((b) => b.textContent);
  assert.deepEqual(items, ["Inkling-2-Mini (loads it first)"]);
  h.doc.querySelectorAll(".cmp-menu")[0].querySelectorAll("button")[0].click();
  await h.settle();
  await h.sleep(20);
  assert.equal(h.run("window.switched.join()"), "inkling");
  assert.equal(h.lastStart().model, "inkling.gguf");
  h.token("from inkling");
  await h.done();
  assert.equal(h.run("currentConv().messages.filter((x) => x.alt).map((x) => x.model).join()"), "inkling.gguf");
});

test("a load that is cancelled or fails asks nothing", T, async () => {
  const h = await open(base(), { server: Object.assign({}, SERVER, { models: ["m1"] }) });
  h.run(`window.Launchers = { list: async () => [{ id: "inkling", name: "Inkling", loaded: false }], switchTo: async () => false };`);
  const before = h.log.startChat.length;
  await pressIn(h, lastBar(h), "Compare");
  h.doc.querySelectorAll(".cmp-menu")[0].querySelectorAll("button")[0].click();
  await h.settle();
  await h.sleep(20);
  assert.equal(h.log.startChat.length, before);
  assert.equal(h.run("currentConv().messages.some((x) => x.alt)"), false);
});
