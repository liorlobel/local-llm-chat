"use strict";
// pdf.js: the text of a PDF, as lines. The files are built in test/helpers/pdfmake.js; the real
// papers were compared with poppler's pdftotext by hand (see the README), which these tests cannot do.

const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("zlib");
const pdf = require("../pdf");
const H = require("./helpers/pdfmake");

const { internals } = pdf;
const T = { timeout: 15000 };
const read = (file, opts) => pdf.readPdf(file, opts);
const text = (file, opts) => read(file, opts).text;
const one = (content, o) => text(H.build(H.simple([content], o)));
const lines = (s) => s.split("\n");

// ---------------------------------------------------------------- the text of a page

test("a page's text comes out as lines under a page heading", T, () => {
  const r = read(H.build(H.simple(["BT /F1 12 Tf 72 700 Td (Hello World) Tj 0 -14 Td (second line) Tj ET"])));
  assert.equal(r.text, "## Page 1\nHello World\nsecond line");
  assert.equal(r.pageCount, 1);
  assert.deepEqual(r.pages, [{ index: 1, firstLine: 1, lastLine: 3 }]);
  assert.equal(r.encrypted, false);
});

test("a new line starts where the drawing moves to another line, however it moves", T, () => {
  const t = one("BT /F1 10 Tf 14 TL 72 700 Td (a) Tj T* (b) Tj 1 0 0 1 72 650 Tm (c) Tj 0 -12 TD (d) Tj (e) ' 3 2 (f) \" ET");
  assert.deepEqual(lines(t).slice(1), ["a", "b", "c", "d", "e", "f"]);
});

test("strings drawn one after the other, with no move, are one word; a move to the right makes a space", T, () => {
  // Helvetica with no Widths is taken as 500 units a letter: "ab" is 10 wide at size 10.
  assert.equal(lines(one("BT /F1 10 Tf 72 700 Td (ab) Tj (cd) Tj ET"))[1], "abcd");
  assert.equal(lines(one("BT /F1 10 Tf 72 700 Td (ab) Tj 100 0 Td (cd) Tj ET"))[1], "ab cd");
  // The same word broken where its font changes sits exactly against the next part: no space.
  assert.equal(lines(one("BT /F1 10 Tf 72 700 Td (ab) Tj 10 0 Td (cd) Tj ET"))[1], "abcd");
});

test("a TJ adjustment as wide as a word space is a space; a kern is not; letter spacing counts in", T, () => {
  assert.equal(lines(one("BT /F1 12 Tf 72 700 Td [(Hel) 20 (lo) -300 (World)] TJ ET"))[1], "Hello World");
  assert.equal(lines(one("BT /F1 12 Tf 72 700 Td [(A) 80 (V) -60 (ocado)] TJ ET"))[1], "AVocado", "kerning pairs are not spaces");
  assert.equal(lines(one("BT /F1 12 Tf 72 700 Td [(a) -130 (b)] TJ ET"))[1], "a b", "0.13 em is a space (poppler breaks at 0.1)");
  // Tc 0.2 em on every letter, and each TJ number made 200 too large to match: only the odd one out is a gap.
  assert.equal(lines(one("BT /F1 1 Tf 0.2 Tc 12 0 0 12 72 700 Tm [(a) 200 (b) -2 (c)] TJ ET"))[1], "ab c");
});

test("text is not made of the layout: a line far to the left of the last one starts a new line", T, () => {
  const t = one("BT /F1 10 Tf 300 700 Td (right column) Tj -250 0 Td (left column) Tj ET");
  assert.deepEqual(lines(t).slice(1), ["right column", "left column"]);
});

test("a superscript is on the line it belongs to; the next line is not", T, () => {
  const t = one("BT /F1 10 Tf 72 700 Td (10) Tj 1 0 0 1 82 704 Tm /F1 6 Tf (6) Tj 1 0 0 1 85 700 Tm /F1 10 Tf ( cells) Tj 1 0 0 1 72 688 Tm (next) Tj ET");
  assert.equal(lines(t)[1].replace(/\s+/g, ""), "106cells");
  assert.equal(lines(t)[2], "next");
});

test("graphics matrices count: a page scaled and moved by cm gives the same lines", T, () => {
  const t = one("q 0.5 0 0 0.5 10 10 cm BT /F1 20 Tf 100 1000 Td (big) Tj 0 -30 Td (next) Tj ET Q BT /F1 10 Tf 72 100 Td (after) Tj ET");
  assert.deepEqual(lines(t).slice(1), ["big", "next", "after"]);
});

test("a page with no text says so, a page that is only a picture too", T, () => {
  const t = text(H.build(H.simple(["0 0 100 100 re f", "BT ET"])));
  assert.match(t, /## Page 1\n\[No text on this page/);
  assert.match(t, /## Page 2\n\[No text on this page/);
  assert.equal(read(H.build(H.simple(["0 0 1 1 re f"]))).noText, 1);
});

test("inline pictures are skipped, whatever their data holds", T, () => {
  const t = one("BT /F1 10 Tf 72 700 Td (before) Tj ET q 10 0 0 10 0 0 cm BI /W 2 /H 2 /CS /G /BPC 8 ID (not text) Tj BT ET EI Q BT /F1 10 Tf 72 650 Td (after) Tj ET");
  assert.deepEqual(lines(t).slice(1), ["before", "after"]);
});

test("the text drawing commands are all it runs: a file cannot make it do more", T, () => {
  const t = one("/F1 10 Tf BT 72 700 Td (visible) Tj ET /Pattern cs /P1 scn 5 w [3] 0 d 0 0 m 1 1 l S /Fx gs");
  assert.equal(t, "## Page 1\nvisible");
});

// ---------------------------------------------------------------- fonts

const FONTS = (objs, fontDict) => Object.assign(objs, { 3: fontDict });
const withFont = (fontDict, content, extra) => {
  const objs = FONTS(H.simple([content]), fontDict);
  if (extra) Object.assign(objs, extra);
  return text(H.build(objs));
};

test("WinAnsi, MacRoman and Standard codes become the right characters", T, () => {
  const win = withFont("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>", "BT /F1 10 Tf 72 700 Td <E9809397> Tj ET");
  assert.equal(win, "## Page 1\né€“—");
  const mac = withFont("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /MacRomanEncoding >>", "BT /F1 10 Tf 72 700 Td <8E D0 CA 9A> Tj ET");
  assert.equal(mac.split("\n")[1].replace(/\s/g, ""), "é–ö", "e acute, en dash, o diaeresis (the code CA is a space)");
  const std = withFont("<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>", "BT /F1 10 Tf 72 700 Td <27 AE B1> Tj ET");
  assert.equal(std, "## Page 1\n’ﬁ–".replace("ﬁ", "fi"));
});

test("a /Differences list renames codes, by glyph name, uniXXXX and ligature names", T, () => {
  const f = "<< /Type /Font /Subtype /Type1 /BaseFont /X /Encoding << /Type /Encoding /Differences [1 /alpha /beta /uni03B3 /f_i /fi /a.sc 65 /Omega /g99] >> >>";
  assert.equal(withFont(f, "BT /F1 10 Tf 72 700 Td <01 02 03 04 05 06 41> Tj ET"), "## Page 1\nαβγfifiaΩ");
});

test("a code the font cannot give is counted: a page of them says the font cannot be read", T, () => {
  const f = "<< /Type /Font /Subtype /Type1 /BaseFont /X /Encoding << /Differences [1 /g12 /g13 /g14] >> >>";
  const t = withFont(f, "BT /F1 10 Tf 72 700 Td <010203010203> Tj ET");
  assert.match(t, /^## Page 1\n\[The text of this page uses a font that cannot be decoded\.\]$/);
});

const CMAP = [
  "/CIDInit /ProcSet findresource begin 12 dict begin begincmap",
  "1 begincodespacerange <0000> <FFFF> endcodespacerange",
  "2 beginbfchar <0001> <0048> <0002> <D83DDE00> endbfchar",
  "2 beginbfrange <0003> <0005> <0065> <0010> <0011> [<0069> <00660069>] endbfrange",
  "endcmap end end",
].join("\n");

test("a ToUnicode map is used before the encoding: single characters, ranges, arrays, several characters", T, () => {
  const f = "<< /Type /Font /Subtype /TrueType /BaseFont /X /Encoding /WinAnsiEncoding /ToUnicode 20 0 R >>";
  const t = withFont(f, "BT /F1 10 Tf 72 700 Td <41> Tj ET", { 20: H.stream("", "1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <41> <005A> endbfchar 1 beginbfrange <42> <44> <0061> endbfrange")});
  assert.equal(t, "## Page 1\nZ");
  const f2 = "<< /Type /Font /Subtype /TrueType /BaseFont /X /ToUnicode 20 0 R >>";
  const t2 = withFont(f2, "BT /F1 10 Tf 72 700 Td <424344> Tj ET", { 20: H.stream("", "1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfrange <42> <44> <0061> endbfrange") });
  assert.equal(t2, "## Page 1\nabc");
});

test("a CID font reads two bytes a character through its ToUnicode map, and spaces come from the widths", T, () => {
  const f = "<< /Type /Font /Subtype /Type0 /BaseFont /X /Encoding /Identity-H /DescendantFonts [21 0 R] /ToUnicode 20 0 R >>";
  const d = "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /X /DW 500 /W [3 [1000]] /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> >>";
  const t = withFont(f, "BT /F1 10 Tf 72 700 Td <0001000300040005> Tj 30 0 Td <0010 0011> Tj ET", { 20: H.stream("", CMAP), 21: d });
  // H e f g (e is 1000 wide), then a move to 30 from the line start: a space, then "i" and "fi".
  assert.equal(t, "## Page 1\nHefg ifi");
});

test("a CID font with no ToUnicode map cannot be decoded: it is counted, not guessed", T, () => {
  const f = "<< /Type /Font /Subtype /Type0 /BaseFont /X /Encoding /Identity-H /DescendantFonts [21 0 R] >>";
  const d = "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /X /DW 1000 >>";
  assert.equal(withFont(f, "BT /F1 10 Tf 72 700 Td <00410042> Tj ET", { 21: d }), "## Page 1\n[The text of this page uses a font that cannot be decoded.]");
  // Mostly unreadable: the readable text stays and the page says it is incomplete.
  const tu = H.stream("", "1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfchar <0041> <0041> endbfchar");
  const mixed = withFont(f.replace("/DescendantFonts", "/ToUnicode 20 0 R /DescendantFonts"), "BT /F1 10 Tf 72 700 Td <0041 0042 0043> Tj ET", { 20: tu, 21: d });
  assert.equal(mixed, "## Page 1\n[Most of this page uses a font that cannot be decoded, so the text below is incomplete.]\nA");
});

test("an embedded CMap's code lengths are used (one byte and two bytes mixed)", T, () => {
  const enc = H.stream("", "1 begincodespacerange <00> <7F> endcodespacerange 1 begincodespacerange <8000> <FFFF> endcodespacerange");
  const f = "<< /Type /Font /Subtype /Type0 /BaseFont /X /Encoding 22 0 R /DescendantFonts [21 0 R] /ToUnicode 20 0 R >>";
  const tu = H.stream("", "1 begincodespacerange <00> <7F> endcodespacerange 1 begincodespacerange <8000> <FFFF> endcodespacerange 2 beginbfchar <41> <0041> <8001> <00E9> endbfchar");
  const d = "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /X /DW 500 >>";
  assert.equal(withFont(f, "BT /F1 10 Tf 72 700 Td <41 8001 41> Tj ET", { 20: tu, 21: d, 22: enc }), "## Page 1\nAéA");
});

test("a font that is damaged does not stop the page: its codes are read as Latin-1", T, () => {
  assert.equal(withFont("<< /Type /Font /Subtype /Type0 >>", "BT /F1 10 Tf 72 700 Td (ab) Tj ET"), "## Page 1\n[The text of this page uses a font that cannot be decoded.]");
  assert.equal(withFont("5", "BT /F1 10 Tf 72 700 Td (ab) Tj ET"), "## Page 1\n[No text on this page: it may be a picture or a scan.]");
});

test("ligature characters become letters, a soft hyphen a hyphen, control characters nothing", T, () => {
  const t = withFont("<< /Type /Font /Subtype /TrueType /BaseFont /X /ToUnicode 20 0 R >>", "BT /F1 10 Tf 72 700 Td <41424344> Tj ET", { 20: H.stream("", "1 begincodespacerange <00> <FF> endcodespacerange 4 beginbfchar <41> <FB01> <42> <FB03> <43> <00AD> <44> <0007> endbfchar") });
  assert.equal(t, "## Page 1\nfiffi-");
});

// ---------------------------------------------------------------- pages and forms

test("pages: all of them, or the ones asked for, with line numbers that match the text", T, () => {
  const file = H.build(H.simple(["BT /F1 10 Tf 72 700 Td (one) Tj ET", "BT /F1 10 Tf 72 700 Td (two) Tj 0 -12 Td (two b) Tj ET", "BT /F1 10 Tf 72 700 Td (three) Tj ET"]));
  const all = read(file);
  assert.equal(all.text, "## Page 1\none\n## Page 2\ntwo\ntwo b\n## Page 3\nthree");
  assert.deepEqual(all.pages.map((p) => [p.index, p.firstLine, p.lastLine]), [[1, 1, 2], [2, 3, 5], [3, 6, 7]]);
  assert.equal(all.pageCount, 3);
  const some = read(file, { pages: "3,1" });
  assert.equal(some.text, "## Page 3\nthree\n## Page 1\none");
  assert.equal(some.pageCount, 3, "pageCount is the document's");
  assert.equal(read(file, { pages: "2-" }).text, "## Page 2\ntwo\ntwo b\n## Page 3\nthree");
  assert.equal(read(file, { pages: "-2" }).text, "## Page 1\none\n## Page 2\ntwo\ntwo b");
  assert.equal(read(file, { pages: "2" }).text, "## Page 2\ntwo\ntwo b");
});

test("parsePages: what it takes and what it refuses, with messages for the model", T, () => {
  assert.equal(pdf.parsePages(undefined, 5), null);
  assert.equal(pdf.parsePages("", 5), null);
  assert.deepEqual(pdf.parsePages("1,3-4, 4 ;2", 5), [1, 3, 4, 2]);
  assert.deepEqual(pdf.parsePages("4-9", 5), [4, 5], "a range past the end is cut");
  assert.deepEqual(pdf.parsePages(" 2 - 3 ", 5), [2, 3]);
  assert.deepEqual(pdf.parsePages(3, 5), [3]);
  assert.throws(() => pdf.parsePages("6", 5), /has 5 pages; there is no page 6/);
  assert.throws(() => pdf.parsePages("7", 1), /has 1 page; there is no page 7/);
  assert.throws(() => pdf.parsePages("0", 5), /first page is 1/);
  assert.throws(() => pdf.parsePages("4-2", 5), /goes upward/);
  assert.throws(() => pdf.parsePages("abc", 5), /pages should look like 3, 3-5 or 2,4-6/);
  assert.throws(() => pdf.parsePages("-", 5), /pages should look like/);
  assert.throws(() => pdf.parsePages("1-2-3", 5), /pages should look like/);
});

test("a form (a reusable part of a page) is read where it is drawn, and one that draws itself ends", T, () => {
  const objs = H.simple(["BT /F1 10 Tf 72 700 Td (top) Tj ET q 1 0 0 1 0 -50 cm /Fm1 Do Q BT /F1 10 Tf 72 500 Td (bottom) Tj ET"]);
  objs[2] = "<< /Type /Pages /Kids [4 0 R] /Count 1 /Resources << /Font << /F1 3 0 R >> /XObject << /Fm1 30 0 R >> >> >>";
  objs[30] = H.stream("/Type /XObject /Subtype /Form /BBox [0 0 100 100] /Resources << /Font << /F1 3 0 R >> /XObject << /Fm1 30 0 R >> >>", "BT /F1 10 Tf 72 650 Td (inside) Tj ET /Fm1 Do");
  assert.deepEqual(lines(text(H.build(objs))).slice(1), ["top", "inside", "bottom"]);
});

test("the page's Contents may be several streams, and the Resources are inherited from the page tree", T, () => {
  const objs = H.simple(["x"]);
  objs[4] = "<< /Type /Page /Parent 2 0 R /Contents [5 0 R 6 0 R] >>";
  objs[5] = H.stream("", "BT /F1 10 Tf 72 700 Td (first) Tj");
  objs[6] = H.stream("", "0 -12 Td (half) Tj ET");
  assert.equal(text(H.build(objs)), "## Page 1\nfirst\nhalf");
});

test("a page tree two levels deep is walked in order, and a Kids loop does not hang it", T, () => {
  const objs = H.simple(["BT /F1 10 Tf 72 700 Td (A) Tj ET", "BT /F1 10 Tf 72 700 Td (B) Tj ET", "BT /F1 10 Tf 72 700 Td (C) Tj ET"]);
  objs[2] = "<< /Type /Pages /Kids [30 0 R 8 0 R] /Count 3 /Resources << /Font << /F1 3 0 R >> >> >>";
  objs[30] = "<< /Type /Pages /Parent 2 0 R /Kids [4 0 R 6 0 R 2 0 R 30 0 R] /Count 2 >>";
  assert.equal(text(H.build(objs)), "## Page 1\nA\n## Page 2\nB\n## Page 3\nC");
});

test("the title and author are read, in either of the PDF's two ways to write text", T, () => {
  const objs = H.simple(["BT /F1 10 Tf 72 700 Td (x) Tj ET"]);
  objs[20] = "<< /Title <FEFF00480069002000E9> /Author (Plain \\(name\\)) >>";
  const r = read(H.build(objs, "/Root 1 0 R /Info 20 0 R"));
  assert.deepEqual(r.info, { title: "Hi é", author: "Plain (name)" });
  assert.deepEqual(read(H.build(H.simple(["x"]))).info, { title: "", author: "" });
});

// ---------------------------------------------------------------- how the file is stored

const CONTENT = "BT /F1 12 Tf 72 700 Td (Stored differently) Tj 0 -14 Td (second line) Tj ET";
const EXPECT = "## Page 1\nStored differently\nsecond line";

test("compressed streams, and a compressed file with the cross-reference as a stream", T, () => {
  assert.equal(text(H.build(H.simple([CONTENT], { deflate: true }))), EXPECT);
  assert.equal(text(H.buildModern(H.simple([CONTENT], { deflate: true }))), EXPECT);
  assert.equal(text(H.buildModern(H.simple([CONTENT]))), EXPECT);
});

test("a wrong startxref, a wrong table, or none at all: the file is scanned for its objects", T, () => {
  const file = H.build(H.simple([CONTENT], { deflate: true }));
  const s = file.toString("latin1");
  const wrongOffset = Buffer.from(s.replace(/startxref\n\d+/, "startxref\n12"), "latin1");
  assert.equal(text(wrongOffset), EXPECT);
  const noTrailer = Buffer.from(s.slice(0, s.indexOf("xref\n0 ")), "latin1");
  assert.equal(text(noTrailer), EXPECT, "truncated before the table, as a download that stopped");
  const shifted = Buffer.concat([Buffer.from("JUNK JUNK JUNK\n"), file]);
  assert.equal(text(shifted), EXPECT, "junk before the header moves every offset");
  const modern = H.buildModern(H.simple([CONTENT], { deflate: true }));
  const cut = Buffer.from(modern.toString("latin1").replace(/startxref\n\d+/, "startxref\n3"), "latin1");
  assert.equal(text(cut), EXPECT, "the cross-reference stream and the object streams are found by the scan");
});

test("an updated file: the newer object wins and a table that points back is followed", T, () => {
  const first = H.build(H.simple(["BT /F1 12 Tf 72 700 Td (old text) Tj ET"]));
  const s = first.toString("latin1");
  const prev = Number(/startxref\n(\d+)/.exec(s)[1]);
  const newStream = H.stream("", "BT /F1 12 Tf 72 700 Td (new text) Tj ET");
  const base = Buffer.concat([first, Buffer.from("5 0 obj\n"), newStream, Buffer.from("\nendobj\n")]);
  const at = first.length;
  const tail = "xref\n0 1\n0000000000 65535 f \n5 1\n" + String(at).padStart(10, "0") + " 00000 n \ntrailer\n<< /Size 6 /Root 1 0 R /Prev " + prev + " >>\nstartxref\n" + (base.length) + "\n%%EOF\n";
  assert.equal(text(Buffer.concat([base, Buffer.from(tail)])), "## Page 1\nnew text");
});

test("the filters: ASCIIHex, ASCII85, RunLength, LZW and the predictors", T, () => {
  assert.equal(internals.asciiHex(Buffer.from("48 65 6C6c 6F7>")).toString("latin1"), "Hello\x70");
  assert.equal(internals.ascii85(Buffer.from("87cURD]i,\"Ebo80~>")).toString("latin1"), "Hello World!");
  assert.deepEqual([...internals.ascii85(Buffer.from("z~>"))], [0, 0, 0, 0]);
  assert.deepEqual([...internals.runLength(Buffer.from([2, 65, 66, 67, 254, 68, 128, 99]))], [65, 66, 67, 68, 68, 68]);
  // The example in the PDF specification: 45 45 45 45 45 65 45 45 45 66.
  assert.deepEqual([...internals.lzw(Buffer.from([0x80, 0x0B, 0x60, 0x50, 0x22, 0x0C, 0x0C, 0x85, 0x01]), true)], [45, 45, 45, 45, 45, 65, 45, 45, 45, 66]);
  // PNG Sub and Up and Paeth, and the TIFF predictor.
  assert.deepEqual([...internals.unpredict(Buffer.from([1, 5, 1, 1, 2, 1, 1, 1]), 11, 1, 8, 3)], [5, 6, 7, 6, 7, 8]);
  assert.deepEqual([...internals.unpredict(Buffer.from([4, 1, 2, 3]), 12, 1, 8, 3)], [1, 3, 6]);
  assert.deepEqual([...internals.unpredict(Buffer.from([1, 1, 1, 1]), 2, 1, 8, 4)], [1, 2, 3, 4]);
  assert.deepEqual([...internals.unpredict(Buffer.from([9, 9]), 1, 1, 8, 2)], [9, 9], "no predictor");
});

test("a content stream with filters in a row, and one that was cut short, still gives its text", T, () => {
  const z = zlib.deflateSync(Buffer.from(CONTENT));
  const hexed = Buffer.from(z.toString("hex") + ">");
  const objs = H.simple(["x"]);
  objs[5] = H.stream("/Filter [/ASCIIHexDecode /FlateDecode]", hexed);
  assert.equal(text(H.build(objs)), EXPECT);
  const cut = zlib.deflateSync(Buffer.from("BT /F1 12 Tf 72 700 Td (first line) Tj 0 -14 Td (second line) Tj ET"));
  objs[5] = H.stream("/Filter /FlateDecode", cut.subarray(0, cut.length - 6));
  assert.match(text(H.build(objs)), /^## Page 1\nfirst line\nsecond line/);
});

test("a stream with a wrong /Length is cut at endstream", T, () => {
  const objs = H.simple(["x"]);
  objs[5] = Buffer.from("<< /Length 3 >>\nstream\n" + CONTENT + "\nendstream");
  assert.equal(text(H.build(objs)), EXPECT);
  objs[5] = Buffer.from("<< /Length 9999 >>\r\nstream\r\n" + CONTENT + "\r\nendstream");
  assert.equal(text(H.build(objs)), EXPECT);
});

// ---------------------------------------------------------------- encryption

for (const kind of ["rc4-40", "rc4-128", "aes-128", "aes-256", "aes-256-r5"]) {
  test("an encrypted PDF (" + kind + ", empty user password) is read, strings and streams", T, () => {
    const enc = H.makeEnc(kind);
    const objs = H.simple([CONTENT], { enc });
    objs[20] = "<< /Title " + H.hex(enc.str("Secret Title", 20)) + " >>";
    objs[21] = enc.dict;
    const r = read(H.build(objs, "/Root 1 0 R /Info 20 0 R /Encrypt 21 0 R " + enc.idStr));
    assert.equal(r.text, EXPECT);
    assert.equal(r.encrypted, true);
    assert.equal(r.info.title, "Secret Title");
  });
  test("the same file whose password check fails says it needs a password (" + kind + ")", T, () => {
    const enc = H.makeEnc(kind, { wrongPassword: true });
    const objs = H.simple([CONTENT], { enc });
    objs[21] = enc.dict;
    assert.throws(() => read(H.build(objs, "/Root 1 0 R /Encrypt 21 0 R " + enc.idStr)), /needs a password/);
  });
}

test("encryption with the cross-reference as a stream, and found again after the file is scanned", T, () => {
  const enc = H.makeEnc("aes-128");
  const objs = H.simple([CONTENT], { enc });
  objs[21] = enc.dict;
  const modern = H.buildModern(objs, "/Encrypt 21 0 R " + enc.idStr, { enc, direct: [21] });
  assert.equal(text(modern), EXPECT);
  const scanned = Buffer.from(modern.toString("latin1").replace(/startxref\n\d+/, "startxref\n3"), "latin1");
  assert.equal(text(scanned), EXPECT);
});

test("a security handler or encryption version this does not know is refused plainly", T, () => {
  const objs = H.simple([CONTENT]);
  objs[21] = "<< /Filter /Adobe.PubSec /V 1 /R 2 >>";
  assert.throws(() => read(H.build(objs, "/Root 1 0 R /Encrypt 21 0 R")), /security handler that is not supported/);
  objs[21] = "<< /Filter /Standard /V 7 /R 9 /O <00> /U <00> /P 0 >>";
  assert.throws(() => read(H.build(objs, "/Root 1 0 R /Encrypt 21 0 R")), /encryption that is not supported/);
});

// ---------------------------------------------------------------- what it refuses, and limits

test("files that are not PDFs, or are too damaged, are refused with a message", T, () => {
  assert.equal(pdf.isPdf(Buffer.from("%PDF-1.4\n")), true);
  assert.equal(pdf.isPdf(Buffer.from("PK\x03\x04 a zip")), false);
  assert.equal(pdf.isPdf(Buffer.concat([Buffer.alloc(900), Buffer.from("%PDF-1.4")])), true, "a header after some junk, which readers accept");
  for (const bad of [Buffer.alloc(0), Buffer.from("hello"), Buffer.from("PK\x03\x04 a zip file")]) assert.throws(() => read(bad), /not a PDF file/);
  assert.throws(() => read(Buffer.from("%PDF-1.4\nnothing else here\n")), pdf.PdfError);
  assert.throws(() => read(Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n")), /damaged: its page list cannot be found/);
});

test("a document whose page tree is missing is read from its page objects", T, () => {
  const objs = H.simple(["BT /F1 10 Tf 72 700 Td (found anyway) Tj ET"]);
  objs[1] = "<< /Type /Catalog /Pages 99 0 R >>";
  objs[4] = "<< /Type /Page /Parent 2 0 R /Contents 5 0 R /Resources << /Font << /F1 3 0 R >> >> >>";
  objs[99] = "<< /Type /Pages /Kids [] /Count 0 >>";
  assert.equal(text(H.build(objs)), "## Page 1\nfound anyway");
});

test("a page whose content cannot be read is marked, and the others are still read", T, () => {
  const objs = H.simple(["BT /F1 10 Tf 72 700 Td (good) Tj ET", "x"]);
  objs[7] = H.stream("/Filter /FlateDecode", Buffer.from("this is not zlib data at all"));
  const t = text(H.build(objs));
  assert.match(t, /^## Page 1\ngood\n## Page 2\n\[No text on this page/);
});

test("reading stops at the time limit and says where to go on", T, () => {
  const file = H.build(H.simple(["BT /F1 10 Tf 72 700 Td (a) Tj ET", "BT /F1 10 Tf 72 700 Td (b) Tj ET"]));
  const r = read(file, { runMs: -1 });
  assert.equal(r.text, "");
  assert.match(r.truncated.message, /Stopped before page 1 because reading took too long\. Ask for the rest with pages="1-"/);
  assert.equal(r.truncated.next, 1);
  assert.equal(read(file).truncated, null);
});

test("a stream that would inflate to far too much is refused, not allocated", T, () => {
  const bomb = zlib.deflateSync(Buffer.alloc(8 << 20, 32));
  const objs = H.simple(["x"]);
  objs[5] = H.stream("/Filter /FlateDecode", bomb);
  const saved = pdf.LIMITS.streamBytes;
  pdf.LIMITS.streamBytes = 1 << 20;
  try { assert.match(text(H.build(objs)), /could not be read: a stream is too large to read/); } finally { pdf.LIMITS.streamBytes = saved; }
});

test("a page that draws more than the operator limit is cut, with a note", T, () => {
  const saved = pdf.LIMITS.ops;
  pdf.LIMITS.ops = 50;
  try {
    const t = one("BT /F1 10 Tf 72 700 Td (first) Tj ET " + "q Q ".repeat(100) + "BT /F1 10 Tf 72 600 Td (never) Tj ET");
    assert.match(t, /first/);
    assert.doesNotMatch(t, /never/);
    assert.match(t, /the page is too large; the rest of the page is not shown/);
  } finally { pdf.LIMITS.ops = saved; }
});

// ---------------------------------------------------------------- hostile files (found in review)

const timed = (fn) => { const t0 = Date.now(); const v = fn(); return { v, ms: Date.now() - t0 }; };
const HOSTILE = { timeout: 60000 };

test("a run of digits is a number or not in linear time, not a pattern that backtracks", HOSTILE, () => {
  const { v, ms } = timed(() => text(H.build(H.simple(["BT /F1 12 Tf 72 700 Td (before) Tj ET " + "1".repeat(300000) + "x BT /F1 12 Tf 72 600 Td (after) Tj ET"]))));
  assert.match(v, /before/);
  assert.match(v, /after/);
  assert.ok(ms < 3000, ms + " ms");
  assert.equal(pdf.internals.parseNum("12.5"), 12.5);
  assert.equal(pdf.internals.parseNum("-.5"), -0.5);
  assert.equal(pdf.internals.parseNum("+-3"), -3);
  assert.equal(pdf.internals.parseNum("5."), 5);
  for (const no of ["", ".", "-", "1.2.3", "12a", "--", "1e5", "x"]) assert.equal(pdf.internals.parseNum(no), null, JSON.stringify(no));
});

test("a file cut anywhere is read or refused with a PdfError, never with another error", HOSTILE, () => {
  const file = H.build(H.simple(["BT /F1 12 Tf 72 700 Td (page one) Tj ET", "BT /F1 12 Tf 72 700 Td (page two) Tj ET"]));
  const other = [];
  let readable = 0;
  for (let n = 0; n < file.length; n++) {
    try { read(file.subarray(0, n)); readable++; } catch (e) { if (!(e instanceof pdf.PdfError)) other.push(n + ": " + e.message); }
  }
  assert.deepEqual(other.slice(0, 5), []);
  assert.ok(readable > file.length / 2, "most cuts still leave the text readable: " + readable + " of " + file.length);
  // cut right after the dictionary of the last page, with page one whole
  const cut = file.subarray(0, file.indexOf("/Contents 7 0 R") + 10);
  assert.match(text(cut), /page one/);
});

test("a cross-reference stream with widths or counts that cannot be real is not trusted, and the file is rebuilt", HOSTILE, () => {
  const good = H.build(H.simple(["BT /F1 12 Tf 72 700 Td (still here) Tj ET"]));
  for (const dict of ["/W [0 0 0] /Index [0 100000000000]", "/W [1000000000000000 -999999999999999 0] /Index [0 3]", "/W [1 1 1] /Index [0 100000000000000]", "/W [9 9 9] /Index [0 3]"]) {
    const at = good.length;
    const bad = Buffer.concat([good, Buffer.from("\n9 0 obj\n<< /Type /XRef " + dict + " /Size 10 /Root 1 0 R /Length 4 >>\nstream\nabcd\nendstream\nendobj\nstartxref\n" + (at + 1) + "\n%%EOF\n")]);
    const { v, ms } = timed(() => text(bad));
    assert.equal(v, "## Page 1\nstill here", dict);
    assert.ok(ms < 2000, dict + ": " + ms + " ms");
  }
});

test("LZW stops adding to its table at 4096 entries, so a stream that goes on cannot grow it", HOSTILE, () => {
  // Codes 65, 258, 259, ...: each one is the entry about to be made, so the strings grow by a letter each time.
  const codes = [65];
  for (let c = 258; c <= 4095; c++) codes.push(c);
  for (let i = 0; i < 5000; i++) codes.push(4095);
  const bytes = [];
  let acc = 0, bits = 0, next = 258, width = 9, first = true;
  for (const code of codes) {
    acc = (acc << width) | code; bits += width;
    while (bits >= 8) { bytes.push((acc >> (bits - 8)) & 255); bits -= 8; }
    acc &= (1 << bits) - 1;
    if (!first && next < 4096) next++;
    first = false;
    const n = next + 1;
    width = n >= 2048 ? 12 : n >= 1024 ? 11 : n >= 512 ? 10 : 9;
  }
  if (bits) bytes.push((acc << (8 - bits)) & 255);
  const { v, ms } = timed(() => internals.lzw(Buffer.from(bytes), true));
  let want = 1;
  for (let j = 0; j <= 4095 - 258; j++) want += j + 2;
  want += 5000 * (4095 - 258 + 2);
  assert.equal(v.length, want);
  assert.ok(v.every((x) => x === 65));
  assert.ok(ms < 5000, ms + " ms");
  assert.deepEqual([...internals.lzw(Buffer.from([0x80, 0x0B, 0x60, 0x50, 0x22, 0x0C, 0x0C, 0x85, 0x01]), true)].slice(0, 7), [45, 45, 45, 45, 45, 65, 45], "the example of the PDF specification");
});

test("run-length and ASCII85 output is limited to what a stream may be, however small the input", HOSTILE, () => {
  const saved = pdf.LIMITS.streamBytes;
  pdf.LIMITS.streamBytes = 4 << 20;
  try {
    const rl = Buffer.alloc(200000);
    for (let i = 0; i < rl.length; i += 2) { rl[i] = 129; rl[i + 1] = 32; } // each pair is 128 spaces: 12.8 MB
    assert.throws(() => internals.runLength(rl), /too large/);
    assert.throws(() => internals.ascii85(Buffer.from("z".repeat(2000000))), /too large/);
    assert.equal(internals.runLength(Buffer.from([2, 65, 66, 67, 254, 68, 128])).toString(), "ABCDDD");
    assert.equal(internals.ascii85(Buffer.from("87cURD]i,\"Ebo80~>")).toString(), "Hello World!");
  } finally { pdf.LIMITS.streamBytes = saved; }
});

test("a page's Contents that lists one stream many times reads it once; streams that are too much together refuse the page", HOSTILE, () => {
  const big = zlib.deflateSync(Buffer.concat([Buffer.from("BT /F1 10 Tf 72 700 Td (once) Tj ET "), Buffer.alloc(40 << 20, 32)]));
  const objs = H.simple(["x"]);
  objs[4] = "<< /Type /Page /Parent 2 0 R /Contents [" + "5 0 R ".repeat(60) + "] >>";
  objs[5] = H.stream("/Filter /FlateDecode", big);
  const { v, ms } = timed(() => text(H.build(objs)));
  assert.equal(v, "## Page 1\nonce");
  assert.ok(ms < 5000, ms + " ms");
  const saved = pdf.LIMITS.pageBytes;
  pdf.LIMITS.pageBytes = 50 << 20;
  try {
    const two = H.simple(["x"]);
    two[4] = "<< /Type /Page /Parent 2 0 R /Contents [5 0 R 6 0 R] >>";
    two[5] = H.stream("/Filter /FlateDecode", big);
    two[6] = H.stream("/Filter /FlateDecode", zlib.deflateSync(Buffer.alloc(30 << 20, 32)));
    assert.match(text(H.build(two)), /could not be read: the page is too large/);
  } finally { pdf.LIMITS.pageBytes = saved; }
});

test("the time limit is looked at inside a page too: a page that draws a heavy form again and again is cut where it is", HOSTILE, () => {
  const objs = H.simple(["BT /F1 10 Tf 72 700 Td (top) Tj ET " + "/Fm1 Do ".repeat(400)]);
  objs[2] = "<< /Type /Pages /Kids [4 0 R] /Count 1 /Resources << /Font << /F1 3 0 R >> /XObject << /Fm1 30 0 R >> >> >>";
  objs[30] = H.stream("/Type /XObject /Subtype /Form /BBox [0 0 100 100] /Filter /FlateDecode", zlib.deflateSync(Buffer.concat([Buffer.from("BT /F1 10 Tf 72 650 Td (inside) Tj ET "), Buffer.alloc(8 << 20, 32)])));
  const { v, ms } = timed(() => text(H.build(objs), { runMs: 300 }));
  assert.match(v, /^## Page 1\ntop\ninside/);
  assert.match(v, /\[reading took too long; the rest of the page is not shown\.\]/);
  assert.ok(ms < 6000, ms + " ms");
  assert.ok(pdf.LIMITS.runMs < 30000, "the default is below the 30 s the tool's worker is allowed");
});

test("a font with a huge list of widths, or a character map with a huge list of ranges, is read in bounded time", HOSTILE, () => {
  const f = "<< /Type /Font /Subtype /Type0 /BaseFont /X /Encoding /Identity-H /DescendantFonts [21 0 R] /ToUnicode 20 0 R >>";
  const d = "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /X /DW 500 /W [" + "0 65535 500 ".repeat(20000) + "] >>";
  let ranges = "";
  for (let i = 0; i < 30000; i++) ranges += "<" + (1000 + i * 1000).toString(16).padStart(8, "0").slice(-4) + "> <" + (1999 + i * 1000).toString(16).padStart(8, "0").slice(-4) + "> <0041>\n";
  const cmap = "1 begincodespacerange <0000> <FFFF> endcodespacerange\n" + "100 beginbfrange\n" + ranges.split("\n").slice(0, 100).join("\n") + "\nendbfrange";
  const content = "BT /F1 10 Tf 72 700 Td <" + "0001".repeat(20000) + "> Tj ET";
  const { v, ms } = timed(() => withFont(f, content, { 20: H.stream("", cmap), 21: d }));
  assert.match(v, /^## Page 1\n/);
  assert.ok(ms < 5000, ms + " ms");
  // many ranges: found by search, and the first one wins
  const cm = pdf.internals.parseCMap(Buffer.from("1 begincodespacerange <0000> <FFFF> endcodespacerange\n3 beginbfrange\n<1000> <1FFF> <0041>\n<3000> <3FFF> <0061>\n<2000> <2FFF> <0030>\nendbfrange"));
  assert.equal(cm.unicode(0x1001), "B");
  assert.equal(cm.unicode(0x2005), "5");
  assert.equal(cm.unicode(0x3002), "c");
  assert.equal(cm.unicode(0x4000), undefined);
});

test("a title that cannot be read does not lose the text", HOSTILE, () => {
  const objs = H.simple(["BT /F1 10 Tf 72 700 Td (kept) Tj ET"]);
  objs[20] = "[".repeat(200000);
  const r = read(H.build(objs, "/Root 1 0 R /Info 20 0 R"));
  assert.equal(r.text, "## Page 1\nkept");
  assert.deepEqual(r.info, { title: "", author: "" });
});

test("pages are checked for their form without counting them: 7- and 2,4- cost nothing", HOSTILE, () => {
  const { ms } = timed(() => { for (const s of ["7-", "2,4-", "1-100000000", "3", "3-5", "2,4-6", ".."]) { try { pdf.checkPages(s); } catch (e) { assert.ok(e instanceof pdf.PdfError, s); } } });
  assert.ok(ms < 100, ms + " ms");
  assert.throws(() => pdf.checkPages("x"), /pages should look like 3, 3-5 or 2,4-6/);
  assert.throws(() => pdf.checkPages("0"), /first page is 1/);
  assert.throws(() => pdf.checkPages("5-2"), /goes upward/);
  assert.doesNotThrow(() => pdf.checkPages(undefined));
  assert.deepEqual(pdf.parsePages("2-", 4), [2, 3, 4]);
  assert.deepEqual(pdf.parsePages("1-100000000", 3), [1, 2, 3]);
});

test("drawing operators do not count against the limit on a page's operators, text operators do", HOSTILE, () => {
  const saved = pdf.LIMITS.ops;
  pdf.LIMITS.ops = 100;
  try {
    assert.match(one("BT /F1 10 Tf 72 700 Td (before) Tj ET " + "0 0 m 1 1 l S ".repeat(5000) + "BT /F1 10 Tf 72 600 Td (after) Tj ET"), /after/);
    assert.match(one("BT /F1 10 Tf 72 700 Td (before) Tj ET " + "0 Tc ".repeat(500) + "BT /F1 10 Tf 72 600 Td (after) Tj ET"), /the page is too large/);
  } finally { pdf.LIMITS.ops = saved; }
});

// ---- the second review: what it found

const asPdfError = (fn, what) => { try { fn(); } catch (e) { assert.ok(e instanceof pdf.PdfError, what + ": " + (e && e.stack)); return e; } assert.fail(what + ": no error"); };

test("data nested thousands deep is refused with a PdfError, not a stack overflow", HOSTILE, () => {
  const deep = (open) => open.repeat(200000);
  for (const [n, body] of [[1, deep("[")], [2, deep("[")], [4, deep("<< /A ")], [3, deep("[")]]) {
    const objs = H.simple(["BT /F1 10 Tf 72 700 Td (x) Tj ET"]);
    objs[n] = body;
    let out = null;
    try { out = read(H.build(objs)); } catch (e) { assert.ok(e instanceof pdf.PdfError, "object " + n + ": " + e); }
    if (out) assert.match(out.text, /^## Page 1/);
  }
  asPdfError(() => read(H.build(Object.assign(H.simple(["x"]), { 1: "[".repeat(5000) }))), "a catalog 5000 deep");
  // stray ">" signs, one after the other, are not a way round it
  asPdfError(() => read(H.build(Object.assign(H.simple(["x"]), { 1: "<< /Pages 2 0 R /X " + "> ".repeat(100000) + " >>" }))), "100000 stray >");
  // ordinary nesting is fine
  assert.equal(text(H.build(Object.assign(H.simple(["BT /F1 10 Tf 72 700 Td (ok) Tj ET"]), { 6: "[[[[[[[[[[ 1 ]]]]]]]]]]" }))), "## Page 1\nok");
});

test("fonts that share one character map read it once, and a page of different ones is cut by the time limit", HOSTILE, () => {
  const spaces = (mb) => zlib.deflateSync(Buffer.alloc(mb << 20, 32));
  const make = (fonts, mb, shared) => {
    const objs = H.simple(["BT " + Array.from({ length: fonts }, (_, i) => "/G" + i + " 10 Tf 72 700 Td (x) Tj").join(" ") + " ET"]);
    let res = "";
    for (let i = 0; i < fonts; i++) {
      res += "/G" + i + " " + (100 + i) + " 0 R ";
      objs[100 + i] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode " + (shared ? 99 : 400 + i) + " 0 R >>";
      if (!shared) objs[400 + i] = H.stream("/Filter /FlateDecode", spaces(mb));
    }
    if (shared) objs[99] = H.stream("/Filter /FlateDecode", spaces(mb));
    objs[2] = "<< /Type /Pages /Kids [4 0 R] /Count 1 /Resources << /Font << " + res + ">> >> >>";
    return H.build(objs);
  };
  const shared = make(300, 40, true); // (built before the clock starts: compressing the files is not what is timed)
  const a = timed(() => text(shared));
  assert.match(a.v, /^## Page 1\n/);
  assert.ok(a.ms < 8000, "300 fonts, one 40 MB map: " + a.ms + " ms (it is read again for each font when it is not kept)");
  const apart = make(80, 30, false);
  const b = timed(() => text(apart, { runMs: 400 }));
  assert.match(b.v, /reading took too long/);
  assert.ok(b.ms < 6000, "80 different maps, 400 ms allowed: " + b.ms + " ms");
});

test("a character map lists a handful of code space ranges, not hundreds of thousands, and a long string of glyphs is not slowed by them", HOSTILE, () => {
  let spaces = "";
  for (let i = 0; i < 100000; i++) spaces += "<" + (0x8000 + (i % 30000)).toString(16).padStart(4, "0") + "> <" + (0x8001 + (i % 30000)).toString(16).padStart(4, "0") + ">\n";
  const cmap = "1 begincodespacerange\n" + spaces + "<0000> <FFFF>\nendcodespacerange";
  const cm = internals.parseCMap(Buffer.from(cmap));
  assert.equal(cm.space.length, pdf.LIMITS.codespace);
  const f = "<< /Type /Font /Subtype /Type0 /BaseFont /X /Encoding 20 0 R /DescendantFonts [21 0 R] >>";
  const d = "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /X /DW 500 >>";
  const { v, ms } = timed(() => withFont(f, "BT /F1 10 Tf 72 700 Td <" + "0041".repeat(20000) + "> Tj ET", { 20: H.stream("", cmap), 21: d }));
  assert.match(v, /^## Page 1/);
  assert.ok(ms < 4000, ms + " ms");
});

test("a file of one endless word, or of objects whose streams never end, is read in bounded time", HOSTILE, () => {
  const a = timed(() => asPdfError(() => read(Buffer.from("%PDF-1.4\n" + "trailer".repeat(100000))), "100000 trailer words"));
  assert.ok(a.ms < 4000, "trailer words: " + a.ms + " ms");
  const streams = (n) => { let s = "%PDF-1.4\n"; for (let i = 1; i <= n; i++) s += i + " 0 obj << >> stream\n"; return s; };
  const b = timed(() => asPdfError(() => read(Buffer.from(streams(80000))), "80000 streams without an end"));
  assert.ok(b.ms < 4000, "streams without an end: " + b.ms + " ms");
  // one "endstream" at the very end makes each of them look for it: the time limit has to stop that
  const c = timed(() => asPdfError(() => read(Buffer.from(streams(80000) + "endstream\n"), { runMs: 300 }), "80000 streams, one end"));
  assert.ok(c.ms < 5000, "streams with one end: " + c.ms + " ms");
});

test("the scan of a damaged file for its objects looks at the time as it goes", HOSTILE, () => {
  let s = "%PDF-1.4\n";
  for (let i = 1; i <= 1000; i++) s += i + " 0 obj << >> endobj\n";
  s += "trailer << /Root 1 0 R >>\n"; // a Root, so that no later search for one could be what looks at the time
  const file = Buffer.from(s);
  assert.match(asPdfError(() => read(file), "without a clock").message, /page list cannot be found/);
  // A clock that is 40 ms later each time it is asked, with 100 ms allowed: out of time during the scan.
  const real = Date.now;
  let asked = 0;
  const base = real();
  try {
    Date.now = () => base + 40 * asked++;
    assert.match(asPdfError(() => read(file, { runMs: 100 }), "out of time").message, /reading took too long/);
  } finally { Date.now = real; }
});

test("the object streams of a file may hold only so much once decoded", HOSTILE, () => {
  const objs = H.simple(["BT /F1 10 Tf 72 700 Td (x) Tj ET"]);
  const file = H.buildModern(objs);
  assert.match(text(file), /x/);
  const saved = pdf.LIMITS.objStmBytes;
  pdf.LIMITS.objStmBytes = 20;
  try { assert.match(asPdfError(() => read(file), "an object stream over the limit").message, /object streams of this PDF are too large/); } finally { pdf.LIMITS.objStmBytes = saved; }
});

test("a string of a file has a size limit, in text and in hexadecimal", HOSTILE, () => {
  const saved = pdf.LIMITS.strBytes;
  pdf.LIMITS.strBytes = 1000;
  try {
    assert.match(one("BT /F1 10 Tf 72 700 Td (" + "a".repeat(2000) + ") Tj ET"), /A string in this PDF is too large/);
    assert.match(one("BT /F1 10 Tf 72 700 Td <" + "41".repeat(2000) + "> Tj ET"), /A string in this PDF is too large/);
    assert.match(one("BT /F1 10 Tf 72 700 Td (" + "a".repeat(900) + ") Tj ET"), /aaaa/);
  } finally { pdf.LIMITS.strBytes = saved; }
});

test("a page stopped before its first text says so, and is not called a scan", HOSTILE, () => {
  const saved = pdf.LIMITS.ops;
  pdf.LIMITS.ops = 50;
  try {
    const r = read(H.build(H.simple(["0 Tc ".repeat(100) + "BT /F1 10 Tf 72 700 Td (late) Tj ET"])));
    assert.match(r.text, /\[the page is too large before any text of this page was found\.\]/);
    assert.doesNotMatch(r.text, /picture or a scan/);
    assert.equal(r.noText, 0);
  } finally { pdf.LIMITS.ops = saved; }
  const scan = read(H.build(H.simple(["0 0 m 1 1 l S"])));
  assert.match(scan.text, /picture or a scan/);
  assert.equal(scan.noText, 1);
});

test("pages of nothing but blanks or separators are refused, not read as no pages", HOSTILE, () => {
  for (const s of [" ", ",", " , ;"]) {
    assert.throws(() => pdf.checkPages(s), /pages should look like/, JSON.stringify(s));
    assert.throws(() => read(H.build(H.simple(["x"])), { pages: s }), /pages should look like/, JSON.stringify(s));
  }
  assert.equal(read(H.build(H.simple(["x"])), { pages: "" }).pageCount, 1, "an empty text still means all of them");
});

test("character maps: the limits on ranges hold, the search is fast, and a long map gives the time check its turns", HOSTILE, () => {
  let ranges = "";
  for (let i = 0; i < 25000; i++) ranges += "<" + (i * 1000).toString(16).padStart(8, "0") + "> <" + (i * 1000 + 600).toString(16).padStart(8, "0") + "> <0041>\n";
  const cm = internals.parseCMap(Buffer.from("1 begincodespacerange <00000000> <FFFFFFFF> endcodespacerange\n25000 beginbfrange\n" + ranges + "endbfrange"));
  assert.equal(cm.ranges.length, pdf.LIMITS.cmapRanges, "ranges beyond the limit are left out");
  assert.equal(cm.unicode(1000 + 5), "F");
  assert.equal(cm.unicode(19999 * 1000 + 3), "D", "a range near the end of the list is found");
  const t0 = Date.now();
  let hits = 0;
  for (let i = 0; i < 200000; i++) if (cm.unicode((i * 7919) % 20000000) !== undefined) hits++;
  assert.ok(hits > 0);
  assert.ok(Date.now() - t0 < 2500, "200000 look-ups took " + (Date.now() - t0) + " ms: found by search, not by walking the list");
  let ticks = 0;
  internals.parseCMap(Buffer.from("1 begincodespacerange <00> <FF> endcodespacerange\n" + "<41> ".repeat(20000)), () => { ticks++; });
  assert.ok(ticks >= 4, "the time check was called " + ticks + " times while a long map was read");
});

test("a form drawn from a page looks at the time before it is read", HOSTILE, () => {
  const objs = H.simple(["BT /F1 10 Tf 72 700 Td (top) Tj ET /Fm1 Do BT /F1 10 Tf 72 600 Td (bottom) Tj ET"]);
  objs[2] = "<< /Type /Pages /Kids [4 0 R] /Count 1 /Resources << /Font << /F1 3 0 R >> /XObject << /Fm1 30 0 R >> >> >>";
  objs[30] = H.stream("/Type /XObject /Subtype /Form /BBox [0 0 100 100]", "BT /F1 10 Tf 72 650 Td (inside) Tj ET");
  const file = H.build(objs);
  assert.equal(text(file), "## Page 1\ntop\ninside\nbottom");
  // A clock that is 40 ms later each time it is asked: the time is up at the form, and nowhere sooner.
  const real = Date.now;
  let asked = 0;
  const base = real();
  try {
    Date.now = () => base + 40 * asked++;
    const cut = read(file, { runMs: 100 });
    assert.match(cut.text, /^## Page 1\ntop\n\[reading took too long; the rest of the page is not shown\.\]/);
    assert.doesNotMatch(cut.text, /inside/);
  } finally { Date.now = real; }
});

test("glyph names: the standard ones, uniXXXX, uXXXX, ligatures with parts, suffixes, and unknown names", T, () => {
  const g = internals.glyphToUnicode;
  assert.equal(g("A"), "A");
  assert.equal(g("eacute"), "é");
  assert.equal(g("endash"), "–");
  assert.equal(g("uni00410042"), "AB");
  assert.equal(g("u1F600"), "😀");
  assert.equal(g("f_f_i"), "ffi");
  assert.equal(g("a.sc"), "a");
  assert.equal(g("g99"), "");
  assert.equal(g(".notdef"), "");
  assert.equal(g(""), "");
  assert.equal(g("u110000"), "", "past the last code point");
});
