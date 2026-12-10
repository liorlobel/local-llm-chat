"use strict";
// A small XML scanner for the parts of Office files. Plain Node, no dependencies, tested
// without Electron (test/xml.test.js). It is forgiving (a damaged part gives what can be read,
// not an error) and runs in time linear in the size of the text, and it is safe by
// construction: a DOCTYPE, a processing instruction or a comment is skipped, nothing is ever
// fetched, and only the five named entities and numeric references are expanded, so a
// document cannot make it expand more text than it holds ("billion laughs" needs entities
// that it never defines). Limits turn a pathological part into an XmlError.
//  - tokens(xml): the text as tokens, in order, without building a tree. For big parts, such
//    as a worksheet with a million cells. An open token has `nattrs`, the attributes it read.
//  - parse(xml): a tree of elements { name, local, attrs, children, text }. `local` is the
//    name without its prefix (a generator may write x:c where another writes c); `text` is the
//    text directly inside the element (not in its children).
//  - decode(s) and escape(s): XML entities in and out. escape also drops the characters XML 1.0
//    cannot hold at all (most control characters, lone surrogates), which Office would call
//    a corrupt file.

class XmlError extends Error {}

// parse() charges each element 4 plus its number of attributes against `cost`: an element is
// about 300 bytes of heap and each attribute about 65 more, and the tool workers have 1 GB. So
// `cost` stops a part of attribute-heavy elements (1.5 million of them with none, 750,000 with
// four each, 500,000 with eight each) long before the heap is gone, which `nodes` alone did not.
// That is charged when an element has been read, so `attrs` caps one element's own table, which
// tokens() builds before it yields: one element with millions of attributes cannot fill the heap.
const LIMITS = {
  tokens: 60000000,
  nodes: 1500000,
  cost: 6000000,
  attrs: 10000, // the attributes of one element (a real one has a few dozen at most)
  depth: 256,
};
const TOO_MUCH = "That part of the file holds more XML than this tool reads.";

const NAMED = { lt: "<", gt: ">", amp: "&", quot: "\"", apos: "'" };

// Whether n is a character XML 1.0 allows.
const validChar = (n) =>
  n === 9 || n === 10 || n === 13 || (n >= 0x20 && n <= 0xd7ff) || (n >= 0xe000 && n <= 0xfffd) || (n >= 0x10000 && n <= 0x10ffff);

// Entities and numeric character references in text or in an attribute value. A reference to a
// character XML cannot hold is dropped; anything else that looks like an entity stays as it is.
function decode(s) {
  if (s.indexOf("&") < 0) return s;
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|lt|gt|amp|quot|apos);/g, (m, g) => {
    if (g.charCodeAt(0) === 35) {
      const n = g.charCodeAt(1) === 120 ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
      return validChar(n) ? String.fromCodePoint(n) : "";
    }
    return NAMED[g];
  });
}

// s without the characters XML 1.0 cannot hold (control characters other than tab, line feed
// and carriage return; lone surrogates; U+FFFE and U+FFFF).
function clean(s) {
  s = String(s);
  let out = null;
  let last = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    let bad = false;
    if (c < 0x20) bad = c !== 9 && c !== 10 && c !== 13;
    else if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) { i++; continue; }
      bad = true;
    } else if (c >= 0xdc00 && c <= 0xdfff) bad = true;
    else if (c === 0xfffe || c === 0xffff) bad = true;
    if (bad) {
      out = (out === null ? "" : out) + s.slice(last, i);
      last = i + 1;
    }
  }
  return out === null ? s : out + s.slice(last);
}

// s as text or as an attribute value in a part that is being written.
const escape = (s) => clean(s).replace(/[&<>"]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;"));

const localName = (n) => {
  const k = n.indexOf(":");
  return k < 0 ? n : n.slice(k + 1);
};

const isSpace = (c) => c === 32 || c === 9 || c === 10 || c === 13;
const isNameStart = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 58 || c > 127;

// ---------- the scanner ----------

// The tokens of xml, in order: { type: "open", name, local, attrs, self } (self for <a/>),
// { type: "close", name, local } and { type: "text", text } (decoded; CDATA is text). attrs is
// an object keyed by the attribute names as written (r:id, xml:space), without a prototype.
function* tokens(xml, opts) {
  xml = String(xml);
  const n = xml.length;
  const max = (opts && opts.maxTokens) || LIMITS.tokens;
  const maxAttrs = (opts && opts.maxAttrs) || LIMITS.attrs;
  let i = 0;
  let count = 0;
  while (i < n) {
    if (++count > max) throw new XmlError(TOO_MUCH);
    if (xml.charCodeAt(i) !== 60) { // text up to the next "<"
      let j = xml.indexOf("<", i);
      if (j < 0) j = n;
      yield { type: "text", text: decode(xml.slice(i, j)) };
      i = j;
      continue;
    }
    if (xml.startsWith("<!--", i)) {
      const j = xml.indexOf("-->", i + 4);
      i = j < 0 ? n : j + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", i)) {
      const j = xml.indexOf("]]>", i + 9);
      yield { type: "text", text: xml.slice(i + 9, j < 0 ? n : j) };
      i = j < 0 ? n : j + 3;
      continue;
    }
    if (xml.startsWith("<?", i)) {
      const j = xml.indexOf("?>", i + 2);
      i = j < 0 ? n : j + 2;
      continue;
    }
    if (xml.startsWith("<!", i)) { // DOCTYPE and the like, with an internal subset in [ ]
      let depth = 0;
      let j = i + 2;
      for (; j < n; j++) {
        const c = xml.charCodeAt(j);
        if (c === 91) depth++;
        else if (c === 93) depth--;
        else if (c === 62 && depth <= 0) break;
      }
      i = j + 1;
      continue;
    }
    if (xml.charCodeAt(i + 1) === 47) { // </name>
      let j = xml.indexOf(">", i + 2);
      if (j < 0) j = n;
      const name = xml.slice(i + 2, j).trim();
      yield { type: "close", name, local: localName(name) };
      i = j + 1;
      continue;
    }
    if (!isNameStart(xml.charCodeAt(i + 1))) { // a "<" that starts no tag is text
      yield { type: "text", text: "<" };
      i++;
      continue;
    }
    // <name attr="value" ...> or <name .../>
    let j = i + 1;
    while (j < n) {
      const c = xml.charCodeAt(j);
      if (isSpace(c) || c === 47 || c === 62) break;
      j++;
    }
    const name = xml.slice(i + 1, j);
    const attrs = Object.create(null);
    let self = false;
    let nattrs = 0;
    for (;;) {
      while (j < n && isSpace(xml.charCodeAt(j))) j++;
      if (j >= n) break;
      const c = xml.charCodeAt(j);
      if (c === 62) { j++; break; }
      if (c === 47) {
        if (xml.charCodeAt(j + 1) === 62) { self = true; j += 2; break; }
        j++;
        continue;
      }
      const a = j;
      while (j < n) {
        const d = xml.charCodeAt(j);
        if (isSpace(d) || d === 61 || d === 62 || (d === 47 && xml.charCodeAt(j + 1) === 62)) break;
        j++;
      }
      const key = xml.slice(a, j);
      while (j < n && isSpace(xml.charCodeAt(j))) j++;
      let value = "";
      if (xml.charCodeAt(j) === 61) {
        j++;
        while (j < n && isSpace(xml.charCodeAt(j))) j++;
        const q = xml.charCodeAt(j);
        if (q === 34 || q === 39) {
          const e = xml.indexOf(q === 34 ? "\"" : "'", j + 1);
          value = xml.slice(j + 1, e < 0 ? n : e);
          j = e < 0 ? n : e + 1;
        } else {
          const v = j;
          while (j < n && !isSpace(xml.charCodeAt(j)) && xml.charCodeAt(j) !== 62) j++;
          value = xml.slice(v, j);
        }
      }
      if (key) {
        if (++nattrs > maxAttrs) throw new XmlError(TOO_MUCH);
        attrs[key] = decode(value);
      }
      if (j === a) j++; // never stand still
    }
    yield { type: "open", name, local: localName(name), attrs, self, nattrs };
    i = j;
  }
}

// ---------- the tree ----------

// The root element of xml, as { name, local, attrs, children, text }. Closing tags that match
// nothing are ignored and elements left open at the end are closed there. Throws an XmlError
// for text with no element in it, or one nested or large past the limits (opts.maxNodes
// elements, opts.maxCost, opts.maxAttrs for one element: see LIMITS; tokens() takes the last).
function parse(xml, opts) {
  const maxDepth = (opts && opts.maxDepth) || LIMITS.depth;
  const maxNodes = (opts && opts.maxNodes) || LIMITS.nodes;
  const maxCost = (opts && opts.maxCost) || LIMITS.cost;
  let root = null;
  const stack = [];
  let nodes = 0;
  let cost = 0;
  for (const t of tokens(xml, opts)) {
    if (t.type === "text") {
      if (stack.length) stack[stack.length - 1].text += t.text;
    } else if (t.type === "open") {
      cost += 4 + t.nattrs;
      if (++nodes > maxNodes || cost > maxCost) throw new XmlError(TOO_MUCH);
      const el = { name: t.name, local: t.local, attrs: t.attrs, children: [], text: "" };
      if (stack.length) stack[stack.length - 1].children.push(el);
      else if (!root) root = el;
      else continue; // a second root: ignored
      if (!t.self) {
        if (stack.length >= maxDepth) throw new XmlError("That part of the file is nested more deeply than this tool reads.");
        stack.push(el);
      }
    } else {
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].name === t.name) { stack.length = k; break; }
      }
    }
  }
  if (!root) throw new XmlError("That part of the file holds no XML.");
  return root;
}

// ---------- reading a tree ----------

// The value of an attribute written without a prefix (name="Sheet1").
const attr = (el, name) => el.attrs[name];

// The value of an attribute written with a prefix, whatever the prefix (r:id, ns2:id): for
// the one that points at another part. xml: and xmlns: attributes are not these.
function relAttr(el, local) {
  for (const k in el.attrs) {
    const c = k.indexOf(":");
    if (c > 0 && k.slice(c + 1) === local && k.slice(0, c) !== "xml" && k.slice(0, c) !== "xmlns") return el.attrs[k];
  }
  return undefined;
}

const child = (el, local) => el.children.find((c) => c.local === local);
const kids = (el, local) => el.children.filter((c) => c.local === local);

// Every element inside el, in document order (not recursion, so depth costs no stack).
function* walk(el) {
  const todo = [];
  for (let k = el.children.length - 1; k >= 0; k--) todo.push(el.children[k]);
  while (todo.length) {
    const e = todo.pop();
    yield e;
    for (let k = e.children.length - 1; k >= 0; k--) todo.push(e.children[k]);
  }
}

// The first element inside el with this local name, or undefined.
function find(el, local) {
  for (const e of walk(el)) if (e.local === local) return e;
  return undefined;
}

module.exports = { tokens, parse, decode, escape, clean, attr, relAttr, child, kids, walk, find, XmlError, LIMITS };
