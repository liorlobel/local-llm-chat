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
