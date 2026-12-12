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
//
// On a Mac (icon(nativeImage, kind, { platform: "darwin" })) the menu bar asks for something else:
// "stopped" is a template image (black on clear: the system colours it for a light or a dark menu
// bar), and the other states have colour AND a shape of their own, because a colour alone is lost
// on some wallpapers and for some eyes:
//
//   stopped   ring (template)         loading   amber ring, half filled
//   ready     green disc              busy      green disc with a white dot
//   other     red triangle with a bang
//
// They are PNG files made here in memory (drawStatusIcon, encodePng), 18 px and 36 px for a Retina
// screen, so there is still no picture file and no raw bitmap whose byte order differs by system.

const zlib = require("zlib");

const KINDS = ["stopped", "loading", "ready", "busy", "other"];
const COLOR = {
  stopped: [158, 158, 158],
  loading: [245, 166, 35],
  ready: [46, 184, 92],
  busy: [46, 184, 92],
  other: [226, 69, 69],
};
const SIZES = [{ px: 16, scale: 1 }, { px: 24, scale: 1.5 }, { px: 32, scale: 2 }];
const MAC_SIZES = [{ px: 18, scale: 1 }, { px: 36, scale: 2 }];
const MAC_COLOR = Object.assign({}, COLOR, { stopped: [0, 0, 0] });   // a template image is black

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

// A pixel's distance inside an edge A->B of a shape whose corners run clockwise on the screen
// (positive inside), for the soft edge of the triangle.
const inside = (ax, ay, bx, by, x, y) => ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / Math.hypot(bx - ax, by - ay);

// The macOS icon as RGBA (straight alpha, as PNG wants it), size x size.
function drawStatusIcon(kind, size) {
  if (!MAC_COLOR[kind]) throw new Error("Unknown icon: " + kind);
  const [r, g, b] = MAC_COLOR[kind];
  const buf = Buffer.alloc(size * size * 4);
  const c = (size - 1) / 2;
  const outer = size * 0.46;
  const hole = size * 0.3;                                   // the inside of the ring
  const top = [c, size * 0.06];
  const left = [size * 0.04, size * 0.92];
  const right = [size - 1 - size * 0.04, size * 0.92];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c);
      let a;
      let white = 0;                                         // how much of the pixel is the white mark
      if (kind === "other") {
        a = cover(Math.min(inside(top[0], top[1], right[0], right[1], x, y), inside(right[0], right[1], left[0], left[1], x, y), inside(left[0], left[1], top[0], top[1], x, y)));
        const bar = cover(size * 0.055 - Math.abs(x - c)) * cover(y - size * 0.34) * cover(size * 0.62 - y);
        const point = cover(size * 0.065 - Math.hypot(x - c, y - size * 0.77));
        white = Math.min(1, bar + point);
      } else if (kind === "stopped" || kind === "loading") {
        a = cover(outer - d) * cover(d - hole);
        if (kind === "loading") a = Math.max(a, cover(hole - d) * cover(c - x));   // the left half inside is filled
      } else {
        a = cover(outer - d);
        if (kind === "busy") white = cover(size * 0.17 - d);
      }
      const i = (y * size + x) * 4;
      buf[i] = Math.round(r + (255 - r) * white);
      buf[i + 1] = Math.round(g + (255 - g) * white);
      buf[i + 2] = Math.round(b + (255 - b) * white);
      buf[i + 3] = Math.round(255 * a);
    }
  }
  return buf;
}

// A PNG file (8 bits, RGBA, no interlace, filter 0 on every row) of an RGBA bitmap.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let v = n;
    for (let k = 0; k < 8; k++) v = v & 1 ? 0xedb88320 ^ (v >>> 1) : v >>> 1;
    t[n] = v >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let v = 0xffffffff;
  for (let i = 0; i < buf.length; i++) v = CRC_TABLE[(v ^ buf[i]) & 0xff] ^ (v >>> 8);
  return (v ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const head = Buffer.alloc(4);
  const tail = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  tail.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, tail]);
}
function encodePng(rgba, width, height) {
  const row = width * 4;
  const raw = Buffer.alloc((row + 1) * height);              // each row starts with its filter byte, 0
  for (let y = 0; y < height; y++) rgba.copy(raw, y * (row + 1) + 1, y * row, (y + 1) * row);
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8;                                               // bits a channel
  head[9] = 6;                                               // colour type: RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", head), pngChunk("IDAT", zlib.deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// The image for the menu bar: 18 px, and 36 px for a Retina screen. Only "stopped" is a template.
function macIcon(nativeImage, kind) {
  const png = (s) => encodePng(drawStatusIcon(kind, s.px), s.px, s.px);
  const img = nativeImage.createFromBuffer(png(MAC_SIZES[0]), { scaleFactor: MAC_SIZES[0].scale });
  try { img.addRepresentation({ scaleFactor: MAC_SIZES[1].scale, buffer: png(MAC_SIZES[1]) }); } catch (e) { /* the smaller image is scaled */ }
  if (kind === "stopped" && typeof img.setTemplateImage === "function") img.setTemplateImage(true);
  return img;
}

// The image for the tray: the smallest size is the image itself, the others are added for screens
// with a larger scale, so that Windows picks the one that fits and nothing is stretched.
function icon(nativeImage, kind, opts) {
  if (opts && opts.platform === "darwin") return macIcon(nativeImage, kind);
  const first = SIZES[0];
  const img = nativeImage.createFromBitmap(draw(kind, first.px), { width: first.px, height: first.px, scaleFactor: first.scale });
  for (const s of SIZES.slice(1)) {
    try { img.addRepresentation({ scaleFactor: s.scale, width: s.px, height: s.px, buffer: draw(kind, s.px) }); } catch (e) { /* the smaller image is scaled */ }
  }
  return img;
}

module.exports = { KINDS, COLOR, SIZES, MAC_SIZES, draw, drawStatusIcon, encodePng, icon };
