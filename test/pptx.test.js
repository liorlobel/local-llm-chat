"use strict";
// pptx.js: reading and writing PowerPoint presentations as text. The reader is checked against
// the file real PowerPoint wrote (test/fixtures/office-sample.pptx) and against small packages
// written here by hand in other generators' styles; the writer is checked by reading its files
// back and by looking inside the package. (The writer's files were also opened in the real
// PowerPoint, which is not something a test can do.)

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { readZip, writeZip } = require("../zip");
const X = require("../xml");
const { readPptx, buildPptx, parseSlidesText, isPptx, PptxError, LIMITS } = require("../pptx");

const T = { timeout: 15000 };
const FIXTURE = path.join(__dirname, "fixtures", "office-sample.pptx");
const chr = (...codes) => String.fromCharCode(...codes);
const lines = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const throwsPptx = (fn, re) => assert.throws(fn, (e) => e instanceof PptxError && (!re || re.test(e.message)), re && String(re));

// ---------- hand-written packages ----------

const NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main";
const NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
const XML = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n";

const relsXml = (list, base) => XML + "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">" +
  list.map(([id, type, target, mode]) => "<Relationship Id=\"" + id + "\" Type=\"" + (base || REL) + type + "\" Target=\"" + target + "\"" +
    (mode ? " TargetMode=\"" + mode + "\"" : "") + "/>").join("") + "</Relationships>";
const zipOf = (parts) => writeZip(Object.keys(parts).map((name) => ({ name, data: parts[name] })));
const para = (text, pPr) => "<a:p>" + (pPr || "") + "<a:r><a:t>" + X.escape(text) + "</a:t></a:r></a:p>";
const sp = (ph, paras, id) => "<p:sp><p:nvSpPr><p:cNvPr id=\"" + (id || 2) + "\" name=\"s\"/><p:cNvSpPr/><p:nvPr>" + (ph ? "<p:ph " + ph + "/>" : "") +
  "</p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/>" + (Array.isArray(paras) ? paras.join("") : paras) + "</p:txBody></p:sp>";
const sld = (shapes, attrs) => XML + "<p:sld xmlns:a=\"" + NS_A + "\" xmlns:r=\"" + NS_R + "\" xmlns:p=\"" + NS_P + "\"" + (attrs || "") +
  "><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>" + shapes + "</p:spTree></p:cSld></p:sld>";

// A deck of slides ({ xml, rels }) as a map of parts; the tests change it before zipping it.
function deck(slides) {
  const parts = {
    "[Content_Types].xml": XML + "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"/>",
    "_rels/.rels": relsXml([["rId1", "officeDocument", "ppt/presentation.xml"]]),
    "ppt/presentation.xml": XML + "<p:presentation xmlns:a=\"" + NS_A + "\" xmlns:r=\"" + NS_R + "\" xmlns:p=\"" + NS_P + "\"><p:sldIdLst>" +
      slides.map((s, i) => "<p:sldId id=\"" + (256 + i) + "\" r:id=\"rId" + (i + 1) + "\"/>").join("") + "</p:sldIdLst></p:presentation>",
    "ppt/_rels/presentation.xml.rels": relsXml(slides.map((s, i) => ["rId" + (i + 1), "slide", "slides/slide" + (i + 1) + ".xml"])),
  };
  slides.forEach((s, i) => {
    parts["ppt/slides/slide" + (i + 1) + ".xml"] = s.xml;
    if (s.rels) parts["ppt/slides/_rels/slide" + (i + 1) + ".xml.rels"] = relsXml(s.rels);
  });
  return parts;
}
const readParts = (parts) => readPptx(zipOf(parts));
const readSlides = (...xmls) => readParts(deck(xmls.map((xml) => (typeof xml === "string" ? { xml } : xml))));

// ---------- the file real PowerPoint wrote ----------

test("the PowerPoint-written fixture reads as its four slides", T, () => {
  const r = readPptx(fs.readFileSync(FIXTURE));
  assert.equal(r.text, [
    "## Slide 1: Cancer as an Infectious Disease",
    "Team 7 — research proposal",
    "",
    "## Slide 2: Aims",
    "- First aim",
    "  - Sub point",
    "- Third aim",
    "Notes: Speaker notes for slide two.",
    "",
    "## Slide 3: Results table",
    "Gene\tFold change",
    "radD\t2.4",
    "arlR\t-1.1",
    "",
    "## Slide 4 (hidden):",
    "A hidden slide with a text box",
  ].join("\n"));
  assert.equal(r.slideCount, 4);
  assert.deepEqual(r.slides.map((s) => [s.index, s.title, s.hidden, s.layout, s.firstLine, s.lastLine]), [
    [1, "Cancer as an Infectious Disease", false, "Title Slide", 1, 2],
    [2, "Aims", false, "Title and Content", 4, 8],
    [3, "Results table", false, "Title Only", 10, 13],
    [4, "", true, "Blank", 15, 16],
  ]);
  assert.equal(r.slides[1].notes, "Speaker notes for slide two.");
  assert.equal(r.slides[0].notes, "");
  assert.equal(r.tables, 1);
  assert.equal(r.pictures + r.charts + r.diagrams, 0);
  assert.equal(r.truncated, null);
  assert.ok(r.notes.some((m) => /1 slide is hidden/.test(m)), r.notes.join(" | "));
  // the line numbers point at the slide in the text
  const all = r.text.split("\n");
  for (const s of r.slides) assert.ok(/^## Slide /.test(all[s.firstLine - 1]));
});

test("a slide read by line number: the reader's line ranges cover the whole text", T, () => {
  const r = readPptx(fs.readFileSync(FIXTURE));
  const n = r.text.split("\n").length;
  assert.equal(r.slides[r.slides.length - 1].lastLine, n);
  for (let i = 1; i < r.slides.length; i++) assert.equal(r.slides[i].firstLine, r.slides[i - 1].lastLine + 2, "one blank line between slides");
});

// ---------- the text format ----------

test("parseSlidesText: slides, hidden, levels, numbers, tables, notes", T, () => {
  const d = parseSlidesText([
    "## Slide 1: First",
    "plain line",
    "- one",
    "  - two",
    "    - three",
    "1. a number",
    "7. another",
    "a\tb",
    "c\td",
    "Notes: note one",
    "note two",
    "",
    "## Slide 2 (hidden): Second",
    "| x | y |",
    "| --- | --- |",
    "| 1 | 2 |",
  ].join("\n"));
  assert.equal(d.slides.length, 2);
  const [a, b] = d.slides;
  assert.equal(a.title, "First");
  assert.equal(a.hidden, false);
  assert.deepEqual(a.blocks.map((x) => x.type + ":" + (x.level || "") + ":" + (x.text || "")), [
    "paragraph:1:plain line", "bullet:1:one", "bullet:2:two", "bullet:3:three", "number:1:a number", "number:1:another", "table::",
  ]);
  assert.deepEqual(a.blocks[6].rows, [["a", "b"], ["c", "d"]]);
  assert.deepEqual(a.notes, ["note one", "note two"]);
  assert.equal(b.title, "Second");
  assert.equal(b.hidden, true);
  assert.deepEqual(b.blocks[0].rows, [["x", "y"], ["1", "2"]], "the | --- | line is dropped");
});

test("parseSlidesText: other ways to write a header, text before the first header, line endings", T, () => {
  assert.deepEqual(parseSlidesText("# Title A\n- x\n## Title B").slides.map((s) => s.title), ["Title A", "Title B"]);
  assert.deepEqual(parseSlidesText("---\nTitle C\n- x\n---\nTitle D").slides.map((s) => s.title), ["Title C", "Title D"]);
  const before = parseSlidesText("loose text\n## Slide 9: Later");
  assert.equal(before.slides.length, 2);
  assert.equal(before.slides[0].title, "");
  assert.equal(before.slides[0].blocks[0].text, "loose text");
  assert.equal(before.slides[1].title, "Later", "the number in 'Slide N:' is ignored");
  const crlf = parseSlidesText(chr(0xfeff) + "## Slide 1: A\r\n- x\r- y\n - z");
  assert.deepEqual(crlf.slides[0].blocks.map((b) => b.text), ["x", "y", "z"]);
  assert.deepEqual(parseSlidesText("## Slide 1: A\n* star\n• dot").slides[0].blocks.map((b) => b.type), ["bullet", "bullet"]);
});

test("parseSlidesText: levels deeper than five move up, and say so", T, () => {
  const d = parseSlidesText("## Slide 1: A\n- a\n  - b\n    - c\n      - d\n        - e\n          - f\n            - g");
  assert.deepEqual(d.slides[0].blocks.map((b) => b.level), [1, 2, 3, 4, 5, 5, 5]);
  assert.equal(d.notes.length, 1);
  assert.match(d.notes[0], /Slide 1/);
  // four spaces per level is understood when every nested line uses fours
  assert.deepEqual(parseSlidesText("## Slide 1: A\n- a\n    - b\n        - c").slides[0].blocks.map((b) => b.level), [1, 2, 3]);
});

test("lines that look like markup are written with a backslash and survive a round trip", T, () => {
  const text = [
    "## Slide 1: A",
    "\\## not a header",
    "\\- not a bullet",
    "\\1. not a number",
    "\\Notes: not notes",
    "\\| not a row |",
    "\\--- not a rule",
    "[Picture: a marker line is plain text for the writer]",
    "Notes: real note",
    "\\## a note line that looks like a header",
  ].join("\n");
  const d = parseSlidesText(text);
  assert.deepEqual(d.slides[0].blocks.map((b) => b.type), Array(7).fill("paragraph"));
  assert.equal(d.slides[0].blocks[0].text, "## not a header");
  assert.deepEqual(d.slides[0].notes, ["real note", "## a note line that looks like a header"]);
  assert.equal(readPptx(buildPptx(text)).text, text);
});

// ---------- writer -> reader ----------

const SAMPLE = [
  "## Slide 1: Cancer as an Infectious Disease",
  "Team 7 - research proposal",
  "",
  "## Slide 2: Aims",
  "- First aim",
  "  - Sub point",
  "    - Third level",
  "      - Fourth level",
  "        - Fifth level",
  "- Third aim",
  "Plain paragraph between",
  "1. Numbered one",
  "2. Numbered two",
  "  3. Numbered three nested",
  "Notes: Speaker notes for slide two.",
  "A second note paragraph.",
  "",
  "## Slide 3: Results table",
  "Gene\tFold change",
  "radD\t2.4",
  "arlR\t-1.1",
  "",
  "## Slide 4 (hidden): Pipe and one-row tables",
  "| only | one row |",
  "",
  "## Slide 5:",
  "- a slide with no title",
  "",
  "## Slide 6: Title only",
  "",
  "## Slide 7:",
].join("\n");

test("text written and read back is the same text", T, () => {
  const back = readPptx(buildPptx(SAMPLE));
  assert.equal(back.text, SAMPLE);
  assert.equal(back.slideCount, 7);
  assert.deepEqual(back.slides.map((s) => s.title), ["Cancer as an Infectious Disease", "Aims", "Results table", "Pipe and one-row tables", "", "Title only", ""]);
  assert.deepEqual(back.slides.map((s) => s.hidden), [false, false, false, true, false, false, false]);
  assert.deepEqual(back.slides.map((s) => s.layout), ["Title Slide", "Title and Content", "Title and Content", "Title and Content", "Title and Content", "Title Only", "Blank"]);
  assert.equal(back.slides[1].notes, "Speaker notes for slide two.\nA second note paragraph.");
  assert.equal(back.tables, 2);
  assert.equal(back.truncated, null);
});

test("the structure that parseSlidesText returns can be written too, with the same result", T, () => {
  const a = buildPptx(SAMPLE);
  const b = buildPptx(parseSlidesText(SAMPLE));
  assert.ok(a.equals(b));
});

test("numbered items count on across deeper lines and start again after other text", T, () => {
  const text = "## Slide 1: N\n1. a\n2. b\n  1. nested\n3. c\n- bullet\n4. d\n5. e";
  const back = readPptx(buildPptx(text)).text;
  // PowerPoint counts a list on through its nested items; a bullet breaks the list, and the
  // writer keeps the number the author wrote (4) by starting the new list at it
  assert.equal(back, text);
});

test("the output is deterministic and is a Buffer; the same deck twice is the same bytes", T, () => {
  const a = buildPptx(SAMPLE);
  const b = buildPptx(SAMPLE);
  assert.ok(Buffer.isBuffer(a));
  assert.ok(a.equals(b));
  assert.ok(isPptx(a));
  assert.ok(!isPptx(Buffer.from("not a zip")));
});

test("notes the writer wants the caller to know about travel with the buffer", T, () => {
  const buf = buildPptx("## Slide 1: A\n- a\n  - b\n    - c\n      - d\n        - e\n          - f");
  assert.ok(Array.isArray(buf.notes));
  assert.match(buf.notes.join(" "), /deeper than 5 levels/);
  assert.deepEqual(buildPptx("## Slide 1: A\n- a").notes, []);
});

// ---------- the package the writer makes ----------

const resolve = (from, target) => {
  const out = target.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const seg of target.split("/")) {
    if (seg === "..") out.pop();
    else if (seg && seg !== ".") out.push(seg);
  }
  return out.join("/");
};

// Structure checks for a package: every part has a content type, every relationship target is
// there, every XML part parses, no id is used twice on a slide, no link leaves the package.
function checkPackage(buf) {
  const zip = readZip(buf, ".pptx");
  assert.ok(zip.has("[Content_Types].xml"));
  const types = X.parse(zip.text("[Content_Types].xml"));
  const overrides = new Map(X.kids(types, "Override").map((o) => [o.attrs.PartName.replace(/^\//, ""), o.attrs.ContentType]));
  const defaults = new Map(X.kids(types, "Default").map((d) => [d.attrs.Extension.toLowerCase(), d.attrs.ContentType]));
  for (const name of overrides.keys()) assert.ok(zip.has(name), "content type for a part that is not there: " + name);
  for (const name of zip.names) {
    if (name === "[Content_Types].xml") continue;
    const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
    assert.ok(overrides.has(name) || defaults.has(ext), "no content type for " + name);
    if (ext === "xml" || ext === "rels") {
      assert.doesNotThrow(() => X.parse(zip.text(name), {}), name);
      const text = zip.text(name);
      assert.ok(text.startsWith("<?xml"), name + " starts with an XML declaration");
      assert.ok(!text.includes(" Target=\"http"), name + " links outside the package");
      assert.ok(!/TargetMode\s*=\s*"External"/i.test(text), name + " has an external relationship");
    }
  }
  const relParts = zip.names.filter((n) => n.endsWith(".rels"));
  for (const rp of relParts) {
    const owner = rp === "_rels/.rels" ? "" : rp.replace(/(^|\/)_rels\/([^/]+)\.rels$/, "$1$2");
    if (owner) assert.ok(zip.has(owner), rp + " belongs to a part that is not there");
    const root = X.parse(zip.text(rp));
    const ids = new Set();
    for (const r of X.kids(root, "Relationship")) {
      assert.ok(!ids.has(r.attrs.Id), "relationship id twice in " + rp);
      ids.add(r.attrs.Id);
      assert.ok(zip.has(resolve(owner, r.attrs.Target)), rp + " points at " + r.attrs.Target + " which is not there");
    }
  }
  for (const name of zip.names) {
    if (!/^ppt\/(slides|notesSlides)\/[^/]+\.xml$/.test(name)) continue;
    const ids = new Set();
    for (const e of X.walk(X.parse(zip.text(name)))) {
      if (e.local !== "cNvPr") continue;
      assert.ok(!ids.has(e.attrs.id), "shape id " + e.attrs.id + " twice in " + name);
      ids.add(e.attrs.id);
    }
  }
  return zip;
}

test("the package: content types, relationships, XML, ids, a 16:9 deck with one master and four named layouts", T, () => {
  const zip = checkPackage(buildPptx(SAMPLE));
  const pres = X.parse(zip.text("ppt/presentation.xml"));
  const size = X.find(pres, "sldSz");
  assert.equal(size.attrs.cx, "12192000");
  assert.equal(size.attrs.cy, "6858000");
  assert.equal(X.kids(X.find(pres, "sldMasterIdLst"), "sldMasterId").length, 1);
  assert.equal(zip.names.filter((n) => /^ppt\/slideMasters\/slideMaster\d+\.xml$/.test(n)).length, 1);
  const layoutNames = zip.names.filter((n) => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(n)).sort()
    .map((n) => X.find(X.parse(zip.text(n)), "cSld").attrs.name);
  assert.deepEqual(layoutNames, ["Title Slide", "Title and Content", "Title Only", "Blank"]);
  const theme = zip.text("ppt/theme/theme1.xml");
  assert.match(theme, /Calibri/);
  assert.equal(zip.names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).length, 7);
  const ids = X.kids(X.find(pres, "sldIdLst"), "sldId").map((s) => s.attrs.id);
  assert.equal(new Set(ids).size, 7);
  assert.ok(ids.every((id) => Number(id) >= 256));
});

test("notes slides and the notes master exist only when a slide has notes", T, () => {
  const without = checkPackage(buildPptx("## Slide 1: A\n- x"));
  assert.ok(!without.names.some((n) => /notes/i.test(n)), without.names.join(","));
  const withNotes = checkPackage(buildPptx("## Slide 1: A\n- x\nNotes: hi\n\n## Slide 2: B\n- y"));
  assert.ok(withNotes.has("ppt/notesMasters/notesMaster1.xml"));
  assert.equal(withNotes.names.filter((n) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(n)).length, 1);
});

test("hidden slides carry show=0 and visible ones do not; tables use a table style that is defined", T, () => {
  const zip = checkPackage(buildPptx("## Slide 1 (hidden): A\n- x\n\n## Slide 2: B\n- y\nc\td\ne\tf"));
  assert.match(zip.text("ppt/slides/slide1.xml"), /<p:sld [^>]*show="0"/);
  assert.ok(!/show=/.test(zip.text("ppt/slides/slide2.xml")));
  const guid = /<a:tableStyleId>([^<]+)<\/a:tableStyleId>/.exec(zip.text("ppt/slides/slide2.xml"));
  assert.ok(guid, "a table names its style");
  assert.ok(zip.has("ppt/tableStyles.xml"));
  assert.ok(zip.text("ppt/tableStyles.xml").includes(guid[1]), "the style the table names is defined in tableStyles.xml");
});

test("right-to-left paragraphs get rtl and right alignment; left-to-right ones do not", T, () => {
  const text = "## Slide 1: " + "שלום" + "\n- English bullet\n- " + "נקודה ראשונה" +
    "\n- " + "مرحبا" + "\n- mixed " + "עברית" + " then English";
  const zip = checkPackage(buildPptx(text));
  const xml = zip.text("ppt/slides/slide1.xml");
  const paras = xml.match(/<a:p>.*?<\/a:p>/g);
  const rtl = paras.filter((p) => /rtl="1"/.test(p));
  assert.equal(rtl.length, 3, "the title, the Hebrew bullet and the Arabic bullet");
  for (const p of rtl) assert.match(p, /algn="r"/);
  const english = paras.find((p) => p.includes("English bullet"));
  assert.ok(!/rtl=/.test(english) && !/algn="r"/.test(english));
  const mixed = paras.find((p) => p.includes("mixed"));
  assert.ok(!/rtl=/.test(mixed), "the first strong letter decides: Latin, so left to right");
  // and it reads back the same
  assert.equal(readPptx(buildPptx(text)).text, text);
});

test("illegal XML characters in the input are dropped and the package holds none", T, () => {
  const bad = chr(0, 1, 8, 11, 12, 14, 31) + chr(0xd800) + "x" + chr(0xdfff, 0xfffe, 0xffff);
  const text = "## Slide 1: Bad" + bad + " title\n- bullet" + bad + "text\nplain" + bad + "\na" + bad + "\tb\nc\td" + bad + "\nNotes: note" + bad + "here";
  const buf = buildPptx(text);
  const zip = checkPackage(buf);
  for (const name of zip.names) {
    if (!/\.(xml|rels)$/.test(name)) continue;
    const s = zip.text(name);
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      const ok = c === 9 || c === 10 || c === 13 || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd) || (c >= 0xd800 && c <= 0xdbff && s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff && ++i > 0);
      assert.ok(ok, name + " holds character " + c + " at " + i);
    }
  }
  const r = readPptx(buf);
  assert.equal(r.text, "## Slide 1: Bad" + "x" + " title\n- bullet" + "x" + "text\nplain" + "x" + "\na" + "x" + "\tb\nc\td" + "x" + "\nNotes: note" + "x" + "here");
});

test("Unicode: Hebrew, Arabic, CJK, emoji and combining marks survive", T, () => {
  const items = [
    "שלום עולם",
    "مرحبا بالعالم",
    "日本語のテキスト 中文 한국어",
    "emoji " + String.fromCodePoint(0x1f600, 0x1f9ec, 0x1f9a0) + " done",
    "e" + chr(0x301) + " n" + chr(0x303) + " combining",
    "café üñ ß",
  ];
  const text = "## Slide 1: " + items[2] + "\n" + items.map((s) => "- " + s).join("\n") + "\nNotes: " + items[0];
  const back = readPptx(buildPptx(text));
  assert.equal(back.text, text);
  assert.equal(back.slides[0].title, items[2]);
});

test("spaces: leading and trailing ones are trimmed, inner ones stay; tabs and line breaks in cells become spaces", T, () => {
  const back = readPptx(buildPptx("## Slide 1: A\n-   padded bullet   \n   plain   with   spaces  "));
  assert.equal(back.text, "## Slide 1: A\n- padded bullet\nplain   with   spaces");
  const t = readPptx(buildPptx({ slides: [{ title: "T", blocks: [{ type: "table", rows: [["h1", "h2"], ["line one\nline two", "tab\there"]] }] }] }));
  assert.equal(t.text, "## Slide 1: T\nh1\th2\nline one line two\ttab here");
});

test("tables: 1x1, a ragged table, an empty header, cells with pipes and backslashes, a table with a bullet-like cell", T, () => {
  const tables = {
    one: [["only"]],
    column: [["a"], ["b"], ["c"]],
    row: [["a", "b", "c"]],
    ragged: [["a", "b", "c"], ["1", "2"]],
    emptyHeader: [["", "", ""], ["x", "y", "z"]],
    pipes: [["a|b", "c\\d"], ["- dash", "e"]],
  };
  const d = { slides: Object.keys(tables).map((k) => ({ title: k, blocks: [{ type: "table", rows: tables[k] }] })) };
  const buf = buildPptx(d);
  checkPackage(buf);
  const back = readPptx(buf);
  assert.equal(back.tables, 6);
  // what was read can be written again, and gives the same text
  const again = readPptx(buildPptx(back.text));
  assert.equal(again.text, back.text);
  assert.equal(again.tables, 6);
  const rt = parseSlidesText(back.text).slides;
  assert.deepEqual(rt[0].blocks[0].rows, [["only"]]);
  assert.deepEqual(rt[1].blocks[0].rows, [["a"], ["b"], ["c"]]);
  assert.deepEqual(rt[2].blocks[0].rows, [["a", "b", "c"]]);
  assert.deepEqual(rt[3].blocks[0].rows, [["a", "b", "c"], ["1", "2", ""]]);
  assert.deepEqual(rt[4].blocks[0].rows, [["", "", ""], ["x", "y", "z"]]);
  assert.deepEqual(rt[5].blocks[0].rows, [["a|b", "c\\d"], ["- dash", "e"]]);
});

// ---------- sizes: the writer picks a font size, and refuses what does not fit ----------

const bodySizes = (buf, slide) => {
  const xml = readZip(buf, ".pptx").text("ppt/slides/slide" + (slide || 1) + ".xml");
  const sizes = [];
  const re = /<a:rPr[^>]* sz="(\d+)"/g;
  let m;
  while ((m = re.exec(xml))) sizes.push(Number(m[1]) / 100);
  return sizes;
};
const sentence = (words) => lines(words, (i) => ["gut", "microbiome", "shapes", "the", "response", "to", "immune", "checkpoint", "blockade"][i % 9]).join(" ");

test("more text means a smaller font, never below 14 pt, and it all fits", T, () => {
  const make = (n, words) => "## Slide 1: Bullets\n" + lines(n, (i) => "- Item " + i + " " + sentence(words)).join("\n");
  const sizeOf = (n, words) => Math.min(...bodySizes(buildPptx(make(n, words))).slice(1));
  const s3 = sizeOf(3, 4);
  const s8 = sizeOf(8, 8);
  const s12 = sizeOf(12, 10);
  const s16 = sizeOf(16, 8);
  assert.ok(s3 >= s8 && s8 >= s12 && s12 >= s16, [s3, s8, s12, s16].join(","));
  assert.ok(s3 > s16, "a short list is set larger than a long one");
  assert.ok(s16 >= 14);
  assert.ok(s3 <= 28);
  // a title of any length that fits is not larger than the title style
  const t = bodySizes(buildPptx("## Slide 1: " + sentence(18) + "\n- x"));
  assert.ok(t[0] <= 36 && t[0] >= 28, String(t[0]));
});

test("what does not fit is refused with a message that names the slide", T, () => {
  const ok = "## Slide 1: Fine\n- fits";
  throwsPptx(() => buildPptx(ok + "\n\n## Slide 2: Too much\n" + lines(40, (i) => "- item " + i).join("\n")), /Slide 2 has too much text to fit/);
  throwsPptx(() => buildPptx("## Slide 1: A\n- " + sentence(1200)), /Slide 1 has too much text to fit/);
  throwsPptx(() => buildPptx(ok + "\n\n## Slide 2: " + sentence(300) + "\n- x"), /title of slide 2 is too long/);
  throwsPptx(() => buildPptx("## Slide 1: A\n" + sentence(400)), /subtitle of slide 1|Slide 1 has too much/);
  throwsPptx(() => buildPptx("## Slide 1: Table\n" + lines(40, (i) => i + "\t" + i + "\t" + i).join("\n")), /Slide 1 has too much on it to fit.*table rows/);
  // the message says what to do
  throwsPptx(() => buildPptx("## Slide 1: A\n" + lines(40, (i) => "- item " + i).join("\n")), /Split it over two slides/);
});

test("a long word and a long address are wrapped inside the box, not refused", T, () => {
  const word = "Pneumonoultramicroscopicsilicovolcanoconiosis".repeat(3);
  const url = "https://example.org/" + "abcdefghij".repeat(30);
  const back = readPptx(buildPptx("## Slide 1: Long\n- " + word + " ends\n- short\n- " + url));
  assert.equal(back.text, "## Slide 1: Long\n- " + word + " ends\n- short\n- " + url);
  throwsPptx(() => buildPptx("## Slide 1: Long\n- " + "x".repeat(6000)), /too much text to fit/);
});

test("a table that fits is set at 11 pt or more; 17 rows of 4 fit, a 50 x 12 table does not", T, () => {
  const grid = (r, c) => lines(r, (i) => lines(c, (j) => i + "," + j).join("\t")).join("\n");
  const buf = buildPptx("## Slide 1: Table\n" + grid(17, 4));
  assert.ok(Math.min(...bodySizes(buf).slice(1)) >= 11);
  assert.equal(readPptx(buf).text, "## Slide 1: Table\n" + grid(17, 4));
  const wide = buildPptx("## Slide 1: Wide\n" + grid(6, 12));
  assert.equal(readPptx(wide).text, "## Slide 1: Wide\n" + grid(6, 12));
  throwsPptx(() => buildPptx("## Slide 1: Big\n" + grid(50, 12)), /Slide 1 has too much on it to fit/);
});

test("text and a table on one slide, notes, bullets and a table together", T, () => {
  const text = "## Slide 1: All\n- Bullet one\n- Bullet two\n  - nested\nGene\tFold change\nradD\t2.4\narlR\t-1.1\nNotes: Speaker notes\nsecond paragraph";
  const buf = buildPptx(text);
  checkPackage(buf);
  assert.equal(readPptx(buf).text, text);
});

// ---------- writer limits and input hardening ----------

test("limits: 500 slides are written, 501 are refused; the message says how to go on", T, () => {
  const deckOf = (n) => lines(n, (i) => "## Slide " + (i + 1) + ": S" + i + "\n- point " + i).join("\n\n");
  const t0 = Date.now();
  const buf = buildPptx(deckOf(500));
  assert.equal(readPptx(buf).slideCount, 500);
  assert.ok(Date.now() - t0 < 10000, "500 slides take " + (Date.now() - t0) + " ms");
  throwsPptx(() => buildPptx(deckOf(501)), /more than 500 slides.*Split the deck/);
  throwsPptx(() => buildPptx({ slides: lines(501, () => ({ title: "x" })) }), /501 slides; at most 500/);
});

test("limits: lines, characters, table size, notes and the whole input", T, () => {
  throwsPptx(() => buildPptx("## Slide 1: A\n" + lines(101, (i) => "line " + i).join("\n")), /101 lines of text; at most 100/);
  throwsPptx(() => buildPptx("## Slide 1: A\n" + lines(100, (i) => "line " + i).join("\n")), /Slide 1 has too much text to fit/);
  throwsPptx(() => buildPptx("## Slide 1: A\n- " + "x".repeat(LIMITS.writeSlideChars)), /50,0\d\d characters of text; at most 50,000/);
  const rows = (n, c) => ({ slides: [{ title: "T", blocks: [{ type: "table", rows: lines(n, () => lines(c, () => "x")) }] }] });
  throwsPptx(() => buildPptx(rows(LIMITS.writeTableRows + 1, 2)), /51 rows; at most 50/);
  throwsPptx(() => buildPptx(rows(2, LIMITS.writeTableCols + 1)), /13 columns; at most 12/);
  assert.doesNotThrow(() => buildPptx(rows(5, LIMITS.writeTableCols)));
  const notes = (n) => "## Slide 1: A\nNotes: " + "n".repeat(n);
  assert.equal(readPptx(buildPptx(notes(LIMITS.writeNotesChars))).slides[0].notes.length, LIMITS.writeNotesChars);
  throwsPptx(() => buildPptx(notes(LIMITS.writeNotesChars + 1)), /notes of slide 1 have 20,001 characters; at most 20,000/);
  const manyNotes = "## Slide 1: A\nNotes: " + lines(1100, () => "p".repeat(19)).join("\n");
  throwsPptx(() => buildPptx(manyNotes), /notes of slide 1/);
  throwsPptx(() => buildPptx("## Slide 1: A\n" + "x".repeat(LIMITS.writeInputChars)), /text is too long/);
});

test("empty and malformed input is refused with a PptxError, never a TypeError", T, () => {
  for (const empty of ["", "   \n\n", "\n"]) throwsPptx(() => buildPptx(empty), /at least one slide/);
  throwsPptx(() => buildPptx({ slides: [] }), /at least one slide/);
  for (const bad of [null, undefined, 5, true, [], {}, { slides: "x" }]) throwsPptx(() => buildPptx(bad), /buildPptx needs/);
  throwsPptx(() => buildPptx({ slides: [null] }), /Slide 1 must be an object/);
  throwsPptx(() => buildPptx({ slides: [5] }), /Slide 1 must be an object/);
  throwsPptx(() => buildPptx({ slides: [[]] }), /Slide 1 must be an object/);
  throwsPptx(() => buildPptx({ slides: [{ title: "a", blocks: {} }] }), /blocks of slide 1 must be a list/);
  throwsPptx(() => buildPptx({ slides: [{ title: "a", blocks: [{ type: "heading" }] }] }), /type "heading"; it must be bullet/);
  throwsPptx(() => buildPptx({ slides: [{ title: "a", blocks: [null] }] }), /must be an object/);
  throwsPptx(() => buildPptx({ slides: [{ title: "a", blocks: [{ type: "table" }] }] }), /needs a list of rows/);
  throwsPptx(() => buildPptx({ slides: [{ title: "a", blocks: [{ type: "table", rows: [5] }] }] }), /every row of a table must be a list/);
  throwsPptx(() => buildPptx({ slides: [{ title: {}, blocks: [] }] }), /must be text/);
  throwsPptx(() => buildPptx({ slides: [{ title: "a", notes: 5 }] }), /notes of slide 1 must be text or a list/);
  // loose but harmless values are taken as text
  const r = readPptx(buildPptx({ slides: [{ title: 5, blocks: [{ type: "bullet", text: 7 }, { type: "bullet", level: 9, text: "deep" }, { type: "number", text: "n" }], notes: ["a", "b"] }] }));
  // (level 5 right under level 1 is shown one step in: the reader closes a gap in the levels)
  assert.equal(r.text, "## Slide 1: 5\n- 7\n  - deep\n1. n\nNotes: a\nb");
});

test("every kind of structure input gives a valid package", T, () => {
  const d = {
    slides: [
      { title: "One", blocks: [{ type: "paragraph", text: "sub" }] },
      { title: "Two", hidden: true, blocks: [{ type: "bullet", level: 2, text: "b" }, { type: "number", level: 1, text: "n", start: 3 }, { type: "table", rows: [["a", "b"], ["c", "d"]] }], notes: "one note" },
      { blocks: [{ type: "paragraph", text: "no title" }] },
      { title: "Only a title" },
      {},
    ],
  };
  const buf = buildPptx(d);
  checkPackage(buf);
  const r = readPptx(buf);
  assert.equal(r.slideCount, 5);
  assert.deepEqual(r.slides.map((s) => s.layout), ["Title Slide", "Title and Content", "Title and Content", "Title Only", "Blank"]);
});

// ---------- the reader on packages written by hand ----------

test("the reader: placeholders, bullets, levels, numbers, plain text, skipped placeholders", T, () => {
  const r = readSlides(sld(
    sp("type=\"title\"", para("Title")) +
    sp("type=\"body\" idx=\"1\"", [
      para("first"),
      para("second", "<a:pPr lvl=\"1\"/>"),
      para("deep", "<a:pPr lvl=\"2\"/>"),
      para("plain here", "<a:pPr><a:buNone/></a:pPr>"),
      para("one", "<a:pPr><a:buAutoNum type=\"arabicPeriod\"/></a:pPr>"),
      para("two", "<a:pPr><a:buAutoNum type=\"arabicPeriod\"/></a:pPr>"),
      para("nested", "<a:pPr lvl=\"1\"><a:buAutoNum type=\"arabicPeriod\"/></a:pPr>"),
      para("three", "<a:pPr><a:buAutoNum type=\"arabicPeriod\"/></a:pPr>"),
      para("again", "<a:pPr><a:buAutoNum type=\"arabicPeriod\" startAt=\"5\"/></a:pPr>"),
      para("explicit bullet", "<a:pPr marL=\"0\"><a:buChar char=\"-\"/></a:pPr>"),
      "<a:p><a:endParaRPr/></a:p>",
    ], 3) +
    sp("", para("a text box"), 4) +
    sp("type=\"dt\"", para("1/1/2026"), 5) + sp("type=\"ftr\"", para("footer"), 6) + sp("type=\"sldNum\"", para("7"), 7) +
    sp("type=\"subTitle\" idx=\"2\"", para("a subtitle"), 8)
  ));
  assert.equal(r.text, [
    "## Slide 1: Title",
    "- first",
    "  - second",
    "    - deep",
    "plain here",
    "1. one",
    "2. two",
    "  1. nested",
    "3. three",
    "5. again",
    "- explicit bullet",
    "a text box",
    "a subtitle",
  ].join("\n"));
});

test("the reader: a layout that switches the bullet off makes the placeholder plain; the layout name is read", T, () => {
  const layout = XML + "<p:sldLayout xmlns:a=\"" + NS_A + "\" xmlns:p=\"" + NS_P + "\"><p:cSld name=\"My Layout\"><p:spTree>" +
    "<p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"b\"/><p:cNvSpPr/><p:nvPr><p:ph type=\"body\" idx=\"1\"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle><a:lvl1pPr><a:buNone/></a:lvl1pPr></a:lstStyle><a:p/></p:txBody></p:sp>" +
    "</p:spTree></p:cSld></p:sldLayout>";
  const parts = deck([{ xml: sld(sp("type=\"body\" idx=\"1\"", [para("no bullet"), para("a bullet", "<a:pPr lvl=\"1\"/>")])), rels: [["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"]] }]);
  parts["ppt/slideLayouts/slideLayout1.xml"] = layout;
  const r = readParts(parts);
  assert.equal(r.text, "## Slide 1:\nno bullet\n  - a bullet");
  assert.equal(r.slides[0].layout, "My Layout");
});

test("the reader: pictures, charts, diagrams, objects, video and audio are marked", T, () => {
  const pic = (descr, nvPr) => "<p:pic><p:nvPicPr><p:cNvPr id=\"9\" name=\"p\"" + (descr ? " descr=\"" + descr + "\"" : "") + "/><p:cNvPicPr/><p:nvPr>" + (nvPr || "") + "</p:nvPr></p:nvPicPr><p:blipFill/><p:spPr/></p:pic>";
  const frame = (uri, inner) => "<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id=\"10\" name=\"f\"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm/><a:graphic><a:graphicData uri=\"" + uri + "\">" + inner + "</a:graphicData></a:graphic></p:graphicFrame>";
  const chart = frame("http://schemas.openxmlformats.org/drawingml/2006/chart", "<c:chart xmlns:c=\"http://schemas.openxmlformats.org/drawingml/2006/chart\" r:id=\"rId5\"/>");
  const noTitleChart = frame("http://schemas.openxmlformats.org/drawingml/2006/chart", "<c:chart xmlns:c=\"x\" r:id=\"rId6\"/>");
  const dgm = frame("http://schemas.openxmlformats.org/drawingml/2006/diagram", "<dgm:relIds xmlns:dgm=\"d\" r:dm=\"rId7\" r:lo=\"rId8\" r:qs=\"rId8\" r:cs=\"rId8\"/>");
  const ole = frame("http://schemas.openxmlformats.org/presentationml/2006/ole", "<p:oleObj r:id=\"rId9\"/>");
  const parts = deck([{
    xml: sld(pic("A logo") + pic("") + pic("", "<a:videoFile r:link=\"rId1\"/>") + pic("", "<a:audioFile r:link=\"rId1\"/>") + chart + noTitleChart + dgm + ole),
    rels: [
      ["rId5", "chart", "../charts/chart1.xml"], ["rId6", "chart", "../charts/missing.xml"],
      ["rId7", "diagramData", "../diagrams/data1.xml"],
    ],
  }]);
  parts["ppt/charts/chart1.xml"] = XML + "<c:chartSpace xmlns:c=\"c\" xmlns:a=\"" + NS_A + "\"><c:chart><c:title><c:tx><c:rich><a:p><a:r><a:t>Growth by year</a:t></a:r></a:p></c:rich></c:tx></c:title></c:chart></c:chartSpace>";
  parts["ppt/diagrams/data1.xml"] = XML + "<dgm:dataModel xmlns:dgm=\"d\" xmlns:a=\"" + NS_A + "\"><dgm:ptLst>" +
    "<dgm:pt modelId=\"1\" type=\"doc\"><dgm:t><a:p><a:r><a:t>root</a:t></a:r></a:p></dgm:t></dgm:pt>" +
    "<dgm:pt modelId=\"2\"><dgm:t><a:p><a:r><a:t>Node A</a:t></a:r></a:p></dgm:t></dgm:pt>" +
    "<dgm:pt modelId=\"3\" type=\"node\"><dgm:t><a:p><a:r><a:t>Node B</a:t></a:r></a:p></dgm:t></dgm:pt>" +
    "<dgm:pt modelId=\"4\" type=\"parTrans\"><dgm:t><a:p><a:r><a:t>not a node</a:t></a:r></a:p></dgm:t></dgm:pt>" +
    "</dgm:ptLst></dgm:dataModel>";
  const r = readParts(parts);
  assert.equal(r.text, [
    "## Slide 1:", "[Picture: A logo]", "[Picture]", "[Video]", "[Audio]", "[Chart: Growth by year]", "[Chart]", "[Diagram]", "- Node A", "- Node B", "[Embedded object]",
  ].join("\n"));
  assert.equal(r.pictures, 2);
  assert.equal(r.charts, 2);
  assert.equal(r.diagrams, 1);
  assert.ok(r.notes.some((m) => /Pictures are not shown \(2 found\)/.test(m)));
  assert.ok(r.notes.some((m) => /Embedded objects/.test(m)));
  assert.ok(r.notes.some((m) => /Videos and audio/.test(m)));
});

test("the reader: SmartArt text comes from the cached drawing when the file has one", T, () => {
  const frame = "<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id=\"10\" name=\"f\"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm/><a:graphic><a:graphicData uri=\"http://schemas.openxmlformats.org/drawingml/2006/diagram\"><dgm:relIds xmlns:dgm=\"d\" r:dm=\"rId7\"/></a:graphicData></a:graphic></p:graphicFrame>";
  const parts = deck([{ xml: sld(frame), rels: [["rId7", "diagramData", "../diagrams/data1.xml"], ["rId8", "diagramDrawing", "../diagrams/drawing1.xml"]] }]);
  parts["ppt/diagrams/data1.xml"] = XML + "<dgm:dataModel xmlns:dgm=\"d\"><dgm:extLst><a:ext xmlns:a=\"" + NS_A + "\"><dsp:dataModelExt xmlns:dsp=\"x\" relId=\"rId8\"/></a:ext></dgm:extLst></dgm:dataModel>";
  parts["ppt/diagrams/drawing1.xml"] = XML + "<dsp:drawing xmlns:dsp=\"x\" xmlns:a=\"" + NS_A + "\"><dsp:spTree><dsp:sp><dsp:txBody><a:p><a:r><a:t>Drawn A</a:t></a:r></a:p></dsp:txBody></dsp:sp><dsp:sp><dsp:txBody><a:p><a:r><a:t>Drawn B</a:t></a:r></a:p></dsp:txBody></dsp:sp></dsp:spTree></dsp:drawing>";
  assert.equal(readParts(parts).text, "## Slide 1:\n[Diagram]\n- Drawn A\n- Drawn B");
});

test("the reader: tables with merged cells, several paragraphs in a cell, one row, one column", T, () => {
  const cell = (inner, attrs) => "<a:tc" + (attrs || "") + "><a:txBody><a:bodyPr/>" + inner + "</a:txBody></a:tc>";
  const tbl = (rows) => "<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id=\"3\" name=\"t\"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm/><a:graphic><a:graphicData uri=\"http://schemas.openxmlformats.org/drawingml/2006/table\"><a:tbl><a:tblGrid/>" +
    rows.map((r) => "<a:tr h=\"1\">" + r.join("") + "</a:tr>").join("") + "</a:tbl></a:graphicData></a:graphic></p:graphicFrame>";
  const r = readSlides(sld(
    tbl([[cell(para("Head"), " gridSpan=\"2\""), cell("<a:p/>", " hMerge=\"1\"")], [cell(para("one") + para("two")), cell(para("x") + "<a:p><a:r><a:t>y</a:t></a:r><a:br/><a:r><a:t>z</a:t></a:r></a:p>")]]) +
    tbl([[cell(para("lone row")), cell(para("two cells"))]]) +
    tbl([[cell(para("column"))], [cell(para("only"))]])
  ));
  // a blank line between tables: without it the writer would read the lines as one table
  assert.equal(r.text, "## Slide 1:\nHead\t\none two\tx y z\n\n| lone row | two cells |\n\n| column |\n| only |");
  assert.equal(r.tables, 3);
  assert.equal(parseSlidesText(r.text).slides[0].blocks.length, 3, "three tables written back");
});

// A table as the reader finds it in a slide: rows of cell texts.
const tableFrame = (rows) => "<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id=\"3\" name=\"t\"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm/><a:graphic><a:graphicData uri=\"http://schemas.openxmlformats.org/drawingml/2006/table\"><a:tbl><a:tblGrid/>" +
  rows.map((r) => "<a:tr h=\"1\">" + r.map((c) => "<a:tc><a:txBody><a:bodyPr/>" + para(c) + "</a:txBody></a:tc>").join("") + "</a:tr>").join("") + "</a:tbl></a:graphicData></a:graphic></p:graphicFrame>";

test("the reader: a table whose cells look like markup is written in a form the writer reads back as the same table", T, () => {
  const tables = [
    [["#", "Name", "Value"], ["a", "1", "2"]],
    [["a", "b"], ["# reads", "5"]],
    [["Notes: x", "y"], ["a", "b"]],
    [["a", "b"], ["Notes:", "y"]],
    [["a", "b"], ["", "---"]],
    [["---", "b"], ["c", "d"]],
    [["##", "z"], ["a", "b"]],
    [["a", "b"], ["#", "5"]],
    [["-", "x"], ["y", "z"]],
    [["", "- x"], ["y", "z"]],
    [["* a", "b"], ["c", "d"]],
    [["1. a", "b"], ["c", "d"]],
    [["a", "b"], ["| x |", "y"]],
    [["## Slide 9: x", "b"], ["c", "d"]],
  ];
  for (const rows of tables) {
    const r = readSlides(sld(tableFrame(rows)));
    const back = parseSlidesText(r.text);
    assert.equal(back.slides.length, 1, JSON.stringify(rows) + " is no new slide: " + JSON.stringify(r.text));
    assert.deepEqual(back.slides[0].blocks.map((b) => b.type), ["table"], JSON.stringify(rows) + " is one table: " + JSON.stringify(r.text));
    assert.deepEqual(back.slides[0].blocks[0].rows, rows, JSON.stringify(rows));
    // and the file the writer makes from it reads as the same text
    assert.equal(readPptx(buildPptx(r.text)).text, r.text, JSON.stringify(rows));
  }
  // an ordinary table keeps the tab form
  assert.equal(readSlides(sld(tableFrame([["Gene", "Fold"], ["radD", "2.4"]]))).text, "## Slide 1:\nGene\tFold\nradD\t2.4");
});

test("the reader: two tables one under the other stay two tables", T, () => {
  const r = readSlides(sld(tableFrame([["a", "b"], ["c", "d"]]) + tableFrame([["e", "f"], ["g", "h"]]) + sp("", para("after"), 7)));
  assert.equal(r.text, "## Slide 1:\na\tb\nc\td\n\ne\tf\ng\th\nafter");
  assert.equal(r.tables, 2);
  const back = parseSlidesText(r.text).slides[0].blocks;
  assert.deepEqual(back.map((b) => b.type), ["table", "table", "paragraph"]);
  assert.deepEqual(back[0].rows, [["a", "b"], ["c", "d"]]);
  assert.deepEqual(back[1].rows, [["e", "f"], ["g", "h"]]);
  // (the writer puts a slide's text above its tables, so the text is compared on its own)
  const only = readSlides(sld(tableFrame([["a", "b"], ["c", "d"]]) + tableFrame([["e", "f"], ["g", "h"]])));
  assert.equal(readPptx(buildPptx(only.text)).text, only.text, "stable on the second read");
  // a table under text, and text between two tables, take no extra blank line
  assert.equal(readSlides(sld(sp("", para("t"), 7) + tableFrame([["a", "b"], ["c", "d"]]) + sp("", para("m"), 8) + tableFrame([["e", "f"], ["g", "h"]]))).text, "## Slide 1:\nt\na\tb\nc\td\nm\ne\tf\ng\th");
});

test("the reader: the line and paragraph separators (U+2028, U+2029) are spaces, not line breaks", T, () => {
  const LS = chr(0x2028);
  const PS = chr(0x2029);
  const r = readSlides(sld(sp("type=\"title\"", para("Title" + LS + "line"), 2) + sp("", para("before" + LS + "## Slide 2: injected" + PS + "- sneaked in" + LS + "Notes: no"), 3)));
  assert.equal(r.text, "## Slide 1: Title line\nbefore ## Slide 2: injected - sneaked in Notes: no");
  assert.equal(parseSlidesText(r.text).slides.length, 1, "no slide made from the text of one");
  assert.ok(!new RegExp("[" + LS + PS + "]").test(r.text));
  // a table cell and a note too
  const t = readSlides(sld(tableFrame([["a" + LS + "b", "c" + PS + "d"], ["e", "f"]])));
  assert.equal(t.text, "## Slide 1:\na b\tc d\ne\tf");
});

test("the reader: a paragraph that is only a bullet sign is kept, and read back as a paragraph", T, () => {
  const r = readSlides(sld(sp("", [para("-"), para("*"), para(chr(0x2022)), para("- x"), para("-x"), para("plain")], 2)));
  assert.equal(r.text, "## Slide 1:\n\\-\n\\*\n\\" + chr(0x2022) + "\n\\- x\n-x\nplain");
  const blocks = parseSlidesText(r.text).slides[0].blocks;
  assert.deepEqual(blocks.map((b) => [b.type, b.text]), [["paragraph", "-"], ["paragraph", "*"], ["paragraph", chr(0x2022)], ["paragraph", "- x"], ["paragraph", "-x"], ["paragraph", "plain"]]);
  assert.equal(readPptx(buildPptx(r.text)).text, r.text, "the same text on the second read");
  // a lone sign typed with a backslash is text
  assert.deepEqual(parseSlidesText("## Slide 1: T\n\\-\n\\*").slides[0].blocks.map((b) => [b.type, b.text]), [["paragraph", "-"], ["paragraph", "*"]]);
});

test("the reader: bullets that skip a level are shown one step in, with a note, and read back the same", T, () => {
  const bullet = (lvl, text) => para(text, "<a:pPr lvl=\"" + lvl + "\"><a:buChar char=\"-\"/></a:pPr>");
  const r = readSlides(sld(sp("", [bullet(0, "one"), bullet(2, "three"), bullet(4, "five"), bullet(1, "two"), para("plain"), bullet(3, "four")], 2)));
  assert.equal(r.text, "## Slide 1:\n- one\n  - three\n    - five\n  - two\nplain\n  - four");
  assert.ok(r.notes.some((m) => /One slide has bullets that skip a level/.test(m)), r.notes.join("|"));
  // four spaces never show up for one level, so the writer's four-space reading cannot take the outline for another
  const second = readPptx(buildPptx(r.text));
  assert.equal(second.text, r.text);
  assert.deepEqual(parseSlidesText(r.text).slides[0].blocks.map((b) => b.level), [1, 2, 3, 2, 1, 2]);
  // a plain outline has no note, levels 1 and 2 and 3 in order are shown as they are
  const ok = readSlides(sld(sp("", [bullet(0, "a"), bullet(1, "b"), bullet(2, "c"), bullet(1, "d"), bullet(0, "e")], 2)));
  assert.equal(ok.text, "## Slide 1:\n- a\n  - b\n    - c\n  - d\n- e");
  assert.ok(!ok.notes.some((m) => /skip a level/.test(m)));
  // two slides with the gap: the note counts them
  const two = readSlides(sld(sp("", [bullet(0, "a"), bullet(2, "b")], 2)), sld(sp("", [bullet(0, "a"), bullet(3, "b")], 2)));
  assert.ok(two.notes.some((m) => /2 slides have bullets that skip a level/.test(m)), two.notes.join("|"));
});

test("the reader: bullets that share a level after a skipped one stay siblings, and read back the same", T, () => {
  const bullet = (lvl, text) => para(text, "<a:pPr lvl=\"" + lvl + "\"><a:buChar char=\"-\"/></a:pPr>");
  const cases = [
    // PowerPoint levels 1, 3, 3: two siblings under a, not a chain
    [[0, 2, 2], "- a\n  - b\n  - c", [1, 2, 2]],
    [[0, 2, 2, 0, 2], "- a\n  - b\n  - c\n- d\n  - e", [1, 2, 2, 1, 2]],
    // a level between two that were seen: one step in from the one it follows
    [[0, 2, 2, 1, 2], "- a\n  - b\n  - c\n  - d\n    - e", [1, 2, 2, 2, 3]],
    // the first bullet of a run starts at one step in at most; its siblings follow it
    [[2, 2, 0, 3, 3], "  - a\n  - b\n- c\n  - d\n  - e", [2, 2, 1, 2, 2]],
    // a slide that goes down a level at a time is untouched
    [[0, 1, 2, 2, 1, 0], "- a\n  - b\n    - c\n    - d\n  - e\n- f", [1, 2, 3, 3, 2, 1]],
  ];
  for (const [lvls, expected, levels] of cases) {
    const r = readSlides(sld(sp("", lvls.map((l, i) => bullet(l, String.fromCharCode(97 + i))), 2)));
    assert.equal(r.text, "## Slide 1:\n" + expected, JSON.stringify(lvls));
    assert.deepEqual(parseSlidesText(r.text).slides[0].blocks.map((b) => b.level), levels, JSON.stringify(lvls));
    assert.equal(readPptx(buildPptx(r.text)).text, r.text, "stable on the second read: " + JSON.stringify(lvls));
    // no line is more than one step (two spaces) in from the line above it
    let above = 0;
    for (const line of r.text.split("\n").slice(1)) {
      const pad = line.length - line.trimStart().length;
      assert.ok(pad <= above + 2, JSON.stringify(lvls) + ": " + JSON.stringify(line));
      above = pad;
    }
  }
});

test("the reader: paragraphs with no bullet never raise the note about skipped levels", T, () => {
  const plain = (lvl, text) => para(text, "<a:pPr lvl=\"" + lvl + "\"/>");
  const noBullet = (lvl, text) => para(text, "<a:pPr lvl=\"" + lvl + "\"><a:buNone/></a:pPr>");
  const none = (r) => assert.ok(!r.notes.some((m) => /skip a level/.test(m)), r.notes.join("|"));
  // text boxes whose paragraphs carry a level (Tab pressed in a text box) are plain lines
  const a = readSlides(sld(sp("", [plain(0, "x"), plain(2, "y"), plain(3, "z")], 2)));
  assert.equal(a.text, "## Slide 1:\nx\ny\nz");
  none(a);
  none(readSlides(sld(sp("", [plain(2, "only")], 2))));
  // a body placeholder with its bullets turned off is the same
  const b = readSlides(sld(sp("type=\"body\"", [noBullet(0, "x"), noBullet(2, "y"), noBullet(3, "z")], 2)));
  assert.equal(b.text, "## Slide 1:\nx\ny\nz");
  none(b);
  // a real skip is still reported, also when plain lines come before it
  const c = readSlides(sld(sp("", [plain(2, "text"), para("a", "<a:pPr lvl=\"0\"><a:buChar char=\"-\"/></a:pPr>"), para("b", "<a:pPr lvl=\"2\"><a:buChar char=\"-\"/></a:pPr>")], 2)));
  assert.equal(c.text, "## Slide 1:\ntext\n- a\n  - b");
  assert.ok(c.notes.some((m) => /One slide has bullets that skip a level/.test(m)), c.notes.join("|"));
});

// What a damaged slide costs, seen from outside: inflations, however many times the presentation lists
// it. Two guards each give this alone (zip.js: a part that failed fails again without inflating again;
// readDeck: a slide that could not be read is not read again), so this test fails only when both are
// gone. They are pinned one at a time by "a part that failed to inflate fails again..." in zip.test.js
// and by the test after this one.
test("the reader: a slide whose data is damaged is inflated once, however many times the presentation lists it", T, () => {
  const zlib = require("zlib");
  const inflations = (listings) => {
    const parts = deck([{ xml: sld("").replace("</p:spTree>", " ".repeat(1 << 20) + "</p:spTree>") }]);
    parts["ppt/presentation.xml"] = XML + "<p:presentation xmlns:a=\"" + NS_A + "\" xmlns:r=\"" + NS_R + "\" xmlns:p=\"" + NS_P + "\"><p:sldIdLst>" +
      lines(listings, (i) => "<p:sldId id=\"" + (256 + i) + "\" r:id=\"rId" + (i + 1) + "\"/>").join("") + "</p:sldIdLst></p:presentation>";
    parts["ppt/_rels/presentation.xml.rels"] = relsXml(lines(listings, (i) => ["rId" + (i + 1), "slide", "slides/slide1.xml"]));
    const z = zipOf(parts);
    // damage the slide: its CRC no longer matches, in the local header and in the directory
    const name = Buffer.from("ppt/slides/slide1.xml");
    let patched = 0;
    for (let i = 0; i + 46 + name.length <= z.length; i++) {
      if (z.readUInt32LE(i) === 0x04034b50 && z.subarray(i + 30, i + 30 + name.length).equals(name)) { z.writeUInt32LE((z.readUInt32LE(i + 14) ^ 0xdeadbeef) >>> 0, i + 14); patched++; }
      if (z.readUInt32LE(i) === 0x02014b50 && z.subarray(i + 46, i + 46 + name.length).equals(name)) { z.writeUInt32LE((z.readUInt32LE(i + 16) ^ 0xdeadbeef) >>> 0, i + 16); patched++; }
    }
    assert.equal(patched, 2);
    const real = zlib.inflateRawSync;
    let n = 0;
    zlib.inflateRawSync = function (...a) { n++; return real.apply(this, a); };
    let r;
    try { r = readPptx(z); } finally { zlib.inflateRawSync = real; }
    assert.equal(r.slides.length, 0);
    assert.match(r.notes.join(" "), /could not be read/);
    return n;
  };
  assert.equal(inflations(40), inflations(1), "forty listings cost what one does");
});

// Reads `buf` with a copy of the reader whose ZIP counts how many times a part whose name matches `re`
// is asked for (zip.get). With `fail`, asking for it throws a ZipError every time, which is what a
// damaged part looks like with zip.js's own memory of a failure taken out of the way. pptx.js takes
// readZip from zip.js when it is loaded, so the copy is loaded while readZip is replaced.
function readCountingAsks(buf, re, fail) {
  const zipMod = require("../zip");
  const pptxPath = require.resolve("../pptx");
  const realReadZip = zipMod.readZip;
  const original = require.cache[pptxPath];
  let asks = 0;
  zipMod.readZip = (...a) => {
    const zip = realReadZip(...a);
    const get = zip.get;
    zip.get = (name) => {
      if (re.test(name)) { asks++; if (fail) throw new zipMod.ZipError("The part is damaged."); }
      return get(name);
    };
    return zip;
  };
  delete require.cache[pptxPath];
  try { return { result: require("../pptx").readPptx(buf), asks }; } finally { zipMod.readZip = realReadZip; require.cache[pptxPath] = original; }
}

// (the test above counts inflations, which zip.js saves on its own for a damaged part, so it does
// not show whether readDeck asks again. This one counts the asking: how many times the reader goes
// to the ZIP for the slide part, which it does in readSlide, the first step of a read. It fails when
// readDeck forgets a slide it could not read.)
test("the reader: a slide that cannot be read is asked for once, however many times the presentation lists it", T, () => {
  const asks = (listings) => {
    const parts = deck([{ xml: sld("") }]);
    parts["ppt/presentation.xml"] = XML + "<p:presentation xmlns:a=\"" + NS_A + "\" xmlns:r=\"" + NS_R + "\" xmlns:p=\"" + NS_P + "\"><p:sldIdLst>" +
      lines(listings, (i) => "<p:sldId id=\"" + (256 + i) + "\" r:id=\"rId" + (i + 1) + "\"/>").join("") + "</p:sldIdLst></p:presentation>";
    parts["ppt/_rels/presentation.xml.rels"] = relsXml(lines(listings, (i) => ["rId" + (i + 1), "slide", "slides/slide1.xml"]));
    const { result: r, asks: n } = readCountingAsks(zipOf(parts), /slides\/slide1\.xml$/, true);
    assert.equal(r.slides.length, 0);
    assert.equal(r.slideCount, listings);
    assert.match(r.notes.join(" "), /could not be read/);
    return n;
  };
  assert.equal(asks(1), 1, "a listing is tried");
  assert.equal(asks(40), 1, "forty listings cost what one does");
});

test("the reader: a chart or a diagram that many frames point at is parsed once", T, () => {
  const frame = (uri, inner, id) => "<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id=\"" + id + "\" name=\"f\"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm/><a:graphic><a:graphicData uri=\"" + uri + "\">" + inner + "</a:graphicData></a:graphic></p:graphicFrame>";
  const chart = (id) => frame("http://schemas.openxmlformats.org/drawingml/2006/chart", "<c:chart xmlns:c=\"c\" r:id=\"rId5\"/>", id);
  const dgm = (id) => frame("http://schemas.openxmlformats.org/drawingml/2006/diagram", "<dgm:relIds xmlns:dgm=\"d\" r:dm=\"rId7\"/>", id);
  const chartXml = XML + "<c:chartSpace xmlns:c=\"c\" xmlns:a=\"" + NS_A + "\"><c:chart><c:title><c:tx><c:rich><a:p><a:r><a:t>Growth</a:t></a:r></a:p></c:rich></c:tx></c:title></c:chart></c:chartSpace>";
  const modelXml = XML + "<dgm:dataModel xmlns:dgm=\"d\" xmlns:a=\"" + NS_A + "\"><dgm:ptLst><dgm:pt modelId=\"2\"><dgm:t><a:p><a:r><a:t>Node A</a:t></a:r></a:p></dgm:t></dgm:pt></dgm:ptLst></dgm:dataModel>";
  const drawnModelXml = XML + "<dgm:dataModel xmlns:dgm=\"d\"><dgm:extLst><a:ext xmlns:a=\"" + NS_A + "\"><dsp:dataModelExt xmlns:dsp=\"x\" relId=\"rId8\"/></a:ext></dgm:extLst></dgm:dataModel>";
  const drawingXml = XML + "<dsp:drawing xmlns:dsp=\"x\" xmlns:a=\"" + NS_A + "\"><dsp:spTree><dsp:sp><dsp:txBody><a:p><a:r><a:t>Drawn A</a:t></a:r></a:p></dsp:txBody></dsp:sp></dsp:spTree></dsp:drawing>";
  const parses = (model, drawing, frames) => {
    let shapes = "";
    for (let i = 0; i < frames; i++) shapes += chart(10 + i) + dgm(100 + i);
    const parts = deck([{ xml: sld(shapes), rels: [["rId5", "chart", "../charts/chart1.xml"], ["rId7", "diagramData", "../diagrams/data1.xml"], ["rId8", "diagramDrawing", "../diagrams/drawing1.xml"]] }]);
    parts["ppt/charts/chart1.xml"] = chartXml;
    parts["ppt/diagrams/data1.xml"] = model;
    if (drawing) parts["ppt/diagrams/drawing1.xml"] = drawing;
    const real = X.parse;
    const seen = { chart: 0, model: 0, drawing: 0 };
    X.parse = function (xml, ...rest) {
      const head = String(xml).slice(0, 300);
      if (/chartSpace/.test(head)) seen.chart++;
      else if (/dataModel/.test(head)) seen.model++;
      else if (/dsp:drawing/.test(head)) seen.drawing++;
      return real.call(this, xml, ...rest);
    };
    let r;
    try { r = readParts(parts); } finally { X.parse = real; }
    return { seen, text: r.text };
  };
  const plain = parses(modelXml, null, 40);
  assert.deepEqual(plain.seen, { chart: 1, model: 1, drawing: 0 });
  assert.equal(plain.text.split("\n").filter((l) => l === "[Chart: Growth]").length, 40, "each frame is still marked");
  assert.equal(plain.text.split("\n").filter((l) => l === "- Node A").length, 40, "and each diagram still lists its text");
  const drawn = parses(drawnModelXml, drawingXml, 40);
  assert.deepEqual(drawn.seen, { chart: 1, model: 0, drawing: 1 });
  assert.equal(drawn.text.split("\n").filter((l) => l === "- Drawn A").length, 40);
  // a drawing with no text sends the reader to the data model, once
  const empty = parses(drawnModelXml.replace("</dgm:dataModel>", "<dgm:ptLst><dgm:pt modelId=\"2\"><dgm:t><a:p xmlns:a=\"" + NS_A + "\"><a:r><a:t>Model A</a:t></a:r></a:p></dgm:t></dgm:pt></dgm:ptLst></dgm:dataModel>"), drawingXml.replace("<dsp:sp><dsp:txBody><a:p><a:r><a:t>Drawn A</a:t></a:r></a:p></dsp:txBody></dsp:sp>", ""), 40);
  assert.deepEqual(empty.seen, { chart: 1, model: 1, drawing: 1 });
  assert.equal(empty.text.split("\n").filter((l) => l === "- Model A").length, 40);
});

test("the reader: one notes part for several slides gives its notes to each of them", T, () => {
  const notesXml = XML + "<p:notes xmlns:a=\"" + NS_A + "\" xmlns:p=\"" + NS_P + "\"><p:cSld><p:spTree>" + sp("type=\"body\" idx=\"1\"", para("shared note"), 3) + "</p:spTree></p:cSld></p:notes>";
  const parts = deck([
    { xml: sld(sp("", para("one"), 2)), rels: [["rId1", "notesSlide", "../notesSlides/notesSlide1.xml"]] },
    { xml: sld(sp("", para("two"), 2)), rels: [["rId1", "notesSlide", "../notesSlides/notesSlide1.xml"]] },
  ]);
  parts["ppt/notesSlides/notesSlide1.xml"] = notesXml;
  assert.equal(readParts(parts).text, "## Slide 1:\none\nNotes: shared note\n\n## Slide 2:\ntwo\nNotes: shared note");
  // a notes part that is not there leaves the slides, without notes
  const missing = deck([{ xml: sld(sp("", para("one"), 2)), rels: [["rId1", "notesSlide", "../notesSlides/none.xml"]] }]);
  assert.equal(readParts(missing).text, "## Slide 1:\none");
});

// The text above would be the same if each slide read the notes part for itself: this counts the reads.
test("the reader: one notes part for several slides is asked for once, and so is one that cannot be read", T, () => {
  const notesXml = XML + "<p:notes xmlns:a=\"" + NS_A + "\" xmlns:p=\"" + NS_P + "\"><p:cSld><p:spTree>" + sp("type=\"body\" idx=\"1\"", para("shared note"), 3) + "</p:spTree></p:cSld></p:notes>";
  const forty = (fail) => {
    const parts = deck(lines(40, (i) => ({ xml: sld(sp("", para("slide " + (i + 1)), 2)), rels: [["rId1", "notesSlide", "../notesSlides/notesSlide1.xml"]] })));
    parts["ppt/notesSlides/notesSlide1.xml"] = notesXml;
    return readCountingAsks(zipOf(parts), /notesSlides\/notesSlide1\.xml$/, fail);
  };
  const ok = forty(false);
  assert.equal(ok.result.slides.length, 40);
  assert.equal(ok.result.text.split("\n").filter((l) => l === "Notes: shared note").length, 40, "each slide still has the notes");
  assert.equal(ok.asks, 1, "forty slides, one read of the notes part");
  // a notes part that cannot be read costs one try as well, and the slides are read without notes
  const bad = forty(true);
  assert.equal(bad.result.slides.length, 40);
  assert.ok(!/Notes:/.test(bad.result.text));
  assert.equal(bad.asks, 1, "forty slides, one try at the notes part");
});

test("numbered items: the hanging indent follows the widest number printed, not how many items there are", T, () => {
  const hang = (text) => {
    const xml = readZip(buildPptx("## Slide 1: T\n" + text), ".pptx").text("ppt/slides/slide1.xml");
    const m = [...xml.matchAll(/<a:pPr marL="(\d+)" indent="(-\d+)"/g)].map((x) => Number(x[1]));
    assert.ok(m.length > 0 && m.every((v) => v === m[0]), "one hang for the list: " + m.join(","));
    return m[0];
  };
  const small = hang("1. a\n2. b\n3. c");
  assert.ok(hang("98. a\n99. b\n100. c") > small, "three digits are wider than one");
  assert.ok(hang("99. a\n100. b") > small, "two items, three digits");
  assert.ok(hang("10. a\n11. b") > small, "two items, two digits");
  assert.ok(hang("9. a\n10. b") > small, "a list that reaches 10 has two digits for all its items");
  assert.equal(hang("1. a\n2. b"), small, "a short list from 1 is as before");
  assert.equal(hang("98. a\n99. b\n100. c"), hang("100. a\n101. b\n102. c"), "three digits are three digits");
  assert.ok(hang("98. a\n99. b\n100. c") > hang("98. a\n99. b"), "100 is wider than 99");
  // a long list from 1 grows with the digits it reaches
  const long = lines(12, (i) => (i + 1) + ". x").join("\n");
  assert.ok(hang(long) > small);
  assert.equal(hang(long), hang(lines(12, (i) => (i + 10) + ". x").join("\n")), "10 to 21 and 1 to 12 both reach two digits");
});

test("the reader: groups, nested groups, AlternateContent (the first choice only), hidden slides, notes", T, () => {
  const alt = "<mc:AlternateContent xmlns:mc=\"http://schemas.openxmlformats.org/markup-compatibility/2006\"><mc:Choice Requires=\"x\">" + sp("", para("choice text"), 20) +
    "</mc:Choice><mc:Fallback>" + sp("", para("fallback text"), 21) + "</mc:Fallback></mc:AlternateContent>";
  const onlyFallback = "<mc:AlternateContent xmlns:mc=\"m\"><mc:Fallback>" + sp("", para("only fallback"), 22) + "</mc:Fallback></mc:AlternateContent>";
  const grp = (inner) => "<p:grpSp><p:nvGrpSpPr><p:cNvPr id=\"30\" name=\"g\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>" + inner + "</p:grpSp>";
  const notesXml = XML + "<p:notes xmlns:a=\"" + NS_A + "\" xmlns:p=\"" + NS_P + "\"><p:cSld><p:spTree>" +
    sp("type=\"sldImg\"", "<a:p/>") + sp("type=\"body\" idx=\"1\"", [para("first note"), para("second note")], 3) + sp("type=\"sldNum\"", para("2"), 4) + "</p:spTree></p:cSld></p:notes>";
  const parts = deck([
    { xml: sld(sp("", para("before"), 2) + grp(sp("", para("in group"), 3) + grp(sp("", para("nested"), 4))) + alt + onlyFallback + sp("", para("after"), 5), " show=\"0\""), rels: [["rId1", "notesSlide", "../notesSlides/notesSlide1.xml"]] },
    { xml: sld(sp("type=\"title\"", [para("Line one"), para("Line two")]), " show=\"false\"") },
  ]);
  parts["ppt/notesSlides/notesSlide1.xml"] = notesXml;
  const r = readParts(parts);
  assert.equal(r.text, "## Slide 1 (hidden):\nbefore\nin group\nnested\nchoice text\nonly fallback\nafter\nNotes: first note\nsecond note\n\n## Slide 2 (hidden): Line one Line two");
  assert.equal(r.slides[0].notes, "first note\nsecond note");
  assert.ok(r.notes.some((m) => /2 slides are hidden/.test(m)));
});

test("the reader: very deeply nested groups do not overflow the stack", T, () => {
  const depth = 20000;
  const inner = "<p:grpSp>".repeat(depth) + sp("", para("deep text"), 5) + "</p:grpSp>".repeat(depth);
  const t0 = Date.now();
  const r = readSlides(sld(inner));
  assert.equal(r.text, "## Slide 1:\ndeep text");
  assert.ok(Date.now() - t0 < 5000);
});

test("the reader: other prefixes, strict namespaces, parts in another case, odd targets, order from the list", T, () => {
  const SA = "http://purl.oclc.org/ooxml/drawingml/main";
  const SP = "http://purl.oclc.org/ooxml/presentationml/main";
  const SR = "http://purl.oclc.org/ooxml/officeDocument/relationships";
  const slideX = (text) => XML + "<q:sld xmlns:d=\"" + SA + "\" xmlns:q=\"" + SP + "\"><q:cSld><q:spTree><q:sp><q:nvSpPr><q:cNvPr id=\"2\" name=\"t\"/><q:cNvSpPr/><q:nvPr><q:ph type=\"title\"/></q:nvPr></q:nvSpPr><q:spPr/>" +
    "<q:txBody><d:bodyPr/><d:p><d:r><d:t>" + text + "</d:t></d:r></d:p></q:txBody></q:sp></q:spTree></q:cSld></q:sld>";
  const parts = {
    "_rels/.rels": relsXml([["rIdA", "officeDocument", "/docs/deck.xml"]], SR + "/"),
    // slide 20 first in the list, then slide 3: the list decides, not the names
    "docs/deck.xml": XML + "<q:presentation xmlns:q=\"" + SP + "\" xmlns:rr=\"" + SR + "\"><q:sldIdLst><q:sldId id=\"300\" rr:id=\"b\"/><q:sldId id=\"301\" rr:id=\"a\"/><q:sldId id=\"302\" rr:id=\"c\"/></q:sldIdLst></q:presentation>",
    "docs/_rels/deck.xml.rels": relsXml([
      ["a", "slide", "../Content/slide%203.xml"], ["b", "slide", "/Content/SLIDE20.XML"], ["c", "slide", "./../Content/s.xml"], ["z", "slide", "http://example.com/x.xml", "External"],
    ], SR + "/"),
    "CONTENT/Slide 3.xml": slideX("Third"),
    "content/slide20.xml": slideX("Twentieth"),
    "content/s.xml": slideX("Third in the list"),
  };
  const r = readParts(parts);
  assert.equal(r.text, "## Slide 1: Twentieth\n\n## Slide 2: Third\n\n## Slide 3: Third in the list");
  assert.equal(r.slideCount, 3);
});

test("the reader: no content types, no layouts, no master, no notes, no list of slides", T, () => {
  const parts = deck([{ xml: sld(sp("type=\"title\"", para("Bare")) + sp("type=\"body\" idx=\"1\"", para("text"), 3)) }]);
  delete parts["[Content_Types].xml"];
  assert.equal(readParts(parts).text, "## Slide 1: Bare\n- text");
  const none = deck([]);
  const r = readParts(none);
  assert.equal(r.slideCount, 0);
  assert.equal(r.text, "");
  assert.match(r.notes.join(" "), /no slides/);
  // the presentation is found at its default place when the package does not name it
  const unnamed = deck([{ xml: sld(sp("type=\"title\"", para("Found"))) }]);
  delete unnamed["_rels/.rels"];
  assert.equal(readParts(unnamed).text, "## Slide 1: Found");
});

test("the reader: a slide whose part is missing or damaged is left out with a note", T, () => {
  const parts = deck([{ xml: sld(sp("type=\"title\"", para("A"))) }, { xml: "x" }, { xml: sld(sp("type=\"title\"", para("C"))) }]);
  delete parts["ppt/slides/slide2.xml"];
  parts["ppt/presentation.xml"] = parts["ppt/presentation.xml"].replace("</p:sldIdLst>", "<p:sldId id=\"400\" r:id=\"rId99\"/></p:sldIdLst>");
  const r = readParts(parts);
  assert.equal(r.slideCount, 4);
  assert.equal(r.text, "## Slide 1: A\n\n## Slide 3: C");
  assert.match(r.notes.join(" "), /Slides 2, 4 could not be read/);
});

test("the reader: text with XML entities, CDATA, line breaks and fields", T, () => {
  const r = readSlides(sld(sp("type=\"title\"", "<a:p><a:r><a:t>R&amp;D &lt;draft&gt;</a:t></a:r></a:p>") +
    sp("type=\"body\" idx=\"1\"", [
      "<a:p><a:r><a:t><![CDATA[a < b]]></a:t></a:r><a:br/><a:r><a:t>next line</a:t></a:r></a:p>",
      "<a:p><a:fld id=\"{1}\" type=\"slidenum\"><a:t>7</a:t></a:fld><a:r><a:t>kept</a:t></a:r></a:p>",
      "<a:p><a:fld id=\"{2}\" type=\"other\"><a:t>field text </a:t></a:fld><a:r><a:t>&#x1F600; &#65;</a:t></a:r></a:p>",
    ], 3)));
  assert.equal(r.text, "## Slide 1: R&D <draft>\n- a < b next line\n- kept\n- field text " + String.fromCodePoint(0x1f600) + " A");
});

// ---------- hostile input ----------

test("hostile: not a ZIP, other Office kinds, old binary files, a missing main part, damage", T, () => {
  throwsPptx(() => readPptx(Buffer.from("just some text")), /not a \.pptx presentation/);
  throwsPptx(() => readPptx(Buffer.alloc(0)), /not a \.pptx/);
  throwsPptx(() => readPptx("a string"), /needs the bytes/);
  throwsPptx(() => readPptx(undefined), /needs the bytes/);
  throwsPptx(() => readPptx({}), /needs the bytes/);
  throwsPptx(() => readPptx(42), /needs the bytes/);
  const ole = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(600)]);
  throwsPptx(() => readPptx(ole), /old PowerPoint file \(\.ppt\), or a presentation protected by a password/);
  const docx = zipOf({
    "_rels/.rels": relsXml([["rId1", "officeDocument", "word/document.xml"]]),
    "word/document.xml": XML + "<w:document xmlns:w=\"w\"><w:body/></w:document>",
  });
  throwsPptx(() => readPptx(docx), /Word document \(\.docx\), not a PowerPoint/);
  const xlsx = zipOf({
    "_rels/.rels": relsXml([["rId1", "officeDocument", "xl/workbook.xml"]]),
    "xl/workbook.xml": XML + "<workbook xmlns=\"x\"><sheets/></workbook>",
  });
  throwsPptx(() => readPptx(xlsx), /Excel workbook \(\.xlsx\), not a PowerPoint/);
  throwsPptx(() => readPptx(zipOf({ "[Content_Types].xml": "<Types/>", "docs/readme.txt": "hi" })), /no presentation in it/);
  throwsPptx(() => readPptx(zipOf({ "[Content_Types].xml": "<Types/>", "word/document.xml": "<w:document/>" })), /Word document/);
  throwsPptx(() => readPptx(zipOf({ "_rels/.rels": relsXml([["rId1", "officeDocument", "ppt/presentation.xml"]]), "ppt/presentation.xml": XML + "<other/>" })), /does not hold a presentation/);
  const good = buildPptx(SAMPLE);
  throwsPptx(() => readPptx(good.subarray(0, good.length >> 1)), /damaged/);
  const flipped = Buffer.from(good);
  flipped[Math.floor(flipped.length / 3)] ^= 0xff;
  // a damaged byte somewhere gives either the deck or a clear message, nothing else
  try { readPptx(flipped); } catch (e) { assert.ok(e instanceof PptxError, e && e.stack); }
});

test("hostile: garbage inside parts gives what can be read, or a clear message", T, () => {
  const garbage = Buffer.alloc(5000);
  for (let i = 0; i < garbage.length; i++) garbage[i] = (i * 7919) & 0xff;
  const parts = deck([{ xml: garbage }, { xml: "<<<>>>&&&" }, { xml: sld(sp("type=\"title\"", para("Fine"))) }, { xml: XML + "<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>cut off" }]);
  const r = readParts(parts);
  assert.equal(r.slideCount, 4);
  assert.match(r.text, /## Slide 3: Fine/);
  const bad = deck([{ xml: sld(sp("type=\"title\"", para("T"))) }]);
  bad["ppt/presentation.xml"] = Buffer.from(garbage);
  throwsPptx(() => readParts(bad), /does not hold a presentation \(its main part is not readable XML\)/);
  const badRels = deck([{ xml: sld(sp("type=\"title\"", para("T"))) }]);
  badRels["ppt/_rels/presentation.xml.rels"] = "<<<not xml";
  const r2 = readParts(badRels);
  assert.match(r2.notes.join(" "), /Slide 1 could not be read/);
});

test("hostile: relationships that loop, point at themselves, at the wrong kind of part or at nothing", T, () => {
  const parts = deck([
    { xml: sld(sp("type=\"body\" idx=\"1\"", para("loop")), 0), rels: [["rId1", "slideLayout", "slide1.xml"], ["rId2", "notesSlide", "slide1.xml"], ["rId3", "slide", "slide1.xml"], ["rId4", "chart", "../presentation.xml"]] },
    { xml: sld(sp("type=\"title\"", para("two")), 0), rels: [["rId1", "slideLayout", "../slideLayouts/nope.xml"], ["rId2", "notesSlide", "../notesSlides/nope.xml"], ["rId3", "slideLayout", "../../../../../etc/passwd"]] },
  ]);
  // the first slide is also its own layout, notes and chart; the presentation lists it twice
  parts["ppt/_rels/presentation.xml.rels"] = relsXml([["rId1", "slide", "slides/slide1.xml"], ["rId2", "slide", "slides/slide2.xml"], ["rId3", "slide", "presentation.xml"], ["rId4", "presentation", "presentation.xml"]]);
  parts["ppt/presentation.xml"] = parts["ppt/presentation.xml"].replace("</p:sldIdLst>", "<p:sldId id=\"900\" r:id=\"rId3\"/><p:sldId id=\"901\" r:id=\"rId1\"/></p:sldIdLst>");
  const t0 = Date.now();
  const r = readParts(parts);
  assert.ok(Date.now() - t0 < 3000);
  assert.equal(r.slideCount, 4);
  assert.match(r.text, /## Slide 1:\n- loop/);
  assert.match(r.text, /## Slide 2: two/);
});

test("hostile: thousands of entries, thousands of slide ids, the same slide listed again and again", T, () => {
  const parts = deck([{ xml: sld(sp("type=\"title\"", para("Same"))) }]);
  for (let i = 0; i < 3000; i++) parts["ppt/media/image" + i + ".png"] = "x";
  parts["ppt/presentation.xml"] = parts["ppt/presentation.xml"].replace("</p:sldIdLst>", lines(5000, (i) => "<p:sldId id=\"" + (1000 + i) + "\" r:id=\"rId1\"/>").join("") + "</p:sldIdLst>");
  const t0 = Date.now();
  const r = readParts(parts);
  const ms = Date.now() - t0;
  assert.equal(r.slideCount, 5001);
  assert.equal(r.slides.length, LIMITS.readSlides);
  assert.match(r.truncated.message, /5,001 slides; only the first 2,000 are shown \(3,001 are left out\).*split/i);
  assert.ok(ms < 5000, ms + " ms");
});

test("hostile: a slide with 100,000 shapes is cut at the limit, in bounded time", T, () => {
  const one = "<p:sp><p:txBody><a:p><a:r><a:t>s</a:t></a:r></a:p></p:txBody></p:sp>";
  const t0 = Date.now();
  const r = readSlides(sld(one.repeat(100000)));
  const ms = Date.now() - t0;
  assert.equal(r.text.split("\n").length, 1 + LIMITS.readShapes - 0, "header and one line per shape up to the limit");
  assert.match(r.notes.join(" "), /Slide 1 has more than 20,000 shapes; only the first 20,000 are shown/);
  assert.ok(ms < 5000, ms + " ms");
});

test("hostile: a table of 200,000 cells is cut at the limit, in bounded time", T, () => {
  const cell = "<a:tc><a:txBody><a:p><a:r><a:t>c</a:t></a:r></a:p></a:txBody></a:tc>";
  const row = "<a:tr h=\"1\">" + cell.repeat(2000) + "</a:tr>";
  const frame = "<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id=\"3\" name=\"t\"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm/><a:graphic><a:graphicData uri=\"x/table\"><a:tbl><a:tblGrid/>" +
    row.repeat(100) + "</a:tbl></a:graphicData></a:graphic></p:graphicFrame>" + sp("", para("after the table"), 9);
  const t0 = Date.now();
  const r = readSlides(sld(frame));
  const ms = Date.now() - t0;
  assert.match(r.notes.join(" "), /table on slide 1 has more than 20,000 cells/);
  assert.ok(r.text.length < 200000, "the text of a cut table is small: " + r.text.length);
  assert.ok(ms < 5000, ms + " ms");
});

test("hostile: more text than the reader shows is cut with a message that says what to do", T, () => {
  const long = (k) => sld(sp("type=\"title\"", para("Slide " + k)) + sp("type=\"body\" idx=\"1\"", lines(100, (i) => para(("word" + i + " ").repeat(60))), 3));
  const r = readSlides(...lines(40, (k) => long(k)));
  assert.ok(r.slides.length < 40 && r.slides.length >= 5, String(r.slides.length));
  assert.equal(r.slideCount, 40);
  assert.match(r.truncated.message, /longer than the 400,000 characters/);
  assert.match(r.truncated.message, /slides \d+ to 40 are not shown\. Ask the user to split/);
  assert.ok(r.text.length <= LIMITS.readChars + 2000);
  // one slide with more than the per-slide limit
  const one = readSlides(long(1).replace("</p:spTree>", sp("", lines(500, () => para("x".repeat(500))), 8) + "</p:spTree>"));
  assert.match(one.notes.join(" "), /Slide 1 has more text than shown: only its first 50,000 characters are/);
  assert.ok(one.text.length < 52000);
});

test("hostile: a notes page longer than the limit is cut", T, () => {
  const notesXml = XML + "<p:notes xmlns:a=\"" + NS_A + "\" xmlns:p=\"" + NS_P + "\"><p:cSld><p:spTree>" + sp("type=\"body\" idx=\"1\"", lines(10, () => para("n".repeat(5000))), 3) + "</p:spTree></p:cSld></p:notes>";
  const parts = deck([{ xml: sld(sp("type=\"title\"", para("T"))), rels: [["rId1", "notesSlide", "../notesSlides/notesSlide1.xml"]] }]);
  parts["ppt/notesSlides/notesSlide1.xml"] = notesXml;
  const r = readParts(parts);
  assert.match(r.notes.join(" "), /notes of slide 1 are cut after 20,000 characters/);
  assert.ok(r.slides[0].notes.length <= LIMITS.readNotesChars + 3);
});

test("hostile: a part that claims to be 300 MB is refused without inflating it; a wrong size is damage", T, () => {
  const good = buildPptx("## Slide 1: A\n- x");
  const claim = (buf, name, size) => {
    const b = Buffer.from(buf);
    const nameBuf = Buffer.from(name);
    for (let i = 0; i + 46 < b.length; i++) {
      if (b.readUInt32LE(i) !== 0x02014b50) continue;
      const len = b.readUInt16LE(i + 28);
      if (b.subarray(i + 46, i + 46 + len).equals(nameBuf)) { b.writeUInt32LE(size, i + 24); return b; }
    }
    throw new Error("entry not found");
  };
  const t0 = Date.now();
  throwsPptx(() => readPptx(claim(good, "ppt/presentation.xml", 300 << 20)), /too large to read/);
  throwsPptx(() => readPptx(claim(good, "ppt/presentation.xml", 100 << 20)), /damaged/);
  // a slide that cannot be read leaves that slide out, with a note, and the rest is read
  const two = buildPptx("## Slide 1: A\n- x\n\n## Slide 2: B\n- y");
  const r = readPptx(claim(two, "ppt/slides/slide1.xml", 300 << 20));
  assert.equal(r.text, "## Slide 2: B\n- y");
  assert.match(r.notes.join(" "), /Slide 1 could not be read/);
  assert.ok(Date.now() - t0 < 2000);
});

test("hostile: reading a big deck of the writer's own size stays fast", T, () => {
  const deckText = lines(500, (i) => "## Slide " + (i + 1) + ": S" + i + "\n- point " + i + "\n  - sub\nNotes: note " + i).join("\n\n");
  const buf = buildPptx(deckText);
  const t0 = Date.now();
  const r = readPptx(buf);
  assert.equal(r.slideCount, 500);
  assert.equal(r.text, deckText);
  assert.ok(Date.now() - t0 < 5000, "reading 500 slides took " + (Date.now() - t0) + " ms");
});

// ---------- F073: a long run of spaces in a line is not read in quadratic time ----------

test("a body line with 150,000 spaces in its middle is parsed in linear time, and its end is still trimmed (F073)", T, () => {
  const run = " ".repeat(150000);
  const t0 = Date.now();
  const r = parseSlidesText("## S\na" + run + "b" + run + "\n- c" + run + "d  " + chr(0xa0) + " ");
  const ms = Date.now() - t0;
  assert.ok(ms < 2000, "took " + ms + " ms");
  const [para, bullet] = r.slides[0].blocks;
  assert.deepEqual([para.type, para.text], ["paragraph", "a" + run + "b"]);
  assert.deepEqual([bullet.type, bullet.text], ["bullet", "c" + run + "d"]);
});

test("a table row with 150,000 spaces in a cell is parsed in linear time; trailing spaces go, a trailing tab (an empty cell) stays (F073)", T, () => {
  const run = " ".repeat(150000);
  const t0 = Date.now();
  const r = parseSlidesText("## S\na" + run + "b\tc\nd\te  \n");
  const ms = Date.now() - t0;
  assert.ok(ms < 2000, "took " + ms + " ms");
  assert.deepEqual(r.slides[0].blocks[0].rows, [["a" + run + "b", "c"], ["d", "e"]]);
  // what the trimming of a line has always done: spaces at the end of a row are not cells
  const small = parseSlidesText("## S\npara" + chr(0xa0) + " \na\tb  \nc\t");
  assert.equal(small.slides[0].blocks[0].text, "para");
  assert.deepEqual(small.slides[0].blocks[1].rows, [["a", "b"], ["c", ""]]);
});
