"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const D = require("../dataio");

const chat = (id, text) => ({ id, title: "T" + id, messages: [{ role: "user", content: text || "hi" }] });

test("an export reads back as the same chats and presets", () => {
  const text = D.buildExport([chat(1), chat("b")], [{ name: "p", text: "t" }], "1.4.0", Date.UTC(2026, 11, 10, 8, 0, 0));
  const r = D.parseImport(text);
  assert.equal(r.ok, true);
  assert.deepEqual(r.conversations, [chat(1), chat("b")]);
  assert.deepEqual(r.presets, [{ name: "p", text: "t" }]);
  assert.equal(r.skipped, 0);
  const head = JSON.parse(text);
  assert.equal(head.format, D.FORMAT);
  assert.equal(head.app, "1.4.0");
  assert.equal(head.exportedAt, "2026-12-10T08:00:00.000Z");
});

test("a bare list (a backup) and a single chat are accepted", () => {
  assert.deepEqual(D.parseImport(JSON.stringify([chat(1), chat(2)])).conversations.map((c) => c.id), [1, 2]);
  assert.deepEqual(D.parseImport(JSON.stringify(chat(7))).conversations.map((c) => c.id), [7]);
});

test("things that are not chats are skipped and counted; a file with none is refused", () => {
  const r = D.parseImport(JSON.stringify([chat(1), null, 5, { id: 2 }, { id: 3, messages: "x" }, { id: 4, messages: [1] }, { id: "", messages: [] }, { messages: [] }]));
  assert.equal(r.ok, true);
  assert.equal(r.conversations.length, 1);
  assert.equal(r.skipped, 7);
  for (const bad of ["not json", "{}", "[]", "[1,2]", "null", JSON.stringify({ conversations: "no" })]) {
    const x = D.parseImport(bad);
    assert.equal(x.ok, false, bad);
    assert.ok(x.error);
  }
});

test("only presets with a name and a text are kept", () => {
  const r = D.parseImport(JSON.stringify({ conversations: [chat(1)], presets: [{ name: "a", text: "b" }, { name: "c" }, 3, { text: "z" }] }));
  assert.deepEqual(r.presets, [{ name: "a", text: "b" }]);
});

test("merge: new chats are added, identical ones are left, changed ones become copies", () => {
  let n = 100;
  const makeId = () => ++n;
  const have = [chat(1, "a"), chat(2, "b")];
  const incoming = [chat(2, "b"), chat(1, "CHANGED"), chat(3, "c")];
  const r = D.mergeConversations(have, incoming, makeId);
  assert.equal(r.added, 1);
  assert.equal(r.same, 1);
  assert.equal(r.copies, 1);
  assert.deepEqual(r.list.map((c) => c.id), [1, 2, 101, 3], "in the order of the file");
  assert.equal(r.list[2].title, "T1 (imported)");
  assert.equal(r.list[2].messages[0].content, "CHANGED");
  assert.deepEqual(have.map((c) => c.id), [1, 2], "the list that was passed in is not changed");
});

test("merge: ids are compared as text, so 5 and \"5\" are the same chat", () => {
  const r = D.mergeConversations([chat(5)], [chat("5")], () => 1);
  assert.equal(r.same, 1);
  assert.equal(r.added, 0);
});

test("merge: importing the same file twice adds nothing the second time", () => {
  const file = D.parseImport(D.buildExport([chat(1), chat(2)], [], "x")).conversations;
  const once = D.mergeConversations([], file, () => 9);
  const twice = D.mergeConversations(once.list, file, () => 9);
  assert.equal(once.added, 2);
  assert.equal(twice.added, 0);
  assert.equal(twice.copies, 0);
  assert.equal(twice.same, 2);
});

test("presets merge by name and keep the one that is there", () => {
  const r = D.mergePresets([{ name: "a", text: "mine" }], [{ name: "a", text: "theirs" }, { name: "b", text: "new" }, { name: "b", text: "dup" }]);
  assert.equal(r.added, 1);
  assert.deepEqual(r.list, [{ name: "a", text: "mine" }, { name: "b", text: "new" }]);
});

test("the summary line says what happened", () => {
  assert.equal(D.summarize({ added: 1, same: 0, copies: 0, presets: 0, skipped: 0 }), "1 chat added");
  assert.equal(D.summarize({ added: 5, same: 2, copies: 1, presets: 2, skipped: 3 }), "5 chats added, 1 kept as a copy (changed since), 2 already there, 2 presets added, 3 skipped");
  assert.equal(D.summarize({ added: 0, same: 0, copies: 0, presets: 0, skipped: 0 }), "Nothing to add.");
});
