"use strict";
// Builds small PDF files for the tests: a plain one, one with the cross-reference as a stream and
// objects in an object stream, and ones encrypted the way publishers do it (RC4 40/128 bit, AES
// 128 and 256 bit, with the empty user password). The encryption here is written from the
// specification apart from pdf.js, and was checked once with poppler's pdftotext (which read all
// of these files back), so a test that passes does not just compare pdf.js with itself.

const zlib = require("zlib");
const crypto = require("crypto");

const b = (s) => Buffer.from(s, "latin1");
const stream = (dict, data) => {
  data = Buffer.isBuffer(data) ? data : b(data);
  return Buffer.concat([b("<< " + dict + " /Length " + data.length + " >>\nstream\n"), data, b("\nendstream")]);
};
const flate = (dict, data) => stream("/Filter /FlateDecode " + dict, zlib.deflateSync(Buffer.isBuffer(data) ? data : b(data)));

// objs: { number: Buffer | string }. A classic file: objects, an xref table, a trailer.
function build(objs, trailer) {
  const parts = [b("%PDF-1.7\n")];
  let off = 9;
  const at = {};
  const nums = Object.keys(objs).map(Number).sort((x, y) => x - y);
  for (const n of nums) {
    const body = Buffer.isBuffer(objs[n]) ? objs[n] : b(objs[n]);
    const head = b(n + " 0 obj\n");
    at[n] = off;
    parts.push(head, body, b("\nendobj\n"));
    off += head.length + body.length + 8;
  }
  const max = nums[nums.length - 1] + 1;
  let x = "xref\n0 " + max + "\n0000000000 65535 f \n";
  for (let n = 1; n < max; n++) x += at[n] === undefined ? "0000000000 65535 f \n" : String(at[n]).padStart(10, "0") + " 00000 n \n";
  parts.push(b(x + "trailer\n<< /Size " + max + " " + (trailer || "/Root 1 0 R") + " >>\nstartxref\n" + off + "\n%%EOF\n"));
  return Buffer.concat(parts);
}

// A modern file: every object that is not a stream sits in an object stream, and the cross-reference
// is a stream with a PNG "Up" predictor, as most current writers do.
function buildModern(objs, extraTrailer, o) {
  o = o || {};
  const parts = [b("%PDF-1.7\n")];
  let off = 9;
  const entries = {}; // num -> [type, f2, f3]
  const nums = Object.keys(objs).map(Number).sort((x, y) => x - y);
  const packed = [];
  for (const n of nums) {
    const body = Buffer.isBuffer(objs[n]) ? objs[n] : b(objs[n]);
    if (body.includes(b("stream\n")) || (o.direct || []).includes(n)) {
      const head = b(n + " 0 obj\n");
      entries[n] = [1, off, 0];
      parts.push(head, body, b("\nendobj\n"));
      off += head.length + body.length + 8;
    } else packed.push([n, body]);
  }
  const stmNum = nums[nums.length - 1] + 1;
  let header = "";
  let body = "";
  packed.forEach(([n, bd], i) => { header += n + " " + body.length + " "; body += bd.toString("latin1") + "\n"; entries[n] = [2, stmNum, i]; });
  const stmNum0 = stmNum;
  const stmData = zlib.deflateSync(b(header + body));
  const stm = stream("/Filter /FlateDecode /Type /ObjStm /N " + packed.length + " /First " + header.length, o.enc ? o.enc.stream(stmData, stmNum0) : stmData);
  entries[stmNum] = [1, off, 0];
  const sh = b(stmNum + " 0 obj\n");
  parts.push(sh, stm, b("\nendobj\n"));
  off += sh.length + stm.length + 8;
  const xnum = stmNum + 1;
  entries[xnum] = [1, off, 0];
  const size = xnum + 1;
  const rows = [];
  for (let n = 0; n < size; n++) {
    const e = entries[n] || [0, 0, 0];
    rows.push(Buffer.from([e[0], (e[1] >> 24) & 255, (e[1] >> 16) & 255, (e[1] >> 8) & 255, e[1] & 255, (e[2] >> 8) & 255, e[2] & 255]));
  }
  // PNG Up: each row is stored as the difference from the row above.
  const out = [];
  let prev = Buffer.alloc(7);
  for (const r of rows) { out.push(Buffer.from([2]), Buffer.from(r.map((v, i) => (v - prev[i]) & 255))); prev = r; }
  const xs = flate("/Type /XRef /W [1 4 2] /Size " + size + " /Root 1 0 R /DecodeParms << /Predictor 12 /Columns 7 >> " + (extraTrailer || ""), Buffer.concat(out));
  const xh = b(xnum + " 0 obj\n");
  parts.push(xh, xs, b("\nendobj\nstartxref\n" + off + "\n%%EOF\n"));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- encryption

const PAD = Buffer.from("28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A", "hex");
function rc4(key, data) {
  const s = [];
  for (let i = 0; i < 256; i++) s.push(i);
  let j = 0;
  for (let i = 0; i < 256; i++) { j = (j + s[i] + key[i % key.length]) % 256; [s[i], s[j]] = [s[j], s[i]]; }
  let x = 0, y = 0;
  return Buffer.from(Array.from(data, (c) => { x = (x + 1) % 256; y = (y + s[x]) % 256; [s[x], s[y]] = [s[y], s[x]]; return c ^ s[(s[x] + s[y]) % 256]; }));
}
const md5 = (...p) => { const h = crypto.createHash("md5"); p.forEach((x) => h.update(x)); return h.digest(); };
const hex = (buf) => "<" + buf.toString("hex") + ">";

function hash2B(pw, salt, udata) {
  let k = crypto.createHash("sha256").update(Buffer.concat([pw, salt, udata])).digest();
  let last = 0;
  for (let i = 0; i < 64 || last > i - 32; i++) {
    const k1 = Buffer.concat(Array(64).fill(Buffer.concat([pw, k, udata])));
    const c = crypto.createCipheriv("aes-128-cbc", k.subarray(0, 16), k.subarray(16, 32));
    c.setAutoPadding(false);
    const e = Buffer.concat([c.update(k1), c.final()]);
    const mod = e.subarray(0, 16).reduce((a, v) => a + v, 0) % 3;
    k = crypto.createHash(["sha256", "sha384", "sha512"][mod]).update(e).digest();
    last = e[e.length - 1];
  }
  return k.subarray(0, 32);
}

// kind: rc4-40, rc4-128, aes-128, aes-256 (revision 6), aes-256-r5. Returns the /Encrypt dictionary
// body, the trailer's /ID, and functions that encrypt a stream and a string of object n.
function makeEnc(kind, opts) {
  opts = opts || {};
  const id = Buffer.alloc(16, 7);
  const O = Buffer.alloc(32, 1);
  const P = -44;
  const idStr = "/ID [" + hex(id) + hex(id) + "]";
  if (kind === "aes-256" || kind === "aes-256-r5") {
    const R = kind === "aes-256" ? 6 : 5;
    const fileKey = Buffer.alloc(32, 9);
    const pw = Buffer.alloc(0);
    const hash = R === 6 ? (s) => hash2B(pw, s, Buffer.alloc(0)) : (s) => crypto.createHash("sha256").update(Buffer.concat([pw, s])).digest();
    const vs = Buffer.from("VSALT123"), ks = Buffer.from("KSALT456");
    const U = Buffer.concat([opts.wrongPassword ? Buffer.alloc(32, 3) : hash(vs), vs, ks]);
    const c = crypto.createCipheriv("aes-256-cbc", hash(ks), Buffer.alloc(16));
    c.setAutoPadding(false);
    const UE = Buffer.concat([c.update(fileKey), c.final()]);
    const dict = "<< /Filter /Standard /V 5 /R " + R + " /Length 256 /P " + P + " /O " + hex(Buffer.alloc(48, 1)) + " /U " + hex(U) + " /OE " + hex(Buffer.alloc(32, 2)) + " /UE " + hex(UE) + " /Perms " + hex(Buffer.alloc(16)) + " /CF << /StdCF << /CFM /AESV3 /AuthEvent /DocOpen /Length 32 >> >> /StmF /StdCF /StrF /StdCF >>";
    const aes = (data) => { const iv = Buffer.alloc(16, 5); const e = crypto.createCipheriv("aes-256-cbc", fileKey, iv); return Buffer.concat([iv, e.update(data), e.final()]); };
    return { dict, idStr, stream: (d) => aes(d), str: (s) => aes(b(s)) };
  }
  const aesKind = kind === "aes-128";
  const V = kind === "rc4-40" ? 1 : aesKind ? 4 : 2;
  const R = kind === "rc4-40" ? 2 : aesKind ? 4 : 3;
  const keyLen = kind === "rc4-40" ? 5 : 16;
  const Pb = Buffer.alloc(4);
  Pb.writeInt32LE(P);
  let h = md5(PAD, O, Pb, id);
  if (R >= 3) for (let i = 0; i < 50; i++) h = md5(h.subarray(0, keyLen));
  const key = h.subarray(0, keyLen);
  let U;
  if (R === 2) U = rc4(key, PAD);
  else {
    let y = rc4(key, md5(PAD, id));
    for (let i = 1; i <= 19; i++) y = rc4(Buffer.from(key.map((v) => v ^ i)), y);
    U = Buffer.concat([y, Buffer.alloc(16, 4)]);
  }
  if (opts.wrongPassword) U = Buffer.alloc(32, 3);
  let dict = "<< /Filter /Standard /V " + V + " /R " + R + " /Length " + keyLen * 8 + " /P " + P + " /O " + hex(O) + " /U " + hex(U);
  if (aesKind) dict += " /CF << /StdCF << /CFM /AESV2 /AuthEvent /DocOpen /Length 16 >> >> /StmF /StdCF /StrF /StdCF";
  dict += " >>";
  const objKey = (n) => md5(key, Buffer.from([n & 255, (n >> 8) & 255, (n >> 16) & 255, 0, 0]), aesKind ? Buffer.from("sAlT") : Buffer.alloc(0)).subarray(0, Math.min(keyLen + 5, 16));
  const run = (data, n) => {
    if (!aesKind) return rc4(objKey(n), data);
    const iv = Buffer.alloc(16, 5);
    const e = crypto.createCipheriv("aes-128-cbc", objKey(n), iv);
    return Buffer.concat([iv, e.update(data), e.final()]);
  };
  return { dict, idStr, stream: run, str: (s, n) => run(b(s), n) };
}

// The document most tests use: pages with Helvetica (WinAnsi), the font set once on the page tree.
// contents: strings. o.enc: from makeEnc. o.info: [title].
function simple(contents, o) {
  o = o || {};
  const objs = {
    1: "<< /Type /Catalog /Pages 2 0 R >>",
    2: "<< /Type /Pages /Kids [" + contents.map((_, i) => 4 + i * 2 + " 0 R").join(" ") + "] /Count " + contents.length + " /Resources << /Font << /F1 3 0 R >> >> >>",
    3: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  };
  contents.forEach((c, i) => {
    const n = 5 + i * 2;
    objs[4 + i * 2] = "<< /Type /Page /Parent 2 0 R /Contents " + n + " 0 R >>";
    const data = Buffer.isBuffer(c) ? c : b(c);
    objs[n] = o.enc ? stream("", o.enc.stream(data, n)) : o.deflate ? flate("", data) : stream("", data);
  });
  return objs;
}

module.exports = { b, stream, flate, build, buildModern, makeEnc, simple, hex, rc4, md5 };
