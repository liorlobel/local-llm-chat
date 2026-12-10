"use strict";
// write_xlsx and write_pptx: create an Excel workbook or a PowerPoint presentation from text
// (xlsx.js and pptx.js build the files), or replace one. They are write tools like write_file:
// they run in the same worker, only in folders the user marked writable, with the same path
// checks, the same approval card with a look ahead ("check" mode) and a run that refuses to
// write when the file or the target changed after the user agreed, the same backup before an
// existing file is replaced, and the same all-or-nothing write. The checks and the writing are
// writetools.js's (passed in as `w`); this file adds what is particular to these two:
//  - the text is built into a file, then read back with the module's own reader before
//    anything is written: a file that cannot be read back is never saved;
//  - a replaced file is rebuilt from the text, not edited: what the text cannot hold
//    (formatting, charts, pictures, saved formula results) is lost. The card says so, and the
//    old file is kept as a backup;
//  - the read tools for these files are in officetools.js.
// This file does not require filetools.js or writetools.js when it loads (they require this
// one, for the tool definitions), only when a tool runs.

const path = require("path");

const SPECS = {
  write_xlsx: {
    ext: "xlsx", noun: "workbook", mod: "./xlsx", err: "XlsxError", readTool: "read_xlsx",
    keys: ["content", "contents", "text", "data", "body", "file_content", "new_content", "csv", "tsv", "sheets", "rows"],
    lost: "Formatting, charts, pictures, macros and the saved results of formulas in the old workbook are lost: " +
      "the new one is made from this text alone.",
  },
  write_pptx: {
    ext: "pptx", noun: "presentation", mod: "./pptx", err: "PptxError", readTool: "read_pptx",
    keys: ["content", "contents", "text", "data", "body", "file_content", "new_content", "slides", "outline", "markdown"],
    lost: "Pictures, charts, animations, the design and layout of the old presentation are lost: " +
      "the new one is made from this text alone.",
  },
};
const NAMES = Object.keys(SPECS);

function defs(fn, str) {
  const overwrite = { type: "boolean", description: "Replace the file if it already exists. Default: false." };
  return [
    fn("write_xlsx",
      "Create an Excel workbook (.xlsx) from text, or replace one, in a folder the user lets you write to. Missing folders on " +
        "the way are created. Write each sheet as a line \"## Sheet name\" followed by one line per row, with the cells separated by " +
        "commas (CSV) or by tabs; a single sheet needs no \"## \" line. Numbers, TRUE/FALSE and dates such as 2026-01-15 become " +
        "real numbers, booleans and dates; a cell starting with = is a formula, calculated when the file is opened in Excel: write it " +
        "without quotes even when it holds commas, =SUM(A1,B1), because a quoted \"=...\" is plain text. A function cannot be passed " +
        "by name: write =MAP(A1:A3,LAMBDA(x,ABS(x))), not =MAP(A1:A3,ABS). Start a cell with ' to keep it as plain text. " +
        "The first row of each sheet is the header (bold). Formatting, charts and pictures cannot be written; to read a workbook, " +
        "use read_xlsx.",
      {
        path: str("The .xlsx file to write: a full path, or a path relative to the chosen folders (the first folder where it " +
          "already exists, otherwise the first writable folder)."),
        content: str("The sheets as text: \"## Name\" lines and rows of cells."),
        overwrite,
      },
      ["path", "content"]),
    fn("write_pptx",
      "Create a PowerPoint presentation (.pptx) from text, or replace one, in a folder the user lets you write to. Missing folders " +
        "on the way are created. Start each slide with a line \"## Slide title\". Under it: \"- \" for bullets (indent two spaces " +
        "for each deeper level), \"1. \" for numbered items, plain lines for ordinary text, a table as lines with cells separated by " +
        "tabs (the first line is the header), and a line \"Notes:\" followed by the speaker notes. A first slide with only a title " +
        "and one more line becomes the title slide. Too much text for one slide is refused: split it. Pictures, charts and " +
        "animations cannot be written; to read a presentation, use read_pptx.",
      {
        path: str("The .pptx file to write: a full path, or a path relative to the chosen folders (the first folder where it " +
          "already exists, otherwise the first writable folder)."),
        content: str("The slides as text: \"## Title\" lines, each followed by that slide's lines."),
        overwrite,
      },
      ["path", "content"]),
  ];
}

// The text of the file. A small model sometimes sends the rows as a list instead of text; for a
// workbook that is accepted (rows of cells, or { sheets }) and checked by xlsx.js.
function contentOf(args, spec, w, ft) {
  const v = w.pick(args, spec.keys);
  if (v === undefined) throw new ft.ToolError("content is required.");
  if (v !== null && typeof v === "object" && spec.ext === "xlsx") {
    let json;
    try { json = JSON.stringify(v); } catch (e) { json = null; }
    if (json === undefined || json === null) throw new ft.ToolError("content must be text.");
    if (json.length > w.WRITE_LIMITS.contentChars) {
      throw new ft.ToolError("content is too long (" + ft.fmtNum(json.length) + " characters; the limit is " + ft.fmtNum(w.WRITE_LIMITS.contentChars) + ").");
    }
    // A list of sheets ({ name, rows }) is the sheets; any other list is the rows of one sheet.
    if (Array.isArray(v)) {
      const sheets = v.length > 0 && v.every((s) => s !== null && typeof s === "object" && !Array.isArray(s) && Array.isArray(s.rows));
      return { sheets: sheets ? v : [{ name: "Sheet1", rows: v }] };
    }
    return v;
  }
  return w.textValue(v, "content", w.WRITE_LIMITS.contentChars, false);
}

// What the file holds, from the module's own reading of the bytes: the card's and the
// reply's description, and the notes the model should hear (formulas not calculated yet).
function describe(name, m, buf, ft) {
  if (name === "write_xlsx") {
    const r = m.readXlsx(buf);
    const parts = r.sheets.map((s) => JSON.stringify(s.name) + " (" + ft.plural(s.rows, "row") + ", " + ft.plural(s.cols, "column") + ")");
    const shown = parts.length > 6 ? parts.slice(0, 6).join(", ") + ", and " + (parts.length - 6) + " more" : parts.join(", ");
    return { detail: ft.plural(r.sheets.length, "sheet") + ": " + shown, notes: r.notes || [] };
  }
  const r = m.readPptx(buf);
  // What the writer changed on the way (bullets nested deeper than 5 levels are moved up to 5)
  // travels with the buffer: the user hears it in the card, the model in the reply.
  const changed = Array.isArray(buf.notes) ? buf.notes : [];
  return { detail: ft.plural(r.slideCount, "slide") + (r.tables ? ", " + ft.plural(r.tables, "table") : ""), notes: changed, warnings: changed };
}

async function run(name, args, ctx, opts, w) {
  const ft = require("./filetools");
  const spec = SPECS[name];
  const t = await w.resolveForWrite(ft.arg(args, "path"), ctx, [spec.ext]);
  if (opts.mode !== "check") w.checkTarget(opts.expect, t.target);
  const content = contentOf(args, spec, w, ft);
  const overwrite = ft.boolArg(w.pick(args, ["overwrite", "force", "replace_existing"]));
  if (t.st && !overwrite) {
    throw new ft.ToolError("The file " + t.target + " already exists (" + ft.fmtSize(t.st.size) + "). To replace all of it, call " + name +
      " again with overwrite: true. " + spec.lost);
  }
  if (t.st && t.st.size > w.WRITE_LIMITS.replaceFileBytes) {
    throw new ft.ToolError(t.target + " is " + ft.fmtSize(t.st.size) + ", too large to replace with " + name + ".");
  }

  const m = require(spec.mod);
  let buf;
  try {
    buf = name === "write_xlsx" ? m.buildXlsx(content) : m.buildPptx(content);
  } catch (e) {
    if (e instanceof m[spec.err]) throw new ft.ToolError(e.message);
    throw new ft.ToolError("Making the " + spec.noun + " failed: " + String((e && e.message) || e));
  }
  let what;
  try {
    what = describe(name, m, buf, ft);
  } catch (e) {
    throw new ft.ToolError("The " + spec.noun + " that was made could not be read back, so nothing was written (" +
      String((e && e.message) || e) + "). Try simpler content.");
  }

  const action = t.st ? "Replace" : "Create";
  const text = typeof content === "string" ? content : JSON.stringify(content, null, 1);
  const card = {
    tool: name,
    action,
    path: t.target,
    exists: !!t.st,
    oldSize: t.st ? t.st.size : 0,
    newSize: buf.length,
    detail: what.detail,
    preview: ft.cutAt(text, w.WRITE_LIMITS.previewChars),
    previewCut: text.length > w.WRITE_LIMITS.previewChars ? text.length - ft.cutAt(text, w.WRITE_LIMITS.previewChars).length : 0,
  };
  if (t.folder.missing.length) card.newFolders = true;
  const warnings = (t.st ? ["This " + spec.noun + " is replaced by a new one made from the text below. " + spec.lost] : []).concat(what.warnings || []);
  if (warnings.length) card.warnings = warnings;
  if (opts.mode === "check") return Object.assign(ft.ok("", action + " " + t.name), { card, expect: w.expectOf(t.st, t.target) });

  const { target, saved } = await w.saveBytes(t, buf, ctx, opts);
  const lines = [(t.st ? "Replaced " : "Created ") + target + " (" + ft.fmtSize(buf.length) + "; " + what.detail + ")."];
  for (const n of what.notes) lines.push("Note: " + n);
  if (saved) lines.push("The previous version was saved as " + saved + ".");
  lines.push("To check the result, use " + spec.readTool + " on it.");
  return ft.ok(lines.join("\n"), (t.st ? "Replaced " : "Created ") + path.basename(target) + " (" + ft.fmtSize(buf.length) + ")");
}

module.exports = { defs, run, NAMES };
