"use strict";
// The tray indicator's icons, drawn in code (no picture files): a coloured disc for the state of the
// local model server.
//
//   stopped   grey ring               nothing runs
//   loading   amber disc              starting, or loading the model
//   ready     green disc              the model can answer
//   busy      green disc, white dot   it is answering a request now
//   other     red disc                something else holds the port
//
// draw(kind, size) gives the raw bitmap (BGRA, premultiplied, size x size); icon(nativeImage, kind)
// makes the Electron image with the sizes the screen may ask for.

const KINDS = ["stopped", "loading", "ready", "busy", "other"];
const COLOR = {
  stopped: [158, 158, 158],
  loading: [245, 166, 35],
  ready: [46, 184, 92],
  busy: [46, 184, 92],
  other: [226, 69, 69],
};
const SIZES = [{ px: 16, scale: 1 }, { px: 24, scale: 1.5 }, { px: 32, scale: 2 }];

// How much of the pixel the shape covers, 0 to 1, from its distance to the edge (one pixel of
// softness gives a smooth edge without drawing the shape several times).
const cover = (edge) => Math.max(0, Math.min(1, edge + 0.5));

function draw(kind, size) {
  if (!COLOR[kind]) throw new Error("Unknown icon: " + kind);
  const [r, g, b] = COLOR[kind];
  const buf = Buffer.alloc(size * size * 4);
  const c = (size - 1) / 2;
  const outer = size * 0.46;
  const inner = kind === "stopped" ? size * 0.28 : 0;       // the ring of "stopped" has a hole
  const dot = kind === "busy" ? size * 0.17 : 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c);
      let a = cover(outer - d);                              // inside the outer edge
      if (inner) a *= cover(d - inner);                      // and outside the hole
      let cr = r, cg = g, cb = b;
      if (dot) {
        const w = cover(dot - d);                            // the white dot in the middle
        cr = r + (255 - r) * w; cg = g + (255 - g) * w; cb = b + (255 - b) * w;
      }
      const i = (y * size + x) * 4;
      // BGRA, premultiplied by the coverage
      buf[i] = Math.round(cb * a);
      buf[i + 1] = Math.round(cg * a);
      buf[i + 2] = Math.round(cr * a);
      buf[i + 3] = Math.round(255 * a);
    }
  }
  return buf;
}

// The image for the tray: the smallest size is the image itself, the others are added for screens
// with a larger scale, so that Windows picks the one that fits and nothing is stretched.
function icon(nativeImage, kind) {
  const first = SIZES[0];
  const img = nativeImage.createFromBitmap(draw(kind, first.px), { width: first.px, height: first.px, scaleFactor: first.scale });
  for (const s of SIZES.slice(1)) {
    try { img.addRepresentation({ scaleFactor: s.scale, width: s.px, height: s.px, buffer: draw(kind, s.px) }); } catch (e) { /* the smaller image is scaled */ }
  }
  return img;
}

module.exports = { KINDS, COLOR, SIZES, draw, icon };
