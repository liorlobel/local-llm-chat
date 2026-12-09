"use strict";
// The file tools (filetools.js) under plain Node: what they refuse, what they hide, and what
// list_directory, find_files, search_text and read_file return. The Windows path rules
// (device names, streams, trailing dots) run only on Windows; junctions are made where the
// system allows it.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

const ft = require("../filetools");

const WIN = process.platform === "win32";
const winOnly = { skip: WIN ? false : "Windows path rules" };

// ---------- the folders ----------

// The real path, as the tools print it.
const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-ft-")));
const root = path.join(base, "root");
const second = path.join(base, "second");
const outside = path.join(base, "outside");
const own = path.join(root, "chat-data"); // stands in for the app's own data folder

function put(rel, data) {
  const full = path.join(base, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, data);
  return full;
}

put("root/notes.txt", "alpha\nbeta\ngamma\n");
put("root/sub/deep/found.md", "# Title\nThe Needle is here\n");
put("root/sub/data.csv", "a,b\n1,2\n");
put("root/.env", "SECRET=1\n");
put("root/.env.example", "SECRET=\n");
put("root/.env.local", "SECRET=2\n");
put("root/.ssh/config", "Host x\n");
put("root/id_ed25519", "-----BEGIN OPENSSH PRIVATE KEY-----\n");
put("root/id_ed25519.pub", "ssh-ed25519 AAAA\n");
put("root/server.pem", "-----BEGIN PRIVATE KEY-----\n");
put("root/node_modules/pkg/index.js", "module.exports = 'needle';\n");
put("root/utf16.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("needle in utf-16\r\nline two\r\n", "utf16le")]));
put("root/latin.txt", Buffer.from("caf\xe9 needle\n", "latin1"));
put("root/blob.dat", Buffer.concat([Buffer.from([0, 1, 2, 3]), Buffer.from("needle")]));
put("root/paper.pdf", "%PDF-1.7 needle");
put("root/report.docx", "PK needle");
put("root/photo.png", "PNG needle");
put("root/empty.txt", "");
put("root/long.txt", Array.from({ length: 600 }, (_, i) => "line " + (i + 1)).join("\n") + "\n");
put("root/longline.txt", "x".repeat(5000) + "\n");
put("root/wide.txt", Array.from({ length: 20 }, () => "y".repeat(1500)).join("\n") + "\n");
put("root/many.txt", Array.from({ length: 30 }, (_, i) => "needle " + (i + 1)).join("\n") + "\n");
put("root/big.log", Buffer.alloc((4 << 20) + 1000, "needle\n"));
put("root/chat-data/history.txt", "needle\n");
put("second/only-in-second.txt", "second\n");
put("second/notes.txt", "second notes\n");
put("outside/secret.txt", "outside needle\n");

// Junctions need no special rights on Windows; elsewhere a directory symlink stands in.
const links = [];
function link(target, at) {
  try {
    fs.symlinkSync(target, at, WIN ? "junction" : "dir");
    links.push(at);
    return true;
  } catch (e) {
    return false;
  }
}
const hasEscape = link(outside, path.join(root, "escape"));
const rootLink = path.join(base, "rootlink");
const hasRootLink = link(root, rootLink);

test.after(() => {
  for (const l of links) { try { fs.rmdirSync(l); } catch (e) { try { fs.unlinkSync(l); } catch (e2) { /* left for rmSync */ } } }
  fs.rmSync(base, { recursive: true, force: true });
});

const opts = (extra) => Object.assign({ roots: [root], denyDirs: [own] }, extra);
const run = (name, args, extra) => ft.runTool(name, args, opts(extra));

async function refused(p, re, extra) {
  const r = await run("read_file", { path: p }, extra);
  assert.equal(r.ok, false, "should refuse " + p);
  assert.match(r.text, re, p);
}

const OUTSIDE = /outside the folders you may read/;
const PRIVATE = /private file or folder/;

// ---------- read_file ----------

test("read_file returns numbered lines and says when it has the whole file", async () => {
  const file = path.join(root, "notes.txt");
  const r = await run("read_file", { path: "notes.txt" });
  assert.equal(r.ok, true);
  assert.equal(r.text, "File " + file + " (" + fs.statSync(file).size + " B, 3 lines, UTF-8)\n" +
    "1: alpha\n2: beta\n3: gamma\n[The whole file, 3 lines.]");
  assert.equal(r.summary, "Read notes.txt (whole file)");
});

test("read_file reads a range, continues a long file and cuts long lines", async () => {
  let r = await run("read_file", { path: "notes.txt", start_line: 2, end_line: 2 });
  assert.match(r.text, /\n2: beta\n\[Lines 2-2 of 3\.\]$/);

  r = await run("read_file", { path: "long.txt" });
  assert.match(r.text, /\n1: line 1\n/);
  assert.match(r.text, /\n500: line 500\n\[Lines 1-500 of 600\. More follows: call read_file with start_line=501\.\]$/);
  assert.equal(r.summary, "Read long.txt, lines 1-500 of 600");

  r = await run("read_file", { path: "long.txt", start_line: "501" });
  assert.match(r.text, /\n501: line 501\n/);
  assert.match(r.text, /\n600: line 600\n\[Lines 501-600 of 600\.\]$/);

  // The character limit: 1,500-character lines, so about ten fit.
  r = await run("read_file", { path: "wide.txt" });
  assert.match(r.text, /\[Lines 1-10 of 20\. More follows: call read_file with start_line=11\.\]$/);

  r = await run("read_file", { path: "longline.txt" });
  assert.match(r.text, /\n1: x{2000} \.\.\. \[line cut\]\n/);

  r = await run("read_file", { path: "long.txt", start_line: 700 });
  assert.equal(r.ok, false);
  assert.match(r.text, /start_line 700 is past the end: the file has 600 lines/);
  r = await run("read_file", { path: "long.txt", start_line: 9, end_line: 3 });
  assert.match(r.text, /end_line \(3\) is before start_line \(9\)/);
  r = await run("read_file", { path: "long.txt", start_line: "abc" });
  assert.match(r.text, /start_line must be a whole number/);
});

test("read_file decodes UTF-16 and Windows-1252 text", async () => {
  let r = await run("read_file", { path: "utf16.txt" });
  assert.match(r.text, /, UTF-16\)\n1: needle in utf-16\n2: line two\n\[The whole file, 2 lines\.\]$/);
  r = await run("read_file", { path: "latin.txt" });
  assert.match(r.text, /, Windows-1252\)\n1: café needle\n/);
});

test("read_file explains PDFs, Office files, images and binary files instead of reading them", async () => {
  let r = await run("read_file", { path: "paper.pdf" });
  assert.equal(r.ok, false);
  assert.match(r.text, /paper\.pdf is a PDF/);
  assert.match(r.text, /\.zotero-ft-cache/);
  r = await run("read_file", { path: "report.docx" });
  assert.match(r.text, /Office document/);
  r = await run("read_file", { path: "photo.png" });
  assert.match(r.text, /is an image/);
  r = await run("read_file", { path: "blob.dat" });
  assert.match(r.text, /blob\.dat looks like a binary file/);
  r = await run("read_file", { path: "sub" });
  assert.match(r.text, /is a folder\. Use list_directory/);
  r = await run("read_file", { path: "empty.txt" });
  assert.equal(r.ok, true);
  assert.match(r.text, /is empty\.$/);
});

test("read_file reads a file over 8 MB in parts, without loading all of it", async () => {
  const lines = 90000;
  const body = Array.from({ length: lines }, (_, i) => "row " + String(i + 1).padStart(6, "0") + " " + "z".repeat(89)).join("\n") + "\n";
  put("bigroot/huge.txt", body);
  const o = { roots: [path.join(base, "bigroot")] };

  let r = await ft.runTool("read_file", { path: "huge.txt" }, o);
  assert.equal(r.ok, true);
  assert.match(r.text, /^File .*huge\.txt \(8\.7 MB, UTF-8\)\n1: row 000001 z+\n/);
  const m = r.text.match(/\[Lines 1-(\d+)\. More follows: call read_file with start_line=(\d+)\.\]$/);
  assert.ok(m, "a continuation hint");
  assert.equal(Number(m[2]), Number(m[1]) + 1);

  r = await ft.runTool("read_file", { path: "huge.txt", start_line: 89990 }, o);
  assert.match(r.text, /\n89990: row 089990 z+\n/);
  assert.match(r.text, /\n90000: row 090000 z+\n\[Lines 89990-90000 of 90,000\.\]$/);

  r = await ft.runTool("read_file", { path: "huge.txt", start_line: 10, end_line: 12 }, o);
  assert.match(r.text, /\n10: row 000010 z+\n11: row 000011 z+\n12: row 000012 z+\n\[Lines 10-12\.\]$/);

  r = await ft.runTool("read_file", { path: "huge.txt", start_line: 95000 }, o);
  assert.match(r.text, /start_line 95000 is past the end: the file has 90,000 lines/);
});

// ---------- list_directory ----------

test("list_directory lists folders first, hides private items and marks links", async () => {
  const r = await run("list_directory", {});
  assert.equal(r.ok, true);
  const lines = r.text.split("\n");
  assert.equal(lines[0], "Folder " + root + ": 2 folders, 15 files" + (hasEscape ? ", 1 link" : "") + " (6 private items not shown)");
  assert.deepEqual(lines.slice(1, 3), ["node_modules/", "sub/"]);
  if (hasEscape) assert.equal(lines[lines.length - 1], "escape  (link or junction, not followed)");
  assert.ok(lines.some((l) => /^notes\.txt {2}\(\d+ B, \d{4}-\d\d-\d\d \d\d:\d\d\)$/.test(l)));
  for (const hidden of [".env", ".env.local", ".ssh", "chat-data", "id_ed25519", "server.pem"]) {
    assert.ok(!lines.some((l) => l === hidden || l === hidden + "/" || l.startsWith(hidden + "  (")), hidden);
  }
  assert.ok(lines.some((l) => l.startsWith(".env.example  (")));
  assert.ok(lines.some((l) => l.startsWith("id_ed25519.pub  (")));

  const sub = await run("list_directory", { directory: "sub" });
  assert.match(sub.text, /^Folder .*sub: 1 folder, 1 file\ndeep\/\ndata\.csv {2}\(/);
  assert.equal(sub.summary, "Listed sub: 2 items");

  const two = await run("list_directory", {}, { roots: [root, second] });
  assert.equal(two.text, "Folders you may read (2):\n" + root + "\n" + second);

  const file = await run("list_directory", { path: "notes.txt" });
  assert.match(file.text, /is a file, not a folder/);
});

// ---------- find_files ----------

test("find_files matches names with globs and plain words", async () => {
  let r = await run("find_files", { pattern: "*.md" });
  assert.match(r.text, /^Found 1 match for "\*\.md" in /);
  assert.ok(r.text.includes("\n" + path.join(root, "sub", "deep", "found.md") + "  ("));

  for (const pattern of ["sub/**/*.md", "**/*.md", "sub\\deep\\*.md", "found", "FOUND.MD"]) {
    r = await run("find_files", { pattern });
    assert.match(r.text, /^Found 1 match /, pattern);
  }
  r = await run("find_files", { pattern: "*.{md,csv}" });
  assert.match(r.text, /^Found 2 matches /);

  // A folder is found too, and shown with a trailing separator.
  r = await run("find_files", { glob: "deep" });
  assert.ok(r.text.includes("\n" + path.join(root, "sub", "deep") + path.sep));

  // A full path in the pattern is a folder plus a pattern.
  r = await run("find_files", { pattern: path.join(root, "*.txt") });
  assert.match(r.text, /^Found 8 matches for "\*\.txt" in /);

  // Without a path, every folder is searched.
  r = await run("find_files", { pattern: "notes.txt" }, { roots: [root, second] });
  assert.match(r.text, /^Found 2 matches /);

  r = await run("find_files", { pattern: "*", path: "notes.txt" });
  assert.equal(r.ok, false);
  assert.match(r.text, /is not a folder/);
});

test("find_files does not go into private folders, node_modules, the app's data or links", async () => {
  for (const pattern of ["index.js", "secret", "history", "config", "server.pem", ".env.local"]) {
    const r = await run("find_files", { pattern });
    assert.match(r.text, /^Nothing matches /, pattern);
  }
  const r = await run("find_files", { pattern: "id_ed25519*" });
  assert.match(r.text, /^Found 1 match /);
  assert.ok(r.text.includes("id_ed25519.pub"));
});

test("find_files stops at its result limit and says so", async () => {
  for (let i = 0; i < ft.LIMITS.findResults + 10; i++) put("manyroot/f" + String(i).padStart(3, "0") + ".txt", "x");
  const r = await ft.runTool("find_files", { pattern: "*.txt" }, { roots: [path.join(base, "manyroot")] });
  assert.match(r.text, new RegExp("^Found " + ft.LIMITS.findResults + " matches "));
  assert.match(r.text, /\[Stopped at the result limit\. Give a narrower path or pattern to see the rest\.\]$/);
});

// ---------- search_text ----------

test("search_text finds matching lines and says what it did not search", async () => {
  const r = await run("search_text", { query: "needle" });
  assert.equal(r.ok, true);
  const t = r.text;
  assert.match(t, /^Found 23 matches for "needle" in .* \(12 files searched\):\n/);
  assert.ok(t.includes(path.join(root, "sub", "deep", "found.md") + "\n  2: The Needle is here"));
  assert.ok(t.includes(path.join(root, "utf16.txt") + "\n  1: needle in utf-16"));
  assert.ok(t.includes(path.join(root, "latin.txt") + "\n  1: café needle"));
  assert.ok(t.includes("\n  20: needle 20\n  (10 more matching lines in this file)"));
  assert.match(t, /\nNot searched: 1 file over 4\.0 MB, 4 PDF, Office or other binary files\.$/);
  for (const absent of ["history.txt", "index.js", "secret.txt", "big.log", ".env"]) {
    assert.ok(!t.includes(absent), absent);
  }
  assert.equal(r.summary, "Searched for \"needle\": 23 matches in 4 files");
});

test("search_text: case, regular expressions, include patterns and a single file", async () => {
  let r = await run("search_text", { query: "Needle", case_sensitive: true });
  assert.match(r.text, /^Found 1 match for "Needle"/);
  r = await run("search_text", { query: "ne+dle \\d+$", regex: "true" });
  assert.match(r.text, /^Found 20 matches /);
  r = await run("search_text", { query: "(", regex: true });
  assert.equal(r.ok, false);
  assert.match(r.text, /Invalid regular expression/);
  r = await run("search_text", { query: "(" }); // not a regular expression: plain text
  assert.equal(r.ok, true);
  assert.match(r.text, /^No matches for "\(" /);

  for (const [include, count] of [["md", 1], [".md", 1], ["*.md", 1], ["*.md,*.txt", 23], [".md, txt", 23], ["*.{md,csv}", 1], ["sub/**", 1], ["notes.txt", 0]]) {
    r = await run("search_text", { query: "needle", include });
    assert.match(r.text, count ? new RegExp("^Found " + count + " match") : /^No matches/, include);
  }

  r = await run("search_text", { text: "beta", file: "notes.txt" });
  assert.match(r.text, /^Found 1 match for "beta" in .*notes\.txt \(1 file searched\):\n.*notes\.txt\n {2}2: beta$/);
});

// ---------- where the tools may go ----------

test("paths outside the folders are refused, however they are written", async () => {
  await refused("../outside/secret.txt", OUTSIDE);
  await refused("sub/../../outside/secret.txt", OUTSIDE);
  await refused(path.join(outside, "secret.txt"), OUTSIDE);
  await refused(pathToFileURL(path.join(outside, "secret.txt")).href, OUTSIDE);
  await refused(base, OUTSIDE);
  await refused("~", OUTSIDE);
  await refused("missing.txt", /^Error: Not found: missing\.txt$/);
});

test("Windows: device paths, streams, reserved names, trailing dots and wildcards are refused", winOnly, async () => {
  await refused("\\\\?\\" + path.join(root, "notes.txt"), /Device paths/);
  await refused("\\\\.\\PhysicalDrive0", /Device paths/);
  await refused("\\\\server\\share\\x.txt", OUTSIDE);
  await refused("notes.txt:secret", /alternate data streams/);
  await refused("notes.txt::$DATA", /alternate data streams/);
  for (const p of ["NUL", "sub\\AUX", "COM\u00b9", "CONOUT$"]) {
    await refused(p, /reserved device name|Device paths/);
  }
  // A device name with an extension is an ordinary file name on Windows 11.
  for (const p of ["con.txt", "lpt9.log"]) {
    await refused(p, new RegExp("^Error: Not found: " + p.replace(".", "\\.") + "$"));
  }
  await refused("notes.txt.", /dots and spaces at the end/);
  await refused("sub. \\data.csv", /dots and spaces at the end/);
  await refused("*.txt", /Wildcards are not allowed/);
  await refused("no<te>s.txt", /characters Windows does not allow/);
});

test("private files, private folders and the app's own data are not opened", async () => {
  for (const p of [".env", ".env.local", ".ssh/config", "id_ed25519", "server.pem", ".ssh"]) await refused(p, PRIVATE);
  await refused("chat-data/history.txt", /own data folder/);
  for (const p of [".env.example", "id_ed25519.pub"]) {
    const r = await run("read_file", { path: p });
    assert.equal(r.ok, true, p);
  }
  let r = await run("search_text", { query: "SECRET", path: ".env" });
  assert.match(r.text, PRIVATE);
  r = await run("list_directory", { path: ".ssh" });
  assert.match(r.text, PRIVATE);
  r = await run("list_directory", { path: "chat-data" });
  assert.match(r.text, /own data folder/);
});

test("a junction inside a folder does not lead out of it", { skip: hasEscape ? false : "cannot make a junction here" }, async () => {
  const LEADS = /leads outside the allowed folders/;
  let r = await run("read_file", { path: "escape/secret.txt" });
  assert.equal(r.ok, false);
  assert.match(r.text, LEADS);
  r = await run("list_directory", { path: "escape" });
  assert.match(r.text, LEADS);
  r = await run("search_text", { query: "needle", path: "escape" });
  assert.match(r.text, LEADS);
  r = await run("find_files", { pattern: "*", path: path.join(root, "escape") });
  assert.match(r.text, LEADS);
});

test("a folder chosen through a junction works, and a relative path tries each folder", async () => {
  if (hasRootLink) {
    const r = await ft.runTool("read_file", { path: path.join(rootLink, "notes.txt") }, { roots: [rootLink] });
    assert.equal(r.ok, true);
    assert.ok(r.text.startsWith("File " + path.join(root, "notes.txt") + " ("));
  }
  const two = { roots: [root, second] };
  let r = await run("read_file", { path: "only-in-second.txt" }, two);
  assert.match(r.text, /\n1: second\n/);
  r = await run("read_file", { path: "notes.txt" }, two);
  assert.match(r.text, /\n1: alpha\n/); // the first folder wins

  r = await run("read_file", { file_path: "\"notes.txt\"" });
  assert.equal(r.ok, true);
  r = await run("read_file", { path: pathToFileURL(path.join(root, "notes.txt")).href });
  assert.equal(r.ok, true);
  if (WIN) {
    r = await run("read_file", { path: path.join(root, "notes.txt").toUpperCase() });
    assert.equal(r.ok, true);
  }
});

test("runTool never throws: bad names, bad arguments and missing folders come back as errors", async () => {
  let r = await run("delete_file", { path: "notes.txt" });
  assert.deepEqual([r.ok, r.summary], [false, "Unknown tool"]);
  r = await ft.runTool("list_directory", {}, { roots: [path.join(base, "gone")] });
  assert.match(r.text, /none of the allowed folders can be opened/);
  r = await ft.runTool("list_directory", {}, { roots: ["relative\\folder"] });
  assert.match(r.text, /none of the allowed folders can be opened/);
  r = await run("read_file", null);
  assert.match(r.text, /A path is needed/);
  r = await run("read_file", ["notes.txt"]);
  assert.match(r.text, /A path is needed/);
  r = await run("find_files", {});
  assert.match(r.text, /pattern is required/);
  r = await run("find_files", { pattern: "x".repeat(2000) });
  assert.match(r.text, /pattern is too long/);
  r = await run("read_file", { path: "a".repeat(3000) });
  assert.match(r.text, /path is too long/);
  r = await run("read_file", { path: "notes\0.txt" });
  assert.match(r.text, /NUL character/);
});

// ---------- helpers ----------

test("the read tools are described in the OpenAI function format", () => {
  assert.deepEqual(ft.TOOL_NAMES, ["list_directory", "find_files", "search_text", "read_file", "read_docx", "read_xlsx", "read_pptx"]);
  for (const t of ft.TOOL_DEFS) {
    assert.equal(t.type, "function");
    assert.equal(t.function.parameters.type, "object");
    for (const req of t.function.parameters.required) assert.ok(req in t.function.parameters.properties, req);
  }
});

test("globToRegExp", () => {
  const m = (g, s) => ft.globToRegExp(g, "i").test(s);
  assert.ok(m("*.txt", "a.txt"));
  assert.ok(!m("*.txt", "a/b.txt"));
  assert.ok(m("**/*.txt", "b.txt"));
  assert.ok(m("**/*.txt", "a/b/c.txt"));
  assert.ok(m("a?c", "abc"));
  assert.ok(!m("a?c", "a/c"));
  assert.ok(m("[ab]x", "bx"));
  assert.ok(!m("[!ab]x", "bx"));
  assert.ok(m("[!ab]x", "cx"));
  assert.ok(m("{a,b}.txt", "b.txt"));
  assert.ok(m("{*.md,src/*.{py,js}}", "src/x.js"));
  assert.ok(m("report (1)+$.txt", "report (1)+$.txt"));
  assert.ok(m("a[b", "a[b"));
  assert.ok(m("*.TXT", "a.txt"));
});

test("includeGlob", () => {
  assert.equal(ft.includeGlob("*.md"), "*.md");
  assert.equal(ft.includeGlob(".md"), "*.md");
  assert.equal(ft.includeGlob("md"), "{md,*.md}");
  assert.equal(ft.includeGlob("Makefile"), "{Makefile,*.Makefile}");
  assert.equal(ft.includeGlob("README.md"), "README.md");
  assert.equal(ft.includeGlob("*.py, *.txt"), "{*.py,*.txt}");
  assert.equal(ft.includeGlob("*.{py,js},*.md"), "{*.{py,js},*.md}");
  assert.equal(ft.includeGlob("src\\*.py"), "src/*.py");
  assert.equal(ft.includeGlob(" , "), "*");
});

test("decodeWhole and splitLines", () => {
  assert.deepEqual(ft.decodeWhole(Buffer.from([0xef, 0xbb, 0xbf, 0x68, 0x69])), { text: "hi", label: "UTF-8" });
  assert.deepEqual(ft.decodeWhole(Buffer.from([0xfe, 0xff, 0, 0x68, 0, 0x69])), { text: "hi", label: "UTF-16 BE" });
  assert.equal(ft.decodeWhole(Buffer.from([0x68, 0, 0x69])), null);
  assert.deepEqual(ft.decodeWhole(Buffer.from([0x63, 0x61, 0x66, 0xe9])), { text: "café", label: "Windows-1252" });
  assert.deepEqual(ft.splitLines("a\r\nb\n"), ["a", "b"]);
  assert.deepEqual(ft.splitLines("a"), ["a"]);
});

test("isPrivateName, isInside and isOnlineOnly", () => {
  assert.ok(ft.isPrivateName(".ssh", true));
  assert.ok(!ft.isPrivateName(".ssh", false));
  assert.ok(ft.isPrivateName("ID_RSA"));
  assert.ok(!ft.isPrivateName("id_rsa.pub"));
  assert.ok(ft.isPrivateName("Login Data"));
  assert.ok(ft.isPrivateName("vault.kdbx"));
  assert.ok(ft.isPrivateName(".env.production"));
  assert.ok(!ft.isPrivateName(".env.sample"));
  assert.ok(!ft.isPrivateName("environment.txt"));
  if (WIN) {
    assert.ok(ft.isInside("C:\\A\\b", "c:\\a"));
    assert.ok(!ft.isInside("C:\\ab", "C:\\a"));
    assert.ok(ft.isInside("C:\\x", "C:\\"));
  }
  const st = (blocks, size, file = true) => ({ blocks, size, isFile: () => file });
  assert.equal(ft.isOnlineOnly(st(0, 50000)), WIN);
  assert.equal(ft.isOnlineOnly(st(0, 900)), false);
  assert.equal(ft.isOnlineOnly(st(8, 50000)), false);
  assert.equal(ft.isOnlineOnly(st(0, 50000, false)), false);
});
