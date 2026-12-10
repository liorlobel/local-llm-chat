"use strict";
// Formulas (mathml.js), flowcharts (diagram.js) and how markdown.js uses them.

const test = require("node:test");
const assert = require("node:assert/strict");
const { texToMathML } = require("../mathml.js");
const { renderDiagram, parse } = require("../diagram.js");
const { renderMarkdown } = require("../markdown.js");

const inline = (t) => texToMathML(t, false);

// ---------------- LaTeX to MathML ----------------

test("scripts, fractions, roots and Greek come out as MathML", () => {
  assert.equal(inline("x^2"), '<math display="inline"><msup><mi>x</mi><mn>2</mn></msup></math>');
  assert.match(inline("a_i^2"), /<msubsup><mi>a<\/mi><mi>i<\/mi><mn>2<\/mn><\/msubsup>/);
  assert.match(inline("\\frac{a}{b}"), /<mfrac><mi>a<\/mi><mi>b<\/mi><\/mfrac>/);
  assert.match(inline("\\sqrt{x}"), /<msqrt><mi>x<\/mi><\/msqrt>/);
  assert.match(inline("\\sqrt[3]{x}"), /<mroot><mi>x<\/mi><mn>3<\/mn><\/mroot>/);
  assert.match(inline("\\alpha + \\beta"), /<mi>α<\/mi><mo>\+<\/mo><mi>β<\/mi>/);
  assert.match(inline("a \\le b"), /<mo>≤<\/mo>/);
  assert.match(inline("x'"), /<msup><mi>x<\/mi><mo>′<\/mo><\/msup>/);
});

test("sums, integrals and limits get their limits", () => {
  assert.match(inline("\\sum_{i=1}^{n} i"), /<munderover><mo largeop="true" movablelimits="true">∑<\/mo>/);
  assert.match(inline("\\int_0^1 x\\,dx"), /<msubsup><mo largeop="true">∫<\/mo><mn>0<\/mn><mn>1<\/mn><\/msubsup>/);
  assert.match(inline("\\lim_{x\\to 0} f"), /<munder><mi mathvariant="normal">lim<\/mi>/);
});

test("\\left...\\right, \\text, matrices and cases", () => {
  assert.match(inline("\\left( \\frac12 \\right)"), /<mo fence="true" stretchy="true">\(<\/mo>.*<mo fence="true" stretchy="true">\)<\/mo>/);
  assert.equal(inline("\\text{if } x"), '<math display="inline"><mrow><mtext>if </mtext><mi>x</mi></mrow></math>'.replace("if </mtext>", "if</mtext>"));
  const m = inline("\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}");
  assert.match(m, /<mtable>/);
  assert.equal((m.match(/<mtr>/g) || []).length, 2);
  assert.equal((m.match(/<mtd>/g) || []).length, 4);
  const c = inline("\\begin{cases} x & x>0 \\\\ 0 & \\text{otherwise} \\end{cases}");
  assert.match(c, /<mtable columnalign="left">/);
  assert.match(c, /otherwise/);
});

test("display math is marked as a block", () => {
  assert.match(texToMathML("a+b", true), /^<math display="block">/);
});

test("what it does not understand returns null instead of guessing", () => {
  for (const bad of ["", "   ", "\\unknowncommand", "x^", "{a", "a}", "\\begin{pmatrix} a", "\\frac{a}", "\\constructor", "\\__proto__", "a<b&c"]) {
    assert.equal(texToMathML(bad, false), null, JSON.stringify(bad));
  }
  assert.equal(texToMathML("x".repeat(4000), false), null, "too long");
  assert.equal(texToMathML("{".repeat(200) + "x" + "}".repeat(200), false), null, "too deeply nested");
});

test("nothing from the input reaches the output unescaped", () => {
  for (const evil of ["\\text{<script>alert(1)</script>}", "\\text{\"><img src=x onerror=alert(1)>}", "<b>x</b>"]) {
    const out = texToMathML(evil, false);
    if (out !== null) assert.ok(!/<script|<img|<b>/.test(out), out);
  }
  assert.match(texToMathML("\\text{a<b}", false), /a&lt;b/);
});

// ---------------- math inside markdown ----------------

test("markdown turns $...$, \\(...\\), $$...$$ and \\[...\\] into formulas", () => {
  assert.match(renderMarkdown("Energy is $E=mc^2$ here."), /<p>Energy is <math display="inline">.*<\/math> here\.<\/p>/);
  assert.match(renderMarkdown("Use \\(x^2\\) now"), /<math display="inline"><msup>/);
  assert.match(renderMarkdown("$$\\frac{a}{b}$$"), /<div class="math-block"><math display="block"><mfrac>/);
  assert.match(renderMarkdown("\\[x^2\\]"), /<div class="math-block"><math display="block">/);
  const multi = renderMarkdown("Before\n\n$$\n\\sum_{i=1}^{n} i\n= n\n$$\n\nAfter");
  assert.match(multi, /<p>Before<\/p>\n<div class="math-block">/);
  assert.match(multi, /<p>After<\/p>/);
});

test("prices and dollar signs in prose are not formulas", () => {
  for (const s of ["It costs $5 and $10 in total.", "Pay $ 5 or $ 6", "Only $5.", "a $ b $ c", "US$100 vs US$200"]) {
    assert.ok(!/<math/.test(renderMarkdown(s)), s + " -> " + renderMarkdown(s));
  }
  assert.match(renderMarkdown("It costs $5 and $10 in total."), /\$5 and \$10/);
});

test("math is never looked for inside code", () => {
  assert.ok(!/<math/.test(renderMarkdown("`$x^2$` and\n\n```\n$$x^2$$\n$y$\n```")));
  assert.match(renderMarkdown("`$x^2$`"), /<code>\$x\^2\$<\/code>/);
});

test("a formula that does not parse, or is still streaming, stays as typed", () => {
  assert.match(renderMarkdown("$\\unknown{x}$"), /\$\\unknown\{x\}\$/);
  assert.ok(!/<math/.test(renderMarkdown("$$\n\\frac{a}{b}")));
  assert.match(renderMarkdown("$$\n\\frac{a}{b}"), /\$\$/);
});

test("html in a formula is escaped by the markdown renderer too", () => {
  const out = renderMarkdown("$\\text{<img src=x onerror=1>}$");
  assert.ok(!/<img/.test(out), out);
});

// ---------------- diagrams ----------------

test("a flowchart is drawn: nodes, shapes, labels, arrows", () => {
  const g = parse("graph TD\n  A[Start] --> B{Is it?}\n  B -->|yes| C(Do it)\n  B -- no --> D((Stop))\n  C --> D");
  assert.deepEqual(g.nodes.map((n) => n.id + ":" + n.shape), ["A:box", "B:diamond", "C:round", "D:circle"]);
  assert.deepEqual(g.edges.map((e) => e.from + e.to + (e.label || "")), ["AB", "BCyes", "BDno", "CD"]);
  const svg = renderDiagram("graph TD\n  A[Start] --> B{Is it?}\n  B -->|yes| C(Do it)\n  B -- no --> D((Stop))");
  assert.match(svg, /^<svg /);
  assert.match(svg, /<text class="dg-text"/);
  assert.match(svg, />Start</);
  assert.match(svg, />yes</);
  assert.match(svg, /marker-end="url\(#dg-arrow\)"/);
});

test("chains, lists with &, line styles and directions", () => {
  const g = parse("flowchart LR\n  A --> B & C --> D\n  A -.-> D\n  B ==> D\n  C --- D");
  assert.equal(g.dir, "LR");
  assert.equal(g.edges.length, 4 + 3);
  const styles = g.edges.map((e) => [e.style.dashed, e.style.thick, e.style.arrow].map(Number).join(""));
  assert.ok(styles.includes("101"), "dashed arrow");
  assert.ok(styles.includes("011"), "thick arrow");
  assert.ok(styles.includes("000"), "plain line");
});

test("layers follow the edges and a cycle does not hang", () => {
  const svg = renderDiagram("graph TD\n  A --> B\n  B --> C\n  C --> A\n  C --> C");
  assert.match(svg, /^<svg /);
  const one = renderDiagram("graph TD\n  A");
  assert.match(one, /^<svg /);
});

test("what it cannot draw returns null so the source is shown", () => {
  assert.equal(renderDiagram("sequenceDiagram\n  A->>B: hi"), null);
  assert.equal(renderDiagram("graph TD\n  subgraph x\n  A-->B\n  end"), null);
  assert.equal(renderDiagram("graph TD\n  A --> "), null);
  assert.equal(renderDiagram(""), null);
  assert.equal(renderDiagram("graph TD\n" + Array.from({ length: 70 }, (_, i) => "N" + i + " --> N" + (i + 1)).join("\n")), null, "too many nodes");
});

test("label text is escaped in the picture", () => {
  const svg = renderDiagram('graph TD\n  A["<img src=x onerror=1> & more"] --> B');
  assert.ok(!/<img/.test(svg), svg);
  assert.match(svg, /&lt;img src=x onerror=1&gt; &amp; more/);
});

test("markdown draws a mermaid block as a picture and keeps the source for Copy", () => {
  const html = renderMarkdown("```mermaid\ngraph TD\n  A --> B\n```");
  assert.match(html, /<div class="codeblock diagram">/);
  assert.match(html, /<svg /);
  assert.match(html, /<pre class="diagram-src"><code>graph TD\n {2}A --&gt; B<\/code><\/pre>/);
  assert.match(html, /<button class="copybtn"/);
});

test("a mermaid block it cannot draw stays an ordinary code block", () => {
  const html = renderMarkdown("```mermaid\nsequenceDiagram\n  A->>B: hi\n```");
  assert.match(html, /<div class="codeblock"><div class="codebar"><span>mermaid<\/span>/);
  assert.ok(!/<svg/.test(html));
});

// ---------------- audit fixes: math ----------------

// Direct-child counts of the MathML elements that need a fixed number of children.
function badArity(html) {
  const need = { msub: 2, msup: 2, msubsup: 3, munder: 2, mover: 2, munderover: 3, mfrac: 2, mroot: 2 };
  const stack = [];
  const bad = [];
  for (const m of html.matchAll(/<(\/?)([a-z]+)[^>]*>/g)) {
    const close = m[1];
    const tag = m[2];
    if (close) {
      const top = stack.pop();
      if (need[tag] && top.kids !== need[tag]) bad.push(tag + ":" + top.kids);
      continue;
    }
    if (stack.length) stack[stack.length - 1].kids++;
    stack.push({ kids: 0 });
  }
  return bad;
}

test("escaped characters inside \\text, \\mathrm and \\operatorname stay as typed", () => {
  assert.match(inline("\\text{learning\\_rate} = 0.01"), /<mtext>learning_rate<\/mtext>/);
  assert.match(inline("\\text{95\\% CI}"), /<mtext>95% CI<\/mtext>/);
  assert.match(inline("\\text{cost in \\$}"), /<mtext>cost in \$<\/mtext>/);
  assert.match(inline("\\text{R\\&D}"), /<mtext>R&amp;D<\/mtext>/);
  assert.match(inline("\\text{item \\#3}"), /<mtext>item #3<\/mtext>/);
  assert.match(inline("\\operatorname{Var\\_x}"), /<mi mathvariant="normal">Var_x<\/mi>/);
  assert.match(inline("\\mathrm{a\\#b}"), /<mi mathvariant="normal">a#b<\/mi>/);
  assert.match(inline("\\text{\\{x\\}}"), /<mtext>\{x\}<\/mtext>/);
  // the same escapes in math mode are unchanged
  assert.match(inline("x\\_y"), /<mi>x<\/mi><mo>_<\/mo><mi>y<\/mi>/);
});

test("\\limits and \\nolimits modify the operator before them", () => {
  assert.match(inline("\\sum\\limits_{i=1}^{n} x_i"),
    /<munderover><mo largeop="true" movablelimits="true">∑<\/mo><mrow>.*<\/mrow><mi>n<\/mi><\/munderover><msub><mi>x<\/mi><mi>i<\/mi><\/msub>/);
  assert.match(inline("\\int\\limits_a^b f"), /<munderover><mo largeop="true">∫<\/mo><mi>a<\/mi><mi>b<\/mi><\/munderover>/);
  assert.match(inline("\\lim\\limits_{x\\to0} f(x)"), /<munder><mi mathvariant="normal">lim<\/mi><mrow>/);
  assert.match(inline("\\sum\\nolimits_{i=1}^{n} i"), /<msubsup><mo largeop="true" movablelimits="true">∑<\/mo>/);
  assert.match(inline("\\displaystyle\\sum_{i=1}^n i"), /<munderover>/);
});

test("an empty operand or base is refused instead of producing malformed MathML", () => {
  assert.equal(inline("\\frac\\displaystyle 1"), null);
  assert.equal(inline("x^2 \\displaystyle_3"), null);
  assert.equal(inline("\\limits_a"), null);
  for (const tex of [
    "\\sum\\limits_{i=1}^{n} x_i", "\\int\\limits_a^b f", "\\lim\\limits_{x\\to0} f(x)", "\\sum\\nolimits_{i=1}^{n}",
    "\\displaystyle\\sum_{i=1}^n i", "\\textstyle\\frac{a}{b}", "\\prod\\limits_{k=1}^{m} a_k", "\\bigcup\\limits_i A_i",
    "\\max\\limits_{x} f", "x_i^2 + \\frac{1}{2}", "\\scriptstyle x^2",
  ]) {
    const out = inline(tex);
    assert.notEqual(out, null, tex);
    assert.deepEqual(badArity(out), [], tex + " -> " + out);
  }
});

test("a bare dollar sign is not math", () => {
  assert.equal(inline("a$b"), null);
  assert.equal(inline("$$"), null);
  assert.match(inline("\\$5"), /<mo>\$<\/mo><mn>5<\/mn>/);
});

test("starred environments, gather and \\hline are drawn", () => {
  for (const env of ["align*", "equation*", "gather*", "gather", "align", "aligned", "equation"]) {
    const out = inline("\\begin{" + env + "} a &= b \\\\ c &= d \\end{" + env + "}");
    assert.notEqual(out, null, env);
    assert.match(out, /<mtable/, env);
  }
  const align = inline("\\begin{align*} a &= b \\\\ c &= d \\end{align*}");
  assert.match(align, /<mtable columnalign="left">/);
  assert.equal((align.match(/<mtr>/g) || []).length, 2);
  assert.equal((align.match(/<mtd>/g) || []).length, 4);
  const table = inline("\\begin{array}{|c|c|} \\hline a & b \\\\ \\hline c & d \\\\ \\hline \\end{array}");
  assert.notEqual(table, null);
  assert.equal((table.match(/<mtr>/g) || []).length, 2);
  assert.equal((table.match(/<mtd>/g) || []).length, 4);
  // the \end must name the environment that was begun, and unknown ones are still refused
  assert.equal(inline("\\begin{align*} a \\end{align}"), null);
  assert.equal(inline("\\begin{foo*} a \\end{foo*}"), null);
});

// ---------------- audit fixes: diagrams ----------------

const timed = (fn) => {
  const started = process.hrtime.bigint();
  const out = fn();
  return [out, Number(process.hrtime.bigint() - started) / 1e6];
};

// Every point of every edge path and every label box, against the viewBox.
function outsideViewBox(svg) {
  const [vx, vy, vw, vh] = /viewBox="([^"]+)"/.exec(svg)[1].split(" ").map(Number);
  const out = [];
  const check = (x, y, what) => { if (x < vx || x > vx + vw || y < vy || y > vy + vh) out.push(what + " " + x + "," + y); };
  for (const m of svg.matchAll(/<path class="dg-edge[^"]*" d="([^"]+)"/g)) {
    let cx = 0;
    let cy = 0;
    for (const seg of m[1].matchAll(/([MLCc])([^MLCc]*)/g)) {
      const nums = seg[2].trim().split(/[\s,]+/).map(Number);
      const rel = seg[1] === "c";
      let lx = cx;
      let ly = cy;
      for (let i = 0; i + 1 < nums.length; i += 2) {
        lx = (rel ? cx : 0) + nums[i];
        ly = (rel ? cy : 0) + nums[i + 1];
        check(lx, ly, "path");
      }
      cx = lx;
      cy = ly;
    }
  }
  for (const m of svg.matchAll(/<rect class="dg-labelbg" x="([-\d.]+)" y="([-\d.]+)" width="([\d.]+)" height="([\d.]+)"/g)) {
    const [x, y, w, h] = m.slice(1).map(Number);
    check(x, y, "label");
    check(x + w, y + h, "label");
  }
  return out;
}

test("back edges, self-loops and their labels stay inside the viewBox", () => {
  for (const src of [
    "graph TD\n A[Start] --> B[Process]\n B -->|retry| A",
    "flowchart TD\n A[Start] --> B{ok?}\n B -->|yes| C[Done]\n C -->|no| B",
    "graph TD\n A -->|again| A",
    "graph LR\n A --> B\n B -->|back| A",
    "graph BT\n A --> B\n B -->|back| A",
    "graph RL\n A --> B\n B -->|back| A",
    "graph TD\n A --> B\n B --> C\n C --> A\n C -->|a much longer label here| A\n B --> A",
    "graph TD\n A -->|a very long label on a short edge| B",
  ]) {
    const svg = renderDiagram(src);
    assert.notEqual(svg, null, src);
    assert.deepEqual(outsideViewBox(svg), [], src + " -> " + /viewBox="[^"]+"/.exec(svg)[0]);
    const [, , w, h] = /viewBox="([^"]+)"/.exec(svg)[1].split(" ").map(Number);
    assert.match(svg, new RegExp('width="' + w + '" height="' + h + '"'), "the size attributes follow the viewBox");
  }
});

test("a diagram without loops keeps its plain viewBox", () => {
  assert.match(renderDiagram("graph TD\n A --> B"), /viewBox="0 0 \d+ \d+"/);
});

test("edges are merged, and a diagram with too many is refused quickly", () => {
  assert.equal(parse("graph TD\n A --> B\n A --> B\n A --> B").edges.length, 1);
  assert.equal(parse("graph TD\n A -->|x| B\n A -->|y| B").edges.length, 2, "different labels are different edges");

  const rep = (prefix, n) => Array.from({ length: 20 }, () => Array.from({ length: n }, (_, i) => prefix + i).join("&")).join("&");
  const bomb = "graph TD\n" + rep("L", 30) + " --> " + rep("R", 30);
  const [svg, ms] = timed(() => renderDiagram(bomb));
  assert.equal(svg, null);
  assert.ok(ms < 500, "took " + ms.toFixed(0) + " ms");

  // the same id repeated is one node, so this is one edge
  const same = "graph TD\n" + Array(400).fill("A").join("&") + " --> " + Array(400).fill("B").join("&");
  const [small, ms2] = timed(() => renderDiagram(same));
  assert.notEqual(small, null);
  assert.equal((small.match(/<path class="dg-edge/g) || []).length, 1);
  assert.ok(small.length < 5000 && ms2 < 500);
  assert.equal(renderDiagram("graph TD\n" + Array(800).fill("A").join("&") + " --> " + Array(800).fill("B").join("&")), null, "a line of 3 KB");

  // distinct ids: 20 x 20 = 400 edges is over the limit, 3 x 3 is fine
  const grid = (n) => "graph TD\n" + Array.from({ length: n }, (_, i) => "a" + i).join("&") + " --> " + Array.from({ length: n }, (_, i) => "b" + i).join("&");
  assert.equal(renderDiagram(grid(20)), null);
  assert.equal(parse(grid(3)).edges.length, 9);
});

test("a long run of white space after -- does not stall the parser", () => {
  for (const ws of [" ", "\t"]) {
    const src = "graph TD\nA -- " + ws.repeat(6400) + " x";
    const [svg, ms] = timed(() => renderDiagram(src));
    assert.equal(svg, null);
    assert.ok(ms < 300, "took " + ms.toFixed(0) + " ms");
    const [html, ms2] = timed(() => renderMarkdown("```mermaid\n" + src + "\n```"));
    assert.ok(!/<svg/.test(html));
    assert.ok(ms2 < 300, "markdown took " + ms2.toFixed(0) + " ms");
  }
  // a label with white space around it still parses
  assert.equal(parse("graph TD\nA --   yes    --> B").edges[0].label, "yes");
  // a line far longer than any real edge is refused rather than parsed
  assert.equal(renderDiagram("graph TD\nA --> B" + "x".repeat(5000)), null);
});

test("ids that look like directives are nodes, and real directives are skipped", () => {
  const g = parse("flowchart TD\n Start([Start]) --> Check{Valid?}\n Check -->|Yes| Done[Process]\n End([Finished])\n Done --> End");
  const end = g.nodes.find((n) => n.id === "End");
  assert.equal(end.text, "Finished");
  assert.equal(end.shape, "pill");
  assert.equal(g.edges.length, 3);

  const click = parse("graph TD\n User --> Click\n Click[Click button] --> Handler[Run handler]");
  assert.deepEqual(click.edges.map((e) => e.from + ">" + e.to), ["User>Click", "Click>Handler"]);
  assert.equal(click.nodes.find((n) => n.id === "Click").text, "Click button");

  const cls = parse("graph TD\n A --> B\n Class[Pick class] --> Style[Pick style]\n B --> C");
  assert.deepEqual(cls.edges.map((e) => e.from + ">" + e.to), ["A>B", "Class>Style", "B>C"]);
  assert.ok(parse("graph TD\n A --> B\n Direction[Dir] --> A").nodes.some((n) => n.id === "Direction"));
  assert.ok(parse("graph TD\n A --> B\n Click[Go] --> A").nodes.some((n) => n.id === "Click"));

  const real = parse("graph TD\n A --> B\n style A fill:#f9f\n classDef x fill:#fff\n class A x\n click A callback\n linkStyle 0 stroke:red\n direction LR");
  assert.equal(real.edges.length, 1);
  assert.equal(real.nodes.length, 2);
});

test("a chain is drawn whole or not at all", () => {
  const chain = (n) => "graph TD\n" + Array.from({ length: n }, (_, i) => "N" + (i + 1)).join(" --> ");
  const g = parse(chain(45));
  assert.equal(g.nodes.length, 45);
  assert.equal(g.edges.length, 44);
  assert.match(renderDiagram(chain(45)), />N45</);
  assert.equal(renderDiagram(chain(61)), null, "more than 60 nodes");
  // far more hops than any real chain: refused, not cut short
  assert.equal(renderDiagram("graph TD\n" + "A --> B --> ".repeat(150) + "A"), null);
});
