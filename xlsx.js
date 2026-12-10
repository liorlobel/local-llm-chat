"use strict";
// Excel workbooks (.xlsx) for the file tools. Plain Node, no dependencies, tested without
// Electron (test/xlsx.test.js) and checked against the real Excel (files it writes are opened
// by Excel; what it reads is compared with what Excel itself reports).
//  - readXlsx(buf, opts): the cells of a workbook as text lines for the model. Never allocates
//    by the size a sheet claims: a workbook with cells at A1 and XFD1048576 costs two cells.
//  - buildXlsx(input): a workbook from the text format (parseSheetsText) or its structure.
//  - Errors are XlsxError, and their messages are written for the model.
//
// How a cell is shown when reading (the model sees these lines, so the rules are plain):
//  - Text as it is. A line break inside a cell shows as the two characters \n and a tab as \t,
//    a carriage return is dropped, so one row is always one line. Phonetic runs are ignored.
//  - A number as Excel's General does: a whole number exactly, any other with at most 15
//    significant digits and no floating-point noise (0.1+0.2 shows 0.3), and a very small or
//    large one as 1.2345E-05. A percent, currency or thousands format shows the raw number.
//  - TRUE / FALSE; an error as stored (#DIV/0!); a t="d" date as the file has it.
//  - A number in a date or time format shows as ISO text: 2026-01-15, 2026-01-15T08:26:51,
//    08:26:51 for a time of day. The number format decides which parts show, as in Excel (a
//    time-only format shows no day, a date-only format no time). Seconds carry a fraction only
//    when the value has one. Serial 60 is the day Excel invented, 1900-02-29; dates before
//    it shift by one; date1904 workbooks are honoured. An elapsed format shows the total, as
//    in Excel: [h]:mm:ss hours that may pass 24, [mm]:ss minutes, [ss] seconds. A value that
//    cannot be a date (negative, past 9999-12-31, or 0 in a date-only format) shows as the
//    number; 0.5 in a date-and-time format shows just the time, 12:00:00.
//  - A formula shows its saved result. A formula the file holds no result for shows as =formula.
//  - Hidden rows and columns are shown, with a note saying how many there are. Comments,
//    hyperlinks, pictures, charts, pivot tables, tables, conditional formats and validation
//    are not read; a note says when a sheet has charts, pictures or comments.
// The used range of a sheet is the box around the cells that hold something (a value, a
// formula or text), counted from the cells themselves, not from the file's <dimension> tag.
//
// Writing: one sheet per `## name` section (a `# name` line too, unless it holds a comma or a
// tab: that is a row), rows from CSV or tab-separated lines, typed by fixed rules (see
// parseSheetsText). A formula in a CSV sheet may hold commas: =SUM(A1,B1). Formulas that could
// contact another computer (a web address, an online service) or run a program when the file is
// opened are refused, and so are formulas Excel could not read (unbalanced parentheses, a
// trailing operator, ; between arguments). A formula that can spill (UNIQUE, SORT, FILTER ...)
// is written as a dynamic array formula, so Excel shows all its values.

const { readZip, writeZip, isZip, ZipError } = require("./zip");
const X = require("./xml");

class XlsxError extends Error {}

const MAX_ROW = 1048576;
const MAX_COL = 16384;

const LIMITS = {
  // what buildXlsx writes
  sheets: 100,
  rows: 100000,           // rows per sheet; also the default cap of readXlsx
  cols: 256,              // columns per sheet; also the default cap of readXlsx
  cells: 1000000,         // cells in a workbook that is written; cells one read call returns
  cellChars: 32767,       // characters in a cell
  nameChars: 31,
  formulaChars: 8192,
  // what readXlsx looks at
  scanCells: 2000000,     // cells looked at in one sheet
  scanTotal: 6000000,     // cells looked at in the sheets that are not asked for (used range only)
  scanTokens: 25000000,   // XML tokens looked at in one sheet
  listSheets: 1000,       // sheets listed
  sharedStrings: 5000000, // entries of the shared string table that are walked
  extras: 2000000,        // XML tokens looked at in a drawing or comments part
};

const OLE2 = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

// ---------- columns, cells, ranges ----------

function colName(n) {
  if (!Number.isInteger(n) || n < 1 || n > MAX_COL) {
    throw new XlsxError("Column number " + String(n) + " does not exist: columns run from 1 (A) to 16384 (XFD).");
  }
  let s = "";
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = (n - 1 - m) / 26;
  }
  return s;
}

function colIndex(name) {
  if (typeof name !== "string" || !/^[A-Za-z]{1,3}$/.test(name)) {
    throw new XlsxError("\"" + String(name) + "\" is not a column name: columns run from A to XFD.");
  }
  const n = rawCol(name);
  if (n > MAX_COL) throw new XlsxError("Column " + name.toUpperCase() + " does not exist: columns run from A to XFD.");
  return n;
}

function rawCol(letters) {
  let n = 0;
  for (let i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) & 31);
  return n;
}

// The column names are looked up a great deal when a sheet is written.
const colNames = [];
const colOf = (c) => colNames[c] || (colNames[c] = colName(c));

// "B3" as row and column in pr and pc; false when s is not a cell reference. Used on every
// cell of a big sheet, so no regular expression and no allocation.
let pr = 0;
let pc = 0;
function parseA1(s) {
  const n = s.length;
  let i = 0;
  let c = 0;
  let ch = 0;
  while (i < n) {
    ch = s.charCodeAt(i);
    if (ch === 36 && i === 0) { i++; continue; } // a leading $
    if (!((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122))) break;
    c = c * 26 + (ch & 31);
    if (++i > 4) return false;
  }
  if (c < 1 || c > MAX_COL) return false;
  if (s.charCodeAt(i) === 36) i++;
  let r = 0;
  const d0 = i;
  while (i < n) {
    ch = s.charCodeAt(i);
    if (ch < 48 || ch > 57) return false;
    r = r * 10 + (ch - 48);
    if (++i - d0 > 7) return false;
  }
  if (i === d0 || r < 1 || r > MAX_ROW) return false;
  pr = r;
  pc = c;
  return true;
}

// "A1:C3" or "B2" as { r1, c1, r2, c2 }, or null.
function parseBox(text) {
  const p = text.split(":");
  if (p.length > 2 || !parseA1(p[0])) return null;
  const r1 = pr;
  const c1 = pc;
  if (p.length === 1) return { r1, c1, r2: r1, c2: c1 };
  if (!parseA1(p[1])) return null;
  return { r1: Math.min(r1, pr), c1: Math.min(c1, pc), r2: Math.max(r1, pr), c2: Math.max(c1, pc) };
}

const cellName = (r, c) => colOf(c) + r;
const rangeName = (r1, c1, r2, c2) => (r1 === r2 && c1 === c2 ? cellName(r1, c1) : cellName(r1, c1) + ":" + cellName(r2, c2));

// A range as { r1, c1, r2, c2 }. A side that is left open is 0 (before the start) or
// Infinity (to the end): "A:C" is every row of A..C, "2:10" every column of rows 2..10, "C5:"
// everything from C5 on. "B3" is one cell.
function parseRange(text) {
  const bad = () => new XlsxError("Cannot understand the range \"" + String(text).slice(0, 60) + "\". Write it like A1:D20, B3, A:C or 2:10.");
  if (typeof text !== "string") throw bad();
  const s = text.trim().replace(/\$/g, "");
  if (s === "" || s === ":") throw bad();
  const part = (p) => {
    if (p === "") return {};
    let m = /^([A-Za-z]{1,3})([0-9]{1,7})$/.exec(p);
    let o;
    if (m) o = { c: rawCol(m[1]), r: Number(m[2]) };
    else if ((m = /^[A-Za-z]{1,3}$/.exec(p))) o = { c: rawCol(p) };
    else if (/^[0-9]{1,7}$/.test(p)) o = { r: Number(p) };
    else throw bad();
    if ((o.c !== undefined && (o.c < 1 || o.c > MAX_COL)) || (o.r !== undefined && (o.r < 1 || o.r > MAX_ROW))) {
      throw new XlsxError("The range \"" + text.slice(0, 60) + "\" is outside the sheet: rows run to 1048576 and columns to XFD.");
    }
    return o;
  };
  const k = s.indexOf(":");
  if (k >= 0 && s.indexOf(":", k + 1) >= 0) throw bad();
  let out;
  if (k < 0) {
    const a = part(s);
    out = { r1: a.r === undefined ? 0 : a.r, c1: a.c === undefined ? 0 : a.c, r2: a.r === undefined ? Infinity : a.r, c2: a.c === undefined ? Infinity : a.c };
  } else {
    const a = part(s.slice(0, k));
    const b = part(s.slice(k + 1));
    out = { r1: a.r || 0, c1: a.c || 0, r2: b.r || Infinity, c2: b.c || Infinity };
  }
  if (out.r1 > 0 && out.r2 < Infinity && out.r1 > out.r2) [out.r1, out.r2] = [out.r2, out.r1];
  if (out.c1 > 0 && out.c2 < Infinity && out.c1 > out.c2) [out.c1, out.c2] = [out.c2, out.c1];
  return out;
}

const isXlsx = (buf) => Buffer.isBuffer(buf) && isZip(buf);

// ---------- dates and numbers ----------

// Days since 1970-01-01 of a date in the proleptic Gregorian calendar, and back.
function daysFromCivil(y, m, d) {
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}
function civilFromDays(z) {
  z += 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  return [yoe + era * 400 + (m <= 2 ? 1 : 0), m, d];
}
const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const monthDays = (y, m) => (m === 2 ? (isLeap(y) ? 29 : 28) : m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31);

// Serial 1 is 1900-01-01 and serial 61 is 1900-03-01: Excel counts a 1900-02-29 that never
// was, which is serial 60. In the 1904 system serial 0 is 1904-01-01 and there is no such day.
const EPOCH_1900 = 25569;    // days from 1899-12-30 to 1970-01-01
const EPOCH_1904 = -daysFromCivil(1904, 1, 1);
const MAX_SERIAL_1900 = 2958465; // 9999-12-31

const pad = (n, w) => String(n).padStart(w, "0");

// The serial of a calendar date (1900-01-01 or later) and a time of day in seconds.
function serialOf(y, m, d, seconds) {
  const days = daysFromCivil(y, m, d);
  return (y === 1900 && m <= 2 ? days + EPOCH_1900 - 1 : days + EPOCH_1900) + seconds / 86400;
}

// General: a whole number exactly, another number to 15 significant digits.
function fmtNumber(x) {
  if (x === 0) return "0";
  if (Number.isInteger(x) && Math.abs(x) < 1e15) return String(x);
  const e = x.toExponential(14);
  const k = e.indexOf("e");
  const exp = Number(e.slice(k + 1));
  if (exp < -4 || exp >= 15) {
    let mant = e.slice(0, k);
    if (mant.indexOf(".") >= 0) mant = mant.replace(/0+$/, "").replace(/\.$/, "");
    return mant + "E" + (exp < 0 ? "-" : "+") + pad(Math.abs(exp), 2);
  }
  return String(Number(x.toPrecision(15)));
}

// ISO text for a serial shown in a date or time format; cls says what the format holds
// ({ date, time, elapsed }); null when the number cannot be a date (it is shown as a number).
function isoFromSerial(serial, cls, date1904) {
  if (!Number.isFinite(serial) || serial < 0 || serial >= MAX_SERIAL_1900 + 1) return null;
  const totalMs = Math.round(serial * 86400000);
  const n = Math.floor(totalMs / 86400000);
  const ms = totalMs - n * 86400000;
  const frac = ms % 1000 ? "." + pad(ms % 1000, 3).replace(/0+$/, "") : "";
  const clock = (h) => pad(h, 2) + ":" + pad(Math.floor(ms / 60000) % 60, 2) + ":" + pad(Math.floor(ms / 1000) % 60, 2) + frac;
  // [h]:mm:ss counts hours, [mm]:ss minutes and [ss] seconds, past the day
  if (cls.elapsed === "m") return Math.floor(totalMs / 60000) + ":" + pad(Math.floor(ms / 1000) % 60, 2) + frac;
  if (cls.elapsed === "s") return Math.floor(totalMs / 1000) + frac;
  if (cls.elapsed) return clock(Math.floor(totalMs / 3600000));
  if (!cls.date) return clock(Math.floor(ms / 3600000)); // a time of day: as Excel shows it, the day is not
  let y;
  let m;
  let d;
  if (date1904) {
    [y, m, d] = civilFromDays(n - EPOCH_1904);
  } else if (n === 0) {
    return cls.time ? clock(Math.floor(ms / 3600000)) : null; // day 0 is no date: a time alone, or the number
  } else if (n === 60) {
    [y, m, d] = [1900, 2, 29];
  } else {
    [y, m, d] = civilFromDays(n - (n < 60 ? EPOCH_1900 - 1 : EPOCH_1900));
  }
  if (y > 9999) return null;
  const date = pad(y, 4) + "-" + pad(m, 2) + "-" + pad(d, 2);
  return cls.time ? date + "T" + clock(Math.floor(ms / 3600000)) : date;
}

// Number formats the file points at, as the kind of date or time they show (or null).
const BUILTIN = {};
for (const id of [14, 15, 16, 17, 27, 28, 29, 30, 31, 36]) BUILTIN[id] = { date: true, time: false, elapsed: false };
for (let id = 50; id <= 58; id++) BUILTIN[id] = { date: true, time: false, elapsed: false };
for (const id of [18, 19, 20, 21, 32, 33, 34, 35, 45, 47]) BUILTIN[id] = { date: false, time: true, elapsed: false };
BUILTIN[22] = { date: true, time: true, elapsed: false };
BUILTIN[46] = { date: false, time: true, elapsed: "h" };

// What a format code shows: the letters d m y h s e outside quotes, brackets, escapes and
// padding, in its first section. m is minutes after h or before s, a month otherwise.
function dateClass(code) {
  const toks = [];
  const n = code.length;
  let i = 0;
  while (i < n) {
    const ch = code[i];
    const c = ch.toLowerCase();
    if (ch === "\"") { const j = code.indexOf("\"", i + 1); i = j < 0 ? n : j + 1; continue; }
    if (ch === "\\" || ch === "_" || ch === "*") { i += 2; continue; }
    if (ch === "[") {
      const j = code.indexOf("]", i + 1);
      const inner = code.slice(i + 1, j < 0 ? n : j);
      if (/^(h+|m+|s+)$/i.test(inner)) toks.push("E" + inner[0].toLowerCase());
      i = j < 0 ? n : j + 1;
      continue;
    }
    if (ch === ";") break;
    if (c === "g" && code.slice(i, i + 7).toLowerCase() === "general") { i += 7; continue; }
    if (c === "a" && (code.slice(i, i + 5).toUpperCase() === "AM/PM" || code.slice(i, i + 3).toUpperCase() === "A/P")) {
      toks.push("p");
      i += code.slice(i, i + 5).toUpperCase() === "AM/PM" ? 5 : 3;
      continue;
    }
    if (c === "e" && (code[i + 1] === "+" || code[i + 1] === "-")) { i += 2; continue; } // 0.0E+00
    if (c === "y" || c === "m" || c === "d" || c === "h" || c === "s" || c === "e") {
      let j = i;
      while (j < n && code[j].toLowerCase() === c) j++;
      toks.push(c);
      i = j;
      continue;
    }
    i++;
  }
  let date = false;
  let time = false;
  let elapsed = false;
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t === "y" || t === "d" || t === "e") date = true;
    else if (t === "h" || t === "s" || t === "p") time = true;
    else if (t[0] === "E") { time = true; elapsed = elapsed || t[1]; }
    else if (t === "m") {
      const prev = toks[k - 1];
      const next = toks[k + 1];
      if (prev === "h" || prev === "Eh" || next === "s" || next === "Es") time = true;
      else date = true;
    }
  }
  return date || time ? { date, time, elapsed } : null;
}

// ---------- reading: the package ----------

// The part a relationship points at, as a part name. base is the part that holds the
// relationship ("" for the package itself).
function resolvePart(base, target) {
  let t = String(target).replace(/\\/g, "/");
  const h = t.indexOf("#");
  if (h >= 0) t = t.slice(0, h);
  const parts = t.startsWith("/") ? t.split("/") : base.split("/").slice(0, -1).concat(t.split("/"));
  const out = [];
  for (const p of parts) {
    if (p === "" || p === ".") continue;
    if (p === "..") out.pop();
    else out.push(p);
  }
  return out.join("/");
}

// The relationships of a part: id -> { id, type, target, external, part }.
function readRels(zip, part) {
  const slash = part.lastIndexOf("/");
  const name = part.slice(0, slash + 1) + "_rels/" + part.slice(slash + 1) + ".rels";
  const out = new Map();
  if (!zip.has(name)) return out;
  let root;
  try {
    root = X.parse(zip.text(name));
  } catch (e) {
    if (e instanceof X.XmlError) return out;
    throw e;
  }
  let count = 0;
  for (const el of root.children) {
    if (el.local !== "Relationship") continue;
    if (++count > 20000) break;
    const id = el.attrs.Id;
    const target = el.attrs.Target;
    if (id === undefined || target === undefined || out.has(id)) continue;
    const external = /^external$/i.test(el.attrs.TargetMode || "");
    out.set(id, { id, type: el.attrs.Type || "", target, external, part: external ? null : resolvePart(part, target) });
  }
  return out;
}

// The name a part has in the ZIP (the ZIP matches names ignoring case), or null.
function findPart(zip, name) {
  if (!name) return null;
  if (zip.has(name)) return name;
  if (name.indexOf("%") >= 0) {
    try {
      const d = decodeURIComponent(name);
      if (zip.has(d)) return d;
    } catch (e) { /* not a percent-encoded name */ }
  }
  return null;
}

const relType = (r, kind) => r.type.endsWith("/" + kind);

function sniff(buf) {
  if (buf.length === 0) throw new XlsxError("That file is empty.");
  if (buf.length >= 8 && buf.subarray(0, 8).equals(OLE2)) {
    throw new XlsxError("That is an older Excel file (.xls) or a password-protected workbook: both are stored in a format this tool cannot read. Ask the user to save it as .xlsx (Excel: File > Save As, without a password) and try again.");
  }
  if (!isZip(buf)) {
    // an empty ZIP starts with the end-of-directory record, which readZip will explain
    if (buf.length >= 4 && buf.readUInt32LE(0) === 0x06054b50) return;
    const head = buf.subarray(0, Math.min(buf.length, 512));
    const text = head.indexOf(0) < 0;
    throw new XlsxError("That file is not an .xlsx workbook: it is not a ZIP package" +
      (text ? ", it looks like plain text (for example CSV), so read it as a text file instead." : ". Ask the user to save it as .xlsx from Excel."));
  }
}

function contentTypeOf(zip, part) {
  const ct = zip.has("[Content_Types].xml") ? zip.text("[Content_Types].xml") : "";
  let found = "";
  const want = "/" + part.toLowerCase();
  for (const t of X.tokens(ct)) {
    if (t.type === "open" && t.local === "Override" && String(t.attrs.PartName || "").toLowerCase() === want) found = t.attrs.ContentType || "";
  }
  return found;
}

// The workbook part, and a refusal for the kinds of file that are not a workbook.
function locateWorkbook(zip) {
  if (zip.has("xl/workbook.bin")) {
    throw new XlsxError("That is an Excel Binary Workbook (.xlsb), which this tool cannot read. Ask the user to open it in Excel and save it as .xlsx.");
  }
  let main = null;
  const rels = readRels(zip, "");
  for (const r of rels.values()) {
    if (!r.external && relType(r, "officeDocument")) { main = findPart(zip, r.part); if (main) break; }
  }
  if (main) {
    const ct = contentTypeOf(zip, main).toLowerCase();
    if (ct.indexOf("wordprocessingml") >= 0 || /^word\//i.test(main)) throw new XlsxError("That file is a Word document (.docx), not an Excel workbook (.xlsx).");
    if (ct.indexOf("presentationml") >= 0 || /^ppt\//i.test(main)) throw new XlsxError("That file is a PowerPoint presentation (.pptx), not an Excel workbook (.xlsx).");
    return main;
  }
  if (zip.has("xl/workbook.xml")) return findPart(zip, "xl/workbook.xml");
  if (zip.has("word/document.xml")) throw new XlsxError("That file is a Word document (.docx), not an Excel workbook (.xlsx).");
  if (zip.has("ppt/presentation.xml")) throw new XlsxError("That file is a PowerPoint presentation (.pptx), not an Excel workbook (.xlsx).");
  if (zip.has("mimetype") && zip.has("content.xml")) throw new XlsxError("That file is an OpenDocument file (.ods or .odt), not an Excel workbook. Ask the user to save it as .xlsx.");
  throw new XlsxError("That .xlsx file is damaged: it has no workbook part (xl/workbook.xml).");
}

function readWorkbook(zip, part, notes) {
  const root = X.parse(zip.text(part));
  if (root.local !== "workbook") throw new XlsxError("That .xlsx file is damaged: its workbook part is not a workbook.");
  const props = X.child(root, "workbookPr");
  const date1904 = !!props && /^(1|true)$/i.test(props.attrs.date1904 || "");
  const rels = readRels(zip, part);
  const list = [];
  const sheetsEl = X.child(root, "sheets");
  let cut = 0;
  for (const el of sheetsEl ? sheetsEl.children : []) {
    if (el.local !== "sheet") continue;
    if (list.length >= LIMITS.listSheets) { cut++; continue; }
    const rel = rels.get(X.relAttr(el, "id"));
    const state = /^(hidden|veryHidden)$/.test(el.attrs.state || "") ? el.attrs.state : "visible";
    let kind = "missing";
    if (rel && !rel.external) {
      kind = relType(rel, "worksheet") ? "worksheet" : relType(rel, "chartsheet") ? "chartsheet" : relType(rel, "dialogsheet") ? "dialogsheet" : relType(rel, "macrosheet") ? "macrosheet" : "other";
    }
    list.push({ index: list.length + 1, name: el.attrs.name === undefined ? "Sheet" + (list.length + 1) : unescapeX(el.attrs.name), state, kind, part: rel && !rel.external ? findPart(zip, rel.part) : null });
  }
  if (cut) notes.push("The workbook lists " + (cut + list.length) + " sheets; only the first " + LIMITS.listSheets + " are listed here.");
  return { date1904, list, rels };
}

// The number format ids of the cell formats (cellXfs, in order) and the codes of the custom
// formats, read as a stream: a styles part can be large.
function readStyles(zip, wbRels) {
  let part = null;
  for (const r of wbRels.values()) if (!r.external && relType(r, "styles")) { part = findPart(zip, r.part); break; }
  if (!part) part = findPart(zip, "xl/styles.xml");
  const out = { xfs: [], codes: new Map(), cache: new Map() };
  if (!part) return out;
  let inFmts = false;
  let inXfs = false;
  for (const t of X.tokens(zip.text(part))) {
    if (t.type === "open") {
      if (t.local === "numFmts") inFmts = !t.self;
      else if (t.local === "cellXfs") inXfs = !t.self;
      else if (t.local === "numFmt" && inFmts) out.codes.set(Number(t.attrs.numFmtId), t.attrs.formatCode || "");
      else if (t.local === "xf" && inXfs && out.xfs.length < 200000) out.xfs.push(Number(t.attrs.numFmtId) || 0);
    } else if (t.type === "close") {
      if (t.local === "numFmts") inFmts = false;
      else if (t.local === "cellXfs") inXfs = false;
    }
  }
  return out;
}

// The date/time class of the cell format number s refers to, or null.
function styleClass(styles, s) {
  const id = styles.xfs[s];
  if (id === undefined) return null;
  let c = styles.cache.get(id);
  if (c === undefined) {
    const code = styles.codes.get(id);
    c = code !== undefined ? dateClass(code) : BUILTIN[id] || null;
    styles.cache.set(id, c);
  }
  return c;
}

// "_x000B_"-style escapes that Excel writes in strings for characters XML cannot hold.
function unescapeX(s) {
  return s.indexOf("_x") < 0 ? s : s.replace(/_x([0-9A-Fa-f]{4})_/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
}

// The shared strings numbered in `needed`, read as a stream, without keeping the rest.
function readSharedStrings(zip, wbRels, needed, notes) {
  const out = new Map();
  if (!needed.size) return out;
  let part = null;
  for (const r of wbRels.values()) if (!r.external && relType(r, "sharedStrings")) { part = findPart(zip, r.part); break; }
  if (!part) part = findPart(zip, "xl/sharedStrings.xml");
  if (!part) return out;
  let top = 0;
  for (const i of needed) if (i > top) top = i;
  let idx = -1;
  let cur = null;
  let inT = false;
  let rph = 0;
  try {
    for (const t of X.tokens(zip.text(part), { maxTokens: LIMITS.scanTokens })) {
      if (t.type === "open") {
        if (t.local === "si") {
          idx++;
          if (idx > top) break;
          if (idx >= LIMITS.sharedStrings) { notes.push("The shared string table of this file is very large; text cells beyond its first " + LIMITS.sharedStrings + " entries show as empty."); break; }
          cur = needed.has(idx) ? "" : null;
          rph = 0;
          if (t.self && cur !== null) { out.set(idx, cur); cur = null; }
        } else if (t.local === "t" && cur !== null && rph === 0 && !t.self) inT = true;
        else if (t.local === "rPh" && !t.self) rph++;
      } else if (t.type === "close") {
        if (t.local === "si" && cur !== null) { out.set(idx, cur); cur = null; }
        else if (t.local === "t") inT = false;
        else if (t.local === "rPh" && rph > 0) rph--;
      } else if (inT && cur !== null) cur += t.text;
    }
  } catch (e) {
    if (!(e instanceof X.XmlError)) throw e;
    notes.push("The shared string table of this file is too large to read completely; some text cells show as empty.");
  }
  return out;
}

// ---------- reading: a sheet ----------

const intAttr = (s) => {
  const n = s === undefined ? 0 : Number(s);
  return Number.isInteger(n) && n >= 1 ? n : 0;
};

// The cells of one sheet, as a stream. want is the rectangle to keep ({ r1, c1, r2, c2 }) or
// null when only the used range is wanted; room.left is how many more cells may be kept.
// Cells are kept sparsely, keyed by position (a later cell at the same place wins).
function scanSheet(xml, want, room) {
  const res = {
    any: false, minR: 0, maxR: 0, minC: 0, maxC: 0,
    kept: new Map(), merges: [], masters: new Map(), hiddenRows: 0, hiddenCols: [],
    scanned: 0, scanCut: false, keptCut: false, dimension: null,
  };
  let inData = false;
  let rowNo = 0;
  let rowHidden = false;
  let rowData = false;
  let prevCol = 0;
  let inCell = false;
  let skip = false;
  let cr = 0;
  let cc = 0;
  let ct = "";
  let cs = "";
  let cv = null;
  let cinl = null;
  let cf = null;
  let sink = 0; // where text goes: 1 <v>, 2 <f>, 3 <t> of an inline string
  let inIs = false;
  let rph = 0;
  let count = 0;

  const end = () => {
    inCell = false;
    sink = 0;
    inIs = false;
    rph = 0;
    if (skip) return;
    if (!((cv !== null && cv !== "") || cf !== null || (cinl !== null && cinl !== ""))) return;
    if (!res.any) { res.any = true; res.minR = res.maxR = cr; res.minC = res.maxC = cc; }
    else {
      if (cr < res.minR) res.minR = cr;
      if (cr > res.maxR) res.maxR = cr;
      if (cc < res.minC) res.minC = cc;
      if (cc > res.maxC) res.maxC = cc;
    }
    rowData = true;
    if (want === null) return;
    // the text of a shared formula sits in its first cell, which may be outside the range asked for
    if (cf !== null && cf.t === "shared" && cf.si !== undefined && cf.text !== "") res.masters.set(cf.si, { r: cr, c: cc, text: cf.text });
    if (cr < want.r1 || cr > want.r2 || cc < want.c1 || cc > want.c2) return;
    const key = cr * MAX_COL + cc;
    const known = res.kept.has(key);
    if (!known && room.left <= 0) { res.keptCut = true; return; }
    if (!known) room.left--;
    res.kept.set(key, [cr, cc, ct, cs, cinl !== null ? cinl : cv, cf]);
  };

  for (const t of X.tokens(xml)) {
    if (++count > LIMITS.scanTokens) { res.scanCut = true; break; }
    if (t.type === "text") {
      if (sink === 1) cv += t.text;
      else if (sink === 2) cf.text += t.text;
      else if (sink === 3) cinl += t.text;
      continue;
    }
    const l = t.local;
    if (t.type === "open") {
      if (l === "c") {
        if (inCell) end();
        if (!inData) continue;
        if (++res.scanned > LIMITS.scanCells) { res.scanCut = true; break; }
        skip = false;
        const a = t.attrs.r;
        if (a !== undefined && parseA1(a)) { cr = pr; cc = pc; }
        else if (a === undefined && prevCol < MAX_COL) { cr = rowNo || 1; cc = prevCol + 1; }
        else skip = true;
        if (cr > MAX_ROW) skip = true; // a row number from a <row r> that Excel has no row for
        prevCol = cc;
        ct = t.attrs.t || "";
        cs = t.attrs.s || "";
        cv = null;
        cinl = null;
        cf = null;
        inCell = true;
        if (t.self) end();
      } else if (l === "v") {
        if (inCell) { cv = ""; if (!t.self) sink = 1; }
      } else if (l === "f") {
        if (inCell) { cf = { t: t.attrs.t || "", si: t.attrs.si, text: "" }; if (!t.self) sink = 2; }
      } else if (l === "is") {
        if (inCell && !t.self) { inIs = true; cinl = ""; }
      } else if (l === "t") {
        if (inCell && inIs && rph === 0 && !t.self) sink = 3;
      } else if (l === "rPh") {
        if (inIs && !t.self) rph++;
      } else if (l === "row") {
        if (!inData) continue;
        if (inCell) end();
        const given = intAttr(t.attrs.r);
        rowNo = given && given <= MAX_ROW ? given : rowNo + 1; // Excel has no row past 1,048,576
        prevCol = 0;
        rowHidden = /^(1|true)$/i.test(t.attrs.hidden || "");
        rowData = false;
      } else if (l === "sheetData") {
        inData = !t.self;
      } else if (l === "mergeCell") {
        if (t.attrs.ref && res.merges.length < 100000) res.merges.push(t.attrs.ref);
      } else if (l === "col") {
        if (res.hiddenCols.length < 100000 && /^(1|true)$/i.test(t.attrs.hidden || "")) res.hiddenCols.push([intAttr(t.attrs.min), intAttr(t.attrs.max)]);
      } else if (l === "dimension") {
        res.dimension = t.attrs.ref || null;
      }
    } else if (l === "c") {
      if (inCell) end();
    } else if (l === "v" || l === "f" || l === "t") {
      sink = 0;
    } else if (l === "is") {
      inIs = false;
    } else if (l === "rPh") {
      if (rph > 0) rph--;
    } else if (l === "row") {
      if (inCell) end();
      if (rowHidden && rowData) res.hiddenRows++;
    } else if (l === "sheetData") {
      if (inCell) end();
      inData = false;
    }
  }
  if (inCell) end();
  return res;
}

// ---------- reading: shared formulas ----------

// The formula of a shared-formula cell: the master's text with its relative references
// moved by (dr, dc). Returns null when the text has something this does not understand, so
// that the caller can say "(shared, see D2)" instead of printing a wrong formula.
function shiftFormula(f, dr, dc) {
  let out = "";
  const n = f.length;
  let i = 0;
  const wordChar = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 46 || c === 36 || c === 92 || c > 127;
  while (i < n) {
    const ch = f.charCodeAt(i);
    if (ch === 34 || ch === 39) { // a string, or a quoted sheet name: copied as it is
      let j = i + 1;
      for (;;) {
        j = f.indexOf(ch === 34 ? "\"" : "'", j);
        if (j < 0) return null;
        if (f.charCodeAt(j + 1) === ch) { j += 2; continue; }
        break;
      }
      out += f.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === 91) return null; // [ ]: a table or another workbook
    if (!wordChar(ch)) { out += f[i]; i++; continue; }
    let j = i;
    while (j < n && wordChar(f.charCodeAt(j))) j++;
    const word = f.slice(i, j);
    const next = f.charCodeAt(j);
    const prev = i > 0 ? f.charCodeAt(i - 1) : 0;
    i = j;
    if (next === 40 || next === 33) { out += word; continue; } // a function name, or a sheet name before "!"
    let m = /^(\$?)([A-Za-z]{1,3})(\$?)([0-9]{1,7})$/.exec(word);
    if (m) {
      const col = rawCol(m[2]);
      const row = Number(m[4]);
      if (col > MAX_COL || row > MAX_ROW) { out += word; continue; }
      const nc = m[1] ? col : col + dc;
      const nr = m[3] ? row : row + dr;
      out += nc < 1 || nc > MAX_COL || nr < 1 || nr > MAX_ROW ? "#REF!" : m[1] + colOf(nc) + m[3] + nr;
      continue;
    }
    // A:A (whole columns) and 1:3 (whole rows)
    if ((m = /^(\$?)([A-Za-z]{1,3})$/.exec(word)) && (next === 58 || prev === 58)) {
      const col = rawCol(m[2]);
      const nc = m[1] ? col : col + dc;
      if (col <= MAX_COL) { out += nc < 1 || nc > MAX_COL ? "#REF!" : m[1] + colOf(nc); continue; }
    }
    if ((m = /^(\$?)([0-9]{1,7})$/.exec(word)) && ((next === 58 && /[0-9$]/.test(f[j + 1] || "")) || (prev === 58 && /[0-9]/.test(f[i - word.length - 2] || "")))) {
      const row = Number(m[2]);
      const nr = m[1] ? row : row + dr;
      out += nr < 1 || nr > MAX_ROW ? "#REF!" : m[1] + nr;
      continue;
    }
    out += word;
  }
  return out;
}

// What the user sees in the formula bar: no leading "=", and no _xlfn. style prefixes that
// the file format adds to newer function names.
function showFormula(f) {
  f = unescapeX(f.replace(/^\s*=/, ""));
  if (f.indexOf("_xl") < 0) return f;
  return f.split("\"").map((seg, k) => (k % 2 ? seg : seg.replace(/_xl(?:fn|ws|pm|udf)\./gi, ""))).join("\"");
}

// ---------- reading: the entry point ----------

function toInt(v, name, min, max) {
  if (v === undefined) return undefined;
  const n = typeof v === "string" && /^\s*\d+\s*$/.test(v) ? Number(v) : v;
  if (!Number.isInteger(n) || n < min || n > max) throw new XlsxError("The option " + name + " must be a whole number from " + min + " to " + max + ".");
  return n;
}

const plural = (n, one, many) => n + " " + (n === 1 ? one : many);

function pickSheets(list, sel) {
  if (sel === undefined || sel === null || sel === "") return list.filter((s) => s.state === "visible" && s.kind === "worksheet");
  if (typeof sel === "string") {
    const k = sel.trim().toLowerCase();
    const hit = list.find((s) => s.name.toLowerCase() === k) || list.find((s) => s.name.trim().toLowerCase() === k);
    if (hit) return [hit];
  }
  if (typeof sel === "number" || (typeof sel === "string" && /^\s*\d+\s*$/.test(sel))) {
    const i = Number(sel);
    if (Number.isInteger(i) && i >= 1 && i <= list.length) return [list[i - 1]];
  }
  const names = list.slice(0, 30).map((s) => s.index + " \"" + s.name + "\"" + (s.state === "visible" ? "" : " (" + (s.state === "hidden" ? "hidden" : "very hidden") + ")"));
  throw new XlsxError("There is no sheet \"" + String(sel).slice(0, 60) + "\" in this workbook. Its sheets are: " + names.join(", ") + (list.length > 30 ? ", ..." : "") + ". Use one of those names or numbers.");
}

// Pictures, charts and comments on a sheet, from its relationships (drawings are streamed,
// only counted).
function sheetExtras(zip, part) {
  const out = { charts: 0, pictures: 0, comments: 0 };
  for (const r of readRels(zip, part).values()) {
    if (r.external) continue;
    const p = findPart(zip, r.part);
    if (!p) continue;
    try {
      if (relType(r, "drawing")) {
        let inFrame = false;
        let n = 0;
        for (const t of X.tokens(zip.text(p))) {
          if (++n > LIMITS.extras) break;
          if (t.type === "open") {
            if (t.local === "pic") out.pictures++;
            else if (t.local === "graphicFrame") inFrame = !t.self;
            else if (t.local === "chart" && inFrame) out.charts++;
          } else if (t.type === "close" && t.local === "graphicFrame") inFrame = false;
        }
      } else if (relType(r, "comments")) {
        let n = 0;
        for (const t of X.tokens(zip.text(p))) {
          if (++n > LIMITS.extras) break;
          if (t.type === "open" && t.local === "comment") out.comments++;
        }
      }
    } catch (e) {
      if (!(e instanceof ZipError) && !(e instanceof X.XmlError)) throw e; // a damaged extra is not worth a failure
    }
  }
  return out;
}

function readXlsx(buf, opts) {
  try {
    return read(buf, opts || {});
  } catch (e) {
    if (e instanceof XlsxError) throw e;
    if (e instanceof ZipError) throw new XlsxError(e.message);
    if (e instanceof X.XmlError) throw new XlsxError("That .xlsx file is damaged: " + e.message);
    throw new XlsxError("That .xlsx file could not be read (" + (e && e.message ? e.message : String(e)) + ").");
  }
}

function read(buf, opts) {
  if (typeof opts !== "object") throw new XlsxError("The options of readXlsx must be an object.");
  const maxRows = toInt(opts.maxRows, "maxRows", 1, MAX_ROW) || LIMITS.rows;
  const maxCols = toInt(opts.maxCols, "maxCols", 1, MAX_COL) || LIMITS.cols;
  const wantFormulas = !!opts.formulas;
  const req = opts.range === undefined || opts.range === null || opts.range === "" ? null : parseRange(opts.range);
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  sniff(buf);
  const zip = readZip(buf, ".xlsx");
  const notes = [];
  const wbPart = locateWorkbook(zip);
  const wb = readWorkbook(zip, wbPart, notes);
  const chosen = pickSheets(wb.list, opts.sheet);
  const explicit = !(opts.sheet === undefined || opts.sheet === null || opts.sheet === "");

  // the rectangle that is asked for, in real rows and columns
  const want = req
    ? { r1: Math.max(1, req.r1), c1: Math.max(1, req.c1), r2: Math.min(MAX_ROW, req.r2), c2: Math.min(MAX_COL, req.c2) }
    : { r1: 1, c1: 1, r2: MAX_ROW, c2: MAX_COL };

  // one pass over every sheet: its used range, and the cells of the sheets that are wanted
  const room = { left: LIMITS.cells };
  let scannedOthers = 0;
  const infos = [];
  for (const sh of wb.list) {
    const info = { sh, scan: null, used: null, chosen: chosen.includes(sh) };
    infos.push(info);
    if (sh.kind !== "worksheet" || !sh.part) {
      if (sh.kind === "missing" || (sh.kind === "worksheet" && !sh.part)) notes.push("Sheet \"" + sh.name + "\" has no data in the file (its part is missing).");
      else if (sh.kind !== "worksheet") notes.push("Sheet \"" + sh.name + "\" is a " + (sh.kind === "chartsheet" ? "chart sheet" : sh.kind === "dialogsheet" ? "dialog sheet" : "sheet of another kind") + "; it has no cells to read.");
      continue;
    }
    let scan;
    try {
      if (!info.chosen && scannedOthers >= LIMITS.scanTotal) {
        const m = /<(?:[\w.-]+:)?dimension\s[^>]*?ref="([^"]*)"/.exec(zip.text(sh.part).slice(0, 4096));
        if (m) info.used = parseBox(m[1]);
        notes.push("Sheet \"" + sh.name + "\" was not scanned (the workbook is very large); its used range is the one the file states.");
        continue;
      }
      scan = scanSheet(zip.text(sh.part), info.chosen ? want : null, room);
    } catch (e) {
      // a sheet that was not asked for may be damaged or too large without spoiling the one that was
      if (info.chosen || !(e instanceof ZipError || e instanceof X.XmlError)) throw e;
      notes.push("Sheet \"" + sh.name + "\" could not be read (its part is damaged or too large), so its used range is not known. It was not asked for.");
      continue;
    }
    info.scan = scan;
    if (!info.chosen) scannedOthers += scan.scanned;
    if (scan.any) info.used = { r1: scan.minR, c1: scan.minC, r2: scan.maxR, c2: scan.maxC };
    if (scan.scanCut) notes.push("Sheet \"" + sh.name + "\" is larger than this tool reads (more than " + LIMITS.scanCells + " cells); its used range may be incomplete.");
  }

  // the text cells that will be shown, then the strings those cells name
  const needed = new Set();
  for (const info of infos) {
    if (!info.scan) continue;
    for (const cell of info.scan.kept.values()) {
      if (cell[2] === "s") {
        const k = /^\d+$/.test(cell[4]) ? Number(cell[4]) : -1;
        if (k >= 0) needed.add(k);
      }
    }
  }
  const shared = readSharedStrings(zip, wb.rels, needed, notes);
  const styles = needed.size || infos.some((i) => i.scan && i.scan.kept.size) ? readStyles(zip, wb.rels) : { xfs: [], codes: new Map(), cache: new Map() };

  const ctx = { shared, styles, date1904: wb.date1904, uncalculated: 0, longText: false };
  const sheets = [];
  const selected = [];
  for (const info of infos) {
    const { sh, used } = info;
    sheets.push({
      index: sh.index, name: sh.name, state: sh.state,
      used: used ? rangeName(used.r1, used.c1, used.r2, used.c2) : null,
      rows: used ? used.r2 - used.r1 + 1 : 0,
      cols: used ? used.c2 - used.c1 + 1 : 0,
    });
    if (sh.state !== "visible") notes.push("Sheet \"" + sh.name + "\" is " + (sh.state === "hidden" ? "hidden" : "very hidden") + "." + (info.chosen ? "" : " It was not read; ask for it by name to see its cells."));
    if (!info.chosen) continue;
    selected.push(output(zip, info, used, want, { maxRows, maxCols, wantFormulas, rangeText: req ? String(opts.range).trim() : "" }, ctx, notes));
  }
  if (ctx.longText) notes.push("Some cells hold more than " + LIMITS.cellChars + " characters (more than Excel allows); their text was cut.");
  if (!explicit && !selected.length && wb.list.length) notes.push("Every sheet of this workbook is hidden or not a worksheet; ask for a sheet by name or number.");
  return { sheets, date1904: wb.date1904, selected, notes };
}

// One chosen sheet: its text lines, formulas, merged ranges and what was cut.
function output(zip, info, used, want, caps, ctx, notes) {
  const { sh, scan } = info;
  const res = { index: sh.index, name: sh.name, used: null, range: null, lines: [], merged: [], truncated: null, firstCol: null, lastCol: null };
  if (caps.wantFormulas) res.formulas = [];
  if (!scan) return res; // a chart sheet and the like
  res.used = used ? rangeName(used.r1, used.c1, used.r2, used.c2) : null;
  const cut = { rows: false, cols: false, cells: scan.keptCut || scan.scanCut };
  const messages = [];

  // what is returned: the used range inside what was asked for, and no more columns than allowed
  let box = null;
  if (used) {
    const b = { r1: Math.max(used.r1, want.r1), c1: Math.max(used.c1, want.c1), r2: Math.min(used.r2, want.r2), c2: Math.min(used.c2, want.c2) };
    if (b.r1 <= b.r2 && b.c1 <= b.c2) {
      if (b.c2 - b.c1 + 1 > caps.maxCols) { b.c2 = b.c1 + caps.maxCols - 1; cut.cols = true; }
      box = b;
    }
  }
  if (!box) {
    if (caps.rangeText && used) notes.push("Sheet \"" + sh.name + "\" has no cells in the range " + caps.rangeText + "; its used range is " + res.used + ".");
    else if (!used) notes.push("Sheet \"" + sh.name + "\" is empty.");
  }
  let wholeBottom = 0;
  if (box) {
    wholeBottom = box.r2;
    const cells = [...scan.kept.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let k = 0;
    while (k < cells.length) {
      const row = cells[k][0];
      let e = k;
      while (e < cells.length && cells[e][0] === row) e++;
      const texts = [];
      const found = [];
      let empty = false; // the row holds a formula whose result is an empty text
      for (let i = k; i < e; i++) {
        const cell = cells[i];
        const c = cell[1];
        if (c < box.c1 || c > box.c2) continue;
        const t = display(cell, scan, ctx);
        if (t === "") {
          // =IF(A1=1,"",B1) is a formula even when it shows nothing: its formula is still listed
          if (caps.wantFormulas && cell[5] !== null && formulaOf(cell, scan) !== null) { found.push([cell, t]); empty = true; }
          continue;
        }
        texts[c - box.c1] = t;
        if (caps.wantFormulas && cell[5] !== null) found.push([cell, t]);
      }
      k = e;
      if (!texts.length && !empty) continue;
      if (res.lines.length >= caps.maxRows) { cut.rows = true; break; }
      const parts = new Array(texts.length);
      for (let i = 0; i < texts.length; i++) parts[i] = texts[i] === undefined ? "" : texts[i];
      res.lines.push({ row, text: parts.join("\t") });
      for (const [cell, t] of found) {
        const f = formulaOf(cell, scan);
        if (f !== null) res.formulas.push({ cell: cellName(cell[0], cell[1]), formula: f, value: cell[4] === "" || cell[4] === null ? "" : t });
      }
    }
    if (res.lines.length) {
      if (cut.rows || cut.cells) box.r2 = Math.min(box.r2, res.lines[res.lines.length - 1].row);
      res.range = rangeName(box.r1, box.c1, box.r2, box.c2);
      res.firstCol = colOf(box.c1);
      res.lastCol = colOf(box.c2);
    }
  }
  // merged ranges that touch what is returned
  if (res.range) {
    for (const m of scan.merges) {
      const mb = parseBox(m);
      if (mb && mb.r2 >= box.r1 && mb.r1 <= box.r2 && mb.c2 >= box.c1 && mb.c1 <= box.c2) res.merged.push(m);
    }
  }

  if (cut.rows) {
    const next = res.lines[res.lines.length - 1].row + 1;
    messages.push("Only the first " + res.lines.length + " rows with data are shown. To read the rest, ask again with a range that starts at row " + next + ", for example " + rangeName(next, box.c1, Math.max(next, wholeBottom), box.c2) + ".");
  }
  if (cut.cols) messages.push("Only " + caps.maxCols + " columns are shown (" + res.firstCol + " to " + res.lastCol + "). To read the rest, ask for a range that starts at column " + colOf(Math.min(MAX_COL, box.c1 + caps.maxCols)) + ".");
  if (scan.scanCut) messages.push("This sheet is larger than this tool reads (more than " + LIMITS.scanCells + " cells were found); only the cells before that point are shown.");
  else if (scan.keptCut) messages.push("This is more cells than one read returns (" + LIMITS.cells + "); ask for a smaller range such as A1:F2000 to see the rest.");
  if (messages.length) res.truncated = { rows: cut.rows, cols: cut.cols, cells: cut.cells, message: messages.join(" ") };

  // what the sheet holds that is not shown
  const extras = sh.part ? sheetExtras(zip, sh.part) : { charts: 0, pictures: 0, comments: 0 };
  const bits = [];
  if (extras.charts) bits.push(plural(extras.charts, "chart", "charts"));
  if (extras.pictures) bits.push(plural(extras.pictures, "picture", "pictures"));
  if (extras.comments) bits.push(plural(extras.comments, "comment", "comments"));
  if (bits.length) notes.push("Sheet \"" + sh.name + "\" also has " + (bits.length > 1 ? bits.slice(0, -1).join(", ") + " and " + bits[bits.length - 1] : bits[0]) + ", which " + (extras.charts + extras.pictures + extras.comments === 1 ? "is" : "are") + " not shown.");
  const hid = [];
  if (scan.hiddenRows) hid.push(plural(scan.hiddenRows, "hidden row", "hidden rows"));
  if (used && scan.hiddenCols.length) {
    let n = 0;
    for (const [a, b] of scan.hiddenCols) if (a && b) n += Math.max(0, Math.min(b, used.c2) - Math.max(a, used.c1) + 1);
    if (n) hid.push(plural(n, "hidden column", "hidden columns"));
  }
  if (hid.length) notes.push("Sheet \"" + sh.name + "\" has " + hid.join(" and ") + " (their cells are shown).");
  if (ctx.uncalculated) {
    notes.push("Sheet \"" + sh.name + "\": " + plural(ctx.uncalculated, "formula cell has", "formula cells have") + " no saved result (the file was written by a program that did not calculate it), so " + (ctx.uncalculated === 1 ? "it shows" : "they show") + " as =formula.");
    ctx.uncalculated = 0;
  }
  return res;
}

// The formula of a cell for display: its own text, or the shifted text of its shared master.
function formulaOf(cell, scan) {
  const f = cell[5];
  if (f === null) return null;
  if (f.t === "shared" && f.text === "") {
    const m = f.si === undefined ? undefined : scan.masters.get(f.si);
    if (!m) return "(shared formula; the cell that holds its text is not in the range)";
    const s = shiftFormula(m.text, cell[0] - m.r, cell[1] - m.c);
    return s === null ? "(shared, see " + cellName(m.r, m.c) + ")" : showFormula(s);
  }
  return f.text === "" ? null : showFormula(f.text);
}

const escapeCell = (s) => s.replace(/\r/g, "").replace(/\n/g, "\\n").replace(/\t/g, "\\t");

// What the model sees for one cell.
function display(cell, scan, ctx) {
  const [, , t, s, v, f] = cell;
  let text;
  if (t === "s") {
    const k = /^\d+$/.test(v) ? Number(v) : -1;
    text = ctx.shared.get(k);
    if (text === undefined) return "";
    text = unescapeX(text);
  } else if (t === "inlineStr" || t === "str") {
    if (v === null && f !== null) {
      const g = formulaOf(cell, scan);
      if (g !== null) { ctx.uncalculated++; return "=" + escapeCell(g); }
    }
    text = unescapeX(v === null ? "" : v);
  } else if (t === "b") {
    return v === "1" || /^true$/i.test(v) ? "TRUE" : v === null || v === "" ? "" : "FALSE";
  } else if (t === "e" || t === "d") {
    return v === null ? "" : escapeCell(v);
  } else {
    if (v === null || v.trim() === "") {
      if (f !== null) {
        const g = formulaOf(cell, scan);
        if (g !== null) { ctx.uncalculated++; return "=" + escapeCell(g); }
      }
      return "";
    }
    const x = Number(v);
    if (!Number.isFinite(x)) return escapeCell(v);
    const cls = s === "" ? null : styleClass(ctx.styles, Number(s));
    if (cls) {
      const iso = isoFromSerial(x, cls, ctx.date1904);
      if (iso !== null) return iso;
    }
    return fmtNumber(x);
  }
  if (text.length > LIMITS.cellChars) { text = text.slice(0, LIMITS.cellChars); ctx.longText = true; }
  // control characters other than tab and line feed do not belong in a line of text
  return escapeCell(text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ""));
}

// ---------- writing: the text format ----------

const TEXT_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$|^-?\.\d+$/;
const TEXT_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/;

// The calendar date and time in text like 2026-01-15 or 2026-01-15T08:26:51, or null when it
// is not a real date and time.
function parseIso(s) {
  const m = TEXT_DATE.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = m[4] === undefined ? 0 : Number(m[4]);
  const mi = m[5] === undefined ? 0 : Number(m[5]);
  const sec = m[6] === undefined ? 0 : Number(m[6]);
  if (y < 1 || mo < 1 || mo > 12 || d < 1 || d > monthDays(y, mo) || h > 23 || mi > 59 || sec > 59) return null;
  return { y, mo, d, time: m[4] !== undefined, seconds: h * 3600 + mi * 60 + sec };
}

// What a cell of the text format is: the typing rules, in order.
function typeCell(s, quoted) {
  if (quoted) return s === "" ? null : s;
  if (s === "") return null;
  if (s.charCodeAt(0) === 39) return s.length === 1 ? null : s.slice(1);
  if (s.charCodeAt(0) === 61 && s.length > 1) return { formula: s.slice(1) };
  if (/^(?:true|false)$/i.test(s)) return s.toLowerCase() === "true";
  if (TEXT_NUMBER.test(s)) {
    const x = Number(s);
    // a whole number that a spreadsheet number cannot hold exactly stays text (an ID, say)
    if (Number.isFinite(x) && !(/^-?\d+$/.test(s) && s.replace("-", "").length > 15 && BigInt(x) !== BigInt(s))) return x;
    return s;
  }
  if (TEXT_DATE.test(s) && parseIso(s)) return { date: s };
  return s;
}

// The sheets of the text format; see the header of this file. Row numbers in the text are row
// numbers in the sheet, blank lines are empty rows, and trailing blank lines are dropped.
function parseSheetsText(text) {
  if (typeof text !== "string") throw new XlsxError("The sheet text must be a string.");
  text = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const all = text.split("\n");
  const chunks = [];
  let name0 = null;
  let at = 0;
  for (;;) {
    // A sheet that holds a tab is tab-separated. Where it ends depends on which cells open a
    // quote, which depends on the delimiter: look as a comma sheet first, and again if it has a tab.
    let end = sheetEnd(all, at, ",");
    if (all.slice(at, end).some((l) => l.indexOf("\t") >= 0)) end = sheetEnd(all, at, "\t");
    chunks.push({ name: name0, lines: all.slice(at, end) });
    if (end >= all.length) break;
    name0 = headingName(all[end]);
    at = end + 1;
  }
  const sheets = [];
  for (let k = 0; k < chunks.length; k++) {
    const ch = chunks[k];
    const body = ch.lines.join("\n");
    if (ch.name === null && chunks.length > 1 && body.trim() === "") continue; // nothing before the first heading
    const name = ch.name === null ? "Sheet1" : ch.name;
    const rows = parseTable(body, body.indexOf("\t") >= 0 ? "\t" : ",", name);
    while (rows.length && rows[rows.length - 1].length === 0) rows.pop();
    sheets.push({ name, rows });
  }
  return { sheets };
}

// The name in a heading line: "## name", and "# name" too unless the rest of the line holds a
// cell separator (then it is a row such as "# of attempts,3"). Null when the line is no heading.
function headingName(line) {
  // in two steps: one pattern for the hashes and blanks and the name together takes time
  // quadratic in a line of "#" and a long run of blanks, as it gives blanks back one by one
  const h = /^(#{1,2})[ \t]+/.exec(line);
  const m = h && /^(.*\S)[ \t]*$/.exec(line.slice(h[0].length));
  if (!m || (h[1] === "#" && /[,\t]/.test(m[1]))) return null;
  return m[1];
}

// The line where the sheet that starts at line `from` ends: the next heading that is not inside
// a quoted cell. delim is the delimiter the sheet is read with.
function sheetEnd(lines, from, delim) {
  let inQuote = false;
  for (let i = from; i < lines.length; i++) {
    if (!inQuote && headingName(lines[i]) !== null) return i;
    inQuote = endsInsideQuote(lines[i], inQuote, delim);
  }
  return lines.length;
}

// Where an unquoted formula cell of a comma-separated sheet ends, from its "=" at i: at the
// first comma or line end that is not inside parentheses, braces, brackets, text in "double
// quotes" or a 'quoted sheet name', so that =SUM(A1,B1) stays one cell. A quote that is never
// closed (or a bracket) holds the rest of the line, and checkFormula says so.
function formulaEnd(s, i, n) {
  let depth = 0;
  while (i < n) {
    const c = s.charCodeAt(i);
    if (c === 10) break;
    if (c === 34 || c === 39) {
      let j = i + 1;
      for (;;) {
        while (j < n && s.charCodeAt(j) !== c && s.charCodeAt(j) !== 10) j++;
        if (j >= n || s.charCodeAt(j) === 10) return j;
        if (s.charCodeAt(j + 1) === c) { j += 2; continue; }
        break;
      }
      i = j + 1;
      continue;
    }
    if (c === 40 || c === 123 || c === 91) depth++;
    else if ((c === 41 || c === 125 || c === 93) && depth > 0) depth--;
    else if (c === 44 && depth === 0) break;
    i++;
  }
  return i;
}

// Whether a line ends inside a quoted cell (a quote opens at the start of a cell). What starts
// a cell is the delimiter of the sheet; in a comma sheet a formula cell is skipped whole, as
// parseTable reads it (its text in quotes is not a quoted cell).
function endsInsideQuote(line, inQuote, delim) {
  const n = line.length;
  let i = 0;
  let atStart = !inQuote;
  while (i < n) {
    if (inQuote) {
      const j = line.indexOf("\"", i);
      if (j < 0) return true;
      if (line[j + 1] === "\"") { i = j + 2; continue; }
      inQuote = false;
      i = j + 1;
      atStart = false;
      continue;
    }
    const ch = line[i];
    if (atStart && ch === "\"") { inQuote = true; atStart = false; i++; continue; }
    if (atStart && ch === "=" && delim === ",") { i = formulaEnd(line, i, n); atStart = false; continue; }
    if (ch === delim) atStart = true;
    else if (ch !== " ") atStart = false;
    i++;
  }
  return inQuote;
}

// s from a to b without the spaces and tabs at both ends (and nothing else: a no-break space is
// text). A loop, not /[ \t]+$/ on the slice, which takes time quadratic in a long run of spaces
// inside the cell.
function trimBlanks(s, a, b) {
  while (a < b && (s.charCodeAt(a) === 32 || s.charCodeAt(a) === 9)) a++;
  while (b > a && (s.charCodeAt(b - 1) === 32 || s.charCodeAt(b - 1) === 9)) b--;
  return s.slice(a, b);
}

// The rows of one sheet's text; a cell in quotes may hold the delimiter, a quote (written
// twice) and line breaks.
function parseTable(s, delim, sheet) {
  const rows = [];
  let row = [];
  let i = 0;
  const n = s.length;
  const dc = delim.charCodeAt(0);
  const where = () => "Sheet \"" + sheet + "\", row " + (rows.length + 1);
  const last = (cells) => {
    while (cells.length && cells[cells.length - 1] === null) cells.pop();
    return cells;
  };
  for (;;) {
    let k = i;
    while (k < n && s.charCodeAt(k) === 32) k++;
    if (s.charCodeAt(k) === 34) {
      let j = k + 1;
      let out = "";
      for (;;) {
        const q = s.indexOf("\"", j);
        if (q < 0) throw new XlsxError(where() + ": a cell opens a quote that is never closed. Write a quote inside a quoted cell twice (\"\"), or take the quote away.");
        out += s.slice(j, q);
        if (s.charCodeAt(q + 1) === 34) { out += "\""; j = q + 2; continue; }
        j = q + 1;
        break;
      }
      while (j < n && s.charCodeAt(j) === 32) j++;
      if (j < n && s.charCodeAt(j) !== dc && s.charCodeAt(j) !== 10) {
        throw new XlsxError(where() + ": there is text right after the closing quote of a cell. To put a quote inside a quoted cell, write it twice (\"\").");
      }
      row.push(typeCell(out, true));
      i = j;
    } else {
      let j = i;
      // in a comma sheet a formula holds commas: =SUM(A1,B1), =IF(A1>1,"big","small")
      if (dc === 44 && s.charCodeAt(k) === 61) j = formulaEnd(s, k, n);
      else while (j < n && s.charCodeAt(j) !== dc && s.charCodeAt(j) !== 10) j++;
      row.push(typeCell(trimBlanks(s, i, j), false));
      i = j;
    }
    if (i >= n) { rows.push(last(row)); break; }
    if (s.charCodeAt(i) === dc) { i++; continue; }
    rows.push(last(row));
    row = [];
    i++;
  }
  return rows;
}

// ---------- writing: checks ----------

// Formulas that could contact another computer or run a program when the file is opened:
// WEBSERVICE, HYPERLINK and IMAGE fetch a web address, STOCKHISTORY, COPILOT, TRANSLATE and
// DETECTLANGUAGE send cell text to an online service, CUBE* open a data connection, and the
// rest run a program or a query.
const DENIED_FUNCTIONS = "WEBSERVICE|HYPERLINK|IMAGE|STOCKHISTORY|COPILOT|TRANSLATE|DETECTLANGUAGE|CUBE(?:VALUE|MEMBER|MEMBERPROPERTY|RANKEDMEMBER|SET|SETCOUNT|KPIMEMBER)|CALL|REGISTER\\.ID|REGISTER|EXEC|RTD|SQL\\.REQUEST";
const DANGEROUS_CALLS = new RegExp("(?:^|[^A-Za-z0-9_.])(?:_xl[a-z]+\\.)*(" + DENIED_FUNCTIONS + ")\\s*\\(", "i");
// A function passed by name, BYROW(A1:A9,WEBSERVICE), is stored in a file as _xleta.WEBSERVICE and
// Excel calls it with no "(" after it (checked in Excel: a fake server got the request). A denied
// word on its own is not refused: RTD is a column (RTD:RTD) and a sheet may be called Hyperlink.
// Any order of the _xl prefixes around _xleta. is refused (Excel read _xlfn._xleta.NAME and
// _xleta._xlfn.NAME as #VALUE!, but a prefix is never part of a real name). The writer does not
// spell a function passed by name as _xleta.NAME itself (the tool text says to write a LAMBDA);
// if it ever does, a denied name in that place must be refused before it is spelled.
const DANGEROUS_ETA = new RegExp("(?:^|[^A-Za-z0-9_.])(?:_xl[a-z]+\\.)*_xleta\\.(?:_xl[a-z]+\\.)*(" + DENIED_FUNCTIONS + ")(?![A-Za-z0-9_.])", "i");

// What takes the place of a text or a sheet name that is taken out of a formula.
const MASK = String.fromCharCode(1);

// Whether the character code ends an operand: a letter, digit, name character, ), }, % or #
// (the spill operator), or a text that was taken out.
const endsOperand = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 46 || c === 41 || c === 125 || c === 37 || c === 35 || c === 1 || c > 127;

// Whether the character code is part of a name or a number in a formula: a letter, a digit, _ . \ $
// and what is outside ASCII (but not a space of any kind).
const isNameCode = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 46 || c === 92 || c === 36 || (c > 127 && !/\s/.test(String.fromCharCode(c)));
const NUMBER_AT = /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const FRACTION_AT = /\d+\/(\d+)(?![\d.])/y;
// a cell address, A1 or $B$12: a name that is not a function
const CELL_ADDRESS = /^\$?[A-Za-z]{1,3}\$?\d+$/;

// A sheet name that starts with a digit needs no quotes in a formula: Excel reads 2024Data!A1 and
// 2024A:2024B!A1 as references (checked: SUM(2024Data!A1:A2) is calculated, and it is the same
// for 2024_Data, 1st, 3D, 2024.5Data and 2024A:2024B; .5Data!A1 and 2E+5Data!A1 do not open).
// Gives the index of the ! that ends such a name, starting at the digit at from, or -1.
function digitSheetEnd(s, from) {
  let k = from;
  while (k < s.length && isNameCode(s.charCodeAt(k))) k++;
  if (s[k] === ":") { // a 3-D reference: the second sheet name follows
    const second = ++k;
    while (k < s.length && isNameCode(s.charCodeAt(k))) k++;
    if (k === second || s[second] === ".") return -1; // (.5Data is not a name: it starts with the number .5)
  }
  return s[k] === "!" ? k : -1;
}

// The formula as Excel reads its quotes: a text in "double quotes" (a quote inside it written
// twice) and a 'sheet name' (an apostrophe inside it written twice) are each one piece, and a
// quote of the other kind inside is only a character. plain has the texts taken out and the
// sheet names left in; bare has both taken out; lone says that a 'single quoted' piece is not
// followed by ! (Python style text, 'big', or a sheet name without its reference).
function scanFormula(f, where) {
  let plain = "";
  let bare = "";
  let lone = false;
  let i = 0;
  for (;;) {
    let q = i;
    while (q < f.length && f.charCodeAt(q) !== 34 && f.charCodeAt(q) !== 39) q++;
    plain += f.slice(i, q);
    bare += f.slice(i, q);
    if (q >= f.length) break;
    const quote = f.charCodeAt(q);
    // a sheet name starts where a reference starts, not right after a name or a value
    if (quote === 39 && q > 0 && endsOperand(bare.charCodeAt(bare.length - 1))) {
      throw new XlsxError(where + ": the formula has an apostrophe that is not part of a quoted sheet name ('Sheet name'!A1). Put text in \"double quotes\".");
    }
    let j = q + 1;
    for (;;) {
      const e = f.indexOf(quote === 34 ? "\"" : "'", j);
      if (e < 0) {
        throw new XlsxError(where + (quote === 34 ? ": the formula has a text in quotes that is never closed." : ": the formula has a sheet name in single quotes that is never closed."));
      }
      if (f.charCodeAt(e + 1) === quote) { j = e + 2; continue; }
      j = e + 1;
      break;
    }
    if (quote === 39 && f.charCodeAt(j) !== 33) lone = true;
    plain += quote === 34 ? "\"\"" : f.slice(q, j);
    bare += MASK;
    i = j;
  }
  return { plain, bare, lone };
}

// A formula that Excel cannot read would make it report the file as damaged when it is opened.
// This is a light check of what is easy to get wrong, on the formula with its texts taken out.
// Each kind of formula below was tried in Excel 365 (Workbooks.Open on a file that holds it) and
// Excel failed to open the file; only SUM (A1:A2), with a space before the (, opens, as #NAME?.
// Parentheses and braces that match and are not empty, no operator without a value beside it
// (A1!=B1 has a ! with nothing after it), commas only inside parentheses and ; only inside
// {array constants}, at most 255 arguments in a call, a ) or a number or a text that is not
// followed right away by a name or a number (1SUM(1,2), SUM(1,2)A1; but not 2024Data!A1, which
// is a sheet that starts with a digit, see digitSheetEnd), and no space between a number, a text
// or TRUE/FALSE and the next value (IF(A1>1 AND B1<2,1,0): the space is only the intersection of
// two cell ranges).
function checkSyntax(bare, where) {
  const bad = (why) => new XlsxError(where + ": the formula is not valid, " + why + ". Excel would report the file as damaged. Check the parentheses and the operators; arguments are separated by commas and text goes in \"double quotes\".");
  const open = []; // the brackets that are open, the innermost last: [bracket, commas so far, whether it holds the arguments of a call, the name of that function in lower case]
  const bound = new Set(); // the names that LET and LAMBDA define, in lower case: LET(rng,A1:B2,rng (B1)) is an intersection, not a call
  let word = ""; // the last name that was read, and where it ended
  let wordEnd = -1;
  let depth = 0;
  let braces = 0;
  let prev = 0; // 0 nothing yet, 1 after ( or {, 2 after , or ;, 3 after an operator, 4 after anything else
  let op = ""; // the operator that prev 3 stands for
  let unary = false; // and it is a sign (+ - @) with no value before it
  let gap = 0; // how many spaces and line breaks since the last piece
  let oneSpace = false; // and they are one ordinary space
  let left = ""; // the last piece, if it was a value that is not a cell range: "n" number, "t" text, "b" TRUE or FALSE
  let whole = false; // and it was a number of digits only
  let name = ""; // the last piece, if it was a name that could be a function
  const n = bare.length;
  const noValue = (what) => bad(op === "!" ? "the ! after a sheet name has no cell or range after it" : what);
  const twoValues = () => bad("a space stands between two values (a number, a text or TRUE/FALSE and what follows it). A space only means the intersection of two cell ranges; join values with an operator such as & or +, and write AND(...) and OR(...) as functions");
  for (let i = 0; i < n; i++) {
    const c = bare[i];
    const code = bare.charCodeAt(i);
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || (code > 127 && /\s/.test(c))) { gap++; oneSpace = gap === 1 && c === " "; continue; } // a space is the intersection operator, or nothing
    const joined = gap > 0 && prev === 4; // a value, a space, and a value or a ( now
    const wasLeft = joined ? left : "";
    const wasWhole = joined && whole;
    const wasName = joined ? name : "";
    const mixedSpace = joined && oneSpace;
    gap = 0;
    left = "";
    whole = false;
    name = "";
    if (c === "(") {
      if (wasLeft) throw twoValues();
      if (wasName && !bound.has(wasName.toLowerCase())) throw bad("a space stands between " + wasName + " and the ( after it. Write " + wasName + "( with the ( right after the name, as in SUM(A1:A3)");
      const call = i > 0 && !joined && (isNameCode(bare.charCodeAt(i - 1)) || bare[i - 1] === ")");
      depth++;
      open.push(["(", 0, call, call && wordEnd === i ? word.replace(/^(?:_xl[a-z]+\.)+/i, "").toLowerCase() : ""]);
      prev = 1;
    } else if (c === "{") { braces++; open.push(["{", 0, false]); prev = 1; }
    else if (c === ")" || c === "}") {
      if (c === ")" ? --depth < 0 : --braces < 0) throw bad("a " + c + " has nothing before it to close");
      if (prev === 3) throw noValue("an operator stands right before a " + c);
      const top = open.pop();
      if (prev === 1 && c === ")" && top && top[0] === "(" && !top[2]) throw bad("there is nothing inside a pair of parentheses ()");
      if (isNameCode(bare.charCodeAt(i + 1))) throw bad("a " + c + " is followed right away by a name or a number, with no operator between them");
      prev = 4;
    } else if (c === ",") {
      if (depth === 0 && braces === 0) throw bad("a comma stands outside any parentheses");
      if (prev === 3) throw noValue("an operator stands right before a comma");
      const top = open[open.length - 1];
      if (top && top[2]) {
        // a name right before this comma that LET (the 1st, 3rd, ... argument) or LAMBDA (any) defines:
        // LET(name,value,name2,value2,result), LAMBDA(parameter,...,result); the result has no comma after it
        if ((top[3] === "lambda" || (top[3] === "let" && top[1] % 2 === 0)) && word && /^\s*$/.test(bare.slice(wordEnd, i))) bound.add(word.toLowerCase());
        if (++top[1] > 254) throw bad("a function has more than 255 arguments, which is the most Excel allows");
      }
      prev = 2;
    } else if (c === ";") {
      if (braces === 0) throw bad("a ; stands outside {array constants}, where arguments are separated by commas");
      prev = 2;
    } else if (c === "*" || c === "/" || c === "^" || c === "&" || c === "=" || c === "<" || c === ">") {
      if (prev === 3 && op === "!" && c === "=") throw bad("!= is not an operator in a formula; not equal is <>");
      if (prev < 4) throw noValue("the operator " + c + " has no value before it");
      const next = bare[i + 1];
      if ((c === "<" || c === ">") && next === "=") i++;
      else if (c === "<" && next === ">") i++;
      prev = 3;
      op = c;
    } else if (c === ":") {
      if (prev < 4) throw noValue("the operator : has no cell reference before it");
      prev = 3;
      op = c;
    } else if (c === "+" || c === "-" || c === "@") { unary = prev !== 4; prev = 3; op = c; }
    else if (c === "!") {
      // the ! of an error value (#REF!) ends a value; the ! of a sheet name needs a reference after it
      if (/#[A-Za-z0-9_/]+$/.test(bare.slice(Math.max(0, i - 16), i))) prev = 4;
      else if (prev < 4) throw noValue("a ! has no sheet name before it");
      else { prev = 3; op = c; }
    } else if (c === "?") {
      // a name may hold a ? and #NAME? is an error value, but a ? that stands alone is the
      // "condition ? a : b" of other languages
      if (!isNameCode(bare.charCodeAt(i - 1))) throw bad("a ? is not an operator in a formula; write IF(condition,value if true,value if false)");
      prev = 4;
    } else if (c === MASK) {
      const isText = bare[i + 1] !== "!"; // a sheet name is followed by !
      if (wasLeft || (joined && isText)) throw twoValues();
      if (isText && (isNameCode(bare.charCodeAt(i + 1)) || bare[i + 1] === "(")) throw bad("a text is followed right away by a name, a number or a (, with no operator between them");
      if (isText) left = "t";
      prev = 4;
    } else if ((code >= 48 && code <= 57) || (c === "." && bare.charCodeAt(i + 1) >= 48 && bare.charCodeAt(i + 1) <= 57)) {
      NUMBER_AT.lastIndex = i;
      const num = NUMBER_AT.exec(bare)[0];
      const end = i + num.length;
      const after = bare.charCodeAt(end);
      // 2024Data!A1: a sheet name that starts with a digit; it is a name, not a value, so it may
      // stand after a space (the intersection) but not after a number or a text
      const sheetEnd = code >= 48 && code <= 57 && isNameCode(after) ? digitSheetEnd(bare, i) : -1;
      if (sheetEnd >= 0) {
        if (wasLeft) throw twoValues();
        // Checked in Excel: it is read as a sheet wherever a letter name would be (after ( , an
        // operator that has a value before it, or a space), but -1st!A1, +1st!A1, 2*-1st!A1 and
        // 1:1st!A1 do not open, as Excel takes the 1 for a number there. Not allowed after : or @ either.
        const top = open[open.length - 1];
        const fits = prev === 0 || joined || ((prev === 1 || prev === 2) && top && top[0] === "(") ||
          (prev === 3 && (op === "+" || op === "-" ? !unary : "*/^&=<>".includes(op)));
        if (!fits) {
          const sheet = bare.slice(i, sheetEnd);
          throw bad("the sheet name " + sheet + " starts with a digit and is not quoted, and Excel does not read it as a sheet after a sign, a colon or an @. Write it in single quotes, as '" + sheet + "'!A1");
        }
        i = sheetEnd - 1;
        prev = 4;
        continue;
      }
      // 1:3 is a range of rows; its numbers are not values
      const row = after === 58 || bare[i - 1] === ":";
      // 1 1/2 is a mixed fraction, which Excel reads as 1.5: a whole number, one space, and a fraction
      // of whole numbers whose denominator is not 0
      FRACTION_AT.lastIndex = i;
      const fraction = FRACTION_AT.exec(bare);
      const mixed = wasLeft === "n" && wasWhole && mixedSpace && fraction !== null && Number(fraction[1]) > 0;
      if ((wasLeft || (joined && !row)) && !mixed) throw twoValues();
      if (isNameCode(after) || after === 40) throw bad("the number " + num + " is followed right away by letters, a dot or a (, with no operator between them");
      if (!row) { left = "n"; whole = /^\d+$/.test(num); }
      i = end - 1;
      prev = 4;
    } else if (isNameCode(code)) {
      let j = i + 1;
      while (j < n && isNameCode(bare.charCodeAt(j))) j++;
      const tok = bare.slice(i, j);
      const isBool = /^(?:TRUE|FALSE)$/i.test(tok);
      if (wasLeft || (joined && isBool && bare[j] !== "(")) throw twoValues();
      if (isBool) { if (bare[j] !== "(") left = "b"; }
      else if (tok.length > 1 && tok[0] !== "$" && bare[i - 1] !== ":" && !CELL_ADDRESS.test(tok)) name = tok;
      word = tok;
      wordEnd = j;
      i = j - 1;
      prev = 4;
    } else {
      if (c === "#" && /^#(?:N\/A|NAME\?)[A-Za-z0-9_]/i.test(bare.slice(i, i + 8))) throw bad("an error value (#N/A or #NAME?) is followed right away by letters, with no operator between them");
      // A1# (the cells a formula spills into) is typed in Excel, but a file spells it _xlfn.ANCHORARRAY(A1) and cannot be opened with the #
      if (c === "#" && prev === 4 && !joined) throw bad("the spill operator # (as in A1#) cannot be written here; give the range itself, such as A1:A10");
      prev = 4;
    }
  }
  if (depth > 0) throw bad("a ( is never closed");
  if (braces > 0) throw bad("a { is never closed");
  if (prev === 3) throw noValue("it ends with an operator");
}

function checkFormula(f, where) {
  const refuse = (what) => new XlsxError(where + ": the formula is not allowed because it " + what + ". A formula like that can contact another computer or run a program when the file is opened. Ask the user to type that formula into the spreadsheet by hand.");
  const { plain, bare, lone } = scanFormula(f, where);
  // a call is looked for outside every text and sheet name, which hold only data
  const m = DANGEROUS_CALLS.exec(bare);
  if (m) throw refuse("calls " + m[1].toUpperCase() + "()");
  const eta = DANGEROUS_ETA.exec(bare);
  if (eta) throw refuse("passes " + eta[1].toUpperCase() + " to another function by name");
  if (/\[/.test(plain)) throw refuse("refers to another workbook (or to a table, which a new workbook does not have)");
  if (/\\\\/.test(plain)) throw refuse("contains a network path (\\\\server)");
  if (/(?:^|[^A-Za-z0-9_.])(?:file|https?|ftp):/i.test(plain)) throw refuse("contains a web or file address");
  // outside the sheet names there must be no DDE link (name|topic!item)
  if (bare.indexOf("|") >= 0) throw refuse("contains a DDE link (name|topic!item)");
  // checked after the refusals above, so that a formula that is both is refused for the call
  if (lone) throw new XlsxError(where + ": the formula has text in single quotes that is not followed by !. Single quotes hold a sheet name ('Sheet name'!A1); put text in \"double quotes\".");
  checkSyntax(bare, where);
}

// Functions that a file must spell with a prefix (_xlfn.NAME) or Excel reads them as unknown
// names (#NAME?): the functions added after Excel 2007 that this tool knows. Checked against
// Excel 365: each of these is recognised with the prefix and is #NAME? without it, except the
// last names (FORECAST.ETS and its family, FILTERXML, FIELDVALUE), which follow the list of
// future functions in the file format and have not been tried in Excel. A function that is
// not listed is written as typed. FILTER and SORT take a longer prefix (_xlfn._xlws.), and
// without it Excel refuses the whole file.
const NEWER = new Set(("BETA.DIST BETA.INV BINOM.DIST BINOM.DIST.RANGE BINOM.INV CHISQ.DIST CHISQ.DIST.RT CHISQ.INV CHISQ.INV.RT CHISQ.TEST " +
  "CONFIDENCE.NORM CONFIDENCE.T COVARIANCE.P COVARIANCE.S EXPON.DIST F.DIST F.DIST.RT F.INV F.INV.RT F.TEST GAMMA GAMMA.DIST GAMMA.INV " +
  "GAMMALN.PRECISE HYPGEOM.DIST LOGNORM.DIST LOGNORM.INV MODE.MULT MODE.SNGL NEGBINOM.DIST NORM.DIST NORM.INV NORM.S.DIST NORM.S.INV " +
  "PERCENTILE.EXC PERCENTILE.INC PERCENTRANK.EXC PERCENTRANK.INC POISSON.DIST QUARTILE.EXC QUARTILE.INC RANK.AVG RANK.EQ STDEV.P STDEV.S " +
  "T.DIST T.DIST.2T T.DIST.RT T.INV T.INV.2T T.TEST VAR.P VAR.S WEIBULL.DIST Z.TEST SKEW.P AGGREGATE CEILING.MATH CEILING.PRECISE FLOOR.MATH " +
  "FLOOR.PRECISE ERF.PRECISE ERFC.PRECISE ACOT ACOTH COT COTH CSC CSCH SEC SECH ARABIC BASE DECIMAL COMBINA GAUSS PHI MUNIT PERMUTATIONA " +
  "BITAND BITOR BITXOR BITLSHIFT BITRSHIFT RRI PDURATION IMCOSH IMCOT IMCSC IMCSCH IMSEC IMSECH IMSINH IMTAN DAYS ISOWEEKNUM ISFORMULA " +
  "SHEET SHEETS FORMULATEXT NUMBERVALUE UNICHAR UNICODE IFNA XOR ENCODEURL FORECAST.LINEAR CONCAT TEXTJOIN IFS MAXIFS MINIFS SWITCH " +
  "XLOOKUP XMATCH SEQUENCE RANDARRAY UNIQUE SORTBY TEXTBEFORE TEXTAFTER TEXTSPLIT VSTACK HSTACK TOCOL TOROW WRAPCOLS WRAPROWS TAKE DROP " +
  "CHOOSECOLS CHOOSEROWS EXPAND ARRAYTOTEXT VALUETOTEXT REGEXTEST REGEXEXTRACT REGEXREPLACE TRIMRANGE " +
  "LET LAMBDA MAP REDUCE SCAN MAKEARRAY BYROW BYCOL ISOMITTED GROUPBY PIVOTBY PERCENTOF " +
  "FORECAST.ETS FORECAST.ETS.CONFINT FORECAST.ETS.SEASONALITY FORECAST.ETS.STAT FILTERXML FIELDVALUE").split(" "));
const NEWER_WS = new Set(["FILTER", "SORT"]);

// Functions whose result can be a whole range of values. A plain <f> is read by Excel as an
// old formula (shown as =@UNIQUE(...), one value, nothing spills); the cell must say it is a
// dynamic array formula (see sheetXml and metadataXml).
// Checked in the real Excel (Microsoft 365, 16.0 build 20625, 2026-12-10): a workbook with UNIQUE,
// SORT, SORTBY, FILTER, SEQUENCE, XLOOKUP, LET, MAP, TEXTSPLIT and SUM(UNIQUE(...)) written this
// way opened with every formula kept, the arrays spilled and the one-value formulas (XLOOKUP on
// one column, LET, SUM(UNIQUE)) gave their value. (The same open call fails for a workbook whose
// formula Excel cannot read, so it is a check for the repair prompt too.) A spilling function
// that is not on this list is written as a plain formula, which Excel shows with an @.
const SPILLS = new Set(("BYCOL BYROW CHOOSECOLS CHOOSEROWS DROP EXPAND FILTER GROUPBY HSTACK LET MAKEARRAY MAP MUNIT PIVOTBY RANDARRAY " +
  "REGEXEXTRACT SCAN SEQUENCE SORT SORTBY TAKE TEXTSPLIT TOCOL TOROW TRIMRANGE UNIQUE VSTACK WRAPCOLS WRAPROWS XLOOKUP").split(" "));

// The formula with its text in quotes and its quoted sheet names blanked, as long as it was.
function maskFormula(f) {
  let out = "";
  let i = 0;
  const n = f.length;
  while (i < n) {
    const ch = f[i];
    if (ch === "\"" || ch === "'") {
      let j = i + 1;
      for (;;) {
        j = f.indexOf(ch, j);
        if (j < 0) { j = n - 1; break; }
        if (f[j + 1] === ch) { j += 2; continue; }
        break;
      }
      out += "\u0001".repeat(j - i + 1);
      i = j + 1;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

// The formula as the file must spell it: newer function names with their prefix, and the
// names that LET and LAMBDA define with _xlpm. (a LET without it is a file Excel refuses).
// Returns { text, spill }: spill says that the formula calls a function from SPILLS.
function filePrefixes(f) {
  const m = maskFormula(f);
  const at = new Map(); // position -> the text to put in front of what is there
  const word = /[A-Za-z0-9_.\\\u0080-￿]/;
  const calls = /(?<![A-Za-z0-9_.\\\u0080-￿])(?:_xlfn\.)?(?:LET|LAMBDA)\s*\(/gi;
  let c;
  while ((c = calls.exec(m)) !== null) {
    const open = c.index + c[0].length - 1;
    const isLet = /let\s*\($/i.test(c[0]);
    let depth = 0;
    let braces = 0;
    let close = -1;
    const parts = [];
    let from = open + 1;
    for (let k = open; k < m.length && close < 0; k++) {
      const ch = m[k];
      if (ch === "(") depth++;
      else if (ch === "{") braces++;
      else if (ch === "}") braces--;
      else if (ch === ")" && --depth === 0) { close = k; parts.push(m.slice(from, k)); }
      else if (ch === "," && depth === 1 && braces === 0) { parts.push(m.slice(from, k)); from = k + 1; }
    }
    if (close < 0) continue;
    const names = new Set();
    let ok = true;
    parts.forEach((p, i) => {
      if (i === parts.length - 1 || (isLet && i % 2 === 1)) return; // the result, and the values of a LET
      const g = /^\s*\[?\s*(?:_xlpm\.)?([A-Za-z_\\][A-Za-z0-9_.]*)\s*\]?\s*$/.exec(p);
      if (g) names.add(g[1].toLowerCase());
      else ok = false;
    });
    if (!ok || !names.size) continue;
    const body = m.slice(open + 1, close);
    const tok = new RegExp(word.source + "+", "g");
    let t;
    while ((t = tok.exec(body)) !== null) {
      const pos = open + 1 + t.index;
      if (names.has(t[0].toLowerCase()) && m[pos - 1] !== "!") at.set(pos, "_xlpm.");
    }
  }
  const names = /[A-Za-z_\\\u0080-￿][A-Za-z0-9_.\\\u0080-￿]*(?=\s*\()/g;
  let n;
  let spill = false; // the formula calls a function whose result can be a range of values
  while ((n = names.exec(m)) !== null) {
    if (n.index > 0 && word.test(m[n.index - 1])) continue;
    if (SPILLS.has(n[0].replace(/^(?:_xl[a-z]+\.)+/i, "").toUpperCase())) spill = true;
    if (/^_xl/i.test(n[0]) || at.has(n.index)) continue;
    const up = n[0].toUpperCase();
    if (NEWER.has(up)) at.set(n.index, "_xlfn.");
    else if (NEWER_WS.has(up)) at.set(n.index, "_xlfn._xlws.");
  }
  if (!at.size) return { text: f, spill };
  let out = f;
  for (const pos of [...at.keys()].sort((a, b) => b - a)) out = out.slice(0, pos) + at.get(pos) + out.slice(pos);
  return { text: out, spill };
}

// Excel formats the result of =TODAY() and =DATE(...) as a date when the formula is typed in; a
// file has to say so. 0 plain, 2 date, 3 date and time: for a formula that is one such call.
function formulaStyle(f) {
  const m = maskFormula(f);
  const g = /^\s*(?:_xlfn\.)?(DATE|TODAY|EDATE|EOMONTH|DATEVALUE|WORKDAY|WORKDAY\.INTL|NOW)\s*\(/i.exec(m);
  if (!g) return 0;
  let depth = 0;
  for (let i = g[0].length - 1; i < m.length; i++) {
    if (m[i] === "(") depth++;
    else if (m[i] === ")" && --depth === 0) return m.slice(i + 1).trim() === "" ? (g[1].toUpperCase() === "NOW" ? 3 : 2) : 0;
  }
  return 0;
}

function checkName(name, at) {
  const bad = (why) => new XlsxError("Sheet " + at + ": the name \"" + name.slice(0, 40) + "\" is not allowed, " + why + ".");
  if (name.length < 1) throw new XlsxError("Sheet " + at + " has no name; a sheet name is 1 to 31 characters.");
  if (name.length > LIMITS.nameChars) throw bad("it is " + name.length + " characters and Excel allows 31");
  if (/[[\]:*?/\\]/.test(name)) throw bad("a sheet name cannot contain any of [ ] : * ? / \\");
  if (name.startsWith("'") || name.endsWith("'")) throw bad("it cannot begin or end with an apostrophe");
  if (name.toLowerCase() === "history") throw bad("\"History\" is a name Excel keeps for itself");
  if (name.trim() === "") throw bad("it is only spaces");
}

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// One cell of the structure: null for empty, else { k, v }: k is "n" number, "s" text, "b"
// boolean, "d" date (v = the serial, t = whether it has a time) or "f" formula.
function normCell(v, where) {
  if (v === null || v === undefined || v === "") return null;
  switch (typeof v) {
    case "number":
      if (!Number.isFinite(v)) throw new XlsxError(where + ": " + String(v) + " is not a number a spreadsheet can hold. Write it as text if it is meant as text.");
      // Excel reads a number this close to zero as 0 (checked), which would lose it silently
      if (v !== 0 && Math.abs(v) < 2.2250738585072014e-308) throw new XlsxError(where + ": " + String(v) + " is too close to zero for a spreadsheet, which would turn it into 0. Write 0, or write it as text.");
      return { k: "n", v };
    case "boolean":
      return { k: "b", v };
    case "string": {
      const s = X.clean(v).replace(/\r\n?/g, "\n");
      if (s.length > LIMITS.cellChars) throw new XlsxError(where + ": the text is " + s.length + " characters; a cell holds at most " + LIMITS.cellChars + ". Split it over several cells.");
      return s === "" ? null : { k: "s", v: s };
    }
    case "object": {
      if (Array.isArray(v)) break;
      const hasDate = hasOwn(v, "date");
      const hasFormula = hasOwn(v, "formula");
      if (hasDate && hasFormula) throw new XlsxError(where + ": a cell cannot be both a date and a formula.");
      if (hasDate) {
        const p = typeof v.date === "string" ? parseIso(v.date.trim()) : null;
        if (!p) throw new XlsxError(where + ": a date must look like 2026-01-15 or 2026-01-15T08:26:51 and be a real date.");
        if (p.y < 1900) throw new XlsxError(where + ": the date " + String(v.date).slice(0, 30) + " is before 1900-01-01, which a spreadsheet date cannot be. Write it as text with an apostrophe in front.");
        return { k: "d", v: serialOf(p.y, p.mo, p.d, p.seconds), t: p.time };
      }
      if (hasFormula) {
        if (typeof v.formula !== "string") throw new XlsxError(where + ": a formula must be text such as SUM(A1:A3).");
        const f = X.clean(v.formula).trim().replace(/^=\s*/, "");
        if (f === "") throw new XlsxError(where + ": the formula is empty.");
        if (f.length > LIMITS.formulaChars) throw new XlsxError(where + ": the formula is " + f.length + " characters; a formula holds at most " + LIMITS.formulaChars + ".");
        checkFormula(f, where);
        const written = filePrefixes(f);
        return { k: "f", v: written.text, s: formulaStyle(f), dyn: written.spill };
      }
      break;
    }
    default:
  }
  throw new XlsxError(where + ": a cell must be empty, a number, true/false, text, {\"date\": \"2026-01-15\"} or {\"formula\": \"SUM(A1:A3)\"}.");
}

// The structure checked and turned into what the writer needs.
function checkBook(book) {
  if (!book || typeof book !== "object" || !Array.isArray(book.sheets)) {
    throw new XlsxError("The workbook must be text with sections like \"## Sheet name\", or an object { sheets: [ { name, rows } ] }.");
  }
  if (book.sheets.length === 0) throw new XlsxError("The workbook has no sheets.");
  if (book.sheets.length > LIMITS.sheets) throw new XlsxError("A workbook can have at most " + LIMITS.sheets + " sheets here; this has " + book.sheets.length + ". Split the data over several files.");
  const seen = new Map();
  const out = [];
  let total = 0;
  let formulas = false;
  let dynamic = false;
  book.sheets.forEach((sh, si) => {
    if (!sh || typeof sh !== "object") throw new XlsxError("Sheet " + (si + 1) + " must be an object { name, rows }.");
    if (sh.name !== undefined && sh.name !== null && typeof sh.name !== "string") throw new XlsxError("Sheet " + (si + 1) + ": the name must be text.");
    const name = X.clean(typeof sh.name === "string" ? sh.name : "Sheet" + (si + 1)).replace(/[\r\n\t]/g, " ");
    checkName(name, "number " + (si + 1));
    const key = name.toLowerCase();
    if (seen.has(key)) throw new XlsxError("Two sheets are called \"" + name + "\" (sheet names are the same even when the capital letters differ). Give each sheet its own name.");
    seen.set(key, true);
    if (sh.header !== undefined && typeof sh.header !== "boolean") throw new XlsxError("Sheet \"" + name + "\": header must be true or false.");
    if (!Array.isArray(sh.rows)) throw new XlsxError("Sheet \"" + name + "\" needs rows: a list of rows, each a list of cells.");
    if (sh.rows.length > LIMITS.rows * 10) throw new XlsxError("Sheet \"" + name + "\" has " + sh.rows.length + " rows; a sheet holds at most " + LIMITS.rows + " here.");
    let nrows = sh.rows.length;
    const isEmptyRow = (r) => r === undefined || r === null || (Array.isArray(r) && r.every((c) => c === null || c === undefined || c === ""));
    while (nrows > 0 && isEmptyRow(sh.rows[nrows - 1])) nrows--;
    if (nrows > LIMITS.rows) throw new XlsxError("Sheet \"" + name + "\" has " + nrows + " rows; a sheet holds at most " + LIMITS.rows + " here. Split the data over several sheets.");
    const rows = new Array(nrows);
    for (let r = 0; r < nrows; r++) {
      const src = sh.rows[r];
      if (src === undefined || src === null) { rows[r] = []; continue; }
      if (!Array.isArray(src)) throw new XlsxError("Sheet \"" + name + "\", row " + (r + 1) + " must be a list of cells.");
      if (src.length > 4096) {
        if (!src.slice(LIMITS.cols).every((c) => c === null || c === undefined || c === "")) throw colsError(name, r + 1, src.length);
      }
      let w = Math.min(src.length, 4096);
      while (w > 0 && (src[w - 1] === null || src[w - 1] === undefined || src[w - 1] === "")) w--;
      if (w > LIMITS.cols) throw colsError(name, r + 1, w);
      const row = new Array(w);
      for (let c = 0; c < w; c++) {
        const cell = normCell(src[c], "Sheet \"" + name + "\", cell " + cellName(r + 1, c + 1));
        if (cell !== null) {
          row[c] = cell;
          total++;
          if (cell.k === "f") { formulas = true; if (cell.dyn) dynamic = true; }
        }
      }
      rows[r] = row;
    }
    if (total > LIMITS.cells) throw new XlsxError("A workbook can hold at most " + LIMITS.cells + " cells here; this one has more. Split the data over several files.");
    out.push({ name, header: sh.header !== false, rows });
  });
  return { sheets: out, formulas, dynamic };
}

const colsError = (name, row, n) =>
  new XlsxError("Sheet \"" + name + "\", row " + row + " has " + n + " columns; a sheet holds at most " + LIMITS.cols + " here. Turn the table on its side or split it over several sheets.");

// ---------- writing: the package ----------

const NS_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const NS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_PKG = "http://schemas.openxmlformats.org/package/2006/relationships";
const XML_HEAD = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n";

// Styles: 0 plain, 1 wrapped text, 2 date, 3 date and time, then the same four in bold (the
// header row).
const STYLES = XML_HEAD + "<styleSheet xmlns=\"" + NS_MAIN + "\">" +
  "<numFmts count=\"2\"><numFmt numFmtId=\"164\" formatCode=\"yyyy\\-mm\\-dd\"/><numFmt numFmtId=\"165\" formatCode=\"yyyy\\-mm\\-dd\\ hh:mm:ss\"/></numFmts>" +
  "<fonts count=\"2\"><font><sz val=\"11\"/><name val=\"Calibri\"/><family val=\"2\"/></font><font><b/><sz val=\"11\"/><name val=\"Calibri\"/><family val=\"2\"/></font></fonts>" +
  "<fills count=\"2\"><fill><patternFill patternType=\"none\"/></fill><fill><patternFill patternType=\"gray125\"/></fill></fills>" +
  "<borders count=\"1\"><border><left/><right/><top/><bottom/><diagonal/></border></borders>" +
  "<cellStyleXfs count=\"1\"><xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\"/></cellStyleXfs>" +
  "<cellXfs count=\"8\">" +
  [0, 1].map((font) => {
    const f = font ? " fontId=\"1\" applyFont=\"1\"" : " fontId=\"0\"";
    return "<xf numFmtId=\"0\"" + f + " fillId=\"0\" borderId=\"0\" xfId=\"0\"/>" +
      "<xf numFmtId=\"0\"" + f + " fillId=\"0\" borderId=\"0\" xfId=\"0\" applyAlignment=\"1\"><alignment wrapText=\"1\"/></xf>" +
      "<xf numFmtId=\"164\"" + f + " fillId=\"0\" borderId=\"0\" xfId=\"0\" applyNumberFormat=\"1\"/>" +
      "<xf numFmtId=\"165\"" + f + " fillId=\"0\" borderId=\"0\" xfId=\"0\" applyNumberFormat=\"1\"/>";
  }).join("") +
  "</cellXfs>" +
  "<cellStyles count=\"1\"><cellStyle name=\"Normal\" xfId=\"0\" builtinId=\"0\"/></cellStyles>" +
  "<dxfs count=\"0\"/><tableStyles count=\"0\" defaultTableStyle=\"TableStyleMedium2\" defaultPivotStyle=\"PivotStyleLight16\"/></styleSheet>";

// What a cell with cm="1" points at: one record of the type Excel uses for dynamic array
// formulas (XLDAPR), written the way Excel writes it.
const METADATA = XML_HEAD + "<metadata xmlns=\"" + NS_MAIN + "\" xmlns:xda=\"http://schemas.microsoft.com/office/spreadsheetml/2017/dynamicarray\">" +
  "<metadataTypes count=\"1\"><metadataType name=\"XLDAPR\" minSupportedVersion=\"120000\" copy=\"1\" pasteAll=\"1\" pasteValues=\"1\" merge=\"1\" splitFirst=\"1\" rowColShift=\"1\" clearFormats=\"1\" clearComments=\"1\" assign=\"1\" coerce=\"1\" cellMeta=\"1\"/></metadataTypes>" +
  "<futureMetadata name=\"XLDAPR\" count=\"1\"><bk><extLst><ext uri=\"{bdbb8cdc-fa1e-496e-a857-3c3f30c029c3}\"><xda:dynamicArrayProperties fDynamic=\"1\" fCollapsed=\"0\"/></ext></extLst></bk></futureMetadata>" +
  "<cellMetadata count=\"1\"><bk><rc t=\"1\" v=\"0\"/></bk></cellMetadata></metadata>";

// How many characters wide a text is when shown: a wide (CJK, emoji) character counts as 2.
function textWidth(s) {
  let w = 0;
  let line = 0;
  for (const ch of s) {
    if (ch === "\n") { if (line > w) w = line; line = 0; continue; }
    const c = ch.codePointAt(0);
    line += (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1f64f) ||
      (c >= 0x1f900 && c <= 0x1f9ff) || (c >= 0x20000 && c <= 0x3fffd) ? 2 : 1;
  }
  return line > w ? line : w;
}

// The shortest text that reads back as the same double (Excel writes E for the exponent).
function numberText(x) {
  return Object.is(x, -0) ? "0" : String(x).replace("e", "E");
}

// _x0041_ in text would be read by Excel as the character A, so its underscore is escaped.
const textOf = (s) => X.escape(s.indexOf("_x") < 0 ? s : s.replace(/_(?=x[0-9a-fA-F]{4}_)/g, "_x005F_"));

function sheetXml(sh, first, strings) {
  const rows = [];
  const widths = [];
  let minC = MAX_COL;
  let minR = 0;
  let maxC = 0;
  let maxR = 0;
  let any = false;
  for (let r = 0; r < sh.rows.length; r++) {
    const src = sh.rows[r];
    const bold = sh.header && r === 0 ? 4 : 0;
    let cells = "";
    for (let c = 0; c < src.length; c++) {
      const cell = src[c];
      if (!cell) continue;
      const ref = " r=\"" + colOf(c + 1) + (r + 1) + "\"";
      let w;
      let style = bold;
      switch (cell.k) {
        case "n": {
          const t = numberText(cell.v);
          w = t.length;
          cells += "<c" + ref + (style ? " s=\"" + style + "\"" : "") + "><v>" + t + "</v></c>";
          break;
        }
        case "b":
          w = 5;
          cells += "<c" + ref + (style ? " s=\"" + style + "\"" : "") + " t=\"b\"><v>" + (cell.v ? 1 : 0) + "</v></c>";
          break;
        case "d":
          style += cell.t ? 3 : 2;
          w = cell.t ? 19 : 10;
          cells += "<c" + ref + " s=\"" + style + "\"><v>" + numberText(cell.v) + "</v></c>";
          break;
        case "f":
          style += cell.s;
          w = cell.s === 3 ? 19 : cell.s ? 10 : 12;
          // a formula that can spill is a dynamic array formula of one cell, with the cell's metadata
          cells += "<c" + ref + (style ? " s=\"" + style + "\"" : "") + (cell.dyn ? " cm=\"1\"" : "") + ">" +
            (cell.dyn ? "<f t=\"array\" ref=\"" + colOf(c + 1) + (r + 1) + "\">" : "<f>") + textOf(cell.v) + "</f></c>";
          break;
        default: { // text, through the shared strings
          let idx = strings.map.get(cell.v);
          if (idx === undefined) { idx = strings.list.length; strings.map.set(cell.v, idx); strings.list.push(cell.v); }
          strings.count++;
          if (cell.v.indexOf("\n") >= 0) style += 1;
          w = textWidth(cell.v);
          cells += "<c" + ref + (style ? " s=\"" + style + "\"" : "") + " t=\"s\"><v>" + idx + "</v></c>";
        }
      }
      if (bold) w = Math.ceil(w * 1.15);
      if (!widths[c] || w > widths[c]) widths[c] = w;
      if (c + 1 > maxC) maxC = c + 1;
      if (c + 1 < minC) minC = c + 1;
      if (!any) minR = r + 1;
      maxR = r + 1;
      any = true;
    }
    if (cells) rows.push("<row r=\"" + (r + 1) + "\">" + cells + "</row>");
  }
  let cols = "";
  for (let c = 0; c < widths.length; c++) {
    if (!widths[c]) continue;
    const w = Math.min(60, Math.max(8.43, widths[c] + 2));
    cols += "<col min=\"" + (c + 1) + "\" max=\"" + (c + 1) + "\" width=\"" + w + "\" customWidth=\"1\"/>";
  }
  const pane = sh.header && any
    ? "<pane ySplit=\"1\" topLeftCell=\"A2\" activePane=\"bottomLeft\" state=\"frozen\"/><selection pane=\"bottomLeft\" activeCell=\"A2\" sqref=\"A2\"/>"
    : "";
  return XML_HEAD + "<worksheet xmlns=\"" + NS_MAIN + "\">" +
    "<dimension ref=\"" + (any ? rangeName(minR, minC, maxR, maxC) : "A1") + "\"/>" +
    "<sheetViews><sheetView" + (first ? " tabSelected=\"1\"" : "") + " workbookViewId=\"0\">" + pane + "</sheetView></sheetViews>" +
    "<sheetFormatPr defaultRowHeight=\"15\"/>" +
    (cols ? "<cols>" + cols + "</cols>" : "") +
    "<sheetData>" + rows.join("") + "</sheetData>" +
    "<pageMargins left=\"0.7\" right=\"0.7\" top=\"0.75\" bottom=\"0.75\" header=\"0.3\" footer=\"0.3\"/></worksheet>";
}

function buildXlsx(input) {
  try {
    return build(input);
  } catch (e) {
    if (e instanceof XlsxError) throw e;
    if (e instanceof ZipError) throw new XlsxError("The workbook is too large to write: " + e.message);
    throw new XlsxError("The workbook could not be written (" + (e && e.message ? e.message : String(e)) + ").");
  }
}

function build(input) {
  const book = checkBook(typeof input === "string" ? parseSheetsText(input) : input);
  const strings = { map: new Map(), list: [], count: 0 };
  const parts = book.sheets.map((sh, i) => ({ name: "xl/worksheets/sheet" + (i + 1) + ".xml", data: sheetXml(sh, i === 0, strings) }));
  const n = book.sheets.length;
  const sst = XML_HEAD + "<sst xmlns=\"" + NS_MAIN + "\" count=\"" + strings.count + "\" uniqueCount=\"" + strings.list.length + "\">" +
    strings.list.map((s) => "<si><t" + (/^\s|\s$|\n|\t/.test(s) ? " xml:space=\"preserve\"" : "") + ">" + textOf(s) + "</t></si>").join("") + "</sst>";
  const workbook = XML_HEAD + "<workbook xmlns=\"" + NS_MAIN + "\" xmlns:r=\"" + NS_REL + "\">" +
    "<bookViews><workbookView xWindow=\"0\" yWindow=\"0\" windowWidth=\"28800\" windowHeight=\"12300\" activeTab=\"0\"/></bookViews><sheets>" +
    book.sheets.map((sh, i) => "<sheet name=\"" + textOf(sh.name) + "\" sheetId=\"" + (i + 1) + "\" r:id=\"rId" + (i + 1) + "\"/>").join("") +
    "</sheets>" + (book.formulas ? "<calcPr calcId=\"191029\" fullCalcOnLoad=\"1\"/>" : "") + "</workbook>";
  const T = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
  const wbRels = XML_HEAD + "<Relationships xmlns=\"" + NS_PKG + "\">" +
    book.sheets.map((sh, i) => "<Relationship Id=\"rId" + (i + 1) + "\" Type=\"" + T + "worksheet\" Target=\"worksheets/sheet" + (i + 1) + ".xml\"/>").join("") +
    "<Relationship Id=\"rId" + (n + 1) + "\" Type=\"" + T + "styles\" Target=\"styles.xml\"/>" +
    "<Relationship Id=\"rId" + (n + 2) + "\" Type=\"" + T + "sharedStrings\" Target=\"sharedStrings.xml\"/>" +
    (book.dynamic ? "<Relationship Id=\"rId" + (n + 3) + "\" Type=\"" + T + "sheetMetadata\" Target=\"metadata.xml\"/>" : "") + "</Relationships>";
  const CT = "application/vnd.openxmlformats-officedocument.spreadsheetml.";
  const types = XML_HEAD + "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">" +
    "<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/>" +
    "<Override PartName=\"/xl/workbook.xml\" ContentType=\"" + CT + "sheet.main+xml\"/>" +
    book.sheets.map((sh, i) => "<Override PartName=\"/xl/worksheets/sheet" + (i + 1) + ".xml\" ContentType=\"" + CT + "worksheet+xml\"/>").join("") +
    "<Override PartName=\"/xl/styles.xml\" ContentType=\"" + CT + "styles+xml\"/>" +
    "<Override PartName=\"/xl/sharedStrings.xml\" ContentType=\"" + CT + "sharedStrings+xml\"/>" +
    (book.dynamic ? "<Override PartName=\"/xl/metadata.xml\" ContentType=\"" + CT + "sheetMetadata+xml\"/>" : "") +
    "<Override PartName=\"/docProps/core.xml\" ContentType=\"application/vnd.openxmlformats-package.core-properties+xml\"/>" +
    "<Override PartName=\"/docProps/app.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.extended-properties+xml\"/></Types>";
  const rootRels = XML_HEAD + "<Relationships xmlns=\"" + NS_PKG + "\">" +
    "<Relationship Id=\"rId1\" Type=\"" + T + "officeDocument\" Target=\"xl/workbook.xml\"/>" +
    "<Relationship Id=\"rId2\" Type=\"http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties\" Target=\"docProps/core.xml\"/>" +
    "<Relationship Id=\"rId3\" Type=\"" + T + "extended-properties\" Target=\"docProps/app.xml\"/></Relationships>";
  const core = XML_HEAD + "<cp:coreProperties xmlns:cp=\"http://schemas.openxmlformats.org/package/2006/metadata/core-properties\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmlns:dcterms=\"http://purl.org/dc/terms/\" xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\">" +
    "<dc:creator>Local LLM Chat</dc:creator><dcterms:created xsi:type=\"dcterms:W3CDTF\">2000-01-01T00:00:00Z</dcterms:created><dcterms:modified xsi:type=\"dcterms:W3CDTF\">2000-01-01T00:00:00Z</dcterms:modified></cp:coreProperties>";
  const app = XML_HEAD + "<Properties xmlns=\"http://schemas.openxmlformats.org/officeDocument/2006/extended-properties\"><Application>Local LLM Chat</Application></Properties>";
  return writeZip([
    { name: "[Content_Types].xml", data: types },
    { name: "_rels/.rels", data: rootRels },
    { name: "docProps/core.xml", data: core },
    { name: "docProps/app.xml", data: app },
    { name: "xl/workbook.xml", data: workbook },
    { name: "xl/_rels/workbook.xml.rels", data: wbRels },
    { name: "xl/styles.xml", data: STYLES },
    { name: "xl/sharedStrings.xml", data: sst },
    ...(book.dynamic ? [{ name: "xl/metadata.xml", data: METADATA }] : []),
    ...parts,
  ]);
}

module.exports = { readXlsx, buildXlsx, parseSheetsText, isXlsx, XlsxError, colName, colIndex, parseRange, LIMITS };
