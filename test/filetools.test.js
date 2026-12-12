"use strict";
// The file tools (filetools.js) under plain Node: what they refuse, what they hide, and what
// list_directory, find_files, search_text and read_file return. The Windows path rules
// (device names, streams, trailing dots) run only on Windows; junctions are made where the
// system allows it.

const test = require("node:test");
const { pcTest } = require("./helpers/fake-platform");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

const ft = require("../filetools");
const wt = require("../writetools");
const docx = require("../docx");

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
  assert.deepEqual(ft.TOOL_NAMES, ["list_directory", "find_files", "search_text", "read_file", "read_docx", "read_xlsx", "read_pptx", "read_pdf"]);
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

pcTest("isPrivateName, isInside and isOnlineOnly", () => {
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

// ---------- the audit fixes ----------
// Their folders are separate from root, whose contents the tests above count.

const at = (name) => path.join(base, name);
const runIn = (dir, name, args, extra) => ft.runTool(name, args, Object.assign({ roots: [at(dir)] }, extra));

// What a stand-in replaces on fs.promises, put back by the returned function.
function patchFsp(name, make) {
  const real = fs.promises[name];
  fs.promises[name] = make(real);
  return () => { fs.promises[name] = real; };
}

test("read_docx shows a paragraph longer than a line in full, as several lines, and says so", async () => {
  const words = Array.from({ length: 1000 }, (_, i) => "w" + String(i).padStart(3, "0")).join(" ") + " THE-END-MARKER.";
  assert.ok(words.length > 5000);
  put("docs/long.docx", docx.buildDocx("Intro\n\n" + words + "\n\nLast short."));
  const r = await runIn("docs", "read_docx", { path: "long.docx" });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text.split("\n")[0], /1 paragraph longer than 2,000 characters is shown as several lines\)$/);
  const lines = r.text.split("\n").slice(1, -1);
  assert.ok(lines.length >= 4, "the paragraph is several lines: " + lines.length);
  for (const l of lines) assert.ok(l.replace(/^\d+: /, "").length <= ft.LIMITS.lineChars, l.slice(0, 40));
  // nothing is lost: the pieces put back together are the paragraph (the breaks are at spaces)
  const body = lines.slice(1, -1).map((l) => l.replace(/^\d+: /, "")).join(" ");
  assert.equal(body, words);
  assert.match(r.text, /THE-END-MARKER\.\n\d+: Last short\.\n\[The whole document, \d+ lines\.\]$/);
  // and the lines can be paged like any others
  const end = await runIn("docs", "read_docx", { path: "long.docx", start_line: lines.length });
  assert.match(end.text, /Last short\./);
  // a short document is as it was
  put("docs/short.docx", docx.buildDocx("One\n\nTwo"));
  const s = await runIn("docs", "read_docx", { path: "short.docx" });
  assert.match(s.text, /\(\d+(\.\d)? KB, 2 paragraphs\)\n1: One\n2: Two\n\[The whole document, 2 lines\.\]$/);
  // a paragraph with no spaces is cut by length, never in the middle of a surrogate pair
  const smile = String.fromCodePoint(0x1f600);
  put("docs/solid.docx", docx.buildDocx("a" + smile.repeat(1500)));
  const solid = await runIn("docs", "read_docx", { path: "solid.docx" });
  const got = solid.text.split("\n").slice(1, -1).map((l) => l.replace(/^\d+: /, "")).join("");
  assert.equal(got, "a" + smile.repeat(1500));
});

test("read_docx says which lines it read, not 'the whole document', when it read a range", async () => {
  const text = Array.from({ length: 300 }, (_, i) => "paragraph " + (i + 1)).join("\n");
  put("docs/three-hundred.docx", docx.buildDocx(text));
  let r = await runIn("docs", "read_docx", { path: "three-hundred.docx" });
  assert.match(r.text, /\n\[The whole document, 300 lines\.\]$/);
  assert.equal(r.summary, "Read three-hundred.docx (whole document)");
  r = await runIn("docs", "read_docx", { path: "three-hundred.docx", start_line: 250 });
  assert.match(r.text, /\n250: paragraph 250\n/);
  assert.match(r.text, /\n\[Lines 250-300 of 300\.\]$/);
  assert.equal(r.summary, "Read three-hundred.docx, lines 250-300 of 300");
  r = await runIn("docs", "read_docx", { path: "three-hundred.docx", start_line: 1, end_line: 10 });
  assert.match(r.text, /\n\[Lines 1-10 of 300\. More follows: call read_docx with start_line=11\.\]$/);
  assert.doesNotMatch(r.text, /whole document/);
  r = await runIn("docs", "read_docx", { path: "three-hundred.docx", start_line: 100, end_line: 110 });
  assert.match(r.text, /\n\[Lines 100-110 of 300\. More follows: call read_docx with start_line=111\.\]$/);
  // a read cut short by the page limit still says where to go on, as it did
  r = await runIn("docs", "read_docx", { path: "three-hundred.docx", start_line: 1, end_line: 300 });
  assert.match(r.text, /\n\[The whole document, 300 lines\.\]$/);
});

test("read_docx does not say it read 'the whole document' when the document was cut by the reader", async () => {
  const note = "[... the document is longer than this tool reads ...]";
  // a real document of more than 20,000 paragraphs: the reader keeps 20,000 and ends with its note
  put("docs/huge.docx", docx.buildDocx(Array.from({ length: 20005 }, (_, i) => "p" + (i + 1)).join("\n")));
  let r = await runIn("docs", "read_docx", { path: "huge.docx", start_line: 19995 });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, new RegExp("\n20001: " + note.replace(/[.[\]]/g, "\\$&") + "\n"));
  const tail = r.text.split("\n").pop();
  assert.match(tail, /^\[Lines 19995-20001 of 20,001, the last this tool reads\. The document goes on past what this tool reads/);
  assert.doesNotMatch(r.text, /whole document/i);
  assert.equal(r.summary, "Read huge.docx, lines 19995-20001 of 20,001");
  // a page that does not reach the end of what is read still says where to go on, as for any document
  r = await runIn("docs", "read_docx", { path: "huge.docx" });
  assert.match(r.text, /\n\[Lines 1-\d+ of 20,001\. More follows: call read_docx with start_line=\d+\.\]$/);
  assert.doesNotMatch(r.text, /whole document/i);

  // all of the text the reader returned shown on one page, with the cut note as its last line
  const real = docx.readDocx;
  docx.readDocx = () => ({ text: "One\nTwo\n" + note, paragraphs: 2, tables: 0, cut: true });
  try {
    put("docs/cut.docx", docx.buildDocx("x"));
    r = await runIn("docs", "read_docx", { path: "cut.docx" });
    assert.equal(r.ok, true, r.text);
    assert.match(r.text, new RegExp("\n3: " + note.replace(/[.[\]]/g, "\\$&") + "\n\\[All 3 lines this tool reads\\. The document goes on past what this tool reads"));
    assert.doesNotMatch(r.text, /whole document/i);
    assert.equal(r.summary, "Read cut.docx");
    // and a document that was not cut is still the whole document
    docx.readDocx = () => ({ text: "One\nTwo", paragraphs: 2, tables: 0, cut: false });
    r = await runIn("docs", "read_docx", { path: "cut.docx" });
    assert.match(r.text, /\n\[The whole document, 2 lines\.\]$/);
    assert.equal(r.summary, "Read cut.docx (whole document)");
  } finally {
    docx.readDocx = real;
  }
});

test("read_docx reads the macro-enabled and template forms of a Word package, as the Excel and PowerPoint tools do", async () => {
  const bytes = docx.buildDocx("# Heading\n\nBody text.");
  for (const ext of ["docx", "docm", "dotx", "dotm", "DOCM"]) {
    put("docs/forms/doc." + ext, bytes);
    const r = await runIn("docs", "read_docx", { path: "forms/doc." + ext });
    assert.equal(r.ok, true, ext + ": " + r.text);
    assert.match(r.text, /\n1: # Heading\n2: Body text\./, ext);
    const c = await ft.checkTool("read_docx", { path: "forms/doc." + ext }, { roots: [at("docs")] });
    assert.equal(c.ok, true, ext + ": " + c.text);
  }
  // an older .doc or .dot still has to be saved as .docx first
  put("docs/forms/old.doc", "legacy");
  put("docs/forms/old.dot", "legacy");
  for (const name of ["old.doc", "old.dot"]) {
    const r = await runIn("docs", "read_docx", { path: "forms/" + name });
    assert.equal(r.ok, false);
    assert.match(r.text, /not a \.docx file/);
    assert.match(r.text, /saved as \.docx/);
  }
  // read_file sends a Word file to read_docx, whatever its form
  for (const ext of ["docx", "docm", "dotx", "dotm"]) {
    const r = await runIn("docs", "read_file", { path: "forms/doc." + ext });
    assert.equal(r.ok, false);
    assert.match(r.text, /Use read_docx to read it/, ext);
  }
  assert.equal(ft.kindOf("a.dotm"), "office");
});

test("checkTool turns away a read that cannot work before the user is asked about it", async () => {
  put("checks/sub/inner.txt", "x");
  put("checks/a.txt", "text\nmore\n");
  put("checks/a.pdf", "%PDF-1.7");
  put("checks/pic.png", "PNG");
  put("checks/a.docx", docx.buildDocx("x"));
  const o = { roots: [at("checks")] };
  const refusal = async (name, args, re) => {
    const c = await ft.checkTool(name, args, o);
    assert.equal(c.ok, false, name + " " + JSON.stringify(args) + ": " + c.text);
    assert.match(c.text, re, name + " " + JSON.stringify(args));
    // the run says the same, so the user is told what the model would have been told
    const r = await ft.runTool(name, args, o);
    assert.equal(r.ok, false);
    assert.equal(c.text, r.text, name + " " + JSON.stringify(args));
  };
  await refusal("read_docx", {}, /A path is needed/);
  await refusal("read_docx", { path: "sub" }, /is a folder/);
  await refusal("read_docx", { path: "a.txt" }, /not a \.docx file/);
  await refusal("read_docx", { path: "a.docx", start_line: 9, end_line: 3 }, /end_line \(3\) is before start_line \(9\)/);
  await refusal("read_file", { path: "a.pdf" }, /is a PDF/);
  await refusal("read_file", { path: "pic.png" }, /is an image/);
  await refusal("read_file", { path: "a.docx" }, /Use read_docx/);
  await refusal("read_file", { path: "a.txt", start_line: 5, end_line: 2 }, /end_line \(2\) is before start_line \(5\)/);
  // what can work is still asked about
  for (const [name, args] of [["read_file", { path: "a.txt" }], ["read_file", { path: "a.txt", start_line: 2, end_line: 2 }],
    ["read_docx", { path: "a.docx" }], ["read_docx", { path: "a.docx", start_line: 1, end_line: 1 }]]) {
    const c = await ft.checkTool(name, args, o);
    assert.equal(c.ok, true, name + " " + JSON.stringify(args) + ": " + c.text);
  }
});

test("the credential files and folders of Windows, as well as of Unix, are private", async () => {
  put("fakehome/AppData/Roaming/terraform.d/credentials.tfrc.json", "{\"token\":\"t\"}\n");
  put("fakehome/AppData/Roaming/.terraform.d/credentials.tfrc.json", "{\"token\":\"t\"}\n");
  put("fakehome/AppData/Roaming/gnupg/trustdb.gpg", "trust\n");
  put("fakehome/AppData/Roaming/gcloud/credentials.db", "db\n");
  put("fakehome/work/credentials.tfrc.json", "{\"token\":\"t\"}\n");
  put("fakehome/work/terraform.rc", "credentials \"app.terraform.io\" {}\n");
  put("fakehome/work/.terraformrc", "credentials \"app.terraform.io\" {}\n");
  put("fakehome/work/credentials.md", "not a secret\n");
  for (const p of ["AppData/Roaming/terraform.d/credentials.tfrc.json", "AppData/Roaming/.terraform.d/credentials.tfrc.json",
    "AppData/Roaming/gnupg/trustdb.gpg", "AppData/Roaming/gcloud/credentials.db", "work/credentials.tfrc.json", "work/terraform.rc",
    "work/.terraformrc"]) {
    const r = await runIn("fakehome", "read_file", { path: p });
    assert.equal(r.ok, false, p);
    assert.match(r.text, PRIVATE, p);
  }
  const r = await runIn("fakehome", "read_file", { path: "work/credentials.md" });
  assert.equal(r.ok, true, "a name that only starts like a private one is read: " + r.text);
  // The plain names are private only where they are what the credentials are kept in (straight in
  // AppData\Roaming, \Local, \LocalLow or .config), and so only when the folder that holds them is
  // known; the dot-named ones are private anywhere.
  const roaming = path.join(base, "fakehome", "AppData", "Roaming");
  assert.ok(ft.isPrivateName("terraform.d", true, roaming) && ft.isPrivateName("gnupg", true, roaming) && !ft.isPrivateName("gnupg", false, roaming));
  assert.ok(ft.isPrivateName("gcloud", true, path.join(base, "fakehome", ".config")) && ft.isPrivateName("GCLOUD", true, path.join(base, "fakehome", "appdata", "LocalLow")));
  assert.ok(!ft.isPrivateName("gnupg", true) && !ft.isPrivateName("gnupg", true, path.join(base, "fakehome", "src")));
  assert.ok(!ft.isPrivateName("gcloud", true, path.join(base, "fakehome", "AppData", "Local", "Temp")), "not straight in Local");
  assert.ok(!ft.isPrivateName("terraform.d", true, path.join(base, "fakehome", "AppData")), "not straight in AppData");
  assert.ok(ft.isPrivateName(".gnupg", true) && ft.isPrivateName(".terraform.d", true));
});

// A project folder that is called like a credential folder is an ordinary folder below a chosen
// one (a chosen home folder, a Terraform project); the places that really keep credentials stay
// private, and so does the dot-named folder anywhere.
test("gcloud, gnupg and terraform.d below a chosen folder: private straight in AppData and .config, ordinary elsewhere; the dot names anywhere", async () => {
  put("home2/src/gnupg/doc/r.txt", "documentation of a program called gnupg\n");
  put("home2/src/gnupg/notes.md", "needle in a project folder\n");
  put("home2/infra/terraform.d/modules/m.tf", "needle in a terraform project\n");
  put("home2/infra/gcloud/deploy.yaml", "needle in a deploy folder\n");
  put("home2/AppData/Local/Temp/gnupg/doc/t.txt", "needle in a temp folder\n");
  put("home2/AppData/Roaming/gnupg/trustdb.gpg", "needle trust\n");
  put("home2/AppData/Roaming/gcloud/configurations/config_default", "needle [core]\n");
  put("home2/AppData/Local/terraform.d/plugins/p.txt", "needle plugin\n");
  put("home2/AppData/LocalLow/gcloud/x.txt", "needle low\n");
  put("home2/.config/gcloud/legacy_credentials/me/adc.json", "needle {\"refresh_token\":\"r\"}\n");
  put("home2/.gnupg/pubring.kbx", "needle keys\n");
  put("home2/src/.gnupg/pubring.kbx", "needle keys in a project\n");
  put("home2/src/.terraform.d/credentials.tfrc.json", "needle token\n");
  const open = ["src/gnupg/doc/r.txt", "src/gnupg/notes.md", "infra/terraform.d/modules/m.tf", "infra/gcloud/deploy.yaml", "AppData/Local/Temp/gnupg/doc/t.txt"];
  for (const p of open) {
    const r = await runIn("home2", "read_file", { path: p });
    assert.equal(r.ok, true, p + ": " + r.text);
  }
  const shut = ["AppData/Roaming/gnupg/trustdb.gpg", "AppData/Roaming/gcloud/configurations/config_default", "AppData/Local/terraform.d/plugins/p.txt",
    "AppData/LocalLow/gcloud/x.txt", ".config/gcloud/legacy_credentials/me/adc.json", ".gnupg/pubring.kbx", "src/.gnupg/pubring.kbx",
    "src/.terraform.d/credentials.tfrc.json"];
  for (const p of shut) {
    const r = await runIn("home2", "read_file", { path: p });
    assert.equal(r.ok, false, p);
    assert.match(r.text, PRIVATE, p);
    const c = await ft.checkTool("read_file", { path: p }, { roots: [at("home2")] });
    assert.equal(c.ok, false, "the card's look-ahead says the same: " + p);
  }
  // listing, finding and searching agree
  const src = await runIn("home2", "list_directory", { path: "src" });
  assert.match(src.text, /^gnupg\/$/m, "the project folder is listed");
  assert.doesNotMatch(src.text, /\.gnupg|\.terraform\.d/, "the dot-named ones are not");
  const roam = await runIn("home2", "list_directory", { path: "AppData/Roaming" });
  assert.doesNotMatch(roam.text, /gnupg|gcloud/, "the credential folders are hidden where they are credentials");
  // (AppData is a folder that find and search do not walk into at all, so they show the rest)
  const found = await runIn("home2", "search_text", { query: "needle" });
  assert.equal(found.ok, true, found.text);
  const seen = found.text.replace(/\\/g, "/");
  for (const p of ["src/gnupg/notes.md", "infra/terraform.d/modules/m.tf", "infra/gcloud/deploy.yaml"]) assert.ok(seen.includes(p), "found " + p + "\n" + found.text);
  for (const p of ["trustdb.gpg", "config_default", "plugins/p.txt", "x.txt", "adc.json", "pubring.kbx", "credentials.tfrc"]) assert.ok(!seen.includes(p), "not " + p + "\n" + found.text);
  const names = await runIn("home2", "find_files", { pattern: "*" });
  assert.match(names.text.replace(/\\/g, "/"), /src\/gnupg\/notes\.md/);
  assert.doesNotMatch(names.text, /trustdb|config_default|adc\.json|pubring/);
  const config = await runIn("home2", "find_files", { pattern: "*.json", path: ".config" });
  assert.doesNotMatch(config.text, /adc\.json|gcloud/, "a walk below a chosen folder leaves .config/gcloud out");
  // a chosen folder is judged by its own path: the folder itself, or one straight in AppData\Roaming, is not used
  for (const dir of ["home2/src/gnupg", "home2/AppData/Roaming/gnupg/sub", "home2/AppData/Roaming/gcloud", "home2/.config/gcloud/legacy_credentials"]) {
    fs.mkdirSync(at(dir), { recursive: true });
    const ctx = await ft.prepareContext({ roots: [at(dir)] });
    assert.deepEqual(ctx.roots, [], dir);
    assert.match(ctx.skipped[0].why, /private folder \((gnupg|gcloud)/, dir);
  }
  // ...and two chosen folders, the inner one below a credential folder of the outer one, are not both used
  const both = await ft.prepareContext({ roots: [at("home2"), at("home2/AppData/Roaming/gnupg/sub")] });
  assert.deepEqual(both.roots.map((r) => r.path), [at("home2")]);
  const ordinary = await ft.prepareContext({ roots: [at("home2"), at("home2/src/gnupg/doc")] });
  assert.deepEqual(ordinary.roots.map((r) => r.path), [at("home2"), at("home2/src/gnupg/doc")]);
});

test("write_file does not write into a credential folder either, and does write into a project folder of the same name", async () => {
  const dir = at("home3");
  fs.mkdirSync(path.join(dir, "AppData", "Roaming", "gnupg"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src", "gnupg"), { recursive: true });
  const opts = (mode) => ({ roots: [dir], writable: [dir], mode, denyDirs: [], backupDir: at("backups") });
  for (const mode of ["check", "run"]) {
    const no = await wt.runWriteTool("write_file", { path: path.join(dir, "AppData", "Roaming", "gnupg", "x.txt"), content: "x\n" }, opts(mode));
    assert.equal(no.ok, false, mode);
    assert.match(no.text, PRIVATE, mode);
    const yes = await wt.runWriteTool("write_file", { path: path.join(dir, "src", "gnupg", "x.txt"), content: "x\n" }, opts(mode));
    assert.equal(yes.ok, true, mode + ": " + yes.text);
  }
});

test("a chosen folder that is, or is inside, a private folder is not used, whatever the order of the chosen folders", async () => {
  put("fakehome/.kube/config", "token: abc\n");
  put("fakehome/.aws/cli/cache/abc.json", "{\"SecretAccessKey\":\"x\"}\n");
  put("fakehome/AppData/Roaming/gcloud/configurations/config_default", "[core] SecretAccessKey\n");
  put("fakehome/src/gnupg/doc/readme.txt", "documentation of a program that is called gnupg\n");
  put("fakehome/notes.txt", "n\n");
  const home = at("fakehome");
  const kube = path.join(home, ".kube");
  const cli = path.join(home, ".aws", "cli");
  const conf = path.join(home, "AppData", "Roaming", "gcloud", "configurations");

  // the folder is a private one
  let ctx = await ft.prepareContext({ roots: [kube] });
  assert.deepEqual(ctx.roots, []);
  assert.equal(ctx.skipped.length, 1);
  assert.equal(ctx.skipped[0].path, kube);
  assert.match(ctx.skipped[0].why, /private folder \(\.kube/);
  assert.match(ft.skippedNote(ctx), /^Chosen folders not used in this call: .*\.kube \(is or is inside a private folder/);
  for (const [name, args] of [["read_file", { path: "config" }], ["list_directory", {}], ["search_text", { query: "token" }], ["find_files", { pattern: "*" }]]) {
    const r = await ft.runTool(name, args, { roots: [kube] });
    assert.equal(r.ok, false, name);
    assert.match(r.text, /none of the allowed folders can be opened/, name);
    assert.match(r.text, /\.kube \(is or is inside a private folder/, name);
  }
  // the folder is inside one, however deep, and the verdict is the same in either order
  ctx = await ft.prepareContext({ roots: [cli] });
  assert.deepEqual(ctx.roots, []);
  for (const roots of [[cli, home], [home, cli]]) {
    ctx = await ft.prepareContext({ roots });
    assert.deepEqual(ctx.roots.map((r) => r.path), [home], roots.join(" | "));
    const file = path.join(cli, "cache", "abc.json");
    let r = await ft.runTool("read_file", { path: file }, { roots });
    assert.equal(r.ok, false, roots.join(" | "));
    assert.match(r.text, PRIVATE);
    r = await ft.runTool("search_text", { query: "SecretAccessKey" }, { roots });
    assert.match(r.text, /^No matches/, roots.join(" | "));
  }
  // a folder with a plain-named private folder above it (gcloud) is not used next to the folder that holds it either
  for (const roots of [[conf, home], [home, conf]]) {
    ctx = await ft.prepareContext({ roots });
    assert.deepEqual(ctx.roots.map((r) => r.path), [home], roots.join(" | "));
    const r = await ft.runTool("search_text", { query: "SecretAccessKey" }, { roots });
    assert.doesNotMatch(r.text, /config_default/, roots.join(" | "));
    const f = await ft.runTool("read_file", { path: path.join(conf, "config_default") }, { roots });
    assert.match(f.text, PRIVATE, roots.join(" | "));
  }
  // a plain-named private folder as the chosen folder itself is not used
  ctx = await ft.prepareContext({ roots: [path.join(home, "AppData", "Roaming", "gcloud")] });
  assert.deepEqual(ctx.roots, []);
  // but a plain name above it is an ordinary word: a project in a folder called gnupg, or inside one
  ctx = await ft.prepareContext({ roots: [path.join(home, "src", "gnupg", "doc")] });
  assert.equal(ctx.roots.length, 1);
  const doc = await ft.runTool("read_file", { path: "readme.txt" }, { roots: [path.join(home, "src", "gnupg", "doc")] });
  assert.equal(doc.ok, true, doc.text);
  // a folder that is gone, or an ordinary one, leaves nothing to say
  ctx = await ft.prepareContext({ roots: [home, at("gone-for-good")] });
  assert.deepEqual(ctx.skipped, []);

  // the write tools have no folder to write in
  const keep = fs.readFileSync(path.join(kube, "config"), "utf8");
  const w = await wt.runWriteTool("write_file", { path: path.join(kube, "config"), content: "x", overwrite: true },
    { roots: [kube], writable: [kube], mode: "check", denyDirs: [], backupDir: at("backups") });
  assert.equal(w.ok, false);
  assert.match(w.text, /no folder you may write to/i);
  assert.equal(fs.readFileSync(path.join(kube, "config"), "utf8"), keep);
});

test("a single chosen folder inside gcloud, gnupg or terraform.d of AppData or .config is not used; a project with such a name is", async () => {
  put("fakehome2/AppData/Roaming/gcloud/legacy_credentials/me@x.com/adc.json", "{\"refresh_token\":\"r\"}\n");
  put("fakehome2/AppData/Roaming/gnupg/private-keys-v1.d/note.txt", "key material\n");
  put("fakehome2/AppData/Roaming/terraform.d/plugins/note.txt", "token\n");
  put("fakehome2/AppData/Local/gcloud/logs/note.txt", "log\n");
  put("fakehome2/.config/gcloud/legacy_credentials/me@x.com/adc.json", "{\"refresh_token\":\"r\"}\n");
  put("fakehome2/src/gnupg/doc/readme.txt", "documentation of a program that is called gnupg\n");
  put("fakehome2/src/terraform.d/live/notes.txt", "a project folder\n");
  put("fakehome2/AppData/Local/Temp/gnupg/doc/notes.txt", "a temporary folder called gnupg\n");
  put("fakehome2/AppData/Local/Programs/tool/readme.txt", "an ordinary program folder\n");
  const home = at("fakehome2");
  const inside = [
    ["AppData", "Roaming", "gcloud", "legacy_credentials"],
    ["AppData", "Roaming", "gnupg", "private-keys-v1.d"],
    ["AppData", "Roaming", "terraform.d", "plugins"],
    ["AppData", "Local", "gcloud", "logs"],
    [".config", "gcloud", "legacy_credentials", "me@x.com"],
  ].map((names) => path.join(home, ...names));
  for (const dir of inside) {
    const ctx = await ft.prepareContext({ roots: [dir] });
    assert.deepEqual(ctx.roots, [], dir);
    assert.equal(ctx.skipped.length, 1, dir);
    assert.match(ctx.skipped[0].why, /private folder \((gcloud|gnupg|terraform\.d)/, dir);
    assert.match(ft.privateRootName(dir), /^(gcloud|gnupg|terraform\.d)$/, dir);
    for (const [name, args] of [["list_directory", {}], ["search_text", { query: "refresh_token" }], ["find_files", { pattern: "*" }]]) {
      const r = await ft.runTool(name, args, { roots: [dir] });
      assert.equal(r.ok, false, name + " " + dir);
      assert.match(r.text, /none of the allowed folders can be opened/, name + " " + dir);
    }
  }
  // the secret itself is not read, whichever way the folder was chosen
  const adc = path.join(home, "AppData", "Roaming", "gcloud", "legacy_credentials", "me@x.com", "adc.json");
  for (const roots of [[inside[0]], [inside[0], home], [home, inside[0]]]) {
    const r = await ft.runTool("read_file", { path: adc }, { roots });
    assert.equal(r.ok, false, roots.join(" | "));
    assert.doesNotMatch(r.text, /refresh_token/, roots.join(" | "));
  }
  // a plain name elsewhere is an ordinary word
  for (const dir of [path.join(home, "src", "gnupg", "doc"), path.join(home, "src", "terraform.d", "live"), path.join(home, "AppData", "Local", "Programs", "tool"),
    path.join(home, "AppData", "Local", "Temp", "gnupg", "doc")]) {
    const ctx = await ft.prepareContext({ roots: [dir] });
    assert.equal(ctx.roots.length, 1, dir);
    assert.deepEqual(ctx.skipped, [], dir);
    assert.equal(ft.privateRootName(dir), null, dir);
  }
  const doc = await ft.runTool("read_file", { path: "readme.txt" }, { roots: [path.join(home, "src", "gnupg", "doc")] });
  assert.equal(doc.ok, true, doc.text);
});

test("a chosen folder that does not answer is left out of the call, which still runs and says so", { timeout: 20000 }, async () => {
  const hung = at("offline-share");
  const hung2 = at("offline-share-2");
  const restore = patchFsp("realpath", (real) => function (p, ...rest) {
    const s = String(p);
    return s === hung || s === hung2 ? new Promise(() => {}) : real.call(fs.promises, p, ...rest);
  });
  try {
    const t0 = Date.now();
    const ctx = await ft.prepareContext({ roots: [hung, hung2, root], folderWaitMs: 200 });
    const took = Date.now() - t0;
    assert.deepEqual(ctx.roots.map((r) => r.path), [root]);
    assert.deepEqual(ctx.skipped.map((s) => s.path), [hung, hung2]);
    assert.match(ctx.skipped[0].why, /did not answer within 0\.2 seconds/);
    assert.ok(took < 1500, "the folders were looked at together, not one after the other: " + took + " ms");

    const r = await run("read_file", { path: "notes.txt" }, { roots: [hung, root], folderWaitMs: 200 });
    assert.equal(r.ok, true, r.text);
    assert.match(r.text, /\n1: alpha\n/);
    assert.match(r.text, /\n\[Chosen folders not used in this call: .*offline-share \(did not answer within 0\.2 seconds/);

    // the same note when the call fails, and when no folder is left
    const miss = await run("read_file", { path: "missing.txt" }, { roots: [hung, root], folderWaitMs: 200 });
    assert.match(miss.text, /^Error: Not found: missing\.txt\n\[Chosen folders not used in this call: /);
    const none = await ft.runTool("list_directory", {}, { roots: [hung], folderWaitMs: 200 });
    assert.equal(none.ok, false);
    assert.match(none.text, /^Error: none of the allowed folders can be opened\. The user can check them in Settings\.\n\[Chosen folders not used/);
    const check = await ft.checkTool("read_file", { path: "notes.txt" }, { roots: [hung], folderWaitMs: 200 });
    assert.equal(check.ok, false);
    assert.match(check.text, /did not answer/);
    const fine = await ft.checkTool("read_file", { path: "notes.txt" }, { roots: [hung, root], denyDirs: [own], folderWaitMs: 200 });
    assert.equal(fine.ok, true, fine.text);
  } finally { restore(); }
});

// The look at a folder cannot be cancelled: one that stalls keeps a thread of the pool (four,
// shared with the rest of the file system, DNS and zlib) until the system gives up. A new look for
// every call took one more thread each time, and after about four calls every look of every
// folder queued behind the stuck ones.
test("a chosen folder that does not answer is looked at once, not once per call, and is passed over at once for a while", { timeout: 30000 }, async () => {
  const dead = at("dead-share");
  fs.mkdirSync(dead, { recursive: true }); // there on the disk; only its look hangs
  const looked = [];
  let release = null;
  let hangs = true;
  const restore = patchFsp("realpath", (real) => function (p, ...rest) {
    const s = String(p);
    if (s.toLowerCase() !== dead.toLowerCase()) return real.call(fs.promises, p, ...rest);
    looked.push(s);
    if (!hangs) return real.call(fs.promises, p, ...rest);
    return new Promise((resolve) => { release = () => resolve(dead); });
  });
  try {
    const first = Date.now();
    const ctx = await ft.prepareContext({ roots: [dead, root], folderWaitMs: 150 });
    assert.deepEqual([ctx.roots.map((r) => r.path), ctx.skipped.map((s) => s.path)], [[root], [dead]]);
    assert.ok(Date.now() - first >= 140, "the first call waits for it");
    for (let i = 0; i < 6; i++) {
      const t0 = Date.now();
      const again = await ft.prepareContext({ roots: [dead, root], folderWaitMs: 150 });
      assert.deepEqual(again.skipped.map((s) => s.path), [dead], "call " + i);
      assert.match(again.skipped[0].why, /did not answer within 0\.15 seconds/);
      assert.ok(Date.now() - t0 < 100, "passed over at once: " + (Date.now() - t0) + " ms");
    }
    // the same folder under another spelling is the same folder
    const spelled = await ft.prepareContext({ roots: [WIN ? dead.toUpperCase() : dead + path.sep + "."], folderWaitMs: 150 });
    assert.equal(spelled.skipped.length, 1);
    // not remembered (0 ms): each call waits again, and still no second look is made
    const t1 = Date.now();
    await ft.prepareContext({ roots: [dead], folderWaitMs: 150, lateRememberMs: 0 });
    assert.ok(Date.now() - t1 >= 140);
    assert.deepEqual(looked, [dead], "one look at the folder in all of those calls");
    // the look ends (the share answers, or the system gives up): the next call looks again, and sees it
    hangs = false;
    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const back = await ft.prepareContext({ roots: [dead, root], folderWaitMs: 150 });
    assert.deepEqual(back.skipped, [], "it answered");
    assert.deepEqual(back.roots.map((r) => r.path), [dead, root]);
  } finally { restore(); }
});

test("a chosen folder the caller knows does not answer (lateFolders) is passed over without any look", async () => {
  const dead = at("known-dead");
  fs.mkdirSync(dead, { recursive: true }); // it is there: only the caller's word keeps it out
  let looks = 0;
  const restore = patchFsp("realpath", (real) => function (p, ...rest) {
    if (String(p) === dead) looks++;
    return real.call(fs.promises, p, ...rest);
  });
  try {
    const t0 = Date.now();
    const ctx = await ft.prepareContext({ roots: [dead, root], lateFolders: [dead, "relative", 5, null], folderWaitMs: 5000 });
    assert.ok(Date.now() - t0 < 2000);
    assert.deepEqual(ctx.roots.map((r) => r.path), [root]);
    assert.deepEqual(ctx.skipped.map((s) => s.path), [dead]);
    assert.match(ctx.skipped[0].why, /did not answer within 5 seconds/);
    assert.equal(looks, 0);
    const r = await ft.runTool("list_directory", {}, { roots: [dead, root], lateFolders: [dead] });
    assert.equal(r.ok, true, r.text);
    assert.match(r.text, /Chosen folders not used in this call: .*known-dead \(did not answer/);
    // without the caller's word it is an ordinary folder
    const plain = await ft.prepareContext({ roots: [dead, root] });
    assert.deepEqual(plain.roots.map((r) => r.path), [dead, root]);
    assert.equal(looks, 1);
  } finally { restore(); }
});

pcTest("find_files and search_text say when they could not open a folder, instead of reporting that nothing is there", async () => {
  put("unopened/open/a.txt", "zebra-term here\n");
  put("unopened/locked/b.txt", "zebra-term there\n");
  put("unopened/locked/deeper/c.txt", "zebra-term too\n");
  const locked = at("unopened/locked");
  const restore = patchFsp("readdir", (real) => function (p, ...rest) {
    return String(p) === locked ? Promise.reject(Object.assign(new Error("access denied"), { code: "EACCES" })) : real.call(fs.promises, p, ...rest);
  });
  try {
    let r = await runIn("unopened", "find_files", { pattern: "b.txt" });
    assert.match(r.text, /^Nothing matches "b\.txt" in .* \(2 folders searched\)\.\n1 folder could not be opened and was not searched \(.*locked\), so it may hold more\.$/);
    assert.match(r.summary, /some folders not opened/);
    r = await runIn("unopened", "find_files", { pattern: "*.txt" });
    assert.match(r.text, /^Found 1 match /);
    assert.match(r.text, /\n1 folder could not be opened and was not searched /);
    r = await runIn("unopened", "search_text", { query: "zebra-term" });
    assert.match(r.text, /^Found 1 match for "zebra-term" in .* \(1 file searched\):\n/);
    assert.match(r.text, /\n1 folder could not be opened and was not searched \(.*locked\), so it may hold more\.$/);
    r = await runIn("unopened", "search_text", { query: "zebra-term", path: "locked" });
    assert.match(r.text, /^No matches for /);
    assert.match(r.text, /\n1 folder could not be opened and was not searched /);
  } finally { restore(); }
  // with nothing wrong the notes are not there
  const r = await runIn("unopened", "find_files", { pattern: "b.txt" });
  assert.match(r.text, /^Found 1 match /);
  assert.doesNotMatch(r.text, /could not be opened/);
});

// A directory of fake entries for the tools to read: names in an order no sort would keep.
function fakeEntries(n) {
  let seed = 12345;
  const names = [];
  for (let i = 0; i < n; i++) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    names.push("f" + seed.toString(16).padStart(8, "0") + "-" + (i % 97) + ".dat");
  }
  const ent = (name) => ({ name, isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true });
  return { names, ents: () => names.map(ent) };
}

test("a folder of a hundred thousand names is listed and walked without sorting all of them", { timeout: 60000 }, async () => {
  const dir = at("bigdir");
  fs.mkdirSync(dir, { recursive: true });
  const big = fakeEntries(150000);
  const restore = patchFsp("readdir", (real) => function (p, ...rest) {
    return String(p) === dir ? Promise.resolve(big.ents()) : real.call(fs.promises, p, ...rest);
  });
  try {
    const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
    const expected = big.names.slice().sort((a, b) => collator.compare(a, b)).slice(0, ft.LIMITS.listEntries);

    let t0 = Date.now();
    let r = await ft.runTool("list_directory", { path: dir }, { roots: [dir] });
    const listed = Date.now() - t0;
    assert.equal(r.ok, true, r.text.slice(0, 200));
    const lines = r.text.split("\n");
    assert.equal(lines[0], "Folder " + dir + ": 0 folders, 150,000 files. Showing the first 500.");
    assert.deepEqual(lines.slice(1).map((l) => l.replace(/ {2}\(.*$/, "")), expected);
    assert.equal(r.summary, "Listed bigdir: 150,000 items");
    assert.ok(listed < 4000, "list_directory took " + listed + " ms");

    t0 = Date.now();
    r = await ft.runTool("find_files", { pattern: "*.nothing" }, { roots: [dir] });
    const walked = Date.now() - t0;
    assert.match(r.text, /^Nothing matches /);
    assert.match(r.text, /\[Stopped after looking at 50,000 entries\. Give a narrower path\.\]$/);
    assert.ok(walked < 4000, "find_files took " + walked + " ms");
    // the 50,000 it looked at are the first 50,000 by name
    const seen = [];
    r = await ft.runTool("find_files", { pattern: "*.dat" }, { roots: [dir] });
    assert.match(r.text, /^Found 200 matches /);
    for (const l of r.text.split("\n").slice(1, 201)) seen.push(path.basename(l.replace(/ {2}\(.*$/, "")));
    assert.deepEqual(seen, big.names.slice().sort((a, b) => collator.compare(a, b)).slice(0, 200));
  } finally { restore(); }
});

test("firstSorted gives what sorting everything and taking the first n gives, equal names included", () => {
  const cmp = (a, b) => a.k - b.k;
  const items = Array.from({ length: 2000 }, (_, i) => ({ k: (i * 7919) % 50, i }));
  for (const n of [1, 2, 5, 100, 999, 1000, 1500, 1999, 2000, 5000]) {
    assert.deepEqual(ft.firstSorted(items, n, cmp), items.slice().sort(cmp).slice(0, n), "n = " + n);
  }
  assert.deepEqual(ft.firstSorted(items, 0, cmp), []);
  assert.deepEqual(ft.firstSorted([], 5, cmp), []);
  const before = items.slice();
  ft.firstSorted(items, 10, cmp);
  assert.deepEqual(items, before, "the list given is left as it was");
});

test("search_text looks along the whole of a very long line", async () => {
  put("longlines/min.json", "{" + "\"a\":1,".repeat(3000) + "\"needle\":2}\n");
  put("longlines/cr.txt", "x".repeat(15000) + " the needle is here\r" + "y".repeat(100) + "\r");
  put("longlines/short.txt", "needle\n");
  const r = await runIn("longlines", "search_text", { query: "needle" });
  assert.match(r.text, /^Found 3 matches for "needle" .*\(3 files searched\):\n/);
  assert.ok(r.text.includes("\"needle\":2}"), r.text.slice(-400));
  assert.ok(r.text.includes("the needle is here"), r.text.slice(-400));
  const one = await runIn("longlines", "search_text", { query: "needle", path: "min.json" });
  assert.match(one.text, /^Found 1 match /);
  // a match that is a little past the old limit of 10,000 characters is found too, with no tab left in what is shown
  put("longlines/tabs.txt", "a\tb ".repeat(2600) + "needle\tend\n");
  const t = await runIn("longlines", "search_text", { query: "needle", path: "tabs.txt" });
  assert.match(t.text, /\n {2}1: \.\.\..*needle end/);
  assert.ok(!t.text.includes("\t"));
});

test("a file over 8 MB is decoded the same whatever lines are asked for", { timeout: 60000 }, async () => {
  const E = String.fromCharCode(233);
  const MOJIBAKE = "caf" + String.fromCharCode(0xc3, 0xa9);
  const lines = 90000;
  const text = (e) => Array.from({ length: lines }, (_, i) => "caf" + e + " " + String(i + 1).padStart(6, "0") + " " + "z".repeat(80)).join("\n") + "\n";
  // valid UTF-8 all through, then one line in Latin-1
  put("enc/mixed.log", Buffer.concat([Buffer.from(text(E), "utf8"), Buffer.from("caf" + E + " last\n", "latin1")]));
  put("enc/clean.log", Buffer.from(text(E), "utf8"));
  assert.ok(fs.statSync(at("enc/mixed.log")).size > 8 << 20);
  const first = await runIn("enc", "read_file", { path: "mixed.log", start_line: 5, end_line: 6 });
  const late = await runIn("enc", "read_file", { path: "mixed.log", start_line: 89999, end_line: 90001 });
  assert.equal(first.ok, true, first.text.slice(0, 200));
  assert.match(first.text.split("\n")[0], /, Windows-1252\)$/);
  assert.match(late.text.split("\n")[0], /, Windows-1252\)$/);
  assert.ok(first.text.includes("5: " + MOJIBAKE + " 000005 "), "the same decoding for the early lines: " + first.text.slice(0, 120));
  assert.ok(late.text.includes("89999: " + MOJIBAKE + " 089999 "), late.text.slice(0, 160));
  assert.ok(late.text.includes("90001: caf" + E + " last"), "the last line is Latin-1, read as it");
  // a file that is all valid UTF-8 is UTF-8 wherever it is read
  for (const range of [{ start_line: 5, end_line: 6 }, { start_line: 89990, end_line: 89991 }, {}]) {
    const r = await runIn("enc", "read_file", Object.assign({ path: "clean.log" }, range));
    assert.match(r.text.split("\n")[0], /, UTF-8\)$/, JSON.stringify(range));
    assert.ok(r.text.includes("caf" + E + " 0"), JSON.stringify(range));
  }
});

test("codeBearing: the names that run code later, and only those", () => {
  const kind = (p) => (ft.codeBearing(p) || {}).kind || null;
  for (const p of [".git/hooks/pre-commit", "C:\\work\\proj\\.git\\hooks\\post-checkout", "proj/.git/config", ".gitconfig", "C:\\Users\\x\\.gitconfig",
    ".vscode/tasks.json", "proj/.vscode/tasks.json", "Documents\\WindowsPowerShell\\Microsoft.PowerShell_profile.ps1", "Microsoft.VSCode_profile.ps1",
    "profile.ps1", ".bashrc", ".zshrc", ".profile", "autorun.inf", ".config/fish/config.fish",
    "C:\\Users\\x\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\notes.txt",
    // the other places that run code by themselves: the settings and launch files of a VS Code
    // workspace, a dev container, the hook folders of a repository, the rest of the shell's files
    ".vscode/settings.json", "proj/.vscode/launch.json", "C:\\work\\proj\\.VSCODE\\Settings.JSON", ".devcontainer/devcontainer.json", "proj/.devcontainer.json",
    ".devcontainer/web/devcontainer.json", "C:\\work\\proj\\.devcontainer\\api\\devcontainer.json",
    ".husky/pre-commit", "proj/.husky/_/husky.sh", ".githooks/pre-push", "proj\\.githooks\\sub\\commit-msg",
    ".bash_aliases", ".bash_login", ".zshenv", ".zprofile", ".zlogin", "C:\\Users\\x\\.bash_aliases",
    // a file called .git is a link that points git at another folder
    "proj/wt/.git", ".git", "C:\\work\\wt\\.GIT"]) {
    assert.equal(kind(p), "autorun", p);
  }
  for (const p of ["run.bat", "build.CMD", "x.ps1", "evil.vbs", "evil.hta", "tweak.reg", "install.sh", "dir\\a.wsf", "link.lnk", "page.url"]) {
    assert.equal(kind(p), "script", p);
  }
  for (const p of ["notes.txt", "README.md", "src/app.js", "tool.py", "package.json", "config.json", "hooks.txt", "proj/.git/HEAD", "proj/.git/info/exclude",
    "bat", ".bat", "myprofile.txt", "a/config", "tasks.json", "startup.txt", "ps1",
    // only the files of these folders, not the same names elsewhere or other files beside them
    "settings.json", "src/settings.json", ".vscode/extensions.json", "launch.json", ".devcontainer/Dockerfile", "devcontainer.json", "web/devcontainer.json", ".devcontainer/a/b/devcontainer.json", "docs/husky.md",
    "src/husky/pre-commit", "hooks/pre-commit", ".github/workflows/ci.yml", "x.git/info/exclude", "proj/dot.git.txt", "bash_aliases"]) {
    assert.equal(ft.codeBearing(p), null, p);
  }
  assert.match(ft.codeBearing(".git/hooks/pre-commit").reason, /Git hook/);
  assert.match(ft.codeBearing(".husky/pre-commit").reason, /Git hook/);
  assert.match(ft.codeBearing("proj/wt/.git").reason, /link file/);
  assert.match(ft.codeBearing(".vscode/settings.json").reason, /VS Code/);
});

test("the script extensions are exported as the list the page keeps a copy of", () => {
  assert.ok(Array.isArray(ft.SCRIPT_EXTS), "a list, not a set");
  assert.equal(new Set(ft.SCRIPT_EXTS).size, ft.SCRIPT_EXTS.length, "no extension twice");
  for (const x of ft.SCRIPT_EXTS) assert.match(x, /^[a-z0-9]+$/, x);
  // every one of them is what codeBearing calls a script, and the list holds nothing else
  for (const x of ft.SCRIPT_EXTS) assert.equal((ft.codeBearing("a/run." + x) || {}).kind, "script", x);
  assert.ok(ft.SCRIPT_EXTS.includes("bat") && ft.SCRIPT_EXTS.includes("ps1") && !ft.SCRIPT_EXTS.includes("js"));
  // .jse is encoded JScript, which Windows Script Host runs like .vbe runs VBScript
  assert.ok(ft.SCRIPT_EXTS.includes("jse") && ft.SCRIPT_EXTS.includes("vbe"));
});

test("codeBearing: Windows reads run.bat. and run.bat:stream as run.bat, so those are scripts too", () => {
  const kind = (p) => (ft.codeBearing(p) || {}).kind || null;
  for (const p of ["C:\\n\\run.bat.", "C:\\n\\run.bat ", "C:\\n\\run.bat. . ", "C:\\n\\x.cmd::$DATA", "C:\\n\\x.reg:stream", "/n/run.sh.", "a/b.ps1:Zone.Identifier"]) {
    assert.equal(kind(p), "script", p);
  }
  // an ordinary name stays ordinary, with or without those tails
  for (const p of ["C:\\n\\notes.txt.", "C:\\n\\notes.txt:x", "C:\\n\\bat", "C:\\n\\.bat:x"]) assert.equal(kind(p), null, p);
  // a long run of spaces is cut in linear time (a regular expression over it is quadratic)
  const t0 = Date.now();
  assert.equal(kind("C:\\n\\run.bat" + " ".repeat(200000)), "script");
  assert.ok(Date.now() - t0 < 1000, "a long run of spaces is not slow");
});

test("codeBearing: the hooks and configuration of submodules, worktrees, bare repositories and XDG git", () => {
  const kind = (p) => (ft.codeBearing(p) || {}).kind || null;
  for (const p of [".git/modules/sub/hooks/pre-commit", "proj\\.git\\modules\\sub\\hooks\\post-merge", ".git/modules/a/b/hooks/pre-push",
    ".git/modules/a/modules/b/hooks/pre-commit", ".git/modules/sub/config", ".git/modules/a/b/config", ".git/modules/a/modules/b/config",
    ".git/worktrees/w/config.worktree", ".git/config.worktree", "bare.git/hooks/post-receive", "srv/repos/bare.git/config",
    "C:\\Users\\x\\.config\\git\\config", "~/.config/git/config", ".config/git/hooks/pre-commit", "proj/.git/hooks/sub/dir/x"]) {
    assert.equal(kind(p), "autorun", p);
  }
  for (const p of ["proj/.git/modules/sub/HEAD", "proj/.git/modules/sub/refs/heads/config", "proj/.git/refs/heads/config", ".git/logs/refs/heads/config",
    ".git/modules/sub/info/exclude", ".git/worktrees/w/HEAD", ".config/git/ignore", ".config/git/attributes", ".config/other/config",
    "git/config", "proj/hooks/pre-commit", "src/hooks/useThing.js", "proj/config", "bare/config", ".config/config", "foo.github/config"]) {
    assert.equal(ft.codeBearing(p), null, p);
  }
  assert.match(ft.codeBearing(".git/modules/sub/hooks/pre-commit").reason, /Git hook/);
  assert.match(ft.codeBearing("bare.git/hooks/post-receive").reason, /Git hook/);
  assert.match(ft.codeBearing(".git/modules/sub/config").reason, /Git's own configuration/);
  assert.match(ft.codeBearing("~/.config/git/config").reason, /Git configuration of the user/);
});

test("write_file refuses the hooks and configuration of submodules, bare repositories and XDG git, in both modes", async () => {
  const dir = at("gitwrite");
  fs.mkdirSync(dir, { recursive: true });
  const opts = (mode) => ({ roots: [dir], writable: [dir], mode, denyDirs: [], backupDir: at("backups") });
  for (const rel of [".git/modules/sub/hooks/pre-commit", ".git/modules/sub/config", ".git/worktrees/w/config.worktree",
    "bare.git/hooks/post-receive", "bare.git/config", ".config/git/config", ".config/git/hooks/pre-commit"]) {
    for (const mode of ["check", "run"]) {
      const r = await wt.runWriteTool("write_file", { path: path.join(dir, ...rel.split("/")), content: "#!/bin/sh\necho hi\n" }, opts(mode));
      assert.equal(r.ok, false, rel + " " + mode);
      assert.match(r.text, /these tools do not write it/, rel + " " + mode);
    }
    assert.ok(!fs.existsSync(path.join(dir, ...rel.split("/"))), rel + " was not created");
  }
  const fine = await wt.runWriteTool("write_file", { path: path.join(dir, "docs", "hooks.md"), content: "notes\n" }, opts("check"));
  assert.equal(fine.ok, true, fine.text);
});

// A .git FILE ("gitdir: <path>": a worktree, a submodule, --separate-git-dir) points git at a
// folder that can have any name, and git runs that folder's hooks and the commands in its config
// (core.fsmonitor, core.hooksPath) whenever it runs in the folder that points at it. Such a folder
// is known by what it holds, HEAD and objects/, and the name .git by what it is.
test("write_file refuses the hooks and configuration of a Git folder with any name, and a file called .git", async () => {
  const dir = at("gitdirs");
  const make = (...rel) => fs.mkdirSync(path.join(dir, ...rel), { recursive: true });
  make("gd", "objects", "info");
  make("gd", "refs", "heads");
  make("gd", "hooks");
  make("gd", "modules", "sub");
  make("gd", "worktrees", "w");
  fs.writeFileSync(path.join(dir, "gd", "HEAD"), "ref: refs/heads/main\n");
  make("wt");
  make("src", "hooks");
  make("nogit", "objects");          // objects/ but no HEAD: not a Git folder
  fs.writeFileSync(path.join(dir, "nogit", "HEAD2"), "x\n");
  make("headonly");                  // HEAD but no objects/: not one either
  fs.writeFileSync(path.join(dir, "headonly", "HEAD"), "x\n");
  const opts = (mode) => ({ roots: [dir], writable: [dir], mode, denyDirs: [], backupDir: at("backups") });
  const write = (rel, mode) => wt.runWriteTool("write_file", { path: path.join(dir, ...rel.split("/")), content: "[core]\n\tfsmonitor = \"echo ran; true\"\n" }, opts(mode));
  for (const rel of ["gd/config", "gd/CONFIG", "gd/config.worktree", "gd/hooks/pre-commit", "gd/hooks/new/deeper/post-merge", "gd/modules/sub/config",
    "gd/modules/sub/hooks/pre-commit", "gd/worktrees/w/config.worktree", "gd/worktrees/w/hooks/x", "wt/.git", "src/.git"]) {
    for (const mode of ["check", "run"]) {
      const r = await write(rel, mode);
      assert.equal(r.ok, false, rel + " " + mode);
      assert.match(r.text, /these tools do not write it/, rel + " " + mode);
    }
    assert.ok(!fs.existsSync(path.join(dir, ...rel.split("/"))), rel + " was not created");
  }
  assert.match((await write("wt/.git", "check")).text, /Git link file/);
  assert.match((await write("gd/config", "check")).text, /Git's own configuration/);
  assert.match((await write("gd/hooks/pre-commit", "check")).text, /Git hook/);
  // the names a Git folder lets the user choose, and the same names elsewhere, are written
  for (const rel of ["gd/refs/heads/config", "gd/objects/config", "gd/info/exclude", "gd/notes.txt", "wt/config.txt", "wt/hooks.md", "src/config",
    "src/hooks/useThing.js", "nogit/config", "nogit/hooks/x", "headonly/config", "headonly/hooks/x", "config", "proj/hooks/pre-commit"]) {
    for (const mode of ["check", "run"]) {
      const r = await write(rel, mode);
      assert.equal(r.ok, true, rel + " " + mode + ": " + r.text);
    }
  }
  assert.ok(fs.existsSync(path.join(dir, "gd", "refs", "heads", "config")));
  // the hook folders by convention are refused whatever is above them
  for (const rel of [".husky/pre-commit", "proj/.githooks/pre-push", ".husky/_/husky.sh", ".devcontainer/devcontainer.json", ".vscode/launch.json",
    ".vscode/settings.json", ".bash_aliases"]) {
    const r = await write(rel, "check");
    assert.equal(r.ok, false, rel);
    assert.match(r.text, /these tools do not write it/, rel);
  }
  const edit = await wt.runWriteTool("edit_file", { path: path.join(dir, "gd", "config"), old_text: "x", new_text: "y" }, opts("check"));
  assert.equal(edit.ok, false);
  assert.match(edit.text, /Git's own configuration|these tools do not write it/);
  // what is looked at is the real place too: a link to a Git folder's hooks gives the same answer
  if (link(path.join(dir, "gd", "hooks"), path.join(dir, "src", "linked-hooks"))) {
    const r = await write("src/linked-hooks/pre-push", "check");
    assert.equal(r.ok, false, r.text);
  }
});

test("the script extensions are listed for the callers that decide when to ask", () => {
  assert.ok(Array.isArray(ft.SCRIPT_EXTS) || ft.SCRIPT_EXTS instanceof Set);
  const has = (x) => (ft.SCRIPT_EXTS instanceof Set ? ft.SCRIPT_EXTS.has(x) : ft.SCRIPT_EXTS.includes(x));
  for (const x of ["bat", "cmd", "ps1", "vbs", "hta", "reg", "sh"]) assert.ok(has(x), x);
  for (const x of ["js", "py", "txt", "json", "md"]) assert.ok(!has(x), x);
});
