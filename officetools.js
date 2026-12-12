"use strict";
// read_xlsx, read_pptx and read_pdf: the read tools for Excel workbooks, PowerPoint presentations
// and PDF documents (xlsx.js, pptx.js and pdf.js do the parsing; this file is the tool around
// them). Like the other read
// tools they run in the worker thread, only inside the folders the user chose, with every path
// going through resolveInside() (filetools.js), and they never change a file. The tools that
// write these files are in officewrite.js.
//
// This file does not require filetools.js when it loads (filetools.js requires this one, to
// add the tool definitions to its list), only when a tool runs.

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");

const OFFICE_LIMITS = {
  readBytes: 200 << 20,   // a file larger than this is not read
  formulaLines: 200,      // formulas listed in one reply
  mergedShown: 20,        // merged ranges listed per sheet
};

// What each read tool opens. The module's own check (is it really that kind of file?) comes
// after this one by name, which is only what the user sees in the folder.
const SPECS = {
  read_xlsx: {
    exts: ["xlsx", "xlsm", "xltx", "xltm"], label: ".xlsx", noun: "workbook", other: { pptx: "read_pptx", pdf: "read_pdf" },
    old: "xls", oldHint: "An older .xls file has to be saved as .xlsx first (in Excel: File > Save As).",
  },
  read_pptx: {
    exts: ["pptx", "pptm", "ppsx", "ppsm", "potx", "potm"], label: ".pptx", noun: "presentation", other: { xlsx: "read_xlsx", pdf: "read_pdf" },
    old: "ppt", oldHint: "An older .ppt file has to be saved as .pptx first (in PowerPoint: File > Save As).",
  },
  read_pdf: {
    exts: ["pdf"], label: ".pdf", noun: "PDF", other: { xlsx: "read_xlsx", xlsm: "read_xlsx", pptx: "read_pptx", pptm: "read_pptx", docx: "read_docx", docm: "read_docx" },
    old: null, oldHint: "",
  },
};
const OFFICE_READ_NAMES = Object.keys(SPECS);

function defs(fn, str) {
  return [
    fn("read_xlsx",
      "Read an Excel workbook (.xlsx): its sheets and cell values, as text. Each sheet comes as tab-separated rows, " +
        "every line starting with its row number; dates are shown as dates and formulas as their saved results. " +
        "Charts, pictures and formatting are not included. A big sheet comes in parts: the reply says which range to ask for next.",
      {
        path: str("The .xlsx file to read: a full path, or a path relative to the first allowed folder."),
        sheet: str("Sheet name, or its number (1 is the first). Default: all visible sheets."),
        range: str("Cells to read, such as \"A1:F50\", \"B3\", \"A:C\" or \"10:40\". Default: everything that is filled in."),
        show_formulas: { type: "boolean", description: "Also list the formulas of the cells that were read. Default: false." },
      },
      ["path"]),
    fn("read_pptx",
      "Read a PowerPoint presentation (.pptx): the text of every slide (titles, bullets, tables, speaker notes), as text. " +
        "Pictures and charts are shown only as [Picture] and [Chart] marks. Returns numbered lines; a long deck comes in parts: " +
        "call again with start_line to continue, or with slide to read one slide.",
      {
        path: str("The .pptx file to read: a full path, or a path relative to the first allowed folder."),
        slide: { type: "integer", description: "Read only this slide (1 is the first)." },
        start_line: { type: "integer", description: "First line to return. Default: 1." },
        end_line: { type: "integer", description: "Last line to return. Default: as many as fit." },
      },
      ["path"]),
    fn("read_pdf",
      "Read a PDF document (a paper, a report): its text, page by page, as numbered lines (\"## Page 3\" starts a page). " +
        "Tables and columns come out as lines of text in the order the file draws them; pictures are not read, and a scanned PDF has no text. " +
        "A long document comes in parts: call again with start_line to continue, or with pages to read some pages.",
      {
        path: str("The .pdf file to read: a full path, or a path relative to the first allowed folder."),
        pages: str("Pages to read, such as \"3\", \"3-5\", \"2,4-6\" or \"7-\" (to the end). Default: all pages."),
        start_line: { type: "integer", description: "First line to return. Default: 1." },
        end_line: { type: "integer", description: "Last line to return. Default: as many as fit." },
      },
      ["path"]),
  ];
}

// Other names small models use for these arguments.
const KEYS = {
  sheet: ["sheet", "sheet_name", "sheetname", "worksheet", "tab", "sheet_number", "sheet_index"],
  range: ["range", "cell_range", "cells", "area", "cell"],
  formulas: ["show_formulas", "formulas", "include_formulas", "with_formulas"],
  slide: ["slide", "slide_number", "slide_no", "page"],
  pages: ["pages", "page", "page_range", "page_numbers", "page_number", "page_no"],
};

function pick(args, keys) {
  for (const k of keys) {
    const v = args[k];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

// The file a read tool opens: checked by name, size and state, then read whole.
async function openFile(name, args, ctx) {
  const ft = require("./filetools");
  const spec = SPECS[name];
  const target = await ft.resolveInside(ft.arg(args, "path"), ctx);
  const st = await fsp.stat(target.real);
  const base = path.basename(target.shown);
  if (st.isDirectory()) throw new ft.ToolError(target.shown + " is a folder. Use list_directory to see what is in it.");
  if (!st.isFile()) throw new ft.ToolError(target.shown + " is not a regular file.");
  // A ._ sidecar (macOS) carries the name of a document and is none; kindOf says so on macOS only.
  if (ft.kindOf(base, ctx && ctx.platform) === "appledouble") throw new ft.ToolError(ft.kindMessage("appledouble", base));
  checkName(name, base, ft);
  return { ft, spec, target, st, base };
}

// The name's extension must be one this tool reads; the message says which tool does read it.
function checkName(name, base, ft) {
  const spec = SPECS[name];
  const ext = path.extname(base).slice(1).toLowerCase();
  if (spec.exts.includes(ext)) return;
  if (spec.other[ext]) throw new ft.ToolError(base + " is not " + a(spec.label) + " file. Use " + spec.other[ext] + " to read it.");
  if (spec.old && ext === spec.old) throw new ft.ToolError(base + " is an older Office file, which " + name + " cannot open. " + spec.oldHint);
  throw new ft.ToolError(base + " is not " + a(spec.label) + " file; " + name + " reads " + spec.label + " files only.");
}

const a = (label) => (/^\.[aeiou]/i.test(label) ? "an" : "a");

async function readBytes({ ft, spec, target, st, base }) {
  if (st.size > OFFICE_LIMITS.readBytes) {
    throw new ft.ToolError(base + " is " + ft.fmtSize(st.size) + ", too large to read (the limit is " + ft.fmtSize(OFFICE_LIMITS.readBytes) + ").");
  }
  if (ft.isOnlineOnly(st, undefined, base)) {
    const off = ft.offlineHint();
    throw new ft.ToolError(base + " is " + off.where + ", and reading it would download all of it. " + off.fix);
  }
  try {
    return await fsp.readFile(target.real);
  } catch (e) {
    throw new ft.ToolError("Cannot read " + target.shown + " (" + ft.codeOf(e) + ").");
  }
}

// ---------- read_xlsx ----------

async function readXlsxTool(args, ctx) {
  const f = await openFile("read_xlsx", args, ctx);
  const { ft, target, st, base } = f;
  const x = require("./xlsx");
  const sheetArg = pick(args, KEYS.sheet);
  const rangeArg = pick(args, KEYS.range);
  const formulas = ft.boolArg(pick(args, KEYS.formulas));
  const buf = await readBytes(f);
  let r;
  try {
    r = x.readXlsx(buf, {
      sheet: typeof sheetArg === "number" ? sheetArg : sheetArg === undefined ? undefined : String(sheetArg).trim(),
      range: rangeArg === undefined ? undefined : String(rangeArg).trim(),
      formulas,
    });
  } catch (e) {
    throw asToolError(e, x.XlsxError, ft, "Reading " + base + " failed");
  }

  const lines = [];
  const names = r.sheets.map((s) => s.index + " " + JSON.stringify(s.name) + " (" + (s.used || "empty") +
    (s.state !== "visible" ? ", " + (s.state === "veryHidden" ? "very hidden" : "hidden") : "") + ")");
  lines.push("Workbook " + target.shown + " (" + ft.fmtSize(st.size) + ", " + ft.plural(r.sheets.length, "sheet") + ")");
  lines.push("Sheets: " + names.join("; "));

  let chars = 0;
  let rows = 0;
  let stop = null; // { sheet, row, lastRow } where the reply ran out of room
  const room = (text) => rows > 0 && (rows >= ft.LIMITS.readLines || chars + text.length > ft.LIMITS.readChars);
  const add = (text) => { lines.push(text); chars += text.length + 8; rows++; };

  const shown = [];
  outer:
  for (const s of r.selected) {
    if (!s.lines.length) {
      lines.push("Sheet " + s.index + " " + JSON.stringify(s.name) + ": " + (rangeArg !== undefined ? "nothing in that range" : "no cells with content") + ".");
      shown.push(s);
      continue;
    }
    const cols = s.firstCol === s.lastCol ? "column " + s.firstCol : "columns " + s.firstCol + "-" + s.lastCol;
    lines.push("Sheet " + s.index + " " + JSON.stringify(s.name) + ", " + s.range + " (" + cols +
      "; cells are separated by tabs, each line starts with its row number):");
    const lastRow = s.lines[s.lines.length - 1].row;
    for (const l of s.lines) {
      const text = l.row + ": " + ft.cutAt(l.text, ft.LIMITS.lineChars) + (l.text.length > ft.LIMITS.lineChars ? " ... [line cut]" : "");
      if (room(text)) { stop = { sheet: s, row: l.row, lastRow }; break outer; }
      add(text);
    }
    shown.push(s);
    if (s.merged && s.merged.length) {
      const m = s.merged.slice(0, OFFICE_LIMITS.mergedShown).join(", ");
      lines.push("Merged cells: " + m + (s.merged.length > OFFICE_LIMITS.mergedShown ? ", and " + (s.merged.length - OFFICE_LIMITS.mergedShown) + " more" : ""));
    }
    if (s.truncated && s.truncated.message) lines.push("[" + s.truncated.message + "]");
    if (formulas && s.formulas && s.formulas.length) {
      lines.push("Formulas in " + JSON.stringify(s.name) + ":");
      for (const f1 of s.formulas.slice(0, OFFICE_LIMITS.formulaLines)) {
        lines.push(f1.cell + ": =" + f1.formula + (f1.value !== undefined && f1.value !== "" ? "   (" + f1.value + ")" : ""));
      }
      if (s.formulas.length > OFFICE_LIMITS.formulaLines) {
        lines.push("[" + ft.fmtNum(s.formulas.length - OFFICE_LIMITS.formulaLines) + " more formulas are not listed. Ask for a smaller range.]");
      }
    }
  }
  for (const n of r.notes || []) lines.push("Note: " + n);

  let tail;
  const rest = r.selected.filter((s) => !shown.includes(s) && (!stop || s !== stop.sheet));
  if (stop) {
    const s = stop.sheet;
    const more = "call read_xlsx with sheet=" + JSON.stringify(s.name) + " and range=\"" + s.firstCol + stop.row + ":" + s.lastCol + stop.lastRow + "\"";
    tail = "[Stopped before row " + stop.row + " of " + ft.fmtNum(stop.lastRow) + " in " + JSON.stringify(s.name) + ". More follows: " + more + "." +
      (rest.length ? " Sheets not shown yet: " + rest.map((q) => JSON.stringify(q.name)).join(", ") + "." : "") + "]";
  } else if (r.selected.length === 1) {
    tail = "[The whole " + (rangeArg !== undefined ? "range" : "sheet") + ".]";
  } else {
    tail = "[All " + r.selected.length + " sheets shown.]";
  }
  lines.push(tail);

  const what = r.selected.length === 1 ? ", sheet " + r.selected[0].name : "";
  const summary = "Read " + base + what + (stop ? ", partly" : "");
  return ft.ok(lines.join("\n"), summary);
}

// ---------- read_pptx ----------

async function readPptxTool(args, ctx) {
  const f = await openFile("read_pptx", args, ctx);
  const { ft, target, st, base } = f;
  const p = require("./pptx");
  const buf = await readBytes(f);
  let r;
  try { r = p.readPptx(buf); } catch (e) { throw asToolError(e, p.PptxError, ft, "Reading " + base + " failed"); }

  const all = r.text === "" ? [] : r.text.split("\n");
  const slideArg = ft.intArg(pick(args, KEYS.slide), "slide");
  let start = Math.max(1, ft.intArg(ft.arg(args, "start_line"), "start_line") || 1);
  const endArg = ft.intArg(ft.arg(args, "end_line"), "end_line");
  let end = endArg && endArg > 0 ? endArg : 0;
  if (slideArg !== undefined) {
    // By the slide's own number: r.slides holds only the slides that were read, so a slide
    // that could not be read, or is past a cut, shifts every later one if it is looked up by position.
    const s = r.slides.find((x) => x.index === slideArg);
    if (!s) {
      const has = "The presentation has " + ft.plural(r.slideCount, "slide");
      if (!(slideArg >= 1 && slideArg <= r.slideCount)) throw new ft.ToolError(has + "; there is no slide " + slideArg + ".");
      const lastRead = r.slides.length ? r.slides[r.slides.length - 1].index : 0;
      if (r.truncated && r.truncated.message && slideArg > lastRead) {
        throw new ft.ToolError("Slide " + slideArg + " was not read. " + r.truncated.message);
      }
      throw new ft.ToolError("Slide " + slideArg + " could not be read (its part is missing or damaged), so there is no text for it.");
    }
    start = s.firstLine;
    end = s.lastLine;
  }
  if (end && end < start) throw new ft.ToolError("end_line (" + end + ") is before start_line (" + start + ").");
  const head = "Presentation " + target.shown + " (" + ft.fmtSize(st.size) + ", " + ft.plural(r.slideCount, "slide") +
    (r.tables ? ", " + ft.plural(r.tables, "table") : "") + ")";
  const notes = (r.notes || []).map((n) => "Note: " + n);
  if (!all.length) return ft.ok(head + "\nThe presentation has no text.\n" + notes.join("\n"), "Read " + base + ": no text");
  if (start > all.length) throw new ft.ToolError("start_line " + start + " is past the end: the text has " + ft.plural(all.length, "line") + ".");

  const out = [];
  let chars = 0;
  let next = null;
  const to = end ? Math.min(all.length, end) : all.length;
  for (let i = start - 1; i < to; i++) {
    // A line over the limit is cut, and says so, as in read_file and read_xlsx.
    const text = ft.cutAt(all[i], ft.LIMITS.lineChars) + (all[i].length > ft.LIMITS.lineChars ? " ... [line cut]" : "");
    if (out.length && (out.length >= ft.LIMITS.readLines || chars + text.length > ft.LIMITS.readChars)) { next = i + 1; break; }
    out.push([i + 1, text]);
    chars += text.length + 8;
  }
  const first = out[0][0];
  const last = out[out.length - 1][0];
  let tail;
  if (next) tail = "[Lines " + first + "-" + last + " of " + ft.fmtNum(all.length) + ". More follows: call read_pptx with start_line=" + next + ".]";
  else if (first === 1 && last === all.length) tail = "[The whole presentation, " + ft.plural(all.length, "line") + ".]";
  else tail = "[Lines " + first + "-" + last + " of " + ft.fmtNum(all.length) + ".]";
  const truncated = r.truncated && r.truncated.message ? ["[" + r.truncated.message + "]"] : [];
  const text = [head, out.map(([n, t]) => n + ": " + t).join("\n"), ...notes, ...truncated, tail].join("\n");
  const summary = "Read " + base + (slideArg !== undefined ? ", slide " + slideArg : next || first > 1 ? ", lines " + first + "-" + last : " (whole presentation)");
  return ft.ok(text, summary);
}

// ---------- read_pdf ----------

// The pages argument: a number, text ("3-5"), or a list a model may send ([3, 4, 5]).
function pagesArg(args) {
  const v = pick(args, KEYS.pages);
  if (v === undefined) return undefined;
  return Array.isArray(v) ? v.join(",") : String(v);
}

async function readPdfTool(args, ctx) {
  const f = await openFile("read_pdf", args, ctx);
  const { ft, target, st, base } = f;
  const p = require("./pdf");
  const pages = pagesArg(args);
  const buf = await readBytes(f);
  if (!p.isPdf(buf)) throw new ft.ToolError(base + " does not look like a PDF (it has no %PDF header).");
  let r;
  try { r = p.readPdf(buf, { pages }); } catch (e) { throw asToolError(e, p.PdfError, ft, "Reading " + base + " failed"); }

  const all = r.text === "" ? [] : r.text.split("\n");
  let start = Math.max(1, ft.intArg(ft.arg(args, "start_line"), "start_line") || 1);
  const endArg = ft.intArg(ft.arg(args, "end_line"), "end_line");
  const end = endArg && endArg > 0 ? endArg : 0;
  if (end && end < start) throw new ft.ToolError("end_line (" + end + ") is before start_line (" + start + ").");
  const title = r.info && r.info.title ? ", \"" + r.info.title.slice(0, 120) + "\"" : "";
  const head = "PDF " + target.shown + " (" + ft.fmtSize(st.size) + ", " + ft.plural(r.pageCount, "page") + title + ")";
  const cutNote = r.truncated && r.truncated.message ? ["[" + r.truncated.message + "]"] : [];
  if (!all.length) return ft.ok([head, ...cutNote].join("\n"), "Read " + base + ": nothing read");
  if (start > all.length) throw new ft.ToolError("start_line " + start + " is past the end: the text has " + ft.plural(all.length, "line") + ".");

  const out = [];
  let chars = 0;
  let next = null;
  const to = end ? Math.min(all.length, end) : all.length;
  for (let i = start - 1; i < to; i++) {
    const text = ft.cutAt(all[i], ft.LIMITS.lineChars) + (all[i].length > ft.LIMITS.lineChars ? " ... [line cut]" : "");
    if (out.length && (out.length >= ft.LIMITS.readLines || chars + text.length > ft.LIMITS.readChars)) { next = i + 1; break; }
    out.push([i + 1, text]);
    chars += text.length + 8;
  }
  const first = out[0][0];
  const last = out[out.length - 1][0];
  const again = pages ? " (and the same pages)" : "";
  let tail;
  if (next) tail = "[Lines " + first + "-" + last + " of " + ft.fmtNum(all.length) + ". More follows: call read_pdf with start_line=" + next + again + ".]";
  else if (first === 1 && last === all.length) tail = "[" + (pages ? "The pages asked for" : "The whole document") + ", " + ft.plural(all.length, "line") + ".]";
  else tail = "[Lines " + first + "-" + last + " of " + ft.fmtNum(all.length) + ".]";
  const scan = r.noText > 0 && r.noText === r.pages.length
    ? ["[No page read has any text: this PDF is probably scanned (pictures of pages), and there is no way here to read pictures of text.]"] : [];
  const text = [head, out.map(([n, t]) => n + ": " + t).join("\n"), ...scan, ...cutNote, tail].join("\n");
  const what = pages ? ", pages " + pages : next || first > 1 ? ", lines " + first + "-" + last : " (whole document)";
  return ft.ok(text, "Read " + base + what);
}

// A module's own error carries a message for the model; anything else is a bug worth seeing.
function asToolError(e, Own, ft, what) {
  if (e instanceof Own) return new ft.ToolError(e.message);
  return new ft.ToolError(what + ": " + String((e && e.message) || e));
}

// What the approval card needs beyond the path: the sheet and range, the slide, the lines. A
// call that would fail at once (a folder, the wrong kind of file) is answered with that error
// without asking the user. t is what resolveInside returned for the path.
function checkCard(name, args, t, ft) {
  if (t.stat.isDirectory()) throw new ft.ToolError(t.shown + " is a folder. Use list_directory to see what is in it.");
  checkName(name, path.basename(t.shown), ft);
  const card = {};
  if (name === "read_xlsx") {
    const sheet = pick(args, KEYS.sheet);
    const range = pick(args, KEYS.range);
    if (sheet !== undefined) card.sheet = String(sheet);
    if (range !== undefined) card.range = String(range);
    if (ft.boolArg(pick(args, KEYS.formulas))) card.formulas = true;
  } else if (name === "read_pdf") {
    const pages = pagesArg(args);
    if (pages !== undefined) {
      // The form of the list is checked here; which pages exist is only known once the file is read.
      const p = require("./pdf");
      try { p.checkPages(pages); } catch (e) { throw asToolError(e, p.PdfError, ft, "pages"); }
      card.pages = pages;
    }
    card.start = ft.intArg(ft.arg(args, "start_line"), "start_line") || null;
    card.end = ft.intArg(ft.arg(args, "end_line"), "end_line") || null;
  } else {
    const slide = ft.intArg(pick(args, KEYS.slide), "slide");
    if (slide !== undefined) card.slide = slide;
    card.start = ft.intArg(ft.arg(args, "start_line"), "start_line") || null;
    card.end = ft.intArg(ft.arg(args, "end_line"), "end_line") || null;
  }
  return card;
}

async function runReadTool(name, args, ctx) {
  return name === "read_xlsx" ? readXlsxTool(args, ctx) : name === "read_pdf" ? readPdfTool(args, ctx) : readPptxTool(args, ctx);
}

module.exports = { defs, OFFICE_READ_NAMES, OFFICE_LIMITS, runReadTool, checkCard, readXlsxTool, readPptxTool, readPdfTool };
