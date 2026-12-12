"use strict";
// The parts of this batch that live in the main process: the text size (zoom.js and its keys and
// menu items), the key combination that brings the window up (hotkey.js and its IPC), and the
// web page offered in the Export dialog.

const test = require("node:test");
const { pcTest } = require("./helpers/fake-platform");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const zoom = require("../zoom");
const { createHotkey, cleanAccelerator, NOT_ONE, TAKEN } = require("../hotkey");
const { loadMain } = require("./helpers/electron-stub");

async function start(opts) {
  delete require.cache[require.resolve("../main.js")];
  const main = loadMain(opts);
  await main.ready;
  return main;
}
const stateFile = (main) => path.join(main.paths.userData, "window-state.json");
const key = (k, extra) => Object.assign({ type: "keyDown", key: k, control: true, alt: false, meta: false, shift: false }, extra);
const press = (main, input) => {
  const ev = { prevented: false, preventDefault() { this.prevented = true; } };
  main.emitWebContents("before-input-event", ev, input);
  return ev.prevented;
};

// ---------------- zoom.js ----------------

test("the text size is a number from 50 % to 200 %, in tenths; anything else is 100 %", () => {
  assert.equal(zoom.clamp(1), 1);
  assert.equal(zoom.clamp(0.2), 0.5);
  assert.equal(zoom.clamp(5), 2);
  assert.equal(zoom.clamp(1.04), 1);
  assert.equal(zoom.clamp("1.3"), 1.3);
  for (const bad of [NaN, Infinity, undefined, null, {}, "big", "", "  ", true, []]) assert.equal(zoom.clamp(bad), 1, String(bad));
});

test("bigger and smaller go in steps of 10 % without drifting, stop at the ends, and 0 goes back to 100 %", () => {
  let f = 1;
  for (let i = 0; i < 10; i++) f = zoom.next(f, 1);
  assert.equal(f, 2, "ten steps up from 100 % is exactly 200 %");
  assert.equal(zoom.next(f, 1), 2, "and no further");
  for (let i = 0; i < 20; i++) f = zoom.next(f, -1);
  assert.equal(f, 0.5, "the way down stops at 50 %");
  assert.equal(zoom.next(f, 0), 1);
  assert.equal(zoom.next(1, -1), 0.9);
  assert.equal(zoom.next("junk", 1), 1.1, "a damaged value is 100 % before the step");
});

pcTest("Ctrl and plus, minus or 0 ask for a size; no other key does", () => {
  assert.equal(zoom.direction(key("=")), 1);
  assert.equal(zoom.direction(key("+", { shift: true })), 1, "the plus sign is Shift and = on most keyboards");
  assert.equal(zoom.direction(key("-")), -1);
  assert.equal(zoom.direction(key("_", { shift: true })), -1);
  assert.equal(zoom.direction(key("0")), 0);
  assert.equal(zoom.direction(key("=", { control: false, meta: true })), 1, "the Command key does the same on a Mac");
  assert.equal(zoom.direction(key("=", { control: false })), null, "without Ctrl it is a letter being typed");
  assert.equal(zoom.direction(key("=", { alt: true })), null, "AltGr + a key types a character on some layouts");
  assert.equal(zoom.direction(key("=", { type: "keyUp" })), null);
  assert.equal(zoom.direction(key("k")), null);
  assert.equal(zoom.direction(null), null);
});

// ---------------- the text size in the app ----------------

pcTest("Ctrl+= and Ctrl+- change the page's size, the key is taken from the page, and the size is kept", async () => {
  const main = await start({});
  assert.equal(press(main, key("=")), true, "the page does not also get the key");
  assert.deepEqual(main.zoomCalls, [1.1]);
  press(main, key("="));
  press(main, key("-"));
  assert.deepEqual(main.zoomCalls, [1.1, 1.2, 1.1]);
  assert.equal(JSON.parse(fs.readFileSync(stateFile(main), "utf8")).zoom, 1.1);
  assert.equal(press(main, key("k")), false, "other keys are the page's");
  assert.equal(main.zoomCalls.length, 3);
  press(main, key("0"));
  assert.equal(main.zoomCalls[3], 1);
  assert.equal("zoom" in JSON.parse(fs.readFileSync(stateFile(main), "utf8")), false, "at 100 % the file is what it always was");
});

test("the size that was kept is given back when the page has loaded, and is not applied at 100 %", async () => {
  const kept = await start({ windowState: { x: 10, y: 10, width: 1000, height: 700, zoom: 1.3 } });
  assert.deepEqual(kept.zoomCalls, [], "nothing before the page is there");
  kept.emitWebContents("did-finish-load");
  assert.deepEqual(kept.zoomCalls, [1.3]);
  const plain = await start({});
  plain.emitWebContents("did-finish-load");
  assert.deepEqual(plain.zoomCalls, []);
  const bad = await start({ windowState: { x: 10, y: 10, width: 1000, height: 700, zoom: "huge" } });
  bad.emitWebContents("did-finish-load");
  assert.deepEqual(bad.zoomCalls, [], "a damaged value is 100 %");
});

pcTest("View has Find in Chat and the three text-size commands, and they work as the keys do", async () => {
  const main = await start({});
  const view = main.menuTemplate().find((m) => m.label === "&View").submenu;
  const item = (label) => view.find((i) => i.label === label);
  const before = main.sent.length;
  item("Find in Chat").click();
  assert.deepEqual(main.sent.slice(before), [{ channel: "ui:event", data: { cmd: "find" } }]);
  assert.equal(item("Find in Chat").accelerator, "CmdOrCtrl+F");
  item("Bigger Text").click();
  item("Bigger Text").click();
  item("Smaller Text").click();
  assert.deepEqual(main.zoomCalls, [1.1, 1.2, 1.1]);
  item("Normal Text Size").click();
  assert.equal(main.zoomCalls[3], 1);
  for (const label of ["Bigger Text", "Smaller Text", "Normal Text Size"]) {
    assert.equal(item(label).registerAccelerator, false, label + ": the key is read by the window, so the menu must not take it a second time");
  }
});

// ---------------- hotkey.js ----------------

pcTest("a key combination is written the way Electron names it, and needs the Windows key or two of Ctrl, Alt and Shift", () => {
  const good = [
    ["ctrl+alt+space", "Ctrl+Alt+Space"], ["Alt+Ctrl+K", "Ctrl+Alt+K"], ["  Ctrl + Shift + 7 ", "Ctrl+Shift+7"],
    ["win+space", "Super+Space"], ["Ctrl+Shift+Plus", "Ctrl+Shift+Plus"], ["Ctrl+Shift+=", "Ctrl+Shift+="], ["Ctrl+Alt+f12", "Ctrl+Alt+F12"], ["Alt+Shift+Tab", "Alt+Shift+Tab"], ["Super+L", "Super+L"],
    ["Ctrl+Alt+F24", "Ctrl+Alt+F24"], ["Ctrl+Alt+PgUp", "Ctrl+Alt+PageUp"], ["Ctrl+Alt+ArrowLeft", "Ctrl+Alt+Left"],
    ["Alt+Shift+Ctrl+Super+Q", "Ctrl+Alt+Shift+Super+Q"],
  ];
  for (const [given, want] of good) assert.equal(cleanAccelerator(given), want, given);
  assert.equal(cleanAccelerator(""), "");
  assert.equal(cleanAccelerator("   "), "");
  const bad = ["K", "Shift+K", "Ctrl+", "+K", "Ctrl+Ctrl+K", "Ctrl+Foo", "Ctrl+Alt+F25", "Ctrl+Alt+F0", "Ctrl+K+L", "Ctrl+ä", "Ctrl+Alt", null, undefined, 5, {},
    // one modifier would take a key such as Ctrl+C or Alt+F4 away from every other program
    "Ctrl+C", "Ctrl+V", "Ctrl+Tab", "Alt+Space", "Alt+F4", "Ctrl+F9", "Ctrl+Plus", "Ctrl+=",
    // names that every object has are not modifiers
    "constructor+K", "ctrl+constructor+K", "__proto__+Alt+K", "ctrl+toString+k", "hasOwnProperty+Ctrl+K"];
  for (const given of bad) assert.equal(cleanAccelerator(given), null, String(given));
});

function fakeShortcuts(taken) {
  const held = new Map();
  return {
    held,
    register: (acc, fn) => { if ((taken || []).includes(acc)) return false; held.set(acc, fn); return true; },
    unregister: (acc) => { held.delete(acc); },
  };
}
function memoryFs(initial) {
  const files = new Map(initial ? Object.entries(initial) : []);
  return {
    files,
    readFileSync: (f) => { if (!files.has(f)) throw new Error("ENOENT"); return files.get(f); },
    writeFileSync: (f, t) => { files.set(f, String(t)); },
  };
}

test("a combination saved by an earlier version that is not allowed now (one modifier) is not held, and the file is left as it is", () => {
  const gs = fakeShortcuts();
  const io = memoryFs({ "h.json": JSON.stringify({ accelerator: "Ctrl+K" }) });
  const hk = createHotkey({ globalShortcut: gs, file: "h.json", onPress() {}, fs: io });
  assert.deepEqual(hk.start(), { accelerator: "", registered: false, error: "" });
  assert.deepEqual([...gs.held.keys()], [], "Ctrl+K is not taken from every program");
  assert.deepEqual(JSON.parse(io.files.get("h.json")), { accelerator: "Ctrl+K" });
  const ok = createHotkey({ globalShortcut: fakeShortcuts(), file: "h.json", onPress() {}, fs: memoryFs({ "h.json": JSON.stringify({ accelerator: "Ctrl+Shift+K" }) }) });
  assert.equal(ok.start().accelerator, "Ctrl+Shift+K", "two modifiers are fine");
});

pcTest("a combination that is set is held, kept in the file, and a press brings the window up", () => {
  const gs = fakeShortcuts();
  const io = memoryFs();
  let pressed = 0;
  const hk = createHotkey({ globalShortcut: gs, file: "h.json", onPress: () => { pressed++; }, fs: io });
  assert.deepEqual(hk.start(), { accelerator: "", registered: false, error: "" }, "off until one is set");
  const r = hk.set("alt+ctrl+space");
  assert.deepEqual(r, { ok: true, accelerator: "Ctrl+Alt+Space", registered: true, error: "" });
  assert.deepEqual(JSON.parse(io.files.get("h.json")), { accelerator: "Ctrl+Alt+Space" });
  gs.held.get("Ctrl+Alt+Space")();
  assert.equal(pressed, 1);
  // The next start holds it again.
  const again = createHotkey({ globalShortcut: fakeShortcuts(), file: "h.json", onPress() {}, fs: io });
  assert.deepEqual(again.start(), { accelerator: "Ctrl+Alt+Space", registered: true, error: "" });
});

pcTest("a combination another program holds leaves the earlier one as it was, and says why", () => {
  const gs = fakeShortcuts(["Ctrl+Alt+J"]);
  const io = memoryFs();
  const hk = createHotkey({ globalShortcut: gs, file: "h.json", onPress() {}, fs: io });
  hk.start();
  hk.set("Ctrl+Alt+K");
  const r = hk.set("Ctrl+Alt+J");
  assert.equal(r.ok, false);
  assert.equal(r.error, TAKEN);
  assert.equal(r.accelerator, "Ctrl+Alt+K", "the earlier one is still the one");
  assert.deepEqual([...gs.held.keys()], ["Ctrl+Alt+K"], "and is still held");
  assert.deepEqual(JSON.parse(io.files.get("h.json")), { accelerator: "Ctrl+Alt+K" });
  const bad = hk.set("K");
  assert.deepEqual([bad.ok, bad.error, bad.accelerator], [false, NOT_ONE, "Ctrl+Alt+K"]);
});

pcTest("a saved combination that is taken at start stays saved, says so, and is tried again by the next set", () => {
  const gs = fakeShortcuts(["Ctrl+Alt+K"]);
  const io = memoryFs({ "h.json": JSON.stringify({ accelerator: "Ctrl+Alt+K" }) });
  const hk = createHotkey({ globalShortcut: gs, file: "h.json", onPress() {}, fs: io });
  assert.deepEqual(hk.start(), { accelerator: "Ctrl+Alt+K", registered: false, error: TAKEN });
  gs.register = (acc, fn) => { gs.held.set(acc, fn); return true; }; // the other program let go
  assert.equal(hk.set("Ctrl+Alt+K").registered, true);
});

pcTest("an empty combination turns it off, a damaged file is no combination, and without Electron's module nothing is held", () => {
  const gs = fakeShortcuts();
  const io = memoryFs({ "h.json": "{not json" });
  const hk = createHotkey({ globalShortcut: gs, file: "h.json", onPress() {}, fs: io });
  assert.equal(hk.start().accelerator, "");
  hk.set("Ctrl+Alt+K");
  assert.deepEqual(hk.set(""), { ok: true, accelerator: "", registered: false, error: "" });
  assert.equal(gs.held.size, 0);
  assert.deepEqual(JSON.parse(io.files.get("h.json")), { accelerator: "" });
  const none = createHotkey({ globalShortcut: undefined, file: "h.json", onPress() {}, fs: io });
  none.start();
  assert.equal(none.set("Ctrl+Alt+K").ok, false);
  hk.set("Ctrl+Alt+K");
  hk.dispose();
  assert.equal(gs.held.size, 0, "let go at quit");
});

test("a press whose handler throws does not throw into the app", () => {
  const gs = fakeShortcuts();
  const hk = createHotkey({ globalShortcut: gs, file: "h.json", onPress: () => { throw new Error("window gone"); }, fs: memoryFs() });
  hk.start();
  hk.set("Ctrl+Alt+K");
  assert.doesNotThrow(() => gs.held.get("Ctrl+Alt+K")());
});

// ---------------- the combination, in the app ----------------

pcTest("the page can read and set the combination; a press shows the window and puts the cursor in the message box", async () => {
  const main = await start({});
  assert.deepEqual(await main.invoke("hotkey:get"), { accelerator: "", registered: false, error: "" });
  const r = await main.invoke("hotkey:set", "ctrl+alt+space");
  assert.equal(r.ok, true);
  assert.deepEqual([...main.shortcuts.keys()], ["Ctrl+Alt+Space"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(main.paths.userData, "hotkey.json"), "utf8")), { accelerator: "Ctrl+Alt+Space" });
  main.window().hide();
  main.window().minimized = true;
  const before = main.sent.length;
  main.shortcuts.get("Ctrl+Alt+Space")();
  assert.equal(main.window().isVisible(), true);
  assert.equal(main.window().minimized, false);
  assert.ok(main.window().focused >= 1);
  assert.deepEqual(main.sent.slice(before), [{ channel: "ui:event", data: { cmd: "focusInput" } }]);
});

test("a saved combination is held at start, and let go when the app quits", async () => {
  const held = await start({ hotkeyJson: { accelerator: "Ctrl+Alt+H" } });
  assert.deepEqual([...held.shortcuts.keys()], ["Ctrl+Alt+H"]);
  assert.deepEqual(await held.invoke("hotkey:get"), { accelerator: "Ctrl+Alt+H", registered: true, error: "" });
  held.quit();
  assert.equal(held.shortcuts.size, 0, "gone with the quit");
});

pcTest("a combination that another program holds is refused with the reason", async () => {
  const main = await start({ takenShortcuts: ["Ctrl+Alt+Space"] });
  const r = await main.invoke("hotkey:set", "Ctrl+Alt+Space");
  assert.deepEqual([r.ok, r.error, r.accelerator], [false, TAKEN, ""]);
  assert.equal(main.shortcuts.size, 0);
});

// ---------------- Export: a web page next to Markdown ----------------

test("the Export dialog offers a web page when the page sends one, and writes what the file name says", async () => {
  const main = await start({});
  const dir = path.join(main.paths.home, "out");
  fs.mkdirSync(dir);
  const payload = { defaultName: "chat.md", content: "# md\n", html: "<!DOCTYPE html><p>page</p>" };

  main.saveDialog.answer = { canceled: true };
  await main.invoke("export:chat", payload);
  const asked = main.saveDialog.calls[main.saveDialog.calls.length - 1];
  assert.deepEqual(asked.filters, [{ name: "Markdown", extensions: ["md"] }, { name: "Web page", extensions: ["html"] }]);

  for (const [file, want] of [["a.html", payload.html], ["b.HTM", payload.html], ["c.md", payload.content], ["d", payload.content], ["e.txt", payload.content]]) {
    const target = path.join(dir, file);
    main.saveDialog.answer = { canceled: false, filePath: target };
    assert.deepEqual(await main.invoke("export:chat", payload), { saved: true, path: target });
    assert.equal(fs.readFileSync(target, "utf8"), want, file);
  }
  // A page that sends no web page (an older one) gets the one Markdown type, as before.
  main.saveDialog.answer = { canceled: true };
  await main.invoke("export:chat", { defaultName: "x.md", content: "x" });
  assert.deepEqual(main.saveDialog.calls[main.saveDialog.calls.length - 1].filters, [{ name: "Markdown", extensions: ["md"] }]);
  // And a web page chosen with no web page to write falls back to the text rather than writing nothing.
  const target = path.join(dir, "f.html");
  main.saveDialog.answer = { canceled: false, filePath: target };
  await main.invoke("export:chat", { defaultName: "x.md", content: "just text" });
  assert.equal(fs.readFileSync(target, "utf8"), "just text");
});
