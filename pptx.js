"use strict";
// PowerPoint presentations (.pptx) for the Office-file tools: read one as text, write one from
// text. Plain Node, no dependencies, tested without Electron (test/pptx.test.js) and checked
// against the real PowerPoint (the files it writes open without a repair prompt).
//
// One text format serves both ways, so a model can read a deck, edit the text and write it back:
//
//   ## Slide 1: Cancer as an Infectious Disease      "## Slide N: title", or "## Slide N (hidden): title"
//   Team 7 - research proposal                       a plain line: ordinary text (the subtitle on a title slide)
//
//   ## Slide 2: Aims
//   - First aim                                      "- " is a bullet; two spaces of indent per deeper level (1-5)
//     - Sub point
//   1. Numbered item                                 "1. " is a numbered item (a list counts on from its first number)
//   Notes: Speaker notes for slide two.              "Notes:" starts the speaker notes, up to the next slide
//
//   ## Slide 3: Results table
//   Gene<TAB>Fold change                             two or more lines with tabs are a table (first row = header);
//   radD<TAB>2.4                                     "| a | b |" lines are a table too (a "| --- |" line is dropped)
//
// The writer also accepts "## title", "# title" and a "---" line followed by the title line; it
// ignores the number in "Slide N:"; text before the first header becomes slide 1 without a title.
// "* " and "a bullet sign" also start a bullet. What the reader cannot show is marked by a line
// of its own: [Picture: alt text], [Chart: title], [Diagram] (followed by "- " lines with the
// text of the SmartArt), [Embedded object], [Video], [Audio]. The writer cannot write those and
// treats such a line as plain text. A plain line that would be read as something else (one
// starting with #, ---, Notes:, a bullet sign or a number) is written with a backslash in front
// by the reader and the writer takes the backslash off, so the text survives a round trip.
//
// The writer makes a 16:9 deck with one master and four layouts named as Office names them
// (Title Slide, Title and Content, Title Only, Blank), uses placeholders for titles and text,
// picks the font size from the amount of text, and refuses (with a message that says which
// slide) text that would not fit: it never overflows and never splits a slide by itself. It
// writes no links, pictures or other external parts.

const { readZip, writeZip, isZip, ZipError } = require("./zip");
const X = require("./xml");

const LIMITS = {
  // what the writer takes
  writeSlides: 500,
  writeLines: 100,          // lines of text on one slide (the rows of a table are not lines)
  writeSlideChars: 50000,   // all the text of one slide, its table included
  writeNotesChars: 20000,   // the speaker notes of one slide
  writeTableRows: 50,
  writeTableCols: 12,
  writeInputChars: 8000000, // the whole text
  levels: 5,                // bullet levels
  // what the reader shows
  readSlides: 2000,
  readShapes: 20000,        // shapes on one slide
  readCells: 20000,         // table cells on one slide
  readChars: 400000,        // the whole text
  readSlideChars: 50000,    // the text of one slide
  readNotesChars: 20000,    // the notes of one slide
};

class PptxError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = "PptxError";
    if (cause) this.cause = cause;
  }
}

const LABEL = ".pptx";
const plural = (n, one, many) => n.toLocaleString("en-US") + " " + (n === 1 ? one : many || one + "s");
const fmt = (n) => n.toLocaleString("en-US");
const isPptx = (buf) => isZip(buf);

// Errors from the container or the XML scanner already carry a message for the model; anything
// else is a bug, kept as `cause` so tests (and the log) can see it.
function asPptxError(e, what) {
  if (e instanceof PptxError) return e;
  if (e instanceof ZipError || e instanceof X.XmlError) return new PptxError(e.message, e);
  return new PptxError(what + " (" + String((e && e.message) || e) + "). Ask the user to check that the file opens in PowerPoint.", e);
}

// ============================================================================================
// Text helpers shared by the reader and the writer
// ============================================================================================

const MARKER = /^\[(?:Picture|Chart|Diagram|Embedded object|Video|Audio)(?::[^\]]*)?\]$/;
// A plain line that the writer would take for something else (a bullet sign alone on a line too).
const SPECIAL_START = /^\\*(?:#|---|notes:|[-*•](?:[ \t]|$)|\d{1,4}[.)][ \t]|\|)/i;

// Whitespace in one line of text: newlines, tabs and the like become spaces; characters XML
// cannot hold go. The line and paragraph separators (U+2028, U+2029) are among them, because
// the writer takes them for line breaks (LINE_BREAKS below).
const SPACE_RUN = new RegExp("[\\t\\r\\n\\v\\f" + String.fromCharCode(0x2028, 0x2029) + "]+", "g");
const flat = (s) => X.clean(s).replace(SPACE_RUN, " ");

// Whether text starts (by its first strongly directional letter) in a right-to-left script.
function isRtl(text) {
  for (const ch of String(text)) {
    if (/[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u.test(ch)) return true;
    if (/\p{L}/u.test(ch)) return false;
  }
  return false;
}

// ============================================================================================
// Reading
// ============================================================================================

const OLE2 = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const isOle2 = (buf) => buf.length >= 8 && OLE2.every((b, i) => buf[i] === b);

const OLE_MESSAGE = "That file is an old PowerPoint file (.ppt), or a presentation protected by a password. This tool reads only " +
  "unprotected .pptx files. Ask the user to open it in PowerPoint, remove the password if there is one, and use File > Save As > .pptx.";

// A part name from a relationship target: relative to the part that holds the relationship,
// absolute (/ppt/...), with ../ and . steps, and with %20-style escapes.
function resolvePart(from, target) {
  let t = String(target).replace(/\\/g, "/");
  try { t = decodeURIComponent(t); } catch (e) { /* keep it as written */ }
  const out = t.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const seg of t.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return out.join("/");
}

// The relationships of a part ("" for the package itself): id -> { kind, target, external }.
// kind is the last word of the type ("slide", "slideLayout", "notesSlide", ...).
function readRels(zip, part) {
  const map = new Map();
  const slash = part.lastIndexOf("/");
  const name = part.slice(0, slash + 1) + "_rels/" + part.slice(slash + 1) + ".rels";
  if (!zip.has(name)) return map;
  let root;
  try { root = X.parse(zip.text(name)); } catch (e) {
    if (e instanceof ZipError || e instanceof X.XmlError) return map; // a damaged list of links: none
    throw e;
  }
  for (const r of X.kids(root, "Relationship")) {
    const id = X.attr(r, "Id");
    const type = X.attr(r, "Type") || "";
    const target = X.attr(r, "Target");
    if (id === undefined || target === undefined || map.has(id)) continue;
    const external = /^external$/i.test(X.attr(r, "TargetMode") || "");
    map.set(id, { kind: type.slice(type.lastIndexOf("/") + 1), target: external ? target : resolvePart(part, target), external });
  }
  return map;
}

// The first element name of a part (to tell a presentation from a document or a workbook).
function rootName(text) {
  for (const t of X.tokens(text)) if (t.type === "open") return t.local;
  return "";
}

const NOT_PRESENTATION = {
  document: "That file is a Word document (.docx), not a PowerPoint presentation.",
  workbook: "That file is an Excel workbook (.xlsx), not a PowerPoint presentation.",
};

function openPackage(buf) {
  if (typeof buf === "string" || !buf || typeof buf.length !== "number") throw new PptxError("readPptx needs the bytes of the file.");
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (isOle2(buf)) throw new PptxError(OLE_MESSAGE);
  if (!isZip(buf)) throw new PptxError("That file is not a .pptx presentation: a .pptx file is a ZIP package and this is not one.");
  const zip = readZip(buf, LABEL);

  let main = "";
  for (const r of readRels(zip, "").values()) if (r.kind === "officeDocument" && !r.external) { main = r.target; break; }
  if (!main || !zip.has(main)) main = zip.has("ppt/presentation.xml") ? "ppt/presentation.xml" : "";
  if (!main) {
    if (zip.has("word/document.xml")) throw new PptxError(NOT_PRESENTATION.document);
    if (zip.has("xl/workbook.xml")) throw new PptxError(NOT_PRESENTATION.workbook);
    throw new PptxError("That .pptx file has no presentation in it (the main part is missing), so it may be damaged or not a PowerPoint file.");
  }
  return { zip, main };
}

// ---------- scanning the shapes of a slide ----------

// Containers a scan goes into; everything else in a slide is skipped. A shape is built as a
// small tree (the tree of one shape, never of the whole slide), so a slide with a hundred
// thousand shapes, or a table with a million cells, costs only what is read before the limit.
const HOLD = new Set(["sld", "notes", "cSld", "spTree", "grpSp", "AlternateContent", "Choice", "Fallback"]);
const SHAPE = new Set(["sp", "pic", "cxnSp", "graphicFrame"]);

const mk = (t) => ({ name: t.name, local: t.local, attrs: t.attrs, children: [], text: "", closed: false });

// Calls emit(shape tree) for each shape, groups opened up, in document order. Returns
// { cut, root }: cut is null, or why the scan stopped early ("shapes", "cells", "nodes",
// "tokens"); root holds the attributes of the root element.
function scanShapes(xml, opt, emit) {
  const result = { cut: null, root: null };
  let skip = 0;
  let shapes = 0;
  const holds = [];
  const alts = []; // per open AlternateContent: whether a branch was taken (only the first is read)
  let b = null;    // the shape being built: { root, stack, nodes, cells }
  try {
    for (const t of X.tokens(xml, { maxTokens: opt.maxTokens })) {
      if (b) {
        const top = b.stack[b.stack.length - 1];
        if (t.type === "text") { top.text += t.text; continue; }
        if (t.type === "open") {
          if (++b.nodes > opt.maxNodes) { result.cut = "nodes"; break; }
          const el = mk(t);
          top.children.push(el);
          if (t.self) el.closed = true;
          else b.stack.push(el);
          continue;
        }
        let k = b.stack.length - 1;
        while (k >= 0 && b.stack[k].name !== t.name) k--;
        if (k < 0) continue; // a close tag that matches nothing
        let over = false;
        while (b.stack.length > k) {
          const el = b.stack.pop();
          el.closed = true;
          if (el.local === "tc" && ++b.cells > opt.cellsLeft()) over = true;
        }
        if (over) { result.cut = "cells"; break; }
        if (!b.stack.length) {
          const done = b.root;
          b = null;
          emit(done);
        }
        continue;
      }
      if (t.type === "text") continue;
      if (t.type === "close") {
        if (skip) { skip--; continue; }
        for (let k = holds.length - 1; k >= 0; k--) {
          if (holds[k] !== t.local) continue;
          while (holds.length > k) if (holds.pop() === "AlternateContent") alts.pop();
          break;
        }
        continue;
      }
      if (skip) { if (!t.self) skip++; continue; }
      const L = t.local;
      if (!result.root) result.root = t.attrs;
      if (SHAPE.has(L)) {
        if (shapes >= opt.maxShapes) { result.cut = "shapes"; break; }
        shapes++;
        const root = mk(t);
        if (t.self) { root.closed = true; emit(root); } else b = { root, stack: [root], nodes: 1, cells: 0 };
        continue;
      }
      if ((L === "Choice" || L === "Fallback") && holds[holds.length - 1] === "AlternateContent") {
        if (alts[alts.length - 1]) { if (!t.self) skip = 1; continue; }
        alts[alts.length - 1] = true;
      }
      if (HOLD.has(L)) {
        if (!t.self) {
          holds.push(L);
          if (L === "AlternateContent") alts.push(false);
        }
        continue;
      }
      if (!t.self) skip = 1;
    }
  } catch (e) {
    if (!(e instanceof X.XmlError)) throw e;
    result.cut = result.cut || "tokens";
  }
  if (b) emit(b.root); // a shape cut short: what was read of it
  return result;
}

// ---------- text of paragraphs ----------

// The children of el, with an AlternateContent replaced by the children of its first Choice
// (else its Fallback): never both.
function* resolved(el) {
  for (const c of el.children) {
    if (c.local !== "AlternateContent") { yield c; continue; }
    const pick = c.children.find((k) => k.local === "Choice") || c.children.find((k) => k.local === "Fallback");
    if (pick) yield* pick.children;
  }
}

const runText = (r) => {
  let s = "";
  for (const c of r.children) if (c.local === "t") s += c.text;
  return s;
};

// The text of one paragraph on one line: runs joined, a line break as a space, slide-number and
// date fields left out.
function paraText(p) {
  let s = "";
  for (const c of resolved(p)) {
    if (c.local === "r") s += runText(c);
    else if (c.local === "br") s += " ";
    else if (c.local === "fld" && !/^(slidenum|datetime)/i.test(c.attrs.type || "")) s += runText(c);
  }
  return flat(s).trim();
}

const paragraphs = (txBody) => {
  const out = [];
  for (const c of resolved(txBody)) if (c.local === "p") out.push(c);
  return out;
};

// ---------- a layout's own bullets ----------

// The first words of a layout part name its layout, and which placeholders switch bullets off.
function layoutInfo(ctx, part) {
  let info = ctx.layouts.get(part);
  if (info) return info;
  info = { name: "", phs: null, buf: null };
  ctx.layouts.set(part, info);
  let buf;
  try { buf = ctx.zip.get(part); } catch (e) {
    if (e instanceof ZipError) return info;
    throw e;
  }
  if (!buf) return info;
  const head = buf.subarray(0, 65536).toString("utf8");
  const m = /<(?:[\w.-]+:)?cSld\b[^>]*?\bname\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(head);
  if (m) info.name = X.decode(m[1] !== undefined ? m[1] : m[2]).trim();
  if (buf.length <= 4 << 20) info.buf = buf;
  return info;
}

// Whether the layout turns the bullet off for this placeholder at this level.
function layoutNoBullet(info, ph, lvl) {
  if (!info) return false;
  if (info.phs === null) {
    info.phs = [];
    if (info.buf) {
      try {
        const root = X.parse(info.buf.toString("utf8"), { maxNodes: 200000 });
        const tree = X.find(root, "spTree");
        for (const sp of tree ? X.kids(tree, "sp") : []) {
          const nv = X.child(sp, "nvSpPr");
          const nvPr = nv && X.child(nv, "nvPr");
          const p = nvPr && X.child(nvPr, "ph");
          const tx = X.child(sp, "txBody");
          const ls = tx && X.child(tx, "lstStyle");
          if (!p || !ls) continue;
          const off = new Set();
          for (let k = 1; k <= 9; k++) {
            const l = X.child(ls, "lvl" + k + "pPr");
            if (l && X.child(l, "buNone")) off.add(k - 1);
          }
          info.phs.push({ type: p.attrs.type || "obj", idx: p.attrs.idx, off });
        }
      } catch (e) {
        if (!(e instanceof X.XmlError)) throw e;
      }
    }
    info.buf = null;
  }
  const hit = (ph.idx !== undefined && info.phs.find((q) => q.idx === ph.idx)) || info.phs.find((q) => q.type === ph.type);
  return !!hit && hit.off.has(lvl);
}

// ---------- one slide ----------

const SKIP_PH = new Set(["dt", "ftr", "sldNum", "hdr"]);
const bulletKind = (pPr) => {
  if (!pPr) return null;
  for (const c of pPr.children) {
    if (c.local === "buNone") return "none";
    if (c.local === "buAutoNum") return "num";
    if (c.local === "buChar" || c.local === "buBlip") return "bullet";
  }
  return null;
};

// A plain line that would be taken for markup is written with a backslash in front.
const plainLine = (text) => (SPECIAL_START.test(text) ? "\\" + text : text);

const alt = (nvCNv) => {
  const d = (nvCNv && (nvCNv.attrs.descr || nvCNv.attrs.title)) || "";
  const s = flat(d).replace(/\s+/g, " ").trim();
  return s.length > 300 ? s.slice(0, 300) + "..." : s;
};

// Whether a tab-separated row would be taken for something else by the writer, which looks at
// a line for a header, a rule, "Notes:", a bullet or a "| ... |" row before it looks for tabs.
function rowReadsAsMarkup(cells) {
  const line = cells.join("\t");
  const t = line.trim();
  return !t || HEADER.test(t) || RULE.test(t) || NOTES.test(t) || PIPE_ROW.test(t) || BULLET.test(line);
}

// Lines for a table: tab-separated rows, or "| a | b |" rows where tabs could not show it
// (one row, one column, a row that would read as a header, a bullet, "Notes:" and the like, an
// empty row).
function tableLines(rows) {
  let cols = 1;
  for (const r of rows) cols = Math.max(cols, r.length);
  const full = rows.map((r) => {
    const c = r.slice();
    while (c.length < cols) c.push("");
    return c;
  });
  const tabs = full.length >= 2 && cols >= 2 && !full.some(rowReadsAsMarkup);
  if (tabs) return full.map((r) => r.join("\t"));
  return full.map((r) => "| " + r.map((c) => c.replace(/\\/g, "\\\\").replace(/\|/g, "\\|")).join(" | ") + " |");
}

const cellText = (tc) => {
  const tx = X.child(tc, "txBody");
  if (!tx) return "";
  const parts = [];
  for (const p of paragraphs(tx)) {
    const s = paraText(p);
    if (s) parts.push(s);
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
};

function frameTable(tbl, st) {
  const rows = [];
  for (const tr of X.kids(tbl, "tr")) {
    if (!tr.closed) break; // cut short by the limit
    const cells = [];
    for (const tc of X.kids(tr, "tc")) {
      const merged = /^(1|true)$/i.test(tc.attrs.hMerge || "") || /^(1|true)$/i.test(tc.attrs.vMerge || "");
      cells.push(merged ? "" : cellText(tc));
    }
    st.cells += cells.length;
    rows.push(cells);
  }
  return rows;
}

// The title of a chart part, or "". A part is read once, however many frames point at it.
function chartTitle(ctx, part) {
  let title = ctx.charts.get(part);
  if (title === undefined) {
    title = readChartTitle(ctx, part);
    ctx.charts.set(part, title);
  }
  return title;
}

function readChartTitle(ctx, part) {
  let buf;
  try { buf = ctx.zip.get(part); } catch (e) {
    if (e instanceof ZipError) return "";
    throw e;
  }
  if (!buf || buf.length > 8 << 20) return "";
  try {
    const root = X.parse(buf.toString("utf8"), { maxNodes: 400000 });
    const chart = X.find(root, "chart");
    const title = chart && X.child(chart, "title");
    if (!title) return "";
    const parts = [];
    for (const e of X.walk(title)) if (e.local === "t" || e.local === "v") parts.push(e.text);
    return flat(parts.join(" ")).replace(/\s+/g, " ").trim();
  } catch (e) {
    if (e instanceof X.XmlError) return "";
    throw e;
  }
}

// The text of a SmartArt diagram: its cached drawing if the file has one, else its data model.
function diagramNodes(ctx, rels, ids) {
  const text = (part) => {
    try {
      const b = ctx.zip.get(part);
      return b && b.length <= 8 << 20 ? b.toString("utf8") : null;
    } catch (e) {
      if (e instanceof ZipError) return null;
      throw e;
    }
  };
  const nodesOf = (xml, shapeName) => {
    const out = [];
    try {
      const root = X.parse(xml, { maxNodes: 400000 });
      for (const e of X.walk(root)) {
        if (e.local !== shapeName) continue;
        const tx = X.child(e, shapeName === "sp" ? "txBody" : "t");
        if (!tx) continue;
        const s = paragraphs(tx).map(paraText).filter(Boolean).join(" ");
        if (s) out.push(s);
        if (out.length >= 500) break;
      }
    } catch (err) {
      if (!(err instanceof X.XmlError)) throw err;
    }
    return out;
  };
  // A part is read and parsed once, however many frames point at it: what is kept per part is
  // the id of its drawing and its nodes (ctx.models), and the nodes of a drawing (ctx.drawings).
  const dm = ids && rels.get(X.relAttr(ids, "dm") || "");
  if (!dm || dm.external) return [];
  let model = ctx.models.get(dm.target);
  if (model === undefined) {
    const dmXml = text(dm.target);
    const m = dmXml && /\brelId\s*=\s*"([^"]+)"/.exec(dmXml);
    model = dmXml ? { relId: m ? m[1] : null, nodes: null } : null;
    ctx.models.set(dm.target, model);
  }
  if (!model) return [];
  const dr = model.relId && rels.get(model.relId);
  if (dr && !dr.external) {
    let drawn = ctx.drawings.get(dr.target);
    if (drawn === undefined) {
      const drXml = text(dr.target);
      drawn = drXml ? nodesOf(drXml, "sp") : [];
      ctx.drawings.set(dr.target, drawn);
    }
    if (drawn.length) return drawn;
  }
  if (model.nodes === null) {
    // the data model: its points that are nodes (not the connections or the parts of layout)
    const out = [];
    try {
      const root = X.parse(text(dm.target) || "", { maxNodes: 400000 });
      for (const pt of X.walk(root)) {
        if (pt.local !== "pt" || (pt.attrs.type && pt.attrs.type !== "node")) continue;
        const t = X.child(pt, "t");
        const s = t ? paragraphs(t).map(paraText).filter(Boolean).join(" ") : "";
        if (s) out.push(s);
        if (out.length >= 500) break;
      }
    } catch (err) {
      if (!(err instanceof X.XmlError)) throw err;
    }
    model.nodes = out;
  }
  return model.nodes;
}

// Reads one slide part: { title, hidden, layout, lines, notes, cut, ... }.
function readSlide(ctx, part, n) {
  const buf = ctx.zip.get(part);
  if (!buf) return null;
  const xml = buf.toString("utf8");
  const rels = readRels(ctx.zip, part);
  let layoutPart = "";
  let notesPart = "";
  for (const r of rels.values()) {
    if (r.external) continue;
    if (r.kind === "slideLayout" && !layoutPart) layoutPart = r.target;
    else if (r.kind === "notesSlide" && !notesPart) notesPart = r.target;
  }
  const info = layoutPart ? layoutInfo(ctx, layoutPart) : null;
  const st = {
    title: null, lines: [], chars: 0, more: false, cells: 0, tableEnd: -1,
    pictures: 0, charts: 0, tables: 0, diagrams: 0, objects: 0, media: 0, deep: false, skipped: false,
  };
  const push = (line) => {
    if (st.chars + line.length + 1 > LIMITS.readSlideChars) {
      const room = LIMITS.readSlideChars - st.chars - 1;
      if (room > 20) st.lines.push(line.slice(0, room) + "...");
      st.chars = LIMITS.readSlideChars;
      st.more = true;
      return;
    }
    st.lines.push(line);
    st.chars += line.length + 1;
  };

  const doText = (el) => {
    const nv = X.child(el, "nvSpPr");
    const nvPr = nv && X.child(nv, "nvPr");
    const phEl = nvPr && X.child(nvPr, "ph");
    const ph = phEl ? { type: phEl.attrs.type || "obj", idx: phEl.attrs.idx } : null;
    if (ph && SKIP_PH.has(ph.type)) return;
    const tx = X.child(el, "txBody");
    if (!tx) return;
    const paras = paragraphs(tx);
    if (ph && (ph.type === "title" || ph.type === "ctrTitle") && st.title === null) {
      st.title = paras.map(paraText).filter(Boolean).join(" ").trim().slice(0, 2000);
      return;
    }
    const bulletsByDefault = !!ph && (ph.type === "body" || ph.type === "obj");
    const counters = []; // per level: the list under way, { first number, how many so far }
    const run = []; // the bullets of the run under way, { level, depth }: depth is how far in each is shown
    for (const p of paras) {
      const text = paraText(p);
      if (!text) continue;
      const pPr = X.child(p, "pPr");
      const lvl = pPr ? Math.min(8, Math.max(0, parseInt(pPr.attrs.lvl, 10) || 0)) : 0;
      let kind = bulletKind(pPr);
      if (kind === null) kind = bulletsByDefault && !layoutNoBullet(info, ph, lvl) ? "bullet" : "none";
      if (lvl > LIMITS.levels - 1) st.deep = true;
      // A bullet is shown at most one step (two spaces) in from the bullet it follows under: a
      // bigger gap (levels 1 and 3, nothing at 2) would print as four spaces, which the writer
      // reads as a four-space style (levels 1 and 2) and writes back one level up. Bullets of one
      // level stay at one depth, so siblings after a gap (levels 1, 3, 3) are not read as a chain.
      // A line with no bullet shows no indent and ends the run.
      const level = Math.min(lvl, LIMITS.levels - 1);
      let depth = 0;
      if (kind === "none") run.length = 0;
      else {
        while (run.length && run[run.length - 1].level > level) run.pop();
        const top = run[run.length - 1];
        if (top && top.level === level) depth = top.depth;
        else {
          depth = top ? top.depth + 1 : Math.min(level, 1);
          run.push({ level, depth });
        }
        if (depth < level) st.skipped = true;
      }
      const pad = "  ".repeat(depth);
      if (kind === "num") {
        counters.length = lvl + 1;
        // a different first number starts a new list, as PowerPoint numbers them
        const first = parseInt(X.child(pPr, "buAutoNum").attrs.startAt, 10) || 1;
        if (counters[lvl] === undefined || counters[lvl].first !== first) counters[lvl] = { first, n: first - 1 };
        counters[lvl].n++;
        push(pad + counters[lvl].n + ". " + text);
      } else {
        counters.length = Math.min(counters.length, lvl);
        push(kind === "bullet" ? pad + "- " + text : plainLine(text));
      }
      if (st.more) return;
    }
  };

  const doPicture = (el) => {
    const nv = X.child(el, "nvPicPr");
    const nvPr = nv && X.child(nv, "nvPr");
    let kind = "Picture";
    if (nvPr) {
      for (const c of nvPr.children) {
        if (c.local === "videoFile") kind = "Video";
        else if (c.local === "audioFile" || c.local === "wavAudioFile") kind = "Audio";
      }
    }
    if (kind === "Picture") {
      st.pictures++;
      const a = alt(nv && X.child(nv, "cNvPr"));
      push("[Picture" + (a ? ": " + a : "") + "]");
    } else {
      st.media++;
      push("[" + kind + "]");
    }
  };

  const doFrame = (el) => {
    const g = X.child(el, "graphic");
    const gd = g && X.child(g, "graphicData");
    if (!gd) return;
    const tbl = X.child(gd, "tbl");
    if (tbl) {
      const rows = frameTable(tbl, st);
      if (rows.length) {
        st.tables++;
        // a blank line ends the table: without it two tables one under the other are written back as one
        if (st.tableEnd === st.lines.length) push("");
        for (const line of tableLines(rows)) push(line);
        st.tableEnd = st.lines.length;
      }
      return;
    }
    const uri = gd.attrs.uri || "";
    const chart = X.child(gd, "chart");
    const ids = X.child(gd, "relIds");
    if (chart || /\/chart$/.test(uri)) {
      st.charts++;
      const rel = chart && rels.get(X.relAttr(chart, "id") || "");
      const title = rel && !rel.external ? chartTitle(ctx, rel.target) : "";
      push("[Chart" + (title ? ": " + title : "") + "]");
    } else if (ids || /\/diagram$/.test(uri)) {
      st.diagrams++;
      push("[Diagram]");
      for (const s of diagramNodes(ctx, rels, ids)) push("- " + s);
    } else if (/\/ole$/.test(uri) || X.find(gd, "oleObj")) {
      st.objects++;
      push("[Embedded object]");
    }
  };

  const scan = scanShapes(xml, {
    maxShapes: LIMITS.readShapes,
    maxNodes: 600000,
    maxTokens: 6000000,
    cellsLeft: () => LIMITS.readCells - st.cells,
  }, (el) => {
    if (st.more) return;
    if (el.local === "sp") doText(el);
    else if (el.local === "pic") doPicture(el);
    else if (el.local === "graphicFrame") doFrame(el);
  });

  const hidden = !!scan.root && /^(0|false)$/i.test(scan.root.show || "");
  const out = { title: st.title, hidden, layout: info ? info.name : "", lines: st.lines, notes: [], st, cut: scan.cut, moreText: st.more, notesCut: false };
  if (notesPart && ctx.zip.has(notesPart)) {
    // a notes part that many slides point at is read once, and so is the failure to read it
    let nt = ctx.notes.get(notesPart);
    if (nt === undefined) {
      try { nt = readNotes(ctx, notesPart); } catch (e) {
        if (!(e instanceof ZipError) && !(e instanceof X.XmlError)) throw e;
        nt = e;
      }
      ctx.notes.set(notesPart, nt);
    }
    if (nt instanceof X.XmlError) throw nt; // the slide is then left out, as it always was
    if (!(nt instanceof ZipError)) {
      out.notes = nt.paras;
      out.notesCut = nt.cut;
    }
  }
  return out;
}

// The speaker notes of a notes slide: the paragraphs of its body placeholder.
function readNotes(ctx, part) {
  const buf = ctx.zip.get(part);
  const paras = [];
  let chars = 0;
  let cut = false;
  if (!buf) return { paras, cut };
  scanShapes(buf.toString("utf8"), { maxShapes: 200, maxNodes: 300000, maxTokens: 2000000, cellsLeft: () => 0 }, (el) => {
    if (el.local !== "sp" || cut) return;
    const nv = X.child(el, "nvSpPr");
    const nvPr = nv && X.child(nv, "nvPr");
    const ph = nvPr && X.child(nvPr, "ph");
    if (!ph || ph.attrs.type !== "body") return;
    const tx = X.child(el, "txBody");
    if (!tx) return;
    for (const p of paragraphs(tx)) {
      const s = paraText(p);
      if (!s) continue;
      const add = s.length + (paras.length ? 1 : 0);
      if (chars + add > LIMITS.readNotesChars) {
        const room = LIMITS.readNotesChars - chars - (paras.length ? 1 : 0);
        if (room > 20) paras.push(s.slice(0, room) + "...");
        cut = true;
        return;
      }
      paras.push(s);
      chars += add;
    }
  });
  return { paras, cut };
}

// A note line: the backslash that keeps a header-like line from starting a slide.
const noteLine = (s) => (/^\\*(?:#|---)/.test(s) ? "\\" + s : s);

function readDeck(buf) {
  const { zip, main } = openPackage(buf);
  const mainText = zip.text(main);
  const rn = rootName(mainText);
  if (rn !== "presentation") {
    if (rn === "document") throw new PptxError(NOT_PRESENTATION.document);
    if (rn === "workbook") throw new PptxError(NOT_PRESENTATION.workbook);
    throw new PptxError("That .pptx file does not hold a presentation (its main part is " + (rn ? "a \"" + rn + "\" part" : "not readable XML") + "), so it may be damaged.");
  }
  const root = X.parse(mainText);
  const rels = readRels(zip, main);
  const list = X.child(root, "sldIdLst");
  const ids = list ? X.kids(list, "sldId") : [];
  const ctx = { zip, layouts: new Map(), charts: new Map(), models: new Map(), drawings: new Map(), notes: new Map() };
  const notes = [];
  const total = ids.length;

  const result = {
    text: "", slideCount: total, slides: [], tables: 0, pictures: 0, charts: 0, diagrams: 0, notes, truncated: null,
  };
  if (!total) notes.push("The presentation has no slides.");

  const lines = [];
  let chars = 0;
  let hidden = 0;
  let objects = 0;
  let media = 0;
  let deep = 0;
  let skipped = 0;
  const cache = new Map();
  const unread = [];
  const trim = [];
  let stopped = null;
  const readCount = Math.min(total, LIMITS.readSlides);
  for (let i = 0; i < readCount; i++) {
    const n = i + 1;
    const rel = rels.get(X.relAttr(ids[i], "id") || "");
    if (!rel || rel.external || !zip.has(rel.target)) { unread.push(n); continue; }
    let s = cache.get(rel.target);
    if (s === undefined) { // false is a slide that could not be read: not read again for each time it is listed
      try { s = readSlide(ctx, rel.target, n); } catch (e) {
        if (e instanceof ZipError || e instanceof X.XmlError) s = null;
        else throw e;
      }
      cache.set(rel.target, s || false);
    }
    if (!s) { unread.push(n); continue; }
    const body = s.lines.slice();
    const notesLines = [];
    s.notes.forEach((p, k) => notesLines.push(k === 0 ? "Notes: " + p : noteLine(p)));
    const size = body.reduce((a, l) => a + l.length + 1, 0) + notesLines.reduce((a, l) => a + l.length + 1, 0) + 40 + (s.title ? s.title.length : 0);
    if (result.slides.length && chars + size > LIMITS.readChars) { stopped = n; break; }
    const header = "## Slide " + n + (s.hidden ? " (hidden)" : "") + ":" + (s.title ? " " + s.title : "");
    if (lines.length) lines.push("");
    const firstLine = lines.length + 1;
    lines.push(header, ...body, ...notesLines);
    chars += size;
    result.slides.push({
      index: n, title: s.title || "", hidden: s.hidden, layout: s.layout, firstLine, lastLine: lines.length, notes: s.notes.join("\n"),
    });
    if (s.hidden) hidden++;
    result.tables += s.st.tables;
    result.pictures += s.st.pictures;
    result.charts += s.st.charts;
    result.diagrams += s.st.diagrams;
    objects += s.st.objects;
    media += s.st.media;
    if (s.st.deep) deep++;
    if (s.st.skipped) skipped++;
    if (s.cut === "shapes") trim.push("Slide " + n + " has more than " + fmt(LIMITS.readShapes) + " shapes; only the first " + fmt(LIMITS.readShapes) + " are shown.");
    else if (s.cut === "cells") trim.push("A table on slide " + n + " has more than " + fmt(LIMITS.readCells) + " cells; it is cut there and the rest of the slide is not shown.");
    else if (s.cut) trim.push("Slide " + n + " is larger than this tool reads; the rest of it is not shown.");
    if (s.moreText) trim.push("Slide " + n + " has more text than shown: only its first " + fmt(LIMITS.readSlideChars) + " characters are.");
    if (s.notesCut) trim.push("The notes of slide " + n + " are cut after " + fmt(LIMITS.readNotesChars) + " characters.");
  }

  result.text = lines.join("\n");
  if (hidden) notes.push(hidden === 1 ? "1 slide is hidden (marked \"(hidden)\" in its header)." : hidden + " slides are hidden (marked \"(hidden)\" in their headers).");
  if (result.pictures) notes.push("Pictures are not shown (" + result.pictures + " found); each is marked [Picture].");
  if (result.charts) notes.push("Charts are not shown (" + result.charts + " found); each is marked [Chart] with its title.");
  if (result.diagrams) notes.push("SmartArt diagrams are shown as [Diagram] and the text of their nodes (" + result.diagrams + " found).");
  if (objects) notes.push("Embedded objects are not shown (" + objects + " found); each is marked [Embedded object].");
  if (media) notes.push("Videos and audio are not shown (" + media + " found); each is marked.");
  if (deep) notes.push(deep === 1 ? "One slide has bullets nested deeper than 5 levels; they are shown at level 5." : deep + " slides have bullets nested deeper than 5 levels; they are shown at level 5.");
  if (skipped) notes.push(skipped === 1 ? "One slide has bullets that skip a level (level 1, then level 3); they are shown only one step in from the bullet above." : skipped + " slides have bullets that skip a level (level 1, then level 3); they are shown only one step in from the bullet above.");
  if (unread.length) {
    const show = unread.slice(0, 10).join(", ") + (unread.length > 10 ? " and " + (unread.length - 10) + " more" : "");
    notes.push((unread.length === 1 ? "Slide " : "Slides ") + show + (unread.length === 1 ? " could not be read (its part is missing or damaged) and is left out." : " could not be read (their parts are missing or damaged) and are left out."));
  }
  for (const m of trim) notes.push(m);

  let message = null;
  if (stopped !== null) {
    message = "The text of this presentation is longer than the " + fmt(LIMITS.readChars) + " characters this tool shows: slides " + stopped + " to " + total +
      " are not shown. Ask the user to split the presentation into smaller files to read the rest.";
  } else if (total > LIMITS.readSlides) {
    message = "The presentation has " + fmt(total) + " slides; only the first " + fmt(LIMITS.readSlides) + " are shown (" + fmt(total - LIMITS.readSlides) +
      " are left out). Ask the user to split the presentation into smaller files to read the rest.";
  }
  if (message) result.truncated = { message };
  return result;
}

// The presentation in `buf` (the bytes of a .pptx file) as text, in the format described at the
// top of this file. Throws a PptxError whose message says what is wrong with the file.
function readPptx(buf) {
  try {
    return readDeck(buf);
  } catch (e) {
    throw asPptxError(e, "That .pptx file could not be read");
  }
}

// ============================================================================================
// Parsing the text format
// ============================================================================================

const HEADER = /^(#{1,2})(?:[ \t]+(.*))?$/;
const SLIDE_PREFIX = /^Slide\s+\d+(\s*\(hidden\))?\s*:\s*(.*)$/i;
const RULE = /^-{3,}[ \t]*$/;
const BULLET = /^([ \t]*)[-*•][ \t]+(.*)$/;
const BARE_BULLET = /^[ \t]*[-*•][ \t]*$/;
const NUMBERED = /^([ \t]*)(\d{1,4})[.)][ \t]+(.*)$/;
const NOTES = /^notes:[ \t]*(.*)$/i;
const PIPE_ROW = /^\|.*\|$/;
const SEPARATOR_CELL = /^:?-{3,}:?$/;
const LINE_BREAKS = new RegExp("\\r\\n?|[\\n\\v\\f" + String.fromCharCode(0x2028, 0x2029) + "]", "g");

// "Slide 3 (hidden): title" and the like: { title, hidden }.
function headerTitle(raw) {
  const t = raw.trim();
  const m = SLIDE_PREFIX.exec(t);
  if (m) return { title: m[2].trim(), hidden: !!m[1] };
  return { title: t, hidden: false };
}

const splitPipes = (s) => {
  const cells = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && (s[i + 1] === "|" || s[i + 1] === "\\")) { cur += s[i + 1]; i++; } else if (c === "|") { cells.push(cur); cur = ""; } else cur += c;
  }
  cells.push(cur);
  return cells.slice(1, -1).map((x) => x.trim()); // between the outer pipes
};

// A line without the spaces (and carriage returns) at its end. A tab there is an empty cell, so
// it stays. A loop, not /[ \r]+$/: that takes time quadratic in a long run of spaces in the line.
function withoutSpacesAtEnd(line) {
  let e = line.length;
  while (e > 0 && (line.charCodeAt(e - 1) === 32 || line.charCodeAt(e - 1) === 13)) e--;
  return e === line.length ? line : line.slice(0, e);
}

// The deck in `text` as { slides: [{ title, hidden, blocks, notes }], notes } (see the top of
// this file). `notes` lists what was changed on the way (such as bullet levels that were too deep).
function parseSlidesText(text) {
  if (typeof text !== "string") throw new PptxError("The deck must be given as text.");
  if (text.length > LIMITS.writeInputChars) {
    throw new PptxError("The text is too long (" + fmt(text.length) + " characters; the limit is " + fmt(LIMITS.writeInputChars) + "). Split the deck into several files.");
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  // characters XML cannot hold are dropped first (a vertical tab or form feed is not a line break here)
  const lines = X.clean(text).replace(LINE_BREAKS, "\n").split("\n");
  const slides = [];
  const notes = [];
  let cur = null;
  let inNotes = false;
  let raw = [];      // the lines of the current slide, before the levels are worked out
  let table = null;  // { kind: "tab" | "pipe", lines: [] }

  const flushTable = () => {
    if (!table) return;
    const t = table;
    table = null;
    if (t.kind === "tab" && t.lines.length < 2) {
      for (const l of t.lines) body(l.replace(/\t/g, " "));
      return;
    }
    let rows;
    if (t.kind === "tab") rows = t.lines.map((l) => l.split("\t").map((c) => flat(c).trim()));
    else {
      rows = t.lines.map((l) => splitPipes(flat(l).trim()));
      if (rows.length > 1 && rows[1].length && rows[1].every((c) => SEPARATOR_CELL.test(c))) rows.splice(1, 1);
    }
    raw.push({ type: "table", rows });
  };

  const finish = () => {
    flushTable();
    if (!cur) return;
    // the indent of one level: two spaces, or four where every nested line is indented by fours
    const indents = raw.filter((b) => b.indent > 0).map((b) => b.indent);
    const unit = indents.length && indents.every((n) => n % 4 === 0) ? 4 : 2;
    let deep = false;
    cur.blocks = raw.map((b) => {
      if (b.type === "table") return b;
      let level = 1;
      if (b.type !== "paragraph") level = Math.floor(b.indent / unit) + 1;
      if (level > LIMITS.levels) { level = LIMITS.levels; deep = true; }
      return b.type === "number" ? { type: b.type, level, text: b.text, start: b.start } : { type: b.type, level, text: b.text };
    });
    if (deep) notes.push("Slide " + slides.length + ": bullets nested deeper than " + LIMITS.levels + " levels were moved up to level " + LIMITS.levels + ".");
    raw = [];
  };

  const start = (title, hidden) => {
    finish();
    if (slides.length >= LIMITS.writeSlides) {
      throw new PptxError("The text has more than " + LIMITS.writeSlides + " slides; at most " + LIMITS.writeSlides + " are allowed. Split the deck into several files.");
    }
    cur = { title: flat(title).trim(), hidden: !!hidden, blocks: [], notes: [] };
    slides.push(cur);
    inNotes = false;
  };

  // one line of body text that is not a table row
  function body(line) {
    const s = flat(line).trimEnd(); // not /\s+$/, which takes time quadratic in a long run of spaces in the line
    if (!s.trim()) return;
    let m = BULLET.exec(s);
    if (m) {
      raw.push({ type: "bullet", indent: m[1].replace(/\t/g, "    ").length, text: m[2].trim() });
      return;
    }
    if (BARE_BULLET.test(s)) return;
    m = NUMBERED.exec(s);
    if (m) {
      raw.push({ type: "number", indent: m[1].replace(/\t/g, "    ").length, text: m[3].trim(), start: parseInt(m[2], 10) });
      return;
    }
    const t = s.trim();
    raw.push({ type: "paragraph", indent: 0, text: /^\\+(?:#|---|notes:|[-*•](?:[ \t]|$)|\d{1,4}[.)][ \t]|\|)/i.test(t) ? t.slice(1) : t });
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) { flushTable(); continue; }
    let h = HEADER.exec(trimmed);
    if (h) {
      const t = headerTitle(h[2] || "");
      start(t.title, t.hidden);
      continue;
    }
    if (RULE.test(trimmed)) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      if (j >= lines.length) continue;
      h = HEADER.exec(lines[j].trim());
      if (h || RULE.test(lines[j].trim())) continue; // a separator in front of a header
      const t = headerTitle(lines[j]);
      start(t.title, t.hidden);
      i = j;
      continue;
    }
    if (!cur) start("", false);
    if (inNotes) {
      const s = flat(line).trim();
      cur.notes.push(/^\\+(?:#|---)/.test(s) ? s.slice(1) : s);
      continue;
    }
    const nm = NOTES.exec(trimmed);
    if (nm) {
      flushTable();
      inNotes = true;
      const s = flat(nm[1]).trim();
      if (s) cur.notes.push(s);
      continue;
    }
    // table rows: lines with tabs (not bullets), or lines between pipes
    const bulletLike = BULLET.test(line);
    const kind = PIPE_ROW.test(trimmed) ? "pipe" : line.includes("\t") && !bulletLike ? "tab" : null;
    if (kind) {
      if (table && table.kind !== kind) flushTable();
      if (!table) table = { kind, lines: [] };
      table.lines.push(kind === "tab" ? withoutSpacesAtEnd(line) : line);
      continue;
    }
    flushTable();
    body(line);
  }
  finish();
  return { slides, notes };
}

// ============================================================================================
// Checking a deck before it is written
// ============================================================================================

const asText = (v, what) => {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  throw new PptxError(what + " must be text.");
};

const BLOCK_TYPES = new Set(["bullet", "number", "paragraph", "table"]);

// A deck given as a structure: checked and copied into the shape parseSlidesText returns.
function checkStructure(input) {
  if (input.slides.length > LIMITS.writeSlides) {
    throw new PptxError("The deck has " + fmt(input.slides.length) + " slides; at most " + LIMITS.writeSlides + " are allowed. Split it into several files.");
  }
  const slides = input.slides.map((s, i) => {
    const n = i + 1;
    if (!s || typeof s !== "object" || Array.isArray(s)) throw new PptxError("Slide " + n + " must be an object with a title and blocks.");
    if (s.blocks !== undefined && !Array.isArray(s.blocks)) throw new PptxError("The blocks of slide " + n + " must be a list.");
    const blocks = (s.blocks || []).map((b, k) => {
      const where = "Block " + (k + 1) + " of slide " + n;
      if (!b || typeof b !== "object" || Array.isArray(b)) throw new PptxError(where + " must be an object.");
      if (!BLOCK_TYPES.has(b.type)) throw new PptxError(where + " has the type " + JSON.stringify(b.type) + "; it must be bullet, number, paragraph or table.");
      if (b.type === "table") {
        if (!Array.isArray(b.rows)) throw new PptxError(where + " is a table and needs a list of rows.");
        if (b.rows.length > LIMITS.writeTableRows) {
          throw new PptxError("A table on slide " + n + " has " + fmt(b.rows.length) + " rows; at most " + LIMITS.writeTableRows + " are allowed. Split it over two slides.");
        }
        return {
          type: "table",
          rows: b.rows.map((r) => {
            if (!Array.isArray(r)) throw new PptxError(where + ": every row of a table must be a list of cells.");
            if (r.length > LIMITS.writeTableCols) {
              throw new PptxError("A table on slide " + n + " has " + fmt(r.length) + " columns; at most " + LIMITS.writeTableCols + " are allowed.");
            }
            return r.map((c) => X.clean(asText(c, "A table cell")));
          }),
        };
      }
      const lv = Number(b.level);
      const out = { type: b.type, level: Number.isFinite(lv) ? Math.min(LIMITS.levels, Math.max(1, Math.floor(lv))) : 1, text: X.clean(asText(b.text, where)) };
      if (b.type === "number") {
        const st = Math.floor(Number(b.start));
        out.start = Number.isFinite(st) && st >= 1 ? Math.min(st, 9999) : 1;
      }
      return out;
    });
    let nl = s.notes;
    if (nl === undefined || nl === null) nl = [];
    else if (typeof nl === "string") nl = nl.split(/\r\n?|\n/);
    else if (!Array.isArray(nl)) throw new PptxError("The notes of slide " + n + " must be text or a list of text.");
    return {
      title: flat(asText(s.title, "The title of slide " + n)).trim(),
      hidden: !!s.hidden,
      blocks,
      notes: nl.map((x) => X.clean(asText(x, "A note"))).filter((x) => x.trim()),
    };
  });
  return { slides, notes: [] };
}

function checkLimits(deck) {
  deck.slides.forEach((s, i) => {
    const n = i + 1;
    let lines = 0;
    let chars = s.title.length;
    for (const b of s.blocks) {
      if (b.type === "table") {
        if (b.rows.length > LIMITS.writeTableRows) {
          throw new PptxError("A table on slide " + n + " has " + fmt(b.rows.length) + " rows; at most " + LIMITS.writeTableRows + " are allowed. Split it over two slides.");
        }
        for (const r of b.rows) {
          if (r.length > LIMITS.writeTableCols) {
            throw new PptxError("A table on slide " + n + " has " + fmt(r.length) + " columns; at most " + LIMITS.writeTableCols + " are allowed.");
          }
          for (const c of r) chars += c.length;
        }
      } else {
        lines++;
        chars += b.text.length;
      }
    }
    if (lines > LIMITS.writeLines) {
      throw new PptxError("Slide " + n + " has " + fmt(lines) + " lines of text; at most " + LIMITS.writeLines + " are allowed on one slide. Split it over two slides.");
    }
    if (chars > LIMITS.writeSlideChars) {
      throw new PptxError("Slide " + n + " has " + fmt(chars) + " characters of text; at most " + fmt(LIMITS.writeSlideChars) + " are allowed on one slide. Split it over two slides.");
    }
    const noteChars = s.notes.reduce((a, l) => a + l.length, 0) + Math.max(0, s.notes.length - 1);
    if (noteChars > LIMITS.writeNotesChars) {
      throw new PptxError("The notes of slide " + n + " have " + fmt(noteChars) + " characters; at most " + fmt(LIMITS.writeNotesChars) + " are allowed per slide.");
    }
  });
}

// ============================================================================================
// Measuring text (to choose font sizes and to know when a slide is full)
// ============================================================================================

// Advance widths of Calibri for the printable ASCII characters (space to ~), in 1/1000 em.
const ASCII_W = [
  226, 326, 401, 498, 507, 715, 682, 221, 303, 303, 498, 498, 250, 306, 252, 386,
  507, 507, 507, 507, 507, 507, 507, 507, 507, 507, 268, 268, 498, 498, 498, 463, 894,
  579, 544, 533, 615, 488, 459, 631, 623, 252, 319, 520, 420, 855, 646, 662, 517, 673, 543, 459, 487, 642, 567, 890, 519, 487, 468,
  307, 386, 307, 498, 498, 291,
  479, 525, 423, 525, 498, 305, 471, 525, 229, 239, 455, 229, 799, 525, 527, 525, 525, 349, 391, 335, 525, 452, 715, 433, 453, 395,
  314, 460, 314, 498,
];

const inRange = (cp, ranges) => {
  for (let i = 0; i < ranges.length; i += 2) if (cp >= ranges[i] && cp <= ranges[i + 1]) return true;
  return false;
};
const WIDE = [0x2e80, 0x303f, 0x3040, 0x30ff, 0x3100, 0x318f, 0x31a0, 0x4dbf, 0x4e00, 0x9fff, 0xa960, 0xa97f, 0xac00, 0xd7af,
  0xf900, 0xfaff, 0xff00, 0xff60, 0xffe0, 0xffe6, 0x20000, 0x3ffff];
const ZERO = [0x300, 0x36f, 0x591, 0x5bd, 0x5bf, 0x5bf, 0x5c1, 0x5c2, 0x5c4, 0x5c5, 0x5c7, 0x5c7, 0x64b, 0x65f, 0x670, 0x670,
  0x6d6, 0x6ed, 0x200b, 0x200f, 0x202a, 0x202e, 0x2060, 0x2064, 0xfe00, 0xfe0f, 0x1f3fb, 0x1f3ff, 0xe0100, 0xe01ef];
const RTL_LETTERS = [0x590, 0x8ff, 0xfb1d, 0xfdff, 0xfe70, 0xfeff];

// The width of one character in 1/1000 em, for Calibri where it has the letter and for what
// PowerPoint takes instead (Arial for Hebrew and Arabic, an East Asian font, an emoji font).
function charWidth(cp) {
  if (cp >= 32 && cp < 127) return ASCII_W[cp - 32];
  if (cp < 32) return cp === 9 ? 226 : 0;
  if (cp < 0x300) return 520;
  if (inRange(cp, ZERO)) return 0;
  if (inRange(cp, WIDE)) return 1000;
  if (cp >= 0xff61 && cp <= 0xff9f) return 500;
  if (cp >= 0x1f000 || (cp >= 0x2600 && cp <= 0x27bf)) return 1150;
  if (inRange(cp, RTL_LETTERS)) return 560;
  return 560;
}

const hasWide = (s) => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(s);

// The width of the words of text, in points, and the number of lines the text takes in a
// column `width` points wide. Words wrap at spaces; a word wider than the column breaks where
// it must; every East Asian character may end a line. A margin of 4% covers what the
// estimate does not know (kerning, a font that is not Calibri).
function measure(text, size, width, bold) {
  const k = (size / 1000) * (bold ? 1.06 : 1) * 1.04;
  const room = Math.max(width, size);
  let lines = 1;
  let x = 0;
  let longest = 0;
  const place = (w) => {
    if (x > 0 && x + w > room) { lines++; x = 0; }
    while (w > room) { w -= room; lines++; }
    x += w;
  };
  let word = 0;
  let wordMax = 0;
  const endWord = () => {
    if (word > 0) { place(word); if (word > wordMax) wordMax = word; word = 0; }
  };
  let total = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    const w = charWidth(cp) * k;
    total += w;
    if (cp === 32 || cp === 9) { endWord(); x += w; } else if (inRange(cp, WIDE)) { endWord(); place(w); if (w > wordMax) wordMax = w; } else word += w;
  }
  endWord();
  longest = wordMax;
  return { lines, total, longest };
}

// ============================================================================================
// Writing
// ============================================================================================

const EMU = 12700;
const NS = "xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" " +
  "xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\"";
const HEAD = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n";
const RT = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
const RT_CORE = "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties";
const CT = "application/vnd.openxmlformats-officedocument.presentationml.";
const TABLE_STYLE = "{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}";

// The page, in EMU (1 pt = 12,700). The layouts, the master and the slides share these.
const G = {
  w: 12192000, h: 6858000,
  title: { x: 685800, y: 274320, w: 10820400, h: 1143000 },
  body: { x: 685800, y: 1554480, w: 10820400, h: 4754880 },
  bodyNoTitle: { y: 457200 },
  bottom: 6309360,
  ctrTitle: { x: 838200, y: 1122363, w: 10515600, h: 2387600 },
  subTitle: { x: 838200, y: 3602038, w: 10515600, h: 1655762 },
};
const BODY_CLR = "<a:schemeClr val=\"tx1\"><a:lumMod val=\"75000\"/><a:lumOff val=\"25000\"/></a:schemeClr>";
const SIZES = {
  body: [28, 24, 20, 18, 16, 14],
  mixed: [[24, 18], [20, 16], [18, 14], [16, 12], [14, 11]],
  table: [18, 16, 14, 12, 11],
  title: [36, 32, 28],
  ctrTitle: [54, 48, 44, 40, 36, 32, 28],
  sub: [24, 20, 18, 16, 14],
};
const LEVEL_SIZES = {
  28: [28, 24, 20, 18, 18], 24: [24, 22, 20, 18, 18], 20: [20, 18, 18, 16, 16], 18: [18, 16, 16, 14, 14], 16: [16, 14, 14, 14, 14], 14: [14, 14, 14, 14, 14],
};
const LINE = 1.2207 * 0.9;   // Calibri's line height, at the 90% the master asks for
const CELL_LINE = 1.2207;    // table text has no reduction
const PAD = 14.4;            // left and right inset of a text frame or a cell, in points
const INSET_V = 7.2;         // top and bottom
const GAP = 14;              // between the text and a table, in points
const pt = (emu) => emu / EMU;
const emu = (points) => Math.round(points * EMU);

// ---------- planning one slide: layout, font sizes, geometry ----------

const bulletMarL = (level) => 18 + (level - 1) * 36;
const spaceBefore = (size, level) => Math.round(size * (level === 1 ? 0.3 : 0.18));

// Paragraphs of the text blocks of a slide at body size S: what is written and how tall it is.
function bodyAt(blocks, S, widthPt) {
  const sizes = LEVEL_SIZES[S];
  let height = 0;
  let lines = 0;
  // the most digits a number has at each level: a label is as wide as the biggest number printed
  // (a list that starts at 98 has three digits from its third item on, whatever its length)
  const digitsAt = {};
  const running = []; // per level: the numbered list under way, { first number, items so far }
  for (const b of blocks) {
    const at = b.type === "paragraph" ? 1 : b.level;
    if (b.type !== "number") { running.length = Math.min(running.length, at - 1); continue; }
    running.length = at;
    if (running[at - 1] === undefined) running[at - 1] = { first: b.start > 1 ? b.start : 1, items: 0 };
    const label = running[at - 1].first + running[at - 1].items++;
    digitsAt[at] = Math.max(digitsAt[at] || 1, String(label).length);
  }
  const paras = [];
  const lists = []; // the numbered list under way at each level: its first number
  for (const b of blocks) {
    const level = b.type === "paragraph" ? 1 : b.level;
    const size = sizes[level - 1];
    let marL = 0;
    let indent = 0;
    let startAt = 0;
    if (b.type === "bullet") { marL = bulletMarL(level); indent = -18; }
    if (b.type === "number") {
      const hang = Math.ceil(size * (0.507 * digitsAt[level] + 0.252 + 0.35));
      marL = (level - 1) * 36 + hang;
      indent = -hang;
      // a list goes on across deeper lines; every item of it carries the first number (PowerPoint
      // starts a new list where the numbering properties change)
      lists.length = level;
      if (lists[level - 1] === undefined) lists[level - 1] = b.start > 1 ? b.start : 1;
      startAt = lists[level - 1] > 1 ? lists[level - 1] : 0;
    } else {
      lists.length = Math.min(lists.length, level - 1);
    }
    const text = b.text;
    let n = 0;
    for (const seg of text.split("\n")) n += measure(seg, size, widthPt - PAD - marL, false).lines;
    const before = spaceBefore(size, level);
    height += n * size * LINE + before;
    lines += n;
    paras.push({ type: b.type, level, text, size, marL, indent, before, rtl: isRtl(text), startAt });
  }
  return { paras, height: height + INSET_V, lines };
}

// A table of rows at font size T in a frame widthPt wide: column widths, row heights.
function tableAt(rows, T, widthPt) {
  const ncol = rows.reduce((m, r) => Math.max(m, r.length), 1);
  const nat = new Array(ncol).fill(0);
  const min = new Array(ncol).fill(0);
  rows.forEach((r, ri) => {
    for (let c = 0; c < ncol; c++) {
      let w = 0;
      let word = 0;
      for (const seg of (r[c] || "").split("\n")) {
        const m = measure(seg, T, 1e9, ri === 0);
        w = Math.max(w, m.total);
        word = Math.max(word, m.longest);
      }
      nat[c] = Math.max(nat[c], w + PAD);
      min[c] = Math.max(min[c], word + PAD);
    }
  });
  for (let c = 0; c < ncol; c++) min[c] = Math.min(min[c], nat[c]);
  const sumNat = nat.reduce((a, b) => a + b, 0);
  const sumMin = min.reduce((a, b) => a + b, 0);
  let cols;
  if (sumNat <= widthPt) cols = nat.map((w) => (w * widthPt) / sumNat);
  else if (sumMin >= widthPt) cols = min.map((w) => (w * widthPt) / sumMin);
  else cols = min.map((w, c) => w + ((nat[c] - w) * (widthPt - sumMin)) / (sumNat - sumMin));
  const colsEmu = cols.map((w) => emu(w));
  colsEmu[ncol - 1] += emu(widthPt) - colsEmu.reduce((a, b) => a + b, 0);
  let height = 0;
  let lines = 0;
  const heights = rows.map((r, ri) => {
    let n = 1;
    for (let c = 0; c < ncol; c++) {
      let cn = 0;
      for (const seg of (r[c] || "").split("\n")) cn += measure(seg, T, Math.max(cols[c] - PAD, 1), ri === 0).lines;
      n = Math.max(n, cn);
    }
    lines += n;
    const h = Math.ceil((n * T * CELL_LINE * 1.02 + INSET_V) * 10) / 10;
    height += h;
    return emu(h);
  });
  return { cols: colsEmu, heights, height, lines };
}

function planSlide(slide, n, isFirst) {
  const text = slide.blocks.filter((b) => b.type !== "table");
  const tables = slide.blocks.filter((b) => b.type === "table");
  const hasTitle = slide.title !== "";
  let layout;
  if (isFirst && hasTitle && !tables.length && (text.length === 0 || (text.length === 1 && text[0].type === "paragraph"))) layout = 1;
  else if (hasTitle) layout = text.length || tables.length ? 2 : 3;
  else layout = text.length ? 2 : 4;
  const plan = { layout, hidden: slide.hidden, notes: slide.notes, title: null, subtitle: null, body: null, tables: [], tablePlaceholder: false };

  // the title
  if (hasTitle) {
    const box = layout === 1 ? G.ctrTitle : G.title;
    const sizes = layout === 1 ? SIZES.ctrTitle : SIZES.title;
    const width = pt(box.w) - PAD;
    let fit = null;
    for (const size of sizes) {
      const lines = measure(slide.title, size, width, false).lines;
      if (lines * size * LINE * 1.02 + INSET_V <= pt(box.h) - 1) { fit = { size, lines }; break; }
    }
    if (!fit) {
      const last = sizes[sizes.length - 1];
      const lines = measure(slide.title, last, width, false).lines;
      throw new PptxError("The title of slide " + n + " is too long to fit (about " + lines + " lines at " + last + " pt). Shorten it.");
    }
    plan.title = { text: slide.title, size: fit.size, def: sizes[0], rtl: isRtl(slide.title) };
  }

  // a subtitle
  if (layout === 1 && text.length === 1) {
    const width = pt(G.subTitle.w) - PAD;
    let fit = null;
    for (const size of SIZES.sub) {
      let lines = 0;
      for (const seg of text[0].text.split("\n")) lines += measure(seg, size, width, false).lines;
      if (lines * size * LINE * 1.02 + INSET_V <= pt(G.subTitle.h) - 1) { fit = { size }; break; }
    }
    if (!fit) throw new PptxError("The subtitle of slide " + n + " is too long to fit. Shorten it, or move it to a second slide.");
    plan.subtitle = { text: text[0].text, size: fit.size, def: SIZES.sub[0], rtl: isRtl(text[0].text) };
    return plan;
  }
  if (layout === 1) return plan;

  // the content: text first, tables under it
  const top = hasTitle ? G.body.y : G.bodyNoTitle.y;
  const avail = pt(G.bottom - top);
  const width = pt(G.body.w);
  const tableRows = tables.map((t) => {
    const cols = t.rows.reduce((m, r) => Math.max(m, r.length), 1);
    return t.rows.map((r) => {
      const c = r.slice();
      while (c.length < cols) c.push("");
      return c;
    });
  });
  const tablesAt = (T) => {
    const list = tableRows.map((rows) => tableAt(rows, T, width));
    return { list, height: list.reduce((a, t) => a + t.height, 0) + GAP * Math.max(0, list.length - 1), lines: list.reduce((a, t) => a + t.lines, 0) };
  };
  const pairs = !text.length ? SIZES.table.map((T) => [0, T]) : !tables.length ? SIZES.body.map((S) => [S, 0]) : SIZES.mixed;
  let chosen = null;
  for (const [S, T] of pairs) {
    const b = S ? bodyAt(text, S, width) : null;
    const t = T ? tablesAt(T) : null;
    const total = (b ? b.height : 0) + (b && t ? GAP : 0) + (t ? t.height : 0);
    if (total <= avail) { chosen = { b, t, S, T }; break; }
  }
  if (!chosen) {
    const [S, T] = pairs[pairs.length - 1];
    const lines = (S ? bodyAt(text, S, width).lines : 0) + (T ? tablesAt(T).lines : 0);
    if (tables.length) {
      throw new PptxError("Slide " + n + " has too much on it to fit (about " + lines + " lines of text and table rows at the smallest size). Split it over two slides.");
    }
    throw new PptxError("Slide " + n + " has too much text to fit (about " + lines + " lines at the smallest size). Split it over two slides.");
  }
  let y = top;
  if (chosen.b) {
    plan.body = { paras: chosen.b.paras, y, h: chosen.t ? emu(chosen.b.height) : emu(avail), override: !!chosen.t || !hasTitle };
    if (chosen.t) y += emu(chosen.b.height + GAP);
  }
  if (chosen.t) {
    chosen.t.list.forEach((t, k) => {
      plan.tables.push({ rows: tableRows[k], size: chosen.T, cols: t.cols, heights: t.heights, y, h: t.heights.reduce((a, b) => a + b, 0) });
      y += t.heights.reduce((a, b) => a + b, 0) + emu(GAP);
    });
    plan.tablePlaceholder = layout === 2 && !chosen.b;
  }
  return plan;
}

// ---------- the parts of the package that do not depend on the deck ----------

const rpr = (size, extra) => "<a:rPr lang=\"en-US\"" + (size ? " sz=\"" + size * 100 + "\"" : "") + (extra || "") + "/>";

function runs(text, size, extra) {
  const parts = text.split("\n");
  let out = "";
  parts.forEach((seg, i) => {
    if (i) out += "<a:br>" + rpr(size, extra) + "</a:br>";
    if (seg !== "") out += "<a:r>" + rpr(size, extra) + "<a:t>" + X.escape(seg) + "</a:t></a:r>";
  });
  return out;
}

const relList = (list) => HEAD + "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">" +
  list.map(([id, type, target]) => "<Relationship Id=\"" + id + "\" Type=\"" + type + "\" Target=\"" + target + "\"/>").join("") + "</Relationships>";

const FMT_SCHEME = "<a:fmtScheme name=\"Office\"><a:fillStyleLst><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill><a:gradFill rotWithShape=\"1\"><a:gsLst>" +
  "<a:gs pos=\"0\"><a:schemeClr val=\"phClr\"><a:lumMod val=\"110000\"/><a:satMod val=\"105000\"/><a:tint val=\"67000\"/></a:schemeClr></a:gs>" +
  "<a:gs pos=\"50000\"><a:schemeClr val=\"phClr\"><a:lumMod val=\"105000\"/><a:satMod val=\"103000\"/><a:tint val=\"73000\"/></a:schemeClr></a:gs>" +
  "<a:gs pos=\"100000\"><a:schemeClr val=\"phClr\"><a:lumMod val=\"105000\"/><a:satMod val=\"109000\"/><a:tint val=\"81000\"/></a:schemeClr></a:gs></a:gsLst><a:lin ang=\"5400000\" scaled=\"0\"/></a:gradFill>" +
  "<a:gradFill rotWithShape=\"1\"><a:gsLst><a:gs pos=\"0\"><a:schemeClr val=\"phClr\"><a:satMod val=\"103000\"/><a:lumMod val=\"102000\"/><a:tint val=\"94000\"/></a:schemeClr></a:gs>" +
  "<a:gs pos=\"50000\"><a:schemeClr val=\"phClr\"><a:satMod val=\"110000\"/><a:lumMod val=\"100000\"/><a:shade val=\"100000\"/></a:schemeClr></a:gs>" +
  "<a:gs pos=\"100000\"><a:schemeClr val=\"phClr\"><a:lumMod val=\"99000\"/><a:satMod val=\"120000\"/><a:shade val=\"78000\"/></a:schemeClr></a:gs></a:gsLst><a:lin ang=\"5400000\" scaled=\"0\"/></a:gradFill></a:fillStyleLst>" +
  "<a:lnStyleLst><a:ln w=\"6350\" cap=\"flat\" cmpd=\"sng\" algn=\"ctr\"><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill><a:prstDash val=\"solid\"/><a:miter lim=\"800000\"/></a:ln>" +
  "<a:ln w=\"12700\" cap=\"flat\" cmpd=\"sng\" algn=\"ctr\"><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill><a:prstDash val=\"solid\"/><a:miter lim=\"800000\"/></a:ln>" +
  "<a:ln w=\"19050\" cap=\"flat\" cmpd=\"sng\" algn=\"ctr\"><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill><a:prstDash val=\"solid\"/><a:miter lim=\"800000\"/></a:ln></a:lnStyleLst>" +
  "<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst>" +
  "<a:outerShdw blurRad=\"57150\" dist=\"19050\" dir=\"5400000\" algn=\"ctr\" rotWithShape=\"0\"><a:srgbClr val=\"000000\"><a:alpha val=\"63000\"/></a:srgbClr></a:outerShdw></a:effectLst></a:effectStyle></a:effectStyleLst>" +
  "<a:bgFillStyleLst><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill><a:solidFill><a:schemeClr val=\"phClr\"><a:tint val=\"95000\"/><a:satMod val=\"170000\"/></a:schemeClr></a:solidFill>" +
  "<a:gradFill rotWithShape=\"1\"><a:gsLst><a:gs pos=\"0\"><a:schemeClr val=\"phClr\"><a:tint val=\"93000\"/><a:satMod val=\"150000\"/><a:shade val=\"98000\"/><a:lumMod val=\"102000\"/></a:schemeClr></a:gs>" +
  "<a:gs pos=\"50000\"><a:schemeClr val=\"phClr\"><a:tint val=\"98000\"/><a:satMod val=\"130000\"/><a:shade val=\"90000\"/><a:lumMod val=\"103000\"/></a:schemeClr></a:gs>" +
  "<a:gs pos=\"100000\"><a:schemeClr val=\"phClr\"><a:shade val=\"63000\"/><a:satMod val=\"120000\"/></a:schemeClr></a:gs></a:gsLst><a:lin ang=\"5400000\" scaled=\"0\"/></a:gradFill></a:bgFillStyleLst></a:fmtScheme>";

function themeXml() {
  const font = (latin) => "<a:latin typeface=\"" + latin + "\"/><a:ea typeface=\"\"/><a:cs typeface=\"\"/>" +
    "<a:font script=\"Jpan\" typeface=\"Yu Gothic\"/><a:font script=\"Hang\" typeface=\"Malgun Gothic\"/><a:font script=\"Hans\" typeface=\"DengXian\"/>" +
    "<a:font script=\"Hant\" typeface=\"PMingLiU\"/><a:font script=\"Arab\" typeface=\"Arial\"/><a:font script=\"Hebr\" typeface=\"Arial\"/>" +
    "<a:font script=\"Thai\" typeface=\"Cordia New\"/><a:font script=\"Deva\" typeface=\"Mangal\"/>";
  return HEAD + "<a:theme xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" name=\"Office Theme\"><a:themeElements>" +
    "<a:clrScheme name=\"Office\"><a:dk1><a:sysClr val=\"windowText\" lastClr=\"000000\"/></a:dk1><a:lt1><a:sysClr val=\"window\" lastClr=\"FFFFFF\"/></a:lt1>" +
    "<a:dk2><a:srgbClr val=\"44546A\"/></a:dk2><a:lt2><a:srgbClr val=\"E7E6E6\"/></a:lt2><a:accent1><a:srgbClr val=\"4472C4\"/></a:accent1>" +
    "<a:accent2><a:srgbClr val=\"ED7D31\"/></a:accent2><a:accent3><a:srgbClr val=\"A5A5A5\"/></a:accent3><a:accent4><a:srgbClr val=\"FFC000\"/></a:accent4>" +
    "<a:accent5><a:srgbClr val=\"5B9BD5\"/></a:accent5><a:accent6><a:srgbClr val=\"70AD47\"/></a:accent6><a:hlink><a:srgbClr val=\"0563C1\"/></a:hlink>" +
    "<a:folHlink><a:srgbClr val=\"954F72\"/></a:folHlink></a:clrScheme>" +
    "<a:fontScheme name=\"Office\"><a:majorFont>" + font("Calibri Light") + "</a:majorFont><a:minorFont>" + font("Calibri") + "</a:minorFont></a:fontScheme>" +
    FMT_SCHEME + "</a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>";
}

const lvlStyle = (n, marL, indent, sz, bullet, clr, before) =>
  "<a:lvl" + n + "pPr marL=\"" + marL + "\" indent=\"" + indent + "\" algn=\"l\" defTabSz=\"914400\" rtl=\"0\" eaLnBrk=\"1\" latinLnBrk=\"0\" hangingPunct=\"1\">" +
  "<a:lnSpc><a:spcPct val=\"90000\"/></a:lnSpc><a:spcBef><a:spcPts val=\"" + before + "\"/></a:spcBef>" +
  (bullet ? "<a:buFont typeface=\"Arial\" panose=\"020B0604020202020204\" pitchFamily=\"34\" charset=\"0\"/><a:buChar char=\"&#8226;\"/>" : "<a:buNone/>") +
  "<a:defRPr sz=\"" + sz + "\" kern=\"1200\"><a:solidFill>" + clr + "</a:solidFill><a:latin typeface=\"+mn-lt\"/><a:ea typeface=\"+mn-ea\"/><a:cs typeface=\"+mn-cs\"/></a:defRPr></a:lvl" + n + "pPr>";

const plainLevels = (sz, clr, marlStep) => {
  let s = "";
  for (let n = 1; n <= 9; n++) {
    s += "<a:lvl" + n + "pPr marL=\"" + (n - 1) * marlStep + "\" algn=\"l\" defTabSz=\"914400\" rtl=\"0\" eaLnBrk=\"1\" latinLnBrk=\"0\" hangingPunct=\"1\">" +
      "<a:defRPr sz=\"" + sz + "\" kern=\"1200\"><a:solidFill><a:schemeClr val=\"tx1\"/></a:solidFill><a:latin typeface=\"+mn-lt\"/><a:ea typeface=\"+mn-ea\"/><a:cs typeface=\"+mn-cs\"/></a:defRPr></a:lvl" + n + "pPr>";
  }
  return s;
};

const xfrm = (b) => "<a:xfrm><a:off x=\"" + b.x + "\" y=\"" + b.y + "\"/><a:ext cx=\"" + b.w + "\" cy=\"" + b.h + "\"/></a:xfrm>";
const GROUP = "<p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"0\" cy=\"0\"/><a:chOff x=\"0\" y=\"0\"/><a:chExt cx=\"0\" cy=\"0\"/></a:xfrm></p:grpSpPr>";

// A placeholder shape (id, name, ph attributes, geometry or none, body properties, list style, paragraphs).
const phShape = (id, name, ph, geom, bodyPr, lst, paras) =>
  "<p:sp><p:nvSpPr><p:cNvPr id=\"" + id + "\" name=\"" + name + "\"/><p:cNvSpPr><a:spLocks noGrp=\"1\"/></p:cNvSpPr><p:nvPr><p:ph" + ph + "/></p:nvPr></p:nvSpPr>" +
  "<p:spPr>" + (geom ? xfrm(geom) + "<a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom>" : "") + "</p:spPr>" +
  "<p:txBody>" + (bodyPr || "<a:bodyPr/>") + (lst || "<a:lstStyle/>") + paras + "</p:txBody></p:sp>";

const prompt = (text, lvl) => "<a:p>" + (lvl ? "<a:pPr lvl=\"" + lvl + "\"/>" : "") + "<a:r><a:rPr lang=\"en-US\"/><a:t>" + text + "</a:t></a:r></a:p>";
const FIELD_DATE = "<a:p><a:fld id=\"{17ACFC81-BE0C-487A-A5F7-2BB0993539B3}\" type=\"datetimeFigureOut\"><a:rPr lang=\"en-US\"/><a:t>1/1/2000</a:t></a:fld><a:endParaRPr lang=\"en-US\"/></a:p>";
const FIELD_NUM = "<a:p><a:fld id=\"{F5624B57-D2E7-401D-B623-50F860739EA6}\" type=\"slidenum\"><a:rPr lang=\"en-US\"/><a:t>&#8249;#&#8250;</a:t></a:fld><a:endParaRPr lang=\"en-US\"/></a:p>";
const EMPTY_P = "<a:p><a:endParaRPr lang=\"en-US\"/></a:p>";
const FOOT = { y: 6356350, h: 365125 };
const BODY_LEVELS = [prompt("Click to edit Master text styles"), prompt("Second level", 1), prompt("Third level", 2), prompt("Fourth level", 3), prompt("Fifth level", 4)].join("");

function footerShapes(first) {
  return phShape(first, "Date Placeholder " + (first - 1), " type=\"dt\" sz=\"half\" idx=\"10\"", null, null, null, FIELD_DATE) +
    phShape(first + 1, "Footer Placeholder " + first, " type=\"ftr\" sz=\"quarter\" idx=\"11\"", null, null, null, EMPTY_P) +
    phShape(first + 2, "Slide Number Placeholder " + (first + 1), " type=\"sldNum\" sz=\"quarter\" idx=\"12\"", null, null, null, FIELD_NUM);
}

const accentBar = (id, name, b) =>
  "<p:sp><p:nvSpPr><p:cNvPr id=\"" + id + "\" name=\"" + name + "\"/><p:cNvSpPr/><p:nvPr userDrawn=\"1\"/></p:nvSpPr><p:spPr>" + xfrm(b) +
  "<a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom><a:solidFill><a:schemeClr val=\"accent1\"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr>" +
  "<p:txBody><a:bodyPr rtlCol=\"0\" anchor=\"ctr\"/><a:lstStyle/>" + EMPTY_P + "</p:txBody></p:sp>";

function masterXml() {
  const footer = (id, name, ph, x, w, algn) =>
    phShape(id, name, ph, { x, y: FOOT.y, w, h: FOOT.h },
      "<a:bodyPr vert=\"horz\" lIns=\"91440\" tIns=\"45720\" rIns=\"91440\" bIns=\"45720\" rtlCol=\"0\" anchor=\"ctr\"/>",
      "<a:lstStyle><a:lvl1pPr algn=\"" + algn + "\"><a:defRPr sz=\"1200\"><a:solidFill><a:schemeClr val=\"tx1\"><a:tint val=\"75000\"/></a:schemeClr></a:solidFill></a:defRPr></a:lvl1pPr></a:lstStyle>",
      ph.includes("sldNum") ? FIELD_NUM : ph.includes("\"dt\"") ? FIELD_DATE : EMPTY_P);
  const tree = GROUP +
    accentBar(7, "Accent Bar", { x: 0, y: 0, w: G.w, h: 91440 }) +
    phShape(2, "Title Placeholder 1", " type=\"title\"", G.title, "<a:bodyPr vert=\"horz\" lIns=\"91440\" tIns=\"45720\" rIns=\"91440\" bIns=\"45720\" rtlCol=\"0\" anchor=\"ctr\"><a:normAutofit/></a:bodyPr>",
      null, prompt("Click to edit Master title style")) +
    phShape(3, "Text Placeholder 2", " type=\"body\" idx=\"1\"", G.body, "<a:bodyPr vert=\"horz\" lIns=\"91440\" tIns=\"45720\" rIns=\"91440\" bIns=\"45720\" rtlCol=\"0\"><a:normAutofit/></a:bodyPr>",
      null, BODY_LEVELS) +
    footer(4, "Date Placeholder 3", " type=\"dt\" sz=\"half\" idx=\"2\"", 685800, 2743200, "l") +
    footer(5, "Footer Placeholder 4", " type=\"ftr\" sz=\"quarter\" idx=\"3\"", 4038600, 4114800, "ctr") +
    footer(6, "Slide Number Placeholder 5", " type=\"sldNum\" sz=\"quarter\" idx=\"4\"", 8763000, 2743200, "r");
  const titleStyle = "<p:titleStyle><a:lvl1pPr algn=\"l\" defTabSz=\"914400\" rtl=\"0\" eaLnBrk=\"1\" latinLnBrk=\"0\" hangingPunct=\"1\"><a:lnSpc><a:spcPct val=\"90000\"/></a:lnSpc>" +
    "<a:spcBef><a:spcPct val=\"0\"/></a:spcBef><a:buNone/><a:defRPr sz=\"3600\" kern=\"1200\"><a:solidFill><a:schemeClr val=\"tx2\"/></a:solidFill><a:latin typeface=\"+mj-lt\"/><a:ea typeface=\"+mj-ea\"/><a:cs typeface=\"+mj-cs\"/></a:defRPr></a:lvl1pPr></p:titleStyle>";
  const sizes = [2800, 2400, 2000, 1800, 1800, 1800, 1800, 1800, 1800];
  let body = "";
  for (let n = 1; n <= 9; n++) body += lvlStyle(n, 228600 + (n - 1) * 457200, -228600, sizes[n - 1], true, BODY_CLR, n === 1 ? 1000 : 500);
  return HEAD + "<p:sldMaster " + NS + "><p:cSld><p:bg><p:bgRef idx=\"1001\"><a:schemeClr val=\"bg1\"/></p:bgRef></p:bg><p:spTree>" + tree + "</p:spTree></p:cSld>" +
    "<p:clrMap bg1=\"lt1\" tx1=\"dk1\" bg2=\"lt2\" tx2=\"dk2\" accent1=\"accent1\" accent2=\"accent2\" accent3=\"accent3\" accent4=\"accent4\" accent5=\"accent5\" accent6=\"accent6\" hlink=\"hlink\" folHlink=\"folHlink\"/>" +
    "<p:sldLayoutIdLst><p:sldLayoutId id=\"2147483649\" r:id=\"rId1\"/><p:sldLayoutId id=\"2147483650\" r:id=\"rId2\"/><p:sldLayoutId id=\"2147483651\" r:id=\"rId3\"/><p:sldLayoutId id=\"2147483652\" r:id=\"rId4\"/></p:sldLayoutIdLst>" +
    "<p:txStyles>" + titleStyle + "<p:bodyStyle>" + body + "</p:bodyStyle><p:otherStyle><a:defPPr><a:defRPr lang=\"en-US\"/></a:defPPr>" + plainLevels(1800, null, 457200) + "</p:otherStyle></p:txStyles></p:sldMaster>";
}

function layoutXml(n) {
  const wrap = (type, name, tree, extra) => HEAD + "<p:sldLayout " + NS + " type=\"" + type + "\" preserve=\"1\"" + (extra || "") + "><p:cSld name=\"" + name + "\"><p:spTree>" + GROUP + tree +
    "</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>";
  const title = phShape(2, "Title 1", " type=\"title\"", null, null, null, prompt("Click to edit Master title style"));
  if (n === 1) {
    const sub = (k, sz) => "<a:lvl" + k + "pPr marL=\"" + (k - 1) * 457200 + "\" indent=\"0\" algn=\"ctr\"><a:buNone/><a:defRPr sz=\"" + sz + "\"/></a:lvl" + k + "pPr>";
    return wrap("title", "Title Slide",
      accentBar(7, "Accent Bar", { x: 0, y: 0, w: 228600, h: G.h }) +
      phShape(2, "Title 1", " type=\"ctrTitle\"", G.ctrTitle, "<a:bodyPr anchor=\"b\"/>", "<a:lstStyle><a:lvl1pPr algn=\"ctr\"><a:defRPr sz=\"5400\"/></a:lvl1pPr></a:lstStyle>", prompt("Click to edit Master title style")) +
      phShape(3, "Subtitle 2", " type=\"subTitle\" idx=\"1\"", G.subTitle, null,
        "<a:lstStyle>" + [2400, 2000, 1800, 1600, 1600, 1600, 1600, 1600, 1600].map((sz, i) => sub(i + 1, sz)).join("") + "</a:lstStyle>", prompt("Click to edit Master subtitle style")) +
      footerShapes(4), " showMasterSp=\"0\"");
  }
  if (n === 2) {
    return wrap("obj", "Title and Content", title + phShape(3, "Content Placeholder 2", " idx=\"1\"", null, null, null, BODY_LEVELS) + footerShapes(4));
  }
  if (n === 3) return wrap("titleOnly", "Title Only", title + footerShapes(3));
  return wrap("blank", "Blank", footerShapes(2));
}

function notesMasterXml() {
  const sp = (id, name, ph, g, bodyPr, lst, paras, extraLocks) =>
    "<p:sp><p:nvSpPr><p:cNvPr id=\"" + id + "\" name=\"" + name + "\"/><p:cNvSpPr><a:spLocks noGrp=\"1\"" + (extraLocks || "") + "/></p:cNvSpPr><p:nvPr><p:ph" + ph + "/></p:nvPr></p:nvSpPr>" +
    "<p:spPr>" + xfrm(g) + "<a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom>" + (name.startsWith("Slide Image") ? "<a:noFill/><a:ln w=\"12700\"><a:solidFill><a:prstClr val=\"black\"/></a:solidFill></a:ln>" : "") + "</p:spPr>" +
    "<p:txBody>" + bodyPr + lst + paras + "</p:txBody></p:sp>";
  const bp = (anchor) => "<a:bodyPr vert=\"horz\" lIns=\"91440\" tIns=\"45720\" rIns=\"91440\" bIns=\"45720\" rtlCol=\"0\"" + (anchor ? " anchor=\"" + anchor + "\"" : "") + "/>";
  const lst = (algn) => "<a:lstStyle><a:lvl1pPr algn=\"" + algn + "\"><a:defRPr sz=\"1200\"/></a:lvl1pPr></a:lstStyle>";
  const tree = GROUP +
    sp(2, "Header Placeholder 1", " type=\"hdr\" sz=\"quarter\"", { x: 0, y: 0, w: 2971800, h: 458788 }, bp(), lst("l"), EMPTY_P) +
    sp(3, "Date Placeholder 2", " type=\"dt\" idx=\"1\"", { x: 3884613, y: 0, w: 2971800, h: 458788 }, bp(), lst("r"), FIELD_DATE) +
    sp(4, "Slide Image Placeholder 3", " type=\"sldImg\" idx=\"2\"", { x: 685800, y: 1143000, w: 5486400, h: 3086100 }, bp("ctr"), "<a:lstStyle/>", EMPTY_P, " noRot=\"1\" noChangeAspect=\"1\"") +
    sp(5, "Notes Placeholder 4", " type=\"body\" sz=\"quarter\" idx=\"3\"", { x: 685800, y: 4400550, w: 5486400, h: 3600450 }, bp(), "<a:lstStyle/>", BODY_LEVELS) +
    sp(6, "Footer Placeholder 5", " type=\"ftr\" sz=\"quarter\" idx=\"4\"", { x: 0, y: 8685213, w: 2971800, h: 458787 }, bp("b"), lst("l"), EMPTY_P) +
    sp(7, "Slide Number Placeholder 6", " type=\"sldNum\" sz=\"quarter\" idx=\"5\"", { x: 3884613, y: 8685213, w: 2971800, h: 458787 }, bp("b"), lst("r"), FIELD_NUM);
  return HEAD + "<p:notesMaster " + NS + "><p:cSld><p:bg><p:bgRef idx=\"1001\"><a:schemeClr val=\"bg1\"/></p:bgRef></p:bg><p:spTree>" + tree + "</p:spTree></p:cSld>" +
    "<p:clrMap bg1=\"lt1\" tx1=\"dk1\" bg2=\"lt2\" tx2=\"dk2\" accent1=\"accent1\" accent2=\"accent2\" accent3=\"accent3\" accent4=\"accent4\" accent5=\"accent5\" accent6=\"accent6\" hlink=\"hlink\" folHlink=\"folHlink\"/>" +
    "<p:notesStyle>" + plainLevels(1200, null, 457200) + "</p:notesStyle></p:notesMaster>";
}

function tableStylesXml(used) {
  if (!used) return HEAD + "<a:tblStyleLst xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" def=\"" + TABLE_STYLE + "\"/>";
  const ln = (w) => "<a:ln w=\"" + w + "\" cmpd=\"sng\"><a:solidFill><a:schemeClr val=\"lt1\"/></a:solidFill></a:ln>";
  const edge = (name, w) => "<a:" + name + ">" + ln(w) + "</a:" + name + ">";
  const text = (clr, bold) => "<a:tcTxStyle" + (bold ? " b=\"on\"" : "") + "><a:fontRef idx=\"minor\"><a:prstClr val=\"black\"/></a:fontRef><a:schemeClr val=\"" + clr + "\"/></a:tcTxStyle>";
  const fill = (tint) => "<a:fill><a:solidFill><a:schemeClr val=\"accent1\">" + (tint ? "<a:tint val=\"" + tint + "\"/>" : "") + "</a:schemeClr></a:solidFill></a:fill>";
  const part = (name, txt, bdr, f) => "<a:" + name + ">" + txt + "<a:tcStyle>" + (bdr === undefined ? "<a:tcBdr/>" : bdr) + f + "</a:tcStyle></a:" + name + ">";
  return HEAD + "<a:tblStyleLst xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" def=\"" + TABLE_STYLE + "\"><a:tblStyle styleId=\"" + TABLE_STYLE + "\" styleName=\"Medium Style 2 - Accent 1\">" +
    part("wholeTbl", text("dk1"), "<a:tcBdr>" + ["left", "right", "top", "bottom", "insideH", "insideV"].map((e) => edge(e, 12700)).join("") + "</a:tcBdr>", fill("20000")) +
    part("band1H", "", undefined, fill("40000")) + "<a:band2H><a:tcStyle><a:tcBdr/></a:tcStyle></a:band2H>" +
    part("band1V", "", undefined, fill("40000")) + "<a:band2V><a:tcStyle><a:tcBdr/></a:tcStyle></a:band2V>" +
    part("lastCol", text("lt1", true), undefined, fill()) + part("firstCol", text("lt1", true), undefined, fill()) +
    part("lastRow", text("lt1", true), "<a:tcBdr>" + edge("top", 38100) + "</a:tcBdr>", fill()) +
    part("firstRow", text("lt1", true), "<a:tcBdr>" + edge("bottom", 38100) + "</a:tcBdr>", fill()) +
    "</a:tblStyle></a:tblStyleLst>";
}

// ---------- the slides ----------

// One paragraph of a title, subtitle or body. `p` says the size, the direction, the bullet.
function para(p) {
  const rtl = p.rtl ? " algn=\"r\" rtl=\"1\"" : "";
  let attrs = "";
  let kids = "";
  if (p.type === "paragraph" || p.type === "bullet" || p.type === "number") {
    if (p.type === "paragraph") attrs += " marL=\"0\" indent=\"0\"";
    if (p.type === "number") attrs += " marL=\"" + emu(p.marL) + "\" indent=\"" + emu(p.indent) + "\"";
    if (p.level > 1 && p.type !== "paragraph") attrs += " lvl=\"" + (p.level - 1) + "\"";
    kids += "<a:spcBef><a:spcPts val=\"" + p.before * 100 + "\"/></a:spcBef>";
    if (p.type === "paragraph") kids += "<a:buNone/>";
    if (p.type === "number") kids += "<a:buFont typeface=\"+mj-lt\"/><a:buAutoNum type=\"arabicPeriod\"" + (p.startAt ? " startAt=\"" + p.startAt + "\"" : "") + "/>";
  }
  const pPr = attrs || kids || rtl ? "<a:pPr" + attrs + rtl + (kids ? ">" + kids + "</a:pPr>" : "/>") : "";
  return "<a:p>" + pPr + runs(p.text, p.size) + "<a:endParaRPr lang=\"en-US\" sz=\"" + p.size * 100 + "\"/></a:p>";
}

function titleParagraph(t) {
  const rtl = t.rtl ? "<a:pPr algn=\"r\" rtl=\"1\"/>" : "";
  const sz = t.size === t.def ? 0 : t.size;
  return "<a:p>" + rtl + runs(t.text, sz) + "</a:p>";
}

function cellXml(text, size, header, rtl) {
  const paras = text.split("\n").map((seg) => "<a:p>" + (rtl ? "<a:pPr algn=\"r\" rtl=\"1\"/>" : "") + (seg === "" ? "" : "<a:r>" + rpr(size) + "<a:t>" + X.escape(seg) + "</a:t></a:r>") +
    "<a:endParaRPr lang=\"en-US\" sz=\"" + size * 100 + "\"/></a:p>").join("");
  return "<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>" + paras + "</a:txBody><a:tcPr anchor=\"ctr\"/></a:tc>";
}

function tableFrame(id, t, placeholder) {
  const w = t.cols.reduce((a, b) => a + b, 0);
  const rows = t.rows.map((r, ri) => "<a:tr h=\"" + t.heights[ri] + "\">" + r.map((c) => cellXml(c, t.size, ri === 0, isRtl(c))).join("") + "</a:tr>").join("");
  return "<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id=\"" + id + "\" name=\"" + (placeholder ? "Content Placeholder " : "Table ") + (id - 1) + "\"/>" +
    "<p:cNvGraphicFramePr><a:graphicFrameLocks noGrp=\"1\"/></p:cNvGraphicFramePr><p:nvPr>" + (placeholder ? "<p:ph idx=\"1\"/>" : "") + "</p:nvPr></p:nvGraphicFramePr>" +
    "<p:xfrm><a:off x=\"" + G.body.x + "\" y=\"" + t.y + "\"/><a:ext cx=\"" + w + "\" cy=\"" + t.h + "\"/></p:xfrm>" +
    "<a:graphic><a:graphicData uri=\"http://schemas.openxmlformats.org/drawingml/2006/table\"><a:tbl><a:tblPr firstRow=\"1\" bandRow=\"1\"><a:tableStyleId>" + TABLE_STYLE + "</a:tableStyleId></a:tblPr>" +
    "<a:tblGrid>" + t.cols.map((c) => "<a:gridCol w=\"" + c + "\"/>").join("") + "</a:tblGrid>" + rows + "</a:tbl></a:graphicData></a:graphic></p:graphicFrame>";
}

function slideXml(plan) {
  let id = 1;
  let tree = GROUP;
  if (plan.title) {
    const ph = plan.layout === 1 ? " type=\"ctrTitle\"" : " type=\"title\"";
    tree += phShape(++id, "Title " + (id - 1), ph, null, null, null, titleParagraph(plan.title));
  }
  if (plan.subtitle) {
    tree += phShape(++id, "Subtitle " + (id - 1), " type=\"subTitle\" idx=\"1\"", null, null, null,
      "<a:p>" + (plan.subtitle.rtl ? "<a:pPr algn=\"r\" rtl=\"1\"/>" : "") + runs(plan.subtitle.text, plan.subtitle.size === plan.subtitle.def ? 0 : plan.subtitle.size) + "</a:p>");
  }
  if (plan.body) {
    const b = plan.body;
    const geom = b.override ? { x: G.body.x, y: b.y, w: G.body.w, h: b.h } : null;
    tree += phShape(++id, "Content Placeholder " + (id - 1), " idx=\"1\"", geom, null, null, b.paras.map(para).join(""));
  }
  plan.tables.forEach((t, k) => {
    tree += tableFrame(++id, t, k === 0 && plan.tablePlaceholder);
  });
  return HEAD + "<p:sld " + NS + (plan.hidden ? " show=\"0\"" : "") + "><p:cSld><p:spTree>" + tree + "</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>";
}

function notesSlideXml(paras) {
  const ps = paras.map((t) => "<a:p>" + (isRtl(t) ? "<a:pPr algn=\"r\" rtl=\"1\"/>" : "") + runs(t, 0) + "</a:p>").join("");
  return HEAD + "<p:notes " + NS + "><p:cSld><p:spTree>" + GROUP +
    "<p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"Slide Image Placeholder 1\"/><p:cNvSpPr><a:spLocks noGrp=\"1\" noRot=\"1\" noChangeAspect=\"1\"/></p:cNvSpPr><p:nvPr><p:ph type=\"sldImg\"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>" +
    phShape(3, "Notes Placeholder 2", " type=\"body\" idx=\"1\"", null, null, null, ps) +
    "</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>";
}

// ---------- putting the package together ----------

const STAMP = "2000-01-01T00:00:00Z";

function buildPackage(deck, plans) {
  const n = plans.length;
  const withNotes = plans.some((p) => p.notes.length);
  const withTables = plans.some((p) => p.tables.length);
  const parts = [];
  const add = (name, data) => parts.push({ name, data });
  const types = []; // [part, content type]
  const override = (name, type) => types.push([name, type]);

  // slides and their notes
  const notesFor = [];
  let notesCount = 0;
  plans.forEach((p, i) => {
    notesFor[i] = p.notes.length ? ++notesCount : 0;
  });
  plans.forEach((p, i) => {
    const k = i + 1;
    add("ppt/slides/slide" + k + ".xml", slideXml(p));
    const rels = [["rId1", RT + "slideLayout", "../slideLayouts/slideLayout" + p.layout + ".xml"]];
    if (notesFor[i]) rels.push(["rId2", RT + "notesSlide", "../notesSlides/notesSlide" + notesFor[i] + ".xml"]);
    add("ppt/slides/_rels/slide" + k + ".xml.rels", relList(rels));
    override("ppt/slides/slide" + k + ".xml", CT + "slide+xml");
  });
  plans.forEach((p, i) => {
    if (!notesFor[i]) return;
    const k = notesFor[i];
    add("ppt/notesSlides/notesSlide" + k + ".xml", notesSlideXml(p.notes));
    add("ppt/notesSlides/_rels/notesSlide" + k + ".xml.rels", relList([
      ["rId1", RT + "notesMaster", "../notesMasters/notesMaster1.xml"],
      ["rId2", RT + "slide", "../slides/slide" + (i + 1) + ".xml"],
    ]));
    override("ppt/notesSlides/notesSlide" + k + ".xml", CT + "notesSlide+xml");
  });

  // master, layouts, theme
  add("ppt/slideMasters/slideMaster1.xml", masterXml());
  add("ppt/slideMasters/_rels/slideMaster1.xml.rels", relList([
    ["rId1", RT + "slideLayout", "../slideLayouts/slideLayout1.xml"],
    ["rId2", RT + "slideLayout", "../slideLayouts/slideLayout2.xml"],
    ["rId3", RT + "slideLayout", "../slideLayouts/slideLayout3.xml"],
    ["rId4", RT + "slideLayout", "../slideLayouts/slideLayout4.xml"],
    ["rId5", RT + "theme", "../theme/theme1.xml"],
  ]));
  override("ppt/slideMasters/slideMaster1.xml", CT + "slideMaster+xml");
  for (let k = 1; k <= 4; k++) {
    add("ppt/slideLayouts/slideLayout" + k + ".xml", layoutXml(k));
    add("ppt/slideLayouts/_rels/slideLayout" + k + ".xml.rels", relList([["rId1", RT + "slideMaster", "../slideMasters/slideMaster1.xml"]]));
    override("ppt/slideLayouts/slideLayout" + k + ".xml", CT + "slideLayout+xml");
  }
  add("ppt/theme/theme1.xml", themeXml());
  override("ppt/theme/theme1.xml", "application/vnd.openxmlformats-officedocument.theme+xml");
  if (withNotes) {
    add("ppt/notesMasters/notesMaster1.xml", notesMasterXml());
    add("ppt/notesMasters/_rels/notesMaster1.xml.rels", relList([["rId1", RT + "theme", "../theme/theme2.xml"]]));
    add("ppt/theme/theme2.xml", themeXml());
    override("ppt/notesMasters/notesMaster1.xml", CT + "notesMaster+xml");
    override("ppt/theme/theme2.xml", "application/vnd.openxmlformats-officedocument.theme+xml");
  }

  // the presentation
  const rels = [["rId1", RT + "slideMaster", "slideMasters/slideMaster1.xml"]];
  plans.forEach((p, i) => rels.push(["rId" + (i + 2), RT + "slide", "slides/slide" + (i + 1) + ".xml"]));
  let next = n + 2;
  const notesRid = withNotes ? "rId" + next++ : null;
  if (withNotes) rels.push([notesRid, RT + "notesMaster", "notesMasters/notesMaster1.xml"]);
  rels.push(["rId" + next++, RT + "presProps", "presProps.xml"]);
  rels.push(["rId" + next++, RT + "viewProps", "viewProps.xml"]);
  rels.push(["rId" + next++, RT + "theme", "theme/theme1.xml"]);
  if (withTables) rels.push(["rId" + next++, RT + "tableStyles", "tableStyles.xml"]);
  add("ppt/_rels/presentation.xml.rels", relList(rels));
  let levels = "";
  for (let k = 1; k <= 9; k++) {
    levels += "<a:lvl" + k + "pPr marL=\"" + (k - 1) * 457200 + "\" algn=\"l\" defTabSz=\"914400\" rtl=\"0\" eaLnBrk=\"1\" latinLnBrk=\"0\" hangingPunct=\"1\">" +
      "<a:defRPr sz=\"1800\" kern=\"1200\"><a:solidFill><a:schemeClr val=\"tx1\"/></a:solidFill><a:latin typeface=\"+mn-lt\"/><a:ea typeface=\"+mn-ea\"/><a:cs typeface=\"+mn-cs\"/></a:defRPr></a:lvl" + k + "pPr>";
  }
  add("ppt/presentation.xml", HEAD + "<p:presentation " + NS + " saveSubsetFonts=\"1\"><p:sldMasterIdLst><p:sldMasterId id=\"2147483648\" r:id=\"rId1\"/></p:sldMasterIdLst>" +
    (withNotes ? "<p:notesMasterIdLst><p:notesMasterId r:id=\"" + notesRid + "\"/></p:notesMasterIdLst>" : "") +
    "<p:sldIdLst>" + plans.map((p, i) => "<p:sldId id=\"" + (256 + i) + "\" r:id=\"rId" + (i + 2) + "\"/>").join("") + "</p:sldIdLst>" +
    "<p:sldSz cx=\"" + G.w + "\" cy=\"" + G.h + "\"/><p:notesSz cx=\"6858000\" cy=\"9144000\"/><p:defaultTextStyle><a:defPPr><a:defRPr lang=\"en-US\"/></a:defPPr>" + levels + "</p:defaultTextStyle></p:presentation>");
  override("ppt/presentation.xml", CT + "presentation.main+xml");
  add("ppt/presProps.xml", HEAD + "<p:presentationPr " + NS + "/>");
  override("ppt/presProps.xml", CT + "presProps+xml");
  add("ppt/viewProps.xml", HEAD + "<p:viewPr " + NS + "><p:gridSpacing cx=\"72008\" cy=\"72008\"/></p:viewPr>");
  override("ppt/viewProps.xml", CT + "viewProps+xml");
  if (withTables) {
    add("ppt/tableStyles.xml", tableStylesXml(true));
    override("ppt/tableStyles.xml", CT + "tableStyles+xml");
  }

  // the document properties
  const first = deck.slides.find((s) => s.title) || { title: "" };
  add("docProps/core.xml", HEAD + "<cp:coreProperties xmlns:cp=\"http://schemas.openxmlformats.org/package/2006/metadata/core-properties\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" " +
    "xmlns:dcterms=\"http://purl.org/dc/terms/\" xmlns:dcmitype=\"http://purl.org/dc/dcmitype/\" xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\">" +
    "<dc:title>" + X.escape(first.title) + "</dc:title><dc:creator>Local LLM Chat</dc:creator><cp:lastModifiedBy>Local LLM Chat</cp:lastModifiedBy><cp:revision>1</cp:revision>" +
    "<dcterms:created xsi:type=\"dcterms:W3CDTF\">" + STAMP + "</dcterms:created><dcterms:modified xsi:type=\"dcterms:W3CDTF\">" + STAMP + "</dcterms:modified></cp:coreProperties>");
  override("docProps/core.xml", "application/vnd.openxmlformats-package.core-properties+xml");
  add("docProps/app.xml", HEAD + "<Properties xmlns=\"http://schemas.openxmlformats.org/officeDocument/2006/extended-properties\" xmlns:vt=\"http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes\">" +
    "<TotalTime>0</TotalTime><Application>Local LLM Chat</Application><PresentationFormat>Widescreen</PresentationFormat><Slides>" + n + "</Slides><Notes>" + notesCount +
    "</Notes><HiddenSlides>" + plans.filter((p) => p.hidden).length + "</HiddenSlides><AppVersion>16.0000</AppVersion></Properties>");
  override("docProps/app.xml", "application/vnd.openxmlformats-officedocument.extended-properties+xml");
  add("_rels/.rels", relList([
    ["rId1", RT + "officeDocument", "ppt/presentation.xml"],
    ["rId2", RT_CORE, "docProps/core.xml"],
    ["rId3", RT + "extended-properties", "docProps/app.xml"],
  ]));
  add("[Content_Types].xml", HEAD + "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">" +
    "<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/>" +
    types.map(([p, t]) => "<Override PartName=\"/" + p + "\" ContentType=\"" + t + "\"/>").join("") + "</Types>");

  // [Content_Types].xml and _rels/.rels first, as Office writes them
  const order = ["[Content_Types].xml", "_rels/.rels"];
  parts.sort((a, b) => {
    const ia = order.indexOf(a.name);
    const ib = order.indexOf(b.name);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  return writeZip(parts);
}

function normalizeDeck(input) {
  let deck;
  if (typeof input === "string") deck = parseSlidesText(input);
  else if (input && typeof input === "object" && Array.isArray(input.slides)) deck = checkStructure(input);
  else throw new PptxError("buildPptx needs the text of the deck, or an object with a \"slides\" list.");
  if (!deck.slides.length) {
    throw new PptxError("A presentation needs at least one slide. Start each slide with a line such as \"## Slide 1: Title\".");
  }
  checkLimits(deck);
  return deck;
}

// A .pptx file (a Buffer) from the deck: text in the format described at the top of this file,
// or the structure parseSlidesText returns. Throws a PptxError that names the slide when
// something does not fit or is over a limit. The Buffer's `notes` property lists what was changed
// on the way (bullet levels moved up).
function buildPptx(input) {
  try {
    const deck = normalizeDeck(input);
    const plans = deck.slides.map((s, i) => planSlide(s, i + 1, i === 0));
    const buf = buildPackage(deck, plans);
    buf.notes = deck.notes || [];
    return buf;
  } catch (e) {
    throw asPptxError(e, "The presentation could not be written");
  }
}

module.exports = { readPptx, buildPptx, parseSlidesText, isPptx, PptxError, LIMITS };
