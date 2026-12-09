"use strict";
// The write tools (writetools.js) under plain Node: where they may write, what they refuse,
// the backups, the encodings and line ends they keep, the approval card's look ahead
// ("check" mode) and the guard against a card that went stale (expect). Junctions and links
// are made where the system allows it; the Windows name rules run only on Windows.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const wt = require("../writetools");
const ft = require("../filetools");

const WIN = process.platform === "win32";
const winOnly = { skip: WIN ? false : "Windows path rules" };
const ch = (...codes) => String.fromCharCode(...codes);

// ---------- the folders ----------

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-wt-")));
const root = path.join(base, "root");        // writable, first in the list
const second = path.join(base, "second");    // writable
const outside = path.join(base, "outside");  // not in the list
const own = path.join(root, "chat-data");    // stands in for the app's own data folder
const backups = path.join(base, "backups");
for (const d of [root, second, outside, own]) fs.mkdirSync(d, { recursive: true });

test.after(() => fs.rmSync(base, { recursive: true, force: true }));

function put(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
  return p;
}
const opts = (extra) => Object.assign({ roots: [root, second], denyDirs: [own], backupDir: backups, mode: "run" }, extra);
const run = (name, args, extra) => wt.runWriteTool(name, args, opts(extra));
const check = (name, args, extra) => wt.runWriteTool(name, args, opts(Object.assign({ mode: "check" }, extra)));
// A folder of its own for a test, and the options for a list of chosen folders.
let made = 0;
const mk = (name) => {
  const d = path.join(base, name + "-" + ++made);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const optsFor = (roots, extra) => Object.assign({ roots, denyDirs: [own], backupDir: backups, mode: "run" }, extra);
const read = (p) => fs.readFileSync(p, "utf8");
const savedAs = (text) => {
  const m = /^The previous version was saved as (.+)\.$/m.exec(text);
  return m ? m[1] : null;
};
const utf16 = (s) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, "utf16le")]);

// Junctions need no special rights on Windows; elsewhere a directory symlink stands in.
function link(target, at) {
  try {
    fs.symlinkSync(target, at, WIN ? "junction" : "dir");
    return true;
  } catch (e) {
    return false;
  }
}

// ---------- the definitions ----------

test("the write tools and their arguments", () => {
  assert.deepEqual(wt.WRITE_TOOL_NAMES, ["write_file", "edit_file", "write_docx", "write_xlsx", "write_pptx"]);
  for (const d of wt.WRITE_TOOL_DEFS) {
    assert.equal(d.type, "function");
    assert.equal(d.function.parameters.type, "object");
    for (const r of d.function.parameters.required) assert.ok(d.function.parameters.properties[r], d.function.name + " " + r);
  }
});

// ---------- write_file ----------

test("write_file creates a new UTF-8 file, and the folders on the way", async () => {
  const p = path.join(root, "a", "b", "new.txt");
  const r = await run("write_file", { path: p, content: "héllo\nwörld ✓ 😀\n" });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /^Created /);
  assert.match(r.text, /2 lines, UTF-8\)/);
  assert.match(r.summary, /^Created new\.txt \(/);
  assert.equal(fs.readFileSync(p, "utf8"), "héllo\nwörld ✓ 😀\n");
  assert.notEqual(fs.readFileSync(p)[0], 0xef, "no BOM on a new file");
  assert.equal(savedAs(r.text), null, "nothing to back up");
});

test("a relative path goes in the first writable folder, and other argument names work", async () => {
  const r = await run("write_file", { file_path: "rel.txt", text: 42 });
  assert.equal(r.ok, true, r.text);
  assert.equal(fs.readFileSync(path.join(root, "rel.txt"), "utf8"), "42");
  const r2 = await run("write_file", { path: path.join(second, "two.md"), contents: "" });
  assert.equal(r2.ok, true, r2.text);
  assert.equal(fs.readFileSync(path.join(second, "two.md"), "utf8"), "");
});

test("a new .bat or .cmd file gets Windows line ends", async () => {
  const p = path.join(root, "go.bat");
  const r = await run("write_file", { path: p, content: "@echo off\necho hi\n" });
  assert.equal(r.ok, true, r.text);
  assert.equal(fs.readFileSync(p, "utf8"), "@echo off\r\necho hi\r\n");
});

test("write_file does not replace a file unless asked, and backs it up when it does", async () => {
  const p = put(path.join(root, "old.txt"), "old\n");
  const no = await run("write_file", { path: p, content: "new\n" });
  assert.equal(no.ok, false);
  assert.match(no.text, /already exists/);
  assert.match(no.text, /overwrite: true/);
  assert.equal(fs.readFileSync(p, "utf8"), "old\n");

  const yes = await run("write_file", { path: p, content: "new\n", force: true });
  assert.equal(yes.ok, true, yes.text);
  assert.match(yes.text, /^Replaced /);
  assert.equal(fs.readFileSync(p, "utf8"), "new\n");
  const saved = savedAs(yes.text);
  assert.ok(saved, yes.text);
  assert.equal(fs.readFileSync(saved, "utf8"), "old\n");
  assert.match(path.basename(path.dirname(saved)), /^\d{4}-\d{2}-\d{2}$/);
  assert.match(path.basename(saved), /^\d{6}-\d{3}(-\d+)?-old\.txt$/);
  assert.ok(saved.startsWith(backups + path.sep));
  // No temporary file is left next to it.
  assert.deepEqual(fs.readdirSync(root).filter((n) => n.endsWith(".tmp")), []);
});

test("two backups of the same file in a row do not overwrite each other", async () => {
  const p = put(path.join(root, "twice.txt"), "one\n");
  const a = await run("write_file", { path: p, content: "two\n", overwrite: true });
  const b = await run("write_file", { path: p, content: "three\n", overwrite: true });
  assert.equal(a.ok && b.ok, true, a.text + b.text);
  assert.notEqual(savedAs(a.text), savedAs(b.text));
  assert.equal(fs.readFileSync(savedAs(a.text), "utf8"), "one\n");
  assert.equal(fs.readFileSync(savedAs(b.text), "utf8"), "two\n");
});

test("without a backup folder the file is still replaced, and no backup is claimed", async () => {
  const p = put(path.join(root, "nobackup.txt"), "x\n");
  const r = await run("write_file", { path: p, content: "y\n", overwrite: true }, { backupDir: undefined });
  assert.equal(r.ok, true, r.text);
  assert.equal(savedAs(r.text), null);
  assert.equal(fs.readFileSync(p, "utf8"), "y\n");
});

test("a replaced file keeps its encoding and its line ends", async () => {
  const u16 = put(path.join(root, "u16.txt"), utf16("a\r\nb\r\n"));
  let r = await run("write_file", { path: u16, content: "one\ntwo\n", overwrite: true });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /UTF-16/);
  assert.deepEqual(fs.readFileSync(u16), utf16("one\r\ntwo\r\n"));

  const bom = put(path.join(root, "bom.txt"), Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0a]));
  r = await run("write_file", { path: bom, content: "é\n", overwrite: true });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /UTF-8 with BOM/);
  assert.deepEqual(fs.readFileSync(bom), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("é\n", "utf8")]));

  // Windows-1252: written back as Windows-1252 while it can hold the text.
  const cp = put(path.join(root, "cp.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  r = await run("write_file", { path: cp, content: "déjà vu\n", overwrite: true });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /Windows-1252/);
  assert.deepEqual(fs.readFileSync(cp), Buffer.from([0x64, 0xe9, 0x6a, 0xe0, 0x20, 0x76, 0x75, 0x0a]));
  // ... and as UTF-8, with a note, when it cannot.
  r = await run("write_file", { path: cp, content: "caf" + ch(0xe9) + " ✓\n", overwrite: true });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /saved as UTF-8/);
  assert.equal(fs.readFileSync(cp, "utf8"), "café ✓\n");
});

// ---------- edit_file ----------

test("edit_file replaces one occurrence, backs up, and shows the lines around it", async () => {
  const p = put(path.join(root, "greek.txt"), "alpha\nbeta\ngamma\n");
  const r = await run("edit_file", { path: p, old_string: "beta", new_string: "BETA" });
  assert.equal(r.ok, true, r.text);
  assert.equal(fs.readFileSync(p, "utf8"), "alpha\nBETA\ngamma\n");
  assert.match(r.text, /^Edited .*replaced 1 occurrence \(UTF-8\)\./);
  assert.match(r.text, /1: alpha\n2: BETA\n3: gamma/);
  assert.equal(fs.readFileSync(savedAs(r.text), "utf8"), "alpha\nbeta\ngamma\n");
  assert.equal(r.summary, "Edited greek.txt: 1 change");
});

test("edit_file wants a unique match unless replace_all is set", async () => {
  const p = put(path.join(root, "xs.txt"), "x\nx\nx\n");
  const no = await run("edit_file", { path: p, old_text: "x", new_text: "y" });
  assert.equal(no.ok, false);
  assert.match(no.text, /occurs 3 times .*\(lines 1, 2, 3\)/);
  assert.equal(fs.readFileSync(p, "utf8"), "x\nx\nx\n");
  const yes = await run("edit_file", { path: p, old_text: "x", new_text: "y", replace_all: true });
  assert.equal(yes.ok, true, yes.text);
  assert.match(yes.text, /replaced 3 occurrences/);
  assert.equal(fs.readFileSync(p, "utf8"), "y\ny\ny\n");
});

test("edit_file explains why old_text was not found", async () => {
  const p = put(path.join(root, "spaces.txt"), "alpha  \nbeta\n");
  let r = await run("edit_file", { path: p, old_text: "alpha\nbeta", new_text: "z" });
  assert.equal(r.ok, false);
  assert.match(r.text, /spaces at the ends of lines/);
  r = await run("edit_file", { path: p, old_text: "1: alpha", new_text: "z" });
  assert.match(r.text, /line numbers that read_file adds/);
  r = await run("edit_file", { path: p, old_text: "omega", new_text: "z" });
  assert.match(r.text, /Read the file again/);
  assert.equal(fs.readFileSync(p, "utf8"), "alpha  \nbeta\n");
});

test("edit_file refuses what it cannot do", async () => {
  const p = put(path.join(root, "e.txt"), "abc\n");
  let r = await run("edit_file", { path: p, old_text: "abc", new_text: "abc" });
  assert.match(r.text, /are the same/);
  r = await run("edit_file", { path: p, old_text: "", new_text: "x" });
  assert.match(r.text, /old_text is empty/);
  r = await run("edit_file", { path: p, new_text: "x" });
  assert.match(r.text, /old_text is required/);
  r = await run("edit_file", { path: path.join(root, "missing.txt"), old_text: "a", new_text: "b" });
  assert.match(r.text, /^Error: Not found: .*use write_file to create one/);
  const bin = put(path.join(root, "blob.txt"), Buffer.from([0x61, 0, 0x62]));
  r = await run("edit_file", { path: bin, old_text: "a", new_text: "b" });
  assert.match(r.text, /binary file/);
  assert.equal(fs.readFileSync(p, "utf8"), "abc\n");
});

test("edit_file in a file with Windows line ends matches bare line ends and keeps \\r\\n", async () => {
  const p = put(path.join(root, "crlf.txt"), "a\r\nb\r\nc\r\n");
  const r = await run("edit_file", { path: p, old_text: "a\nb", new_text: "A\nB" });
  assert.equal(r.ok, true, r.text);
  assert.equal(fs.readFileSync(p, "utf8"), "A\r\nB\r\nc\r\n");
});

test("edit_file keeps UTF-16 and Windows-1252", async () => {
  const u = put(path.join(root, "e16.txt"), utf16("hello world\r\n"));
  let r = await run("edit_file", { path: u, old_text: "world", new_text: "wörld" });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(fs.readFileSync(u), utf16("hello wörld\r\n"));
  const c = put(path.join(root, "e1252.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  r = await run("edit_file", { path: c, old_text: "café", new_text: "thé" });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(fs.readFileSync(c), Buffer.from([0x74, 0x68, 0xe9, 0x0a]));
});

// ---------- check mode and the stale-card guard ----------

// Every file in the backup folder, at any depth.
function backupFiles() {
  if (!fs.existsSync(backups)) return [];
  return fs.readdirSync(backups, { recursive: true }).filter((n) => fs.statSync(path.join(backups, n)).isFile()).sort();
}

test("check mode writes nothing and returns the card and the file's state", async () => {
  const backupsBefore = backupFiles();
  const dir = path.join(root, "not", "yet");
  let r = await check("write_file", { path: path.join(dir, "n.txt"), content: "x".repeat(5000) });
  assert.equal(r.ok, true, r.text);
  assert.equal(r.card.tool, "write_file");
  assert.equal(r.card.action, "Create");
  assert.equal(r.card.newFolders, true);
  assert.equal(r.card.preview.length, 4000);
  assert.equal(r.card.previewCut, 1000);
  // The file the card shows is part of what the run compares against.
  assert.equal(r.card.path, path.join(dir, "n.txt"));
  assert.deepEqual(r.expect, { exists: false, path: path.join(dir, "n.txt") });
  assert.equal(fs.existsSync(path.join(root, "not")), false);

  const p = put(path.join(root, "card.txt"), "alpha\nbeta\ngamma\n");
  r = await check("write_file", { path: p, content: "new\n", overwrite: true });
  assert.equal(r.card.action, "Replace");
  assert.equal(r.card.exists, true);
  assert.equal(r.card.oldSize, 17);
  assert.equal(r.expect.exists, true);
  assert.equal(r.expect.size, 17);
  assert.equal(typeof r.expect.mtimeMs, "number");

  r = await check("edit_file", { path: p, old_text: "beta", new_text: "BETA" });
  assert.equal(r.ok, true, r.text);
  assert.equal(r.card.tool, "edit_file");
  assert.equal(r.card.count, 1);
  assert.deepEqual(r.card.diff, [
    { n: 1, t: " ", text: "alpha" },
    { n: 2, t: "-", text: "beta" },
    { n: null, t: "+", text: "BETA" },
    { n: 3, t: " ", text: "gamma" },
  ]);
  assert.equal(fs.readFileSync(p, "utf8"), "alpha\nbeta\ngamma\n");
  assert.equal(r.expect.path, p);
  assert.deepEqual(backupFiles(), backupsBefore, "a check makes no backup");
});

test("check mode refuses what run mode would refuse", async () => {
  const p = put(path.join(root, "exists.txt"), "x\n");
  let r = await check("write_file", { path: p, content: "y" });
  assert.equal(r.ok, false);
  assert.match(r.text, /already exists/);
  r = await check("edit_file", { path: p, old_text: "nope", new_text: "y" });
  assert.equal(r.ok, false);
  assert.match(r.text, /was not found/);
  assert.equal(r.card, undefined);
});

test("a run with the card's expect refuses when the file changed in between", async () => {
  const p = put(path.join(root, "stale.txt"), "v1\n");
  let c = await check("write_file", { path: p, content: "mine\n", overwrite: true });
  fs.appendFileSync(p, "someone else\n");
  let r = await run("write_file", { path: p, content: "mine\n", overwrite: true }, { expect: c.expect });
  assert.equal(r.ok, false);
  assert.match(r.text, /changed after the user was asked/);
  assert.equal(fs.readFileSync(p, "utf8"), "v1\nsomeone else\n");

  // edit_file on a file that was removed: there is nothing to edit.
  c = await check("edit_file", { path: p, old_text: "v1", new_text: "v2" });
  fs.rmSync(p);
  r = await run("edit_file", { path: p, old_text: "v1", new_text: "v2" }, { expect: c.expect });
  assert.equal(r.ok, false);
  assert.match(r.text, /Not found/);

  // write_file promised to replace a file that was then removed: nothing is created.
  const g = put(path.join(root, "gone.txt"), "v1\n");
  c = await check("write_file", { path: g, content: "mine\n", overwrite: true });
  assert.equal(c.expect.exists, true);
  fs.rmSync(g);
  r = await run("write_file", { path: g, content: "mine\n", overwrite: true }, { expect: c.expect });
  assert.equal(r.ok, false);
  assert.match(r.text, /changed after the user was asked \(it was removed by something else\)/);
  assert.equal(fs.existsSync(g), false);

  // A file that appears after the card promised a new one.
  const q = path.join(root, "appears.txt");
  c = await check("write_file", { path: q, content: "mine\n", overwrite: true });
  assert.deepEqual(c.expect, { exists: false, path: q });
  put(q, "theirs\n");
  r = await run("write_file", { path: q, content: "mine\n", overwrite: true }, { expect: c.expect });
  assert.equal(r.ok, false);
  assert.match(r.text, /changed after the user was asked/);
  assert.equal(fs.readFileSync(q, "utf8"), "theirs\n");

  // Unchanged: it goes through.
  const s = put(path.join(root, "same.txt"), "v1\n");
  c = await check("edit_file", { path: s, old_text: "v1", new_text: "v2" });
  r = await run("edit_file", { path: s, old_text: "v1", new_text: "v2" }, { expect: c.expect });
  assert.equal(r.ok, true, r.text);
  assert.equal(fs.readFileSync(s, "utf8"), "v2\n");
});

// ---------- refusals ----------

test("only inside the writable folders", async () => {
  let r = await run("write_file", { path: path.join(outside, "x.txt"), content: "x" });
  assert.match(r.text, /outside the folders you may write to/);
  r = await run("write_file", { path: root + path.sep + ".." + path.sep + "outside" + path.sep + "y.txt", content: "x" });
  assert.match(r.text, /outside the folders you may write to/);
  r = await run("write_file", { path: "../outside/z.txt", content: "x" });
  assert.match(r.text, /outside the folders you may write to/);
  assert.deepEqual(fs.readdirSync(outside), []);
  r = await run("write_file", { path: root, content: "x" });
  assert.match(r.text, /is a folder you may write in, not a file/);
  fs.mkdirSync(path.join(root, "afolder"), { recursive: true });
  r = await run("write_file", { path: path.join(root, "afolder"), content: "x", overwrite: true });
  assert.match(r.text, /is a folder, not a file/);
  r = await wt.runWriteTool("write_file", { path: path.join(root, "q.txt"), content: "x" }, { roots: [], mode: "run" });
  assert.match(r.text, /There is no folder you may write to/);
});

test("never private files, the app's own data, or files that are not text", async () => {
  for (const rel of [".env", ".env.local", "id_ed25519", "keys/server.pem", ".ssh/config", ".aws/credentials"]) {
    const r = await run("write_file", { path: path.join(root, rel), content: "x" });
    assert.equal(r.ok, false, rel);
    assert.match(r.text, /private file or folder/, rel);
  }
  assert.equal(fs.existsSync(path.join(root, ".env")), false);
  assert.equal(fs.existsSync(path.join(root, ".ssh")), false);
  const ok = await run("write_file", { path: path.join(root, ".env.example"), content: "A=\n" });
  assert.equal(ok.ok, true, ok.text);

  let r = await run("write_file", { path: path.join(own, "history.txt"), content: "x" });
  assert.equal(r.ok, false);
  assert.match(r.text, /own data folder/);
  r = await check("write_file", { path: path.join(own, "deeper", "h.txt"), content: "x" });
  assert.equal(r.ok, false, "the card is refused as well");
  assert.deepEqual(fs.readdirSync(own), []);

  for (const name of ["paper.pdf", "report.docx", "tool.exe", "photo.png"]) {
    r = await run("write_file", { path: path.join(root, name), content: "x" });
    assert.equal(r.ok, false, name);
    assert.match(r.text, /write text files only/, name);
  }
});

test("bad text is refused before anything is written", async () => {
  const p = path.join(root, "bad.txt");
  let r = await run("write_file", { path: p, content: "a" + ch(0) + "b" });
  assert.match(r.text, /NUL character/);
  r = await run("write_file", { path: p });
  assert.match(r.text, /content is required/);
  r = await run("write_file", { path: p, content: { a: 1 } });
  assert.match(r.text, /content must be text/);
  r = await run("write_file", { path: p, content: "x".repeat(wt.WRITE_LIMITS.contentChars + 1) });
  assert.match(r.text, /content is too long/);
  r = await run("write_file", { content: "x" });
  assert.match(r.text, /A path is needed|path is required/);
  r = await run("delete_file", { path: p });
  assert.match(r.text, /there is no tool named "delete_file"/);
  assert.equal(fs.existsSync(p), false);
});

test("Windows name rules", winOnly, async () => {
  for (const name of ["trailing.", "dir \\x.txt", "dot.\\x.txt", "a:b.txt", "NUL", "COM1.txt", "prn.log", "lpt9", "aux\\x.txt",
    "com" + ch(0xb9) + ".md", "CONOUT$.txt", "q?.txt"]) {
    const r = await run("write_file", { path: root + "\\" + name, content: "x" });
    assert.equal(r.ok, false, name);
  }
  // Only the whole first part is reserved.
  for (const name of ["console.txt", "com10.txt", "nul_results.csv"]) {
    const r = await run("write_file", { path: root + "\\" + name, content: "x" });
    assert.equal(r.ok, true, name + ": " + r.text);
  }
  // Spaces around the whole path are trimmed, as a typing slip, not refused.
  const r = await run("write_file", { path: root + "\\spaced.txt  ", content: "x" });
  assert.equal(r.ok, true, r.text);
  assert.equal(fs.readFileSync(path.join(root, "spaced.txt"), "utf8"), "x");
});

test("a folder that does not exist yet inside the app's data is refused before it is made", async () => {
  const deep = path.join(own, "made", "by", "model");
  for (const mode of ["check", "run"]) {
    const r = await wt.runWriteTool("write_file", { path: path.join(deep, "x.txt"), content: "x" }, opts({ mode }));
    assert.equal(r.ok, false, mode);
    assert.match(r.text, /own data folder/, mode);
  }
  assert.equal(fs.existsSync(path.join(own, "made")), false);
});

test("a lone surrogate in the text comes back well formed on the card", async () => {
  const r = await check("write_file", { path: path.join(root, "sur.txt"), content: "a" + ch(0xd800) + "b" });
  assert.equal(r.ok, true, r.text);
  assert.equal(r.card.preview, "a" + ch(0xfffd) + "b");
});

// ---------- links ----------

test("nothing is written through a link out of the folders", async (t) => {
  const j = path.join(root, "jout");
  if (!link(outside, j)) return t.skip("cannot make a junction or link here");
  const r = await run("write_file", { path: path.join(j, "x.txt"), content: "x" });
  assert.equal(r.ok, false);
  assert.match(r.text, /outside the allowed folders/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("a link that stays inside the folders may be written through, to the real folder", async (t) => {
  fs.mkdirSync(path.join(root, "realsub"), { recursive: true });
  const j = path.join(root, "jin");
  if (!link(path.join(root, "realsub"), j)) return t.skip("cannot make a junction or link here");
  const r = await run("write_file", { path: path.join(j, "y.txt"), content: "y" });
  assert.equal(r.ok, true, r.text);
  assert.equal(fs.readFileSync(path.join(root, "realsub", "y.txt"), "utf8"), "y");
  assert.ok(r.text.includes(path.join(root, "realsub", "y.txt")), r.text);
});

test("a link or junction on the way whose folder is gone is refused by the check, not only by the run", async (t) => {
  const dir = mk("dangle");
  const gone = path.join(dir, "gone");
  fs.mkdirSync(gone);
  if (!link(gone, path.join(dir, "j"))) return t.skip("cannot make a junction or link here");
  fs.rmdirSync(gone);
  for (const p of [path.join(dir, "j", "x.txt"), path.join(dir, "j", "sub", "x.txt")]) {
    for (const mode of ["check", "run"]) {
      const r = await wt.runWriteTool("write_file", { path: p, content: "x" }, optsFor([dir], { mode }));
      assert.equal(r.ok, false, p + " " + mode);
      assert.match(r.text, /link or junction to a folder that does not exist/, r.text);
      assert.ok(r.text.includes(path.join(dir, "j")), r.text);
    }
  }
  assert.deepEqual(fs.readdirSync(dir), ["j"]);
});

test("a junction at the end of the path is refused whether or not its folder is there, and is left as it is", winOnly, async () => {
  // Windows follows a junction even when it creates a file: through one whose folder is gone
  // it makes that folder, here in a read-only folder, in the writable one, or outside both.
  const W = mk("lastj-w");
  const R = mk("lastj-r");
  const out = mk("lastj-out");
  const junction = (target, at, keep) => {
    fs.mkdirSync(target, { recursive: true });
    fs.symlinkSync(target, at, "junction");
    if (!keep) fs.rmdirSync(target);
  };
  junction(path.join(R, "gone"), path.join(W, "toR"));
  junction(path.join(W, "gone"), path.join(W, "toW"));
  junction(path.join(out, "gone"), path.join(W, "toOut"));
  junction(path.join(W, "there"), path.join(W, "toThere"), true);
  const names = ["toR", "toW", "toOut", "toThere"];
  for (const name of names) {
    for (const p of [path.join(W, name), name]) {
      for (const mode of ["check", "run"]) {
        for (const [tool, args] of [
          ["write_file", { path: p, content: "planted\n" }],
          ["write_file", { path: p, content: "planted\n", overwrite: true }],
          ["edit_file", { path: p, old_text: "a", new_text: "b" }],
        ]) {
          const r = await wt.runWriteTool(tool, args, optsFor([W, R], { writable: [W], mode }));
          assert.equal(r.ok, false, tool + " " + p + " " + mode);
          assert.match(r.text, name === "toOut" ? /outside the allowed folders/ : /is a link or junction, and these tools do not write through links/, r.text);
          assert.equal(r.card, undefined);
        }
      }
    }
  }
  for (const name of names) assert.ok(fs.lstatSync(path.join(W, name)).isSymbolicLink(), name + " is still a junction");
  assert.deepEqual(fs.readdirSync(W).sort(), ["there", "toOut", "toR", "toThere", "toW"]);
  assert.deepEqual([fs.readdirSync(R), fs.readdirSync(out), fs.readdirSync(path.join(W, "there"))], [[], [], []]);
});

test("a symbolic link at the end of the path is refused whether or not what it leads to is there (where links can be made)", async (t) => {
  const dir = mk("lasts");
  const made = [];
  for (const [name, type] of [["dirlink", "dir"], ["filelink", "file"]]) {
    try {
      fs.symlinkSync(path.join(dir, "gone-" + name), path.join(dir, name), type);
      made.push(name);
    } catch (e) { /* symbolic links need Developer Mode or admin rights on Windows */ }
  }
  if (!made.length) return t.skip("symbolic links need Developer Mode or admin rights here");
  for (const name of made) {
    for (const mode of ["check", "run"]) {
      for (const overwrite of [false, true]) {
        const r = await wt.runWriteTool("write_file", { path: path.join(dir, name), content: "planted\n", overwrite }, optsFor([dir], { mode }));
        assert.equal(r.ok, false, name + " " + mode);
        assert.match(r.text, /is a link or junction, and these tools do not write through links/, r.text);
      }
    }
    assert.ok(fs.lstatSync(path.join(dir, name)).isSymbolicLink(), name + " is still a link");
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), made.slice().sort(), "nothing was made where the links lead");
});

test("a link that leads nowhere, inside a refused folder, gets that folder's refusal like any other name there", async (t) => {
  // A refused place answers the same whatever is in it: here a private folder and the app's
  // data folder, both reached through a link inside the writable folder.
  const W = mk("refused");
  const ssh = path.join(W, ".ssh");
  const data = path.join(W, "appdata");
  put(path.join(ssh, "config"), "Host work\n");
  fs.mkdirSync(data);
  if (!link(ssh, path.join(W, "keys")) || !link(data, path.join(W, "ad"))) return t.skip("cannot make a junction or link here");
  for (const dir of [ssh, data]) {
    const gone = path.join(W, "gone-" + path.basename(dir));
    fs.mkdirSync(gone);
    assert.ok(link(gone, path.join(dir, "old")));
    fs.rmdirSync(gone);
  }
  for (const [via, msg] of [["keys", /private file or folder/], ["ad", /own data folder/]]) {
    for (const name of ["old", "nothere", "config"]) {
      for (const p of [path.join(W, via, name, "x.txt"), path.join(W, via, name)]) {
        for (const mode of ["check", "run"]) {
          const r = await wt.runWriteTool("write_file", { path: p, content: "x\n" }, optsFor([W], { denyDirs: [data], mode }));
          assert.equal(r.ok, false, p + " " + mode);
          assert.match(r.text, msg, p + " " + mode + ": " + r.text);
        }
      }
    }
  }
  assert.deepEqual([fs.readdirSync(ssh).sort(), fs.readdirSync(data)], [["config", "old"], ["old"]]);
});

test("a file that is itself a link is not written through", async (t) => {
  const target = put(path.join(root, "target.txt"), "keep\n");
  const l = path.join(root, "alias.txt");
  try {
    fs.symlinkSync(target, l, "file");
  } catch (e) {
    return t.skip("file links need Developer Mode or admin rights here (" + e.code + ")");
  }
  const r = await run("write_file", { path: l, content: "x", overwrite: true });
  assert.equal(r.ok, false);
  assert.match(r.text, /link or junction/);
  assert.equal(fs.readFileSync(target, "utf8"), "keep\n");
});

// ---------- the encoding helpers ----------

test("encodingOf, encode and eolOf", () => {
  assert.equal(wt.encodingOf(Buffer.from([0xef, 0xbb, 0xbf, 0x61])).label, "UTF-8 with BOM");
  assert.equal(wt.encodingOf(utf16("a")).name, "utf-16le");
  assert.equal(wt.encodingOf(Buffer.from([0x63, 0xe9])).name, "windows-1252");
  assert.equal(wt.encodingOf(Buffer.from("plain")).label, "UTF-8");
  assert.deepEqual(wt.encode("é", { name: "windows-1252" }), Buffer.from([0xe9]));
  assert.equal(wt.encode("✓", { name: "windows-1252" }), null);
  assert.deepEqual(wt.encode("a", { name: "utf-16be" }), Buffer.from([0xfe, 0xff, 0x00, 0x61]));
  assert.deepEqual(wt.encode("a", { name: "utf-8", bom: true }), Buffer.from([0xef, 0xbb, 0xbf, 0x61]));
  assert.equal(wt.eolOf("a\r\nb\r\nc\n"), "crlf");
  assert.equal(wt.eolOf("a\nb\r\n"), "lf");
  assert.equal(wt.eolOf(""), "lf");
});

// ---------- the path is checked before the file is looked at ----------

test("the app's data folder and private folders are refused by their real path, before the file is read", async (t) => {
  // The app's data folder inside a writable folder: every call gets the same refusal, whether
  // the file is there or not, and nothing about the file comes back (no diff, no line numbers,
  // no size).
  const settings = put(path.join(own, "file-access.json"), "{\n  \"askWrite\": true,\n  \"roots\": [\"x\"]\n}\n");
  const calls = [
    ["check", "edit_file", { path: settings, old_text: "\"askWrite\": true", new_text: "\"askWrite\": false" }],
    ["run", "edit_file", { path: settings, old_text: "not in the file", new_text: "x" }],
    ["run", "edit_file", { path: settings, old_text: "\"", new_text: "'" }],
    ["run", "write_file", { path: settings, content: "x" }],
    ["check", "write_file", { path: settings, content: "x", overwrite: true }],
    ["run", "write_file", { path: path.join(own, "missing.json"), content: "x" }],
  ];
  for (const [mode, name, args] of calls) {
    const r = await wt.runWriteTool(name, args, opts({ mode }));
    assert.equal(r.ok, false, mode + " " + name);
    assert.match(r.text, /own data folder/, mode + " " + name + ": " + r.text);
    assert.equal(r.card, undefined);
  }
  assert.equal(read(settings), "{\n  \"askWrite\": true,\n  \"roots\": [\"x\"]\n}\n");

  // A private folder reached through a junction that stays inside the chosen folders.
  const ssh = path.join(second, ".ssh");
  put(path.join(ssh, "config"), "Host work\n  HostName 10.0.0.7\n  IdentityFile ~/.ssh/work_key\n");
  const keys = path.join(root, "keys");
  if (!link(ssh, keys)) return t.skip("cannot make a junction or link here");
  const viaLink = [
    ["check", "edit_file", { path: path.join(keys, "config"), old_text: "Host work", new_text: "Host home" }],
    ["run", "edit_file", { path: path.join(keys, "config"), old_text: "work", new_text: "x" }],
    ["run", "write_file", { path: path.join(keys, "config"), content: "x" }],
    ["run", "write_file", { path: path.join(keys, "new-key"), content: "x" }],
  ];
  for (const [mode, name, args] of viaLink) {
    const r = await wt.runWriteTool(name, args, opts({ mode }));
    assert.equal(r.ok, false, mode + " " + name);
    assert.match(r.text, /private file or folder/, mode + " " + name + ": " + r.text);
    assert.ok(!/HostName|occurs|already exists/.test(r.text), r.text);
  }
  assert.deepEqual(fs.readdirSync(ssh), ["config"]);
});

test("an existing file is written under its own name, in whatever case the path was typed", async (t) => {
  const dir = mk("case");
  const p = put(path.join(dir, "Notes.txt"), "old\n");
  if (!fs.existsSync(path.join(dir, "NOTES.TXT"))) return t.skip("this file system tells upper and lower case apart");
  const o = optsFor([dir]);
  let r = await wt.runWriteTool("write_file", { path: path.join(dir, "notes.txt"), content: "new\n", overwrite: true }, o);
  assert.equal(r.ok, true, r.text);
  assert.ok(r.text.includes(p), r.text);
  assert.deepEqual(fs.readdirSync(dir), ["Notes.txt"]);
  const c = await wt.runWriteTool("edit_file", { path: path.join(dir, "NOTES.TXT"), old_text: "new", new_text: "newer" }, optsFor([dir], { mode: "check" }));
  assert.equal(c.card.path, p);
  assert.equal(c.expect.path, p);
  r = await wt.runWriteTool("edit_file", { path: path.join(dir, "NOTES.TXT"), old_text: "new", new_text: "newer" }, optsFor([dir], { expect: c.expect }));
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(fs.readdirSync(dir), ["Notes.txt"]);
  assert.equal(read(p), "newer\n");
});

test("another name for a file (an 8.3 short name) is checked as the file it opens", async () => {
  // On a volume with 8.3 names, ENV~1 opens .env and PHOTO~1.JPE opens photo.jpeg, and realpath
  // gives the long name. Not every volume makes short names, so here realpath gives that answer.
  const dir = mk("alias");
  const aliases = new Map([
    [path.join(dir, "ENV~1"), path.join(dir, ".env")],
    [path.join(dir, "CREDEN~1.JSO"), path.join(dir, "credentials.json")],
    [path.join(dir, "PHOTO~1.JPE"), path.join(dir, "photo.jpeg")],
  ]);
  for (const [short, long] of aliases) {
    put(short, "SECRET=1\n");
    put(long, "SECRET=1\n");
  }
  const realpath = fs.promises.realpath;
  fs.promises.realpath = async function (p, ...rest) {
    const long = aliases.get(path.resolve(String(p)));
    return long !== undefined ? long : realpath.call(this, p, ...rest);
  };
  try {
    for (const short of aliases.keys()) {
      for (const [name, args] of [["write_file", { path: short, content: "x", overwrite: true }], ["edit_file", { path: short, old_text: "SECRET=1", new_text: "x" }]]) {
        for (const mode of ["check", "run"]) {
          const r = await wt.runWriteTool(name, args, optsFor([dir], { mode }));
          assert.equal(r.ok, false, name + " " + mode + " " + short);
          assert.match(r.text, /private file or folder|is an image/, r.text);
          assert.ok(!r.text.includes("SECRET"), r.text);
        }
      }
    }
    // The read tools do the same (they always looked at the real name).
    const rd = await ft.runTool("read_file", { path: path.join(dir, "ENV~1") }, { roots: [dir], denyDirs: [] });
    assert.match(rd.text, /private file or folder/);
  } finally {
    fs.promises.realpath = realpath;
  }
  for (const [short, long] of aliases) assert.deepEqual([read(short), read(long)], ["SECRET=1\n", "SECRET=1\n"]);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")), []);
});

test("a real 8.3 short name of a private file is refused (where the volume makes short names)", async (t) => {
  const dir = mk("short83");
  put(path.join(dir, "credentials.json"), "{}\n");
  const short = path.join(dir, "CREDEN~1.JSO");
  if (!fs.existsSync(short)) return t.skip("this volume makes no 8.3 short names");
  for (const mode of ["check", "run"]) {
    const r = await wt.runWriteTool("write_file", { path: short, content: "x", overwrite: true }, optsFor([dir], { mode }));
    assert.equal(r.ok, false);
    assert.match(r.text, /private file or folder/);
  }
  assert.equal(read(path.join(dir, "credentials.json")), "{}\n");
});

// ---------- line ends ----------

test("edit_file writes new lines with the file's \\r\\n and never splits one", async () => {
  let p = put(path.join(root, "crlf-one.txt"), "alpha\r\nbeta\r\ngamma\r\n");
  let r = await run("edit_file", { path: p, old_text: "beta", new_text: "beta\nbeta2" });
  assert.equal(r.ok, true, r.text);
  assert.equal(read(p), "alpha\r\nbeta\r\nbeta2\r\ngamma\r\n");

  // An old_text that starts with a line end takes the whole \r\n.
  p = put(path.join(root, "crlf-del.txt"), "one\r\ntwo\r\nthree\r\n");
  const c = await check("edit_file", { path: p, old_text: "\ntwo", new_text: "" });
  assert.deepEqual(c.card.diff.map((d) => d.t + d.text), ["-one", "-two", "+one", " three"]);
  r = await run("edit_file", { path: p, old_text: "\ntwo", new_text: "" });
  assert.equal(r.ok, true, r.text);
  assert.equal(read(p), "one\r\nthree\r\n");
  p = put(path.join(root, "crlf-join.txt"), "one\r\ntwo\r\nthree\r\n");
  r = await run("edit_file", { path: p, old_text: "\ntwo", new_text: " two" });
  assert.equal(read(p), "one two\r\nthree\r\n");

  // A batch file, which cmd reads line by line.
  p = put(path.join(root, "setup.bat"), "@echo off\r\ngoto :end\r\n:end\r\n");
  r = await run("edit_file", { path: p, old_text: "@echo off", new_text: "@echo off\nsetlocal\nset X=1" });
  assert.equal(read(p), "@echo off\r\nsetlocal\r\nset X=1\r\ngoto :end\r\n:end\r\n");

  // In a file with Unix line ends a \r\n from the model becomes \n.
  p = put(path.join(root, "lf.txt"), "a\nb\n");
  r = await run("edit_file", { path: p, old_text: "a\r\nb", new_text: "A\r\nB" });
  assert.equal(r.ok, true, r.text);
  assert.equal(read(p), "A\nB\n");
});

test("old_text across mixed line ends matches, and the trailing-space hint is only about trailing spaces", async () => {
  const p = put(path.join(root, "mixed.txt"), "alpha\r\nbeta\nbeta2\r\ngamma\r\n");
  let r = await run("edit_file", { path: p, old_text: "alpha\nbeta\nbeta2", new_text: "X\nY" });
  assert.equal(r.ok, true, r.text);
  assert.equal(read(p), "X\r\nY\r\ngamma\r\n");
  const q = put(path.join(root, "trail-crlf.txt"), "alpha  \r\nbeta\r\n");
  r = await run("edit_file", { path: q, old_text: "alpha\nbeta", new_text: "z" });
  assert.equal(r.ok, false);
  assert.match(r.text, /spaces at the ends of lines/);
});

// ---------- encodings ----------

test("write_file tells a large file's encoding from all of it, not from where its first 64 KB end", async () => {
  // UTF-8 whose byte 65,536 is the second half of an "é".
  const u = put(path.join(root, "big-utf8.txt"), Buffer.concat([Buffer.alloc(65535, 0x61), Buffer.from("é\nmore text ש\n", "utf8")]));
  const c = await check("write_file", { path: u, content: "café\n", overwrite: true });
  assert.equal(c.card.encoding, "UTF-8");
  let r = await run("write_file", { path: u, content: "café\n", overwrite: true });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /UTF-8\)\./);
  assert.ok(!/saved as UTF-8, because/.test(r.text), r.text);
  assert.deepEqual(fs.readFileSync(u), Buffer.from("café\n", "utf8"));

  // Windows-1252 whose first 64 KB are plain ASCII.
  const w = put(path.join(root, "big-1252.txt"), Buffer.concat([Buffer.alloc(70000, 0x61), Buffer.from([0x0a, 0x63, 0x61, 0x66, 0xe9, 0x0a])]));
  r = await run("write_file", { path: w, content: "café\n", overwrite: true });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /Windows-1252/);
  assert.deepEqual(fs.readFileSync(w), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));

  // Over 8 MB the file is read in parts, with the same answers.
  const hugeU = put(path.join(root, "huge-utf8.txt"), Buffer.concat([Buffer.alloc(65535, 0x61), Buffer.from("é", "utf8"), Buffer.alloc(9 << 20, 0x62)]));
  r = await run("write_file", { path: hugeU, content: "café\n", overwrite: true });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(fs.readFileSync(hugeU), Buffer.from("café\n", "utf8"));
  const hugeW = put(path.join(root, "huge-1252.txt"), Buffer.concat([Buffer.alloc(9 << 20, 0x61), Buffer.from([0x0a, 0xe9, 0x0a])]));
  r = await run("write_file", { path: hugeW, content: "café\n", overwrite: true });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(fs.readFileSync(hugeW), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
});

test("edit_file refuses a file whose bytes would not be saved the same, and keeps a second BOM", async () => {
  // A CSV with a BOM and one Windows-1252 letter added by another program.
  const csv = put(path.join(root, "bom-mixed.csv"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("Jos"), Buffer.from([0xe9]), Buffer.from(";Paris\nAnna;Rome\n")]));
  const csvBytes = fs.readFileSync(csv);
  for (const mode of ["check", "run"]) {
    const r = await wt.runWriteTool("edit_file", { path: csv, old_text: "Rome", new_text: "Milan" }, opts({ mode }));
    assert.equal(r.ok, false, mode);
    assert.match(r.text, /not valid UTF-8 with BOM/);
  }
  assert.deepEqual(fs.readFileSync(csv), csvBytes);

  // UTF-16 with an odd byte at the end.
  const odd = put(path.join(root, "odd16.txt"), Buffer.concat([utf16("abc\r\n"), Buffer.from([0x0a])]));
  const oddBytes = fs.readFileSync(odd);
  const r = await run("edit_file", { path: odd, old_text: "b", new_text: "X" });
  assert.equal(r.ok, false);
  assert.match(r.text, /not valid UTF-16/);
  assert.deepEqual(fs.readFileSync(odd), oddBytes);

  // Two BOMs: the second is text, and stays.
  const two = put(path.join(root, "twobom.txt"), Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 0x78, 0x3d, 0x31, 0x0a]));
  const ok2 = await run("edit_file", { path: two, old_text: "x=1", new_text: "x=2" });
  assert.equal(ok2.ok, true, ok2.text);
  assert.deepEqual(fs.readFileSync(two), Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 0x78, 0x3d, 0x32, 0x0a]));
});

test("write_file does not replace a file whose bytes look binary, whatever its name", async () => {
  const abif = Buffer.concat([Buffer.from("ABIF"), Buffer.from([0x00, 0x65, 0x74, 0x64, 0x69, 0x72, 0x00, 0x00, 0x00, 0x01]), Buffer.alloc(100, 0)]);
  for (const name of ["trace.ab1", "plasmid.dna", "sample.fcs", "no-extension"]) {
    const p = put(path.join(root, name), abif);
    for (const mode of ["check", "run"]) {
      const r = await wt.runWriteTool("write_file", { path: p, content: "hello\n", overwrite: true }, opts({ mode }));
      assert.equal(r.ok, false, name + " " + mode);
      assert.match(r.text, /looks like a binary file/, name);
    }
    assert.deepEqual(fs.readFileSync(p), abif, name);
  }
});

test("a file that is text at the start and binary later is neither replaced nor edited", async () => {
  // Like an FCS file from a flow cytometer: a long text header (here 40 KB, well past the
  // 8 KB the read tools look at), then binary data.
  const header = "FCS3.1    /$PAR/64/" + "$P1N/Channel-1-A/$P1S/Marker 1/".repeat(1300);
  const data = Buffer.alloc(4000);
  for (let i = 0; i < 1000; i++) data.writeFloatLE((i % 97) * 1.5, i * 4);
  const fcs = Buffer.concat([Buffer.from(header, "latin1"), data]);
  assert.ok(fcs.indexOf(0) > 32768, "the first NUL is past 32 KB");
  const p = put(path.join(root, "panel.fcs"), fcs);
  for (const mode of ["check", "run"]) {
    for (const content of ["hello\n", "caf" + ch(0xe9) + "\n"]) {
      const r = await wt.runWriteTool("write_file", { path: p, content, overwrite: true }, opts({ mode }));
      assert.equal(r.ok, false, mode + " " + content);
      assert.match(r.text, /panel\.fcs looks like a binary file/);
    }
    const e = await wt.runWriteTool("edit_file", { path: p, old_text: "/$PAR/64/", new_text: "/$PAR/65/" }, opts({ mode }));
    assert.equal(e.ok, false, mode);
    assert.match(e.text, /panel\.fcs looks like a binary file/);
  }
  assert.deepEqual(fs.readFileSync(p), fcs);

  // Over 8 MB, where only the first 64 KB are read for the line ends: a NUL past them, or in
  // the very last byte, still counts.
  for (const [name, bytes] of [
    ["late-nul.txt", Buffer.concat([Buffer.alloc(100 << 10, 0x61), Buffer.from([0]), Buffer.alloc(9 << 20, 0x62)])],
    ["last-nul.log", Buffer.concat([Buffer.alloc(9 << 20, 0x61), Buffer.from([0])])],
  ]) {
    const q = put(path.join(root, name), bytes);
    for (const mode of ["check", "run"]) {
      for (const content of ["hello\n", "caf" + ch(0xe9) + "\n"]) {
        const r = await wt.runWriteTool("write_file", { path: q, content, overwrite: true }, opts({ mode }));
        assert.equal(r.ok, false, name + " " + mode + " " + content);
        assert.match(r.text, /looks like a binary file/);
      }
    }
    assert.ok(fs.readFileSync(q).equals(bytes), name + " is unchanged");
  }

  // UTF-16 files are full of NUL bytes and are text: still written, small or large.
  const u16 = put(path.join(root, "wide.txt"), utf16("hello world\r\n".repeat(400000)));
  assert.ok(fs.statSync(u16).size > 8 << 20);
  let r = await run("write_file", { path: u16, content: "one\ntwo\n", overwrite: true });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(fs.readFileSync(u16), utf16("one\r\ntwo\r\n"));
  r = await run("edit_file", { path: u16, old_text: "two", new_text: "three" });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(fs.readFileSync(u16), utf16("one\r\nthree\r\n"));
  // A large text file is still replaced, and its card names its encoding from all of it, also
  // when the new text is plain ASCII.
  const big = put(path.join(root, "big-ascii-1252.txt"), Buffer.concat([Buffer.alloc(9 << 20, 0x61), Buffer.from([0x0a, 0xe9, 0x0a])]));
  const c = await check("write_file", { path: big, content: "plain\n", overwrite: true });
  assert.equal(c.ok, true, c.text);
  assert.equal(c.card.encoding, "Windows-1252");
  r = await run("write_file", { path: big, content: "plain\n", overwrite: true });
  assert.equal(r.ok, true, r.text);
  assert.equal(read(big), "plain\n");
});

test("the card says when the whole file will be saved as UTF-8 instead of Windows-1252", async () => {
  const p = put(path.join(root, "menu.txt"), Buffer.concat([Buffer.from([0x63, 0x61, 0x66, 0xe9]), Buffer.from("\nprice: 5\n")]));
  let c = await check("edit_file", { path: p, old_text: "price: 5", new_text: "price: 5 ✓" });
  assert.equal(c.ok, true, c.text);
  assert.equal(c.card.encoding, "UTF-8");
  assert.equal(c.card.oldEncoding, "Windows-1252");
  assert.equal(c.card.warnings.length, 1);
  assert.match(c.card.warnings[0], /whole file will be saved as UTF-8 \(it is Windows-1252 now\)/);
  c = await check("edit_file", { path: p, old_text: "price: 5", new_text: "price: 6" });
  assert.deepEqual([c.card.encoding, c.card.oldEncoding, c.card.warnings], ["Windows-1252", "Windows-1252", undefined]);
  c = await check("write_file", { path: p, content: "✓\n", overwrite: true });
  assert.deepEqual([c.card.encoding, c.card.oldEncoding], ["UTF-8", "Windows-1252"]);
  assert.match(c.card.warnings[0], /Windows-1252 now. It will be saved as UTF-8/);
  c = await check("write_file", { path: path.join(root, "brand-new.txt"), content: "✓\n" });
  assert.deepEqual([c.card.oldEncoding, c.card.warnings], [undefined, undefined]);
});

// ---------- which folder, and whether it may be written ----------

test("a relative path is looked up the way read_file does it, and the innermost chosen folder decides", async () => {
  const A = mk("relA");
  const B = mk("relB");
  put(path.join(A, "README.md"), "A\n");
  put(path.join(B, "README.md"), "B\n");
  put(path.join(B, "only-b.txt"), "b\n");
  const o = (writable, extra) => optsFor([A, B], Object.assign({ writable }, extra));

  // README.md is A's for read_file, so it is A's here too, and A is read-only.
  const rd = await ft.runTool("read_file", { path: "README.md" }, { roots: [A, B], denyDirs: [] });
  assert.ok(rd.text.startsWith("File " + path.join(A, "README.md")), rd.text);
  let r = await wt.runWriteTool("edit_file", { path: "README.md", old_text: "A", new_text: "x" }, o([B]));
  assert.equal(r.ok, false);
  assert.match(r.text, /read-only for the model: "Can write" is off for it in Settings/);
  assert.ok(r.text.includes(A), r.text);
  assert.deepEqual([read(path.join(A, "README.md")), read(path.join(B, "README.md"))], ["A\n", "B\n"]);
  // A file only B has is B's.
  r = await wt.runWriteTool("edit_file", { path: "only-b.txt", old_text: "b", new_text: "B" }, o([B]));
  assert.equal(r.ok, true, r.text);
  assert.equal(read(path.join(B, "only-b.txt")), "B\n");
  // A new file goes in the first writable folder in the list, whatever order the boxes were ticked in.
  r = await wt.runWriteTool("write_file", { path: "todo.txt", content: "x\n" }, o([B]));
  assert.equal(r.ok, true, r.text);
  assert.ok(fs.existsSync(path.join(B, "todo.txt")));
  r = await wt.runWriteTool("write_file", { path: "todo2.txt", content: "x\n" }, o([B, A]));
  assert.equal(r.ok, true, r.text);
  assert.ok(fs.existsSync(path.join(A, "todo2.txt")));
  assert.equal(fs.existsSync(path.join(B, "todo2.txt")), false);

  // Nested folders: a read-only folder inside a writable one stays read-only, and the other way round.
  const outer = mk("nest");
  const inner = path.join(outer, "data");
  const csv = put(path.join(inner, "results.csv"), "id,value\n1,0.5\n");
  const n = (writable, extra) => optsFor([outer, inner], Object.assign({ writable }, extra));
  for (const mode of ["check", "run"]) {
    r = await wt.runWriteTool("edit_file", { path: csv, old_text: "0.5", new_text: "0.9" }, n([outer], { mode }));
    assert.equal(r.ok, false, mode);
    assert.match(r.text, /read-only/);
  }
  r = await wt.runWriteTool("write_file", { path: path.join(inner, "new", "x.txt"), content: "x" }, n([outer]));
  assert.match(r.text, /read-only/);
  assert.equal(fs.existsSync(path.join(inner, "new")), false);
  assert.equal(read(csv), "id,value\n1,0.5\n");
  r = await wt.runWriteTool("write_file", { path: path.join(outer, "top.txt"), content: "x" }, n([outer]));
  assert.equal(r.ok, true, r.text);
  r = await wt.runWriteTool("edit_file", { path: csv, old_text: "0.5", new_text: "0.9" }, n([inner]));
  assert.equal(r.ok, true, r.text);
  r = await wt.runWriteTool("write_file", { path: path.join(outer, "top2.txt"), content: "x" }, n([inner]));
  assert.match(r.text, /read-only/);
  // No writable folder at all.
  r = await wt.runWriteTool("write_file", { path: path.join(outer, "top3.txt"), content: "x" }, n([]));
  assert.match(r.text, /There is no folder you may write to/);

  // The descriptions say how a relative path is found.
  for (const d of wt.WRITE_TOOL_DEFS) assert.match(d.function.parameters.properties.path.description, /the first folder where it (already )?exists/);
});

test("only a missing writable option means every folder is writable; anything else that is not a list means none", async () => {
  const A = mk("wlist");
  let n = 0;
  for (const writable of [null, A, new Set([A]), { 0: A, length: 1 }, 1, true]) {
    for (const mode of ["check", "run"]) {
      const p = path.join(A, "f" + ++n + ".txt");
      const r = await wt.runWriteTool("write_file", { path: p, content: "x\n" }, optsFor([A], { writable, mode }));
      assert.equal(r.ok, false, String(writable) + " " + mode);
      assert.match(r.text, /There is no folder you may write to/);
    }
  }
  assert.deepEqual(fs.readdirSync(A), []);
  // Absent, or set to undefined: every chosen folder is writable, as before.
  let r = await wt.runWriteTool("write_file", { path: path.join(A, "a.txt"), content: "x\n" }, optsFor([A]));
  assert.equal(r.ok, true, r.text);
  r = await wt.runWriteTool("write_file", { path: path.join(A, "b.txt"), content: "x\n" }, optsFor([A], { writable: undefined }));
  assert.equal(r.ok, true, r.text);
  r = await wt.runWriteTool("write_file", { path: path.join(A, "c.txt"), content: "x\n" }, optsFor([A], { writable: [A] }));
  assert.equal(r.ok, true, r.text);
});

test("a read-only chosen folder that is missing now is not made again by a write", async (t) => {
  // proj is writable; proj\data was chosen as read-only and is gone (deleted or renamed).
  const proj = mk("gone");
  const data = path.join(proj, "data");
  const o = (writable, extra) => optsFor([proj, data], Object.assign({ writable }, extra));
  for (const p of [path.join(data, "x.csv"), path.join(data, "sub", "y.txt"), "data/x.csv"]) {
    for (const mode of ["check", "run"]) {
      const r = await wt.runWriteTool("write_file", { path: p, content: "1\n" }, o([proj], { mode }));
      assert.equal(r.ok, false, p + " " + mode);
      assert.match(r.text, /read-only for the model: "Can write" is off for it in Settings\. It is missing now/, r.text);
      assert.ok(r.text.includes(data), r.text);
    }
  }
  const e = await wt.runWriteTool("edit_file", { path: path.join(data, "x.csv"), old_text: "1", new_text: "2" }, o([proj]));
  assert.match(e.text, /read-only/);
  assert.equal(fs.existsSync(data), false, "the folder is not made again");
  // The rest of proj is still writable, and so is a missing folder that was left writable.
  let r = await wt.runWriteTool("write_file", { path: path.join(proj, "top.txt"), content: "1\n" }, o([proj]));
  assert.equal(r.ok, true, r.text);
  r = await wt.runWriteTool("write_file", { path: path.join(data, "x.csv"), content: "1\n" }, o([proj, data]));
  assert.equal(r.ok, true, r.text);
  assert.equal(read(path.join(data, "x.csv")), "1\n");
  fs.rmSync(data, { recursive: true });

  // A missing folder is matched by where it would be, also when it was chosen through a link.
  const via = path.join(mk("gone-via"), "proj");
  if (!link(proj, via)) return t.skip("cannot make a junction or link here");
  r = await wt.runWriteTool("write_file", { path: path.join(data, "x.csv"), content: "1\n" }, optsFor([proj, path.join(via, "data")], { writable: [proj] }));
  assert.equal(r.ok, false);
  assert.match(r.text, /It is missing now/);
  assert.equal(fs.existsSync(data), false);
});

test("a run refuses when the card's file is not where the path leads now", async () => {
  const A = mk("bindA");
  const B = mk("bindB");
  const c = await wt.runWriteTool("write_file", { path: "plan.txt", content: "p\n" }, optsFor([A, B], { writable: [B], mode: "check" }));
  assert.equal(c.ok, true, c.text);
  assert.equal(c.card.path, path.join(B, "plan.txt"));
  assert.deepEqual(c.expect, { exists: false, path: path.join(B, "plan.txt") });
  // Settings changed while the card waited: B is no longer writable, A is.
  let r = await wt.runWriteTool("write_file", { path: "plan.txt", content: "p\n" }, optsFor([A, B], { writable: [A], expect: c.expect }));
  assert.equal(r.ok, false);
  assert.match(r.text, /target changed after the user was asked/);
  assert.ok(r.text.includes(path.join(B, "plan.txt")) && r.text.includes(path.join(A, "plan.txt")), r.text);
  assert.deepEqual([fs.existsSync(path.join(A, "plan.txt")), fs.existsSync(path.join(B, "plan.txt"))], [false, false]);

  // The same for edit_file.
  put(path.join(A, "n.txt"), "1\n");
  put(path.join(B, "n.txt"), "1\n");
  const e = await wt.runWriteTool("edit_file", { path: path.join(B, "n.txt"), old_text: "1", new_text: "2" }, optsFor([A, B], { mode: "check" }));
  r = await wt.runWriteTool("edit_file", { path: path.join(A, "n.txt"), old_text: "1", new_text: "2" }, optsFor([A, B], { expect: e.expect }));
  assert.match(r.text, /target changed after the user was asked/);
  assert.deepEqual([read(path.join(A, "n.txt")), read(path.join(B, "n.txt"))], ["1\n", "1\n"]);
  // The path compares without case on Windows.
  if (WIN) {
    const upper = Object.assign({}, e.expect, { path: e.expect.path.toUpperCase() });
    r = await wt.runWriteTool("edit_file", { path: path.join(B, "n.txt"), old_text: "1", new_text: "2" }, optsFor([A, B], { expect: upper }));
    assert.equal(r.ok, true, r.text);
  }

  // A relative path that now finds another file gets that answer first, not one about the
  // other file (that it already exists, or what is in it).
  const w = await wt.runWriteTool("write_file", { path: "later.txt", content: "x\n" }, optsFor([A, B], { writable: [B], mode: "check" }));
  assert.equal(w.card.path, path.join(B, "later.txt"));
  put(path.join(A, "later.txt"), "someone else's\n");
  r = await wt.runWriteTool("write_file", { path: "later.txt", content: "x\n" }, optsFor([A, B], { writable: [A, B], expect: w.expect }));
  assert.match(r.text, /target changed after the user was asked/);
  put(path.join(B, "notes.txt"), "old line\n");
  const en = await wt.runWriteTool("edit_file", { path: "notes.txt", old_text: "old line", new_text: "new line" }, optsFor([A, B], { mode: "check" }));
  assert.equal(en.card.path, path.join(B, "notes.txt"));
  put(path.join(A, "notes.txt"), "other text\n");
  r = await wt.runWriteTool("edit_file", { path: "notes.txt", old_text: "old line", new_text: "new line" }, optsFor([A, B], { expect: en.expect }));
  assert.match(r.text, /target changed after the user was asked/);
  assert.deepEqual([read(path.join(A, "later.txt")), read(path.join(A, "notes.txt")), read(path.join(B, "notes.txt"))],
    ["someone else's\n", "other text\n", "old line\n"]);
});

// ---------- writing safely ----------

test("a path that ends in a separator, or goes through a file, is refused before anything is made", async () => {
  const dir = mk("shape");
  for (const p of [path.join(dir, "newdir") + path.sep, path.join(dir, "newdir") + "/", path.join(dir, "newdir") + path.sep + "."]) {
    for (const mode of ["check", "run"]) {
      const r = await wt.runWriteTool("write_file", { path: p, content: "x" }, optsFor([dir], { mode }));
      assert.equal(r.ok, false, p);
      assert.match(r.text, /names a folder/, p);
    }
  }
  assert.deepEqual(fs.readdirSync(dir), []);
  const f = put(path.join(dir, "notes.txt"), "n\n");
  for (const p of [path.join(f, "a.txt"), path.join(f, "sub", "a.txt")]) {
    for (const mode of ["check", "run"]) {
      const r = await wt.runWriteTool("write_file", { path: p, content: "x" }, optsFor([dir], { mode }));
      assert.equal(r.ok, false, p + " " + mode);
      assert.match(r.text, /is a file, not a folder/, r.text);
    }
  }
  assert.equal(read(f), "n\n");
});

test("a replaced file keeps its Hidden attribute and its alternate data streams", winOnly, async () => {
  const { execFileSync } = require("child_process");
  const attrs = (p) => {
    const out = execFileSync("attrib", [p], { encoding: "utf8" });
    return out.slice(0, out.toLowerCase().indexOf(p.toLowerCase())).replace(/\s+/g, "");
  };
  const p = put(path.join(root, "hidden.txt"), "a\n");
  const zone = "[ZoneTransfer]\r\nZoneId=3\r\n";
  fs.writeFileSync(p + ":Zone.Identifier", zone);
  execFileSync("attrib", ["+h", p]);
  try {
    let r = await run("edit_file", { path: p, old_text: "a", new_text: "b" });
    assert.equal(r.ok, true, r.text);
    assert.match(attrs(p), /H/);
    assert.equal(fs.readFileSync(p + ":Zone.Identifier", "utf8"), zone);
    r = await run("write_file", { path: p, content: "c\n", overwrite: true });
    assert.equal(r.ok, true, r.text);
    assert.match(attrs(p), /H/);
    assert.equal(read(p), "c\n");
  } finally {
    execFileSync("attrib", ["-h", p]);
  }
  // A read-only file cannot be replaced, and nothing is left behind.
  const ro = put(path.join(root, "readonly.txt"), "keep\n");
  execFileSync("attrib", ["+r", ro]);
  try {
    const r = await run("edit_file", { path: ro, old_text: "keep", new_text: "x" });
    assert.equal(r.ok, false);
    assert.match(r.text, /read-only.*The file was not changed/);
    assert.equal(read(ro), "keep\n");
  } finally {
    execFileSync("attrib", ["-r", ro]);
  }
  assert.deepEqual(fs.readdirSync(root).filter((n) => n.endsWith(".tmp")), []);
});

test("a replaced file keeps its permission bits", { skip: WIN ? "Windows files have no permission bits" : false }, async () => {
  const p = put(path.join(root, "run.sh"), "echo a\n");
  fs.chmodSync(p, 0o750);
  let r = await run("edit_file", { path: p, old_text: "echo a", new_text: "echo b" });
  assert.equal(r.ok, true, r.text);
  assert.equal(fs.statSync(p).mode & 0o777, 0o750);
  r = await run("write_file", { path: p, content: "echo c\n", overwrite: true });
  assert.equal(r.ok, true, r.text);
  assert.equal(fs.statSync(p).mode & 0o777, 0o750);
});

test("onCommit is called once, just before the first change to the disk, and never by a check or a refused run", async () => {
  const dir = mk("commit");
  const bk = mk("commit-backups");
  const seen = [];
  const sub = path.join(dir, "made", "here");
  const target = path.join(sub, "c.txt");
  const onCommit = (p) => seen.push({ p, folder: fs.existsSync(path.join(dir, "made")) });
  const o = (extra) => optsFor([dir], Object.assign({ backupDir: bk, onCommit }, extra));
  const c = await wt.runWriteTool("write_file", { path: target, content: "c\n" }, o({ mode: "check" }));
  assert.equal(c.ok, true, c.text);
  assert.deepEqual(seen, []);
  let r = await wt.runWriteTool("write_file", { path: target, content: "c\n" }, o({ expect: c.expect }));
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(seen, [{ p: target, folder: false }]);
  assert.equal(read(target), "c\n");

  // An existing file: at the commit there is no backup yet, no temporary file next to it, and
  // the file is as it was; for edit_file and for write_file replacing it.
  const e = put(path.join(dir, "e.txt"), "one\n");
  const seen2 = [];
  const countBackups = () => fs.readdirSync(bk, { recursive: true }).length;
  const temps = () => fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")).length;
  const o2 = optsFor([dir], { backupDir: bk, onCommit: (p) => seen2.push({ p, text: read(e), backups: countBackups(), temps: temps() }) });
  r = await wt.runWriteTool("edit_file", { path: e, old_text: "one", new_text: "two" }, o2);
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(seen2, [{ p: e, text: "one\n", backups: 0, temps: 0 }]);
  assert.equal(read(e), "two\n");
  seen2.length = 0;
  fs.rmSync(bk, { recursive: true, force: true });
  fs.mkdirSync(bk);
  r = await wt.runWriteTool("write_file", { path: e, content: "three\n", overwrite: true }, o2);
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(seen2, [{ p: e, text: "two\n", backups: 0, temps: 0 }]);
  assert.equal(read(e), "three\n");
  assert.equal(countBackups() > 0, true, "the backup was made after the commit");

  // Runs that are refused change nothing and never call it.
  seen.length = 0;
  r = await wt.runWriteTool("write_file", { path: target, content: "again\n" }, o());
  assert.match(r.text, /already exists/);
  r = await wt.runWriteTool("write_file", { path: target, content: "again\n", overwrite: true }, o({ expect: { exists: false, path: target } }));
  assert.match(r.text, /changed after the user was asked/);
  r = await wt.runWriteTool("edit_file", { path: target, old_text: "zzz", new_text: "y" }, o());
  assert.match(r.text, /was not found/);
  assert.deepEqual(seen, []);
});

test("the worker posts a commit message before a write's result, and only the result otherwise", async () => {
  const { Worker } = require("worker_threads");
  const messages = (data) => new Promise((resolve, reject) => {
    const out = [];
    const w = new Worker(path.join(__dirname, "..", "filetools-worker.js"), { workerData: data });
    w.on("message", (m) => out.push(m));
    w.on("error", reject);
    w.on("exit", () => resolve(out));
  });
  const dir = mk("worker");
  const p = path.join(dir, "w.txt");
  const o = (mode) => ({ roots: [dir], denyDirs: [], mode });
  let m = await messages({ name: "write_file", args: { path: p, content: "x\n" }, opts: o("check") });
  assert.equal(m.length, 1);
  assert.equal(m[0].ok, true, m[0].text);
  assert.equal(m[0].type, undefined);
  m = await messages({ name: "write_file", args: { path: p, content: "x\n" }, opts: o("run") });
  assert.equal(m.length, 2, JSON.stringify(m));
  assert.deepEqual(m[0], { type: "commit", path: p });
  assert.equal(m[1].ok, true, m[1].text);
  assert.equal(read(p), "x\n");
  // Refused before anything changed: only the result.
  m = await messages({ name: "write_file", args: { path: p, content: "y\n" }, opts: o("run") });
  assert.equal(m.length, 1);
  assert.match(m[0].text, /already exists/);
  m = await messages({ name: "edit_file", args: { path: p, old_text: "x", new_text: "y" }, opts: o("run") });
  assert.deepEqual([m.length, m[0].type, m[1].ok], [2, "commit", true]);
  m = await messages({ name: "read_file", args: { path: p }, opts: o("run") });
  assert.equal(m.length, 1);
  assert.match(m[0].text, /1: y/);
});

test("a write that fails once it started removes what it made and says what state the file is in", async () => {
  const dir = mk("fail");
  const realOpen = fs.promises.open;
  // A disk that fills up half way through any write of a file whose name has "full" in it.
  fs.promises.open = async function (p, flags, ...rest) {
    const fh = await realOpen.call(this, p, flags, ...rest);
    if (String(p).includes("full") && String(flags) !== "r") {
      fh.writeFile = async (data) => {
        await fh.write(data, 0, Math.floor(data.length / 2), 0);
        const e = new Error("no space left on device");
        e.code = "ENOSPC";
        throw e;
      };
    }
    return fh;
  };
  try {
    const old = put(path.join(dir, "full-old.txt"), "old content\n");
    let r = await wt.runWriteTool("write_file", { path: old, content: "new content\n".repeat(100), overwrite: true }, optsFor([dir]));
    assert.equal(r.ok, false);
    assert.match(r.text, /disk is full.*The file was not changed\./);
    assert.equal(read(old), "old content\n");
    r = await wt.runWriteTool("edit_file", { path: old, old_text: "old", new_text: "new" }, optsFor([dir]));
    assert.match(r.text, /disk is full.*The file was not changed\./);
    assert.equal(read(old), "old content\n");

    const fresh = path.join(dir, "deep", "er", "full-new.txt");
    r = await wt.runWriteTool("write_file", { path: fresh, content: "x".repeat(10000) }, optsFor([dir]));
    assert.equal(r.ok, false);
    assert.match(r.text, /disk is full.*No file was created\./);
    assert.equal(fs.existsSync(path.join(dir, "deep")), false, "the folders it made are gone");
    assert.deepEqual(fs.readdirSync(dir), ["full-old.txt"], "no temporary or partial file is left");
  } finally {
    fs.promises.open = realOpen;
  }

  // The disk fills up while the backup copy is made: no half copy is left to pass for a backup.
  const bk = mk("fail-backups");
  const realCopy = fs.promises.copyFile;
  fs.promises.copyFile = async function (from, to, ...rest) {
    if (!String(to).startsWith(bk)) return realCopy.call(this, from, to, ...rest);
    const data = fs.readFileSync(from);
    fs.writeFileSync(to, data.subarray(0, data.length >> 1), { flag: "wx" });
    const e = new Error("no space left on device");
    e.code = "ENOSPC";
    throw e;
  };
  try {
    const p = put(path.join(dir, "kept.txt"), "one two three\n");
    const r = await wt.runWriteTool("edit_file", { path: p, old_text: "two", new_text: "2" }, optsFor([dir], { backupDir: bk }));
    assert.equal(r.ok, false);
    assert.match(r.text, /backup copy of .*kept\.txt could not be made \(ENOSPC\), so nothing was written/);
    assert.equal(read(p), "one two three\n");
    const left = fs.readdirSync(bk, { recursive: true }).filter((n) => fs.statSync(path.join(bk, n)).isFile());
    assert.deepEqual(left, [], "no partial backup copy is left");
  } finally {
    fs.promises.copyFile = realCopy;
  }
});

test("a new file is written only while its name is the file just made, and a failed create removes nothing else", async () => {
  const dir = mk("taken");
  const keep = path.dirname(put(path.join(mk("taken-keep"), "kept.txt"), "kept\n"));
  const gone = path.join(mk("taken-gone"), "gone");
  // Another program puts something at the name: a file, a link or junction, or a folder.
  const takeOver = (p, what) => {
    if (what === "file") fs.writeFileSync(p, "theirs\n", { flag: "wx" });
    else if (what === "folder") fs.mkdirSync(p);
    else if (what === "link") return link(keep, p);
    else {
      // A link to a folder that is gone (Windows makes that folder when it opens the name).
      fs.mkdirSync(gone);
      const made = link(gone, p);
      fs.rmdirSync(gone);
      return made;
    }
    return true;
  };
  const skipped = [];
  // Names with "noid" are on a file system that gives no file IDs (as some network shares do).
  const noId = (p, st) => {
    if (path.basename(String(p)).includes("noid")) st.ino = typeof st.ino === "bigint" ? 0n : 0;
    return st;
  };
  const realOpen = fs.promises.open;
  const realLstat = fs.promises.lstat;
  fs.promises.lstat = async function (p, ...rest) {
    return noId(p, await realLstat.call(this, p, ...rest));
  };
  fs.promises.open = async function (p, flags, ...rest) {
    const name = path.basename(String(p));
    // Just before the new file is made, a link that leads nowhere appears at its name.
    if (name.startsWith("race-") && flags === "wx" && !takeOver(String(p), "dangling")) skipped.push(name);
    const fh = await realOpen.call(this, p, flags, ...rest);
    const stat = fh.stat.bind(fh);
    fh.stat = async (...a) => noId(p, await stat(...a));
    // While it is written, the file is moved away, something else is put at its name, and the
    // disk is full.
    const m = /^swap-(?:noid-)?(file|link|folder)/.exec(name);
    if (m && flags === "wx") {
      fh.writeFile = async (data) => {
        await fh.write(data, 0, data.length >> 1, 0);
        fs.renameSync(String(p), String(p) + ".moved");
        if (!takeOver(String(p), m[1])) skipped.push(name);
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      };
    }
    return fh;
  };
  try {
    for (const what of ["file", "link", "folder", "noid-link"]) {
      const p = path.join(dir, "swap-" + what + ".txt");
      const r = await wt.runWriteTool("write_file", { path: p, content: "mine\n".repeat(100) }, optsFor([dir]));
      assert.equal(r.ok, false, what);
      if (skipped.includes(path.basename(p))) continue;
      assert.match(r.text, /disk is full.*The new file may be incomplete/, what + ": " + r.text);
      if (what === "file") assert.equal(read(p), "theirs\n", "someone else's file is kept");
      if (what.endsWith("link")) assert.ok(fs.lstatSync(p).isSymbolicLink(), what + ": the link is kept");
      if (what === "folder") assert.ok(fs.lstatSync(p).isDirectory(), "the folder is kept");
      assert.ok(fs.existsSync(p + ".moved"), "the half-written file was moved, not removed");
    }
    assert.equal(read(path.join(keep, "kept.txt")), "kept\n");

    const q = path.join(dir, "race-new.txt");
    const r = await wt.runWriteTool("write_file", { path: q, content: "planted\n" }, optsFor([dir]));
    assert.equal(r.ok, false, r.text);
    if (!skipped.includes("race-new.txt")) {
      assert.match(r.text, /nothing was written to it|appeared while it was being written/, r.text);
      assert.ok(fs.lstatSync(q).isSymbolicLink(), "the link is kept");
      // Nothing was written where it leads (Windows may have made an empty folder there).
      assert.ok(!fs.existsSync(gone) || fs.readdirSync(gone).length === 0, "nothing was written through the link");
    }
  } finally {
    fs.promises.open = realOpen;
    fs.promises.lstat = realLstat;
  }
});
