"use strict";
// docx.js under plain Node: the ZIP reader and writer, the Word document text extraction, and
// the document builder. Also the read_docx and write_docx tools (filetools.js, writetools.js)
// against real files in a temporary folder.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const docx = require("../docx");
const ft = require("../filetools");
const wt = require("../writetools");

// ---------- the ZIP ----------

test("writeZip and readZip round-trip, stored and deflated", () => {
  const small = Buffer.from("hi");                       // stores: deflate makes it longer
  const big = Buffer.from("x".repeat(5000));             // deflates
  const entries = [
    { name: "a.txt", data: small },
    { name: "dir/b.txt", data: big },
    { name: "dir/c.bin", data: Buffer.from([0, 1, 2, 255, 254]) },
  ];
  const buf = docx.writeZip(entries);
  assert.ok(docx.isDocx(buf), "starts with a ZIP local file header");
  const back = docx.readZip(buf);
  assert.equal(back.size, 3);
  for (const e of entries) {
    assert.ok(back.has(e.name), e.name + " is there");
    assert.ok(back.get(e.name).data.equals(e.data), e.name + " comes back the same");
  }
  // The big one was deflated, the small one stored.
  assert.equal(back.get("a.txt").method, 0);
  assert.equal(back.get("dir/b.txt").method, 8);
});

test("readZip refuses what it cannot read", () => {
  assert.throws(() => docx.readZip(Buffer.from("not a zip at all, not even close")), /not a readable \.docx package/);
  assert.throws(() => docx.readZip(Buffer.alloc(10)), /not a readable \.docx package/);
  // A truncated central directory.
  const buf = docx.writeZip([{ name: "a.txt", data: Buffer.from("x") }]);
  assert.throws(() => docx.readZip(buf.subarray(0, buf.length - 10)), /not a readable \.docx package/);
});

test("readZip refuses an encrypted package", () => {
  // A central directory entry with the encryption flag set (0x1).
  const buf = docx.writeZip([{ name: "a.txt", data: Buffer.from("x") }]);
  const eocd = buf.length - 22;
  const off = buf.readUInt32LE(eocd + 16);
  buf.writeUInt16LE(1, off + 8);
  assert.throws(() => docx.readZip(buf), /encrypted/);
});

// ---------- reading a document ----------

// A minimal WordprocessingML document, as Word would write it.
const wns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const docXml = (body) => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  "<w:document " + wns + "><w:body>" + body + "</w:body></w:document>";
const para = (text, style) => "<w:p>" + (style ? '<w:pPr><w:pStyle w:val="' + style + '"/></w:pPr>' : "") +
  "<w:r><w:t>" + text + "</w:t></w:r></w:p>";
const pkg = (document, extra) => docx.writeZip([
  { name: "[Content_Types].xml", data: Buffer.from("<Types/>", "utf8") },
  { name: "word/document.xml", data: Buffer.from(document, "utf8") },
  ...Object.entries(extra || {}).map(([name, text]) => ({ name, data: Buffer.from(text, "utf8") })),
]);

test("readDocx: paragraphs, runs, line breaks, tabs and entities", () => {
  const document = docXml(
    "<w:p><w:r><w:t>Hello </w:t></w:r><w:r><w:t>world</w:t></w:r></w:p>" +
    "<w:p><w:r><w:t>a</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>b</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>c</w:t></w:r></w:p>" +
    "<w:p><w:r><w:t>first</w:t><w:br/><w:t>second</w:t></w:r></w:p>" +
    para("&lt;tag&gt; &amp; &quot;quoted&quot; &#65;&#x42;")
  );
  const r = docx.readDocx(pkg(document));
  assert.equal(r.text, "Hello world\na\tb\tc\nfirst\nsecond\n<tag> & \"quoted\" AB");
  assert.equal(r.paragraphs, 4, "the line break stays inside its paragraph");
  assert.equal(r.tables, 0);
});

test("readDocx: headings become # lines, empty paragraphs are left out", () => {
  const document = docXml(
    para("Title", "Heading1") +
    "<w:p><w:pPr><w:pStyle w:val=\"Heading2\"/></w:pPr><w:r><w:t>Sub</w:t></w:r></w:p>" +
    "<w:p/>" + // empty
    para("Body")
  );
  const r = docx.readDocx(pkg(document));
  assert.equal(r.text, "# Title\n## Sub\nBody");
  assert.equal(r.paragraphs, 3);
});

test("readDocx: tables become tab-separated rows", () => {
  const cell = (text) => "<w:tc>" + para(text) + "</w:tc>";
  const document = docXml(
    "<w:tbl><w:tr>" + cell("Name") + cell("Size") + "</w:tr>" +
    "<w:tr>" + cell("a.txt") + cell("1 KB") + "</w:tr></w:tbl>" +
    para("after")
  );
  const r = docx.readDocx(pkg(document));
  assert.equal(r.text, "Name\tSize\na.txt\t1 KB\nafter");
  assert.equal(r.tables, 1);
  assert.equal(r.paragraphs, 5, "the four cells' paragraphs and the one after the table");
});

test("readDocx: footnotes, endnotes, headers and footers are read too", () => {
  const document = docXml(para("Main"));
  const buf = pkg(document, {
    "word/footnotes.xml": docXml(para("Note one") + para("Note two")),
    "word/endnotes.xml": docXml(para("End")),
    "word/header1.xml": docXml(para("Header text")),
    "word/footer2.xml": docXml(para("Footer text")),
  });
  const r = docx.readDocx(buf);
  assert.equal(r.text, "Main\nNote one\nNote two\nEnd\nFooter text\nHeader text");
});

test("readDocx: a package without word/document.xml is not a Word document", () => {
  const buf = docx.writeZip([{ name: "readme.txt", data: Buffer.from("x", "utf8") }]);
  assert.throws(() => docx.readDocx(buf), /not a Word document/);
});

test("readDocx: a long document is cut", () => {
  // 3000 paragraphs of ~150 characters: about 450 KB of text, over the 400 KB cut.
  const many = Array.from({ length: 3000 }, (_, i) => para("line " + i + " " + ("x".repeat(140)))).join("");
  const r = docx.readDocx(pkg(docXml(many)));
  assert.ok(r.text.length <= 400000 + 100);
  assert.match(r.text, /\[\.\.\. the document is longer than this tool reads \.\.\.\]$/);
});

// ---------- building a document ----------

test("buildDocx makes a package the tools can read back", () => {
  const text = "# Title\n\nFirst paragraph.\n\n- one\n- two\n\n1. first\n2. second\n\n## Sub\n\nLast.";
  const buf = docx.buildDocx(text);
  assert.ok(docx.isDocx(buf));
  const r = docx.readDocx(buf);
  assert.equal(r.text, "# Title\nFirst paragraph.\none\ntwo\nfirst\nsecond\n## Sub\nLast.");
  // Every part a Word document needs is there.
  const entries = docx.readZip(buf);
  for (const name of ["[Content_Types].xml", "_rels/.rels", "word/document.xml", "word/styles.xml", "word/numbering.xml"]) {
    assert.ok(entries.has(name), name);
  }
});

test("buildDocx escapes XML and keeps line breaks inside a paragraph", () => {
  const buf = docx.buildDocx("a < b & c > d\nsecond line");
  const r = docx.readDocx(buf);
  assert.equal(r.text, "a < b & c > d\nsecond line");
  // The document.xml holds the escaped text.
  const xml = docx.readZip(buf).get("word/document.xml").data.toString("utf8");
  assert.ok(xml.includes("a &lt; b &amp; c &gt; d"), "escaped in the XML");
});

test("buildDocx: Windows line ends and trailing spaces are normalised", () => {
  const buf = docx.buildDocx("one\r\ntwo\r\n\r\nthree   \n");
  const r = docx.readDocx(buf);
  assert.equal(r.text, "one\ntwo\nthree");
});

// ---------- the read_docx tool ----------

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-docx-")));
const root = path.join(base, "root");
const outside = path.join(base, "outside");
fs.mkdirSync(root, { recursive: true });
fs.mkdirSync(outside, { recursive: true });
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

const put = (p, data) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
  return p;
};
const readOpts = (extra) => Object.assign({ roots: [root], denyDirs: [] }, extra);
const runTool = (name, args, extra) => ft.runTool(name, args, readOpts(extra));

test("read_docx reads a document the builder made", async () => {
  const buf = docx.buildDocx("# Report\n\nHello world.\n\n- a\n- b");
  const p = put(path.join(root, "doc", "report.docx"), buf);
  const r = await runTool("read_docx", { path: p });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /Document .*report\.docx/);
  assert.match(r.text, /1: # Report/);
  assert.match(r.text, /2: Hello world\./);
  assert.match(r.text, /3: a/);
  assert.match(r.text, /4: b/);
  assert.match(r.text, /\[The whole document, 4 lines\.\]/);
  assert.match(r.summary, /^Read report\.docx \(whole document\)$/);
});

test("read_docx pages with start_line", async () => {
  const lines = Array.from({ length: 600 }, (_, i) => "line " + i).join("\n");
  const p = put(path.join(root, "long.docx"), docx.buildDocx(lines));
  const r = await runTool("read_docx", { path: p, start_line: 590 });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /590: line 589/);
  assert.match(r.text, /600: line 599/);
  const r2 = await runTool("read_docx", { path: p, start_line: 700 });
  assert.equal(r2.ok, false);
  assert.match(r2.text, /past the end/);
});

test("read_docx refuses other files, and says what to do", async () => {
  const txt = put(path.join(root, "notes.txt"), "text");
  const r = await runTool("read_docx", { path: txt });
  assert.equal(r.ok, false);
  assert.match(r.text, /not a \.docx file/);

  const doc = put(path.join(root, "old.doc"), Buffer.from("legacy"));
  const r2 = await runTool("read_docx", { path: doc });
  assert.equal(r2.ok, false);
  assert.match(r2.text, /saved as \.docx/);

  // A .docx name that is not a ZIP at all.
  const fake = put(path.join(root, "fake.docx"), "not a zip");
  const r3 = await runTool("read_docx", { path: fake });
  assert.equal(r3.ok, false);
  assert.match(r3.text, /does not look like a \.docx file/);

  // A .docx name whose ZIP has no word/document.xml.
  const noDoc = put(path.join(root, "nodoc.docx"), docx.writeZip([{ name: "readme.txt", data: Buffer.from("x") }]));
  const r4 = await runTool("read_docx", { path: noDoc });
  assert.equal(r4.ok, false);
  assert.match(r4.text, /not a Word document/);
});

test("read_docx stays inside the chosen folders", async () => {
  const p = put(path.join(outside, "secret.docx"), docx.buildDocx("x"));
  const r = await runTool("read_docx", { path: p });
  assert.equal(r.ok, false);
  assert.match(r.text, /outside the folders/);
});

test("read_docx on a document with no text says so", async () => {
  const p = put(path.join(root, "empty.docx"), docx.buildDocx("   \n\n  "));
  const r = await runTool("read_docx", { path: p });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /no text/);
});

// ---------- the write_docx tool ----------

const writable = path.join(root, "out");
fs.mkdirSync(writable, { recursive: true });
// The writable folder is one of the chosen folders, as in the app: a relative path is looked
// up the way the read tools do it, and the innermost chosen folder around a file decides.
const writeOpts = (extra) => Object.assign({
  roots: [root, writable], writable: [writable], denyDirs: [], backupDir: path.join(base, "backups"), mode: "run",
}, extra);
const runWrite = (name, args, extra) => wt.runWriteTool(name, args, writeOpts(extra));
const checkWrite = (name, args, extra) => wt.runWriteTool(name, args, writeOpts(Object.assign({ mode: "check" }, extra)));

test("write_docx creates a document the reader can read back", async () => {
  const p = path.join(writable, "made.docx");
  const r = await runWrite("write_docx", { path: p, content: "# Made\n\nSome text.\n\n- one\n- two" });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /^Created .*made\.docx \(/);
  assert.match(r.summary, /^Created made\.docx \(/);
  const back = docx.readDocx(fs.readFileSync(p));
  assert.equal(back.text, "# Made\nSome text.\none\ntwo");
});

test("write_docx does not replace unless asked, and backs up when it does", async () => {
  const p = path.join(writable, "keep.docx");
  fs.writeFileSync(p, docx.buildDocx("old"));
  const no = await runWrite("write_docx", { path: p, content: "new" });
  assert.equal(no.ok, false);
  assert.match(no.text, /already exists/);
  const yes = await runWrite("write_docx", { path: p, content: "new", overwrite: true });
  assert.equal(yes.ok, true, yes.text);
  assert.match(yes.text, /Replaced /);
  const saved = /^The previous version was saved as (.+)\.$/m.exec(yes.text);
  assert.ok(saved, "a backup is mentioned");
  assert.equal(docx.readDocx(fs.readFileSync(saved[1])).text, "old", "the backup holds the old document");
  assert.equal(docx.readDocx(fs.readFileSync(p)).text, "new");
});

test("write_docx refuses a name that is not .docx", async () => {
  const r = await runWrite("write_docx", { path: path.join(writable, "notes.txt"), content: "x" });
  assert.equal(r.ok, false);
  assert.match(r.text, /does not end in \.docx/);
  // And write_file still refuses .docx.
  const r2 = await runWrite("write_file", { path: path.join(writable, "x.docx"), content: "x" });
  assert.equal(r2.ok, false);
  assert.match(r2.text, /Office document/);
});

test("write_docx check mode shows the card and expect without writing", async () => {
  const p = path.join(writable, "card.docx");
  const r = await checkWrite("write_docx", { path: p, content: "# Card\n\ntext" });
  assert.equal(r.ok, true, r.text);
  assert.equal(r.card.tool, "write_docx");
  assert.equal(r.card.action, "Create");
  assert.equal(r.card.exists, false);
  assert.equal(r.card.path, p);
  assert.ok(r.card.newSize > 0);
  assert.equal(r.expect.exists, false);
  assert.equal(fs.existsSync(p), false, "nothing was written");
});

test("write_docx run refuses when the card went stale", async () => {
  const p = path.join(writable, "stale.docx");
  fs.writeFileSync(p, docx.buildDocx("first"));
  const card = await checkWrite("write_docx", { path: p, content: "second", overwrite: true });
  assert.equal(card.ok, true);
  fs.writeFileSync(p, docx.buildDocx("changed by something else"));
  const r = await runWrite("write_docx", { path: p, content: "second", overwrite: true }, { expect: card.expect });
  assert.equal(r.ok, false);
  assert.match(r.text, /changed after the user was asked/);
});

test("write_docx makes the folders on the way, in a writable folder only", async () => {
  const p = path.join(writable, "a", "b", "deep.docx");
  const r = await runWrite("write_docx", { path: p, content: "deep" });
  assert.equal(r.ok, true, r.text);
  assert.ok(fs.existsSync(p));
  // A read-only chosen folder is refused.
  const r2 = await runWrite("write_docx", { path: path.join(root, "nope.docx"), content: "x" });
  assert.equal(r2.ok, false);
  assert.match(r2.text, /read-only/);
});

test("write_docx refuses a document it cannot read back", async () => {
  // A NUL in the content cannot be written as text at all (textValue refuses it first).
  const r = await runWrite("write_docx", { path: path.join(writable, "nul.docx"), content: "a\0b" });
  assert.equal(r.ok, false);
  assert.match(r.text, /NUL/);
});