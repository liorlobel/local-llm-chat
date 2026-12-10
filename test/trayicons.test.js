"use strict";
// The tray indicator's icons (trayicons.js): drawn in code, so the pixels are checked.

const test = require("node:test");
const assert = require("node:assert/strict");
const { KINDS, COLOR, SIZES, draw, icon } = require("../trayicons");

// The pixel at (x, y) as { b, g, r, a } of a size x size bitmap.
const px = (buf, size, x, y) => { const i = (y * size + x) * 4; return { b: buf[i], g: buf[i + 1], r: buf[i + 2], a: buf[i + 3] }; };

test("each kind draws a size x size bitmap of 4 bytes a pixel", () => {
  for (const kind of KINDS) {
    for (const s of SIZES) assert.equal(draw(kind, s.px).length, s.px * s.px * 4, kind + " " + s.px);
  }
});

test("a disc has its colour in the middle, and nothing in the corners", () => {
  for (const kind of ["loading", "ready", "other"]) {
    const buf = draw(kind, 32);
    const mid = px(buf, 32, 16, 16);
    assert.equal(mid.a, 255, kind + ": opaque in the middle");
    assert.deepEqual([mid.r, mid.g, mid.b], COLOR[kind], kind + ": its colour");
    assert.equal(px(buf, 32, 0, 0).a, 0, kind + ": clear corner");
    assert.equal(px(buf, 32, 31, 31).a, 0, kind + ": clear corner");
  }
});

test("stopped is a ring: the middle is clear, the ring is grey", () => {
  const buf = draw("stopped", 32);
  assert.equal(px(buf, 32, 16, 16).a, 0, "a hole in the middle");
  assert.equal(px(buf, 32, 15, 15).a, 0);
  // on the ring (between the hole and the edge)
  const ring = px(buf, 32, 16 + 11, 16);
  assert.equal(ring.a, 255);
  assert.deepEqual([ring.r, ring.g, ring.b], COLOR.stopped);
  assert.equal(px(buf, 32, 0, 16).a, 0, "nothing outside the ring");
});

test("busy is the green disc with a white dot in the middle", () => {
  const buf = draw("busy", 32);
  const mid = px(buf, 32, 16, 16);
  assert.deepEqual([mid.r, mid.g, mid.b, mid.a], [255, 255, 255, 255]);
  const edge = px(buf, 32, 16 + 9, 16);                 // on the green, outside the dot
  assert.deepEqual([edge.r, edge.g, edge.b], COLOR.busy);
  // the ready icon has no dot: the same pixel is green there
  const ready = px(draw("ready", 32), 32, 16, 16);
  assert.deepEqual([ready.r, ready.g, ready.b], COLOR.ready);
});

test("the edge is soft and the bitmap is premultiplied (no channel above its alpha)", () => {
  for (const kind of KINDS) {
    const buf = draw(kind, 24);
    let soft = 0;
    for (let i = 0; i < buf.length; i += 4) {
      const a = buf[i + 3];
      assert.ok(buf[i] <= a && buf[i + 1] <= a && buf[i + 2] <= a, kind + ": channel above alpha at " + i);
      if (a > 0 && a < 255) soft++;
    }
    assert.ok(soft > 0, kind + ": an anti-aliased edge");
  }
});

test("the icons are all different, and an unknown kind is refused", () => {
  const seen = new Set(KINDS.map((k) => draw(k, 16).toString("hex")));
  assert.equal(seen.size, KINDS.length);
  assert.throws(() => draw("purple", 16), /Unknown icon/);
});

test("icon() makes an image at 16 px and adds the sizes for scaled screens", () => {
  const calls = [];
  const image = { addRepresentation: (r) => calls.push(r) };
  const made = [];
  const nativeImage = { createFromBitmap: (buffer, o) => { made.push({ len: buffer.length, o }); return image; } };
  assert.equal(icon(nativeImage, "ready"), image);
  assert.deepEqual(made, [{ len: 16 * 16 * 4, o: { width: 16, height: 16, scaleFactor: 1 } }]);
  assert.deepEqual(calls.map((c) => [c.scaleFactor, c.width, c.height, c.buffer.length]), [[1.5, 24, 24, 24 * 24 * 4], [2, 32, 32, 32 * 32 * 4]]);
});

test("a screen scale the image cannot add leaves the smaller image, not an error", () => {
  const image = { addRepresentation: () => { throw new Error("no"); } };
  assert.equal(icon({ createFromBitmap: () => image }, "stopped"), image);
});
