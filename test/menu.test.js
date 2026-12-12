"use strict";
// The application menu of each system (menu.js). Windows and Linux keep the menu the app always had (pinned
// below as a literal); a Mac gets the one a Mac user expects: an application menu with About, Settings and
// Quit, Cmd+W, a Window menu, and keys that do not clash.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { buildMenuTemplate, contextMenuTemplate, REPO_URL } = require("../menu");

// A context that records what the menu items ask for.
function ctx() {
  const calls = [];
  return {
    calls,
    sendUI: (cmd) => calls.push(["ui", cmd]),
    appName: "Local LLM Chat",
    zoom: { in: () => calls.push(["zoom", 1]), out: () => calls.push(["zoom", -1]), reset: () => calls.push(["zoom", 0]) },
    openExternal: (url) => calls.push(["open", url]),
  };
}
// The template as plain data: a function is written as "fn".
const plain = (t) => JSON.parse(JSON.stringify(t, (k, v) => (typeof v === "function" ? "fn" : v)));
// Every item of a template, submenus included.
function items(t, out = []) {
  for (const it of t) {
    out.push(it);
    if (Array.isArray(it.submenu)) items(it.submenu, out);
  }
  return out;
}
const byLabel = (t, label) => items(t).find((i) => i.label === label);

const WINDOWS_MENU = [
  { label: "&File", submenu: [
    { label: "New Chat", accelerator: "CmdOrCtrl+N", click: "fn" },
    { label: "Export Chat", accelerator: "CmdOrCtrl+E", click: "fn" },
    { type: "separator" },
    { role: "quit" },
  ] },
  { label: "&Edit", submenu: [
    { role: "undo" }, { role: "redo" }, { type: "separator" },
    { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" },
  ] },
  { label: "&View", submenu: [
    { label: "Search Chats", accelerator: "CmdOrCtrl+K", click: "fn" },
    { label: "Find in Chat", accelerator: "CmdOrCtrl+F", click: "fn" },
    { type: "separator" },
    { role: "reload", accelerator: "F5" },
    { role: "toggleDevTools" },
    { role: "togglefullscreen" },
    { type: "separator" },
    { label: "Bigger Text", accelerator: "CmdOrCtrl+Plus", registerAccelerator: false, click: "fn" },
    { label: "Smaller Text", accelerator: "CmdOrCtrl+-", registerAccelerator: false, click: "fn" },
    { label: "Normal Text Size", accelerator: "CmdOrCtrl+0", registerAccelerator: false, click: "fn" },
  ] },
];

// ---------- pins: Windows and Linux ----------

test("pins win32: the menu is exactly the one the app always had", () => {
  assert.deepEqual(plain(buildMenuTemplate("win32", ctx())), WINDOWS_MENU);
});

test("pins linux: the same menu as Windows, and any system that is not a Mac", () => {
  assert.deepEqual(plain(buildMenuTemplate("linux", ctx())), WINDOWS_MENU);
  assert.deepEqual(plain(buildMenuTemplate("freebsd", ctx())), WINDOWS_MENU);
  assert.deepEqual(plain(buildMenuTemplate(undefined, ctx())), WINDOWS_MENU);
});

test("pins win32: each item asks for what it says (commands, and the text size)", () => {
  const c = ctx();
  const t = buildMenuTemplate("win32", c);
  const table = [
    ["New Chat", ["ui", "newChat"]], ["Export Chat", ["ui", "export"]],
    ["Search Chats", ["ui", "search"]], ["Find in Chat", ["ui", "find"]],
    ["Bigger Text", ["zoom", 1]], ["Smaller Text", ["zoom", -1]], ["Normal Text Size", ["zoom", 0]],
  ];
  for (const [label, expected] of table) {
    c.calls.length = 0;
    byLabel(t, label).click();
    assert.deepEqual(c.calls, [expected], label);
  }
});

test("pins win32: the text size keys are the page's, read in createWindow, and not registered by the menu", () => {
  const t = buildMenuTemplate("win32", ctx());
  for (const label of ["Bigger Text", "Smaller Text", "Normal Text Size"]) assert.equal(byLabel(t, label).registerAccelerator, false, label);
  assert.equal(items(t).find((i) => i.role === "reload").accelerator, "F5");
});

test("a template is new each time (a menu item is not shared between builds)", () => {
  const a = buildMenuTemplate("darwin", ctx());
  const b = buildMenuTemplate("darwin", ctx());
  assert.notEqual(a, b);
  assert.notEqual(a[0], b[0]);
  assert.deepEqual(plain(a), plain(b));
});

// ---------- macOS ----------

test("macOS: an application menu first (named for the app), then File, Edit, View, Window and Help", () => {
  const t = buildMenuTemplate("darwin", ctx());
  assert.equal(t[0].label, "Local LLM Chat");
  assert.deepEqual(t.slice(1, 4).map((m) => m.label), ["File", "Edit", "View"]);
  assert.deepEqual(t.slice(4).map((m) => m.role), ["windowMenu", "help"]);
  assert.equal(t.length, 6);
});

test("macOS: the application menu has About, Settings (Cmd+,), Check for Updates, Services, Hide and Quit", () => {
  const t = buildMenuTemplate("darwin", ctx());
  const app = t[0].submenu;
  assert.deepEqual(app.map((i) => i.role || i.label || i.type), [
    "about", "separator", "Settings...", "Check for Updates...", "separator",
    "services", "separator", "hide", "hideOthers", "unhide", "separator", "quit",
  ]);
  assert.equal(byLabel(t, "Settings...").accelerator, "CmdOrCtrl+,");
});

test("macOS: File has New Chat, Export Chat and Close (Cmd+W is the role's own), and Quit is only in the application menu", () => {
  const t = buildMenuTemplate("darwin", ctx());
  assert.deepEqual(t[1].submenu.map((i) => i.role || i.label || i.type), ["New Chat", "Export Chat", "separator", "close"]);
  assert.equal(items(t).filter((i) => i.role === "quit").length, 1);
  assert.ok(t[0].submenu.some((i) => i.role === "quit"));
});

test("macOS: Edit has the Mac's own items (paste and match style, delete, substitutions, speech)", () => {
  const edit = buildMenuTemplate("darwin", ctx())[2].submenu;
  const roles = edit.map((i) => i.role).filter(Boolean);
  for (const r of ["undo", "redo", "cut", "copy", "paste", "pasteAndMatchStyle", "delete", "selectAll"]) assert.ok(roles.includes(r), r);
  const subs = edit.find((i) => i.label === "Substitutions").submenu.map((i) => i.role);
  assert.deepEqual(subs, ["showSubstitutions", "toggleSmartQuotes", "toggleSmartDashes", "toggleTextReplacement"]);
  assert.deepEqual(edit.find((i) => i.label === "Speech").submenu.map((i) => i.role), ["startSpeaking", "stopSpeaking"]);
});

test("macOS: View has Search, Find, Models, reload (the role's Cmd+R, not F5), dev tools, full screen and the text size", () => {
  const view = buildMenuTemplate("darwin", ctx())[3].submenu;
  assert.deepEqual(view.map((i) => i.role || i.label || i.type), [
    "Search Chats", "Find in Chat", "Models", "separator", "reload", "toggleDevTools", "togglefullscreen", "separator",
    "Bigger Text", "Smaller Text", "Normal Text Size",
  ]);
  const reload = view.find((i) => i.role === "reload");
  assert.equal(reload.accelerator, undefined, "no F5 on a Mac: the role gives Cmd+R");
});

test("macOS: no Windows menu letters (&), no F5, and registerAccelerator is not used (a Mac supports it nowhere)", () => {
  const t = buildMenuTemplate("darwin", ctx());
  for (const it of items(t)) {
    if (it.label) assert.ok(!it.label.includes("&"), it.label);
    assert.notEqual(it.accelerator, "F5");
    assert.ok(!("registerAccelerator" in it), it.label || it.role);
  }
});

test("macOS: the keys are all different, and are the ones that are meant", () => {
  const t = buildMenuTemplate("darwin", ctx());
  const keys = items(t).map((i) => i.accelerator).filter(Boolean);
  assert.equal(new Set(keys).size, keys.length, "no key is given twice");
  assert.deepEqual(keys.slice().sort(), [
    "CmdOrCtrl+,", "CmdOrCtrl+-", "CmdOrCtrl+0", "CmdOrCtrl+E", "CmdOrCtrl+F", "CmdOrCtrl+K", "CmdOrCtrl+N", "CmdOrCtrl+Plus",
  ].sort());
});

test("macOS: each item asks for what it says", () => {
  const c = ctx();
  const t = buildMenuTemplate("darwin", c);
  const table = [
    ["Settings...", ["ui", "settings"]], ["Check for Updates...", ["ui", "checkUpdates"]],
    ["New Chat", ["ui", "newChat"]], ["Export Chat", ["ui", "export"]],
    ["Search Chats", ["ui", "search"]], ["Find in Chat", ["ui", "find"]], ["Models", ["ui", "models"]],
    ["Bigger Text", ["zoom", 1]], ["Smaller Text", ["zoom", -1]], ["Normal Text Size", ["zoom", 0]],
    ["Local LLM Chat on GitHub", ["open", REPO_URL]],
  ];
  for (const [label, expected] of table) {
    c.calls.length = 0;
    byLabel(t, label).click();
    assert.deepEqual(c.calls, [expected], label);
  }
});

test("macOS: the Help link is the project's own address (package.json), and the menu is named as given", () => {
  const pub = require("../package.json").build.publish[0];
  assert.equal(REPO_URL, "https://github.com/" + pub.owner + "/" + pub.repo);
  assert.equal(buildMenuTemplate("darwin", Object.assign(ctx(), { appName: "Another Name" }))[0].label, "Another Name");
});

test("macOS: every role is one that Electron has", (t) => {
  const file = path.join(__dirname, "..", "node_modules", "electron", "electron.d.ts");
  if (!fs.existsSync(file)) return t.skip("Electron's typings are not installed");
  const text = fs.readFileSync(file, "utf8");
  const start = text.indexOf("role?:", text.indexOf("interface MenuItemConstructorOptions"));
  const known = new Set((text.slice(start, text.indexOf(")", start)).match(/'[A-Za-z]+'/g) || []).map((s) => s.slice(1, -1)));
  assert.ok(known.size > 40, "the typings were read");
  for (const platform of ["darwin", "win32"]) {
    for (const it of items(buildMenuTemplate(platform, ctx()))) if (it.role) assert.ok(known.has(it.role), platform + ": " + it.role);
  }
});

// ---------- the right-click menu ----------

test("the right-click menu: editable text has the editing commands", () => {
  const roles = contextMenuTemplate({ isEditable: true, selectionText: "x" }, { copyText() {} }).map((i) => i.role || i.type);
  assert.deepEqual(roles, ["undo", "redo", "separator", "cut", "copy", "paste", "pasteAndMatchStyle", "selectAll"]);
});

test("the right-click menu: selected text that cannot be edited has Copy only", () => {
  assert.deepEqual(contextMenuTemplate({ selectionText: "some words" }, { copyText() {} }), [{ role: "copy" }]);
});

test("the right-click menu: a link has Copy Link, which copies its address, and never Open", () => {
  const copied = [];
  const menu = contextMenuTemplate({ linkURL: "https://example.org/a", selectionText: "a" }, { copyText: (t) => copied.push(t) });
  assert.deepEqual(menu.map((i) => i.role || i.label || i.type), ["copy", "separator", "Copy Link"]);
  menu[2].click();
  assert.deepEqual(copied, ["https://example.org/a"]);
  const only = contextMenuTemplate({ linkURL: "https://example.org/b" }, { copyText() {} });
  assert.deepEqual(only.map((i) => i.label), ["Copy Link"], "a link on its own has no separator first");
  for (const it of [...menu, ...only]) assert.ok(!/open/i.test(it.label || it.role || ""), "no Open item");
});

test("the right-click menu: nothing to offer is no menu", () => {
  assert.deepEqual(contextMenuTemplate({}, { copyText() {} }), []);
  assert.deepEqual(contextMenuTemplate(undefined, { copyText() {} }), []);
  assert.deepEqual(contextMenuTemplate({ linkURL: 5, selectionText: "" }, { copyText() {} }), []);
});
