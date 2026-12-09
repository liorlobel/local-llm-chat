"use strict";
// Settings > Your chats, the part about files: the copies made before the model replaced a
// file (Restore), the attached Office files (Clean up), and the approval card's diff for a
// file that write_file replaces.

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers/page");

const T = { timeout: 15000 };
const chat = (id) => ({ id, title: "Chat " + id, createdAt: id, messages: [{ role: "user", content: "hello " + id }] });
const toast = (h) => (h.doc.querySelector(".toast") ? h.doc.querySelector(".toast").textContent : "");
const click = async (h, id) => { h.doc.getElementById(id).click(); await h.settle(); await h.sleep(20); await h.settle(); };
const pressIn = async (h, listId, label) => {
  h.doc.getElementById(listId).querySelectorAll("button").find((b) => b.textContent === label).click();
  await h.settle(); await h.sleep(20); await h.settle();
};

test("Replaced files: listed with their names and times; Restore asks for that copy only", T, async () => {
  const rows = [{ id: "C:\\b\\2026-12-10\\x-a.txt", original: "C:\\notes\\a.txt", name: "a.txt", t: Date.UTC(2026, 11, 10, 9, 30), size: 2048 }];
  const h = await load({ disk: {}, fileBackups: rows });
  h.run("openSettings()");
  await click(h, "dataFiles");
  assert.match(h.doc.getElementById("dataFileList").textContent, /a\.txt, 2 KB/);
  await pressIn(h, "dataFileList", "Restore");
  assert.equal(JSON.stringify(h.log.storageCalls.filter((c) => c[0] === "restore")), JSON.stringify([["restore", "C:\\b\\2026-12-10\\x-a.txt"]]));
  assert.match(toast(h), /Put back C:\\notes\\a\.txt\. The version it replaced is saved as another backup\./);
});

test("Replaced files: Show opens the copy's folder", T, async () => {
  const h = await load({ disk: {}, fileBackups: [{ id: "i1", original: "C:\\a.txt", name: "a.txt", t: 1, size: 10 }] });
  await click(h, "dataFiles");
  await pressIn(h, "dataFileList", "Show");
  assert.equal(JSON.stringify(h.log.storageCalls.filter((c) => c[0] === "show")), JSON.stringify([["show", "i1"]]));
});

test("Replaced files: a cancelled dialog says nothing, a failure says why, an empty list says so", T, async () => {
  const rows = [{ id: "i", original: "C:\\a.txt", name: "a.txt", t: 1, size: 10 }];
  const cancelled = await load({ disk: {}, fileBackups: rows, restoreResult: { ok: false, cancelled: true } });
  await click(cancelled, "dataFiles");
  await pressIn(cancelled, "dataFileList", "Restore");
  assert.equal(toast(cancelled), "");
  const failed = await load({ disk: {}, fileBackups: rows, restoreResult: { ok: false, text: "The folder is gone." } });
  await click(failed, "dataFiles");
  await pressIn(failed, "dataFileList", "Restore");
  assert.match(toast(failed), /The folder is gone\./);
  const none = await load({ disk: {}, fileBackups: [] });
  await click(none, "dataFiles");
  assert.match(none.doc.getElementById("dataFileList").textContent, /No file has been replaced/);
});

test("Clean up attachments deletes only the files no chat or waiting message uses", T, async () => {
  const used = "20261209-101500-report.docx";
  const conv = chat(1);
  conv.messages[0].files = [{ path: "C:\\data\\attachments\\" + used, name: "report.docx" }];
  const files = [{ name: used, size: 1000000, t: 1 }, { name: "20261201-080000-old.xlsx", size: 500000, t: 1 }, { name: "20261202-080000-old2.pptx", size: 1000, t: 1 }];
  const h = await load({ disk: { conversations: JSON.stringify([conv]) }, attachmentFiles: files });
  await click(h, "dataAtt");
  assert.equal(JSON.stringify(h.log.storageCalls.filter((c) => c[0] === "remove")), JSON.stringify([["remove", ["20261201-080000-old.xlsx", "20261202-080000-old2.pptx"]]]));
  assert.match(toast(h), /Deleted 2 attached files \(1\.4 MB\)\./);
});

test("Clean up attachments: a file waiting in the message box counts as used", T, async () => {
  const h = await load({ disk: {}, attachmentFiles: [{ name: "20261209-000000-new.docx", size: 5, t: 1 }] });
  h.run("attachments.push({ file: 'C:\\\\data\\\\attachments\\\\20261209-000000-new.docx', name: 'new.docx', size: 5 })");
  await click(h, "dataAtt");
  assert.equal(h.log.storageCalls.filter((c) => c[0] === "remove").length, 0);
  assert.match(toast(h), /all used by a chat/);
});

test("Clean up attachments: nothing attached, or everything in use, deletes nothing", T, async () => {
  const none = await load({ disk: {}, attachmentFiles: [] });
  await click(none, "dataAtt");
  assert.match(toast(none), /No Office files have been attached/);
  const conv = chat(1);
  conv.messages[0].files = [{ path: "C:\\a\\x.docx", name: "x.docx" }];
  const h = await load({ disk: { conversations: JSON.stringify([conv]) }, attachmentFiles: [{ name: "x.docx", size: 2048, t: 1 }] });
  await click(h, "dataAtt");
  assert.equal(h.log.storageCalls.filter((c) => c[0] === "remove").length, 0);
  assert.match(toast(h), /1 attached file \(2 KB\), all used by a chat\./);
});

test("Clean up attachments: a cancelled confirmation says nothing", T, async () => {
  const h = await load({ disk: {}, attachmentFiles: [{ name: "x.docx", size: 2048, t: 1 }], removeResult: { ok: false, cancelled: true } });
  await click(h, "dataAtt");
  assert.equal(h.log.storageCalls.filter((c) => c[0] === "remove").length, 1);
  assert.equal(toast(h), "");
});

const WRITABLE = { enabled: true, ask: true, roots: [{ path: "C:\\notes", exists: true, writable: true }], askWrite: true };
const call = (id, args) => [{ id, name: "write_file", arguments: JSON.stringify(Object.assign({ path: "C:\\notes\\a.txt", content: "one\nTWO\n" }, args)) }];
function checkWith(extra) {
  return (req) => ({
    ok: true, text: "", summary: "",
    card: Object.assign({ tool: "write_file", action: req.args.overwrite ? "Replace" : "Create", path: "C:\\notes\\a.txt", exists: !!req.args.overwrite, oldSize: 10, newSize: 12, newLines: 3, encoding: "UTF-8", preview: "one\nTWO\n", previewCut: 0 }, extra),
    expect: { exists: false, path: "C:\\notes\\a.txt" },
  });
}

test("write_file's card for a replaced file shows the diff, and says how many lines were cut", T, async () => {
  const diff = [{ n: 1, t: " ", text: "one" }, { n: 2, t: "-", text: "two" }, { n: null, t: "+", text: "TWO" }];
  const h = await load({ tools: WRITABLE, check: checkWith({ diff, diffCut: 4 }) });
  await h.send("replace it");
  await h.done(call("c1", { overwrite: true }));
  const text = h.cardText();
  assert.match(text, /What changes in the file:/);
  assert.match(text, /2 - two/);
  assert.match(text, / {2}\+ TWO/);
  assert.match(text, /\[\.\.\. 4 more lines\]/);
  assert.doesNotMatch(text, /The new text/);
});

test("write_file's card for a new file shows the new text, and an unchanged file says so", T, async () => {
  const fresh = await load({ tools: WRITABLE, check: checkWith({}) });
  await fresh.send("make it");
  await fresh.done(call("c2", {}));
  assert.match(fresh.cardText(), /The new text:/);
  assert.doesNotMatch(fresh.cardText(), /What changes/);
  const same = await load({ tools: WRITABLE, check: checkWith({ diff: [] }) });
  await same.send("same");
  await same.done(call("c3", { overwrite: true }));
  assert.match(same.cardText(), /nothing changes/);
  assert.doesNotMatch(same.cardText(), /The new text:/);
});
