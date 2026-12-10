"use strict";
// docx.js under plain Node: the Word document text extraction and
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
const { readZip, writeZip } = require("../zip");
const X = require("../xml");

// ---------- the ZIP container (read with zip.js, which test/zip.test.js covers) ----------

test("readDocx: isDocx tells a ZIP header from other bytes", () => {
  const buf = writeZip([{ name: "a.txt", data: Buffer.from("hi") }]);
  assert.ok(docx.isDocx(buf), "starts with a ZIP local file header");
  assert.equal(docx.isDocx(Buffer.from("not a zip")), false);
  assert.equal(docx.isDocx(Buffer.alloc(2)), false);
});

test("readDocx refuses what it cannot read, as a DocxError that names the kind of file", () => {
  for (const bad of [Buffer.from("not a zip at all, not even close"), Buffer.alloc(10)]) {
    assert.throws(() => docx.readDocx(bad), (e) => e instanceof docx.DocxError && /That \.docx file is damaged/.test(e.message));
  }
  // A truncated central directory.
  const buf = writeZip([{ name: "a.txt", data: Buffer.from("x") }]);
  assert.throws(() => docx.readDocx(buf.subarray(0, buf.length - 10)), (e) => e instanceof docx.DocxError && /damaged/.test(e.message));
});

test("readDocx refuses an encrypted package", () => {
  // A central directory entry with the encryption flag set (0x1).
  const buf = writeZip([{ name: "a.txt", data: Buffer.from("x") }]);
  const eocd = buf.length - 22;
  const off = buf.readUInt32LE(eocd + 16);
  buf.writeUInt16LE(1, off + 8);
  assert.throws(() => docx.readDocx(buf), (e) => e instanceof docx.DocxError && /encrypted/.test(e.message));
});

// ---------- reading a document ----------

// A minimal WordprocessingML document, as Word would write it.
const wns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const docXml = (body) => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  "<w:document " + wns + "><w:body>" + body + "</w:body></w:document>";
const para = (text, style) => "<w:p>" + (style ? '<w:pPr><w:pStyle w:val="' + style + '"/></w:pPr>' : "") +
  "<w:r><w:t>" + text + "</w:t></w:r></w:p>";
const pkg = (document, extra) => writeZip([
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
  const buf = writeZip([{ name: "readme.txt", data: Buffer.from("x", "utf8") }]);
  assert.throws(() => docx.readDocx(buf), /not a Word document/);
});

test("readDocx: a long document is cut", () => {
  // 3000 paragraphs of ~150 characters: about 450 KB of text, over the 400 KB cut.
  const many = Array.from({ length: 3000 }, (_, i) => para("line " + i + " " + ("x".repeat(140)))).join("");
  const r = docx.readDocx(pkg(docXml(many)));
  assert.ok(r.text.length <= 400000 + 100);
  assert.match(r.text, /\[\.\.\. the document is longer than this tool reads \.\.\.\]$/);
});

// ---------- reading: what counts as text ----------

const run = (t) => "<w:r><w:t>" + t + "</w:t></w:r>";
const readBody = (body) => docx.readDocx(pkg(docXml(body)));
const cellOf = (x) => "<w:tc>" + x + "</w:tc>";
const tableOf = (...rows) => "<w:tbl>" + rows.map((r) => "<w:tr>" + r.join("") + "</w:tr>").join("") + "</w:tbl>";

test("readDocx: field codes and tracked deletions are not text (F095)", () => {
  const fld = (type) => "<w:r><w:fldChar w:fldCharType=\"" + type + "\"/></w:r>";
  const instr = (t) => "<w:r><w:instrText xml:space=\"preserve\">" + t + "</w:instrText></w:r>";
  const zotero = "<w:p>" + run("Smith showed this ") + fld("begin") +
    instr(" ADDIN ZOTERO_ITEM CSL_CITATION {&quot;citationID&quot;:&quot;abc&quot;,&quot;itemData&quot;:{}} ") +
    fld("separate") + run("(Smith 2020)") + fld("end") + run(" in mice.") + "</w:p>";
  const toc = "<w:p>" + run("Intro") + "<w:r><w:tab/></w:r>" + fld("begin") + instr(" PAGEREF _Toc1 ") + fld("separate") +
    run("3") + fld("end") + "</w:p>";
  const tracked = "<w:p>" + run("Keep ") +
    "<w:del w:id=\"1\" w:author=\"a\"><w:r><w:br/><w:tab/><w:delText>deleted words</w:delText></w:r></w:del>" +
    "<w:ins w:id=\"2\" w:author=\"a\"><w:r><w:t>inserted words</w:t></w:r></w:ins>" +
    "<w:r><w:delInstrText> gone </w:delInstrText></w:r>" +
    "<w:moveFrom w:id=\"3\" w:author=\"a\"><w:r><w:t>moved away</w:t></w:r></w:moveFrom></w:p>";
  const r = readBody(zotero + toc + tracked);
  assert.equal(r.text, "Smith showed this (Smith 2020) in mice.\nIntro\t3\nKeep inserted words");
  assert.equal(r.paragraphs, 3);
});

test("readDocx: only w:t holds text, so indentation between tags, an empty w:t and equations read right (F095, F100)", () => {
  const pretty = "<w:p>\n  <w:r>\n    <w:t>Hel</w:t>\n  </w:r>\n  <w:r>\n    <w:t>lo</w:t>\n  </w:r>\n</w:p>";
  const empty = "<w:p>" + run("Hello") + "<w:r><w:t xml:space=\"preserve\"/></w:r><w:r><w:t /></w:r><w:r><w:t/></w:r>" + run("World") + "</w:p>";
  const math = "<w:p>" + run("Value ") + "<m:oMath><m:r><m:t>x+1</m:t></m:r></m:oMath></w:p>";
  const r = readBody(pretty + empty + math);
  assert.equal(r.text, "Hello\nHelloWorld\nValue x+1");
});

test("readDocx: a tracked change to a paragraph's style does not undo its current style", () => {
  const p = "<w:p><w:pPr><w:pStyle w:val=\"Heading1\"/><w:pPrChange w:id=\"1\" w:author=\"a\"><w:pPr><w:pStyle w:val=\"Normal\"/></w:pPr></w:pPrChange></w:pPr>" + run("Title") + "</w:p>";
  assert.equal(readBody(p).text, "# Title");
});

test("readDocx: a numeric reference to & is not decoded twice (F106)", () => {
  const r = readBody(para("&#38;lt;b&#38;gt; and &#38;amp; &#x26;lt; &amp;lt;"));
  assert.equal(r.text, "&lt;b&gt; and &amp; &lt; &lt;");
});

test("readDocx: any namespace prefix, a default namespace, comments and CDATA (F104)", () => {
  const ns = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const pre = (name) => "ns0:" + name;
  const inP = (t) => "<" + pre("p") + "><" + pre("r") + "><" + pre("t") + ">" + t + "</" + pre("t") + "></" + pre("r") + "></" + pre("p") + ">";
  const prefixed = "<?xml version=\"1.0\"?><ns0:document xmlns:ns0=\"" + ns + "\"><ns0:body>" + inP("Rewritten") +
    "<ns0:tbl><ns0:tr><ns0:tc>" + inP("c1") + "</ns0:tc><ns0:tc>" + inP("c2") + "</ns0:tc></ns0:tr></ns0:tbl></ns0:body></ns0:document>";
  const r = docx.readDocx(pkg(prefixed));
  assert.equal(r.text, "Rewritten\nc1\tc2");
  assert.equal(r.tables, 1);
  const plain = "<document xmlns=\"" + ns + "\" xmlns:w=\"" + ns + "\"><body><p><pPr><pStyle w:val=\"Heading2\"/></pPr><r><t>Default</t></r></p></body></document>";
  assert.equal(docx.readDocx(pkg(plain)).text, "## Default");
  const odd = docXml("<w:p><w:r><w:t>keep</w:t><!-- <w:t>hidden</w:t> --><w:t><![CDATA[ a < b ]]></w:t></w:r></w:p>");
  assert.equal(docx.readDocx(pkg(odd)).text, "keep a < b");
});

test("readDocx: a nested table is flattened into the cell that holds it, and the outer row survives (F096)", () => {
  const inner = tableOf([cellOf(para("X")), cellOf(para("Y"))]);
  // in the middle of a row
  let r = readBody(tableOf([cellOf(para("A")), cellOf("<w:p/>" + inner + "<w:p/>"), cellOf(para("C"))]));
  assert.equal(r.text, "A\tX Y\tC");
  assert.equal(r.tables, 2);
  // in the first cell
  r = readBody(tableOf([cellOf(inner + "<w:p/>"), cellOf(para("B")), cellOf(para("C"))]));
  assert.equal(r.text, "X Y\tB\tC");
  // in the last cell, followed by a paragraph outside the table
  r = readBody(tableOf([cellOf(para("A")), cellOf(para("B") + inner + "<w:p/>")]) + para("after"));
  assert.equal(r.text, "A\tB X Y\nafter");
  // several rows, and a table inside the nested one
  const deep = tableOf([cellOf(para("P")), cellOf(tableOf([cellOf(para("Q"))]) + "<w:p/>")]);
  r = readBody(tableOf([cellOf(para("A")), cellOf(deep + "<w:p/>")], [cellOf(para("A2")), cellOf(para("B2"))]));
  assert.equal(r.text, "A\tP Q\nA2\tB2");
  assert.equal(r.tables, 3);
});

test("readDocx: a text box keeps its paragraph's own text, and Word's fallback copy is not read twice (F097)", () => {
  const box = (text) => "<w:txbxContent><w:p><w:r><w:t>" + text + "</w:t></w:r></w:p></w:txbxContent>";
  // as Word writes an anchored text box: the same txbxContent under Choice and under Fallback
  const anchored = "<w:r><mc:AlternateContent><mc:Choice Requires=\"wps\"><w:drawing><wps:wsp><wps:txbx>" + box("Box") +
    "</wps:txbx></wps:wsp></w:drawing></mc:Choice><mc:Fallback><w:pict><v:textbox>" + box("Box") + "</v:textbox></w:pict></mc:Fallback></mc:AlternateContent></w:r>";
  let r = readBody("<w:p>" + run("Before") + anchored + run(" After") + "</w:p>" + para("Next para"));
  assert.equal(r.text, "Before After\nBox\nNext para");
  assert.equal(r.paragraphs, 3);
  // a VML text box on its own, and one inside a table cell
  r = readBody("<w:p>" + run("Before") + "<w:r><w:pict><v:textbox>" + box("Box") + "</v:textbox></w:pict></w:r>" + run(" After") + "</w:p>");
  assert.equal(r.text, "Before After\nBox");
  r = readBody(tableOf([cellOf("<w:p>" + run("In cell") + "<w:r><w:pict><v:textbox>" + box("Note") + "</v:textbox></w:pict></w:r></w:p>"), cellOf(para("B"))]));
  assert.equal(r.text, "In cell Note\tB");
});

test("readDocx: heading styles are found through styles.xml, in any language (F105)", () => {
  const style = (id, inner) => "<w:style w:type=\"paragraph\" w:styleId=\"" + id + "\">" + inner + "</w:style>";
  const styles = "<?xml version=\"1.0\"?>\n<w:styles " + wns + ">" +
    style("berschrift1", "<w:name w:val=\"heading 1\"/>") +
    style("1", "<w:name w:val=\"heading 2\"/><w:basedOn w:val=\"Normal\"/>") +
    style("Titre3", "<w:name w:val=\"Heading 3\"/>") +
    style("Mine", "<w:name w:val=\"My heading\"/><w:pPr><w:outlineLvl w:val=\"3\"/></w:pPr>") +
    style("Child", "<w:name w:val=\"Child\"/><w:basedOn w:val=\"berschrift1\"/>") +
    style("Body", "<w:name w:val=\"Body\"/><w:basedOn w:val=\"berschrift1\"/><w:pPr><w:outlineLvl w:val=\"9\"/></w:pPr>") +
    style("Normal", "<w:name w:val=\"Normal\"/>") +
    "</w:styles>";
  const body = para("One", "berschrift1") + para("Two", "1") + para("Three", "Titre3") + para("Four", "Mine") +
    para("Five", "Child") + para("Six", "Body") + para("Seven", "Normal") + para("Eight", "Heading2") + para("Nine");
  const r = docx.readDocx(pkg(docXml(body), { "word/styles.xml": styles }));
  assert.equal(r.text, "# One\n## Two\n### Three\n#### Four\n# Five\nSix\nSeven\n## Eight\nNine");
  // without styles.xml the English ids still work, and a damaged styles.xml does not stop the read
  assert.equal(docx.readDocx(pkg(docXml(para("T", "Heading3")))).text, "### T");
  assert.equal(docx.readDocx(pkg(docXml(para("T", "Heading3")), { "word/styles.xml": "<w:styles><w:style w:styleId=" })).text, "### T");
});

test("readDocx: a list of more than 20,000 lines says it was cut (F099)", () => {
  const many = (n) => Array.from({ length: n }, (_, i) => para("Para " + (i + 1))).join("");
  const cut = docx.readDocx(pkg(docXml(many(20050))));
  const lines = cut.text.split("\n");
  assert.equal(lines.length, 20001, "20,000 lines and the note");
  assert.equal(lines[19999], "Para 20000");
  assert.match(lines[20000], /^\[\.\.\. the document is longer than this tool reads \.\.\.\]$/);
  assert.equal(cut.paragraphs, 20050, "all of them are counted");
  assert.equal(cut.cut, true);
  const whole = docx.readDocx(pkg(docXml(many(20000))));
  assert.equal(whole.text.split("\n").length, 20000);
  assert.equal(whole.cut, false);
  assert.doesNotMatch(whole.text, /longer than this tool reads/);
  // text past the character cut is flagged the same way
  const long = docx.readDocx(pkg(docXml(Array.from({ length: 3000 }, () => para("x".repeat(150))).join(""))));
  assert.equal(long.cut, true);
});

test("readDocx: a part is checked, so an unrelated damaged part does not spoil the read and a flipped bit does (F101)", () => {
  // word/media/p.bin is deflated; damage it, and the document still reads (nothing inflates it)
  const media = "word/media/p.bin";
  const buf = writeZip([{ name: "word/document.xml", data: docXml(para("Fine")) }, { name: media, data: "b".repeat(500) }]);
  const at = buf.indexOf(Buffer.from(media)) + media.length;
  buf[at + 2] ^= 0xff;
  buf[at + 3] ^= 0xff;
  assert.equal(docx.readDocx(buf).text, "Fine");
  // a package with thousands of parts
  const entries = [{ name: "word/document.xml", data: docXml(para("Many")) }];
  for (let i = 0; i < 4200; i++) entries.push({ name: "word/media/i" + i + ".png", data: "x" });
  assert.equal(docx.readDocx(writeZip(entries)).text, "Many");
  // a flipped bit in the part that is read is an error, not a changed or empty document
  const small = writeZip([{ name: "word/document.xml", data: "<w:t>Hello world</w:t>" }]);
  assert.equal(small.readUInt16LE(8), 0, "this one is stored, so the flipped byte is a letter of the text");
  small[small.indexOf(Buffer.from("Hello")) + 1] ^= 0x01;
  assert.throws(() => docx.readDocx(small), (e) => e instanceof docx.DocxError && /damaged/.test(e.message));
  // part names are matched the way a package does: in any case
  const odd = writeZip([{ name: "Word/Document.XML", data: docXml(para("Cased")) }]);
  assert.equal(docx.readDocx(odd).text, "Cased");
});

test("readDocx: unterminated tags are scanned in linear time, and an endless one is refused (F103, F109)", { timeout: 60000 }, () => {
  const head = docXml(para("Fine")).replace("</w:body></w:document>", "");
  const t0 = Date.now();
  // a short unterminated tail is read as far as it goes
  assert.equal(docx.readDocx(pkg(head + "<a ".repeat(2000))).text, "Fine");
  // an endless one is a single tag with a hundred thousand attributes: more than one element may have
  assert.throws(() => docx.readDocx(pkg(head + "<a ".repeat(100000))), (e) => e instanceof docx.DocxError && /more XML than this tool reads/.test(e.message));
  const ms = Date.now() - t0;
  assert.ok(ms < 3000, "took " + ms + " ms");
});

// ---------- building a document ----------

test("buildDocx makes a package the tools can read back", () => {
  const text = "# Title\n\nFirst paragraph.\n\n- one\n- two\n\n1. first\n2. second\n\n## Sub\n\nLast.";
  const buf = docx.buildDocx(text);
  assert.ok(docx.isDocx(buf));
  const r = docx.readDocx(buf);
  assert.equal(r.text, "# Title\nFirst paragraph.\none\ntwo\nfirst\nsecond\n## Sub\nLast.");
  // Every part a Word document needs is there.
  const entries = readZip(buf, ".docx");
  for (const name of ["[Content_Types].xml", "_rels/.rels", "word/document.xml", "word/styles.xml", "word/numbering.xml"]) {
    assert.ok(entries.has(name), name);
  }
});

test("buildDocx escapes XML and makes every line its own paragraph", () => {
  const buf = docx.buildDocx("a < b & c > d\nsecond line");
  const r = docx.readDocx(buf);
  assert.equal(r.text, "a < b & c > d\nsecond line");
  assert.equal(r.paragraphs, 2);
  // The document.xml holds the escaped text, one w:p per line and no line break inside one.
  const xml = readZip(buf, ".docx").text("word/document.xml");
  assert.ok(xml.includes("a &lt; b &amp; c &gt; d"), "escaped in the XML");
  assert.equal((xml.match(/<w:p>/g) || []).length, 2, "two paragraphs");
  assert.equal(xml.includes("<w:br/>"), false, "a line is a paragraph, not a break");
});

test("buildDocx: Windows line ends and trailing spaces are normalised", () => {
  const buf = docx.buildDocx("one\r\ntwo\r\n\r\nthree   \n");
  const r = docx.readDocx(buf);
  assert.equal(r.text, "one\ntwo\nthree");
});

const chr = (...codes) => String.fromCharCode(...codes);
const documentXml = (buf) => readZip(buf, ".docx").text("word/document.xml");

test("buildDocx drops characters XML cannot hold and splits at a vertical tab or form feed (F098)", () => {
  // vertical tab, form feed, ESC, backspace and NUL, as text copied from a PDF or a terminal carries them
  const text = "one" + chr(11) + "two" + chr(12) + "three" + chr(27) + "[31mred" + chr(8) + "x" + chr(0) + "y" + chr(0xd800) + "z";
  const buf = docx.buildDocx(text);
  const xml = documentXml(buf);
  const bad = new RegExp("[" + chr(0) + "-" + chr(8) + chr(11) + chr(12) + chr(14) + "-" + chr(31) + chr(0xd800) + "]");
  assert.doesNotMatch(xml, bad, "no character that makes the XML not well-formed");
  const r = docx.readDocx(buf);
  assert.equal(r.text, "one\ntwo\nthree[31mredxyz");
  assert.equal(r.paragraphs, 3);
});

test("buildDocx: a marker followed only by characters XML cannot hold is a plain paragraph, so the reader counts it (F098)", () => {
  // The characters are dropped before the line is looked at: "# <backspace>" is the text "#", not a
  // heading with no text (which the reader leaves out, and write_docx's own count of the lines does not).
  const lines = ["# " + chr(8), "1. " + chr(27), "- " + chr(0xfffe), "2) " + chr(0xdc00), "  #  " + chr(8) + "  ", "## " + chr(0xd800) + "x"];
  const r = docx.readDocx(docx.buildDocx(lines.join("\n")));
  assert.equal(r.text, "#\n1.\n-\n2)\n#\n## x");
  assert.equal(r.paragraphs, 6);
  assert.equal(docx.readDocx(docx.buildDocx("# " + chr(8) + "\n1. " + chr(27))).paragraphs, 2);
  // for every mix of a marker and characters, the paragraphs the reader finds are the lines that are not blank once cleaned
  const markers = ["", "#", "## ", "- ", "1. ", "12) ", "  - "];
  const junk = [chr(8), chr(27), chr(0xfffe), chr(0xdc00), " ", "\t", chr(0xa0), "x", ""];
  for (const m of markers) {
    for (const a of junk) {
      for (const b of junk) {
        const line = m + a + b;
        const want = X.clean(line).trim() ? 1 : 0;
        assert.equal(docx.readDocx(docx.buildDocx(line)).paragraphs, want, JSON.stringify(line));
      }
    }
  }
});

test("buildDocx trims a line with a huge run of spaces in time linear in its length (F073)", () => {
  const t0 = Date.now();
  const r = docx.readDocx(docx.buildDocx("a" + " ".repeat(150000) + "b\n" + " ".repeat(150000)));
  const ms = Date.now() - t0;
  assert.equal(r.text.length, 150002);
  assert.ok(ms < 2000, "took " + ms + " ms");
});

test("buildDocx: a long run of spaces before a U+2028 or U+2029 is no slower for the line's marker (F073)", () => {
  // "." does not match U+2028/U+2029, so a marker regex that ends in (.*)$ backtracked through the whole run
  const run = " ".repeat(120000);
  const t0 = Date.now();
  const text = ["-" + run + "a" + chr(0x2028) + "b", "1." + run + "a" + chr(0x2029) + "b", "#" + run + "a" + chr(0x2028) + "b"].join("\n");
  const r = docx.readDocx(docx.buildDocx(text));
  const ms = Date.now() - t0;
  assert.equal(r.text, "a" + chr(0x2028) + "b\na" + chr(0x2029) + "b\n# a" + chr(0x2028) + "b", "the bullet, the number and the heading are still found");
  assert.equal(r.paragraphs, 3);
  assert.ok(ms < 2000, "took " + ms + " ms");
});

test("buildDocx: each separate numbered list is its own list and starts at its own number (F102)", () => {
  const nums = (text) => {
    const buf = docx.buildDocx(text);
    const ids = [...documentXml(buf).matchAll(/<w:numId w:val="(\d+)"\/>/g)].map((m) => Number(m[1]));
    const numbering = readZip(buf, ".docx").text("word/numbering.xml");
    const starts = {};
    for (const m of numbering.matchAll(/<w:num w:numId="(\d+)"><w:abstractNumId w:val="1"\/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="(\d+)"\/>/g)) starts[m[1]] = Number(m[2]);
    return { ids, starts };
  };
  // two lists with some text between them: the second begins again at 1
  let r = nums("1. a\n2. b\n\nSome text\n\n1. c\n2. d");
  assert.deepEqual(r.ids, [2, 2, 3, 3]);
  assert.deepEqual(r.starts, { 2: 1, 3: 1 });
  // the number the model wrote at the start of a list is kept
  r = nums("5. a\n6. b");
  assert.deepEqual(r.ids, [2, 2]);
  assert.deepEqual(r.starts, { 2: 5 });
  // a blank line inside a list does not end it; a number that goes back does
  r = nums("1. a\n\n2. b\n1. c");
  assert.deepEqual(r.ids, [2, 2, 3]);
  // a bullet between numbered lines ends the list, and the next one begins at the number written
  r = nums("1. a\n- x\n2. b");
  assert.deepEqual(r.ids, [2, 1, 3]);
  assert.deepEqual(r.starts, { 2: 1, 3: 2 });
  // no numbered line: the package is still complete
  assert.deepEqual(nums("- x\n- y").ids, [1, 1]);
});

test("buildDocx: paragraphs that start in a right-to-left script are right-to-left (F198)", () => {
  const shalom = chr(0x5e9, 0x5dc, 0x5d5, 0x5dd);
  const buf = docx.buildDocx("# " + shalom + "\n\n" + shalom + " (test).\n\n- " + shalom + "\n\n1. " + shalom + "\n\nLatin " + shalom + "\n\n(" + shalom + ")");
  const xml = documentXml(buf);
  const paras = xml.match(/<w:p>.*?<\/w:p>/g).filter((p) => /<w:t [^>]*>[^<]/.test(p)); // the ones with text
  const rtl = paras.map((p) => p.includes("<w:bidi/>") && p.includes("<w:rtl/>"));
  const half = paras.map((p) => p.includes("<w:bidi/>") !== p.includes("<w:rtl/>"));
  assert.deepEqual(rtl, [true, true, true, true, false, true], "the heading, the paragraph, the bullet, the number and the parenthesis (the first letter decides)");
  assert.equal(half.some(Boolean), false, "the paragraph and its runs agree");
  // the schema's order inside w:pPr: style, numbering, then direction
  const bullet = paras[2];
  assert.ok(bullet.indexOf("<w:numPr>") < bullet.indexOf("<w:bidi/>"));
  assert.equal(docx.readDocx(buf).text, "# " + shalom + "\n" + shalom + " (test).\n" + shalom + "\n" + shalom + "\nLatin " + shalom + "\n(" + shalom + ")");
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
  const noDoc = put(path.join(root, "nodoc.docx"), writeZip([{ name: "readme.txt", data: Buffer.from("x") }]));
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

test("write_docx refuses a NUL in the text", async () => {
  // A NUL in the content cannot be written as text at all (textValue refuses it first).
  const r = await runWrite("write_docx", { path: path.join(writable, "nul.docx"), content: "a\0b" });
  assert.equal(r.ok, false);
  assert.match(r.text, /NUL/);
});

test("write_docx refuses a document it cannot read back, and writes nothing (F108)", async () => {
  // 1,000,000 "<" is within the content limit but escapes to four times as much XML, more than
  // the reader takes: only the read-back in the tool notices.
  const p = path.join(writable, "unreadable.docx");
  const r = await runWrite("write_docx", { path: p, content: "<".repeat(1000000) });
  assert.equal(r.ok, false);
  assert.match(r.text, /could not be read back/);
  assert.match(r.text, /so nothing was written/);
  assert.equal(fs.existsSync(p), false);
});

test("write_docx writes well-formed XML for text with control characters in it (F098)", async () => {
  const p = path.join(writable, "controls.docx");
  const r = await runWrite("write_docx", { path: p, content: "line one" + chr(11) + "vertical tab\n" + chr(27) + "ESC and " + chr(12) + "FF" });
  assert.equal(r.ok, true, r.text);
  const bad = new RegExp("[" + chr(0) + "-" + chr(8) + chr(11) + chr(12) + chr(14) + "-" + chr(31) + "]");
  assert.doesNotMatch(documentXml(fs.readFileSync(p)), bad);
  assert.equal(docx.readDocx(fs.readFileSync(p)).text, "line one\nvertical tab\nESC and\nFF");
});

test("write_docx takes a line that is a marker and nothing XML can hold, and does not call it unreadable (F098)", async () => {
  // write_docx counts the lines that are not blank once the characters XML cannot hold are dropped, and the
  // document it reads back must have as many paragraphs: "# <backspace>" is the paragraph "#" in both
  const p = path.join(writable, "markers.docx");
  const r = await runWrite("write_docx", { path: p, content: "# " + chr(8) + "\n1. " + chr(27) + "\n- " + chr(0xfffe) + "\n2) " + chr(0xdc00) });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /4 paragraphs/);
  assert.equal(docx.readDocx(fs.readFileSync(p)).text, "#\n1.\n-\n2)");
});