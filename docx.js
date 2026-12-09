"use strict";
// .docx reading and writing for the read_docx and write_docx tools. A .docx is a ZIP of XML
// parts; the text is in word/document.xml (plus footnotes, endnotes, headers and footers).
// This file is plain Node (no dependencies) and is tested without Electron:
//  - readDocx(buf): the document's text as Markdown-ish lines (headings get #, table rows are
//    tab-separated), from the main part and, when they are there, the notes and headers/footers;
//  - buildDocx(text): a minimal, valid .docx package from text (blank line = new paragraph,
//    "#"/"##"/"###" headings, "- " bullets, "1. " numbered lines);
//  - isDocx(buf): whether bytes start with a ZIP local file header (PK\x03\x04).
// Only the ZIP features a .docx needs are handled: stored and deflated entries, no data
// descriptors, no encryption, no ZIP64. Anything else is refused with a clear message.

const zlib = require("zlib");

const MAX_ENTRIES = 4096;        // entries a package may hold
const MAX_ENTRY_BYTES = 200 << 20; // the largest single part that is inflated
const MAX_TOTAL_BYTES = 400 << 20; // the size of all inflated parts together
const MAX_PARAGRAPHS = 20000;    // lines one read produces
const MAX_XML_CHARS = 4000000;   // the most XML one part may hold
const MAX_TEXT = 400000;         // the most text readDocx returns

const BAD_ZIP = "That file is not a readable .docx package (the ZIP container is damaged or uses a format this tool does not read).";
const NOT_WORD = "That .docx file is not a Word document (word/document.xml is missing). It may be damaged, or not made by Word.";

class DocxError extends Error {}

// ---------- ZIP ----------

// The entries of a ZIP, by name (the last of a repeated name wins): { name, method, data }.
function readZip(buf) {
  if (buf.length < 22) throw new DocxError(BAD_ZIP);
  // The end-of-central-directory record, searched from the end (a ZIP may hold a comment).
  let eocd = -1;
  const from = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= from; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new DocxError(BAD_ZIP);
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || off === 0xffffffff) throw new DocxError("That .docx file is a ZIP64 archive, which this tool does not read.");
  const entries = new Map();
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) throw new DocxError(BAD_ZIP);
    const flags = buf.readUInt16LE(off + 8);
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString("utf8");
    if (entries.size >= MAX_ENTRIES && !entries.has(name)) throw new DocxError(BAD_ZIP);
    if (flags & 0x1) throw new DocxError("That .docx file is encrypted (password-protected), which this tool does not read.");
    if (method !== 0 && method !== 8) throw new DocxError(BAD_ZIP);
    // The local header holds the same name and extra fields; the data starts after them.
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) throw new DocxError(BAD_ZIP);
    const dataOff = localOff + 30 + buf.readUInt16LE(localOff + 26) + buf.readUInt16LE(localOff + 28);
    const comp = buf.subarray(dataOff, dataOff + compSize);
    if (comp.length !== compSize) throw new DocxError(BAD_ZIP);
    let data;
    if (method === 0) {
      data = comp;
    } else {
      try { data = zlib.inflateRawSync(comp, { maxOutputLength: MAX_ENTRY_BYTES }); } catch (e) { throw new DocxError(BAD_ZIP); }
    }
    total += data.length;
    if (total > MAX_TOTAL_BYTES) throw new DocxError(BAD_ZIP);
    entries.set(name, { name, method, data });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

// A ZIP of the given entries, each stored or deflated. Entries: { name, data }.
function writeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const comp = zlib.deflateRawSync(e.data, { level: 9 });
    const useComp = comp.length < e.data.length ? comp : e.data;
    const method = useComp === e.data ? 0 : 8;
    const crc = crc32(e.data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);            // version needed: 2.0
    head.writeUInt16LE(0, 6);             // flags: UTF-8 names are marked in the central header
    head.writeUInt16LE(method, 8);
    head.writeUInt16LE(0, 10);            // time (fixed: the bytes must be the same each build)
    head.writeUInt16LE(0x2821, 12);       // date: 1996-01-01
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(useComp.length, 18);
    head.writeUInt32LE(e.data.length, 22);
    head.writeUInt16LE(name.length, 26);
    head.writeUInt16LE(0, 28);
    locals.push(head, name, useComp);
    const cent = Buffer.alloc(46);
    cent.writeUInt32LE(0x02014b50, 0);
    cent.writeUInt16LE(20, 4);            // version made by
    cent.writeUInt16LE(20, 6);            // version needed
    cent.writeUInt16LE(0x800, 8);         // flags: the name is UTF-8
    cent.writeUInt16LE(method, 10);
    cent.writeUInt16LE(0, 12);
    cent.writeUInt16LE(0x2821, 14);
    cent.writeUInt32LE(crc, 16);
    cent.writeUInt32LE(useComp.length, 20);
    cent.writeUInt32LE(e.data.length, 24);
    cent.writeUInt16LE(name.length, 28);
    cent.writeUInt32LE(0, 38);            // external attributes: a plain file
    cent.writeUInt32LE(offset, 42);
    centrals.push(cent, name);
    offset += head.length + name.length + useComp.length;
  }
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

// CRC-32 (the ZIP variant), table built on first use.
let crcTable = null;
function crc32(buf) {
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const isDocx = (buf) => buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;

// ---------- reading ----------

// The text of a .docx package's bytes: { text, paragraphs, tables }. Throws a DocxError for a
// file that is not a readable Word document.
function readDocx(buf) {
  const entries = readZip(buf);
  const main = entries.get("word/document.xml");
  if (!main) throw new DocxError(NOT_WORD);
  const parts = [main];
  for (const part of ["word/footnotes.xml", "word/endnotes.xml"]) {
    const e = entries.get(part);
    if (e) parts.push(e);
  }
  const hf = [...entries.keys()].filter((n) => /^word\/(header|footer)\d*\.xml$/.test(n)).sort();
  for (const n of hf) parts.push(entries.get(n));

  const out = [];
  let paragraphs = 0;
  let tables = 0;
  for (const part of parts) {
    const r = parseDocumentXml(part.data.toString("utf8"));
    paragraphs += r.paragraphs;
    tables += r.tables;
    if (r.text) out.push(r.text);
  }
  let text = out.join("\n");
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT) + "\n[... the document is longer than this tool reads ...]";
  return { text, paragraphs, tables };
}

// One WordprocessingML part as lines. A paragraph is one line (its runs joined; w:br and w:cr
// become \n, w:tab a tab); a table makes a line per row with its cells tab-separated; nested
// tables are flattened. Empty paragraphs between blocks are left out, so the text has no blank
// lines. The XML is parsed with a small scanner (no dependencies).
function parseDocumentXml(xml) {
  if (xml.length > MAX_XML_CHARS) throw new DocxError("That document is too large to read (too much XML).");
  const lines = [];
  let cur = null;          // the paragraph being read (null: not in one)
  let curStyle = null;     // the w:pStyle of the paragraph being read
  let cell = null;         // the words of the table cell being read (null outside a cell)
  let row = null;          // the table row being read
  let depth = 0;           // table depth: > 0 inside a table
  let paragraphs = 0;
  let tables = 0;
  let elements = 0;

  const endPara = () => {
    if (cur === null) return;
    const text = cur.trim();
    const style = curStyle;
    cur = null;
    curStyle = null;
    if (!text) return; // an empty paragraph is left out
    paragraphs++;
    if (depth > 0) {
      if (cell !== null) cell.push(text);
      return;
    }
    if (lines.length >= MAX_PARAGRAPHS) return;
    const m = /^Heading(\d)$/.exec(style || "");
    lines.push(m ? "#".repeat(Math.min(6, Number(m[1]))) + " " + text : text);
  };
  const endRow = () => {
    if (!row) return;
    if (lines.length < MAX_PARAGRAPHS) lines.push(row.join("\t"));
    row = null;
    cell = null;
  };

  const re = /<(\/?)([\w:.-]+)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    if (m[5] !== undefined) {
      // Text between tags.
      if (cur !== null) {
        const t = decodeXml(m[5]);
        if (t) cur += t;
      } else if (cell !== null) {
        const t = decodeXml(m[5]);
        if (t) cell.push(t);
      }
      continue;
    }
    elements++;
    if (elements > 4000000) throw new DocxError("That document is too large to read (too much XML).");
    const close = m[1] === "/";
    const tag = m[2];
    const attrs = m[3] || "";
    if (close) {
      if (tag === "w:p") endPara();
      else if (tag === "w:tc") {
        if (cell !== null) { endPara(); row.push(cell.join(" ").trim()); }
        cell = null;
      } else if (tag === "w:tr") endRow();
      else if (tag === "w:tbl") {
        if (row) endRow();
        depth--;
      }
      continue;
    }
    if (m[4] === "/") {
      // A self-closing tag.
      if (tag === "w:br" || tag === "w:cr") {
        if (cur !== null) cur += "\n";
      } else if (tag === "w:tab") {
        if (cur !== null) cur += "\t";
      } else if (tag === "w:t" && cur !== null) {
        cur += decodeXml(attrs);
      } else if (tag === "w:pStyle") {
        const v = /w:val="([^"]*)"/.exec(attrs);
        if (v && cur !== null) curStyle = v[1];
      }
      continue;
    }
    if (tag === "w:p") {
      cur = "";
      curStyle = null;
    } else if (tag === "w:pStyle") {
      const v = /w:val="([^"]*)"/.exec(attrs);
      if (v && cur !== null) curStyle = v[1];
    } else if (tag === "w:tbl") {
      depth++;
      tables++;
    } else if (tag === "w:tr") {
      row = [];
      cell = null;
    } else if (tag === "w:tc") {
      cell = [];
    }
  }
  endPara();
  endRow();
  return { text: lines.join("\n"), paragraphs, tables };
}

// XML entities and numeric references, in text and in attribute values.
function decodeXml(s) {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => codePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => codePoint(Number(d)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

const codePoint = (n) => {
  if (!Number.isFinite(n) || n < 0 || n > 0x10ffff) return "";
  try { return String.fromCodePoint(n); } catch (e) { return ""; }
};

// ---------- writing ----------

// Text as a minimal .docx package: blank lines end paragraphs, "#"/"##"/"###" make Heading 1
// to 3, "- " makes a bullet, "1. " a numbered line; everything else is a plain paragraph.
function buildDocx(text) {
  const paras = [];
  for (const raw of String(text).replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (!line.trim()) {
      paras.push({ type: "p" });
      continue;
    }
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) { paras.push({ type: "p", style: "Heading" + h[1].length, text: h[2] }); continue; }
    const b = /^-\s+(.*)$/.exec(line);
    if (b) { paras.push({ type: "p", style: "ListParagraph", bullet: true, text: b[1] }); continue; }
    const n = /^(\d+)[.)]\s+(.*)$/.exec(line);
    if (n) { paras.push({ type: "p", style: "ListParagraph", numbered: true, text: n[2] }); continue; }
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
    { name: "word/numbering.xml", data: Buffer.from(numberingXml(), "utf8") },
    { name: "docProps/core.xml", data: Buffer.from(coreXml(), "utf8") },
    { name: "docProps/app.xml", data: Buffer.from(appXml(), "utf8") },
  ]);
}

const xmlHeader = () => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

function paraXml(p) {
  const props = [];
  if (p.style) props.push('<w:pStyle w:val="' + p.style + '"/>');
  if (p.bullet) props.push('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>');
  if (p.numbered) props.push('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>');
  const runs = (p.text || "").split("\n").map((part, i) =>
    (i > 0 ? "<w:br/>" : "") + "<w:t xml:space=\"preserve\">" + escapeXml(part) + "</w:t>"
  ).join("");
  return "<w:p>" + (props.length ? "<w:pPr>" + props.join("") + "</w:pPr>" : "") + "<w:r>" + runs + "</w:r></w:p>";
}

function escapeXml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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
  '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>' +
  '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>' +
  '<w:pPr><w:spacing w:before="240" w:after="80"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/>' +
  '<w:pPr><w:spacing w:before="200" w:after="60"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/>' +
  '<w:pPr><w:spacing w:before="160" w:after="40"/></w:pPr><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/></w:style>' +
  "</w:styles>";

const numberingXml = () => xmlHeader() +
  '<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
  '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/>' +
  '<w:lvlText w:val="\u2022"/><w:lvlJc w:val="left"/></w:lvl></w:abstractNum>' +
  '<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/>' +
  '<w:lvlText w:val="%1."/><w:lvlJc w:val="left"/></w:lvl></w:abstractNum>' +
  '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>' +
  '<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>' +
  "</w:numbering>";

const coreXml = () => xmlHeader() +
  '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
  'xmlns:dc="http://purl.org/dc/elements/1.1/">' +
  "<dc:title>Untitled</dc:title><dc:creator></dc:creator></cp:coreProperties>";

const appXml = () => xmlHeader() +
  '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">' +
  "<Application>Local LLM Chat</Application></Properties>";

module.exports = { readDocx, buildDocx, isDocx, readZip, writeZip, DocxError };