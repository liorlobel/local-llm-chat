"use strict";
// platform.js: the page's one answer to "which computer is this" (window.Platform). Only darwin
// changes anything; the win32 and linux answers are pinned literally here, because the Windows
// build must stay exactly as it was. Nothing here needs a Mac: the name comes from a fake api.platform,
// either in a vm sandbox (as the page gets it) or through require with a fake global window.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { Document } = require("./helpers/fakedom");
const { load } = require("./helpers/page");

const FILE = path.join(__dirname, "..", "platform.js");
const SRC = fs.readFileSync(FILE, "utf8");

const CMD = String.fromCharCode(0x2318);
const OPT = String.fromCharCode(0x2325);
const SHIFT = String.fromCharCode(0x21e7);
const CTRL = String.fromCharCode(0x2303);

// The file as the page runs it: one classic script in a context whose window is its global object.
// api: what the preload exposes (undefined = no window.api at all). doc: the page's document.
function inPage(api, doc) {
  const sandbox = {};
  if (api !== undefined) sandbox.api = api;
  if (doc) sandbox.document = doc;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: "platform.js" });
  return sandbox.window.Platform;
}

// The file as Node loads it, with a fake global window (undefined = none, as in Node itself).
function required(win) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const before = globalThis.window;
  const resolved = require.resolve(FILE);
  try {
    if (win === undefined) delete globalThis.window; else globalThis.window = win;
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    delete require.cache[resolved];
    if (had) globalThis.window = before; else delete globalThis.window;
  }
}

// All 16 combinations of the four modifier flags, as key events.
const COMBOS = [];
for (let i = 0; i < 16; i++) COMBOS.push({ ctrlKey: !!(i & 1), metaKey: !!(i & 2), altKey: !!(i & 4), shiftKey: !!(i & 8), key: "k" });

// ---------------- the name ----------------

test("the file is plain ASCII: the Mac key symbols are built from code points", () => {
  const bad = [...fs.readFileSync(FILE)].filter((b) => b > 127).length;
  assert.equal(bad, 0);
});

test("the name is api.platform, and win32 when the page has no api or no platform", () => {
  assert.equal(inPage({ platform: "darwin" }).name, "darwin");
  assert.equal(inPage({ platform: "linux" }).name, "linux");
  assert.equal(inPage({ platform: "win32" }).name, "win32");
  assert.equal(inPage(undefined).name, "win32");
  assert.equal(inPage({}).name, "win32");
  assert.equal(inPage({ platform: "" }).name, "win32");
  assert.equal(inPage({ platform: 7 }).name, "win32");
  assert.equal(inPage(null).name, "win32");
});

test("window.Platform is the object, and Node's require gives the same answers", () => {
  const P = inPage({ platform: "darwin" });
  assert.equal(typeof P.set, "function");
  assert.equal(P.isMac, true);
  assert.equal(required({ api: { platform: "darwin" } }).name, "darwin");
  assert.equal(required({ api: { platform: "darwin" } }).isMac, true);
  assert.equal(required({ api: {} }).name, "win32");
  assert.equal(required({}).name, "win32");
  // Plain Node has no window at all.
  assert.equal(required(undefined).name, "win32");
  assert.equal(required(undefined).isMac, false);
});

test("requiring it in Node does not leave anything on the global object", () => {
  required(undefined);
  assert.equal("Platform" in globalThis, false);
  assert.equal("window" in globalThis, false);
});

test("set() changes name and isMac for everyone holding the object; no name is win32", () => {
  const P = inPage({ platform: "win32" });
  assert.equal(P.isMac, false);
  P.set("darwin");
  assert.equal(P.name, "darwin");
  assert.equal(P.isMac, true);
  P.set("linux");
  assert.equal(P.name, "linux");
  assert.equal(P.isMac, false);
  P.set();
  assert.equal(P.name, "win32");
  P.set("");
  assert.equal(P.name, "win32");
  P.set(null);
  assert.equal(P.name, "win32");
});

test("<html> carries data-platform from the start, and set() and apply() keep it right", () => {
  const doc = new Document();
  const P = inPage({ platform: "darwin" }, doc);
  assert.equal(doc.documentElement.getAttribute("data-platform"), "darwin");
  P.set("win32");
  assert.equal(doc.documentElement.getAttribute("data-platform"), "win32");
  const none = new Document();
  assert.equal(inPage({}, none).name, "win32");
  assert.equal(none.documentElement.getAttribute("data-platform"), "win32");
  const again = new Document();
  const Q = inPage({ platform: "linux" }, again);
  again.documentElement.removeAttribute("data-platform");
  Q.apply(again);
  assert.equal(again.documentElement.getAttribute("data-platform"), "linux");
});

// ---------------- primary() ----------------

for (const name of ["win32", "linux"]) {
  test("primary() on " + name + " is exactly Ctrl or Meta, for all 16 modifier combinations", () => {
    const P = inPage({ platform: name });
    for (const e of COMBOS) assert.deepEqual(P.primary(e), e.ctrlKey || e.metaKey, JSON.stringify(e));
    assert.equal(P.primary({ ctrlKey: true }), true);
    assert.equal(P.primary({ metaKey: true }), true);
    assert.equal(P.primary({}), false);
  });
}

test("primary() with no platform name behaves as on win32", () => {
  const P = inPage(undefined);
  for (const e of COMBOS) assert.deepEqual(P.primary(e), e.ctrlKey || e.metaKey);
});

test("primary() on darwin is Command without Control, whatever Option and Shift do", () => {
  const P = inPage({ platform: "darwin" });
  for (const e of COMBOS) assert.deepEqual(P.primary(e), e.metaKey && !e.ctrlKey, JSON.stringify(e));
  assert.equal(P.primary({ metaKey: true }), true);
  assert.equal(P.primary({ ctrlKey: true }), false);
  assert.equal(P.primary({ ctrlKey: true, metaKey: true }), false);
  assert.equal(P.primary({}), false);
});

test("primary() follows set() and gives false for no event at all", () => {
  const P = inPage({ platform: "win32" });
  assert.equal(P.primary({ ctrlKey: true }), true);
  P.set("darwin");
  assert.equal(P.primary({ ctrlKey: true }), false);
  assert.equal(P.primary({ metaKey: true }), true);
  P.set("win32");
  assert.equal(P.primary({ ctrlKey: true }), true);
  assert.equal(P.primary(undefined), false);
  assert.equal(P.primary(null), false);
});

// ---------------- shortcut() ----------------

const LABELS = ["Ctrl+K", "Ctrl+Shift+K", "Ctrl", "Ctrl+Alt+Space", "Ctrl+Enter", "Ctrl++", "Control+Space", "Press Ctrl+K to search", "F5", ""];

for (const name of ["win32", "linux"]) {
  test("shortcut() on " + name + " gives every label back unchanged", () => {
    const P = inPage({ platform: name });
    for (const s of LABELS) assert.equal(P.shortcut(s), s);
    assert.equal(P.shortcut("Ctrl+K"), "Ctrl+K");
    assert.equal(P.shortcut(undefined), "");
    assert.equal(P.shortcut(null), "");
    assert.equal(P.shortcut(5), "5");
  });
}

test("shortcut() on darwin writes the Mac form: control, option, shift, command, then the key", () => {
  const P = inPage({ platform: "darwin" });
  assert.equal(P.shortcut("Ctrl+K"), CMD + "K");
  assert.equal(P.shortcut("Ctrl+Shift+K"), SHIFT + CMD + "K");
  assert.equal(P.shortcut("Ctrl+Alt+K"), OPT + CMD + "K");
  assert.equal(P.shortcut("Control+Alt+Shift+Ctrl+K"), CTRL + OPT + SHIFT + CMD + "K");
  assert.equal(P.shortcut("Shift+Ctrl+K"), SHIFT + CMD + "K");
  assert.equal(P.shortcut("Control+Space"), CTRL + "Space");
  assert.equal(P.shortcut("CmdOrCtrl+N"), CMD + "N");
  assert.equal(P.shortcut("Cmd+Enter"), CMD + "Enter");
  assert.equal(P.shortcut("Ctrl+Enter"), CMD + "Enter");
  assert.equal(P.shortcut("Ctrl+k"), CMD + "K");
  assert.equal(P.shortcut("Ctrl + K"), CMD + "K");
  assert.equal(P.shortcut("Ctrl+0"), CMD + "0");
  assert.equal(P.shortcut("Ctrl+-"), CMD + "-");
  assert.equal(P.shortcut("Ctrl++"), CMD + "+");
  assert.equal(P.shortcut("Ctrl+Shift++"), SHIFT + CMD + "+");
  assert.equal(P.shortcut("Ctrl+F5"), CMD + "F5");
});

test("shortcut() on darwin: Ctrl+Shift+K has the command and shift symbols and no word Ctrl", () => {
  const P = inPage({ platform: "darwin" });
  const s = P.shortcut("Ctrl+Shift+K");
  assert.ok(s.includes(CMD));
  assert.ok(s.includes(SHIFT));
  assert.ok(!/ctrl/i.test(s));
  assert.ok([...s].every((c) => c.charCodeAt(0) < 128 || [CMD, SHIFT, OPT, CTRL].includes(c)));
});

test("shortcut() on darwin: a modifier alone is a word, and a bare Ctrl is Control", () => {
  const P = inPage({ platform: "darwin" });
  assert.equal(P.shortcut("Ctrl"), "Control");
  assert.equal(P.shortcut("ctrl"), "Control");
  assert.equal(P.shortcut("Control"), "Control");
  assert.equal(P.shortcut("Alt"), "Option");
  assert.equal(P.shortcut("Option"), "Option");
  assert.equal(P.shortcut("Shift"), "Shift");
  assert.equal(P.shortcut("Cmd"), "Command");
  assert.equal(P.shortcut("Meta"), "Command");
  // No key at the end: the modifiers alone, as symbols.
  assert.equal(P.shortcut("Ctrl+Alt"), OPT + CMD);
});

test("shortcut() on darwin leaves what is not a shortcut alone", () => {
  const P = inPage({ platform: "darwin" });
  for (const s of ["Press Ctrl+K to search", "F5", "k", "", "Ctrl+", "+", "Ctrl+Foo+K", "constructor", "Ctrl+constructor+K"]) {
    assert.equal(P.shortcut(s), s, JSON.stringify(s));
  }
  assert.equal(P.shortcut(undefined), "");
  assert.equal(P.shortcut(null), "");
  assert.equal(P.shortcut(5), "5");
});

test("shortcut() follows set()", () => {
  const P = inPage({ platform: "win32" });
  assert.equal(P.shortcut("Ctrl+K"), "Ctrl+K");
  P.set("darwin");
  assert.equal(P.shortcut("Ctrl+K"), CMD + "K");
  P.set("linux");
  assert.equal(P.shortcut("Ctrl+K"), "Ctrl+K");
});

// ---------------- host() and word() ----------------

test("host() is PC everywhere but on a Mac", () => {
  const P = inPage({ platform: "win32" });
  assert.equal(P.host(), "PC");
  P.set("linux");
  assert.equal(P.host(), "PC");
  P.set("darwin");
  assert.equal(P.host(), "Mac");
  assert.equal(inPage(undefined).host(), "PC");
});

test("word() gives the Windows text everywhere but on a Mac, which has its own words", () => {
  const P = inPage({ platform: "win32" });
  const keys = ["settings", "quit", "startup", "tray", "systemTray", "folder"];
  const win = { settings: "Settings", quit: "Quit", startup: "Start with Windows", tray: "tray", systemTray: "system tray", folder: "File Explorer" };
  const mac = { settings: "Settings", quit: "Quit", startup: "Open at login", tray: "menu bar", systemTray: "menu bar", folder: "Finder" };
  for (const k of keys) assert.equal(P.word(k), win[k], k);
  P.set("linux");
  for (const k of keys) assert.equal(P.word(k), win[k], k);
  P.set("darwin");
  for (const k of keys) assert.equal(P.word(k), mac[k], k);
});

test("word() of a key it does not have comes back as asked, and never from the object's prototype", () => {
  const P = inPage({ platform: "darwin" });
  assert.equal(P.word("nothing"), "nothing");
  assert.equal(P.word("constructor"), "constructor");
  assert.equal(P.word("toString"), "toString");
  assert.equal(P.word(undefined), "undefined");
  P.set("win32");
  assert.equal(P.word("nothing"), "nothing");
  assert.equal(P.word("constructor"), "constructor");
});

// ---------------- apply() ----------------

// A page with a labelled button, a button that mentions the same keys without data-shortcut, and a
// button with a child element: what index.html's static labels look like.
function labelled() {
  const doc = new Document();
  const make = (tag, props) => {
    const el = doc.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) if (k === "title") el.title = v; else el.setAttribute(k, v);
    doc.body.appendChild(el);
    return el;
  };
  const search = make("button", { "data-shortcut": "Ctrl+K", title: "Search chats (Ctrl+K)" });
  search.appendChild("Search (Ctrl+K)");
  const plain = make("button", { title: "Search chats (Ctrl+K)" });
  plain.appendChild("Press Ctrl+K");
  const find = make("button", { "data-shortcut": "Ctrl+Shift+F" });
  find.appendChild("Find ");
  const hint = doc.createElement("span");
  hint.appendChild("Ctrl+Shift+F");
  find.appendChild(hint);
  find.appendChild(" in this chat (Ctrl+Shift+F)");
  const empty = make("button", { "data-shortcut": "Ctrl+N" });
  empty.title = "";
  return { doc, search, plain, find, hint, empty };
}

const snapshot = (p) => JSON.stringify([p.search.title, p.search.textContent, p.plain.title, p.plain.textContent, p.find.title, p.find.textContent, p.empty.title, p.empty.textContent]);

for (const name of ["win32", "linux"]) {
  test("apply() on " + name + " leaves every text and title untouched", () => {
    const p = labelled();
    const before = snapshot(p);
    const P = inPage({ platform: name }, p.doc);
    P.apply(p.doc);
    P.apply();
    assert.equal(snapshot(p), before);
    assert.equal(p.search.title, "Search chats (Ctrl+K)");
    assert.equal(p.search.textContent, "Search (Ctrl+K)");
    assert.equal(p.doc.documentElement.getAttribute("data-platform"), name);
  });
}

test("apply() on darwin relabels the elements that carry data-shortcut, in title and own text only", () => {
  const p = labelled();
  const P = inPage({ platform: "darwin" }, p.doc);
  P.apply(p.doc);
  assert.equal(p.search.title, "Search chats (" + CMD + "K)");
  assert.equal(p.search.textContent, "Search (" + CMD + "K)");
  // No data-shortcut: not touched, even though it says the same keys.
  assert.equal(p.plain.title, "Search chats (Ctrl+K)");
  assert.equal(p.plain.textContent, "Press Ctrl+K");
  // Own text nodes change; the child element is left to its own data-shortcut (it has none).
  assert.equal(p.find.textContent, "Find Ctrl+Shift+F in this chat (" + SHIFT + CMD + "F)");
  assert.equal(p.hint.textContent, "Ctrl+Shift+F");
  assert.equal(p.empty.title, "");
  assert.equal(p.doc.documentElement.getAttribute("data-platform"), "darwin");
});

test("apply() twice, or on the document by default, gives the same labels", () => {
  const p = labelled();
  const P = inPage({ platform: "darwin" }, p.doc);
  P.apply();
  const once = snapshot(p);
  P.apply(p.doc);
  P.apply();
  assert.equal(snapshot(p), once);
  assert.equal(p.search.title, "Search chats (" + CMD + "K)");
});

test("apply() of one part of the page leaves the rest alone", () => {
  const p = labelled();
  const part = p.doc.createElement("div");
  const inner = p.doc.createElement("button");
  inner.setAttribute("data-shortcut", "Ctrl+K");
  inner.title = "Ctrl+K";
  part.appendChild(inner);
  p.doc.body.appendChild(part);
  const P = inPage({ platform: "darwin" }, p.doc);
  P.apply(part);
  assert.equal(inner.title, CMD + "K");
  assert.equal(p.search.title, "Search chats (Ctrl+K)");
});

test("apply() on darwin leaves an element whose shortcut it cannot write, and works with no page at all", () => {
  const p = labelled();
  p.search.setAttribute("data-shortcut", "Search");
  const P = inPage({ platform: "darwin" }, p.doc);
  P.apply(p.doc);
  assert.equal(p.search.title, "Search chats (Ctrl+K)");
  assert.equal(p.search.textContent, "Search (Ctrl+K)");
  const bare = inPage({ platform: "darwin" });
  assert.doesNotThrow(() => bare.apply());
  assert.doesNotThrow(() => bare.apply({}));
  assert.doesNotThrow(() => required(undefined).apply());
});

// ---------------- in the loaded page ----------------

test("evaluated inside an already loaded page it keeps the Windows answers until set() says darwin", { timeout: 15000 }, async () => {
  const h = await load();
  assert.equal(h.run("typeof window.Platform"), "undefined");
  h.run(SRC);
  // The page's fake api has no platform: win32, and the data-platform attribute says so.
  assert.equal(h.run("window.Platform.name"), "win32");
  assert.equal(h.run("window.Platform.host()"), "PC");
  assert.equal(h.run("window.Platform.shortcut('Ctrl+K')"), "Ctrl+K");
  assert.equal(h.doc.documentElement.getAttribute("data-platform"), "win32");
  h.run("window.Platform.set('darwin')");
  assert.equal(h.run("window.Platform.isMac"), true);
  assert.equal(h.run("window.Platform.shortcut('Ctrl+K')"), CMD + "K");
  assert.equal(h.doc.documentElement.getAttribute("data-platform"), "darwin");
});
