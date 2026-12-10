"use strict";
// xml.js: the scanner and tree that the Office-file readers use.

const test = require("node:test");
const assert = require("node:assert/strict");
const X = require("../xml");

const T = { timeout: 15000 };
const kinds = (xml) => [...X.tokens(xml)].map((t) => t.type + ":" + (t.name || JSON.stringify(t.text)));

test("elements, attributes in either quote, self-closing tags and text", T, () => {
  const root = X.parse("<a x=\"1\" y='two'><b/><c k=\"&lt;v&gt;\">t &amp; u</c></a>");
  assert.equal(root.name, "a");
  assert.equal(root.attrs.x, "1");
  assert.equal(root.attrs.y, "two");
  assert.equal(root.children.length, 2);
  assert.equal(X.child(root, "c").attrs.k, "<v>");
  assert.equal(X.child(root, "c").text, "t & u");
  assert.equal(X.child(root, "b").children.length, 0);
});

test("prefixes: local names, attr and relAttr", T, () => {
  const root = X.parse("<x:sheets xmlns:x=\"u\" xmlns:r=\"v\"><x:sheet name=\"S\" sheetId=\"3\" r:id=\"rId7\" xml:space=\"preserve\"/></x:sheets>");
  const s = X.child(root, "sheet");
  assert.equal(s.name, "x:sheet");
  assert.equal(X.attr(s, "name"), "S");
  assert.equal(X.relAttr(s, "id"), "rId7");
  // an unprefixed id and a prefixed one side by side (p:sldId)
  const sld = X.parse("<sldId id=\"256\" r:id=\"rId2\"/>");
  assert.equal(X.attr(sld, "id"), "256");
  assert.equal(X.relAttr(sld, "id"), "rId2");
  assert.equal(X.relAttr(s, "space"), undefined, "xml: is not a relationship");
});

test("entities and numeric references; unknown ones stay; forbidden characters go", T, () => {
  assert.equal(X.decode("a &lt; b &amp;&amp; c &gt; d &quot;q&quot; &apos;s&apos;"), "a < b && c > d \"q\" 's'");
  assert.equal(X.decode("&#65;&#x42;&#x1F600;"), "AB\u{1F600}");
  assert.equal(X.decode("&#0;&#11;&#xD800;&#x110000;"), "");
  assert.equal(X.decode("&nbsp; &amp"), "&nbsp; &amp");
  assert.equal(X.decode("&amp;lt;"), "&lt;", "decoded once, not twice");
});

test("comments, processing instructions, CDATA and a DOCTYPE with entities", T, () => {
  const xml = "<?xml version=\"1.0\"?>\n<!DOCTYPE r [<!ENTITY a \"aaaaaaaaaa\"><!ENTITY b \"&a;&a;&a;&a;\">]>\n" +
    "<r><!-- gone --><?pi gone?><![CDATA[<raw & text>]]><t>&b;</t></r>";
  const r = X.parse(xml);
  assert.equal(r.text, "<raw & text>");
  assert.equal(X.child(r, "t").text, "&b;", "a custom entity is never expanded");
});

test("a part with a byte order mark or text before the root still parses", T, () => {
  assert.equal(X.parse(String.fromCharCode(0xfeff) + "<a/>").name, "a");
  assert.equal(X.parse("junk <a>x</a>").text, "x");
});

test("damaged XML gives what can be read", T, () => {
  const r = X.parse("<a><b>one</b><c>two</a>"); // c is never closed
  assert.equal(X.child(r, "b").text, "one");
  assert.equal(X.child(r, "c").text, "two");
  const cut = X.parse("<a><b>one</b><c attr=\"unterminated");
  assert.equal(X.child(cut, "b").text, "one");
  assert.deepEqual(kinds("a < b <c/>"), ["text:\"a \"", "text:\"<\"", "text:\" b \"", "open:c"]);
  assert.deepEqual(kinds("<a></x></a>"), ["open:a", "close:x", "close:a"]);
  assert.equal(X.parse("<a></x><b/></a>").children.length, 1, "a close tag that matches nothing is ignored");
  assert.throws(() => X.parse("just text"), X.XmlError);
  assert.throws(() => X.parse(""), X.XmlError);
});

test("an attribute value may hold > and a quote of the other kind", T, () => {
  const r = X.parse("<a f=\"x>y\" g='say \"hi\"' h=bare i>t</a>");
  assert.equal(r.attrs.f, "x>y");
  assert.equal(r.attrs.g, "say \"hi\"");
  assert.equal(r.attrs.h, "bare");
  assert.equal(r.attrs.i, "");
  assert.equal(r.text, "t");
});

test("an attribute named __proto__ is just an attribute", T, () => {
  const r = X.parse("<a __proto__=\"x\" constructor=\"y\"/>");
  assert.equal(r.attrs.__proto__, "x");
  assert.equal(r.attrs.constructor, "y");
  assert.equal(({}).x, undefined);
});

test("escape drops what XML 1.0 cannot hold and escapes the rest", T, () => {
  assert.equal(X.escape("a&b<c>d\"e'f"), "a&amp;b&lt;c&gt;d&quot;e'f");
  assert.equal(X.escape("tab\there\nline\rcr"), "tab\there\nline\rcr");
  assert.equal(X.escape("x\x00y\x0bz\x1f"), "xyz");
  assert.equal(X.escape("lone \ud800 and \udc00 but \u{1F600} stays"), "lone  and  but \u{1F600} stays");
  assert.equal(X.escape(String.fromCharCode(0xfffe, 0xffff)), "");
  assert.equal(X.escape(null), "null");
  // what escape writes, decode reads back
  const s = "5 < 6 && \"quoted\" > 'x'";
  assert.equal(X.decode(X.escape(s)), s);
});

test("walk, find, kids and child", T, () => {
  const r = X.parse("<a><b><c id=\"1\"/><d><c id=\"2\"/></d></b><c id=\"3\"/></a>");
  assert.deepEqual([...X.walk(r)].map((e) => e.local), ["b", "c", "d", "c", "c"]);
  assert.equal(X.find(r, "c").attrs.id, "1");
  assert.equal(X.find(r, "zzz"), undefined);
  assert.equal(X.kids(r, "c").length, 1);
  assert.equal(X.child(r, "b").local, "b");
});

test("deep nesting is refused rather than overflowing the stack", T, () => {
  const deep = "<a>".repeat(100000);
  assert.throws(() => X.parse(deep), /nested more deeply/);
  const ok = "<a>".repeat(200) + "x" + "</a>".repeat(200);
  assert.equal(X.find(X.parse(ok), "a").local, "a");
  // walking a tree 200 deep needs no recursion
  assert.equal([...X.walk(X.parse(ok))].length, 199);
});

test("the node limit turns a part with too many elements into an error", T, () => {
  assert.throws(() => X.parse("<a>" + "<b/>".repeat(50), { maxNodes: 20 }), /more XML than this tool reads/);
  assert.throws(() => [...X.tokens("<a/>".repeat(30), { maxTokens: 10 })], /more XML/);
});

test("attributes count against the budget, so attribute-heavy elements stop the parse before the heap does (F109)", T, () => {
  const plain = "<a>" + "<b/>".repeat(100) + "</a>";
  const heavy = "<a>" + "<e a0=\"v0\" a1=\"v1\" a2=\"v2\" a3=\"v3\"/>".repeat(100) + "</a>";
  assert.deepEqual([...X.tokens("<a x=\"1\" y='2' z/>")].map((t) => t.nattrs), [3], "an open token says how many attributes it read");
  // the same number of elements: the plain part fits the budget, the one with four attributes each does not
  assert.equal(X.parse(plain, { maxCost: 700 }).children.length, 100);
  assert.throws(() => X.parse(heavy, { maxCost: 700 }), (e) => e instanceof X.XmlError && /more XML than this tool reads/.test(e.message));
  assert.equal(X.parse(heavy, { maxCost: 5000 }).children.length, 100);
  // the default budget holds a large ordinary part: 200,000 elements with a couple of attributes
  const big = "<a>" + "<c r=\"A1\" t=\"n\"/>".repeat(200000) + "</a>";
  assert.equal(X.parse(big).children.length, 200000);
  // and the default is well under what the 1 GB tool workers can hold: elements x ~300 bytes + attributes x ~65
  const cost = X.LIMITS.cost;
  assert.ok(cost > 0 && cost <= 8000000, "LIMITS.cost is " + cost);
});

test("one element with a huge number of attributes is refused before its attributes are all read (F109)", T, () => {
  // the budget above is charged when an element has been read; one element must not be able to
  // fill the heap before that: the attributes of a single element have a limit of their own
  const attrs = (n) => {
    let s = "";
    for (let i = 0; i < n; i++) s += " a" + i + "=\"v\"";
    return s;
  };
  const tooMuch = (e) => e instanceof X.XmlError && /more XML than this tool reads/.test(e.message);
  const many = "<a" + attrs(20000) + "/>";
  assert.throws(() => X.parse(many), tooMuch);
  assert.throws(() => [...X.tokens(many)], tooMuch, "the scanner stops it too, whoever reads the tokens");
  assert.throws(() => X.parse("<r><e" + attrs(20000) + ">text</e></r>"), tooMuch, "wherever the element is");
  // an element with plenty of attributes is no problem, and the limit can be moved
  assert.equal(Object.keys(X.parse("<a" + attrs(1000) + "/>").attrs).length, 1000);
  assert.ok(X.LIMITS.attrs >= 1000 && X.LIMITS.attrs <= 100000, "LIMITS.attrs is " + X.LIMITS.attrs);
  assert.throws(() => X.parse("<a" + attrs(10) + "/>", { maxAttrs: 5 }), tooMuch);
  assert.equal(Object.keys(X.parse("<a" + attrs(10) + "/>", { maxAttrs: 10 }).attrs).length, 10);
  // the scan up to the limit does not make the work worse than linear: a million attributes are refused at once
  const t0 = Date.now();
  assert.throws(() => X.parse("<a" + attrs(1000000) + "/>"), tooMuch);
  assert.ok(Date.now() - t0 < 5000, "took " + (Date.now() - t0) + " ms");
});

test("pathological input is scanned in linear time", T, () => {
  const t0 = Date.now();
  const cases = [
    "<a " + "b=\"1\" ".repeat(100000),            // attributes, never closed
    "<a b=\"" + "x".repeat(2000000),              // an unterminated value
    "<".repeat(500000),                           // tag starts that start nothing
    "<a>" + "&amp;".repeat(500000) + "</a>",      // many entities
    "<!--" + "-".repeat(1000000),                 // an unterminated comment
    "<![CDATA[" + "]".repeat(1000000),            // an unterminated CDATA
    "<!DOCTYPE [" + "[".repeat(500000),           // a DOCTYPE that never ends
    "</".repeat(300000),                          // close tags without names
    "<a>" + "<b>t</b>".repeat(100000) + "</a>",   // plenty of ordinary elements
  ];
  for (const c of cases) {
    try { [...X.tokens(c)]; } catch (e) { assert.ok(e instanceof X.XmlError); }
  }
  assert.ok(Date.now() - t0 < 8000, "took " + (Date.now() - t0) + " ms");
});

test("a large part is tokenized without building a tree", T, () => {
  let xml = "<sheetData>";
  for (let r = 1; r <= 20000; r++) xml += "<row r=\"" + r + "\"><c r=\"A" + r + "\" t=\"n\"><v>" + r + "</v></c></row>";
  xml += "</sheetData>";
  let rows = 0;
  let sum = 0;
  let inV = false;
  for (const t of X.tokens(xml)) {
    if (t.type === "open" && t.local === "row") rows++;
    else if (t.type === "open" && t.local === "v") inV = true;
    else if (t.type === "close" && t.local === "v") inV = false;
    else if (t.type === "text" && inV) sum += Number(t.text);
  }
  assert.equal(rows, 20000);
  assert.equal(sum, (20000 * 20001) / 2);
});
