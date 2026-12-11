"use strict";
// PDF documents (.pdf) for the read_pdf tool: the text of each page, as lines. Plain Node, no
// dependencies, tested without Electron (test/pdf.test.js) and compared with poppler's pdftotext
// on real papers (see the README).
//  - readPdf(buf, opts): { pageCount, pages, text, info, ... } - "## Page N" and the lines of
//    that page, for all pages or for the ones opts.pages asks for ("3", "3-5", "2,4-6").
//  - Never writes anything and never runs anything in the file: only the text drawing commands
//    of the page contents are read, and fonts only for the map from their codes to characters.
//
// What it reads: a cross-reference table or stream (or, when those are damaged, the file is
// scanned for its objects), compressed object streams, Flate, LZW, ASCII85, ASCIIHex and
// RunLength data with PNG and TIFF predictors, and the standard password-less encryption (RC4
// 40/128 and AES 128/256 with the empty user password, as most publishers' PDFs have). A file
// that needs a password is refused, and so is an encryption this does not know.
// Text comes out in the order the file draws it, which is the reading order for papers made by
// LaTeX or Word; a new line starts where the drawing moves to another line, and a space where it
// moves right by more than a word space or a TJ adjustment is wider than one. It does not
// rebuild columns, tables or the order of a page whose text was drawn out of order, it does not
// read text that is a picture (a scan: the page is marked as having no text), and it cannot
// read a font whose characters are glyph numbers with no ToUnicode map (the page says so).

const zlib = require("zlib");
const crypto = require("crypto");

class PdfError extends Error {}

const LIMITS = {
  streamBytes: 96 << 20,   // one stream, once decoded
  pages: 20000,            // pages listed
  textChars: 6000000,      // characters of text one call reads
  ops: 4000000,            // text and state operators looked at on one page (drawing operators are not counted)
  forms: 2000,             // reusable page parts (forms) drawn on one page
  formDepth: 6,            // forms inside forms
  pageBytes: 128 << 20,    // the content streams of one page, all together, once decoded
  wEntries: 300000,        // glyph widths one font may list
  cmapEntries: 1000000,    // single characters one character map may list
  cmapRanges: 20000,       // ranges one character map may list
  runMs: 20000,            // one call stops here and says where (the tool's worker is stopped at 30 s)
  nest: 100,               // arrays and dictionaries inside one another (real files have a handful)
  strBytes: 4 << 20,       // one string of the file (a line of text is a few hundred bytes)
  objStmBytes: 256 << 20,  // the object streams of a file, once decoded, all together
  cmapTotal: 4000000,      // entries of all the character maps of a file together
  codespace: 64,           // code space ranges one character map may list (real ones have a few)
};

// ---------------------------------------------------------------- syntax

const EOF = { eof: true };
const ARR_END = { arrEnd: true };
const DICT_END = { dictEnd: true };
class Name { constructor(n) { this.name = n; } }
class Cmd { constructor(c) { this.cmd = c; } }
class Ref { constructor(n, g) { this.num = n; this.gen = g; } }
class Str { constructor(b) { this.b = b; } }
class Dict {
  constructor() { this.map = new Map(); }
  get(k) { return this.map.get(k); }
  has(k) { return this.map.has(k); }
}
class Stream {
  constructor(dict, start, len, num, gen) { this.dict = dict; this.start = start; this.len = len; this.num = num; this.gen = gen; }
}

const WS = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) WS[c] = 1;
const DELIM = new Uint8Array(256);
for (const c of "()<>[]{}/%") DELIM[c.charCodeAt(0)] = 1;

const hexVal = (c) => (c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1);

// A number: signs, digits and at most one point, with a digit somewhere. Longer than 64 characters is
// not a number (and a run of digits that long would only cost time).
function parseNum(w) {
  const len = w.length;
  if (len === 0 || len > 64) return null;
  let i = 0;
  let neg = false;
  while (i < len) {
    const c = w.charCodeAt(i);
    if (c === 45) neg = true; else if (c !== 43) break;
    i++;
  }
  let digits = 0;
  let dot = false;
  for (let j = i; j < len; j++) {
    const c = w.charCodeAt(j);
    if (c >= 48 && c <= 57) digits++;
    else if (c === 46 && !dot) dot = true;
    else return null;
  }
  if (!digits) return null;
  const n = Number(w.slice(i));
  return neg ? -n : n;
}

class Lexer {
  constructor(buf, pos, end, strFn) { this.b = buf; this.p = pos; this.end = end === undefined ? buf.length : end; this.strFn = strFn || null; this.depth = 0; }

  skipWs() {
    const b = this.b;
    while (this.p < this.end) {
      const c = b[this.p];
      if (WS[c]) this.p++;
      else if (c === 37) { while (this.p < this.end && b[this.p] !== 10 && b[this.p] !== 13) this.p++; }
      else break;
    }
  }

  regular(isName) {
    const b = this.b;
    const s = this.p;
    let p = s;
    while (p < this.end && !WS[b[p]] && !DELIM[b[p]]) p++;
    if (p === s) p++;
    this.p = p;
    let w = b.toString("latin1", s, Math.min(p, b.length)); // p can be one past the end, after a "/" that ends the data
    if (isName && w.indexOf("#") >= 0) w = w.replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
    return w;
  }

  // refs: an integer followed by "int R" is a reference (not in content streams, where it never is).
  next(refs) {
    this.skipWs();
    if (this.p >= this.end) return EOF;
    const b = this.b;
    const c = b[this.p];
    if (c === 47) { this.p++; return new Name(this.regular(true)); }
    if (c === 40) return this.litString();
    if (c === 60) {
      if (b[this.p + 1] === 60) { this.p += 2; return this.dict(refs); }
      return this.hexString();
    }
    if (c === 91) {
      this.p++;
      if (++this.depth > LIMITS.nest) throw new PdfError("This PDF nests its data too deeply to be read.");
      const arr = [];
      for (;;) {
        const t = this.next(refs);
        if (t === EOF || t === ARR_END) break;
        arr.push(t);
      }
      this.depth--;
      return arr;
    }
    if (c === 93) { this.p++; return ARR_END; }
    if (c === 62) {
      if (b[this.p + 1] === 62) { this.p += 2; return DICT_END; }
      this.p++;
      if (++this.depth > LIMITS.nest) throw new PdfError("This PDF nests its data too deeply to be read.");
      const v = this.next(refs);
      this.depth--;
      return v;
    }
    if (c === 123 || c === 125 || c === 41) { this.p++; return new Cmd(String.fromCharCode(c)); }
    const w = this.regular(false);
    const f = w.charCodeAt(0);
    if ((f >= 48 && f <= 57) || f === 43 || f === 45 || f === 46) {
      const n = parseNum(w);
      if (n !== null) {
        if (refs && /^\d+$/.test(w)) {
          const save = this.p;
          this.skipWs();
          if (b[this.p] >= 48 && b[this.p] <= 57) {
            const w2 = this.regular(false);
            if (/^\d+$/.test(w2)) {
              this.skipWs();
              if (b[this.p] === 82 && (this.p + 1 >= this.end || WS[b[this.p + 1]] || DELIM[b[this.p + 1]])) {
                this.p++;
                return new Ref(Number(w), Number(w2));
              }
            }
          }
          this.p = save;
        }
        return n;
      }
    }
    if (w === "true") return true;
    if (w === "false") return false;
    if (w === "null") return null;
    return new Cmd(w);
  }

  dict(refs) {
    if (++this.depth > LIMITS.nest) throw new PdfError("This PDF nests its data too deeply to be read.");
    const d = new Dict();
    for (;;) {
      const k = this.next(refs);
      if (k === EOF || k === DICT_END) break;
      if (!(k instanceof Name)) continue;
      const v = this.next(refs);
      if (v === EOF || v === DICT_END) break;
      if (v === ARR_END) continue;
      d.map.set(k.name, v);
    }
    this.depth--;
    return d;
  }

  litString() {
    const b = this.b;
    let p = this.p + 1;
    let depth = 1;
    const out = [];
    while (p < this.end) {
      if (out.length > LIMITS.strBytes) throw new PdfError("A string in this PDF is too large to be read.");
      const c = b[p++];
      if (c === 92) {
        const e = b[p++];
        if (e === 110) out.push(10);
        else if (e === 114) out.push(13);
        else if (e === 116) out.push(9);
        else if (e === 98) out.push(8);
        else if (e === 102) out.push(12);
        else if (e === 13) { if (b[p] === 10) p++; }
        else if (e === 10) { /* a line continued */ }
        else if (e >= 48 && e <= 55) {
          let v = e - 48;
          for (let i = 0; i < 2 && b[p] >= 48 && b[p] <= 55; i++) v = v * 8 + b[p++] - 48;
          out.push(v & 255);
        } else if (e !== undefined) out.push(e);
      } else if (c === 40) { depth++; out.push(c); }
      else if (c === 41) { if (--depth === 0) break; out.push(c); }
      else out.push(c);
    }
    this.p = p;
    const buf = Buffer.from(out);
    return new Str(this.strFn ? this.strFn(buf) : buf);
  }

  hexString() {
    const b = this.b;
    let p = this.p + 1;
    const hex = [];
    while (p < this.end && b[p] !== 62) {
      const v = hexVal(b[p++]);
      if (v >= 0) hex.push(v);
      if (hex.length > LIMITS.strBytes * 2) throw new PdfError("A string in this PDF is too large to be read.");
    }
    this.p = p + 1;
    if (hex.length % 2) hex.push(0);
    const out = Buffer.alloc(hex.length >> 1);
    for (let i = 0; i < out.length; i++) out[i] = hex[2 * i] * 16 + hex[2 * i + 1];
    return new Str(this.strFn ? this.strFn(out) : out);
  }
}

// ---------------------------------------------------------------- stream filters

function inflate(data) {
  const opts = { maxOutputLength: LIMITS.streamBytes };
  try { return zlib.inflateSync(data, opts); } catch (e) {
    if (e && e.code === "ERR_BUFFER_TOO_LARGE") throw new PdfError("a stream is too large to read");
  }
  try { return zlib.inflateSync(data, Object.assign({ finishFlush: zlib.constants.Z_SYNC_FLUSH }, opts)); } catch (e) { return null; }
}

// The output of a filter: bytes in a buffer that grows, and a stop when it is larger than a stream may be
// (a few bytes of input can ask for gigabytes).
class Out {
  constructor() { this.b = Buffer.allocUnsafe(1 << 16); this.n = 0; }
  need(k) {
    if (this.n + k > LIMITS.streamBytes) throw new PdfError("a stream is too large to read");
    if (this.n + k > this.b.length) {
      let c = this.b.length;
      while (c < this.n + k) c *= 2;
      const nb = Buffer.allocUnsafe(c);
      this.b.copy(nb, 0, 0, this.n);
      this.b = nb;
    }
  }
  push(v) { this.need(1); this.b[this.n++] = v; }
  fill(v, k) { this.need(k); this.b.fill(v, this.n, this.n + k); this.n += k; }
  done() { return this.b.subarray(0, this.n); }
}

// LZW with the table as prefix and last byte of each string, so that it holds at most 4096 entries of a
// few bytes each, and stops adding at 4096 (as a conforming encoder does) however long the input goes on.
function lzw(data, early) {
  const out = new Out();
  const prefix = new Int32Array(4096);
  const last = new Uint8Array(4096);
  const first = new Uint8Array(4096);
  const size = new Int32Array(4096);
  for (let i = 0; i < 256; i++) { prefix[i] = -1; last[i] = i; first[i] = i; size[i] = 1; }
  let next = 258;
  let bits = 0, acc = 0, pos = 0;
  let width = 9;
  let prev = -1;
  const emit = (code) => {
    const n = size[code];
    out.need(n);
    let at = out.n + n - 1;
    for (let c = code; c >= 0; c = prefix[c]) out.b[at--] = last[c];
    out.n += n;
  };
  const add = (p, c) => {
    if (next >= 4096) return;
    prefix[next] = p; last[next] = c; first[next] = first[p]; size[next] = size[p] + 1;
    next++;
  };
  for (;;) {
    while (bits < width && pos < data.length) { acc = (acc << 8) | data[pos++]; bits += 8; }
    if (bits < width) break;
    const code = (acc >> (bits - width)) & ((1 << width) - 1);
    bits -= width;
    acc &= (1 << bits) - 1;
    if (code === 256) { next = 258; width = 9; prev = -1; continue; }
    if (code === 257) break;
    if (prev < 0) {
      if (code > 255) return out.done();
      emit(code);
    } else if (code < next && code !== 256 && code !== 257) {
      emit(code);
      add(prev, first[code]);
    } else if (code === next && next < 4096) {
      add(prev, first[prev]);
      emit(code);
    } else return out.done();
    prev = code;
    const n = next + (early ? 1 : 0);
    width = n >= 2048 ? 12 : n >= 1024 ? 11 : n >= 512 ? 10 : 9;
  }
  return out.done();
}

function ascii85(data) {
  const out = new Out();
  let tuple = [];
  const flush = (n) => {
    let v = 0;
    for (let i = 0; i < 5; i++) v = v * 85 + (tuple[i] === undefined ? 84 : tuple[i]);
    for (let i = 0; i < n - 1; i++) out.push(Math.floor(v / 2 ** (24 - 8 * i)) & 255);
  };
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    if (c === 126) break;
    if (WS[c]) continue;
    if (c === 122 && tuple.length === 0) { out.fill(0, 4); continue; }
    if (c < 33 || c > 117) continue;
    tuple.push(c - 33);
    if (tuple.length === 5) { flush(5); tuple = []; }
  }
  if (tuple.length > 1) flush(tuple.length);
  return out.done();
}

function asciiHex(data) {
  const hex = [];
  for (const c of data) { if (c === 62) break; const v = hexVal(c); if (v >= 0) hex.push(v); }
  if (hex.length % 2) hex.push(0);
  const out = Buffer.alloc(hex.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = hex[2 * i] * 16 + hex[2 * i + 1];
  return out;
}

function runLength(data) {
  const out = new Out();
  for (let i = 0; i < data.length;) {
    const n = data[i++];
    if (n === 128) break;
    if (n < 128) { for (let j = 0; j <= n && i < data.length; j++) out.push(data[i++]); }
    else if (i < data.length) out.fill(data[i++], 257 - n);
  }
  return out.done();
}

function unpredict(data, pred, colors, bpc, columns) {
  if (!pred || pred === 1) return data;
  const bpp = Math.max(1, (colors * bpc + 7) >> 3);
  const row = (columns * colors * bpc + 7) >> 3;
  if (row <= 0) return data;
  if (pred >= 10) {
    const rows = Math.floor(data.length / (row + 1));
    const out = Buffer.alloc(rows * row);
    for (let r = 0; r < rows; r++) {
      const f = data[r * (row + 1)];
      const src = r * (row + 1) + 1;
      const dst = r * row;
      for (let i = 0; i < row; i++) {
        const x = data[src + i];
        const a = i >= bpp ? out[dst + i - bpp] : 0;
        const b = r > 0 ? out[dst - row + i] : 0;
        const c = r > 0 && i >= bpp ? out[dst - row + i - bpp] : 0;
        let v;
        if (f === 0) v = x;
        else if (f === 1) v = x + a;
        else if (f === 2) v = x + b;
        else if (f === 3) v = x + ((a + b) >> 1);
        else if (f === 4) {
          const p = a + b - c;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
        } else v = x;
        out[dst + i] = v & 255;
      }
    }
    return out;
  }
  if (pred === 2 && bpc === 8) {
    const out = Buffer.from(data);
    for (let i = 0; i < out.length; i++) { if (i % row >= colors) out[i] = (out[i] + out[i - colors]) & 255; }
    return out;
  }
  return data;
}

// ---------------------------------------------------------------- encryption

const PAD = Buffer.from("28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A", "hex");
const md5 = (...parts) => { const h = crypto.createHash("md5"); for (const p of parts) h.update(p); return h.digest(); };

function rc4(key, data) {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  for (let i = 0, j = 0; i < 256; i++) { j = (j + s[i] + key[i % key.length]) & 255; const t = s[i]; s[i] = s[j]; s[j] = t; }
  const out = Buffer.alloc(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) {
    i = (i + 1) & 255; j = (j + s[i]) & 255;
    const t = s[i]; s[i] = s[j]; s[j] = t;
    out[n] = data[n] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}

function aesCbc(key, iv, data, pad) {
  const alg = key.length === 32 ? "aes-256-cbc" : "aes-128-cbc";
  const d = crypto.createDecipheriv(alg, key, iv);
  d.setAutoPadding(false);
  const body = data.subarray(0, data.length - (data.length % 16));
  let out = Buffer.concat([d.update(body), d.final()]);
  if (pad && out.length) {
    const n = out[out.length - 1];
    if (n >= 1 && n <= 16 && n <= out.length) out = out.subarray(0, out.length - n);
  }
  return out;
}

// The hash of a version 6 (PDF 2.0) password check, ISO 32000-2 algorithm 2.B.
function hash2B(pw, salt, udata) {
  let k = crypto.createHash("sha256").update(Buffer.concat([pw, salt, udata])).digest();
  let e = Buffer.alloc(0);
  for (let i = 0; i < 64 || e[e.length - 1] > i - 32; i++) {
    const unit = Buffer.concat([pw, k, udata]);
    const k1 = Buffer.concat(new Array(64).fill(unit));
    const c = crypto.createCipheriv("aes-128-cbc", k.subarray(0, 16), k.subarray(16, 32));
    c.setAutoPadding(false);
    e = Buffer.concat([c.update(k1), c.final()]);
    let mod = 0;
    for (let j = 0; j < 16; j++) mod += e[j];
    k = crypto.createHash(["sha256", "sha384", "sha512"][mod % 3]).update(e).digest();
  }
  return k.subarray(0, 32);
}

function makeCrypt(doc, enc) {
  const num = (k) => doc.num(enc.get(k));
  const bytes = (k) => { const v = doc.resolve(enc.get(k)); return v instanceof Str ? v.b : Buffer.alloc(0); };
  if (!(doc.name(enc.get("Filter")) === "Standard")) throw new PdfError("This PDF uses a security handler that is not supported.");
  const V = num("V") || 0;
  const R = num("R") || 2;
  const O = bytes("O"), U = bytes("U");
  let fileKey;
  let stmAlg, strAlg;
  const cf = doc.resolve(enc.get("CF"));
  const method = (nameKey) => {
    if (V < 4) return "rc4";
    const n = doc.name(enc.get(nameKey)) || "Identity";
    if (n === "Identity") return "none";
    const f = cf instanceof Dict ? doc.resolve(cf.get(n)) : null;
    const m = f instanceof Dict ? doc.name(f.get("CFM")) : "";
    return m === "V2" ? "rc4" : m === "AESV2" ? "aes128" : m === "AESV3" ? "aes256" : "none";
  };
  stmAlg = method("StmF");
  strAlg = method("StrF");
  if (V >= 5) {
    if (R !== 5 && R !== 6) throw new PdfError("This PDF uses an encryption that is not supported.");
    const pw = Buffer.alloc(0);
    const h = R === 5 ? (p, s) => crypto.createHash("sha256").update(Buffer.concat([p, s])).digest() : (p, s) => hash2B(p, s, Buffer.alloc(0));
    if (U.length < 48 || !h(pw, U.subarray(32, 40)).equals(U.subarray(0, 32))) throw new PdfError("This PDF needs a password to open.");
    const ue = bytes("UE");
    const ik = h(pw, U.subarray(40, 48));
    const d = crypto.createDecipheriv("aes-256-cbc", ik, Buffer.alloc(16));
    d.setAutoPadding(false);
    fileKey = Buffer.concat([d.update(ue.subarray(0, 32)), d.final()]);
  } else {
    if (V > 4 || R > 4 || R < 2) throw new PdfError("This PDF uses an encryption that is not supported.");
    const keyLen = V === 1 ? 5 : V === 4 ? 16 : Math.min(16, Math.max(5, Math.floor((num("Length") || 40) / 8)));
    const idv = doc.resolve(doc.trailer && doc.trailer.get("ID"));
    const id0 = Array.isArray(idv) && doc.resolve(idv[0]) instanceof Str ? doc.resolve(idv[0]).b : Buffer.alloc(0);
    const P = Buffer.alloc(4);
    P.writeInt32LE(num("P") | 0);
    const encMeta = doc.resolve(enc.get("EncryptMetadata")) !== false;
    let h = md5(PAD, O.subarray(0, 32), P, id0, R >= 4 && !encMeta ? Buffer.from([255, 255, 255, 255]) : Buffer.alloc(0));
    if (R >= 3) for (let i = 0; i < 50; i++) h = md5(h.subarray(0, keyLen));
    fileKey = h.subarray(0, keyLen);
    let ok;
    if (R === 2) ok = rc4(fileKey, PAD).equals(U.subarray(0, 32));
    else {
      let y = rc4(fileKey, md5(PAD, id0));
      for (let i = 1; i <= 19; i++) y = rc4(Buffer.from(fileKey.map((b) => b ^ i)), y);
      ok = y.subarray(0, 16).equals(U.subarray(0, 16));
    }
    if (!ok) throw new PdfError("This PDF needs a password to open.");
  }
  const objKey = (n, g, aes) => md5(fileKey, Buffer.from([n & 255, (n >> 8) & 255, (n >> 16) & 255, g & 255, (g >> 8) & 255]), aes ? Buffer.from("sAlT") : Buffer.alloc(0)).subarray(0, Math.min(fileKey.length + 5, 16));
  const run = (alg, data, n, g) => {
    if (alg === "none") return data;
    if (alg === "rc4") return rc4(objKey(n, g, false), data);
    if (data.length < 16) return Buffer.alloc(0);
    const key = alg === "aes256" ? fileKey : objKey(n, g, true);
    try { return aesCbc(key, data.subarray(0, 16), data.subarray(16), true); } catch (e) { return Buffer.alloc(0); }
  };
  return {
    str: (buf, n, g) => run(strAlg, buf, n, g),
    stream: (buf, n, g, dict) => (doc.name(dict.get("Type")) === "XRef" ? buf : run(stmAlg, buf, n, g)),
  };
}

// ---------------------------------------------------------------- the file

const BAD = { bad: true };

class Doc {
  constructor(buf, deadline) {
    this.buf = buf;
    this.xref = new Map();
    this.cache = new Map();
    this.objStms = new Map();
    this.loading = new Set();
    this.trailer = null;
    this.crypt = null;
    this.cryptDone = false;
    this.rebuilt = false;
    this.deadline = deadline || 0; // the time (Date.now()) after which long loops give up, from the first byte read
    this.cmaps = new Map(); // the character maps read, by stream: fonts that share one read it once
    this.cmapTotal = 0;
    this.objStmBytes = 0;
    this.lastEnd = undefined;
    const at = buf.indexOf("%PDF-");
    if (at < 0 || at > 1024) throw new PdfError("This is not a PDF file.");
    try { this.readXrefs(); } catch (e) {
      if (e instanceof PdfError) throw e;
      this.xref = new Map();
      this.trailer = null;
    }
    if (!this.trailer || !this.trailer.has("Root")) this.rebuild();
    this.setupEncryption();
    if (!this.catalog() && !this.rebuilt) { this.rebuild(); this.setupEncryption(); }
    if (!this.catalog()) throw new PdfError("This PDF is damaged: its page list cannot be found.");
  }

  readXrefs() {
    const b = this.buf;
    const sx = b.lastIndexOf("startxref");
    if (sx < 0) throw new Error("no startxref");
    const lx = new Lexer(b, sx + 9, b.length);
    let pos = lx.next(false);
    const seen = new Set();
    const queue = [];
    if (typeof pos === "number") queue.push(pos);
    while (queue.length) {
      pos = queue.shift();
      if (seen.has(pos) || pos < 0 || pos >= b.length) continue;
      seen.add(pos);
      const t = this.readXrefAt(pos);
      if (!t) throw new Error("bad xref");
      if (!this.trailer) this.trailer = t;
      else for (const [k, v] of t.map) if (!this.trailer.has(k)) this.trailer.map.set(k, v);
      const stm = t.get("XRefStm");
      if (typeof stm === "number") queue.push(stm);
      const prev = t.get("Prev");
      if (typeof prev === "number") queue.push(prev);
    }
  }

  readXrefAt(pos) {
    const b = this.buf;
    const lx = new Lexer(b, pos, b.length);
    lx.skipWs();
    if (b.toString("latin1", lx.p, lx.p + 4) === "xref") {
      lx.p += 4;
      for (;;) {
        const first = lx.next(false);
        if (first instanceof Cmd && first.cmd === "trailer") break;
        const count = lx.next(false);
        if (typeof first !== "number" || typeof count !== "number") throw new Error("bad xref table");
        for (let i = 0; i < count; i++) {
          const off = lx.next(false), gen = lx.next(false), t = lx.next(false);
          if (typeof off !== "number" || !(t instanceof Cmd)) throw new Error("bad xref entry");
          const n = first + i;
          if (this.xref.has(n)) continue;
          this.xref.set(n, t.cmd === "n" ? { type: 1, offset: off, gen } : { type: 0 });
        }
      }
      const d = lx.next(true);
      return d instanceof Dict ? d : null;
    }
    const s = this.parseAt(pos, undefined);
    if (!(s instanceof Stream)) return null;
    const dict = s.dict;
    const w = (dict.get("W") || []).map((x) => (typeof x === "number" ? x : -1));
    if (w.length < 3 || w.slice(0, 3).some((x) => !Number.isInteger(x) || x < 0 || x > 8) || w[0] + w[1] + w[2] === 0) return null;
    const data = this.decode(s, this.rawStream(s, true));
    if (!data) return null;
    const size = typeof dict.get("Size") === "number" ? dict.get("Size") : 0;
    const index = Array.isArray(dict.get("Index")) ? dict.get("Index") : [0, size];
    const rowLen = w[0] + w[1] + w[2];
    let p = 0;
    const field = (n, dflt) => { if (n === 0) return dflt; let v = 0; for (let i = 0; i < n; i++) v = v * 256 + data[p++]; return v; };
    for (let i = 0; i + 1 < index.length; i += 2) {
      if (typeof index[i] !== "number" || typeof index[i + 1] !== "number") continue;
      for (let j = 0; j < index[i + 1] && p + rowLen <= data.length; j++) {
        const t = field(w[0], 1), f2 = field(w[1], 0), f3 = field(w[2], 0);
        const n = index[i] + j;
        if (this.xref.has(n)) continue;
        this.xref.set(n, t === 1 ? { type: 1, offset: f2, gen: f3 } : t === 2 ? { type: 2, stm: f2, idx: f3 } : { type: 0 });
      }
    }
    return dict;
  }

  // The file is scanned for "N G obj" when its cross-reference data is missing or wrong.
  rebuild() {
    this.rebuilt = true;
    const buf = this.buf;
    const s = buf.latin1Slice(0, buf.length);
    this.xref = new Map();
    this.cache = new Map();
    this.objStms = new Map();
    const trailer = new Dict();
    const re = /(?:^|[\r\n\t \]>])(\d{1,10})[\r\n\t ]+(\d{1,5})[\r\n\t ]+obj(?![a-z])/g;
    let m;
    const xrefStreams = [];
    const objStms = [];
    let seen = 0;
    while ((m = re.exec(s))) {
      if ((++seen & 255) === 0) this.check();
      const num = Number(m[1]);
      const off = m.index + m[0].indexOf(m[1]);
      this.xref.set(num, { type: 1, offset: off, gen: Number(m[2]) });
      // Only this object's own dictionary: what follows "stream" or "endobj" is another object's.
      let head = s.substr(off, 600);
      const stop = head.search(/stream|endobj/);
      if (stop >= 0) head = head.slice(0, stop);
      if (/\/Type\s*\/XRef/.test(head)) xrefStreams.push(off);
      else if (/\/Type\s*\/ObjStm/.test(head)) objStms.push(num);
    }
    let at = 0;
    let words = 0;
    while ((at = s.indexOf("trailer", at)) >= 0) {
      if ((++words & 255) === 0) this.check();
      let q = at + 7;
      while (q < buf.length && WS[buf[q]]) q++;
      if (buf[q] === 60) { // only a dictionary can follow it
        const lx = new Lexer(buf, q, buf.length);
        const d = lx.next(true);
        if (d instanceof Dict) for (const [k, v] of d.map) trailer.map.set(k, v);
      }
      at += 7;
    }
    for (const off of xrefStreams) {
      this.check();
      const o = this.parseAt(off, undefined);
      if (o instanceof Stream) for (const [k, v] of o.dict.map) if (!["Length", "Filter", "DecodeParms", "W", "Index", "Type"].includes(k)) trailer.map.set(k, v);
    }
    this.trailer = trailer;
    this.cryptDone = false;
    this.crypt = null;
    if (trailer.has("Encrypt")) this.setupEncryption();
    this.cache = new Map();
    for (const sn of objStms) {
      this.check();
      try {
        const st = this.loadObjStm(sn);
        if (st) st.objs.forEach(([n], idx) => { const e = this.xref.get(n); if (!e || e.type !== 1) this.xref.set(n, { type: 2, stm: sn, idx }); });
      } catch (e) { /* an unreadable stream of objects is skipped */ }
    }
    if (!trailer.has("Root")) {
      let looked = 0;
      for (const [n, e] of this.xref) {
        if ((++looked & 63) === 0) this.check();
        if (e.type !== 1) continue;
        let o = null;
        try { o = this.getObject(n, 0); } catch (err) { o = null; }
        if (o instanceof Dict && this.name(o.get("Type")) === "Catalog") { trailer.map.set("Root", new Ref(n, 0)); break; }
      }
    }
  }

  setupEncryption() {
    if (this.cryptDone) return;
    this.cryptDone = true;
    const t = this.trailer;
    const e = t && t.get("Encrypt");
    if (e === undefined || e === null) return;
    const enc = this.resolve(e);
    if (!(enc instanceof Dict)) throw new PdfError("This PDF is encrypted in a way that is not supported.");
    try { this.crypt = makeCrypt(this, enc); } catch (err) {
      if (err instanceof PdfError) throw err;
      throw new PdfError("This PDF is encrypted in a way that is damaged or not supported.");
    }
    // Objects read before this point (the encryption dictionary) are kept as they were: never decrypted.
    if (e instanceof Ref) { const keep = this.cache.get(e.num); this.cache = new Map(); this.cache.set(e.num, keep); } else this.cache = new Map();
    this.objStms = new Map();
  }

  catalog() {
    const r = this.d(this.trailer, "Root");
    if (!(r instanceof Dict)) return null;
    return this.d(r, "Pages") instanceof Dict ? r : null;
  }

  // ---- objects

  resolve(x) {
    let n = 0;
    while (x instanceof Ref) {
      x = this.getObject(x.num, x.gen);
      if (++n > 32) return null;
    }
    return x === undefined ? null : x;
  }

  d(obj, key) {
    const dict = obj instanceof Dict ? obj : obj instanceof Stream ? obj.dict : null;
    return dict ? this.resolve(dict.get(key)) : null;
  }

  num(x) { const v = this.resolve(x); return typeof v === "number" && isFinite(v) ? v : 0; }
  name(x) { const v = this.resolve(x); return v instanceof Name ? v.name : ""; }

  getObject(num) {
    if (this.cache.has(num)) return this.cache.get(num);
    const e = this.xref.get(num);
    if (!e || e.type === 0) return null;
    if (this.loading.has(num)) return null;
    this.loading.add(num);
    let v = null;
    try {
      if (e.type === 1) {
        v = this.parseAt(e.offset, num);
        if (v === BAD) {
          this.loading.delete(num);
          if (!this.rebuilt) { this.rebuild(); return this.getObject(num); }
          v = null;
        }
      } else v = this.fromObjStm(e.stm, e.idx, num);
    } finally { this.loading.delete(num); }
    this.cache.set(num, v === undefined ? null : v);
    return v === undefined ? null : v;
  }

  parseAt(offset, expect) {
    const b = this.buf;
    if (!(offset >= 0 && offset < b.length)) return BAD;
    const lx = new Lexer(b, offset, b.length);
    const n = lx.next(false), g = lx.next(false), kw = lx.next(false);
    if (typeof n !== "number" || typeof g !== "number" || !(kw instanceof Cmd) || kw.cmd !== "obj") return BAD;
    if (expect !== undefined && n !== expect) return BAD;
    if (this.crypt) lx.strFn = (buf) => this.crypt.str(buf, n, g);
    const val = lx.next(true);
    if (val instanceof Dict) {
      lx.skipWs();
      if (b.toString("latin1", lx.p, lx.p + 6) === "stream") {
        let p = lx.p + 6;
        if (b[p] === 13 && b[p + 1] === 10) p += 2;
        else if (b[p] === 10 || b[p] === 13) p++;
        let len = this.num(val.get("Length"));
        const ends = (at) => { let q = at; while (q < b.length && WS[b[q]]) q++; return b.toString("latin1", q, q + 9) === "endstream"; };
        if (!(len > 0 && p + len <= b.length && ends(p + len)) && !(len === 0 && ends(p))) {
          if (this.lastEnd === undefined) this.lastEnd = b.lastIndexOf("endstream");
          let e = p <= this.lastEnd ? b.indexOf("endstream", p) : -1; // not searched for to the end of the file when none is left
          if (e < 0) e = b.length;
          len = e - p;
          if (len > 0 && b[p + len - 1] === 10) len--;
          if (len > 0 && b[p + len - 1] === 13) len--;
        }
        return new Stream(val, p, len, n, g);
      }
    }
    return val;
  }

  loadObjStm(stmNum) {
    let st = this.objStms.get(stmNum);
    if (st) return st;
    const s = this.getObject(stmNum);
    if (!(s instanceof Stream)) return null;
    const data = this.streamData(s);
    if (!data) return null;
    this.objStmBytes += data.length;
    if (this.objStmBytes > LIMITS.objStmBytes) throw new PdfError("The object streams of this PDF are too large to be read.");
    const n = this.num(s.dict.get("N"));
    const first = this.num(s.dict.get("First"));
    const lx = new Lexer(data, 0, Math.min(first, data.length));
    const objs = [];
    for (let i = 0; i < n; i++) {
      const on = lx.next(false), off = lx.next(false);
      if (typeof on !== "number" || typeof off !== "number") break;
      objs.push([on, off]);
    }
    st = { data, first, objs };
    this.objStms.set(stmNum, st);
    return st;
  }

  fromObjStm(stmNum, idx, num) {
    const st = this.loadObjStm(stmNum);
    if (!st) return null;
    let ent = st.objs[idx];
    if (!ent || ent[0] !== num) ent = st.objs.find((o) => o[0] === num);
    if (!ent) return null;
    return new Lexer(st.data, st.first + ent[1], st.data.length).next(true);
  }

  // ---- streams

  rawStream(s, noCrypt) {
    const raw = this.buf.subarray(s.start, s.start + s.len);
    return this.crypt && !noCrypt ? this.crypt.stream(raw, s.num, s.gen, s.dict) : raw;
  }

  streamData(s) { return this.decode(s, this.rawStream(s, false)); }

  // Gives up (the reading stops where it is, and says so) once the time of this call has run out.
  check() { if (this.deadline && Date.now() > this.deadline) throw new PdfError("reading took too long"); }

  decode(s, data) {
    let filters = this.d(s.dict, "Filter") || this.d(s.dict, "F");
    let parms = this.d(s.dict, "DecodeParms") || this.d(s.dict, "DP");
    if (filters === null) return data;
    if (!Array.isArray(filters)) { filters = [filters]; parms = [parms]; }
    else if (!Array.isArray(parms)) parms = [parms];
    for (let i = 0; i < filters.length && data; i++) {
      const f = this.name(filters[i]);
      const p = this.resolve(parms[i]);
      const pnum = (k, dflt) => { const v = p instanceof Dict ? this.num(p.get(k)) : 0; return v || dflt; };
      if (f === "FlateDecode" || f === "Fl") data = inflate(data);
      else if (f === "LZWDecode" || f === "LZW") data = lzw(data, p instanceof Dict && p.has("EarlyChange") ? this.num(p.get("EarlyChange")) !== 0 : true);
      else if (f === "ASCII85Decode" || f === "A85") data = ascii85(data);
      else if (f === "ASCIIHexDecode" || f === "AHx") data = asciiHex(data);
      else if (f === "RunLengthDecode" || f === "RL") data = runLength(data);
      else if (f === "Crypt") continue;
      else return null;
      if (data && (f === "FlateDecode" || f === "Fl" || f === "LZWDecode" || f === "LZW")) {
        data = unpredict(data, pnum("Predictor", 1), pnum("Colors", 1), pnum("BitsPerComponent", 8), pnum("Columns", 1));
      }
    }
    return data;
  }

  // ---- pages

  pages() {
    const root = this.catalog();
    const out = [];
    const seen = new Set();
    const walk = (node, inherited, depth) => {
      node = this.resolve(node);
      if (!(node instanceof Dict) || seen.has(node) || depth > 64 || out.length >= LIMITS.pages) return;
      seen.add(node);
      const res = node.has("Resources") ? this.d(node, "Resources") : inherited;
      const kids = this.d(node, "Kids");
      if (Array.isArray(kids) && this.name(node.get("Type")) !== "Page") for (const k of kids) walk(k, res, depth + 1);
      else out.push({ dict: node, resources: res });
    };
    walk(root.get("Pages"), null, 0);
    if (!out.length) {
      let seenObjects = 0;
      for (const n of [...this.xref.keys()].sort((a, b) => a - b)) {
        if (out.length >= LIMITS.pages) break;
        if ((++seenObjects & 255) === 0) this.check();
        const o = this.getObject(n);
        if (o instanceof Dict && this.name(o.get("Type")) === "Page") out.push({ dict: o, resources: this.d(o, "Resources") });
      }
    }
    return out;
  }

  info() {
    const i = this.d(this.trailer, "Info");
    const text = (k) => {
      const v = i instanceof Dict ? this.resolve(i.get(k)) : null;
      if (!(v instanceof Str)) return "";
      const b = v.b;
      let s;
      if (b.length >= 2 && b[0] === 254 && b[1] === 255) { s = ""; for (let j = 2; j + 1 < b.length; j += 2) s += String.fromCharCode((b[j] << 8) | b[j + 1]); }
      else s = b.latin1Slice(0, b.length);
      return clean(s).slice(0, 300);
    };
    return { title: text("Title"), author: text("Author") };
  }
}

// ---------------------------------------------------------------- characters

const GLYPHS = new Map();
(function fill() {
  const put = (names, start) => names.split(" ").forEach((n, i) => GLYPHS.set(n, String.fromCharCode(start + i)));
  put("space exclam quotedbl numbersign dollar percent ampersand quotesingle parenleft parenright asterisk plus comma hyphen period slash zero one two three four five six seven eight nine colon semicolon less equal greater question at", 32);
  for (let i = 0; i < 26; i++) { GLYPHS.set(String.fromCharCode(65 + i), String.fromCharCode(65 + i)); GLYPHS.set(String.fromCharCode(97 + i), String.fromCharCode(97 + i)); }
  put("bracketleft backslash bracketright asciicircum underscore grave", 91);
  put("braceleft bar braceright asciitilde", 123);
  put("nbspace exclamdown cent sterling currency yen brokenbar section dieresis copyright ordfeminine guillemotleft logicalnot sfthyphen registered macron degree plusminus twosuperior threesuperior acute mu paragraph periodcentered cedilla onesuperior ordmasculine guillemotright onequarter onehalf threequarters questiondown Agrave Aacute Acircumflex Atilde Adieresis Aring AE Ccedilla Egrave Eacute Ecircumflex Edieresis Igrave Iacute Icircumflex Idieresis Eth Ntilde Ograve Oacute Ocircumflex Otilde Odieresis multiply Oslash Ugrave Uacute Ucircumflex Udieresis Yacute Thorn germandbls agrave aacute acircumflex atilde adieresis aring ae ccedilla egrave eacute ecircumflex edieresis igrave iacute icircumflex idieresis eth ntilde ograve oacute ocircumflex otilde odieresis divide oslash ugrave uacute ucircumflex udieresis yacute thorn ydieresis", 160);
  const extra = "endash 2013 emdash 2014 quoteleft 2018 quoteright 2019 quotesinglbase 201A quotedblleft 201C quotedblright 201D quotedblbase 201E dagger 2020 daggerdbl 2021 bullet 2022 ellipsis 2026 perthousand 2030 guilsinglleft 2039 guilsinglright 203A Euro 20AC trademark 2122 " +
    "fi FB01 fl FB02 ff FB00 ffi FB03 ffl FB04 OE 152 oe 153 Scaron 160 scaron 161 Zcaron 17D zcaron 17E Ydieresis 178 florin 192 circumflex 2C6 tilde 2DC minus 2212 fraction 2044 dotlessi 131 Lslash 141 lslash 142 breve 2D8 dotaccent 2D9 ring 2DA ogonek 2DB caron 2C7 hungarumlaut 2DD " +
    "Alpha 391 Beta 392 Gamma 393 Delta 394 Epsilon 395 Zeta 396 Eta 397 Theta 398 Iota 399 Kappa 39A Lambda 39B Mu 39C Nu 39D Xi 39E Omicron 39F Pi 3A0 Rho 3A1 Sigma 3A3 Tau 3A4 Upsilon 3A5 Phi 3A6 Chi 3A7 Psi 3A8 Omega 3A9 " +
    "alpha 3B1 beta 3B2 gamma 3B3 delta 3B4 epsilon 3B5 zeta 3B6 eta 3B7 theta 3B8 iota 3B9 kappa 3BA lambda 3BB nu 3BD xi 3BE omicron 3BF pi 3C0 rho 3C1 sigma1 3C2 sigma 3C3 tau 3C4 upsilon 3C5 phi 3C6 chi 3C7 psi 3C8 omega 3C9 theta1 3D1 phi1 3D5 omega1 3D6 " +
    "lessequal 2264 greaterequal 2265 notequal 2260 approxequal 2248 infinity 221E summation 2211 product 220F integral 222B partialdiff 2202 radical 221A arrowleft 2190 arrowup 2191 arrowright 2192 arrowdown 2193 arrowboth 2194 element 2208 similar 223C proportional 221D asteriskmath 2217 nabla 2207 universal 2200 existential 2203 emptyset 2205 intersection 2229 union 222A equivalence 2261 therefore 2234 angle 2220 logicaland 2227 logicalor 2228 circlemultiply 2297 dotmath 22C5 " +
    "Cacute 106 cacute 107 Ccaron 10C ccaron 10D Dcaron 10E dcaron 10F Eogonek 118 eogonek 119 Ecaron 11A ecaron 11B Gbreve 11E gbreve 11F Idotaccent 130 Nacute 143 nacute 144 Ncaron 147 ncaron 148 Odblacute 150 odblacute 151 Rcaron 158 rcaron 159 Sacute 15A sacute 15B Scedilla 15E scedilla 15F Tcaron 164 tcaron 165 Uring 16E uring 16F Udblacute 170 udblacute 171 Zacute 179 zacute 17A Zdotaccent 17B zdotaccent 17C";
  const t = extra.split(" ");
  for (let i = 0; i + 1 < t.length; i += 2) GLYPHS.set(t[i], String.fromCharCode(parseInt(t[i + 1], 16)));
})();

function glyphToUnicode(name) {
  if (!name) return "";
  const base = name.split(".")[0];
  if (!base) return "";
  return base.split("_").map((part) => {
    if (GLYPHS.has(part)) return GLYPHS.get(part);
    let m = /^uni((?:[0-9A-Fa-f]{4})+)$/.exec(part);
    if (m) return m[1].match(/.{4}/g).map((h) => String.fromCharCode(parseInt(h, 16))).join("");
    m = /^u([0-9A-Fa-f]{4,6})$/.exec(part);
    if (m) { const cp = parseInt(m[1], 16); return cp <= 0x10FFFF ? String.fromCodePoint(cp) : ""; }
    return "";
  }).join("");
}

const cps = (hex) => hex.split(" ").map((h) => (h === "0" ? "" : String.fromCharCode(parseInt(h, 16))));
const WIN_HIGH = cps("20AC 0 201A 192 201E 2026 2020 2021 2C6 2030 160 2039 152 0 17D 0 0 2018 2019 201C 201D 2022 2013 2014 2DC 2122 161 203A 153 0 17E 178");
const MAC_HIGH = cps("C4 C5 C7 C9 D1 D6 DC E1 E0 E2 E4 E3 E5 E7 E9 E8 EA EB ED EC EE EF F1 F3 F2 F4 F6 F5 FA F9 FB FC 2020 B0 A2 A3 A7 2022 B6 DF AE A9 2122 B4 A8 2260 C6 D8 221E B1 2264 2265 A5 B5 2202 2211 220F 3C0 222B AA BA 3A9 E6 F8 BF A1 AC 221A 192 2248 2206 AB BB 2026 A0 C0 C3 D5 152 153 2013 2014 201C 201D 2018 2019 F7 25CA FF 178 2044 20AC 2039 203A FB01 FB02 2021 B7 201A 201E 2030 C2 CA C1 CB C8 CD CE CF CC D3 D4 F8FF D2 DA DB D9 131 2C6 2DC AF 2D8 2D9 2DA B8 2DD 2DB 2C7");
const STD_HIGH = {
  161: "exclamdown", 162: "cent", 163: "sterling", 164: "fraction", 165: "yen", 166: "florin", 167: "section", 168: "currency", 169: "quotesingle", 170: "quotedblleft", 171: "guillemotleft", 172: "guilsinglleft", 173: "guilsinglright", 174: "fi", 175: "fl",
  177: "endash", 178: "dagger", 179: "daggerdbl", 180: "periodcentered", 182: "paragraph", 183: "bullet", 184: "quotesinglbase", 185: "quotedblbase", 186: "quotedblright", 187: "guillemotright", 188: "ellipsis", 189: "perthousand", 191: "questiondown",
  193: "grave", 194: "acute", 195: "circumflex", 196: "tilde", 197: "macron", 198: "breve", 199: "dotaccent", 200: "dieresis", 202: "ring", 203: "cedilla", 205: "hungarumlaut", 206: "ogonek", 207: "caron", 208: "emdash",
  225: "AE", 227: "ordfeminine", 232: "Lslash", 233: "Oslash", 234: "OE", 235: "ordmasculine", 241: "ae", 245: "dotlessi", 248: "lslash", 249: "oslash", 250: "oe", 251: "germandbls",
};

function baseTable(kind) {
  const t = new Array(256).fill("");
  for (let c = 32; c < 127; c++) t[c] = String.fromCharCode(c);
  if (kind === "WinAnsiEncoding") {
    for (let c = 128; c < 160; c++) t[c] = WIN_HIGH[c - 128];
    for (let c = 160; c < 256; c++) t[c] = String.fromCharCode(c);
    t[127] = t[129] = t[141] = t[143] = t[144] = t[157] = "•";
  } else if (kind === "MacRomanEncoding") {
    for (let c = 128; c < 256; c++) t[c] = MAC_HIGH[c - 128];
  } else {
    t[39] = "’"; t[96] = "‘";
    for (const c of Object.keys(STD_HIGH)) t[c] = glyphToUnicode(STD_HIGH[c]);
  }
  return t;
}
const BASES = {};
const base = (k) => BASES[k] || (BASES[k] = baseTable(k));

// ---------------------------------------------------------------- CMaps and fonts

const beInt = (b) => { let v = 0; for (const x of b) v = v * 256 + x; return v; };
function utf16(b) {
  if (b.length % 2) return b.latin1Slice(0, b.length);
  let s = "";
  for (let i = 0; i < b.length; i += 2) s += String.fromCharCode((b[i] << 8) | b[i + 1]);
  return s;
}

// The range of a sorted list that holds code (the lists are sorted by their first code), or null.
function findRange(ranges, code) {
  let lo = 0, hi = ranges.length - 1, at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid][0] <= code) { at = mid; lo = mid + 1; } else hi = mid - 1;
  }
  for (let k = at, n = 0; k >= 0 && n < 8; k--, n++) if (code <= ranges[k][1]) return ranges[k];
  return null;
}

function parseCMap(data, check) {
  const cm = { space: [], bf: new Map(), ranges: [], cidRanges: [], cidChars: new Map() };
  const lx = new Lexer(data, 0, data.length);
  let mode = "";
  let buf = [];
  let ticks = 0;
  let room = LIMITS.cmapEntries;
  const strs = (a) => a.every((x) => x instanceof Str);
  for (;;) {
    if (check && (++ticks & 4095) === 0) check();
    const t = lx.next(false);
    if (t === EOF) break;
    if (t instanceof Cmd) {
      const c = t.cmd;
      if (c.startsWith("begin")) { mode = c.slice(5); buf = []; }
      else if (c.startsWith("end")) {
        if (mode === "codespacerange") for (let i = 0; i + 1 < buf.length; i += 2) { if (strs([buf[i], buf[i + 1]]) && cm.space.length < LIMITS.codespace) cm.space.push({ len: buf[i].b.length, lo: beInt(buf[i].b), hi: beInt(buf[i + 1].b) }); }
        else if (mode === "bfchar") for (let i = 0; i + 1 < buf.length; i += 2) { if (buf[i] instanceof Str && buf[i + 1] instanceof Str && room-- > 0) cm.bf.set(beInt(buf[i].b), utf16(buf[i + 1].b)); }
        else if (mode === "bfrange") {
          for (let i = 0; i + 2 < buf.length; i += 3) {
            if (!(buf[i] instanceof Str && buf[i + 1] instanceof Str)) continue;
            const lo = beInt(buf[i].b), hi = beInt(buf[i + 1].b), dst = buf[i + 2];
            if (Array.isArray(dst)) dst.forEach((x, j) => { if (x instanceof Str && lo + j <= hi && room-- > 0) cm.bf.set(lo + j, utf16(x.b)); });
            else if (dst instanceof Str && hi >= lo) {
              const s = utf16(dst.b);
              if (hi - lo < 512) { if ((room -= hi - lo + 1) >= 0) for (let j = 0; j <= hi - lo; j++) cm.bf.set(lo + j, s ? s.slice(0, -1) + String.fromCharCode(s.charCodeAt(s.length - 1) + j) : ""); }
              else if (cm.ranges.length < LIMITS.cmapRanges) cm.ranges.push([lo, hi, s]);
            }
          }
        } else if (mode === "cidrange") for (let i = 0; i + 2 < buf.length; i += 3) { if (buf[i] instanceof Str && buf[i + 1] instanceof Str && typeof buf[i + 2] === "number" && cm.cidRanges.length < LIMITS.cmapRanges) cm.cidRanges.push([beInt(buf[i].b), beInt(buf[i + 1].b), buf[i + 2]]); }
        else if (mode === "cidchar") for (let i = 0; i + 1 < buf.length; i += 2) { if (buf[i] instanceof Str && typeof buf[i + 1] === "number" && room-- > 0) cm.cidChars.set(beInt(buf[i].b), buf[i + 1]); }
        mode = ""; buf = [];
      }
      continue;
    }
    if (mode) buf.push(t);
  }
  cm.ranges.sort((a, b) => a[0] - b[0]);
  cm.cidRanges.sort((a, b) => a[0] - b[0]);
  cm.unicode = (code) => {
    const v = cm.bf.get(code);
    if (v !== undefined) return v;
    const r = findRange(cm.ranges, code);
    return r ? r[2].slice(0, -1) + String.fromCharCode(r[2].charCodeAt(r[2].length - 1) + code - r[0]) : undefined;
  };
  cm.cid = (code) => {
    const c = cm.cidChars.get(code);
    if (c !== undefined) return c;
    const r = findRange(cm.cidRanges, code);
    return r ? r[2] + code - r[0] : code;
  };
  return cm;
}

// Fonts that point at one stream share the map read from it; a stream that fails is not tried again for the next font.
function readCMap(doc, x) {
  const s = doc.resolve(x);
  if (!(s instanceof Stream)) return null;
  if (doc.cmaps.has(s)) return doc.cmaps.get(s);
  doc.check();
  doc.cmaps.set(s, null);
  const data = doc.streamData(s);
  const cm = data ? parseCMap(data, () => doc.check()) : null;
  if (cm) {
    doc.cmapTotal += cm.bf.size + cm.cidChars.size + cm.ranges.length + cm.cidRanges.length + cm.space.length + 1;
    if (doc.cmapTotal > LIMITS.cmapTotal) throw new PdfError("The fonts of this PDF are too large to be read.");
  }
  doc.cmaps.set(s, cm);
  return cm;
}

function simpleFont(doc, fd, sub, toUni) {
  const first = doc.num(fd.get("FirstChar"));
  const wArr = doc.resolve(fd.get("Widths"));
  const widths = Array.isArray(wArr) ? wArr.map((w) => doc.num(w)) : null;
  const desc = doc.d(fd, "FontDescriptor");
  const missing = desc ? doc.num(desc.get("MissingWidth")) : 0;
  const flags = desc ? doc.num(desc.get("Flags")) : 0;
  const scale = sub === "Type3" ? ((doc.resolve(fd.get("FontMatrix")) || [])[0] || 0.001) * 1000 : 1;
  const enc = doc.d(fd, "Encoding");
  let baseName = "";
  let diffs = null;
  if (enc instanceof Name) baseName = enc.name;
  else if (enc instanceof Dict) { baseName = doc.name(enc.get("BaseEncoding")); diffs = doc.resolve(enc.get("Differences")); }
  const table = (baseName ? base(baseName) : sub === "TrueType" || (flags & 4) ? base("WinAnsiEncoding") : base("StandardEncoding")).slice();
  if (Array.isArray(diffs)) {
    let code = 0;
    for (const e of diffs) {
      const v = doc.resolve(e);
      if (typeof v === "number") code = v;
      else if (v instanceof Name) { if (code >= 0 && code < 256) table[code] = glyphToUnicode(v.name) || null; code++; }
    }
  }
  return {
    decode(buf) {
      const out = new Array(buf.length);
      for (let i = 0; i < buf.length; i++) {
        if ((i & 8191) === 8191) doc.check();
        const c = buf[i];
        let u = toUni ? toUni.unicode(c) : undefined;
        if (u === undefined) u = table[c];
        const wi = widths ? widths[c - first] : undefined;
        out[i] = { u, w: (wi === undefined || wi === 0 ? missing || 500 : wi) * scale, sp: c === 32 };
      }
      return out;
    },
  };
}

function type0Font(doc, fd, toUni) {
  const enc = doc.resolve(fd.get("Encoding"));
  let cmap = null;
  let encName = "";
  if (enc instanceof Name) encName = enc.name;
  else if (enc instanceof Stream) cmap = readCMap(doc, enc);
  const dfs = doc.resolve(fd.get("DescendantFonts"));
  const df = Array.isArray(dfs) ? doc.resolve(dfs[0]) : dfs;
  const dw = df instanceof Dict && doc.resolve(df.get("DW")) !== null ? doc.num(df.get("DW")) : 1000;
  const W = new Map();
  const warr = df instanceof Dict ? doc.resolve(df.get("W")) : null;
  if (Array.isArray(warr)) {
    let room = LIMITS.wEntries; // a width the font would only be slowed by is left out: the default is used
    for (let i = 0, n = 0; i < warr.length && room > 0; n++) {
      if ((n & 255) === 255) doc.check();
      const c = doc.num(warr[i]);
      const nx = doc.resolve(warr[i + 1]);
      if (Array.isArray(nx)) { for (let j = 0; j < nx.length && room-- > 0; j++) W.set(c + j, doc.num(nx[j])); i += 2; }
      else { const hi = doc.num(nx), w = doc.num(warr[i + 2]); for (let k = c; k <= hi && k - c < 70000 && room-- > 0; k++) W.set(k, w); i += 3; }
    }
  }
  const space = cmap && cmap.space.length ? cmap.space : null;
  const ucs2 = /UCS2|UTF16/i.test(encName);
  return {
    decode(buf) {
      const out = [];
      let steps = 0;
      for (let i = 0; i < buf.length;) {
        if ((++steps & 8191) === 0) doc.check();
        let len = 2;
        let code;
        if (space) {
          len = 0;
          for (let l = 1; l <= 4 && i + l <= buf.length && !len; l++) {
            const v = beInt(buf.subarray(i, i + l));
            if (space.some((r) => r.len === l && v >= r.lo && v <= r.hi)) { len = l; code = v; }
          }
          if (!len) { len = Math.min(...space.map((r) => r.len)); code = beInt(buf.subarray(i, i + len)); }
        } else code = beInt(buf.subarray(i, i + 2));
        i += len;
        let u = toUni ? toUni.unicode(code) : undefined;
        if (u === undefined && ucs2) u = String.fromCharCode(code);
        const cid = cmap ? cmap.cid(code) : code;
        const w = W.has(cid) ? W.get(cid) : dw;
        out.push({ u: u === undefined ? null : u, w, sp: false });
      }
      return out;
    },
  };
}

function makeFont(doc, fd) {
  doc.check();
  const sub = doc.name(fd.get("Subtype"));
  const tu = doc.resolve(fd.get("ToUnicode"));
  let toUni = null;
  if (tu instanceof Stream) { try { toUni = readCMap(doc, tu); } catch (e) { toUni = null; } }
  return sub === "Type0" ? type0Font(doc, fd, toUni) : simpleFont(doc, fd, sub, toUni);
}

// ---------------------------------------------------------------- page text

const IDENT = [1, 0, 0, 1, 0, 0];
const mul = (m, n) => [
  m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
];
const matrixOf = (doc, x) => { const a = doc.resolve(x); return Array.isArray(a) && a.length >= 6 ? a.slice(0, 6).map((v) => doc.num(v)) : IDENT; };

// Operators that only draw or colour: they cost no more than reading them, and a page of figures has
// millions, so they do not count against the limit on the operators of a page.
const DRAWING = new Set(["m", "l", "c", "v", "y", "h", "re", "f", "F", "f*", "B", "B*", "b", "b*", "n", "S", "s", "W", "W*", "w", "J", "j", "M", "d", "i", "ri", "gs", "sh",
  "g", "G", "rg", "RG", "k", "K", "cs", "CS", "sc", "SC", "scn", "SCN", "d0", "d1", "BMC", "BDC", "EMC", "MP", "DP", "BX", "EX", "ET"]);

function interpret(doc, ctx, P, data, resources, S, depth) {
  const lx = new Lexer(data, 0, data.length);
  const stack = [];
  const args = [];
  const th = () => (S.tz || 100) / 100;

  const newline = () => {
    if (P.cur) { P.lines.push(P.cur); P.cur = ""; }
  };
  const space = () => { if (P.cur && !P.cur.endsWith(" ")) P.cur += " "; };
  const geometry = () => {
    const M = mul(S.tm, S.ctm);
    const vert = Math.abs(M[1]) > Math.abs(M[0]);
    return { vert, s: vert ? M[5] : M[4], c: vert ? M[4] : M[5], fs: Math.abs(S.fs) * Math.hypot(M[2], M[3]) };
  };
  const begin = () => {
    const g = geometry();
    const L = P.last;
    if (L) {
      const ref = Math.max(g.fs, L.fs) || 1;
      if (g.vert !== L.vert || Math.abs(g.c - L.c) > 0.55 * ref) newline();
      else {
        const gap = g.s - L.s;
        if (gap < -2 * ref) newline();
        // A gap this small is a word apart when each word is drawn on its own (the text layer of a
        // scan), and nothing when a word changes font in the middle, where the gap is zero.
        // (A text layer made by OCR has widths that are only roughly right, so a word may seem to
        // overlap the next one a little: a text drawn on top of the previous by more than that is not
        // a continuation either.)
        else if (gap > 0.04 * ref || gap < -0.05 * ref) space();
      }
    }
  };
  const end = () => { P.last = geometry(); };
  const glyphs = (buf) => {
    if (!S.font) return;
    const t = th();
    for (const g of S.font.decode(buf)) {
      if (g.u === null) P.bad++;
      else if (g.u !== "") { P.cur += g.u; P.good++; }
      else if (g.sp) P.cur += " ";
      const tx = ((g.w / 1000) * S.fs + S.tc + (g.sp ? S.tw : 0)) * t;
      S.tm[4] += tx * S.tm[0];
      S.tm[5] += tx * S.tm[1];
    }
  };
  const tj = (buf) => { begin(); glyphs(buf); end(); };
  const tjArr = (arr) => {
    begin();
    for (const e of arr) {
      if (e instanceof Str) glyphs(e.b);
      else if (typeof e === "number") {
        const tx = (-e / 1000) * S.fs * th();
        S.tm[4] += tx * S.tm[0];
        S.tm[5] += tx * S.tm[1];
        // The space between words is also made of Tc: a line set with letter spacing has every
        // number pushed by it, and the number that is only slightly off is the gap.
        if (-e + ((S.tc || 0) / (S.fs || 1)) * 1000 > 100) space();
      }
    }
    end();
  };
  const td = (x, y) => { S.tlm = mul([1, 0, 0, 1, x, y], S.tlm); S.tm = S.tlm.slice(); };
  const num = (i) => (typeof args[i] === "number" ? args[i] : 0);

  for (;;) {
    if ((++ctx.ticks & 4095) === 0) doc.check();
    const t = lx.next(false);
    if (t === EOF) break;
    if (!(t instanceof Cmd)) { args.push(t); if (args.length > 256) args.splice(0, 128); continue; }
    if (!DRAWING.has(t.cmd) && ++ctx.ops > LIMITS.ops) throw new PdfError("the page is too large");
    switch (t.cmd) {
      case "q": stack.push(Object.assign({}, S, { tm: S.tm.slice(), tlm: S.tlm.slice() })); break;
      case "Q": if (stack.length) { const o = stack.pop(); Object.assign(S, o); } break;
      case "cm": S.ctm = mul([num(0), num(1), num(2), num(3), num(4), num(5)], S.ctm); break;
      case "BT": S.tm = IDENT.slice(); S.tlm = IDENT.slice(); break;
      case "Tf": {
        const fonts = doc.d(resources, "Font");
        const fd = args[0] instanceof Name ? doc.d(fonts, args[0].name) : null;
        if (fd instanceof Dict) {
          let f = ctx.fonts.get(fd);
          // A font that cannot be made is read as a plain one (unless it was the time that ran out: that ends the page).
          if (!f) { try { f = makeFont(doc, fd); } catch (e) { doc.check(); f = simpleFont(doc, new Dict(), "Type1", null); } ctx.fonts.set(fd, f); }
          S.font = f;
        } else S.font = null;
        S.fs = num(1);
        break;
      }
      case "Tc": S.tc = num(0); break;
      case "Tw": S.tw = num(0); break;
      case "Tz": S.tz = num(0); break;
      case "TL": S.tl = num(0); break;
      case "Td": td(num(0), num(1)); break;
      case "TD": S.tl = -num(1); td(num(0), num(1)); break;
      case "Tm": S.tlm = [num(0), num(1), num(2), num(3), num(4), num(5)]; S.tm = S.tlm.slice(); break;
      case "T*": td(0, -S.tl); break;
      case "Tj": if (args[0] instanceof Str) tj(args[0].b); break;
      case "TJ": if (Array.isArray(args[0])) tjArr(args[0]); break;
      case "'": td(0, -S.tl); if (args[0] instanceof Str) tj(args[0].b); break;
      case "\"": S.tw = num(0); S.tc = num(1); td(0, -S.tl); if (args[2] instanceof Str) tj(args[2].b); break;
      case "Do": {
        doc.check();
        const xo = args[0] instanceof Name ? doc.d(doc.d(resources, "XObject"), args[0].name) : null;
        // A form that is being drawn is not drawn again from inside itself.
        if (xo instanceof Stream && doc.name(xo.dict.get("Subtype")) === "Form" && depth < LIMITS.formDepth && !ctx.active.has(xo) && ++ctx.forms <= LIMITS.forms) {
          const sub = doc.streamData(xo);
          if (sub) {
            const S2 = Object.assign({}, S, { tm: IDENT.slice(), tlm: IDENT.slice(), ctm: mul(matrixOf(doc, xo.dict.get("Matrix")), S.ctm) });
            ctx.active.add(xo);
            try { interpret(doc, ctx, P, sub, doc.d(xo, "Resources") || resources, S2, depth + 1); } finally { ctx.active.delete(xo); }
          }
        }
        break;
      }
      case "BI": {
        // An inline picture: skip its data, which can hold anything.
        for (;;) { const k = lx.next(false); if (k === EOF || (k instanceof Cmd && k.cmd === "ID")) break; }
        let p = lx.p + 1;
        for (;;) {
          p = data.indexOf("EI", p);
          if (p < 0) { p = data.length; break; }
          if ((p === 0 || WS[data[p - 1]]) && (p + 2 >= data.length || WS[data[p + 2]])) { p += 2; break; }
          p += 2;
        }
        lx.p = p;
        break;
      }
      default: break;
    }
    args.length = 0;
  }
}

function clean(s) {
  return s
    .replace(/[ﬀ-ﬆ]/g, (c) => ({ "ﬀ": "ff", "ﬁ": "fi", "ﬂ": "fl", "ﬃ": "ffi", "ﬄ": "ffl", "ﬅ": "st", "ﬆ": "st" })[c])
    .replace(/\xAD/g, "-")
    .replace(/[\x00-\x08\x0B-\x1F\x7F]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractPage(doc, ctx, page) {
  const P = { lines: [], cur: "", last: null, good: 0, bad: 0 };
  const c = doc.resolve(page.dict.get("Contents"));
  const parts = [];
  const done = new Set();
  let held = 0;
  for (const x of Array.isArray(c) ? c : [c]) {
    const s = doc.resolve(x);
    // A stream listed twice is read once, and the streams of a page may hold only so much together.
    if (s instanceof Stream && !done.has(s)) {
      done.add(s);
      const d = doc.streamData(s);
      if (d) {
        held += d.length + 1;
        if (held > LIMITS.pageBytes) throw new PdfError("the page is too large");
        parts.push(d, Buffer.from("\n"));
      }
    }
  }
  ctx.ops = 0;
  ctx.forms = 0;
  if (parts.length) {
    const S = { ctm: IDENT.slice(), tm: IDENT.slice(), tlm: IDENT.slice(), font: null, fs: 0, tc: 0, tw: 0, tz: 100, tl: 0 };
    try { interpret(doc, ctx, P, Buffer.concat(parts), page.resources, S, 0); } catch (e) { if (!(e instanceof PdfError)) throw e; P.cut = e.message; }
  }
  if (P.cur) P.lines.push(P.cur);
  const lines = P.lines.map(clean).filter(Boolean);
  return { lines, good: P.good, bad: P.bad, cut: P.cut || "" };
}

// The parts of a pages text, as [first, last] with last null for "to the end": only the form is checked
// here, not the page count (the card of an approval has no use for it, and must not walk a range such as 7-).
function pageParts(spec) {
  const text = String(spec).trim();
  const out = [];
  const items = text.split(/[,;]+/).map((x) => x.trim()).filter(Boolean);
  if (!items.length) throw new PdfError("pages should look like 3, 3-5 or 2,4-6; got \"" + text.slice(0, 60) + "\".");
  for (const part of items) {
    let a, b;
    let m = /^(\d+)$/.exec(part);
    if (m) a = b = Number(m[1]);
    else {
      m = /^(\d*)\s*(?:-|\.\.)\s*(\d*)$/.exec(part);
      if (!m || (!m[1] && !m[2])) throw new PdfError("pages should look like 3, 3-5 or 2,4-6; got \"" + text.slice(0, 60) + "\".");
      a = m[1] ? Number(m[1]) : 1;
      b = m[2] ? Number(m[2]) : null;
    }
    if (a < 1 || (b !== null && b < a)) throw new PdfError("pages \"" + part + "\" is not a page range: the first page is 1 and a range goes upward.");
    out.push([a, b]);
  }
  return out;
}

// "3", "3-5", "2,4-6", "7-" (to the end): the pages named, in order, none twice.
function parsePages(spec, pageCount) {
  if (spec === undefined || spec === null || spec === "") return null;
  const out = [];
  const seen = new Set();
  for (const [a, b] of pageParts(spec)) {
    if (a > pageCount) throw new PdfError("The PDF has " + pageCount + " page" + (pageCount === 1 ? "" : "s") + "; there is no page " + a + ".");
    for (let n = a; n <= Math.min(b === null ? pageCount : b, pageCount); n++) if (!seen.has(n)) { seen.add(n); out.push(n); }
  }
  return out;
}

// Throws a PdfError when a pages text has the wrong form.
function checkPages(spec) { if (spec !== undefined && spec !== null && spec !== "") pageParts(spec); }

function isPdf(buf) {
  const at = buf.indexOf("%PDF-");
  return at >= 0 && at <= 1024;
}

function readPdf(buf, opts) {
  opts = opts || {};
  const deadline = Date.now() + (opts.runMs || LIMITS.runMs);
  const doc = new Doc(buf, deadline);
  const all = doc.pages();
  const pageCount = all.length;
  if (!pageCount) throw new PdfError("This PDF has no pages.");
  const want = parsePages(opts.pages, pageCount) || all.map((_, i) => i + 1);
  const ctx = { fonts: new Map(), ops: 0, forms: 0, ticks: 0, active: new Set() };
  const lines = [];
  const pages = [];
  let chars = 0;
  let truncated = null;
  let noText = 0;
  for (const n of want) {
    if (Date.now() > deadline || chars > LIMITS.textChars) {
      const why = Date.now() > deadline ? "reading took too long" : "the text is very long";
      truncated = { message: "Stopped before page " + n + " because " + why + ". Ask for the rest with pages=\"" + n + "-\" (or a smaller range).", next: n };
      break;
    }
    const first = lines.length + 1;
    lines.push("## Page " + n);
    let r;
    try { r = extractPage(doc, ctx, all[n - 1]); } catch (e) { r = { lines: [], good: 0, bad: 0, error: e instanceof PdfError ? e.message : "damaged page (" + String((e && e.message) || e).slice(0, 80) + ")" }; }
    if (r.error) lines.push("[This page could not be read: " + r.error + ".]");
    else if (!r.lines.length || (r.good === 0 && r.bad === 0)) {
      // A page that was stopped before its first text is not a scan: say that it was stopped.
      if (r.cut) lines.push("[" + r.cut + " before any text of this page was found.]");
      else { lines.push(r.bad ? "[The text of this page uses a font that cannot be decoded.]" : "[No text on this page: it may be a picture or a scan.]"); noText++; }
    }
    else {
      if (r.bad > r.good) { lines.push("[Most of this page uses a font that cannot be decoded, so the text below is incomplete.]"); }
      for (const l of r.lines) { lines.push(l); chars += l.length + 1; }
      if (r.cut) lines.push("[" + r.cut + "; the rest of the page is not shown.]");
    }
    pages.push({ index: n, firstLine: first, lastLine: lines.length });
  }
  let info;
  try { info = doc.info(); } catch (e) { info = { title: "", author: "" }; } // the title is only decoration
  return { pageCount, pages, text: lines.join("\n"), info, encrypted: !!doc.crypt, truncated, noText };
}

module.exports = { readPdf, isPdf, parsePages, checkPages, PdfError, LIMITS, internals: { lzw, ascii85, asciiHex, runLength, unpredict, glyphToUnicode, parseNum, parseCMap } };
