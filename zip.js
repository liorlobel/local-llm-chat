"use strict";
// ZIP containers for the Office-file tools (.docx, .xlsx and .pptx: the same container).
// Plain Node, no dependencies, tested without Electron (test/zip.test.js).
//  - readZip(buf, label): the entries of a ZIP, listed from its central directory. Nothing is
//    inflated until it is asked for (get, text), so a deck with 200 MB of pictures costs
//    nothing for the pictures when only its slides are read. What is handed out is checked:
//    the size and the CRC-32 must be the ones the archive states.
//  - writeZip(entries): a ZIP of { name, data } entries; the same input gives the same bytes.
// Only what Office files use is handled: stored and deflated entries, no encryption, no ZIP64.
// Anything else is refused with a message that says so (the messages are meant for the model
// and are shown in the chat). `label` names the kind of file in them, such as ".xlsx".

const zlib = require("zlib");

const LIMITS = {
  entries: 10000,          // entries a package may list
  entryBytes: 200 << 20,   // the largest single part that is inflated
  totalBytes: 400 << 20,   // all the parts one reader inflates, together
  nameBytes: 512,
};

class ZipError extends Error {}

const damaged = (label) =>
  new ZipError("That " + label + " file is damaged: its ZIP container cannot be read.");
const tooBig = (label) =>
  new ZipError("That " + label + " file is too large to read (its parts are larger than the limits of this tool).");

// CRC-32, the ZIP variant: the built-in one where Node has it, else a table built on first use.
let crcTable = null;
function crc32(buf) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buf) >>> 0;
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

// Whether bytes start with a ZIP local file header (every Office package does).
const isZip = (buf) => buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;

// A part name as the package means it: forward slashes, no leading slash.
const normName = (n) => n.replace(/\\/g, "/").replace(/^\/+/, "");

// ---------- reading ----------

// The ZIP in buf: { names, has(name), get(name), text(name) }. Part names are matched ignoring
// case, as a package does. get() gives the inflated bytes (undefined when there is no such
// part); text() the part as UTF-8 text without a byte order mark. Throws a ZipError for a
// package this tool cannot read. A part that fails its size or CRC check, or does not inflate,
// fails the same way each time it is asked for, and its stated size counts once against the
// limit on what one reader inflates.
function readZip(buf, label = "ZIP") {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.length < 22) throw damaged(label);

  // The end-of-central-directory record, searched from the end (a ZIP may end in a comment).
  let eocd = -1;
  for (let i = buf.length - 22, stop = Math.max(0, buf.length - 22 - 65535); i >= stop; i--) {
    if (buf.readUInt32LE(i) !== 0x06054b50) continue;
    const size = buf.readUInt32LE(i + 12);
    const off = buf.readUInt32LE(i + 16);
    if (size === 0xffffffff || off === 0xffffffff) throw new ZipError("That " + label + " file is a ZIP64 archive, which this tool does not read.");
    if (off + size <= i) { eocd = i; break; }
  }
  if (eocd < 0) throw damaged(label);
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  let cdOff = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff) throw new ZipError("That " + label + " file is a ZIP64 archive, which this tool does not read.");
  // Bytes in front of the archive (a stub, say) move every offset by the same amount.
  let shift = 0;
  if (cdOff + 4 > buf.length || buf.readUInt32LE(cdOff) !== 0x02014b50) {
    const guess = eocd - cdSize;
    if (guess >= cdOff && guess + 4 <= buf.length && buf.readUInt32LE(guess) === 0x02014b50) shift = guess - cdOff;
  }
  cdOff += shift;
  if (count > LIMITS.entries) throw tooBig(label);

  const entries = new Map(); // exact name -> entry
  const lower = new Map();   // lower-cased name -> entry
  let off = cdOff;
  for (let n = 0; n < count; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) throw damaged(label);
    const flags = buf.readUInt16LE(off + 8);
    const method = buf.readUInt16LE(off + 10);
    const crc = buf.readUInt32LE(off + 16);
    const comp = buf.readUInt32LE(off + 20);
    const size = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const local = buf.readUInt32LE(off + 42);
    if (nameLen > LIMITS.nameBytes || off + 46 + nameLen > buf.length) throw damaged(label);
    const name = normName(buf.subarray(off + 46, off + 46 + nameLen).toString("utf8"));
    off += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue; // a folder entry
    if (comp === 0xffffffff || size === 0xffffffff || local === 0xffffffff) {
      throw new ZipError("That " + label + " file is a ZIP64 archive, which this tool does not read.");
    }
    if (flags & 0x1) throw new ZipError("That " + label + " file is encrypted (password-protected), which this tool does not read.");
    if (method !== 0 && method !== 8) throw new ZipError("That " + label + " file uses a compression method this tool does not read.");
    const e = { name, method, crc, comp, size, local: local + shift };
    entries.set(name, e);
    lower.set(name.toLowerCase(), e);
  }

  let inflated = 0;
  const cache = new Map();
  const failed = new Map(); // entry -> the ZipError its data ended in, so it is not inflated again
  const find = (name) => {
    const n = normName(String(name));
    return entries.get(n) || lower.get(n.toLowerCase());
  };
  const get = (name) => {
    const e = find(name);
    if (!e) return undefined;
    if (cache.has(e)) return cache.get(e);
    if (failed.has(e)) throw failed.get(e);
    if (e.size > LIMITS.entryBytes || inflated + e.size > LIMITS.totalBytes) throw tooBig(label);
    // The local header repeats the name and extra fields, and the data starts after them.
    if (e.local + 30 > buf.length || buf.readUInt32LE(e.local) !== 0x04034b50) throw damaged(label);
    const start = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28);
    const raw = buf.subarray(start, start + e.comp);
    if (raw.length !== e.comp) throw damaged(label);
    let data = null;
    if (e.method === 0) {
      data = raw;
    } else {
      try {
        data = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, Math.min(LIMITS.entryBytes, e.size + 1)) });
      } catch (err) {
        data = null; // not a deflate stream, or longer than the size it states
      }
    }
    if (!data || data.length !== e.size || crc32(data) !== e.crc) {
      // The work was done and is paid for once: the entry's stated size counts against the
      // budget, and asking again gets the same error without inflating again. A central
      // directory can list many entries over the same bad data, so each of them is charged.
      const err = damaged(label);
      failed.set(e, err);
      inflated += e.size;
      throw err;
    }
    inflated += data.length;
    cache.set(e, data);
    return data;
  };
  const text = (name) => {
    const data = get(name);
    if (!data) return undefined;
    const s = data.toString("utf8");
    return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
  };
  return { names: [...entries.keys()], has: (name) => !!find(name), get, text };
}

// ---------- writing ----------

// A ZIP of the given entries ({ name, data }, data a Buffer or a string), each stored or
// deflated, whichever is smaller. The time stamps are fixed, so the same input is the same
// bytes. Names must be plain relative part names.
function writeZip(entries) {
  if (!Array.isArray(entries) || entries.length === 0) throw new ZipError("A ZIP needs at least one entry.");
  if (entries.length >= 0xffff) throw new ZipError("Too many entries for a ZIP.");
  const seen = new Set();
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(String(e.name), "utf8");
    const key = String(e.name).toLowerCase();
    if (!name.length || name.length > LIMITS.nameBytes || /^\/|\\|(^|\/)\.\.(\/|$)|\/$/.test(String(e.name))) {
      throw new ZipError("Not a usable part name: " + String(e.name));
    }
    if (seen.has(key)) throw new ZipError("The part " + e.name + " is there twice.");
    seen.add(key);
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), "utf8");
    if (data.length >= 0xffffffff) throw new ZipError("A part is too large for a ZIP.");
    const packed = zlib.deflateRawSync(data, { level: 9 });
    const body = packed.length < data.length ? packed : data;
    const method = body === data ? 0 : 8;
    const crc = crc32(data);
    const flags = name.length === String(e.name).length ? 0 : 0x800; // 0x800: the name is UTF-8
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);              // version needed: 2.0
    head.writeUInt16LE(flags, 6);
    head.writeUInt16LE(method, 8);
    head.writeUInt16LE(0, 10);              // time 00:00
    head.writeUInt16LE(0x0021, 12);         // date 1980-01-01, the DOS epoch
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(body.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(name.length, 26);
    head.writeUInt16LE(0, 28);
    locals.push(head, name, body);
    const cent = Buffer.alloc(46);
    cent.writeUInt32LE(0x02014b50, 0);
    cent.writeUInt16LE(20, 4);              // version made by: 2.0, MS-DOS
    cent.writeUInt16LE(20, 6);              // version needed
    cent.writeUInt16LE(flags, 8);
    cent.writeUInt16LE(method, 10);
    cent.writeUInt16LE(0, 12);
    cent.writeUInt16LE(0x0021, 14);
    cent.writeUInt32LE(crc, 16);
    cent.writeUInt32LE(body.length, 20);
    cent.writeUInt32LE(data.length, 24);
    cent.writeUInt16LE(name.length, 28);
    cent.writeUInt32LE(offset, 42);
    centrals.push(cent, name);
    offset += head.length + name.length + body.length;
    if (offset >= 0xffffffff) throw new ZipError("The package is too large for a ZIP.");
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

module.exports = { readZip, writeZip, isZip, crc32, ZipError, LIMITS };
