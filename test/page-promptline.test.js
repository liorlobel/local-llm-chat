"use strict";
// The prompt line: the Up/Down arrows walk back through the sent messages (like a shell),
// and a few suggested prompts appear over the message box a moment after a reply finishes
// (built from the chat itself, no model call).

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers/page");
const { makeEvent } = require("./helpers/fakedom");

const T = { timeout: 15000 };
const m = (role, content, extra) => Object.assign({ role, content }, extra);
const input = (h) => h.doc.getElementById("input");
const key = async (h, k, extra) => { input(h).dispatchEvent(makeEvent("keydown", Object.assign({ key: k }, extra))); await h.settle(); };
const chips = (h) => h.doc.querySelectorAll(".next-prompt").map((c) => c.textContent);

// A chat with the given messages, opened.
async function open(messages, opts) {
  const conv = { id: 1, title: "t", createdAt: 1, messages };
  const h = await load(Object.assign({ disk: { conversations: JSON.stringify([conv]) } }, opts));
  h.doc.querySelectorAll(".conv-item")[0].click();
  await h.settle();
  return h;
}

// ---------- prompt history: the arrows ----------

test("Up walks back through the sent messages, newest first; Down walks forward", T, async () => {
  const h = await open([m("user", "first question"), m("assistant", "first answer"), m("user", "second question"), m("assistant", "second answer")]);
  await key(h, "ArrowUp");
  assert.equal(input(h).value, "second question");
  await key(h, "ArrowUp");
  assert.equal(input(h).value, "first question");
  await key(h, "ArrowUp"); // at the top: stays, and says so
  assert.equal(input(h).value, "first question");
  assert.match(h.doc.querySelector(".toast").textContent, /oldest/i);
  await key(h, "ArrowDown");
  assert.equal(input(h).value, "second question");
  await key(h, "ArrowDown"); // past the newest: back to an empty box
  assert.equal(input(h).value, "");
});

test("a half-typed prompt is kept while walking, and comes back at the end", T, async () => {
  const h = await open([m("user", "hello"), m("assistant", "hi there")]);
  input(h).value = "half typed";
  // The box holds typed text, so the arrows do not walk (the guard keeps what you type).
  await key(h, "ArrowUp");
  assert.equal(input(h).value, "half typed", "typed text is not replaced by the history");
  input(h).value = "";
  await key(h, "ArrowUp");
  assert.equal(input(h).value, "hello");
  await key(h, "ArrowDown");
  assert.equal(input(h).value, "", "past the newest the box is empty again");
  // Typing over a recalled message starts a fresh prompt: the next Up is the newest again.
  input(h).value = "";
  await key(h, "ArrowUp");
  assert.equal(input(h).value, "hello", "the newest message, not the one before it");
  // A message sent while walking resets the walk: the next Up is the message just sent.
  input(h).value = "brand new";
  input(h).dispatchEvent(makeEvent("input"));
  h.doc.getElementById("sendBtn").click();
  await h.settle();
  await h.done();
  await key(h, "ArrowUp");
  assert.equal(input(h).value, "brand new", "the walk starts over after sending");
});

test("the arrows do not walk while typing, while composing, or with modifiers", T, async () => {
  const h = await open([m("user", "only message"), m("assistant", "a reply")]);
  input(h).value = "typed text";
  await key(h, "ArrowUp");
  assert.equal(input(h).value, "typed text", "a box with text does not walk");
  await key(h, "ArrowUp", { isComposing: true });
  assert.equal(input(h).value, "typed text", "an input method keeps the key");
  await key(h, "ArrowUp", { ctrlKey: true });
  assert.equal(input(h).value, "typed text", "Ctrl+Up is not the history");
  await key(h, "ArrowUp", { shiftKey: true });
  assert.equal(input(h).value, "typed text", "Shift+Up is not the history");
});

test("sending resets the walk; New Chat resets it too", T, async () => {
  const h = await open([m("user", "old message"), m("assistant", "old answer")]);
  await key(h, "ArrowUp");
  assert.equal(input(h).value, "old message");
  input(h).value = "a new question";
  input(h).dispatchEvent(makeEvent("input"));
  h.doc.getElementById("sendBtn").click();
  await h.settle();
  await h.done();
  assert.equal(input(h).value, "", "the box is empty after sending");
  await key(h, "ArrowUp");
  assert.equal(input(h).value, "a new question", "the walk starts over: the newest message is the one just sent");
  h.doc.getElementById("newChatBtn").click();
  await h.settle();
  await key(h, "ArrowUp");
  assert.equal(input(h).value, "a new question", "the walk still spans the chats, newest first");
});

// ---------- suggested next prompts ----------

test("suggestions appear over the message box after a reply finishes", T, async () => {
  const h = await open([m("user", "what is the mitochondria?"), m("assistant", "It is the powerhouse of the cell.")]);
  assert.equal(chips(h).length, 0, "nothing before a reply");
  await h.send("tell me more");
  await h.done();
  assert.equal(chips(h).length, 0, "not while the reply is still being written");
  await h.waitFor(() => chips(h).length > 0, "the suggestions", 6000);
  const list = chips(h);
  assert.ok(list.length >= 1 && list.length <= 3, "one to three chips: " + JSON.stringify(list));
  assert.ok(list.every((s) => typeof s === "string" && s.length > 3));
});

test("clicking a chip puts it in the box; Tab takes the first when the box is empty", T, async () => {
  const h = await open([m("user", "explain recursion"), m("assistant", "Recursion is a function that calls itself.")]);
  await h.send("and an example?");
  await h.done();
  await h.waitFor(() => chips(h).length > 0, "the suggestions", 6000);
  const first = chips(h)[0];
  h.doc.querySelectorAll(".next-prompt")[0].click();
  await h.settle();
  assert.equal(input(h).value, first);
  assert.equal(chips(h).length, 0, "the bar is gone once one is taken");
  // Tab takes the first suggestion when the box is empty.
  input(h).value = "";
  await h.run("showNextPrompts()");
  assert.ok(chips(h).length > 0);
  const tabFirst = chips(h)[0];
  await key(h, "Tab");
  assert.equal(input(h).value, tabFirst, "Tab puts the first suggestion in the box");
  assert.equal(chips(h).length, 0);
  // Tab does nothing when the box already has text.
  await h.run("showNextPrompts()");
  input(h).value = "my own words";
  await key(h, "Tab");
  assert.equal(input(h).value, "my own words");
  assert.ok(chips(h).length > 0, "the bar stays for the next prompt");
});

test("suggestions are made from the chat: a question in the reply, a list, code", T, async () => {
  const q = await open([m("user", "what should I do?"), m("assistant", "Start with the small steps. Which path do you want to take?")]);
  await q.run("showNextPrompts()");
  assert.ok(chips(q).some((s) => /^Answer:/.test(s)), "a reply that ends with a question invites an answer: " + JSON.stringify(chips(q)));
  const list = await open([m("user", "how do I bake bread?"), m("assistant", "1. Mix flour and water\n2. Let it rise\n3. Bake at 220C")]);
  await list.run("showNextPrompts()");
  assert.ok(chips(list).some((s) => /second point/i.test(s)), "a list invites a deeper look: " + JSON.stringify(chips(list)));
  const code = await open([m("user", "write a function"), m("assistant", "function add(a, b) { return a + b; }\nThat is the whole function.")]);
  await code.run("showNextPrompts()");
  assert.ok(chips(code).some((s) => /tests/i.test(s)), "code invites tests: " + JSON.stringify(chips(code)));
});

test("sending, a new chat or focusing the box hides the suggestions", T, async () => {
  const h = await open([m("user", "hello"), m("assistant", "hi there")]);
  await h.run("showNextPrompts()");
  assert.ok(chips(h).length > 0);
  input(h).dispatchEvent(makeEvent("focus"));
  await h.settle();
  assert.equal(chips(h).length, 0, "focusing the box hides them");
  await h.run("showNextPrompts()");
  input(h).value = "a follow-up";
  h.doc.getElementById("sendBtn").click();
  await h.settle();
  await h.done();
  assert.equal(chips(h).length, 0, "sending hides them");
  await h.run("showNextPrompts()");
  h.doc.getElementById("newChatBtn").click();
  await h.settle();
  assert.equal(chips(h).length, 0, "a new chat hides them");
});

test("a chat with no messages gets no suggestions", T, async () => {
  const h = await open([]);
  await h.run("showNextPrompts()");
  assert.equal(chips(h).length, 0);
});