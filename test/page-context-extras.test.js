"use strict";
// Pinned messages (sent word for word after a summary) and tool results dropped from the
// context (the model gets a short note; the chat keeps the output).

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers/page");

const T = { timeout: 15000 };
const m = (role, content, extra) => Object.assign({ role, content }, extra);

async function open(conv, opts) {
  const h = await load(Object.assign({ disk: { conversations: JSON.stringify([conv]) } }, opts));
  h.doc.querySelectorAll(".conv-item")[0].click();
  await h.settle();
  return h;
}
const api = (h, tools) => JSON.parse(h.run("JSON.stringify(buildApiMessages(currentConv(), currentConv().messages.length, " + (tools ? "true" : "false") + "))"));
const texts = (list) => list.map((x) => x.role + ": " + (typeof x.content === "string" ? x.content : JSON.stringify(x.content)));

test("after a summary, pinned messages above it are still sent, and the others are not", T, async () => {
  const conv = {
    id: 1, title: "t", createdAt: 1, messages: [
      m("user", "the rules: always answer in French", { pinned: true }),
      m("assistant", "Oui."),
      m("user", "some small talk"),
      m("assistant", "more small talk"),
      m("summary", "They talked about nothing."),
      m("user", "what now?"),
    ],
  };
  const h = await open(conv);
  const sent = texts(api(h));
  assert.match(sent[0], /^system: .*They talked about nothing\./s);
  assert.ok(sent.some((x) => x.includes("the rules: always answer in French")), "the pinned message is sent");
  assert.ok(!sent.some((x) => x.includes("small talk")), "the unpinned older ones are not");
  assert.ok(sent.some((x) => x.includes("what now?")));
  const iPin = sent.findIndex((x) => x.includes("the rules"));
  const iNow = sent.findIndex((x) => x.includes("what now?"));
  assert.ok(iPin <= iNow, "pinned messages come before the newer ones");
});

test("a pinned reply is sent behind a user line, so the first message is the user's", T, async () => {
  const conv = {
    id: 1, title: "t", createdAt: 1, messages: [
      m("user", "q"), m("assistant", "the answer is 42", { pinned: true }), m("summary", "S"), m("user", "next"),
    ],
  };
  const h = await open(conv);
  const sent = api(h);
  assert.equal(sent[0].role, "system");
  assert.equal(sent[1].role, "user");
  assert.match(sent[1].content, /Earlier in this conversation/);
  assert.ok(texts(sent).some((x) => x.startsWith("assistant: the answer is 42")));
});

test("without a summary pins change nothing; a pinned message is not sent twice", T, async () => {
  const conv = { id: 1, title: "t", createdAt: 1, messages: [m("user", "a", { pinned: true }), m("assistant", "b"), m("user", "c")] };
  const h = await open(conv);
  const sent = texts(api(h));
  assert.equal(sent.filter((x) => x.includes("a")).length >= 1, true);
  assert.equal(sent.join("|").split("user: a").length - 1, 1);
});

test("the Pin button pins and unpins, marks the message, and is saved", T, async () => {
  const conv = { id: 1, title: "t", createdAt: 1, messages: [m("user", "hello"), m("assistant", "hi there")] };
  const h = await open(conv);
  const bars = h.doc.querySelectorAll(".msg-actions");
  const pinOf = (bar) => bar.querySelectorAll("button").find((b) => b.textContent === "Pin" || b.textContent === "Unpin");
  const btn = pinOf(bars[0]);
  assert.equal(btn.textContent, "Pin");
  btn.click();
  await h.settle();
  assert.equal(btn.textContent, "Unpin");
  assert.equal(h.run("currentConv().messages[0].pinned"), true);
  assert.ok(h.doc.querySelectorAll(".msg.pinned").length >= 1);
  await h.waitFor(() => h.log.saves.length > 0, "the write");
  assert.equal(JSON.parse(h.log.saves[h.log.saves.length - 1].text)[0].messages[0].pinned, true);
  btn.click();
  await h.settle();
  assert.equal(btn.textContent, "Pin");
  assert.equal(h.run("currentConv().messages[0].pinned"), undefined);
});

const withTool = (extra) => ({
  id: 1, title: "t", createdAt: 1, messages: [
    m("user", "read a.txt"),
    m("assistant", "", { toolCalls: [{ id: "c1", name: "read_file", arguments: JSON.stringify({ path: "C:\\notes\\a.txt" }) }] }),
    m("tool", "A VERY LONG FILE " + "x".repeat(200), Object.assign({ toolCallId: "c1", name: "read_file", ok: true, summary: "Read a.txt" }, extra)),
    m("assistant", "It says x."),
  ],
});
const toolText = (sent) => sent.filter((x) => x.role === "tool").map((x) => x.content).join("|");

test("a dropped tool result is sent as a short note; a kept one in full", T, async () => {
  const kept = await open(withTool({}));
  assert.match(toolText(api(kept, true)), /A VERY LONG FILE x{200}/);
  const dropped = await open(withTool({ dropped: true }));
  const sent = toolText(api(dropped, true));
  assert.doesNotMatch(sent, /VERY LONG/);
  assert.match(sent, /The user removed this output from the conversation to save space/);
});

test("the Drop from context button drops, shows it, saves it, and Use again brings it back", T, async () => {
  const h = await open(withTool({}));
  const find = (label) => h.doc.querySelectorAll(".fa-drop").find((b) => b.textContent === label);
  assert.ok(find("Drop from context"));
  find("Drop from context").click();
  await h.settle();
  assert.equal(h.run("currentConv().messages[2].dropped"), true);
  assert.match(h.doc.querySelectorAll(".fa-sum").map((s) => s.textContent).join("|"), /Read a\.txt - dropped from context/);
  assert.match(toolText(api(h, true)), /removed this output/);
  assert.ok(find("Use again"));
  await h.waitFor(() => h.log.saves.length > 0, "the write");
  find("Use again").click();
  await h.settle();
  assert.equal(h.run("currentConv().messages[2].dropped"), undefined);
  assert.match(toolText(api(h, true)), /VERY LONG/);
});

test("the context meter counts a dropped result as the short note", T, async () => {
  // The meter counts what buildApiMessages would send, so a dropped result is counted as the note.
  const h = await open(withTool({}));
  const big = api(h, true);
  h.run("currentConv().messages[2].dropped = true");
  const small = api(h, true);
  assert.ok(JSON.stringify(small).length < JSON.stringify(big).length);
});

// ---------- editing a message keeps its images and files ----------

const IMG = { url: "data:image/png;base64,AAAA", name: "a.png" };
const FILE = { name: "r.docx", path: "C:/att/r.docx", file: true };
const editConv = () => ({ id: 1, title: "t", createdAt: 1, messages: [m("user", "describe this", { images: [IMG], files: [FILE] }), m("assistant", "A cat.")] });
const editFirst = async (h, text, untick) => {
  const bar = h.doc.querySelectorAll(".msg-actions")[0];
  bar.querySelectorAll("button").find((b) => b.textContent === "Edit").click();
  await h.settle();
  h.doc.querySelectorAll(".edit-box textarea")[0].value = text;
  if (untick) h.doc.querySelectorAll(".edit-keep input")[0].checked = false;
  h.doc.querySelectorAll(".edit-actions button").find((b) => b.textContent === "Save and resend").click();
  await h.settle();
};

test("Save and resend keeps the message's images and files; the box can be unticked to drop them", T, async () => {
  const h = await open(editConv());
  assert.equal(h.doc.querySelectorAll(".msg-actions").length, 2);
  await editFirst(h, "describe this better", false);
  const first = JSON.parse(h.run("JSON.stringify(currentConv().messages[0])"));
  assert.equal(first.content, "describe this better");
  assert.deepEqual(first.images, [IMG]);
  assert.deepEqual(first.files, [FILE]);
  const sent = h.lastStart().messages.filter((x) => x.role === "user")[0];
  assert.ok(Array.isArray(sent.content) && sent.content.some((p) => p.type === "image_url" && p.image_url.url === IMG.url), "the image goes with the new request");
  assert.match(JSON.stringify(sent), /Attached file: C:\/att\/r\.docx/);

  const h2 = await open(editConv());
  await editFirst(h2, "just text", true);
  const again = JSON.parse(h2.run("JSON.stringify(currentConv().messages[0])"));
  assert.equal(again.images, undefined);
  assert.equal(again.files, undefined);
});

test("a message with no images has no 'keep' box", T, async () => {
  const h = await open({ id: 1, title: "t", createdAt: 1, messages: [m("user", "plain"), m("assistant", "ok")] });
  h.doc.querySelectorAll(".msg-actions")[0].querySelectorAll("button").find((b) => b.textContent === "Edit").click();
  await h.settle();
  assert.equal(h.doc.querySelectorAll(".edit-keep").length, 0);
});
