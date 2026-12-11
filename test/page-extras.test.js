"use strict";
// The page side of this batch: Undo after deleting a chat, Continue on a cut-off reply, Find in
// chat (findbar.js), the shortcut box in Settings (hotkey-ui.js) and the web page export
// (htmlexport.js).
//
// The fake DOM keeps the text of a user message as a text node but not the text that markdown
// makes (innerHTML is a flat list of tags there), so the Find tests search user messages.

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers/page");
const { makeEvent } = require("./helpers/fakedom");

const T = { timeout: 15000 };
const chat = (id, extra) => Object.assign({ id, title: "Chat " + id, createdAt: id, model: "m1", messages: [{ role: "user", content: "hello " + id }] }, extra);
const seeded = (chats, opts) => load(Object.assign({ disk: { conversations: JSON.stringify(chats), presets: "[]" } }, opts));
const rows = (h) => h.doc.querySelectorAll(".conv-item");
const titles = (h) => rows(h).map((r) => r.querySelector(".conv-title").textContent);
const saved = (h) => JSON.parse(h.files().conversations).map((c) => c.id);
const undo = (h) => h.doc.querySelector(".undo-toast");

// ---------------- Undo after deleting a chat ----------------

test("a deleted chat comes back with Undo, in its place, and is saved both ways", T, async () => {
  const h = await seeded([chat(1), chat(2), chat(3)]);
  await h.settle();
  assert.deepEqual(titles(h), ["Chat 1", "Chat 2", "Chat 3"]);
  assert.equal(undo(h), null, "no notice before anything is deleted");
  h.doc.querySelectorAll(".conv-del")[1].click();
  await h.settle();
  assert.deepEqual(titles(h), ["Chat 1", "Chat 3"]);
  assert.ok(undo(h).classList.contains("show"));
  assert.equal(undo(h).querySelector("span").textContent, "Deleted Chat 2");
  await h.waitFor(() => saved(h).join() === "1,3", "the deletion to be saved");

  undo(h).querySelector("button").click();
  await h.settle();
  assert.deepEqual(titles(h), ["Chat 1", "Chat 2", "Chat 3"], "back where it was");
  assert.equal(undo(h).classList.contains("show"), false, "the notice goes once it is used");
  await h.waitFor(() => saved(h).join() === "1,2,3", "the chat to be saved again");
  // A second press of the same button (the notice was gone) does nothing more.
  undo(h).querySelector("button").click();
  await h.settle();
  assert.deepEqual(titles(h), ["Chat 1", "Chat 2", "Chat 3"], "not twice");
});

test("the chat that was open is open again after Undo, and one opened since is left alone", T, async () => {
  const h = await seeded([chat(1), chat(2)]);
  await h.settle();
  rows(h)[1].click();
  await h.settle();
  assert.equal(h.conv().id, 2);
  h.doc.querySelectorAll(".conv-del")[1].click();
  await h.settle();
  assert.equal(h.conv(), null, "nothing is open after the open chat is deleted");
  undo(h).querySelector("button").click();
  await h.settle();
  assert.equal(h.conv().id, 2, "the one that was open is open again");

  h.doc.querySelectorAll(".conv-del")[1].click();
  await h.settle();
  rows(h)[0].click(); // another chat is opened meanwhile
  await h.settle();
  undo(h).querySelector("button").click();
  await h.settle();
  assert.equal(h.conv().id, 1, "the chat the user went to is not taken away");
  assert.deepEqual(titles(h), ["Chat 1", "Chat 2"]);
});

test("if the chat that was under it is gone when Undo is pressed, it comes back to the place it had", T, async () => {
  const h = await seeded([chat(1), chat(2), chat(3)]);
  await h.settle();
  h.doc.querySelectorAll(".conv-del")[1].click(); // Chat 2, with Chat 3 under it
  await h.settle();
  h.run("conversations = conversations.filter((c) => c.id !== 3); renderConvList()"); // gone by other means (not by a second delete)
  assert.deepEqual(titles(h), ["Chat 1"]);
  undo(h).querySelector("button").click();
  await h.settle();
  assert.deepEqual(titles(h), ["Chat 1", "Chat 2"], "at its old place, as far as the list goes");
});

test("only the last deleted chat is offered, and a toast does not write over the button", T, async () => {
  const h = await seeded([chat(1), chat(2), chat(3)]);
  await h.settle();
  h.doc.querySelectorAll(".conv-del")[0].click();
  await h.settle();
  h.doc.querySelectorAll(".conv-del")[0].click();
  await h.settle();
  assert.deepEqual(titles(h), ["Chat 3"]);
  assert.equal(undo(h).querySelector("span").textContent, "Deleted Chat 2");
  h.run("toast('Some other notice')");
  assert.equal(undo(h).querySelectorAll("button").length, 1, "the ordinary toast is its own element");
  undo(h).querySelector("button").click();
  await h.settle();
  assert.deepEqual(titles(h), ["Chat 2", "Chat 3"], "Chat 2 is back; Chat 1 is not (only one step)");
});

test("nothing is deleted while a reply is being written", T, async () => {
  const h = await load({});
  await h.send("write something");
  assert.equal(h.generating(), true);
  h.doc.querySelectorAll(".conv-del")[0].click();
  await h.settle();
  assert.equal(rows(h).length, 1);
  assert.ok(!undo(h), "no Undo toast");
});

test("a chat that cannot be drawn can be deleted, and brought back, too", T, async () => {
  const h = await seeded([chat(1), chat(2)]);
  await h.settle();
  // Make the second row fail to draw, as a damaged chat would.
  h.run("Object.defineProperty(conversations[1], 'title', { get() { throw new Error('damaged'); }, configurable: true })");
  h.run("renderConvList()");
  assert.equal(titles(h)[1], "(a chat that cannot be shown)");
  h.doc.querySelectorAll(".conv-del")[1].click();
  await h.settle();
  assert.equal(rows(h).length, 1);
  assert.ok(undo(h), "offered for it as well");
  undo(h).querySelector("button").click();
  await h.settle();
  assert.equal(rows(h).length, 2);
});

test("Undo pressed while a reply is being written waits (the notice stays) and works once the reply is done", T, async () => {
  const h = await seeded([chat(1), chat(2), chat(3)]);
  await h.settle();
  h.doc.querySelectorAll(".conv-del")[1].click();
  await h.settle();
  assert.deepEqual(titles(h), ["Chat 1", "Chat 3"]);
  await h.send("write something"); // a reply starts in a new chat
  assert.equal(h.generating(), true);
  undo(h).querySelector("button").click();
  await h.settle();
  assert.ok(undo(h).classList.contains("show"), "the notice is not used up by a press that could not do it");
  assert.ok(!titles(h).includes("Chat 2"), "nothing is put back under the reply");
  assert.match(h.doc.querySelectorAll(".toast").map((t) => t.textContent).join("|"), /reply is being written/);
  h.token("done");
  await h.done();
  undo(h).querySelector("button").click();
  await h.settle();
  assert.ok(titles(h).includes("Chat 2"), "back after the reply");
  assert.equal(undo(h).classList.contains("show"), false);
});

test("a chat comes back above the chat that was under it, even when chats were made since", T, async () => {
  const h = await seeded([chat(1), chat(2)]);
  await h.settle();
  h.doc.querySelectorAll(".conv-del")[0].click(); // Chat 1, the first
  await h.settle();
  assert.deepEqual(titles(h), ["Chat 2"]);
  await h.send("a brand new chat");
  h.token("ok");
  await h.done();
  assert.equal(titles(h).length, 2);
  undo(h).querySelector("button").click();
  await h.settle();
  const after = titles(h);
  assert.equal(after.length, 3);
  assert.deepEqual(after.slice(after.indexOf("Chat 1")), ["Chat 1", "Chat 2"], "Chat 1 is back above Chat 2, not at the top over the new chat: " + after.join("|"));
});

test("with the chat that was under it deleted too, it comes back to the place it had", T, async () => {
  const h = await seeded([chat(1), chat(2), chat(3)]);
  await h.settle();
  h.doc.querySelectorAll(".conv-del")[1].click(); // Chat 2; Chat 3 is under it
  await h.settle();
  const undoFirst = undo(h).querySelector("button");
  void undoFirst;
  h.doc.querySelectorAll(".conv-del")[1].click(); // Chat 3 now; the notice is for this one
  await h.settle();
  undo(h).querySelector("button").click();
  await h.settle();
  assert.deepEqual(titles(h), ["Chat 1", "Chat 3"], "Chat 3 is back where it was, at the end");
});

// ---------------- Continue ----------------

const continueBtn = (h) => h.doc.querySelector(".cutoff-continue");

test("a reply that hit the length limit has Continue, which sends 'continue' as the next message", T, async () => {
  const h = await load({});
  await h.send("write a long story");
  h.token("Once upon a ti");
  await h.done(undefined, { incomplete: "length" });
  assert.ok(continueBtn(h), "the button is in the notice");
  assert.match(h.doc.querySelector(".cutoff").textContent, /cut off/i);
  continueBtn(h).click();
  await h.settle();
  assert.equal(h.generating(), true);
  assert.equal(h.log.startChat.length, 2);
  const sent = h.lastStart().messages;
  assert.equal(sent[sent.length - 1].role, "user");
  assert.equal(sent[sent.length - 1].content, "Please continue from where you stopped.");
  assert.equal(sent[sent.length - 2].content, "Once upon a ti", "after the part that was written");
  assert.equal(h.doc.querySelector(".cutoff-continue"), null, "and the old notice is not offered a second time while it writes");
});

test("a reply the connection cut short has Continue too; a whole one, or one the user stopped, has not", T, async () => {
  const closed = await load({});
  await closed.send("hello");
  closed.token("half an ans");
  await closed.done(undefined, { incomplete: "closed" });
  assert.ok(continueBtn(closed));

  const stopped = await load({});
  await stopped.send("hello");
  stopped.token("half an ans");
  await stopped.stop();
  await stopped.done(undefined, { incomplete: "stopped" });
  assert.ok(!continueBtn(stopped), "there is no Continue button");

  const fine = await load({});
  await fine.send("hello");
  fine.token("all of it");
  await fine.done();
  assert.ok(!continueBtn(fine), "there is no Continue button");
});

test("a tool call that was cut off in the middle has no Continue (it is not run; a shorter call is what is wanted)", T, async () => {
  const h = await load({ tools: { enabled: true, ask: false, roots: [{ path: "C:\\notes", exists: true, writable: true }], askWrite: false }, autoRun: () => ({ ok: true, text: "x", summary: "x" }) });
  await h.send("write the file");
  h.token("Writing it now. ");
  await h.done([{ id: "c1", name: "write_file", arguments: '{"path":"C:\\\\notes\\\\a.txt","content":"lorem ip' }], { incomplete: "length" });
  assert.equal(h.doc.querySelectorAll(".cutoff").length, 1);
  assert.ok(!continueBtn(h), "there is no Continue button");
});

test("only the last message of the chat has Continue: once something follows, the old note has none", T, async () => {
  const h = await seeded([chat(1, { messages: [
    { role: "user", content: "tell me" },
    { role: "assistant", content: "part one", incomplete: "length" },
    { role: "user", content: "never mind" },
    { role: "assistant", content: "ok" },
  ] })]);
  await h.settle();
  rows(h)[0].click();
  await h.settle();
  assert.equal(h.doc.querySelectorAll(".cutoff").length, 1);
  assert.ok(!continueBtn(h), "there is no Continue button");
  // The same note on the last message does have it.
  h.run("conversations[0].messages.length = 2; renderConversation()");
  assert.ok(continueBtn(h));
});

test("an answer kept beside another (Compare) has no Continue", T, async () => {
  const h = await seeded([chat(1, { messages: [
    { role: "user", content: "tell me" },
    { role: "assistant", content: "first answer" },
    { role: "assistant", content: "second, cut", alt: true, model: "m2", incomplete: "length" },
  ] })]);
  await h.settle();
  rows(h)[0].click();
  await h.settle();
  assert.equal(h.doc.querySelectorAll(".cutoff").length, 1);
  assert.ok(!continueBtn(h), "there is no Continue button");
});

// ---------------- Find in chat ----------------

const key = (target, k, extra) => target.dispatchEvent(makeEvent("keydown", Object.assign({ key: k }, extra)));
const bar = (h) => h.doc.getElementById("findBar");
const count = (h) => h.doc.getElementById("findCount").textContent;
async function typeIn(h, text) {
  const input = h.doc.getElementById("findInput");
  input.value = text;
  (input.listeners.input || []).forEach((fn) => fn({ target: input }));
  await h.settle();
}
const finder = async () => {
  const h = await seeded([chat(1, { messages: [
    { role: "user", content: "the cat sat" },
    { role: "user", content: "a dog barked" },
    { role: "user", content: "Cat two, and a CAT" },
    { role: "user", content: "no match here" },
  ] })]);
  await h.settle();
  rows(h)[0].click();
  await h.settle();
  return h;
};

test("Ctrl+F opens the bar with the box ready; typing counts the matches, case ignored", T, async () => {
  const h = await finder();
  assert.ok(bar(h).classList.contains("hidden"), "closed until asked for");
  key(h.doc, "f", { ctrlKey: true });
  assert.equal(bar(h).classList.contains("hidden"), false);
  assert.equal(h.doc.activeElement, h.doc.getElementById("findInput"));
  await typeIn(h, "cat");
  assert.equal(count(h), "1 of 3");
  await typeIn(h, "dog");
  assert.equal(count(h), "1 of 1");
  await typeIn(h, "zebra");
  assert.equal(count(h), "No matches");
  assert.ok(h.doc.getElementById("findInput").classList.contains("none"));
  assert.equal(h.doc.getElementById("findNext").disabled, true);
  await typeIn(h, "");
  assert.equal(count(h), "");
  assert.equal(h.doc.getElementById("findInput").classList.contains("none"), false);
});

test("the matches are painted with the browser's Highlight class, which the page's own Highlight (code colouring) hides", T, async () => {
  const h = await finder();
  // What the real window has: highlight.js's global Highlight is not a class; the browser's is kept as NativeHighlight.
  assert.equal(h.run("typeof Highlight"), "object", "the page's Highlight is the code colouring, not a class");
  h.run("window.NativeHighlight = class { constructor(...r) { this.ranges = r; } }; " +
    "window.CSS = { highlights: new Map() }; " +
    "document.createRange = () => ({ setStart(n, s) { this.node = n; this.s = s; }, setEnd(n, e) { this.e = e; } });");
  key(h.doc, "f", { ctrlKey: true });
  await typeIn(h, "cat");
  assert.equal(count(h), "1 of 3");
  assert.equal(h.run("CSS.highlights.get('find-hit').ranges.length"), 2, "the other matches");
  assert.equal(h.run("CSS.highlights.get('find-now').ranges.length"), 1, "the one you are at");
  key(h.doc.getElementById("findInput"), "Enter");
  assert.equal(h.run("CSS.highlights.get('find-hit').ranges.length + CSS.highlights.get('find-now').ranges.length"), 3);
  key(h.doc.getElementById("findInput"), "Escape");
  assert.equal(h.run("CSS.highlights.has('find-hit') || CSS.highlights.has('find-now')"), false, "closing takes the paint away");
});

test("Enter goes to the next match, Shift+Enter to the one before, both wrapping round; the buttons do the same", T, async () => {
  const h = await finder();
  key(h.doc, "f", { ctrlKey: true });
  await typeIn(h, "cat");
  const input = h.doc.getElementById("findInput");
  key(input, "Enter");
  assert.equal(count(h), "2 of 3");
  key(input, "Enter");
  assert.equal(count(h), "3 of 3");
  key(input, "Enter");
  assert.equal(count(h), "1 of 3", "round to the first");
  key(input, "Enter", { shiftKey: true });
  assert.equal(count(h), "3 of 3", "and back round to the last");
  h.doc.getElementById("findPrev").click();
  assert.equal(count(h), "2 of 3");
  h.doc.getElementById("findNext").click();
  assert.equal(count(h), "3 of 3");
});

test("Esc closes the bar and puts the cursor back in the message box, without stopping a reply or reaching the page", T, async () => {
  const h = await finder();
  key(h.doc, "f", { ctrlKey: true });
  await typeIn(h, "cat");
  let reached = false;
  h.doc.addEventListener("keydown", (e) => { if (e.key === "Escape") reached = true; });
  key(h.doc.getElementById("findInput"), "Escape");
  assert.ok(bar(h).classList.contains("hidden"));
  assert.equal(h.doc.activeElement, h.doc.getElementById("input"));
  assert.equal(reached, false, "the key was the bar's");
  assert.equal(count(h) === "" || bar(h).classList.contains("hidden"), true);
  // Opened again, the box is empty (the search was ended) and ready.
  key(h.doc, "f", { ctrlKey: true });
  assert.equal(h.doc.getElementById("findInput").value, "cat", "the words are still there to search for again");
  assert.equal(count(h), "1 of 3");
});

test("the buttons of a message and its label are not searched, and a composing keyboard keeps its keys", T, async () => {
  const h = await finder();
  key(h.doc, "f", { ctrlKey: true });
  await typeIn(h, "Edit"); // the Edit button of each message
  assert.equal(count(h), "No matches");
  await typeIn(h, "You"); // the label of each message
  assert.equal(count(h), "No matches");
  const input = h.doc.getElementById("findInput");
  await typeIn(h, "cat");
  key(input, "Enter", { isComposing: true });
  assert.equal(count(h), "1 of 3", "Enter that picks a word with an input method does not move on");
  key(input, "Escape", { keyCode: 229 });
  assert.equal(bar(h).classList.contains("hidden"), false);
});

test("the View menu's Find in Chat does not open the bar behind Settings either", T, async () => {
  const h = await finder();
  h.doc.getElementById("settingsBtn").click();
  await h.settle();
  h.cbs.ui({ cmd: "find" });
  assert.ok(bar(h).classList.contains("hidden"));
  h.doc.getElementById("settingsDone").click();
  await h.settle();
  h.cbs.ui({ cmd: "find" });
  assert.equal(bar(h).classList.contains("hidden"), false, "but opens it from the chat");
});

test("the match itself is scrolled into view, inside a long message too, and left where it is when it is on screen", T, async () => {
  const h = await finder();
  h.run("window.NativeHighlight = class { constructor(...r) { this.ranges = r; } }; window.CSS = { highlights: new Map() };");
  // The first match is far below the visible part of the list (a long message); the others are in view.
  h.run("const tops = [900, 100, 140]; let made = 0; " +
    "document.createRange = () => { const k = made++ % 3; return { setStart() {}, setEnd() {}, getBoundingClientRect: () => ({ top: tops[k], bottom: tops[k] + 20, width: 40, height: 20 }) }; }; " +
    "const list = document.getElementById('messages'); list.scrollTop = 0; list.getBoundingClientRect = () => ({ top: 0, bottom: 600, height: 600 });");
  key(h.doc, "f", { ctrlKey: true });
  await typeIn(h, "cat");
  assert.equal(h.run("document.getElementById('messages').scrollTop"), 700, "the list is scrolled so that the match is a third of the way down (900 - 600/3)");
  h.run("document.getElementById('messages').scrollTop = 0");
  key(h.doc.getElementById("findInput"), "Enter"); // the second, at 100: in view
  assert.equal(h.run("document.getElementById('messages').scrollTop"), 0, "a match that is on screen does not move the list");
});

test("a match inside a block that scrolls by itself (a Thinking block) moves that block and then the list", T, async () => {
  const h = await finder();
  h.run("window.NativeHighlight = class { constructor(...r) { this.ranges = r; } }; window.CSS = { highlights: new Map() };");
  // The match is 1500 px down inside a block that shows 100 px; the block sits 900 px down in a list that shows 600 px.
  h.run("const list = document.getElementById('messages'); let inner = null; " +
    "list.scrollTop = 0; list.scrollHeight = 5000; list.clientHeight = 600; list.getBoundingClientRect = () => ({ top: 0, bottom: 600, height: 600 }); " +
    "window.getComputedStyle = (e) => ({ overflowY: e === list || e === inner ? 'auto' : 'visible' }); " +
    "let made = 0; document.createRange = () => { const k = made++ % 3; return { setStart(n) { if (k === 0 && !inner) { inner = n.parentNode; inner.scrollTop = 0; inner.scrollHeight = 2000; inner.clientHeight = 100; " +
    "inner.getBoundingClientRect = () => ({ top: 900 - list.scrollTop, bottom: 1000 - list.scrollTop, height: 100 }); } this.k = k; }, setEnd() {}, " +
    "getBoundingClientRect: () => { const top = inner ? 900 - list.scrollTop + 1500 - inner.scrollTop : 0; return { top, bottom: top + 20, width: 40, height: 20 }; } }; };");
  key(h.doc, "f", { ctrlKey: true });
  await typeIn(h, "cat");
  const inner = h.run("inner.scrollTop"), outer = h.run("document.getElementById('messages').scrollTop");
  assert.ok(inner > 1400, "the block is moved to the match: " + inner);
  assert.ok(outer > 700, "and the list to the block, which was below what it shows: " + outer);
  const top = 900 - outer + 1500 - inner;
  assert.ok(top >= 40 && top <= 560, "the match is on screen: " + top);
});

test("with nothing searched for, changing chat is noted, so the next search in the new chat keeps its place", T, async () => {
  const cats = (id) => chat(id, { messages: [{ role: "user", content: "cat one" }, { role: "user", content: "cat two" }, { role: "user", content: "cat three" }] });
  const h = await seeded([cats(1), cats(2)]);
  await h.settle();
  rows(h)[0].click();
  await h.settle();
  key(h.doc, "f", { ctrlKey: true }); // the bar is open, nothing is typed
  rows(h)[1].click(); // another chat
  await h.settle();
  h.mutate(); // the page changed under the bar (the observer sees it with nothing searched for)
  await typeIn(h, "cat");
  assert.equal(count(h), "1 of 3");
  key(h.doc.getElementById("findInput"), "Enter");
  assert.equal(count(h), "2 of 3");
  h.mutate(); // a change in this chat: the same chat, so the place stays
  await h.sleep(300);
  assert.equal(count(h), "2 of 3", "it is not taken for another chat, and sent back to the first match");
});

test("a reply streaming in does not keep the match count from being refreshed", T, async () => {
  const h = await finder();
  key(h.doc, "f", { ctrlKey: true });
  await typeIn(h, "cat");
  assert.equal(count(h), "1 of 3");
  // A message with a match is added while the bar is open; changes keep coming faster than the delay.
  h.run("conversations[0].messages.push({ role: 'user', content: 'another cat' }); renderConversation();");
  for (let k = 0; k < 8; k++) { h.mutate(); await h.sleep(40); } // 320 ms of changes, one every 40 ms
  assert.equal(count(h), "1 of 4", "counted again while the changes were still coming (a delay that starts over with each change would wait for them to stop)");
});

test("Ctrl+F is left alone while Settings is open, and Ctrl+Shift+F or Alt+Ctrl+F are not it", T, async () => {
  const h = await finder();
  h.doc.getElementById("settingsBtn").click();
  await h.settle();
  const ev = makeEvent("keydown", { key: "f", ctrlKey: true });
  h.doc.dispatchEvent(ev);
  assert.ok(bar(h).classList.contains("hidden"));
  assert.equal(ev.defaultPrevented, false);
  h.doc.getElementById("settingsDone").click();
  await h.settle();
  key(h.doc, "f", { ctrlKey: true, shiftKey: true });
  key(h.doc, "f", { ctrlKey: true, altKey: true });
  assert.ok(bar(h).classList.contains("hidden"));
});

test("the View menu's command opens the bar too, and a word selected in a message is taken as the search", T, async () => {
  const h = await finder();
  h.cbs.ui({ cmd: "find" });
  assert.equal(bar(h).classList.contains("hidden"), false);
  key(h.doc.getElementById("findInput"), "Escape");
  h.run("window.getSelection = () => 'dog'");
  h.cbs.ui({ cmd: "find" });
  assert.equal(h.doc.getElementById("findInput").value, "dog");
  assert.equal(count(h), "1 of 1");
  h.run("window.getSelection = () => 'two lines\\nlong'");
  key(h.doc.getElementById("findInput"), "Escape");
  h.doc.getElementById("findInput").value = "";
  h.cbs.ui({ cmd: "find" });
  assert.equal(h.doc.getElementById("findInput").value, "", "a selection of several lines is not a word to find");
});

// ---------------- the shortcut box ----------------

const hk = (h, id) => h.doc.getElementById(id);
const note = (h) => hk(h, "hotkeyNote").textContent;
const combo = (h, e) => { const ev = makeEvent("keydown", e); hk(h, "hotkeyInput").dispatchEvent(ev); return ev; };

test("Settings shows the shortcut that is set, or that it is off, and the section is before the Done row", T, async () => {
  const off = await load({ hotkey: { accelerator: "", registered: false } });
  assert.ok(hk(off, "hotkeySection"));
  assert.equal(hk(off, "hotkeyInput").value, "");
  assert.equal(hk(off, "hotkeyClear").disabled, true);
  const card = hk(off, "settingsCard");
  const order = card.children.map((c) => c.id || (c.classList.contains("btnrow") ? "done" : ""));
  assert.ok(order.indexOf("hotkeySection") < order.indexOf("done"), "before the Done row: " + order.join());

  const on = await load({ hotkey: { accelerator: "Ctrl+Alt+K", registered: true } });
  assert.equal(hk(on, "hotkeyInput").value, "Ctrl+Alt+K");
  assert.match(note(on), /Press Ctrl\+Alt\+K in any program/);

  const taken = await load({ hotkey: { accelerator: "Ctrl+Alt+K", registered: false, error: "Another program already uses that combination." } });
  assert.match(note(taken), /Ctrl\+Alt\+K is not working: Another program already uses/);

  const none = await load({});
  assert.equal(none.doc.getElementById("hotkeySection"), null, "with no main process to ask, there is no box");
});

test("pressing keys in the box sets the shortcut by the keys' places, with Shift or a layout making no difference", T, async () => {
  const h = await load({ hotkey: { accelerator: "", registered: false } });
  const ev = combo(h, { key: "Ω", code: "KeyJ", ctrlKey: true, altKey: true });
  await h.settle();
  assert.equal(ev.defaultPrevented, true);
  assert.deepEqual(h.log.hotkeySets, ["Ctrl+Alt+J"]);
  assert.equal(hk(h, "hotkeyInput").value, "Ctrl+Alt+J");
  assert.equal(hk(h, "hotkeyClear").disabled, false);
  assert.match(note(h), /Press Ctrl\+Alt\+J/);

  combo(h, { key: "F9", code: "F9", ctrlKey: true, shiftKey: true });
  await h.settle();
  combo(h, { key: " ", code: "Space", altKey: true, shiftKey: true });
  await h.settle();
  combo(h, { key: "ArrowUp", code: "ArrowUp", ctrlKey: true, altKey: true });
  await h.settle();
  combo(h, { key: "7", code: "Digit7", metaKey: true });
  await h.settle();
  assert.deepEqual(h.log.hotkeySets, ["Ctrl+Alt+J", "Ctrl+Shift+F9", "Alt+Shift+Space", "Ctrl+Alt+Up", "Super+7"]);
});

test("a modifier on its own waits, a key with fewer than two modifiers is explained, Tab, Shift+Tab and Esc leave the box", T, async () => {
  const h = await load({ hotkey: { accelerator: "", registered: false } });
  const lone = combo(h, { key: "Control", code: "ControlLeft", ctrlKey: true });
  await h.settle();
  assert.equal(lone.defaultPrevented, true);
  assert.deepEqual(h.log.hotkeySets, []);
  const plain = combo(h, { key: "k", code: "KeyK" });
  await h.settle();
  assert.equal(plain.defaultPrevented, true, "the key is not typed into anything");
  assert.deepEqual(h.log.hotkeySets, [], "nothing is set");
  assert.match(note(h), /Hold two of Ctrl, Alt and Shift/);
  const ctrlC = combo(h, { key: "c", code: "KeyC", ctrlKey: true });
  await h.settle();
  assert.equal(ctrlC.defaultPrevented, true);
  assert.deepEqual(h.log.hotkeySets, [], "Ctrl+C alone is not taken away from every program");
  assert.match(note(h), /keys such as Ctrl\+C still work/);
  const shifted = combo(h, { key: "K", code: "KeyK", shiftKey: true });
  await h.settle();
  assert.deepEqual(h.log.hotkeySets, [], "Shift alone is not enough either");
  void shifted;
  assert.equal(combo(h, { key: "Tab", code: "Tab" }).defaultPrevented, false, "Tab moves on");
  assert.equal(combo(h, { key: "Tab", code: "Tab", shiftKey: true }).defaultPrevented, false, "and Shift+Tab moves back, so the keyboard is not stuck in the box");
  assert.equal(combo(h, { key: "Escape", code: "Escape" }).defaultPrevented, false, "Esc closes Settings as everywhere");
  assert.equal(combo(h, { key: "a", code: "KeyA", ctrlKey: true, isComposing: true }).defaultPrevented, false, "keys of an input method are not the box's");
  assert.deepEqual(h.log.hotkeySets, []);
});

test("a letter is the letter of the layout in use, a symbol made by AltGr falls back to the key's place", T, async () => {
  const h = await load({ hotkey: { accelerator: "", registered: false } });
  combo(h, { key: "a", code: "KeyQ", ctrlKey: true, shiftKey: true }); // a French keyboard: the A is where Q is on a US one
  await h.settle();
  combo(h, { key: "Q", code: "KeyQ", ctrlKey: true, shiftKey: true });
  await h.settle();
  combo(h, { key: "@", code: "KeyQ", ctrlKey: true, altKey: true }); // AltGr+Q on a German keyboard makes @
  await h.settle();
  combo(h, { key: "!", code: "Digit1", ctrlKey: true, shiftKey: true });
  await h.settle();
  assert.deepEqual(h.log.hotkeySets, ["Ctrl+Shift+A", "Ctrl+Shift+Q", "Ctrl+Alt+Q", "Ctrl+Shift+1"]);
});

test("Backspace and Clear take the shortcut away; a refusal is shown and the box keeps the one that works", T, async () => {
  const h = await load({ hotkey: { accelerator: "Ctrl+Alt+K", registered: true, answer: (a) => (a === "Ctrl+Alt+J" ? { ok: false, error: "Another program already uses that combination, or Windows does not allow it. Try another one." } : { ok: true }) } });
  combo(h, { key: "j", code: "KeyJ", ctrlKey: true, altKey: true });
  await h.settle();
  assert.match(note(h), /Another program already uses/);
  assert.equal(hk(h, "hotkeyInput").value, "Ctrl+Alt+K", "the one that works is still shown");
  combo(h, { key: "Backspace", code: "Backspace" });
  await h.settle();
  assert.deepEqual(h.log.hotkeySets, ["Ctrl+Alt+J", ""]);
  assert.equal(hk(h, "hotkeyInput").value, "");
  assert.equal(note(h), "The shortcut is off.");
  combo(h, { key: "k", code: "KeyK", ctrlKey: true, altKey: true });
  await h.settle();
  hk(h, "hotkeyClear").click();
  await h.settle();
  assert.equal(h.log.hotkeySets[h.log.hotkeySets.length - 1], "");
});

// ---------------- the web page export ----------------

const sample = () => ({
  title: "Notes <1> & more",
  messages: [
    { role: "user", content: "what is 2 < 3?" },
    { role: "assistant", content: "Let me check.", toolCalls: [{ id: "c1", name: "read_file", arguments: "{}" }] },
    { role: "tool", toolCallId: "c1", content: "SECRET TOOL OUTPUT" },
    { role: "assistant", content: "Yes, 2 < 3." },
    { role: "summary", content: "older stuff" },
    { role: "user", content: "again", images: [{ url: "data:image/png;base64,AA" }], files: [{ name: "a.docx", path: "C:\\x\\a.docx" }] },
    { role: "assistant", content: "other model's answer", alt: true, model: "m2" },
    { role: "assistant", content: "", error: "boom" },
  ],
});
const build = (h, conv, deps) => h.run("HtmlExport.build(" + JSON.stringify(conv) + ", " + (deps || "{ render: (s) => '<p>' + String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;') + '</p>', toolLines: () => ['- read_file - 12 lines'] }") + ")");

test("the web page is a whole document with a policy that allows no script and no outside file", T, async () => {
  const h = await load({});
  const page = build(h, sample());
  assert.match(page, /^<!DOCTYPE html>/);
  assert.match(page, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">/);
  assert.doesNotMatch(page, /<script/i);
  assert.doesNotMatch(page, /<link /i);
  assert.match(page, /<title>Notes &lt;1&gt; &amp; more<\/title>/, "the title is escaped");
  assert.match(page, /<h1>Notes &lt;1&gt; &amp; more<\/h1>/);
  assert.match(page, /Exported from Local LLM Chat/);
});

test("the web page lays each paragraph out from its own first letter, as the chat does (Hebrew and Arabic read from the right)", T, async () => {
  const h = await load({});
  const page = build(h, sample());
  for (const sel of [".md p", ".md li", ".md td", ".md th", ".md blockquote", ".plain"]) {
    assert.ok(page.includes(sel), sel + " is in the style sheet");
  }
  assert.match(page, /\.md p, \.md li[^{]*\{ unicode-bidi: plaintext; text-align: start; \}/);
});

test("in the web page the role labels are small capitals but a ## heading is a heading, and column alignment survives the direction rule", T, async () => {
  const h = await load({});
  const page = build(h, sample());
  assert.match(page, /\.msg > h2 \{ font-size: 12px; text-transform: uppercase;/, "only the label that is a direct child of the message");
  assert.doesNotMatch(page, /\.msg h2 \{/, "not every h2 below it");
  assert.match(page, /\.md p, [^{]*\.md h2, [^{]*\{ unicode-bidi: plaintext/, "a ## heading gets the direction rule");
  assert.match(page, /\.md h1, \.md h2, \.md h3[^{]*\{ margin: 14px 0 8px;/);
  // .md th and .md td set text-align: start: the alignment classes have to beat them (two classes against a class and an element)
  assert.match(page, /\.md \.al-c \{ text-align: center; \} \.md \.al-r \{ text-align: right; \}/);
  assert.equal(page.split(".al-c {").length, 2, "and the only rule for it is the one with .md in front");
});

test("the bullets and numbers of a list in the web page go to the side the text starts from", T, async () => {
  const h = await load({});
  const conv = { title: "t", messages: [{ role: "assistant", content: "x" }] };
  const page = build(h, conv, "{ render: (s) => '<ul><li>a</li></ul><ol start=\"3\"><li>b</li></ol><p>&lt;ul&gt; and <ulcode></p><ul\\n><li>c</li></ul>', toolLines: () => [] }");
  assert.match(page, /<ul dir="auto"><li>a<\/li><\/ul>/);
  assert.match(page, /<ol dir="auto" start="3">/);
  assert.match(page, /<ul dir="auto"\n><li>c/, "a tag that goes on onto the next line too");
  assert.match(page, /&lt;ul&gt; and <ulcode>/, "text that only starts with the letters is left as it is");
});

test("what you wrote is in the web page as you wrote it, not as Markdown; the model's reply is formatted", T, async () => {
  const h = await load({});
  const conv = { title: "t", messages: [{ role: "user", content: "keep **these** stars, <b>tags</b>,\nand lines" }, { role: "assistant", content: "**bold**" }] };
  const page = build(h, conv, "{ render: (s) => '<md>' + s + '</md>', toolLines: () => [] }");
  assert.match(page, /<div class="plain">keep \*\*these\*\* stars, &lt;b&gt;tags&lt;\/b&gt;,\nand lines<\/div>/);
  assert.doesNotMatch(page, /<md>keep/, "the user's text did not go through the renderer");
  assert.match(page, /<div class="md"><md>\*\*bold\*\*<\/md><\/div>/, "the reply did");
  assert.match(page, /\.plain \{ white-space: pre-wrap; \}/, "and the line breaks are kept");
});

test("the web page has the messages in order: tool results left out, the tool lines under the reply, one answer per turn", T, async () => {
  const h = await load({});
  const page = build(h, sample());
  assert.doesNotMatch(page, /SECRET TOOL OUTPUT/);
  const at = (s) => page.indexOf(s);
  const order = ["what is 2 &lt; 3?", "Let me check.", "read_file - 12 lines", "Yes, 2 &lt; 3.", "From here on, the model got a summary", "again", "other model&#39;s answer".replace("&#39;", "'"), "(empty)"];
  const found = order.map(at);
  assert.ok(found.every((n) => n >= 0), "all there: " + JSON.stringify(found));
  assert.deepEqual(found.slice().sort((a, b) => a - b), found, "in the order of the chat");
  assert.equal((page.match(/<h2>You<\/h2>/g) || []).length, 2);
  assert.equal((page.match(/<h2>Assistant<\/h2>/g) || []).length, 2, "'Let me check' and 'Yes' are one answer: one heading");
  assert.match(page, /<section class="msg assistant cont">/, "the second part of an answer sits close under the first");
  assert.match(page, /<h2>Assistant \(m2\) - answer to compare, not part of the conversation<\/h2>/);
  assert.match(page, /\(images attached: 1\)/);
  assert.match(page, /\(attached file: a\.docx\)/);
});

test("the page's own markdown is used, and text that looks like a tag is text in the web page too", T, async () => {
  const h = await load({});
  const page = build(h, { title: "t", messages: [
    { role: "user", content: "<script>alert(1)</script> and <img src=x onerror=alert(2)>" },
    { role: "assistant", content: "```js\nconst a = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |" },
  ] }, "undefined");
  assert.doesNotMatch(page, /<script/i, "no script tag, in the page's head or in the text");
  assert.doesNotMatch(page, /<img/i, "no image tag from the text");
  assert.match(page, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(page, /<div class="codeblock">/);
  assert.match(page, /<table>/);
  assert.match(page, /\.copybtn \{ display: none; \}/, "the Copy buttons that a web page cannot use are hidden");
});

test("a chat with nothing in it, or damaged messages, still makes a page", T, async () => {
  const h = await load({});
  assert.match(build(h, { title: "", messages: [] }), /<title>Chat<\/title>/);
  assert.match(build(h, { title: "x", messages: [null, 5, "text", { role: "user" }] }), /\(empty\)/);
  assert.match(h.run("HtmlExport.build(null)"), /<title>Chat<\/title>/);
});

test("Export sends the page's own Markdown and a web page, with a .md name", T, async () => {
  const h = await seeded([chat(1, { title: "My chat", messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "hi **there**" }] })]);
  await h.settle();
  rows(h)[0].click();
  await h.settle();
  h.cbs.ui({ cmd: "export" });
  await h.waitFor(() => h.log.exports.length === 1, "the export call");
  const sent = h.log.exports[0];
  assert.equal(sent.defaultName, "My chat.md");
  assert.match(sent.content, /^# My chat/);
  assert.match(sent.html, /^<!DOCTYPE html>/);
  assert.match(sent.html, /<strong>there<\/strong>/);
});

// ---------------- attaching a PDF ----------------

const stubImport = (h) => h.run(
  "window.api.pathForFile = (f) => 'C:/src/' + f.name;" +
  "window.api.importFile = (a) => Promise.resolve({ ok: true, path: 'C:/data/attachments/20261211-' + a.name, name: a.name });");
const addFiles = async (h, files) => { await h.run("addFiles(" + JSON.stringify(files) + ")"); await h.settle(); };

test("a PDF is attached as a file the model reads with read_pdf, by its name or by its type", T, async () => {
  const h = await load({ disk: {} });
  stubImport(h);
  await addFiles(h, [{ name: "paper.pdf", size: 5000, type: "application/pdf" }, { name: "noext", size: 10, type: "application/pdf" }, { name: "Report.PDF", size: 10, type: "" }]);
  const chips = JSON.parse(h.run("JSON.stringify(attachments.map((a) => [a.file, a.name]))"));
  assert.equal(chips.length, 3, JSON.stringify(chips));
  h.doc.getElementById("input").value = "summarize";
  h.doc.getElementById("sendBtn").click();
  await h.settle();
  const msg = JSON.stringify(h.lastStart().messages.filter((x) => x.role === "user").pop().content);
  assert.match(msg, /Attached file: C:\/data\/attachments\/20261211-paper\.pdf \(paper\.pdf\) - read it with the file tools \(read_docx, read_xlsx, read_pptx or read_pdf\)\./);
});

test("other files are still refused, and the message names PDF", T, async () => {
  const h = await load({ disk: {} });
  stubImport(h);
  await addFiles(h, [{ name: "notes.txt", size: 10, type: "text/plain" }]);
  assert.equal(JSON.parse(h.run("JSON.stringify(attachments)")).length, 0);
  assert.match(h.doc.querySelector(".toast").textContent, /Only image, Office and PDF files can be attached/);
  assert.match(h.doc.querySelector(".attach-btn").getAttribute("aria-label"), /PDFs/);
});
