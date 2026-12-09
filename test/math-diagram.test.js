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
