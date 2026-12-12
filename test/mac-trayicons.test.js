"use strict";
// The menu bar icons (trayicons.js on a Mac): PNG files made in memory. They are read back here
// with a small PNG reader of this file's own (so that a mistake in the writer is not shared by the
// reader), and the pixels are checked.

const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("zlib");
const { KINDS, COLOR, MAC_SIZES, draw, drawStatusIcon, encodePng, icon } = require("../trayicons");

// ---------- a PNG reader: signature, chunks with their CRCs, IHDR, IDAT; filter 0 rows ----------

const CRC = (() => {
  const t = [];
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
const crc32 = (b) => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

function readPng(buf) {
  assert.equal(buf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "the PNG signature");
  const chunks = [];
  let at = 8;
  while (at < buf.length) {
    const len = buf.readUInt32BE(at);
    const type = buf.subarray(at + 4, at + 8).toString("latin1");
    const data = buf.subarray(at + 8, at + 8 + len);
    assert.equal(buf.readUInt32BE(at + 8 + len), crc32(buf.subarray(at + 4, at + 8 + len)), "the CRC of " + type);
    chunks.push({ type, data });
    at += 12 + len;
  }
  assert.equal(at, buf.length, "nothing after the last chunk");
  assert.deepEqual(chunks.map((c) => c.type), ["IHDR", "IDAT", "IEND"]);
  const h = chunks[0].data;
  const info = { width: h.readUInt32BE(0), height: h.readUInt32BE(4), depth: h[8], color: h[9], compression: h[10], filter: h[11], interlace: h[12] };
  const raw = zlib.inflateSync(chunks[1].data);
  const row = info.width * 4;
  assert.equal(raw.length, (row + 1) * info.height, "one filter byte and the pixels of each row");
  const rgba = Buffer.alloc(row * info.height);
  for (let y = 0; y < info.height; y++) {
    assert.equal(raw[y * (row + 1)], 0, "filter 0");
    raw.copy(rgba, y * row, y * (row + 1) + 1, (y + 1) * (row + 1));
  }
  return { info, rgba, px: (x, y) => { const i = (y * info.width + x) * 4; return { r: rgba[i], g: rgba[i + 1], b: rgba[i + 2], a: rgba[i + 3] }; } };
}
const png = (kind, size) => readPng(encodePng(drawStatusIcon(kind, size), size, size));

// ---------- the file ----------

test("the file is a valid PNG: RGBA, 8 bits, the size asked for, the same bytes every time", () => {
  for (const kind of KINDS) {
    for (const s of MAC_SIZES) {
      const a = encodePng(drawStatusIcon(kind, s.px), s.px, s.px);
      const r = readPng(a);
      assert.deepEqual(r.info, { width: s.px, height: s.px, depth: 8, color: 6, compression: 0, filter: 0, interlace: 0 }, kind + " " + s.px);
      assert.ok(r.rgba.equals(drawStatusIcon(kind, s.px)), "what was written is what is read back");
      assert.ok(a.equals(encodePng(drawStatusIcon(kind, s.px), s.px, s.px)), "deterministic");
    }
  }
  assert.deepEqual(MAC_SIZES, [{ px: 18, scale: 1 }, { px: 36, scale: 2 }]);
});

test("a tiny image round-trips exactly, including a transparent pixel and every byte value", () => {
  const rgba = Buffer.from([0, 0, 0, 0, 255, 128, 1, 255, 10, 20, 30, 40, 200, 100, 50, 25]);
  const r = readPng(encodePng(rgba, 2, 2));
  assert.deepEqual(r.info.width, 2);
  assert.ok(r.rgba.equals(rgba));
});

test("an unknown kind is refused, as for the Windows icons", () => {
  assert.throws(() => drawStatusIcon("purple", 18), /Unknown icon: purple/);
  assert.throws(() => icon({}, "purple", { platform: "darwin" }), /Unknown icon: purple/);
});

// ---------- the pictures ----------

const SIZE = 36;
const mid = SIZE / 2;

test("stopped is a black ring on nothing: a template, which the system colours", () => {
  const r = png("stopped", SIZE);
  assert.equal(r.px(mid, mid).a, 0, "a hole in the middle");
  assert.equal(r.px(0, 0).a, 0, "nothing in the corner");
  const ring = r.px(mid, Math.round(SIZE * 0.5 - SIZE * 0.38));
  assert.equal(ring.a, 255, "on the ring");
  for (let i = 0; i < r.rgba.length; i += 4) {
    if (r.rgba[i + 3] > 0) assert.deepEqual([r.rgba[i], r.rgba[i + 1], r.rgba[i + 2]], [0, 0, 0], "only black has colour: a template uses just the alpha");
  }
});

test("loading is an amber ring with half of its inside filled", () => {
  const r = png("loading", SIZE);
  const [cr, cg, cb] = COLOR.loading;
  const left = r.px(mid - 6, mid);
  const right = r.px(mid + 6, mid);
  assert.deepEqual([left.r, left.g, left.b, left.a], [cr, cg, cb, 255], "the left half is filled");
  assert.equal(right.a, 0, "the right half is open");
  assert.equal(r.px(mid + 14, mid).a, 255, "the ring is closed all round");
  assert.equal(r.px(mid - 14, mid).a, 255);
});

test("ready is a green disc", () => {
  const r = png("ready", SIZE);
  const [cr, cg, cb] = COLOR.ready;
  for (const [x, y] of [[mid, mid], [mid - 10, mid], [mid + 10, mid + 3], [mid, mid - 12]]) {
    const p = r.px(x, y);
    assert.deepEqual([p.r, p.g, p.b, p.a], [cr, cg, cb, 255], x + "," + y);
  }
  assert.equal(r.px(0, 0).a, 0);
  assert.equal(r.px(SIZE - 1, SIZE - 1).a, 0);
});

test("busy is the green disc with a white dot", () => {
  const r = png("busy", SIZE);
  const dot = r.px(mid, mid);
  assert.deepEqual([dot.r, dot.g, dot.b, dot.a], [255, 255, 255, 255]);
  const [cr, cg, cb] = COLOR.busy;
  const disc = r.px(mid + 10, mid);
  assert.deepEqual([disc.r, disc.g, disc.b, disc.a], [cr, cg, cb, 255]);
});

test("other is a red triangle with a white bang", () => {
  const r = png("other", SIZE);
  const [cr, cg, cb] = COLOR.other;
  const body = r.px(mid - 8, Math.round(SIZE * 0.77));
  assert.deepEqual([body.r, body.g, body.b, body.a], [cr, cg, cb, 255], "red beside the dot of the bang");
  const bar = r.px(mid, Math.round(SIZE * 0.45));
  assert.deepEqual([bar.r, bar.g, bar.b, bar.a], [255, 255, 255, 255], "the bar of the bang");
  const point = r.px(mid, Math.round(SIZE * 0.77));
  assert.deepEqual([point.r, point.g, point.b, point.a], [255, 255, 255, 255], "its dot");
  assert.equal(r.px(2, 4).a, 0, "a triangle: the top corners are open");
  assert.equal(r.px(SIZE - 3, 4).a, 0);
  assert.ok(r.px(3, SIZE - 5).a > 0, "and the foot is wide");
  assert.ok(r.px(SIZE - 4, SIZE - 5).a > 0);
});

test("the five shapes differ, in size 18 as well", () => {
  const seen = new Set();
  for (const kind of KINDS) seen.add(drawStatusIcon(kind, 18).toString("hex"));
  assert.equal(seen.size, 5);
  // Without colour they still differ: what is covered is not the same shape (colour is not the only sign).
  const shapes = new Set();
  for (const kind of KINDS) {
    const a = drawStatusIcon(kind, 18);
    let s = "";
    for (let i = 3; i < a.length; i += 4) s += a[i] > 127 ? "1" : "0";
    shapes.add(s);
  }
  assert.ok(shapes.size >= 4, "by their outline alone, at least four of the five can be told apart: " + shapes.size);
});

// ---------- the Electron image ----------

function fakeNativeImage(over) {
  const made = [];
  return {
    made,
    createFromBuffer(buffer, o) {
      const img = { buffer, opts: o, reps: [], template: undefined };
      img.addRepresentation = (r) => { img.reps.push(r); };
      img.setTemplateImage = (v) => { img.template = v; };
      Object.assign(img, over || {});
      made.push(img);
      return img;
    },
    createFromBitmap() { throw new Error("a bitmap is not used on a Mac"); },
  };
}

test("icon() on a Mac makes a 1x image from a PNG and adds the 2x one", () => {
  const ni = fakeNativeImage();
  const img = icon(ni, "ready", { platform: "darwin" });
  assert.equal(ni.made.length, 1);
  assert.equal(readPng(img.buffer).info.width, 18);
  assert.deepEqual(img.opts, { scaleFactor: 1 });
  assert.equal(img.reps.length, 1);
  assert.equal(img.reps[0].scaleFactor, 2);
  assert.equal(readPng(img.reps[0].buffer).info.width, 36);
  assert.equal(img.template, undefined, "colour: not a template");
});

test("only 'stopped' is made a template", () => {
  for (const kind of KINDS) {
    const img = icon(fakeNativeImage(), kind, { platform: "darwin" });
    assert.equal(img.template, kind === "stopped" ? true : undefined, kind);
  }
});

test("an image that cannot be a template or take a second size is still made", () => {
  const ni = fakeNativeImage({ setTemplateImage: undefined });
  const img = icon(ni, "stopped", { platform: "darwin" });
  assert.ok(img.buffer, "no setTemplateImage: the 1x image alone");
  const refuses = icon(fakeNativeImage({ addRepresentation() { throw new Error("no"); } }), "ready", { platform: "darwin" });
  assert.ok(refuses.buffer, "a 2x image that cannot be added leaves the 1x image");
});

test("win32 pins: without a Mac the icon is the bitmap it was", () => {
  const calls = [];
  const ni = { createFromBitmap: (buffer, o) => { const img = { buffer, o, reps: [], addRepresentation(r) { this.reps.push(r); } }; calls.push(img); return img; }, createFromBuffer() { throw new Error("no file images on Windows"); } };
  for (const opts of [undefined, {}, { platform: "win32" }, { platform: "linux" }]) {
    calls.length = 0;
    const img = icon(ni, "busy", opts);
    assert.equal(calls.length, 1);
    assert.ok(img.buffer.equals(draw("busy", 16)), "the 16 px bitmap");
    assert.deepEqual(img.o, { width: 16, height: 16, scaleFactor: 1 });
    assert.deepEqual(img.reps.map((r) => [r.scaleFactor, r.width]), [[1.5, 24], [2, 32]]);
    assert.ok(img.reps[1].buffer.equals(draw("busy", 32)));
  }
});
