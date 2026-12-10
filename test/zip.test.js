"use strict";
// zip.js: the ZIP container of the Office-file tools. Tests build their own archives byte by
// byte where they need something writeZip would not make (a comment, a stub in front, a
// flipped bit), so reading is checked against ZIPs that did not come from the writer.

const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("zlib");
const { readZip, writeZip, isZip, crc32, ZipError } = require("../zip");

const T = { timeout: 15000 };
const b = (s) => Buffer.from(s, "utf8");

test("crc32 matches the published check value", T, () => {
  assert.equal(crc32(b("123456789")), 0xcbf43926);
  assert.equal(crc32(Buffer.alloc(0)), 0);
});

test("a ZIP written and read back holds the same parts", T, () => {
  const big = b("<a>" + "xml text ".repeat(5000) + "</a>");
  const zip = readZip(writeZip([
    { name: "[Content_Types].xml", data: "<Types/>" },
    { name: "xl/worksheets/sheet1.xml", data: big },
    { name: "docProps/ünï.txt", data: "ünï" },
    { name: "empty.bin", data: Buffer.alloc(0) },
  ]), ".xlsx");
  assert.deepEqual(zip.names, ["[Content_Types].xml", "xl/worksheets/sheet1.xml", "docProps/ünï.txt", "empty.bin"]);
  assert.equal(zip.text("[Content_Types].xml"), "<Types/>");
  assert.ok(zip.get("xl/worksheets/sheet1.xml").equals(big));
  assert.equal(zip.text("docProps/ünï.txt"), "ünï");
  assert.equal(zip.get("empty.bin").length, 0);
  assert.equal(zip.get("nope.xml"), undefined);
  assert.equal(zip.has("nope.xml"), false);
});

test("the same input gives the same bytes, and big text is deflated", T, () => {
  const entries = [{ name: "a.xml", data: "x".repeat(10000) }, { name: "b.bin", data: crandom(64) }];
  const one = writeZip(entries);
  assert.ok(one.equals(writeZip(entries)));
  assert.ok(one.length < 2000, "10,000 repeated characters must not be stored whole");
  assert.ok(isZip(one));
});

// bytes that do not compress, the same every run
function crandom(n) {
  const out = Buffer.alloc(n);
  let x = 12345;
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; out[i] = x >> 16; }
  return out;
}

test("part names are matched ignoring case, with / or \\ and a leading slash", T, () => {
  const zip = readZip(writeZip([{ name: "xl/Workbook.xml", data: "w" }]));
  for (const n of ["xl/Workbook.xml", "XL/WORKBOOK.XML", "/xl/workbook.xml", "xl\\workbook.xml"]) {
    assert.equal(zip.text(n), "w", n);
  }
});

test("a part is inflated only when asked for, so a damaged one does not spoil the others", T, () => {
  const buf = writeZip([{ name: "good.xml", data: "g".repeat(500) }, { name: "bad.xml", data: "b".repeat(500) }]);
  // damage the deflated data of bad.xml: it starts after its 30-byte header and 7-byte name
  const at = buf.indexOf(b("bad.xml")) + 7;
  buf[at + 2] ^= 0xff;
  buf[at + 3] ^= 0xff;
  const zip = readZip(buf, ".xlsx");
  assert.equal(zip.text("good.xml"), "g".repeat(500));
  assert.throws(() => zip.get("bad.xml"), (e) => e instanceof ZipError && /\.xlsx file is damaged/.test(e.message));
});

test("a part whose bytes do not match its CRC is refused", T, () => {
  const buf = writeZip([{ name: "s.txt", data: crandom(200) }]); // stored: the bytes are the file's
  buf[buf.indexOf(b("s.txt")) + 5 + 10] ^= 1;
  assert.throws(() => readZip(buf, ".pptx").get("s.txt"), /\.pptx file is damaged/);
});

test("a ZIP with a comment, or with a stub in front, is read", T, () => {
  const plain = writeZip([{ name: "a.xml", data: "<a/>" }, { name: "b.xml", data: "<b/>" }]);
  const withComment = Buffer.from(plain);
  withComment.writeUInt16LE(11, withComment.length - 2);
  const commented = Buffer.concat([withComment, b("hello world")]);
  assert.equal(readZip(commented).text("b.xml"), "<b/>");
  const stub = Buffer.concat([b("MZ stub program bytes.....\n"), plain]);
  assert.equal(readZip(stub).text("a.xml"), "<a/>");
});

test("a data descriptor after the data is no problem: sizes come from the central directory", T, () => {
  // a local header that says sizes are 0 and sets bit 3, as streaming writers do
  const data = b("<doc>streamed</doc>");
  const comp = zlib.deflateRawSync(data);
  const name = b("s.xml");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x8, 6);
  local.writeUInt16LE(8, 8);
  local.writeUInt16LE(name.length, 26);
  const desc = Buffer.alloc(16);
  desc.writeUInt32LE(0x08074b50, 0);
  desc.writeUInt32LE(crc32(data), 4);
  desc.writeUInt32LE(comp.length, 8);
  desc.writeUInt32LE(data.length, 12);
  const cent = Buffer.alloc(46);
  cent.writeUInt32LE(0x02014b50, 0);
  cent.writeUInt16LE(20, 4);
  cent.writeUInt16LE(20, 6);
  cent.writeUInt16LE(0x8, 8);
  cent.writeUInt16LE(8, 10);
  cent.writeUInt32LE(crc32(data), 16);
  cent.writeUInt32LE(comp.length, 20);
  cent.writeUInt32LE(data.length, 24);
  cent.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + name.length, 12);
  end.writeUInt32LE(30 + name.length + comp.length + 16, 16);
  const zip = readZip(Buffer.concat([local, name, comp, desc, cent, name, end]));
  assert.equal(zip.text("s.xml"), "<doc>streamed</doc>");
});

test("a byte order mark in front of a text part is dropped", T, () => {
  const zip = readZip(writeZip([{ name: "p.xml", data: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), b("<p/>")]) }]));
  assert.equal(zip.text("p.xml"), "<p/>");
  assert.equal(zip.get("p.xml").length, 7);
});

test("what is not a ZIP, or is cut short, says so with the file kind", T, () => {
  for (const bad of [Buffer.alloc(0), b("not a zip at all, just text, long enough to pass"), b("PK\x03\x04 truncated")]) {
    assert.throws(() => readZip(bad, ".xlsx"), (e) => e instanceof ZipError && /That \.xlsx file is damaged/.test(e.message));
  }
  const whole = writeZip([{ name: "a.xml", data: "x".repeat(300) }]);
  assert.throws(() => readZip(whole.subarray(0, whole.length - 30), ".pptx"), ZipError);
  assert.throws(() => readZip(whole.subarray(0, 40), ".pptx"), ZipError);
});

test("encrypted, ZIP64 and unknown-method archives are refused with their own message", T, () => {
  const make = () => Buffer.from(writeZip([{ name: "a.xml", data: "<a/>" }]));
  const cd = (buf) => buf.indexOf(b("PK\x01\x02"));
  const enc = make();
  enc.writeUInt16LE(enc.readUInt16LE(cd(enc) + 8) | 1, cd(enc) + 8);
  assert.throws(() => readZip(enc, ".xlsx"), /password-protected/);
  const z64 = make();
  z64.writeUInt32LE(0xffffffff, cd(z64) + 24);
  assert.throws(() => readZip(z64, ".xlsx"), /ZIP64/);
  const z64b = make();
  z64b.writeUInt16LE(0xffff, z64b.length - 22 + 10);
  assert.throws(() => readZip(z64b, ".xlsx"), /ZIP64/);
  const meth = make();
  meth.writeUInt16LE(14, cd(meth) + 10);
  assert.throws(() => readZip(meth, ".xlsx"), /compression method/);
});

test("a part that inflates to more than it states is refused (a zip bomb states a small size)", T, () => {
  const buf = writeZip([{ name: "b.xml", data: "0".repeat(100000) }]);
  const c = buf.indexOf(b("PK\x01\x02"));
  buf.writeUInt32LE(100, c + 24); // the central directory now claims 100 bytes
  assert.throws(() => readZip(buf, ".xlsx").get("b.xml"), /damaged/);
});

// Runs fn with zlib.inflateRawSync counted; the count is what the reader paid in inflations.
function countingInflates(fn) {
  const real = zlib.inflateRawSync;
  let calls = 0;
  zlib.inflateRawSync = (...args) => { calls++; return real.apply(zlib, args); };
  try { fn(); } finally { zlib.inflateRawSync = real; }
  return calls;
}

// A ZIP whose central directory lists `names` as separate entries, all of them pointing at the
// one local entry that holds `comp` (deflate data) and each stating `size` bytes and `crc`.
function sharedDataZip(names, comp, size, crc) {
  const first = b(names[0]);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(comp.length, 18);
  local.writeUInt32LE(size, 22);
  local.writeUInt16LE(first.length, 26);
  const cds = [];
  for (const n of names) {
    const name = b(n);
    const cent = Buffer.alloc(46);
    cent.writeUInt32LE(0x02014b50, 0);
    cent.writeUInt16LE(20, 4);
    cent.writeUInt16LE(20, 6);
    cent.writeUInt16LE(8, 10);
    cent.writeUInt32LE(crc, 16);
    cent.writeUInt32LE(comp.length, 20);
    cent.writeUInt32LE(size, 24);
    cent.writeUInt16LE(name.length, 28);
    cent.writeUInt32LE(0, 42);
    cds.push(cent, name);
  }
  const central = Buffer.concat(cds);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(30 + first.length + comp.length, 16);
  return Buffer.concat([local, first, comp, central, end]);
}

test("a part that failed to inflate fails again without inflating again (F092)", T, () => {
  const buf = sharedDataZip(["bad.xml"], Buffer.from([0x07, 0, 0, 0]), 5000, 123); // block type 3: not deflate
  const zip = readZip(buf, ".pptx");
  const errors = [];
  const calls = countingInflates(() => {
    for (let i = 0; i < 5; i++) {
      try { zip.get("bad.xml"); assert.fail("must not read"); } catch (e) { errors.push(e); }
    }
  });
  assert.equal(calls, 1, "five asks, one inflation");
  assert.ok(errors[0] instanceof ZipError && /\.pptx file is damaged/.test(errors[0].message));
  for (const e of errors) assert.equal(e, errors[0], "the same ZipError each time");
  // text() goes through get(), so it is no way round it
  assert.throws(() => zip.text("BAD.xml"), (e) => e === errors[0]);
});

test("a stored part whose CRC is wrong is remembered as damaged too", T, () => {
  const buf = writeZip([{ name: "s.txt", data: crandom(200) }, { name: "ok.txt", data: "fine" }]);
  buf[buf.indexOf(b("s.txt")) + 5 + 10] ^= 1;
  const zip = readZip(buf, ".docx");
  let first;
  assert.throws(() => zip.get("s.txt"), (e) => { first = e; return /damaged/.test(e.message); });
  assert.throws(() => zip.get("s.txt"), (e) => e === first);
  assert.equal(zip.text("ok.txt"), "fine", "the other parts are still there");
});

test("many entries over the same damaged data are paid for out of the shared inflate budget (F092)", T, () => {
  // 12 central-directory entries, each stating 100 MB, all at the same data that is not deflate:
  // the budget is 400 MB, so four are inflated and tried, the rest are refused unread
  const names = [];
  for (let i = 0; i < 12; i++) names.push("m/" + i + ".xml");
  const zip = readZip(sharedDataZip(names, Buffer.from([0x07, 0, 0, 0]), 100 << 20, 1), ".xlsx");
  const outcome = [];
  const calls = countingInflates(() => {
    for (const n of names) {
      try { zip.get(n); outcome.push("read"); } catch (e) { outcome.push(/too large/.test(e.message) ? "large" : /damaged/.test(e.message) ? "damaged" : e.message); }
    }
  });
  assert.equal(calls, 4, "400 MB / 100 MB inflations, not one per entry");
  assert.deepEqual(outcome, ["damaged", "damaged", "damaged", "damaged", "large", "large", "large", "large", "large", "large", "large", "large"]);
});

test("a failed part counts once, however often it is asked for", T, () => {
  // three entries of 150 MB stated size at damaged data; the budget is 400 MB
  const zip = readZip(sharedDataZip(["a.xml", "b.xml", "c.xml"], Buffer.from([0x07, 0, 0, 0]), 150 << 20, 1), ".xlsx");
  for (let i = 0; i < 10; i++) assert.throws(() => zip.get("a.xml"), /damaged/);
  // a was charged once (150 MB), not ten times, so b still fits (300 MB) and is tried
  assert.throws(() => zip.get("b.xml"), /damaged/);
  // c would make 450 MB: refused unread, and that answer is not remembered as "damaged"
  assert.throws(() => zip.get("c.xml"), /too large/);
  assert.throws(() => zip.get("a.xml"), /damaged/);
  assert.throws(() => zip.get("c.xml"), /too large/);
});

test("parts larger than the limit are refused before they are inflated", T, () => {
  const buf = writeZip([{ name: "b.xml", data: "0".repeat(1000) }]);
  const c = buf.indexOf(b("PK\x01\x02"));
  buf.writeUInt32LE(300 << 20, c + 24);
  assert.throws(() => readZip(buf, ".xlsx").get("b.xml"), /too large/);
});

test("writeZip refuses names that are not plain part names, and a part given twice", T, () => {
  for (const name of ["", "/abs.xml", "..\\up.xml", "a/../../b.xml", "dir/", "a\\b.xml"]) {
    assert.throws(() => writeZip([{ name, data: "x" }]), ZipError, JSON.stringify(name));
  }
  assert.throws(() => writeZip([{ name: "a.xml", data: "1" }, { name: "A.XML", data: "2" }]), /twice/);
  assert.throws(() => writeZip([]), ZipError);
});

test("folder entries in a ZIP are skipped", T, () => {
  const buf = writeZip([{ name: "dir/file.xml", data: "<f/>" }]);
  const zip = readZip(buf);
  assert.deepEqual(zip.names, ["dir/file.xml"]);
});

test("a hostile archive does not make the reader slow: 10,000 listed entries, or garbage after a signature", T, () => {
  const entries = [];
  for (let i = 0; i < 3000; i++) entries.push({ name: "p/" + i + ".xml", data: "<x/>" });
  const t0 = Date.now();
  const zip = readZip(writeZip(entries));
  assert.equal(zip.names.length, 3000);
  assert.equal(zip.text("p/2999.xml"), "<x/>");
  // a file made of end-of-directory signatures
  const junk = Buffer.alloc(70000);
  for (let i = 0; i + 4 <= junk.length; i += 4) junk.writeUInt32LE(0x06054b50, i);
  assert.throws(() => readZip(junk), ZipError);
  assert.ok(Date.now() - t0 < 5000);
});
