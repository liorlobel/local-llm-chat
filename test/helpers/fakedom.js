"use strict";
// A very small fake DOM, enough to run renderer.js + fileaccess.js (classic scripts) in a
// Node vm context and drive their state machine (test/helpers/page.js). Not a browser: there
// is no layout, and innerHTML makes a flat list of the tagged elements so that querySelector
// finds them. As in a browser, a disabled element ignores click().

class ClassList {
  constructor(el) { this.el = el; }
  _get() { return (this.el._className || "").split(/\s+/).filter(Boolean); }
  _set(a) { this.el._className = a.join(" "); }
  add(...c) { const a = this._get(); for (const x of c) if (!a.includes(x)) a.push(x); this._set(a); }
  remove(...c) { this._set(this._get().filter((x) => !c.includes(x))); }
  toggle(c, force) {
    const has = this._get().includes(c);
    const want = force === undefined ? !has : !!force;
    if (want) this.add(c); else this.remove(c);
    return want;
  }
  contains(c) { return this._get().includes(c); }
}

function parseCompound(s) {
  // tag#id.class.class[attr][attr="v"]:not([attr])
  const out = { tag: null, id: null, classes: [], attrs: [], notAttrs: [] };
  let m;
  const notRe = /:not\(\[([\w-]+)\]\)/g;
  while ((m = notRe.exec(s))) out.notAttrs.push(m[1]);
  s = s.replace(notRe, "");
  const attrRe = /\[([\w-]+)(?:="([^"]*)")?\]/g;
  while ((m = attrRe.exec(s))) out.attrs.push([m[1], m[2]]);
  s = s.replace(attrRe, "");
  const tagM = /^[a-zA-Z][\w-]*/.exec(s);
  if (tagM) { out.tag = tagM[0].toLowerCase(); s = s.slice(tagM[0].length); }
  const partRe = /([#.])([\w-]+)/g;
  while ((m = partRe.exec(s))) {
    if (m[1] === "#") out.id = m[2]; else out.classes.push(m[2]);
  }
  return out;
}

function matchCompound(el, c) {
  if (!el || el.nodeType !== 1) return false;
  if (c.tag && el.tagName.toLowerCase() !== c.tag) return false;
  if (c.id && el.id !== c.id) return false;
  for (const k of c.classes) if (!el.classList.contains(k)) return false;
  for (const [a, v] of c.attrs) {
    if (!el.hasAttribute(a)) return false;
    if (v !== undefined && el.getAttribute(a) !== v) return false;
  }
  for (const a of c.notAttrs) if (el.hasAttribute(a)) return false;
  return true;
}

function matches(el, selector) {
  return selector.split(",").some((sel) => {
    const parts = sel.trim().split(/\s+/).map(parseCompound);
    if (!matchCompound(el, parts[parts.length - 1])) return false;
    let cur = el.parentNode;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchCompound(cur, parts[i])) cur = cur.parentNode;
      if (!cur) return false;
      cur = cur.parentNode;
    }
    return true;
  });
}

class Text {
  constructor(t) { this.nodeType = 3; this.data = String(t); this.parentNode = null; }
  get textContent() { return this.data; }
}

class Element {
  constructor(doc, tag) {
    this.ownerDocument = doc;
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.childNodes = [];
    this.parentNode = null;
    this._className = "";
    this.classList = new ClassList(this);
    this.attributes = {};
    this.listeners = {};
    this.style = {};
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.title = "";
    this.type = "";
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 0;
    this._html = null;
  }
  get id() { return this.attributes.id || ""; }
  set id(v) { this.attributes.id = String(v); }
  get className() { return this._className; }
  set className(v) { this._className = String(v); }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get firstChild() { return this.childNodes[0] || null; }
  get lastElementChild() { const c = this.children; return c[c.length - 1] || null; }
  get isConnected() {
    let n = this;
    while (n) { if (n === this.ownerDocument.documentElement) return true; n = n.parentNode; }
    return false;
  }
  get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; }
  hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k); }
  removeAttribute(k) { delete this.attributes[k]; }
  _adopt(n) {
    if (typeof n === "string") n = new Text(n);
    if (n.parentNode) n.parentNode.removeChild(n);
    n.parentNode = this;
    return n;
  }
  appendChild(n) { n = this._adopt(n); this.childNodes.push(n); this._html = null; return n; }
  append(...ns) { for (const n of ns) this.appendChild(n); }
  insertBefore(n, ref) {
    n = this._adopt(n);
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    if (i < 0) this.childNodes.push(n); else this.childNodes.splice(i, 0, n);
    return n;
  }
  removeChild(n) {
    const i = this.childNodes.indexOf(n);
    if (i >= 0) this.childNodes.splice(i, 1);
    n.parentNode = null;
    return n;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  // As in a browser: this node, or one of its descendants.
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  replaceWith(n) {
    const p = this.parentNode;
    if (!p) return;
    const i = p.childNodes.indexOf(this);
    n = p._adopt(n);
    p.childNodes.splice(p.childNodes.indexOf(this), 1, n);
    this.parentNode = null;
    void i;
  }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(""); }
  set textContent(v) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v !== "" && v !== null && v !== undefined) this.appendChild(new Text(v));
  }
  get innerText() { return this.textContent; }
  get innerHTML() { return this._html !== null ? this._html : this.textContent; }
  set innerHTML(v) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    this._html = String(v);
    // Create a flat element for each tag that has an id or a class, so querySelector works
    // on static markup (Settings section, artifact panel, prompt modal).
    const re = /<([a-zA-Z][\w-]*)([^>]*)>/g;
    let m;
    while ((m = re.exec(this._html))) {
      const el = new Element(this.ownerDocument, m[1]);
      const attrRe = /([\w-]+)="([^"]*)"/g;
      let a;
      while ((a = attrRe.exec(m[2]))) {
        if (a[1] === "class") el.className = a[2]; else el.setAttribute(a[1], a[2]);
      }
      this.childNodes.push(el);
      el.parentNode = this;
    }
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const c of n.childNodes) {
        if (c.nodeType !== 1) continue;
        if (matches(c, sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  closest(sel) {
    let n = this;
    while (n && n.nodeType === 1) { if (matches(n, sel)) return n; n = n.parentNode; }
    return null;
  }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  removeEventListener(type, fn) { const l = this.listeners[type] || []; const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); }
  dispatchEvent(ev) {
    ev.target = ev.target || this;
    // The document's capture listeners (addEventListener(type, fn, true)) see it first.
    for (const fn of (((this.ownerDocument || {}).captureListeners || {})[ev.type] || []).slice()) fn.call(this.ownerDocument, ev);
    let n = this;
    while (n && !ev._stopped) {
      for (const fn of (n.listeners[ev.type] || []).slice()) fn.call(n, ev);
      n = n.parentNode || (n === this.ownerDocument.documentElement ? this.ownerDocument : null);
    }
    return true;
  }
  click() { if (!this.disabled) this.dispatchEvent(makeEvent("click")); }
  focus() { this.ownerDocument.activeElement = this; }
  blur() {}
  select() {}
  setSelectionRange() {}
  scrollIntoView() {}
}

function makeEvent(type, extra) {
  const ev = Object.assign({ type, _stopped: false, defaultPrevented: false }, extra || {});
  ev.stopPropagation = () => { ev._stopped = true; };
  ev.preventDefault = () => { ev.defaultPrevented = true; };
  return ev;
}

class Document {
  constructor() {
    this.nodeType = 9;
    this.listeners = {};
    this.documentElement = new Element(this, "html");
    this.body = new Element(this, "body");
    this.documentElement.appendChild(this.body);
    this.readyState = "complete";
    this.activeElement = null;
    this._focus = true;
  }
  createElement(t) { return new Element(this, t); }
  createTextNode(t) { return new Text(t); }
  getElementById(id) { return this.documentElement.querySelector("#" + id); }
  querySelector(s) { return this.documentElement.querySelector(s); }
  querySelectorAll(s) { return this.documentElement.querySelectorAll(s); }
  // A listener added with capture (true, or { capture: true }) runs before the ones that are
  // not, as in a browser, where it sees the event on its way down to the target.
  addEventListener(type, fn, capture) {
    const own = capture === true || !!(capture && capture.capture);
    const map = own ? (this.captureListeners = this.captureListeners || {}) : this.listeners;
    (map[type] = map[type] || []).push(fn);
  }
  removeEventListener() {}
  hasFocus() { return this._focus; }
  dispatchEvent(ev) {
    for (const fn of ((this.captureListeners || {})[ev.type] || []).slice()) fn(ev);
    for (const fn of (this.listeners[ev.type] || []).slice()) fn(ev);
  }
}

// The static markup of index.html, as elements with ids.
function buildPage(doc) {
  const el = (tag, id, parent, cls) => {
    const e = doc.createElement(tag);
    if (id) e.id = id;
    if (cls) e.className = cls;
    (parent || doc.body).appendChild(e);
    return e;
  };
  const app = el("div", "app");
  const sidebar = el("aside", "sidebar", app);
  const top = el("div", null, sidebar, "sidebar-top");
  el("div", "brand", top);
  el("button", "newChatBtn", top);
  el("div", "convList", sidebar);
  const foot = el("div", "sidebarFooter", sidebar);
  el("button", "themeBtn", foot);
  const sw = el("div", "statusWrap", foot);
  el("span", "statusDot", sw);
  el("span", "statusText", sw);
  el("button", "settingsBtn", foot);
  const main = el("main", "main", app);
  const topbar = el("header", "topbar", main);
  el("select", "modelSelect", topbar);
  el("span", "serverLabel", topbar);
  el("div", "messages", main, "hidden");
  const empty = el("div", "emptyState", main);
  const card = el("div", null, empty, "empty-card");
  el("p", "emptyHint", card);
  el("button", "emptySettingsBtn", card);
  const wrap = el("div", "composerWrap", main);
  const composer = el("div", "composer", wrap);
  el("textarea", "input", composer);
  el("button", "sendBtn", composer);
  el("button", "stopBtn", composer, "hidden");
  el("button", "interruptBtn", composer, "hidden");
  const ov = el("div", "settingsOverlay", null, "hidden");
  const sc = el("div", "settingsCard", ov);
  el("input", "setServerUrl", sc);
  el("button", "detectBtn", sc);
  el("button", "connectBtn", sc);
  el("textarea", "setSystem", sc);
  el("span", "tempVal", sc);
  el("input", "setTemp", sc);
  el("input", "setCtx", sc);
  el("input", "setMaxTokens", sc);
  el("input", "setCompress", sc);
  const done = el("div", null, sc, "btnrow end");
  el("button", "settingsDone", done);
}

class FakeStorage {
  constructor(init, quotaChars) { this.m = new Map(Object.entries(init || {})); this.quota = quotaChars || Infinity; }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) {
    v = String(v);
    let total = 0;
    for (const [kk, vv] of this.m) if (kk !== k) total += kk.length + vv.length;
    if (total + k.length + v.length > this.quota) {
      const e = new Error("QuotaExceededError");
      e.name = "QuotaExceededError";
      throw e;
    }
    this.m.set(k, v);
  }
  removeItem(k) { this.m.delete(k); }
  dump() { return Object.fromEntries(this.m); }
}

module.exports = { Document, Element, FakeStorage, buildPage, makeEvent };
