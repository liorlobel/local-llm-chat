"use strict";
// main.js's wiring of what a Mac has, through the stand-in for Electron of test/helpers/electron-stub.js: the sleep blocker around a
// reply, a tool run and a connected phone, a shutdown that is not held back, the theme the page asks for, the right-click menu, the
// Dock, the menu bar item's template icon, the application menu per system. Each test starts main.js for a platform that is only
// simulated (opts.platform), so they run on every system, and each says what it would take away to fail: the line of main.js that
// puts the thing in place.
//
// The tests of the stand-in itself are at the end (the platform that comes back, what opts.electron and opts.extras do, the
// login item of a Mac, the slow copy of the slow-disk hook).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { loadMain } = require("./helpers/electron-stub");
const { withPlatform, platformTest } = require("./helpers/fake-platform");
const { listen, close, ollamaServer } = require("./helpers/mock-servers");
const { buildMenuTemplate } = require("../menu");
const { load } = require("./helpers/page");
const { APPROVE } = require("../loginitem");
const remoteModule = require("../remote");

const ROOT = path.join(__dirname, "..");
const REAL_PLATFORM = process.platform;
// launchers.json: a model that is listed and never started (the port is one nothing listens on).
const LAUNCHERS = { port: 18999, launchers: [{ name: "Qwen4-35B-A3B", script: "C:\\llm-test-none\\start-qwen4.ps1" }] };
const MAC_LAUNCHERS = { port: 18999, launchers: [{ name: "Qwen4-35B-A3B", script: path.join(os.tmpdir(), "llm-test-none", "start-qwen4.sh") }] };

// The data folder is decided by the platform and not by this variable.
delete process.env.LLMCHAT_USER_DATA;

const until = async (fn, ms = 8000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};
const closeEvent = () => ({ defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } });
const uiEvents = (m) => m.sent.filter((e) => e.channel === "ui:event").map((e) => e.data);

// Starts main.js as `platform` (the process says so until the test is over), with the tray icon's stand-in and the way to
// reach what main.js gave remote control.
async function start(t, platform, o) {
  const opts = o || {};
  const rec = {};
  const realCreate = remoteModule.createRemote;
  remoteModule.createRemote = (ro) => { rec.remoteOpts = ro; return realCreate(ro); };
  let main;
  try {
    main = loadMain(Object.assign({ platform, tray: true }, opts));
  } finally {
    remoteModule.createRemote = realCreate;
  }
  t.after(() => main.dispose());
  await main.ready;
  main.rec = rec;
  return main;
}

// What the keep-awake poll and its release timer are made with: only the timers that keepawake.js itself asks for are taken
// over, so that the test says "five seconds have passed" and "a minute has passed" by calling them. Any other timer is the real one.
function keepAwakeTimers(t) {
  const real = { setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval, clearTimeout: globalThis.clearTimeout, clearInterval: globalThis.clearInterval };
  const made = [];
  const mine = (ms) => (ms === 5000 || ms === 60000) && /keepawake\.js/.test(new Error().stack || "");
  const take = (kind) => function (fn, ms, ...rest) {
    if (!mine(ms)) return real[kind].call(this, fn, ms, ...rest);
    const timer = { fake: true, kind, fn, ms, cleared: false, fired: false, unref() { return this; }, ref() { return this; } };
    made.push(timer);
    return timer;
  };
  const drop = (kind) => function (handle) {
    if (handle && handle.fake) { handle.cleared = true; return undefined; }
    return real[kind].call(this, handle);
  };
  Object.assign(globalThis, { setTimeout: take("setTimeout"), setInterval: take("setInterval"), clearTimeout: drop("clearTimeout"), clearInterval: drop("clearInterval") });
  t.after(() => Object.assign(globalThis, real));
  const live = (kind) => made.filter((x) => x.kind === kind && !x.cleared && !x.fired);
  return {
    made,
    live,
    // Five seconds pass: keepawake.js looks at what the app is doing.
    poll() { for (const x of live("setInterval")) x.fn(); },
    // A minute passes: the blocker that nothing asks for any more is let go.
    release() { for (const x of live("setTimeout")) { x.fired = true; x.fn(); } },
  };
}

// The file tools' idea of "a tool is running", which main.js asks (fileAccess.anyRunning). Taken over for the test and put back.
function toolState(t) {
  const fa = require("../fileaccess-main");
  const real = fa.anyRunning;
  const state = { busy: false };
  fa.anyRunning = () => state.busy;
  t.after(() => { fa.anyRunning = real; });
  return state;
}

const held = (m) => m.power.held().map((b) => b.type);

/* ---------------- keeping the Mac awake ---------------- */

test("macOS: a reply, a tool run and a connected phone each keep the Mac awake, once; a minute after the last it is let go", async (t) => {
  const timers = keepAwakeTimers(t);
  const server = ollamaServer("slow");
  const port = await listen(server);
  t.after(() => close(server));
  const m = await start(t, "darwin");
  const tool = toolState(t);
  assert.equal(timers.live("setInterval").length, 1, "the poll is started when the app is ready (macSetup: keepAwake.start)");
  timers.poll();
  assert.deepEqual(held(m), [], "nothing is going on: nothing is held");

  // A reply.
  await m.invoke("chat:start", { id: "wire-1", baseUrl: "http://127.0.0.1:" + port, backend: "ollama", model: "mock", messages: [{ role: "user", content: "hi" }], temperature: 0.7 });
  await until(() => m.sent.some((e) => e.channel === "chat-token" && e.data.id === "wire-1"));
  timers.poll();
  timers.poll();
  assert.deepEqual(held(m), ["prevent-app-suspension"], "held once, however often it is asked");
  await m.invoke("chat:stop", "wire-1");
  await until(() => m.sent.some((e) => e.channel === "chat-done" && e.data.id === "wire-1"));
  timers.poll();
  assert.deepEqual(held(m), ["prevent-app-suspension"], "the reply is over, but turns have pauses: not let go yet");
  const waiting = timers.live("setTimeout");
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].ms, 60000, "a minute");
  timers.release();
  assert.deepEqual(held(m), []);
  assert.deepEqual(m.power.calls, [["start", "prevent-app-suspension", 1], ["stop", 1]]);

  // A tool run.
  tool.busy = true;
  timers.poll();
  assert.deepEqual(held(m), ["prevent-app-suspension"]);
  tool.busy = false;
  timers.poll();
  timers.release();
  assert.deepEqual(held(m), []);

  // A phone: the count arrives from remote control, and main.js looks at once.
  const bridge = m.rec.remoteOpts.bridge;
  bridge.clients(2);
  assert.deepEqual(held(m), ["prevent-app-suspension"], "no wait for the next poll");
  bridge.clients(1);
  assert.deepEqual(held(m), ["prevent-app-suspension"]);
  bridge.clients(0);
  timers.release();
  assert.deepEqual(held(m), []);

  // All three at once are one blocker; it is let go when the last one ends.
  tool.busy = true;
  bridge.clients(1);
  timers.poll();
  tool.busy = false;
  timers.poll();
  assert.deepEqual(held(m), ["prevent-app-suspension"], "the phone is still there");
  bridge.clients(0);
  timers.release();
  assert.equal(m.power.calls.filter((c) => c[0] === "start").length, 4, "one start for each stretch (a reply, a tool, a phone, a tool with a phone), not one for each cause");
  assert.deepEqual(held(m), []);
});

test("macOS: quitting lets go of the blocker at once and stops the poll; so does will-quit", async (t) => {
  const timers = keepAwakeTimers(t);
  const m = await start(t, "darwin");
  m.rec.remoteOpts.bridge.clients(1);
  assert.deepEqual(held(m), ["prevent-app-suspension"]);
  m.quit();
  assert.deepEqual(m.quitLog, ["quit"]);
  assert.deepEqual(held(m), [], "released at before-quit, without waiting a minute");
  assert.equal(timers.live("setInterval").length, 0, "and nothing asks any more");

  const m2 = await start(t, "darwin");
  m2.rec.remoteOpts.bridge.clients(1);
  assert.deepEqual(held(m2), ["prevent-app-suspension"]);
  m2.emitApp("will-quit");
  assert.deepEqual(held(m2), [], "will-quit does it too (a quit that did not pass through before-quit)");
});

platformTest("pins win32 and linux: nothing is held, no poll is started, whatever the app is doing", { platforms: ["win32", "linux"] }, async (platform, t) => {
  const timers = keepAwakeTimers(t);
  const m = await start(t, platform);
  const tool = toolState(t);
  tool.busy = true;
  m.rec.remoteOpts.bridge.clients(2);
  assert.equal(timers.made.length, 0, "keepawake.js asked for no timer");
  assert.deepEqual(m.power.calls, []);
  assert.deepEqual(m.throttles, [false], "the phone's arrival still stops the window from being slowed, as before");
});

test("without a power-save blocker (opts.electron removes it) a Mac starts, replies and quits as before", async (t) => {
  const timers = keepAwakeTimers(t);
  const m = await start(t, "darwin", { electron: { powerSaveBlocker: undefined } });
  assert.equal(timers.made.length, 0, "nothing to ask: no poll");
  m.rec.remoteOpts.bridge.clients(1);
  assert.deepEqual(m.power.calls, []);
  m.quit();
  assert.deepEqual(m.quitLog, ["quit"]);
});

/* ---------------- the theme, the right-click menu, the menus ---------------- */

test("macOS: the look the page has decides the native theme (light, dark, system), and nothing else does", async (t) => {
  const m = await start(t, "darwin");
  assert.equal(m.nativeTheme.themeSource, "system");
  for (const mode of ["dark", "light", "system", "dark"]) {
    assert.deepEqual(await m.invoke("app:set-theme", mode), { ok: true }, mode);
    assert.equal(m.nativeTheme.themeSource, mode);
  }
  for (const bad of ["neon", "DARK", "", undefined, null, {}, ["dark"], 1]) {
    assert.deepEqual(await m.invoke("app:set-theme", bad), { ok: false }, JSON.stringify(bad));
    assert.equal(m.nativeTheme.themeSource, "dark", "unchanged");
  }
});

platformTest("pins win32 and linux: the page cannot change the native theme", { platforms: ["win32", "linux"] }, async (platform, t) => {
  const m = await start(t, platform);
  for (const mode of ["dark", "light", "system"]) assert.deepEqual(await m.invoke("app:set-theme", mode), { ok: false }, mode);
  assert.equal(m.nativeTheme.themeSource, "system");
});

test("macOS: a right click pops up the menu that menu.js gives for what is under it, and Copy Link copies the link", async (t) => {
  const m = await start(t, "darwin");
  const roles = () => m.menuPopups[m.menuPopups.length - 1].template.map((i) => i.role || i.type || i.label);
  m.emitWebContents("context-menu", {}, { isEditable: true, selectionText: "x", linkURL: "https://example.com/a" });
  assert.equal(m.menuPopups.length, 1);
  assert.deepEqual(roles(), ["undo", "redo", "separator", "cut", "copy", "paste", "pasteAndMatchStyle", "selectAll", "separator", "Copy Link"]);
  assert.equal(m.menuPopups[0].options.window, m.window(), "the menu opens over the app's window");
  m.menuPopups[0].template.find((i) => i.label === "Copy Link").click();
  assert.deepEqual(m.clipboardTexts, ["https://example.com/a"]);
  m.emitWebContents("context-menu", {}, { selectionText: "some words" });
  assert.deepEqual(roles(), ["copy"]);
  m.emitWebContents("context-menu", {}, {});
  m.emitWebContents("context-menu", {});
  assert.equal(m.menuPopups.length, 2, "nothing under the pointer: no empty menu");
});

platformTest("pins win32 and linux: no menu of ours pops up on a right click (the page and Electron's own do as before)", { platforms: ["win32", "linux"] }, async (platform, t) => {
  const m = await start(t, platform);
  m.emitWebContents("context-menu", {}, { isEditable: true, selectionText: "x", linkURL: "https://example.com/a" });
  assert.deepEqual(m.menuPopups, []);
});

test("the application menu is the one for the system: a Mac's starts with the app's name, the others are the old File, Edit, View", async (t) => {
  const labels = (template) => template.map((i) => i.label);
  const ctx = { appName: "Local LLM Chat", sendUI() {}, zoom: { in() {}, out() {}, reset() {} }, openExternal() {} };
  const mac = await start(t, "darwin");
  assert.deepEqual(labels(mac.menuTemplate()), labels(buildMenuTemplate("darwin", ctx)));
  assert.equal(mac.menuTemplate()[0].label, "Local LLM Chat");
  for (const platform of ["win32", "linux"]) {
    const m = await start(t, platform);
    assert.deepEqual(labels(m.menuTemplate()), ["&File", "&Edit", "&View"], platform);
  }
});

test("macOS: a menu command reaches the window as a ui event; with no window it makes one and the command waits for the load", async (t) => {
  const m = await start(t, "darwin");
  const find = (template, label) => {
    for (const item of template) {
      if (item.label === label) return item;
      const inner = item.submenu && find(item.submenu, label);
      if (inner) return inner;
    }
    return null;
  };
  find(m.menuTemplate(), "New Chat").click();
  assert.deepEqual(uiEvents(m), [{ cmd: "newChat" }]);
  // The window is closed (on a Mac that hides it): the command brings it back first.
  m.window().close();
  assert.equal(m.window().isVisible(), false);
  find(m.menuTemplate(), "Find in Chat").click();
  assert.equal(m.window().isVisible(), true);
  assert.deepEqual(m.appCalls.filter((c) => c[0] === "focus"), [["focus", { steal: true }]], "and the app is brought forward with it");
});

/* ---------------- the Dock, the window, the quit ---------------- */

test("macOS: the red button hides the window, the Dock icon brings it back in front, and the last window closing does not quit", async (t) => {
  const m = await start(t, "darwin");
  const w = m.window();
  w.close();
  assert.equal(w.destroyed, undefined, "hidden, not closed");
  assert.equal(w.isVisible(), false);
  m.emitApp("window-all-closed");
  assert.deepEqual(m.quitLog, [], "the app stays in the Dock");
  m.emitApp("activate");
  assert.equal(w.isVisible(), true);
  assert.deepEqual(m.appCalls.filter((c) => c[0] === "focus"), [["focus", { steal: true }]], "a click that the user made takes the focus");
  assert.equal(m.windows().length, 1, "the window that was hidden, not another one");
});

test("pins win32: the last window closing quits, and the Dock is not touched", async (t) => {
  const m = await start(t, "win32");
  m.emitApp("window-all-closed");
  assert.deepEqual(m.quitLog, ["quit"]);
  assert.deepEqual(m.dockCalls, []);
  assert.deepEqual(m.appCalls, [], "no name, no About panel, no focus: a Mac's calls are only made on a Mac");
});

test("macOS: the app takes its name, its data folder and its About panel; a run from source puts its icon in the Dock; an installed app does not", async (t) => {
  const m = await start(t, "darwin");
  const setPath = m.appCalls.filter((c) => c[0] === "setPath");
  assert.deepEqual(setPath, [["setPath", "userData", path.join(m.paths.appData, "local-llm-chat")]], "the folder is pinned: no name can move it");
  assert.ok(m.appCalls.some((c) => c[0] === "setName" && c[1] === "Local LLM Chat"));
  const about = m.appCalls.find((c) => c[0] === "setAboutPanelOptions")[1];
  assert.equal(about.applicationName, "Local LLM Chat");
  assert.equal(about.applicationVersion, "9.9.9");
  assert.deepEqual(m.dockCalls, [["setIcon", path.join(ROOT, "icon.png")]]);
  const installed = await start(t, "darwin", { app: { isPackaged: true, requestSingleInstanceLock: () => true } });
  assert.deepEqual(installed.dockCalls, [], "the installed app has its own icon, from its Info.plist");
});

test("macOS: a system shutdown is not held back, not even by a tool that is running, and the window's close is a close then", async (t) => {
  const tool = toolState(t);
  // Without it, a running tool holds the quit back once.
  const held1 = await start(t, "darwin");
  tool.busy = true;
  held1.quit();
  assert.equal(held1.quitLog[0], "prevented", "the tools are stopped first");
  await until(() => held1.quitLog.length === 2);
  assert.deepEqual(held1.quitLog, ["prevented", "quit"]);

  const m = await start(t, "darwin");
  tool.busy = true;
  m.powerMonitor.emit("shutdown");
  m.quit();
  assert.deepEqual(m.quitLog, ["quit"], "at once: a quit that is held back makes the system call the shutdown off");
  const w = m.window();
  w.close();
  assert.equal(w.destroyed, true, "the window is closed and not hidden");
});

test("macOS: the window's close, after a quit that was allowed, closes it (the hide is only for the red button)", async (t) => {
  const m = await start(t, "darwin");
  m.quit();
  assert.deepEqual(m.quitLog, ["quit"]);
  const e = closeEvent();
  m.emitWindow("close", e);
  assert.equal(e.defaultPrevented, false);
});

/* ---------------- the menu bar item ---------------- */

test("macOS: the menu bar item is a template image with two sizes, and a click is a click (no double click)", async (t) => {
  const m = await start(t, "darwin", { launchersJson: MAC_LAUNCHERS });
  await until(() => m.trays().length === 1);
  const tray = m.trays()[0];
  assert.equal(tray.image.kind, "buffer", "drawn as a PNG, which is what a template image is made from");
  assert.equal(tray.image.isTemplateImage(), true, "the system draws it in the menu bar's own colour");
  assert.equal(tray.image.representations.length, 1, "the second size is added to the first");
  assert.equal(tray.ignoreDoubleClick, true);
});

test("pins win32: the tray icon is the bitmap that was always drawn, not a template, and it still takes a double click", async (t) => {
  const m = await start(t, "win32", { launchersJson: LAUNCHERS });
  await until(() => m.trays().length === 1);
  assert.equal(m.trays()[0].image.kind, "bitmap");
  assert.equal(m.trays()[0].image.isTemplateImage(), false);
  assert.equal(m.trays()[0].ignoreDoubleClick, undefined);
});

test("pins linux: there is no status icon (the indicator is for Windows and Macs)", async (t) => {
  const m = await start(t, "linux", { launchersJson: LAUNCHERS });
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(m.trays(), []);
});

/* ---------------- the stand-in itself ---------------- */

test("the stand-in: the platform is the simulated one until dispose(), and then the real one again", async () => {
  const before = process.platform;
  const m = loadMain({ platform: "darwin" });
  assert.equal(process.platform, "darwin");
  assert.equal(m.platform, "darwin");
  await m.ready;
  m.dispose();
  assert.equal(process.platform, before);
  // A second call changes it again, and a call without opts.platform leaves it alone.
  const m2 = loadMain({ platform: "linux" });
  assert.equal(process.platform, "linux");
  await m2.ready;
  delete require.cache[require.resolve("../main.js")];
  const m3 = loadMain({});
  assert.equal(process.platform, "linux", "a call that asks nothing changes nothing");
  await m3.ready;
  m3.dispose();
  assert.equal(process.platform, before);
});

test("the stand-in: without opts.platform it is what it was: no Mac members, a data folder named userData, the old login item", async () => {
  delete require.cache[require.resolve("../main.js")];
  const m = loadMain({});
  await m.ready;
  assert.deepEqual(Object.keys(m.paths), ["userData", "downloads", "home"]);
  assert.equal(path.basename(m.paths.userData), "userData");
  assert.deepEqual(m.power.calls, []);
  assert.deepEqual(m.appCalls, []);
});

test("the stand-in: the temporary folder is its real path (no link in it), and a Mac's data folder is in Application Support's place", async (t) => {
  const m = await start(t, "darwin");
  assert.equal(fs.realpathSync(m.paths.home), m.paths.home);
  assert.equal(path.dirname(m.paths.userData), m.paths.appData);
  assert.equal(path.basename(m.paths.userData), "local-llm-chat");
  for (const name of ["documents", "logs", "downloads"]) assert.ok(fs.statSync(m.paths[name]).isDirectory(), name);
});

test("the stand-in: opts.extras false keeps a simulated platform without the Mac's members; opts.electron adds, replaces and removes", async (t) => {
  const bare = await start(t, "darwin", { extras: false });
  bare.emitWebContents("context-menu", {}, { isEditable: true });
  assert.deepEqual(bare.menuPopups, [], "a menu without popup(): main.js looks first, and does nothing");
  assert.deepEqual(bare.dockCalls, []);
  const clipboard = { writeText() {} };
  const own = await start(t, "darwin", { electron: { clipboard, nativeTheme: undefined } });
  assert.deepEqual(await own.invoke("app:set-theme", "dark"), { ok: true }, "no theme to set: still no error");
  assert.equal(own.nativeTheme.themeSource, "system", "the one that was taken away was not touched");
});

test("the stand-in: a window can be closed, hidden by a listener, destroyed, and the list of windows drops the destroyed", async (t) => {
  const m = await start(t, "win32");
  const first = m.window();
  assert.equal(first.isDestroyed(), false);
  first.close();
  assert.equal(first.isDestroyed(), true, "no listener keeps it: it is gone (win32 closes)");
  assert.equal(first.webContents.isDestroyed(), true);
  m.emitApp("activate");
  assert.equal(m.windows().length, 2, "there was no window left: activate made one (getAllWindows dropped the destroyed one)");
  assert.notEqual(m.window(), first);
  // Full screen: a window that leaves it says so.
  const w = m.window();
  const seen = [];
  w.on("enter-full-screen", () => seen.push("enter"));
  w.on("leave-full-screen", () => seen.push("leave"));
  w.setFullScreen(true);
  assert.equal(w.isFullScreen(), true);
  w.setFullScreen(true);
  w.setFullScreen(false);
  assert.deepEqual(seen, ["enter", "leave"]);
});

test("the stand-in: a Mac's login item has no arguments and a status, which a test can set; the others keep their arguments", async (t) => {
  const packaged = { isPackaged: true, requestSingleInstanceLock: () => true };
  const mac = await start(t, "darwin", { app: packaged });
  const on = await mac.invoke("indicator:login", true);
  assert.deepEqual(mac.loginSets, [{ openAtLogin: true }]);
  assert.equal(on.loginItem, true);
  assert.equal(on.loginItemStatus, "enabled");
  const off = await mac.invoke("indicator:login", false);
  assert.equal(off.loginItem, false);
  assert.equal(off.loginItemStatus, "not-registered");
  const waiting = await start(t, "darwin", { app: packaged, loginStatus: "requires-approval" });
  const reply = await waiting.invoke("indicator:login", true);
  assert.equal(reply.loginMessage, APPROVE);
  const pc = await start(t, "win32", { app: packaged });
  await pc.invoke("indicator:login", true);
  assert.deepEqual(pc.loginSets, [{ openAtLogin: true, args: ["--hidden"] }]);
});

test("the stand-in: the sleep blocker, the power monitor, the theme and the updater are there to be driven", async (t) => {
  const m = await start(t, "darwin");
  const id = m.electron.powerSaveBlocker.start("prevent-app-suspension");
  assert.equal(m.electron.powerSaveBlocker.isStarted(id), true);
  m.electron.powerSaveBlocker.stop(id);
  assert.equal(m.electron.powerSaveBlocker.isStarted(id), false);
  assert.deepEqual(m.power.calls, [["start", "prevent-app-suspension", id], ["stop", id]]);
  let heard = 0;
  m.powerMonitor.on("suspend", () => { heard++; });
  m.powerMonitor.emit("suspend");
  assert.equal(heard, 1);
  m.autoUpdater.checkForUpdates();
  assert.deepEqual(m.appCalls.filter((c) => c[0].startsWith("autoUpdater")), [["autoUpdater.checkForUpdates"]]);
});

test("withPlatform and platformTest: the platform is set inside and put back after, also when the function throws or the promise fails", async () => {
  const before = process.platform;
  assert.equal(withPlatform("darwin", () => process.platform), "darwin");
  assert.equal(process.platform, before);
  assert.throws(() => withPlatform("linux", () => { throw new Error("boom"); }), /boom/);
  assert.equal(process.platform, before);
  await assert.rejects(withPlatform("win32", async () => { await Promise.resolve(); assert.equal(process.platform, "win32"); throw new Error("late"); }), /late/);
  assert.equal(process.platform, before);
  assert.equal(await withPlatform("darwin", async () => { await new Promise((r) => setImmediate(r)); return process.platform; }), "darwin");
  assert.equal(process.platform, before);
  assert.throws(() => withPlatform("", () => 1), TypeError);
  // Nested: the inner one puts back the outer one's.
  withPlatform("darwin", () => { withPlatform("win32", () => assert.equal(process.platform, "win32")); assert.equal(process.platform, "darwin"); });
  assert.equal(process.platform, before);
});

platformTest("platformTest runs the function once for each platform it is given, under that platform", { platforms: ["darwin", "win32", "linux"] }, (platform) => {
  assert.equal(process.platform, platform);
});

test("the slow disk also slows a copy of a file whose name has SLOWCOPY in it, in a worker thread, and nothing else", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-slowcopy-"));
  const runner = path.join(dir, "runner.js");
  fs.writeFileSync(runner, [
    "const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');",
    "if (isMainThread) {",
    "  const w = new Worker(__filename, { workerData: process.argv[2] });",
    "  w.on('message', (m) => { process.stdout.write(JSON.stringify(m)); });",
    "  w.on('error', (e) => { console.error(String(e && e.stack || e)); process.exit(1); });",
    "} else {",
    "  const fs = require('fs'); const path = require('path');",
    "  const dir = workerData;",
    "  const at = (name) => path.join(dir, name);",
    "  const took = (fn) => { const t0 = Date.now(); fn(); return Date.now() - t0; };",
    "  (async () => {",
    "    fs.writeFileSync(at('SLOWCOPY-a.txt'), 'x'); fs.writeFileSync(at('plain-a.txt'), 'x');",
    "    const plainSync = took(() => fs.copyFileSync(at('plain-a.txt'), at('plain-b.txt')));",
    "    const slowSync = took(() => fs.copyFileSync(at('SLOWCOPY-a.txt'), at('SLOWCOPY-b.txt')));",
    "    const slowTo = took(() => fs.copyFileSync(at('plain-a.txt'), at('SLOWCOPY-to.txt')));",
    "    let t0 = Date.now(); await fs.promises.copyFile(at('plain-a.txt'), at('plain-c.txt')); const plainAsync = Date.now() - t0;",
    "    t0 = Date.now(); await fs.promises.copyFile(at('SLOWCOPY-a.txt'), at('SLOWCOPY-c.txt')); const slowAsync = Date.now() - t0;",
    "    parentPort.postMessage({ plainSync, slowSync, slowTo, plainAsync, slowAsync, copied: fs.readFileSync(at('SLOWCOPY-c.txt'), 'utf8') + fs.readFileSync(at('SLOWCOPY-b.txt'), 'utf8') });",
    "  })();",
    "}",
  ].join("\n"));
  try {
    const run = (env) => spawnSync(process.execPath, ["--require", path.join(__dirname, "helpers", "electron-stub.js"), runner, dir], { encoding: "utf8", env: Object.assign({}, process.env, env), timeout: 60000 });
    for (const f of fs.readdirSync(dir)) if (f !== "runner.js") fs.rmSync(path.join(dir, f), { force: true });
    const slow = run({ LLMCHAT_SLOW_DISK: "400" });
    assert.equal(slow.status, 0, slow.stderr);
    const r = JSON.parse(slow.stdout);
    assert.ok(r.slowSync >= 350, "a synchronous copy of a SLOWCOPY file waits: " + r.slowSync);
    assert.ok(r.slowTo >= 350, "and so does a copy to a SLOWCOPY name: " + r.slowTo);
    assert.ok(r.slowAsync >= 350, "and the asynchronous copy: " + r.slowAsync);
    assert.ok(r.plainSync < 300 && r.plainAsync < 300, "other copies do not: " + r.plainSync + ", " + r.plainAsync);
    assert.equal(r.copied, "xx", "and the copy is made");
    // Without the variable nothing waits.
    for (const f of fs.readdirSync(dir)) if (f !== "runner.js") fs.rmSync(path.join(dir, f), { force: true });
    const fast = run({ LLMCHAT_SLOW_DISK: "" });
    assert.equal(fast.status, 0, fast.stderr);
    const q = JSON.parse(fast.stdout);
    assert.ok(q.slowSync < 300 && q.slowAsync < 300, "no variable, no wait: " + q.slowSync + ", " + q.slowAsync);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the page helper: opts.platform puts platform.js first with api.platform and the navigator of that system; without it the page has no Platform", async () => {
  const plain = await load();
  assert.equal(plain.run("typeof window.Platform"), "undefined", "what every other test file loads");
  assert.equal(plain.run("window.api.platform"), undefined);
  assert.equal(plain.run("typeof window.api.setTheme"), "undefined");
  const mac = await load({ platform: "darwin" });
  assert.equal(mac.run("window.Platform.name"), "darwin");
  assert.equal(mac.run("window.Platform.isMac"), true);
  assert.equal(mac.run("navigator.platform"), "MacIntel");
  assert.equal(mac.run("typeof window.api.setTheme"), "function", "a Mac page can hand its look to the native theme");
  await mac.run("window.api.setTheme(\"dark\")");
  assert.deepEqual(mac.log.themeSets, ["system", "dark"], "the page told it \"system\" itself at start, then what the test asked");
  const noTheme = await load({ platform: "darwin", setTheme: false });
  assert.equal(noTheme.run("typeof window.api.setTheme"), "undefined");
  for (const [platform, nav] of [["win32", "Win32"], ["linux", "Linux x86_64"]]) {
    const page = await load({ platform });
    assert.equal(page.run("window.Platform.name"), platform);
    assert.equal(page.run("window.Platform.isMac"), false);
    assert.equal(page.run("navigator.platform"), nav);
    assert.equal(page.run("typeof window.api.setTheme"), "undefined", "only a Mac has a native theme to set");
  }
  const withUpdate = await load({ platform: "darwin", openUpdatePage: true });
  await withUpdate.run("window.api.openUpdatePage()");
  assert.equal(withUpdate.log.updatePageOpens, 1);
});

test("the real platform is back when the file's tests are over", () => {
  assert.equal(process.platform, REAL_PLATFORM);
});
