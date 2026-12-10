"use strict";
// Settings > Your chats, the part about files: the copies made before the model replaced a
// file (Restore), the attached Office files (Clean up), and the approval card's diff for a
// file that write_file replaces.

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers/page");
const { makeEvent } = require("./helpers/fakedom");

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
  conv.messages[0].files = [{ file: true, path: "C:\\data\\attachments\\" + used, name: "report.docx", size: 12345 }];
  const files = [{ name: used, size: 1000000, t: 1 }, { name: "20261201-080000-old.xlsx", size: 500000, t: 1 }, { name: "20261202-080000-old2.pptx", size: 1000, t: 1 }];
  const h = await load({ disk: { conversations: JSON.stringify([conv]) }, attachmentFiles: files });
  await click(h, "dataAtt");
  assert.equal(JSON.stringify(h.log.storageCalls.filter((c) => c[0] === "remove")), JSON.stringify([["remove", ["20261201-080000-old.xlsx", "20261202-080000-old2.pptx"]]]));
  assert.match(toast(h), /Deleted 2 attached files \(1\.4 MB\)\./);
});

test("Clean up attachments: a file waiting in the message box counts as used", T, async () => {
  const h = await load({ disk: {}, attachmentFiles: [{ name: "20261209-000000-new.docx", size: 5, t: 1 }] });
  h.run("attachments.push({ file: true, path: 'C:\\\\data\\\\attachments\\\\20261209-000000-new.docx', name: 'new.docx', size: 5 })");
  await click(h, "dataAtt");
  assert.equal(h.log.storageCalls.filter((c) => c[0] === "remove").length, 0);
  assert.match(toast(h), /all used by a chat/);
});

test("Clean up attachments: nothing attached, or everything in use, deletes nothing", T, async () => {
  const none = await load({ disk: {}, attachmentFiles: [] });
  await click(none, "dataAtt");
  assert.match(toast(none), /No Office files have been attached/);
  const conv = chat(1);
  conv.messages[0].files = [{ file: true, path: "C:\\a\\x.docx", name: "x.docx", size: 2048 }];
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

// ---------- attaching: Office files and images (F022, F158, F162, F207, F134, F201, F124, F159) ----------

// The main process's answers, as fileaccess-main.js gives them: a copy in the attachments folder.
const stubImport = (h, delayMs) => h.run(
  "window.api.pathForFile = (f) => 'C:/src/' + f.name;" +
  "window.api.importFile = (a) => new Promise((r) => setTimeout(() => r({ ok: true, path: 'C:/data/attachments/20261210-' + a.name, name: a.name }), " + (delayMs || 0) + "));");
// An image the page can (or cannot) decode: a reader that answers with a data URL, and an Image that loads or fails.
const stubImages = (h, mode) => h.run(
  "FileReader = class { readAsDataURL(f) { this.result = 'data:' + f.type + ';base64,AAAA'; setTimeout(() => this.onload(), 0); } };" +
  "Image = class { set src(v) { setTimeout(() => { if (" + JSON.stringify(mode) + " === 'fails') this.onerror(); else { this.naturalWidth = " + (mode === "converts" ? 100 : 0) + "; this.naturalHeight = " + (mode === "converts" ? 100 : 0) + "; this.onload(); } }, 0); } };");
const docFile = (name, size) => ({ name, size: size || 1000, type: "" });
const add = async (h, files) => { await h.run("addFiles(" + JSON.stringify(files) + ")"); await h.settle(); };
const sendText = async (h, text) => { h.doc.getElementById("input").value = text; h.doc.getElementById("sendBtn").click(); await h.settle(); };
const userText = (h) => { const u = h.lastStart().messages.filter((x) => x.role === "user"); return JSON.stringify(u[u.length - 1].content); };

test("an attached Office file reaches the model with its path, in every later request and in the export", T, async () => {
  const h = await load({ disk: {} });
  stubImport(h);
  await add(h, [docFile("report.docx", 12345)]);
  await sendText(h, "summarize this");
  assert.match(userText(h), /Attached file: C:\/data\/attachments\/20261210-report\.docx \(report\.docx\)/);
  assert.doesNotMatch(userText(h), /undefined/);
  await h.done();
  await sendText(h, "and the totals?");
  assert.match(JSON.stringify(h.lastStart().messages), /Attached file: C:\/data\/attachments\/20261210-report\.docx/, "sent again with the history");
  const md = h.run("convToMarkdown(currentConv())");
  assert.match(md, /attached file: report\.docx - C:\/data\/attachments\/20261210-report\.docx/);
  assert.doesNotMatch(md, /undefined/);
});

test("a chat stored by 1.4.0, with the path under the key 'file', is read too", T, async () => {
  const conv = chat(1);
  conv.messages[0].files = [{ file: "C:/data/attachments/20261209-old.docx", name: "old.docx", size: 5 }];
  const h = await load({ disk: { conversations: JSON.stringify([conv]) } });
  h.doc.querySelectorAll(".conv-item")[0].click();
  await h.settle();
  const sent = JSON.parse(h.run("JSON.stringify(buildApiMessages(currentConv(), currentConv().messages.length, false))"));
  assert.match(JSON.stringify(sent), /Attached file: C:\/data\/attachments\/20261209-old\.docx \(old\.docx\)/);
  assert.match(h.run("convToMarkdown(currentConv())"), /C:\/data\/attachments\/20261209-old\.docx/);
});

test("a sent message shows the Office file that went with it, and a message with only a file is named after the file", T, async () => {
  const h = await load({ disk: {} });
  stubImport(h);
  await add(h, [docFile("report.docx", 2048)]);
  await sendText(h, "");
  assert.equal(h.run("currentConv().title"), "report.docx");
  const shown = h.doc.querySelectorAll(".msg.user")[0].textContent;
  assert.match(shown, /report\.docx/);
  assert.match(shown, /2 KB/);
  assert.equal(h.doc.querySelectorAll(".msg-file").length, 1);
  // Typed text still names the chat, and an image-only message is still an "Image chat".
  const withText = await load({ disk: {} });
  stubImport(withText);
  await add(withText, [docFile("report.docx")]);
  await sendText(withText, "summarize this");
  assert.equal(withText.run("currentConv().title"), "summarize this");
  const img = await load({ disk: {} });
  stubImages(img, "decodes");
  await add(img, [{ name: "a.png", type: "image/png", size: 10 }]);
  await sendText(img, "");
  assert.equal(img.run("currentConv().title"), "Image chat");
});

test("images and Office files have their own limits", T, async () => {
  const h = await load({ disk: {} });
  stubImport(h);
  stubImages(h, "decodes");
  await add(h, [docFile("a.docx"), docFile("b.docx"), docFile("c.docx"), docFile("d.docx")]);
  await add(h, [{ name: "shot.png", type: "image/png", size: 1000 }]);
  assert.equal(h.run("attachments.filter((a) => !a.file).length"), 1, "four Word files do not use up the images");
  assert.equal(h.doc.querySelector(".toast"), null, "and nothing is said about a limit");
  await add(h, [1, 2, 3, 4].map((n) => ({ name: "p" + n + ".png", type: "image/png", size: 1000 })));
  assert.equal(h.run("attachments.filter((a) => !a.file).length"), 4, "four images");
  assert.match(h.doc.querySelector(".toast").textContent, /Up to 4 images/);
  assert.equal(h.run("attachments.filter((a) => a.file).length"), 4, "the files stay");
});

test("the limit of Office files holds while earlier ones are still being copied", T, async () => {
  const h = await load({ disk: {} });
  stubImport(h, 30);
  const batch = (tag) => Array.from({ length: 8 }, (_, i) => docFile(tag + i + ".docx"));
  const first = h.run("addFiles(" + JSON.stringify(batch("a")) + ")");
  await h.sleep(10);
  const second = h.run("addFiles(" + JSON.stringify(batch("b")) + ")");
  await first;
  await second;
  await h.settle();
  assert.equal(h.run("attachments.length"), 8);
  assert.match(h.doc.querySelector(".toast").textContent, /Up to 8 files/);
});

test("a message sent while a file is still being copied waits for it, instead of leaving it for the next one", T, async () => {
  const h = await load({ disk: {} });
  stubImport(h, 60);
  const adding = h.run("addFiles(" + JSON.stringify([docFile("big.xlsx", 150e6)]) + ")");
  await h.sleep(10);
  assert.equal(h.doc.querySelectorAll(".attach-chip").length, 1, "a placeholder shows the file is on its way");
  await sendText(h, "summarise the sheet");
  assert.equal(h.log.startChat.length, 0, "nothing is sent yet");
  assert.equal(h.doc.getElementById("input").value, "summarise the sheet", "the text is still in the box");
  assert.match(h.doc.querySelector(".toast").textContent, /attaching|copied|wait/i);
  await adding;
  await h.settle();
  await sendText(h, "summarise the sheet");
  assert.equal(h.log.startChat.length, 1);
  assert.match(userText(h), /big\.xlsx/);
});

test("an image the page cannot decode is refused, not attached as raw bytes", T, async () => {
  const h = await load({ disk: {} });
  stubImages(h, "fails");
  await add(h, [{ name: "gel.tif", type: "image/tiff", size: 1000000 }]);
  assert.equal(h.run("attachments.length"), 0);
  assert.match(h.doc.querySelector(".toast").textContent, /gel\.tif could not be read as an image/);
});

test("an image whose conversion throws is attached as it is, and the attaching does not stall", T, async () => {
  const h = await load({ disk: {} });
  stubImages(h, "converts"); // loads, then the canvas of this fake page has no getContext
  await add(h, [{ name: "a.png", type: "image/png", size: 10 }]);
  assert.equal(h.run("attachments.length"), 1);
  assert.match(h.run("attachments[0].url"), /^data:image\/png;base64,/);
});

test("only data: images are sent to the server", T, async () => {
  const png = "data:image/png;base64,QUJD";
  const conv = chat(1);
  conv.messages[0].images = [{ url: "http://attacker.example/beacon.png" }, { url: png, name: "a.png" }, { url: "file:///C:/secret.png" }, null, { url: 5 }];
  conv.messages.push({ role: "assistant", content: "ok" });
  const h = await load({ disk: { conversations: JSON.stringify([conv]) } });
  h.doc.querySelectorAll(".conv-item")[0].click();
  await h.settle();
  const sent = JSON.parse(h.run("JSON.stringify(buildApiMessages(currentConv(), currentConv().messages.length, false))"));
  const urls = sent[1].content.filter((p) => p.type === "image_url").map((p) => p.image_url.url);
  assert.deepEqual(urls, [png]);
  h.run("server.backend = 'ollama'");
  const ollama = JSON.parse(h.run("JSON.stringify(buildApiMessages(currentConv(), currentConv().messages.length, false))"));
  assert.deepEqual(ollama[1].images, ["QUJD"]);
});

// types: the text types on the clipboard; values: what getData returns for them (as a real clipboard does).
const clip = (types, files, values) => ({
  items: [...types.map((type) => ({ kind: "string", type })), ...(files || []).map((f) => ({ kind: "file", type: f.type, getAsFile: () => f }))],
  getData: (type) => (values && values[type]) || "",
});
const CELLS = { "text/plain": "a\tb\n1\t2", "text/html": "<html><body><!--StartFragment--><table><tr><td>a</td><td>b</td></tr><tr><td>1</td><td>2</td></tr></table><!--EndFragment--></body></html>" };
const paste = (h, data, target) => {
  const ev = makeEvent("paste", { clipboardData: data, target: target || h.doc.getElementById("input") });
  h.doc.dispatchEvent(ev);
  return ev;
};

test("a clipboard with text and a picture (cells copied from a spreadsheet) pastes as text", T, async () => {
  const h = await load({ disk: {} });
  stubImages(h, "decodes");
  const png = { name: "image.png", type: "image/png", size: 10 };
  const cells = paste(h, clip(["text/plain", "text/html"], [png], CELLS));
  assert.equal(cells.defaultPrevented, false, "the browser pastes the text");
  await h.sleep(40);
  assert.equal(h.run("attachments.length"), 0);
  const shot = paste(h, clip([], [png]));
  assert.equal(shot.defaultPrevented, true, "a picture alone is attached");
  await h.sleep(40);
  assert.equal(h.run("attachments.length"), 1);
  stubImport(h);
  const docx = paste(h, clip(["text/plain"], [{ name: "r.docx", type: "", size: 10 }]));
  assert.equal(docx.defaultPrevented, true, "an Office file is attached even when the clipboard names it as text");
});

test("\"Copy image\" in a web page (its address as text, an <img> as html, the picture) attaches the picture", T, async () => {
  const h = await load({ disk: {} });
  stubImages(h, "decodes");
  const png = { name: "image.png", type: "image/png", size: 10 };
  const url = "https://example.org/gel.png";
  const copied = paste(h, clip(["text/plain", "text/html", "text/uri-list"], [png], { "text/plain": url, "text/html": "<meta charset='utf-8'><img src=\"" + url + "\">" }));
  assert.equal(copied.defaultPrevented, true, "the picture is attached, the address is not pasted");
  await h.sleep(40);
  assert.equal(h.run("attachments.length"), 1);
  // The same, with the html wrapped as a Windows clipboard wraps it (comments, head, body).
  const wrapped = "<html><head><title></title><style>img{border:0}</style></head><body>\r\n<!--StartFragment--><img src=\"" + url + "\" alt=\"\">&nbsp;<!--EndFragment-->\r\n</body></html>";
  const win = paste(h, clip(["text/plain", "text/html"], [png], { "text/plain": url, "text/html": wrapped }));
  assert.equal(win.defaultPrevented, true);
  await h.sleep(40);
  assert.equal(h.run("attachments.length"), 2);
});

test("a selection that has words next to its picture, and cells with a picture in them, still paste as text", T, async () => {
  const h = await load({ disk: {} });
  stubImages(h, "decodes");
  const png = { name: "image.png", type: "image/png", size: 10 };
  const words = paste(h, clip(["text/plain", "text/html"], [png], { "text/plain": "Figure 1: the gel", "text/html": "<p>Figure 1: the gel</p><img src=\"https://example.org/gel.png\">" }));
  assert.equal(words.defaultPrevented, false, "words and a picture: the words are meant");
  const cell = paste(h, clip(["text/plain", "text/html"], [png], { "text/plain": "", "text/html": "<table><tr><td><img src=\"https://example.org/gel.png\"></td></tr></table>" }));
  assert.equal(cell.defaultPrevented, false, "a table is text, whatever is in its cells");
  await h.sleep(40);
  assert.equal(h.run("attachments.length"), 0);
  // An <img> in the html with no picture on the clipboard has nothing to attach: the browser pastes.
  const bare = paste(h, clip(["text/plain", "text/html"], [], { "text/plain": "https://example.org/gel.png", "text/html": "<img src=\"https://example.org/gel.png\">" }));
  assert.equal(bare.defaultPrevented, false);
});

// ---------- an attached file needs the file tools (F218) ----------

test("attaching an Office file while the file tools are off says what to turn on", T, async () => {
  const off = await load({ disk: {}, tools: { enabled: false, ask: true, roots: [] } });
  stubImport(off);
  await add(off, [docFile("report.docx")]);
  assert.equal(off.run("attachments.length"), 1, "the file is attached all the same");
  assert.match(toast(off), /Files/);
  assert.match(toast(off), /folder/);
  const on = await load({ disk: {} });
  stubImport(on);
  await add(on, [docFile("report.docx")]);
  assert.equal(toast(on), "", "with the tools on there is nothing to say");
  // A file of the same drop that could not be attached is not covered up by the reminder.
  const both = await load({ disk: {}, tools: { enabled: false, ask: true, roots: [] } });
  stubImport(both);
  await add(both, [docFile("ok.docx"), docFile("big.docx", 300 * 1024 * 1024)]);
  assert.equal(both.run("attachments.length"), 1);
  assert.match(toast(both), /over 200 MB/);
});

test("the request tells the model to read an attached file with its tools only when it has them", T, async () => {
  const conv = chat(1);
  conv.messages[0].files = [{ file: true, path: "C:/att/r.docx", name: "r.docx", size: 5 }];
  const h = await load({ disk: { conversations: JSON.stringify([conv]) } });
  h.doc.querySelectorAll(".conv-item")[0].click();
  await h.settle();
  const asked = (tools) => JSON.stringify(JSON.parse(h.run("JSON.stringify(buildApiMessages(currentConv(), currentConv().messages.length, " + tools + "))")));
  const withTools = asked(true);
  assert.match(withTools, /Attached file: C:\/att\/r\.docx \(r\.docx\) - read it with the file tools/);
  const without = asked(false);
  assert.doesNotMatch(without, /read it with the file tools/, "a tool that is not offered is not recommended");
  assert.match(without, /Attached file: C:\/att\/r\.docx \(r\.docx\)/, "the file is still named");
  assert.match(without, /cannot be read/);
});

test("a new chat is named after the first line of what was sent, not after all of it", T, async () => {
  const h = await load({ disk: {} });
  await h.send("\n\nfirst line\nsecond");
  assert.equal(h.run("currentConv().title"), "first line");
  const again = await load({ disk: {} });
  await again.send("alpha\n\n\nbeta and more");
  assert.equal(again.run("currentConv().title"), "alpha");
});
