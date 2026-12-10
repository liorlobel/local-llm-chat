"use strict";
// .docx reading and writing for the read_docx and write_docx tools. A .docx is a ZIP of XML
// parts; the text is in word/document.xml (plus footnotes, endnotes, headers and footers).
// This file is plain Node and is tested without Electron:
//  - readDocx(buf): the document's text as Markdown-ish lines (headings get #, table rows are
//    tab-separated), from the main part and, when they are there, the notes and headers/footers;
//  - buildDocx(text): a minimal, valid .docx package from text (every line is a paragraph, a
//    blank line an empty one; "#"/"##"/"###" headings, "- " bullets, "1. " numbered lines);
//  - isDocx(buf): whether bytes start with a ZIP local file header (PK\x03\x04).
// The ZIP container is read and written by zip.js (parts are inflated when asked for, and
// checked against their size and CRC) and the XML is scanned with xml.js, so what holds for
// those holds here: linear time, no entity expansion, any namespace prefix.

const X = require("./xml");
const { readZip, writeZip, isZip, ZipError } = require("./zip");

const MAX_PARAGRAPHS = 20000;    // lines one part produces
const MAX_XML_CHARS = 4000000;   // the most XML one part may hold
const MAX_TEXT = 400000;         // the most text readDocx returns
const MAX_LISTS = 1000;          // numbered lists buildDocx starts afresh (more continue the last)

const NOT_WORD = "That .docx file is not a Word document (word/document.xml is missing). It may be damaged, or not made by Word.";
const TOO_MUCH_XML = "That document is too large to read (too much XML).";
const TOO_DEEP = "That document is nested more deeply than this tool reads.";
const CUT_NOTE = "[... the document is longer than this tool reads ...]";

class DocxError extends Error {}

const isDocx = isZip;

// ---------- reading ----------

// The text of a .docx package's bytes: { text, paragraphs, tables, cut }. `cut` is true when
// part of the document is not in the text (it has more lines or characters than are read); the
// text then ends with a note that says so. Throws a DocxError for a file that is not a
// readable Word document.
function readDocx(buf) {
  try {
    return readParts(readZip(buf, ".docx"));
  } catch (e) {
    // zip.js and xml.js have errors of their own; the tools know this one
    if (e instanceof ZipError || e instanceof X.XmlError) throw new DocxError(e.message);
    throw e;
  }
}

function readParts(zip) {
  if (!zip.has("word/document.xml")) throw new DocxError(NOT_WORD);
  const names = ["word/document.xml"];
  for (const part of ["word/footnotes.xml", "word/endnotes.xml"]) if (zip.has(part)) names.push(part);
  names.push(...zip.names.filter((n) => /^word\/(header|footer)\d*\.xml$/i.test(n)).sort());

  const headingOf = headingResolver(zip);
  const out = [];
  let paragraphs = 0;
  let tables = 0;
  let cut = false;
  for (const name of names) {
    // more bytes than three times the characters allowed is more characters than allowed
    if (zip.get(name).length > 3 * MAX_XML_CHARS) throw new DocxError(TOO_MUCH_XML);
    const r = parseDocumentXml(zip.text(name), headingOf);
    paragraphs += r.paragraphs;
    tables += r.tables;
    if (r.cut) cut = true;
    if (r.text) out.push(r.text);
  }
  let text = out.join("\n");
  if (text.length > MAX_TEXT) {
    text = text.slice(0, MAX_TEXT) + "\n" + CUT_NOTE;
    cut = true;
  }
  return { text, paragraphs, tables, cut };
}

// The attribute of a token that is written with a prefix (w:val), or without one.
const valueOf = (t, local) => {
  const v = X.relAttr(t, local);
  return v !== undefined ? v : X.attr(t, local);
};

// A function from a paragraph style's id to the heading level (1 to 6) it stands for, 0 for a
// style that is not a heading. Word keeps the English name of its built-in styles in styles.xml
// ("heading 1") whatever the language of the program, and gives the style an id of its own
// language, so the id is looked up there: by that name, by an outline level, and through the
// style it is based on. The English ids (Heading1) work without a styles.xml too. A styles part
// that cannot be read leaves the ids as the only guide; it does not stop the text being read.
function headingResolver(zip) {
  const styles = new Map(); // style id -> { name, outline (null: none), based }
  try {
    if (zip.has("word/styles.xml") && zip.get("word/styles.xml").length <= 3 * MAX_XML_CHARS) {
      let cur = null;
      for (const t of X.tokens(zip.text("word/styles.xml"))) {
        if (t.type === "close") {
          if (t.local === "style") cur = null;
        } else if (t.type === "open") {
          if (t.local === "style") {
            const id = t.self ? undefined : valueOf(t, "styleId");
            cur = id === undefined ? null : { name: "", outline: null, based: "" };
            if (cur) styles.set(id, cur);
          } else if (cur && t.local === "name") {
            cur.name = valueOf(t, "val") || "";
          } else if (cur && t.local === "basedOn") {
            cur.based = valueOf(t, "val") || "";
          } else if (cur && t.local === "outlineLvl") {
            const n = parseInt(valueOf(t, "val"), 10);
            if (n >= 0) cur.outline = n;
          }
        }
      }
    }
  } catch (e) {
    if (!(e instanceof ZipError || e instanceof X.XmlError)) throw e;
    styles.clear();
  }
  const levelOf = (id) => {
    for (let s = styles.get(id), hops = 0; s && hops < 20; s = styles.get(s.based), hops++) {
      const m = /^heading\s*([1-9])$/i.exec(s.name.trim());
      if (m) return Number(m[1]);
      if (s.outline !== null) return s.outline < 9 ? s.outline + 1 : 0; // 9 is body text
    }
    const e = /^Heading([1-9])$/i.exec(id);
    return e ? Number(e[1]) : 0;
  };
  const known = new Map();
  return (id) => {
    let level = known.get(id);
    if (level === undefined) {
      level = Math.min(6, levelOf(id));
      known.set(id, level);
    }
    return level;
  };
}

// One WordprocessingML part as lines. A paragraph is one line (its runs joined; w:br and w:cr
// become \n, w:tab a tab); a table makes a line per row with its cells tab-separated, and a
// table inside a cell is flattened into the words of that cell. Empty paragraphs between blocks
// are left out, so the text has no blank lines. Only the text of w:t is text: field
// instructions (w:instrText), deleted text (everything inside w:del and w:moveFrom) and the
// fallback copy Word writes beside a drawing (mc:Fallback) are skipped, and so is the space
// between tags. A text box in a paragraph (w:txbxContent holds paragraphs of its own) is read
// after that paragraph's own text. Elements are matched by local name, so any namespace prefix
// will do. headingOf(styleId) is the heading level of a paragraph style (0: none). After
// MAX_PARAGRAPHS lines the rest of the part is dropped, with a note at the end (`cut`).
function parseDocumentXml(xml, headingOf) {
  if (xml.length > MAX_XML_CHARS) throw new DocxError(TOO_MUCH_XML);
  const lines = [];
  const paras = [];        // the paragraphs being read, outermost first: { text, style, grids, after }
  const grids = [];        // the tables being read, outermost first: { row, cell }
  const stack = [];        // the local names of the open elements
  let skipFrom = -1;       // when >= 0: the stack index of the element whose content is skipped
  let textOn = false;      // inside a w:t
  let inChange = 0;        // inside a w:pPrChange (the old properties of a paragraph)
  let paragraphs = 0;
  let tables = 0;
  let cut = false;

  const addLine = (s) => {
    if (lines.length < MAX_PARAGRAPHS) lines.push(s);
    else cut = true;
  };
  // A finished paragraph: a table cell takes it as words, otherwise it is a line (with # for a heading).
  const emit = (text, style) => {
    if (grids.length) {
      const g = grids[grids.length - 1];
      if (g.cell !== null) g.cell.push(text);
      return;
    }
    const level = style ? headingOf(style) : 0;
    addLine(level ? "#".repeat(level) + " " + text : text);
  };
  const endPara = () => {
    const p = paras.pop();
    if (!p) return;
    const text = p.text.trim();
    if (text) paragraphs++; // an empty paragraph is left out
    const outer = paras.length ? paras[paras.length - 1] : null;
    if (outer && outer.grids === p.grids) {
      // in a text box inside a paragraph: it comes after that paragraph's own text
      if (text) outer.after.push({ text, style: p.style });
      for (const a of p.after) outer.after.push(a);
    } else {
      if (text) emit(text, p.style);
      for (const a of p.after) emit(a.text, a.style);
    }
  };
  const addText = (s) => {
    if (!s) return;
    const p = paras[paras.length - 1];
    if (p) {
      p.text += s;
    } else if (grids.length && grids[grids.length - 1].cell !== null) {
      grids[grids.length - 1].cell.push(s); // text in a cell with no paragraph around it
    }
  };
  const closeCell = (g) => {
    if (g.cell === null) return;
    g.row.push(g.cell.join(" ").trim());
    g.cell = null;
  };
  const endRow = () => {
    const g = grids[grids.length - 1];
    if (!g || g.row === null) return;
    closeCell(g);
    const cells = g.row;
    g.row = null;
    if (grids.length === 1) {
      addLine(cells.join("\t"));
    } else {
      // a table inside a table: its row is words of the cell around it
      const outer = grids[grids.length - 2];
      const words = cells.filter(Boolean).join(" ");
      if (outer.cell !== null && words) outer.cell.push(words);
    }
  };

  const push = (name) => {
    if (stack.length >= X.LIMITS.depth) throw new DocxError(TOO_DEEP);
    stack.push(name);
  };
  const open = (t) => {
    const name = t.local;
    if (skipFrom >= 0) { // inside what is skipped: only the nesting is followed
      if (!t.self) push(name);
      return;
    }
    const p = paras[paras.length - 1];
    const g = grids[grids.length - 1];
    switch (name) {
      case "Fallback": case "del": case "moveFrom":
        if (!t.self) { push(name); skipFrom = stack.length - 1; }
        return;
      case "p":
        if (!t.self) {
          push(name);
          paras.push({ text: "", style: null, grids: grids.length, after: [] });
        }
        return;
      case "t":
        if (!t.self) { push(name); textOn = true; }
        return;
      case "br": case "cr": case "tab": // in a run (w:tab is also a tab stop, in w:tabs)
        if (p && stack[stack.length - 1] === "r") p.text += name === "tab" ? "\t" : "\n";
        break;
      case "pStyle":
        if (p && !inChange && stack[stack.length - 1] === "pPr") {
          const v = valueOf(t, "val");
          if (v !== undefined) p.style = v;
        }
        break;
      case "pPrChange":
        if (!t.self) { push(name); inChange++; }
        return;
      case "tbl":
        if (!t.self) { push(name); grids.push({ row: null, cell: null }); tables++; }
        return;
      case "tr":
        if (!t.self) {
          push(name);
          if (g) { endRow(); g.row = []; } // a row left open is closed here
        }
        return;
      case "tc":
        if (!t.self) {
          push(name);
          if (g && g.row !== null) { closeCell(g); g.cell = []; }
        }
        return;
      default:
    }
    if (!t.self) push(name);
  };
  // What closing an element does (the one in the middle of the stack is closed with those
  // inside it, innermost first, so an element left open does not hold up the rest).
  const onClose = (name) => {
    switch (name) {
      case "t": textOn = false; break;
      case "pPrChange": inChange--; break;
      case "p": endPara(); break;
      case "tc": if (grids.length) closeCell(grids[grids.length - 1]); break;
      case "tr": endRow(); break;
      case "tbl": endRow(); grids.pop(); break;
      default:
    }
  };
  const popTo = (k) => {
    while (stack.length > k) {
      const name = stack.pop();
      if (skipFrom >= 0 && stack.length >= skipFrom) { // inside what is skipped, or its start
        if (stack.length === skipFrom) skipFrom = -1;
        continue;
      }
      onClose(name);
    }
  };

  for (const t of X.tokens(xml)) {
    if (t.type === "text") {
      if (textOn && skipFrom < 0) addText(t.text);
    } else if (t.type === "open") {
      open(t);
    } else {
      const k = stack.lastIndexOf(t.local);
      if (k >= 0) popTo(k);
    }
  }
  popTo(0); // elements left open at the end
  if (cut) lines.push(CUT_NOTE);
  return { text: lines.join("\n"), paragraphs, tables, cut };
}

// ---------- writing ----------

// Text as a minimal .docx package: every line is a paragraph (a blank line an empty one),
// "#"/"##"/"###" make Heading 1 to 3, "- " makes a bullet, "1. " a numbered line; everything else
// is a plain paragraph. A vertical tab or a form feed (a line break or a page break in text from
// Word or a PDF) ends a line like a line feed; the other characters XML cannot hold are dropped
// before a line is looked at ("# " and a backspace is the plain paragraph "#", not an empty
// heading). The patterns below end in (.*)$ with the s flag: U+2028 and U+2029 are text, and
// without it a long run of spaces before one would be tried again from every position.
// Numbered lines in a row are one list, and a list starts again when something else comes
// between them or the numbers start over, at the number the first line has.
function buildDocx(text) {
  const paras = [];
  const starts = []; // the number each numbered list begins at: list k is w:num 2 + k
  let list = -1;     // the numbered list the last line was in (-1: none)
  let last = 0;      // the number that line had
  for (const raw of X.clean(String(text).replace(/\r\n?|[\v\f]/g, "\n")).split("\n")) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      paras.push({ type: "p" });
      continue;
    }
    const n = /^(\d+)[.)]\s+(.*)$/s.exec(line);
    if (n) {
      const num = Number(n[1]);
      if (list < 0 || num < last) {
        if (starts.length < MAX_LISTS) starts.push(num <= 99999 ? num : 1);
        list = starts.length - 1; // past MAX_LISTS the last list goes on
      }
      last = num;
      paras.push({ type: "p", style: "ListParagraph", numId: 2 + list, text: n[2] });
      continue;
    }
    list = -1;
    const h = /^(#{1,3})\s+(.*)$/s.exec(line);
    if (h) { paras.push({ type: "p", style: "Heading" + h[1].length, text: h[2] }); continue; }
    const b = /^-\s+(.*)$/s.exec(line);
    if (b) { paras.push({ type: "p", style: "ListParagraph", bullet: true, text: b[1] }); continue; }
    paras.push({ type: "p", text: line });
  }
  const body = paras.map((p) => paraXml(p)).join("");
  const document = xmlHeader() +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    "<w:body>" + body +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" ' +
    'w:header="709" w:footer="709" w:gutter="0"/></w:sectPr>' +
    "</w:body></w:document>";
  return writeZip([
    { name: "[Content_Types].xml", data: Buffer.from(contentTypes(), "utf8") },
    { name: "_rels/.rels", data: Buffer.from(rootRels(), "utf8") },
    { name: "word/_rels/document.xml.rels", data: Buffer.from(docRels(), "utf8") },
    { name: "word/document.xml", data: Buffer.from(document, "utf8") },
    { name: "word/styles.xml", data: Buffer.from(stylesXml(), "utf8") },
    { name: "word/numbering.xml", data: Buffer.from(numberingXml(starts.length ? starts : [1]), "utf8") },
    { name: "docProps/core.xml", data: Buffer.from(coreXml(), "utf8") },
    { name: "docProps/app.xml", data: Buffer.from(appXml(), "utf8") },
  ]);
}

const xmlHeader = () => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

// Whether text starts (by its first letter) in a right-to-left script, as pptx.js decides it.
const FIRST_LETTER = /\p{L}/u;
const RTL_LETTER = /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;
function isRtl(text) {
  const m = FIRST_LETTER.exec(text);
  return !!m && RTL_LETTER.test(m[0]);
}

// One paragraph: w:pPr holds its style, its list (numbering) and its direction, in the order
// the schema asks for. The text is one run; a paragraph that starts in a right-to-left script
// is marked right-to-left (w:bidi, which also puts it against the right margin, and w:rtl on
// the run), so punctuation, Latin words and list numbers fall on the right side of it.
function paraXml(p) {
  const text = p.text || "";
  const rtl = isRtl(text);
  const props = [];
  if (p.style) props.push('<w:pStyle w:val="' + p.style + '"/>');
  if (p.bullet) props.push('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>');
  if (p.numId) props.push('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="' + p.numId + '"/></w:numPr>');
  if (rtl) props.push("<w:bidi/>");
  return "<w:p>" + (props.length ? "<w:pPr>" + props.join("") + "</w:pPr>" : "") +
    "<w:r>" + (rtl ? "<w:rPr><w:rtl/></w:rPr>" : "") + '<w:t xml:space="preserve">' + X.escape(text) + "</w:t></w:r></w:p>";
}

const contentTypes = () => xmlHeader() +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
  '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>' +
  '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
  '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
  "</Types>";

const rootRels = () => xmlHeader() +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
  '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
  '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>' +
  "</Relationships>";

const docRels = () => xmlHeader() +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
  '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>' +
  "</Relationships>";

const stylesXml = () => xmlHeader() +
  '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
  // w:cs and w:szCs (and w:bCs) are the font, size and bold of right-to-left and other complex scripts
  '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Arial"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>' +
  '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>' +
  '<w:pPr><w:spacing w:before="240" w:after="80"/></w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/>' +
  '<w:pPr><w:spacing w:before="200" w:after="60"/></w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/>' +
  '<w:pPr><w:spacing w:before="160" w:after="40"/></w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/></w:style>' +
  "</w:styles>";

// The numbering part: numId 1 is the bullet list; each numbered list is a num of its own (2, 3,
// ...) that starts at its own number, so a second list does not carry on from the first.
const numberingXml = (starts) => xmlHeader() +
  '<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
  '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/>' +
  '<w:lvlText w:val="\u2022"/><w:lvlJc w:val="left"/></w:lvl></w:abstractNum>' +
  '<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/>' +
  '<w:lvlText w:val="%1."/><w:lvlJc w:val="left"/></w:lvl></w:abstractNum>' +
  '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>' +
  starts.map((s, i) => '<w:num w:numId="' + (2 + i) + '"><w:abstractNumId w:val="1"/>' +
    '<w:lvlOverride w:ilvl="0"><w:startOverride w:val="' + s + '"/></w:lvlOverride></w:num>').join("") +
  "</w:numbering>";

const coreXml = () => xmlHeader() +
  '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
  'xmlns:dc="http://purl.org/dc/elements/1.1/">' +
  "<dc:title>Untitled</dc:title><dc:creator></dc:creator></cp:coreProperties>";

const appXml = () => xmlHeader() +
  '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">' +
  "<Application>Local LLM Chat</Application></Properties>";

module.exports = { readDocx, buildDocx, isDocx, DocxError };