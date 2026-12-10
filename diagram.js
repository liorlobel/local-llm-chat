"use strict";
// Diagrams: a small flowchart drawer for ```mermaid blocks. It reads the part of Mermaid that
// models write most: "graph TD" / "flowchart LR" with nodes A[text] A(text) A{text} A((text)),
// and edges A --> B, A --- B, A -.-> B, A ==> B, with labels (A -->|yes| B and A -- yes --> B),
// chains (A --> B --> C), and "&"-lists. Layers run top-down or left-right from the edges.
// renderDiagram(text) returns an <svg> string, or null for anything else (other diagram types,
// syntax it does not know, too many nodes or edges, lines or chains past the limits below); the
// caller then shows the source as code. The picture is never cut short: it is whole or null.
// Everything that goes into the SVG is escaped here.
(function (root) {
  const MAX_NODES = 60;
  const MAX_LINES = 200;
  const MAX_LINE = 2000; // characters in one line; real edge lines are far shorter
  const MAX_EDGES = 300; // distinct edges; each one is drawn as its own path
  const MAX_PAIRS = 3000; // from-to pairs a "&" list may expand to, repeated ones included
  const MAX_HOPS = 120; // arrows in one chain
  const CHAR_W = 7.2;
  const LINE_H = 16;
  const PAD_X = 14;
  const PAD_Y = 9;
  const GAP_MAIN = 44;
  const GAP_CROSS = 28;

  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  const SHAPES = [
    ["((", "))", "circle"],
    ["([", "])", "pill"],
    ["[(", ")]", "box"],
    ["{{", "}}", "hex"],
    ["[", "]", "box"],
    ["(", ")", "round"],
    ["{", "}", "diamond"],
  ];
  // --> --- -.-> ==> then an optional |text|; or "-- text -->" / "== text ==>".
  const ARROW = /^(?:(--|==)\s+(.+?)\s+(-->|---|==>|===)|(-{2,}>|-{3,}|={2,}>|={3,}|-\.+->|-\.+-))\s*(?:\|([^|]*)\|)?\s*/;

  function cleanLabel(s) {
    let t = String(s).trim();
    if ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'")) t = t.slice(1, -1);
    return t.replace(/<br\s*\/?>/gi, "\n").replace(/&quot;/g, '"').trim();
  }

  // One node reference at the start of `s`: id, optional shape and text. Returns [node, rest].
  function readNode(s) {
    const m = /^([A-Za-z_]\w*|\d+)\s*/.exec(s);
    if (!m) return null;
    const id = m[1];
    let rest = s.slice(m[0].length);
    for (const [open, close, shape] of SHAPES) {
      if (rest.startsWith(open)) {
        let end = -1;
        if (rest[open.length] === '"') {
          const q = rest.indexOf('"', open.length + 1);
          if (q >= 0 && rest.startsWith(close, q + 1)) end = q + 1;
        }
        if (end < 0) end = rest.indexOf(close, open.length);
        if (end < 0) return null;
        const text = cleanLabel(rest.slice(open.length, end));
        return [{ id, text: text || id, shape }, rest.slice(end + close.length).replace(/^\s+/, "")];
      }
    }
    return [{ id, text: null, shape: null }, rest];
  }

  function parse(src) {
    // Runs of white space become one space: ARROW backtracks badly over a long run, and a label
    // is drawn with its white space collapsed anyway.
    const lines = String(src).replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/%%.*$/, "").replace(/\s+/g, " ").trim()).filter(Boolean);
    if (!lines.length || lines.length > MAX_LINES || lines.some((l) => l.length > MAX_LINE)) return null;
    const head = /^(?:graph|flowchart)(?:\s+(TD|TB|BT|LR|RL))?\s*;?$/i.exec(lines[0]);
    if (!head) return null;
    const dir = (head[1] || "TD").toUpperCase();
    const nodes = new Map();
    const edges = [];
    const seen = new Set();
    let pairs = 0;
    const touch = (n) => {
      const have = nodes.get(n.id);
      if (!have) {
        if (nodes.size >= MAX_NODES) throw new Error("too many");
        nodes.set(n.id, { id: n.id, text: n.text || n.id, shape: n.shape || "box" });
      } else if (n.text) { have.text = n.text; have.shape = n.shape; }
      return n.id;
    };

    for (const raw of lines.slice(1)) {
      const line = raw.replace(/;$/, "").trim();
      if (!line) continue;
      // Directives are lower case and followed by white space ("class A x", "style A fill:#f9f").
      // A node called End, Click or Style, or a statement like "click[...]", is a node.
      if (/^(subgraph|end|classDef|class|style|linkStyle|click|direction)(?:\s|$)/.test(line)) {
        if (/^subgraph(?:\s|$)/.test(line)) return null; // not drawn: show the source instead
        continue;
      }
      // a line is node (arrow node)*, where a node may be "A & B"
      let rest = line;
      let prev = null;
      let label = "";
      let style = null;
      for (let guard = 0; guard < MAX_HOPS && rest; guard++) {
        const group = [];
        for (;;) {
          const got = readNode(rest);
          if (!got) return null;
          const id = touch(got[0]);
          if (!group.includes(id)) group.push(id); // "A & A" is one node
          rest = got[1];
          if (rest.startsWith("&")) { rest = rest.slice(1).trim(); continue; }
          break;
        }
        if (prev) {
          pairs += prev.length * group.length;
          if (pairs > MAX_PAIRS) return null;
          for (const a of prev) {
            for (const b of group) {
              // the same edge written twice is drawn once
              const key = a + "\n" + b + "\n" + (style.dashed ? 1 : 0) + (style.thick ? 1 : 0) + (style.arrow ? 1 : 0) + "\n" + label;
              if (seen.has(key)) continue;
              if (edges.length >= MAX_EDGES) return null;
              seen.add(key);
              edges.push({ from: a, to: b, label, style });
            }
          }
        }
        prev = group;
        if (!rest) break;
        const arrow = ARROW.exec(rest);
        if (!arrow) return null;
        const body = arrow[4] || arrow[3];
        label = cleanLabel(arrow[5] !== undefined ? arrow[5] : arrow[2] || "");
        style = { dashed: body.includes("."), thick: body.includes("="), arrow: body.endsWith(">") };
        rest = rest.slice(arrow[0].length).trim();
        if (!rest) return null;
      }
      if (rest) return null; // a chain past the hop limit is not drawn cut short
    }
    if (!nodes.size) return null;
    return { dir, nodes: [...nodes.values()], edges };
  }

  // Layer = longest path from a root; cycles are cut by ignoring edges that go back.
  function layers(nodes, edges) {
    const index = new Map(nodes.map((n, i) => [n.id, i]));
    const out = nodes.map(() => []);
    const indeg = nodes.map(() => 0);
    for (const e of edges) {
      const a = index.get(e.from);
      const b = index.get(e.to);
      if (a === b) continue;
      out[a].push(b);
      indeg[b]++;
    }
    const layer = nodes.map(() => 0);
    const state = nodes.map(() => 0); // 0 new, 1 on stack, 2 done
    const order = [];
    const visit = (u) => {
      state[u] = 1;
      for (const v of out[u]) {
        if (state[v] === 1) continue; // back edge
        if (state[v] === 0) visit(v);
      }
      state[u] = 2;
      order.push(u);
    };
    nodes.forEach((n, i) => { if (!indeg[i] && state[i] === 0) visit(i); });
    nodes.forEach((n, i) => { if (state[i] === 0) visit(i); });
    order.reverse(); // topological, back edges aside
    const pos = new Map(order.map((u, i) => [u, i]));
    for (const u of order) for (const v of out[u]) if (pos.get(v) > pos.get(u)) layer[v] = Math.max(layer[v], layer[u] + 1);
    return layer;
  }

  function measure(n) {
    const lines = n.text.split("\n");
    const w = Math.max(...lines.map((l) => l.length)) * CHAR_W + PAD_X * 2;
    const h = lines.length * LINE_H + PAD_Y * 2;
    let W = Math.max(w, 44);
    let H = Math.max(h, 30);
    if (n.shape === "diamond") { W *= 1.5; H *= 1.6; }
    if (n.shape === "circle") { W = H = Math.max(W, H); }
    if (n.shape === "hex") W += 20;
    n.w = Math.ceil(W);
    n.h = Math.ceil(H);
    n.lines = lines;
  }

  function shapeSvg(n) {
    const x = n.x - n.w / 2;
    const y = n.y - n.h / 2;
    const cls = ' class="dg-node"';
    switch (n.shape) {
      case "round": return '<rect' + cls + ' x="' + x + '" y="' + y + '" width="' + n.w + '" height="' + n.h + '" rx="10"/>';
      case "pill": return '<rect' + cls + ' x="' + x + '" y="' + y + '" width="' + n.w + '" height="' + n.h + '" rx="' + n.h / 2 + '"/>';
      case "circle": return '<ellipse' + cls + ' cx="' + n.x + '" cy="' + n.y + '" rx="' + n.w / 2 + '" ry="' + n.h / 2 + '"/>';
      case "diamond": return '<polygon' + cls + ' points="' + [n.x + "," + y, x + n.w + "," + n.y, n.x + "," + (y + n.h), x + "," + n.y].join(" ") + '"/>';
      case "hex": { const k = 14; return '<polygon' + cls + ' points="' + [(x + k) + "," + y, (x + n.w - k) + "," + y, (x + n.w) + "," + n.y, (x + n.w - k) + "," + (y + n.h), (x + k) + "," + (y + n.h), x + "," + n.y].join(" ") + '"/>'; }
      default: return '<rect' + cls + ' x="' + x + '" y="' + y + '" width="' + n.w + '" height="' + n.h + '" rx="3"/>';
    }
  }

  // Where the line from the centre of n toward (tx, ty) leaves the shape.
  function edgePoint(n, tx, ty) {
    const dx = tx - n.x;
    const dy = ty - n.y;
    if (!dx && !dy) return [n.x, n.y];
    const hw = n.w / 2;
    const hh = n.h / 2;
    let t;
    if (n.shape === "circle" || n.shape === "diamond") {
      t = n.shape === "circle" ? 1 / Math.sqrt((dx * dx) / (hw * hw) + (dy * dy) / (hh * hh)) : 1 / (Math.abs(dx) / hw + Math.abs(dy) / hh);
    } else {
      t = Math.min(hw / Math.abs(dx || 1e-9), hh / Math.abs(dy || 1e-9));
    }
    return [n.x + dx * t, n.y + dy * t];
  }

  function renderDiagram(text) {
    let g;
    try { g = parse(text); } catch (e) { return null; }
    if (!g) return null;
    const horizontal = g.dir === "LR" || g.dir === "RL";
    const reversed = g.dir === "BT" || g.dir === "RL";
    g.nodes.forEach(measure);
    const layer = layers(g.nodes, g.edges);
    const depth = Math.max(...layer) + 1;
    const rows = Array.from({ length: depth }, () => []);
    g.nodes.forEach((n, i) => rows[layer[i]].push(n));

    // Order inside a layer by the mean place of the nodes it comes from (one downward sweep).
    const place = new Map();
    rows.forEach((row, li) => {
      if (li) {
        const mean = (n) => {
          const from = g.edges.filter((e) => e.to === n.id && place.has(e.from)).map((e) => place.get(e.from));
          return from.length ? from.reduce((a, b) => a + b, 0) / from.length : 1e9;
        };
        row.sort((a, b) => mean(a) - mean(b));
      }
      row.forEach((n, i) => place.set(n.id, i));
    });

    // Across (cross axis) and along (main axis) sizes of each layer.
    const cross = (n) => (horizontal ? n.h : n.w);
    const main = (n) => (horizontal ? n.w : n.h);
    const rowCross = rows.map((r) => r.reduce((s, n) => s + cross(n), 0) + GAP_CROSS * (r.length - 1));
    const widest = Math.max(...rowCross);
    const rowMain = rows.map((r) => Math.max(...r.map(main)));
    let at = 20;
    const mainAt = rows.map((_, i) => { const c = at + rowMain[i] / 2; at += rowMain[i] + GAP_MAIN; return c; });
    const total = at - GAP_MAIN + 20;
    rows.forEach((row, li) => {
      let c = 20 + (widest - rowCross[li]) / 2;
      for (const n of row) {
        const mid = c + cross(n) / 2;
        const along = reversed ? total - mainAt[li] : mainAt[li];
        n.x = horizontal ? along : mid;
        n.y = horizontal ? mid : along;
        c += cross(n) + GAP_CROSS;
      }
    });
    const W = Math.ceil(horizontal ? total : widest + 40);
    const H = Math.ceil(horizontal ? widest + 40 : total);
    if (W > 4000 || H > 4000) return null;

    const byId = new Map(g.nodes.map((n) => [n.id, n]));
    const paths = [];
    const labels = [];
    // Loops and labels can reach past the nodes' area: the picture grows to hold them.
    let bx0 = 0;
    let by0 = 0;
    let bx1 = W;
    let by1 = H;
    const grow = (x, y) => {
      if (x < bx0) bx0 = x;
      if (x > bx1) bx1 = x;
      if (y < by0) by0 = y;
      if (y > by1) by1 = y;
    };
    g.edges.forEach((e, k) => {
      const a = byId.get(e.from);
      const b = byId.get(e.to);
      const cls = "dg-edge" + (e.style.dashed ? " dashed" : "") + (e.style.thick ? " thick" : "");
      const marker = e.style.arrow ? ' marker-end="url(#dg-arrow)"' : "";
      let d;
      let mx;
      let my;
      if (a === b) {
        const x = a.x + a.w / 2;
        d = "M" + x + "," + (a.y - 6) + " c30,-22 30,28 0,12";
        grow(x + 30, a.y - 28); // the control points of that curve
        grow(x + 30, a.y + 22);
        mx = x + 24;
        my = a.y;
      } else {
        const back = (horizontal ? (b.x - a.x) * (reversed ? -1 : 1) : (b.y - a.y) * (reversed ? -1 : 1)) < 0;
        if (back) {
          // a back edge swings out to the side so it does not run through the nodes
          const side = (horizontal ? 1 : 1) * 40 + (k % 3) * 8;
          const [x1, y1] = horizontal ? [a.x, a.y + a.h / 2] : [a.x + a.w / 2, a.y];
          const [x2, y2] = horizontal ? [b.x, b.y + b.h / 2] : [b.x + b.w / 2, b.y];
          const c1 = horizontal ? [x1, y1 + side] : [x1 + side, y1];
          const c2 = horizontal ? [x2, y2 + side] : [x2 + side, y2];
          d = "M" + x1 + "," + y1 + " C" + c1.join(",") + " " + c2.join(",") + " " + x2 + "," + y2;
          grow(c1[0], c1[1]);
          grow(c2[0], c2[1]);
          mx = (c1[0] + c2[0]) / 2;
          my = (c1[1] + c2[1]) / 2;
        } else {
          const [x1, y1] = edgePoint(a, b.x, b.y);
          const [x2, y2] = edgePoint(b, a.x, a.y);
          d = "M" + x1.toFixed(1) + "," + y1.toFixed(1) + " L" + x2.toFixed(1) + "," + y2.toFixed(1);
          mx = (x1 + x2) / 2;
          my = (y1 + y2) / 2;
        }
      }
      paths.push('<path class="' + cls + '" d="' + d + '" fill="none"' + marker + "/>");
      if (e.label) {
        const w = e.label.length * 6.4 + 10;
        grow(mx - w / 2, my - 9);
        grow(mx + w / 2, my + 9);
        labels.push('<rect class="dg-labelbg" x="' + (mx - w / 2).toFixed(1) + '" y="' + (my - 9).toFixed(1) + '" width="' + w.toFixed(1) + '" height="18" rx="3"/>' +
          '<text class="dg-label" x="' + mx.toFixed(1) + '" y="' + (my + 4).toFixed(1) + '" text-anchor="middle">' + esc(e.label) + "</text>");
      }
    });

    const nodesSvg = g.nodes.map((n) => {
      const top = n.y - ((n.lines.length - 1) * LINE_H) / 2 + 4;
      const texts = n.lines.map((l, i) => '<tspan x="' + n.x + '" y="' + (top + i * LINE_H).toFixed(1) + '">' + esc(l) + "</tspan>").join("");
      return shapeSvg(n) + '<text class="dg-text" text-anchor="middle">' + texts + "</text>";
    });

    // A few pixels of margin on each side that grew.
    const vx = bx0 < 0 ? Math.floor(bx0 - 8) : 0;
    const vy = by0 < 0 ? Math.floor(by0 - 8) : 0;
    const vw = (bx1 > W ? Math.ceil(bx1 + 8) : W) - vx;
    const vh = (by1 > H ? Math.ceil(by1 + 8) : H) - vy;
    if (vw > 4000 || vh > 4000) return null;

    return '<svg class="diagram-svg-el" xmlns="http://www.w3.org/2000/svg" viewBox="' + vx + " " + vy + " " + vw + " " + vh + '" width="' + vw + '" height="' + vh + '" role="img" aria-label="Diagram">' +
      '<defs><marker id="dg-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="dg-head"/></marker></defs>' +
      paths.join("") + nodesSvg.join("") + labels.join("") + "</svg>";
  }

  if (typeof module === "object" && module.exports) module.exports = { renderDiagram, parse };
  else root.Diagram = { renderDiagram };
})(typeof globalThis !== "undefined" ? globalThis : this);
