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

// ---------------- a chat that changes under a Compare, and one that goes wrong ----------------

const wordy = (tag, words) => tag + " " + "word ".repeat(words);
const isSummary = (p) => p.id.startsWith("sum-");
const pickMenu = async (h, bar, label) => {
  await pressIn(h, bar, "Compare");
  h.doc.querySelectorAll(".cmp-menu")[0].querySelectorAll("button").find((b) => b.textContent === label).click();
  await h.settle();
  await h.sleep(20);
};
const REFUSAL = 'HTTP 400: {"error":{"code":400,"message":"request (147919 tokens) exceeds the available context size (147456 tokens), try increasing it","type":"exceed_context_size_error","n_prompt_tokens":147919,"n_ctx":147456}}';
const toastsOf = (h) => h.doc.querySelectorAll(".toast").map((t) => t.textContent).join(" | ");
const messagesOf = (h) => JSON.parse(h.run("JSON.stringify(currentConv().messages)"));
const lastUser = (sent) => sent.messages.filter((x) => x.role === "user").slice(-1)[0];

test("a Compare that needs the chat summarized first still asks the prompt it was pressed for", T, async () => {
  const conv = Object.assign(base(), { messages: [
    m("user", wordy("U1", 900)), m("assistant", "A1", { model: "m1" }),
    m("user", wordy("U2-FINAL-PROMPT", 900)), m("assistant", wordy("A2", 900), { model: "m1" }),
  ] });
  const h = await open(conv, { window: 4000 });
  await pickMenu(h, lastBar(h), "m2");
  const summary = h.log.startChat.filter(isSummary);
  assert.equal(summary.length, 1, "the chat is past 80% of the window, so the older part is summarized first");
  h.cbs.token({ id: summary[0].id, text: "Short notes." });
  h.cbs.done({ id: summary[0].id });
  await h.settle();
  const sent = h.lastStart();
  assert.equal(sent.model, "m2");
  assert.match(lastUser(sent).content, /^U2-FINAL-PROMPT/, "the prompt is in the request");
  assert.equal(sent.messages[sent.messages.length - 1].role, "user", "and it is the last thing in it");
  assert.ok(!JSON.stringify(sent.messages).includes("A2 word"), "without the first answer to it");
  h.token("B2");
  await h.done();
  const kept = messagesOf(h);
  assert.deepEqual(kept.map((x) => x.role), ["user", "assistant", "summary", "user", "assistant", "assistant"]);
  assert.deepEqual([kept[5].alt, kept[5].content], [true, "B2"]);
});

test("a Compare request refused as too long is summarized and asked again with its prompt", T, async () => {
  const conv = Object.assign(base(), { messages: [
    m("user", wordy("U1", 1000)), m("assistant", "A1", { model: "m1" }),
    m("user", "U2-FINAL-PROMPT"), m("assistant", "A2", { model: "m1" }),
  ] });
  const h = await open(conv, { window: 147456 });
  await pickMenu(h, lastBar(h), "m2");
  h.cbs.error({ id: h.run("streamId"), error: REFUSAL });
  await h.settle();
  const summary = h.log.startChat.filter(isSummary);
  assert.equal(summary.length, 1);
  h.cbs.token({ id: summary[0].id, text: "Notes on the first." });
  h.cbs.done({ id: summary[0].id });
  await h.settle();
  const again = h.lastStart();
  assert.equal(again.model, "m2");
  assert.equal(lastUser(again).content, "U2-FINAL-PROMPT", "the prompt is in the request that is made again");
  assert.equal(again.messages[again.messages.length - 1].role, "user");
  assert.match(again.messages[0].content, /Notes on the first\./);
  h.token("B2");
  await h.done();
  assert.equal(h.run("currentConv().messages.filter((x) => x.alt).map((x) => x.content).join()"), "B2");
});

// A Compare that loads a model first takes minutes, and the page is not locked meanwhile.
async function loading(extra) {
  const other = { id: 2, title: "other chat", createdAt: 2, model: "m1", messages: [m("user", "b question"), m("assistant", "B-ANSWER", { model: "m1" })] };
  const h = await load({ server: SERVER, disk: { conversations: JSON.stringify([base(), other]) } });
  h.doc.querySelectorAll(".conv-item")[0].click();
  await h.settle();
  h.run(`window.Launchers = { list: async () => [{ id: "inkling", name: "Inkling", loaded: false }],
    switchTo: () => new Promise((r) => { window.release = r; }) };`);
  if (extra) await extra(h);
  await pickMenu(h, lastBar(h), "Inkling (loads it first)");
  return h;
}
const release = async (h) => {
  h.run("models = ['inkling.gguf']; model = 'inkling.gguf'; window.release(true)");
  await h.settle();
  await h.sleep(20);
};

test("a model that finishes loading while another chat is open does not answer into that chat", T, async () => {
  const h = await loading();
  h.doc.querySelectorAll(".conv-item")[1].click();
  await h.settle();
  const before = messagesOf(h);
  await release(h);
  assert.equal(h.log.startChat.length, 0, "nothing is asked");
  assert.deepEqual(messagesOf(h), before, "the chat on screen is as it was");
  assert.equal(h.doc.querySelectorAll(".msg").length, 2, "its two messages, with nothing added");
  assert.equal(h.run("conversations[0].messages.some((x) => x.alt)"), false);
  assert.match(toastsOf(h), /Compare was not run/);
});

test("a model that finishes loading after its chat was deleted asks nothing", T, async () => {
  const h = await loading();
  h.doc.querySelectorAll(".conv-del")[0].click();
  await h.settle();
  await release(h);
  assert.equal(h.log.startChat.length, 0);
  assert.equal(h.run("conversations.length"), 1);
  assert.match(toastsOf(h), /Compare was not run/);
});

test("a message sent while the model loads is not compared with the old prompt when it is ready", T, async () => {
  const h = await loading();
  await h.send("a newer question");
  h.token("a newer answer");
  await h.done();
  const sentBefore = h.log.startChat.length;
  await release(h);
  assert.equal(h.log.startChat.length, sentBefore, "no second request, not for the old prompt either");
  assert.equal(h.run("currentConv().messages.some((x) => x.alt)"), false);
  assert.match(toastsOf(h), /Compare was not run/);

  // and one that is still being answered is not started a second time
  const busy = await loading();
  await busy.send("a newer question");
  const started = busy.log.startChat.length;
  await release(busy);
  assert.equal(busy.log.startChat.length, started);
  assert.equal(busy.run("currentConv().messages.some((x) => x.alt)"), false);
});

test("a model that loads in the chat it was asked for is asked the prompt", T, async () => {
  const h = await loading();
  await release(h);
  assert.equal(h.lastStart().model, "inkling.gguf");
  assert.equal(lastUser(h.lastStart()).content, "second prompt");
});

test("a failed Compare offers Discard only, so that the real answer cannot be replaced by an error", T, async () => {
  const h = await open(base());
  await pickMenu(h, lastBar(h), "m2");
  h.cbs.error({ id: h.run("streamId"), error: "HTTP 500: model crashed" });
  await h.settle();
  assert.deepEqual(buttons(h)[4], ["Discard"]);
  assert.equal(h.run("currentConv().model"), "m1");
  await pressIn(h, lastBar(h), "Discard");
  assert.deepEqual(messagesOf(h).map((x) => x.content), ["first", "A1", "second prompt", "A2"]);

  // an answer that is all reasoning (a thinking model that ran out of room) is no answer either
  const t = await open(base());
  await pickMenu(t, lastBar(t), "m2");
  t.cbs.token({ id: t.run("streamId"), text: "Let me think...", kind: "reasoning" });
  await t.done();
  assert.deepEqual(buttons(t)[4], ["Discard"]);
});

test("a second Compare that fails leaves the first comparison, saved as it was", T, async () => {
  const three = Object.assign({}, SERVER, { models: ["m1", "m2", "m3"] });
  const withAlt = () => Object.assign(base(), { messages: base().messages.concat([m("assistant", "B2 good comparison", { model: "m2", alt: true })]) });
  const alts = (h) => JSON.parse(h.run("JSON.stringify(currentConv().messages.filter((x) => x.alt).map((x) => [x.model, x.content]))"));

  const h = await open(withAlt(), { server: three });
  await pickMenu(h, h.doc.querySelectorAll(".msg-actions")[3], "m3");
  h.cbs.error({ id: h.run("streamId"), error: "HTTP 500: out of memory" });
  await h.settle();
  assert.deepEqual(alts(h), [["m2", "B2 good comparison"]], "the failed one is gone, the earlier one is back");
  assert.match(toastsOf(h), /no answer: HTTP 500: out of memory\. The earlier one is kept/);
  assert.deepEqual(buttons(h)[4].sort(), ["Copy", "Discard", "Keep this one"].sort());
  h.fireWindow("beforeunload");
  assert.ok(JSON.parse(h.files().conversations)[0].messages.some((x) => x.alt && x.content === "B2 good comparison"), "and it is on disk");

  // Stop before the first word of the new one
  const s = await open(withAlt(), { server: three });
  await pickMenu(s, s.doc.querySelectorAll(".msg-actions")[3], "m3");
  assert.deepEqual(alts(s)[0], ["m2", "B2 good comparison"], "the earlier one stays while the new one is being written");
  await s.stop();
  s.cbs.done({ id: s.run("stoppedStreamId"), incomplete: "stopped" });
  await s.settle();
  assert.deepEqual(alts(s), [["m2", "B2 good comparison"]]);

  // one that answers replaces it
  const ok = await open(withAlt(), { server: three });
  await pickMenu(ok, ok.doc.querySelectorAll(".msg-actions")[3], "m3");
  ok.token("C2");
  await ok.done();
  assert.deepEqual(alts(ok), [["m3", "C2"]]);
});

test("a second Compare that is stopped or cut off after it began to write leaves the first comparison", T, async () => {
  const three = Object.assign({}, SERVER, { models: ["m1", "m2", "m3"] });
  const withAlt = () => Object.assign(base(), { messages: base().messages.concat([m("assistant", "B2 good comparison", { model: "m2", alt: true })]) });
  const alts = (h) => JSON.parse(h.run("JSON.stringify(currentConv().messages.filter((x) => x.alt).map((x) => [x.model, x.content]))"));
  const second = async (end) => {
    const h = await open(withAlt(), { server: three });
    await pickMenu(h, h.doc.querySelectorAll(".msg-actions")[3], "m3");
    h.token("partial");
    await end(h);
    return h;
  };

  // the user presses Stop after some text
  const stopped = await second(async (h) => {
    await h.stop();
    h.cbs.done({ id: h.run("stoppedStreamId"), incomplete: "stopped" });
    await h.settle();
  });
  assert.deepEqual(alts(stopped), [["m2", "B2 good comparison"]], "the part of an answer does not replace the whole one");
  assert.match(toastsOf(stopped), /comparison was stopped.*The earlier one is kept/);
  assert.deepEqual(buttons(stopped)[4].sort(), ["Copy", "Discard", "Keep this one"].sort());

  // the connection closes in the middle
  const closed = await second(async (h) => {
    h.cbs.done({ id: h.run("streamId"), incomplete: "closed" });
    await h.settle();
  });
  assert.deepEqual(alts(closed), [["m2", "B2 good comparison"]]);
  assert.match(toastsOf(closed), /connection closed.*The earlier one is kept/);

  // one that ends at its length limit has said what it had to say: it replaces
  const limit = await second(async (h) => {
    h.cbs.done({ id: h.run("streamId"), incomplete: "length" });
    await h.settle();
  });
  assert.deepEqual(alts(limit), [["m3", "partial"]]);

  // with no earlier comparison, a stopped one stays, to be kept or discarded
  const first = await open(base(), { server: three });
  await pickMenu(first, lastBar(first), "m2");
  first.token("partial");
  await first.stop();
  first.cbs.done({ id: first.run("stoppedStreamId"), incomplete: "stopped" });
  await first.settle();
  assert.deepEqual(alts(first), [["m2", "partial"]]);
  assert.deepEqual(buttons(first)[4].sort(), ["Copy", "Discard", "Keep this one"].sort());
});

test("pressing Compare twice quickly leaves no menu, not two", T, async () => {
  const h = await open(base());
  h.run("window.Launchers = { list: () => new Promise((r) => setTimeout(() => r([]), 150)), switchTo: async () => true };");
  const compare = lastBar(h).querySelectorAll("button").find((b) => b.textContent === "Compare");
  compare.click();
  await h.sleep(30);
  compare.click();
  await h.sleep(300);
  assert.equal(h.doc.querySelectorAll(".cmp-menu").length, 0, "the second click closed the menu that was on its way");
  compare.click();
  await h.sleep(300);
  assert.equal(h.doc.querySelectorAll(".cmp-menu").length, 1, "a later click opens one");
});

// ---------------- Another answer: the same model, asked again, both kept ----------------

test("the last reply has Another answer, between Regenerate and Compare; no other reply, and not the other answer", T, async () => {
  const withAlt = () => Object.assign(base(), { messages: base().messages.concat([m("assistant", "B2", { model: "m2", alt: true })]) });
  const h = await open(base());
  const all = buttons(h);
  assert.deepEqual(all[3].filter((b) => ["Regenerate", "Another answer", "Compare"].includes(b)), ["Regenerate", "Another answer", "Compare"]);
  assert.ok(!all[1].includes("Another answer"), "an older reply has none");
  const h2 = await open(withAlt());
  assert.ok(!buttons(h2)[4].includes("Another answer"), "the other answer has Keep this one and Discard instead");
  assert.ok(buttons(h2)[3].includes("Another answer"), "the first answer keeps it, to ask again");
});

test("Another answer asks the same model the same prompt, without tools, and keeps both", T, async () => {
  const h = await open(base());
  await pressIn(h, lastBar(h), "Another answer");
  const sent = h.lastStart();
  assert.equal(sent.model, "m1", "the model that wrote the reply");
  assert.equal(sent.useTools, false);
  const texts = sent.messages.filter((x) => x.role !== "system").map((x) => x.role + ": " + x.content);
  assert.deepEqual(texts, ["user: first", "assistant: A1", "user: second prompt"], "the prompt, without the first answer to it");
  h.token("A2 again");
  await h.done();
  const msgs = JSON.parse(h.run("JSON.stringify(currentConv().messages)"));
  assert.deepEqual(msgs.map((x) => x.content), ["first", "A1", "second prompt", "A2", "A2 again"]);
  assert.deepEqual([msgs[3].alt, msgs[4].alt, msgs[4].model], [undefined, true, "m1"]);
  assert.deepEqual(buttons(h)[4].slice().sort(), ["Copy", "Discard", "Keep this one"].sort());
  // Keep this one makes it the answer, as with another model.
  await pressIn(h, lastBar(h), "Keep this one");
  assert.deepEqual(JSON.parse(h.run("JSON.stringify(currentConv().messages.map((x) => x.content))")), ["first", "A1", "second prompt", "A2 again"]);
});

test("asking again replaces the earlier other answer once the new one has an answer, and not before", T, async () => {
  const conv = base();
  conv.messages.push(m("assistant", "B2", { model: "m1", alt: true }));
  const h = await open(conv);
  await pressIn(h, h.doc.querySelectorAll(".msg-actions")[3], "Another answer");
  assert.deepEqual(JSON.parse(h.run("JSON.stringify(currentConv().messages.filter((x) => x.alt).map((x) => x.content))")), ["B2", ""], "while it writes, both are there");
  h.token("C2");
  await h.done();
  assert.deepEqual(JSON.parse(h.run("JSON.stringify(currentConv().messages.filter((x) => x.alt).map((x) => x.content))")), ["C2"]);
});

test("a turn that used tools has no Another answer (the other answer would be asked without them)", T, async () => {
  const conv = base();
  conv.messages.splice(3, 1,
    m("assistant", "let me look", { model: "m1", toolCalls: [{ id: "c1", name: "read_file", arguments: "{}" }] }),
    m("tool", "file text", { toolCallId: "c1" }),
    m("assistant", "A2", { model: "m1" }));
  const h = await open(conv);
  const bars = buttons(h);
  assert.ok(bars[bars.length - 1].includes("Regenerate"));
  assert.ok(!bars[bars.length - 1].includes("Another answer"));
  assert.ok(bars[bars.length - 1].includes("Compare"), "Compare is as it was");
});

test("Another answer pressed after the server went away says so and adds nothing (the button was drawn while it was there)", T, async () => {
  const h = await open(base());
  h.run("clearServer()");
  const before = h.run("currentConv().messages.length");
  await pressIn(h, lastBar(h), "Another answer");
  assert.equal(h.generating(), false);
  assert.equal(h.run("currentConv().messages.length"), before, "no empty or failed answer is stored");
  assert.match(toastsOf(h), /Not connected to a server/);
});

test("Another answer asks the models the server offers now, not the ones it offered when the button was drawn", T, async () => {
  const h = await open(base());
  h.run("models = ['m2']; model = 'm2'"); // m1, which wrote the reply, is no longer offered
  await pressIn(h, lastBar(h), "Another answer");
  assert.equal(h.lastStart().model, "m2");
  h.run("models = []; model = ''");
});

test("when the server no longer offers the model that wrote the reply, the one picked is asked, as Regenerate does", T, async () => {
  const h = await open(base(), { server: Object.assign({}, SERVER, { models: ["m2"] }) });
  await pressIn(h, lastBar(h), "Another answer");
  assert.equal(h.lastStart().model, "m2");
});
