"use strict";
// What the tray indicator does to the app's window (main.js): closing the window can leave the app in
// the tray, a second start shows a hidden window, a start with Windows has no window until the icon
// is clicked, and quitting is still quitting. The icon itself is a recorded stand-in; the model server
// is never reached (launchers.json names a port nothing listens on, and nothing is started).

const test = require("node:test");
const { pcTest } = require("./helpers/fake-platform");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { loadMain } = require("./helpers/electron-stub");

const WIN = process.platform === "win32";
const LAUNCHERS = { port: 18999, launchers: [{ name: "Qwen4-35B-A3B", script: "C:\\llm-test-none\\start-qwen4.ps1" }] };
const until = async (fn, ms = 8000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};

async function start(opts) {
  delete require.cache[require.resolve("../main.js")];
  delete require.cache[require.resolve("../indicator.js")];
  const main = loadMain(opts);
  await main.ready;
  return main;
}
const closeEvent = () => ({ defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } });

test("Settings: the icon's options are read and changed through the main process, and only the documented ones", async () => {
  const main = await start({ launchersJson: LAUNCHERS });
  const snap = await main.invoke("indicator:get");
  assert.equal(snap.settings.keepRunning, false);
  assert.equal(snap.settings.gpuRouting, false);
  assert.equal(snap.loginItem, false);
  const after = await main.invoke("indicator:set", { keepRunning: true, notices: false, hintShown: true, evil: 1, tray: "yes" });
  assert.equal(after.settings.keepRunning, true);
  assert.equal(after.settings.notices, false);
  assert.equal(after.settings.hintShown, false, "the hint is the main process's own");
  assert.equal(after.settings.tray, true, "a wrong type is ignored");
  assert.equal(after.settings.evil, undefined);
  assert.deepEqual(await main.invoke("indicator:set", null).then((s) => s.settings.keepRunning), true);
});

pcTest("start with Windows: only the installed app registers, with --hidden, and only when asked", async () => {
  const src = await start({ launchersJson: LAUNCHERS });
  await src.invoke("indicator:login", true);
  assert.deepEqual(src.loginSets, [], "a copy run from source never registers itself");

  const main = await start({ launchersJson: LAUNCHERS, app: { isPackaged: true, requestSingleInstanceLock: () => true } });
  assert.deepEqual(main.loginSets, [], "nothing at start-up");
  const on = await main.invoke("indicator:login", true);
  assert.deepEqual(main.loginSets, [{ openAtLogin: true, args: ["--hidden"] }]);
  assert.equal(on.loginItem, true);
  await main.invoke("indicator:login", "yes");
  assert.equal(main.loginSets[1].openAtLogin, false, "only a real true turns it on");
});

test("a start with --hidden and no icon shows the window after all (never an invisible app)", async () => {
  const main = await start({ hidden: true });
  assert.equal(main.windowOptions().show, false, "it is made hidden");
  await until(() => main.window().visible === true);
  assert.ok(main.window().shownCalls >= 1);
});

test("a normal start shows the window at once", async () => {
  const main = await start({});
  assert.notEqual(main.windowOptions().show, false);
  assert.equal(main.window().visible, true);
});

test("a second start of the installed app shows a window that is hidden in the tray", async () => {
  const main = await start({ app: { isPackaged: true, requestSingleInstanceLock: () => true } });
  const w = main.window();
  w.hide();
  w.minimized = true;
  main.emitApp("second-instance");
  assert.equal(w.visible, true);
  assert.equal(w.minimized, false);
  assert.ok(w.focused >= 1);
});

// What follows needs the icon, which is for Windows.
const T = { skip: !WIN && "the icon is for Windows" };

test("with the icon and keep-running on, closing the window hides it and says so once", T, async () => {
  const main = await start({ tray: true, launchersJson: LAUNCHERS });
  await until(() => main.trays().length === 1);
  await main.invoke("indicator:set", { keepRunning: true });
  const w = main.window();
  const e = closeEvent();
  main.emitWindow("close", e);
  assert.equal(e.defaultPrevented, true, "the close is turned into a hide");
  assert.equal(w.visible, false);
  assert.deepEqual(main.notifications().map((n) => n.options.title), ["Still running"]);
  assert.equal(main.trays()[0].destroyed, false, "the icon stays");
  // shown again, closed again: no second notice
  main.emitApp("second-instance");
  assert.equal(w.visible, true);
  const e2 = closeEvent();
  main.emitWindow("close", e2);
  assert.equal(e2.defaultPrevented, true);
  assert.equal(main.notifications().length, 1);
});

test("closing to the tray hides the window and leaves the app and its icon (what it stops is the next test)", T, async () => {
  const main = await start({ tray: true, launchersJson: LAUNCHERS });
  await until(() => main.trays().length === 1);
  await main.invoke("indicator:set", { keepRunning: true });
  main.emitWindow("close", closeEvent());
  assert.equal(main.window().visible, false);
  assert.deepEqual((await main.invoke("indicator:get")).shown, true);
});

test("by default closing the window closes it (keep running is off)", T, async () => {
  const main = await start({ tray: true, launchersJson: LAUNCHERS });
  await until(() => main.trays().length === 1);
  const e = closeEvent();
  main.emitWindow("close", e);
  assert.equal(e.defaultPrevented, false);
  assert.equal(main.window().visible, true);
});

test("with the icon switched off, keep-running does nothing: the window's close is a close", T, async () => {
  const main = await start({ tray: true, launchersJson: LAUNCHERS });
  await until(() => main.trays().length === 1);
  await main.invoke("indicator:set", { keepRunning: true });
  await main.invoke("indicator:set", { tray: false });
  assert.equal(main.trays()[0].destroyed, true);
  const e = closeEvent();
  main.emitWindow("close", e);
  assert.equal(e.defaultPrevented, false);
});

test("quitting is not turned into a hide, and takes the icon away", T, async () => {
  const main = await start({ tray: true, launchersJson: LAUNCHERS });
  await until(() => main.trays().length === 1);
  await main.invoke("indicator:set", { keepRunning: true });
  main.quit();
  assert.deepEqual(main.quitLog, ["quit"]);
  assert.equal(main.trays()[0].destroyed, true);
  const e = closeEvent();
  main.emitWindow("close", e);
  assert.equal(e.defaultPrevented, false, "the window closes with the quit");
});

// Windows ends the process right after "session-end" (there is no "close" then), so this is only the safeguard
// that nothing which runs afterwards is turned into a hide.
test("after a Windows shutdown or sign-out the window's close is not turned into a hide (safeguard)", T, async () => {
  const main = await start({ tray: true, launchersJson: LAUNCHERS });
  await until(() => main.trays().length === 1);
  await main.invoke("indicator:set", { keepRunning: true });
  main.emitWindow("session-end");
  const e = closeEvent();
  main.emitWindow("close", e);
  assert.equal(e.defaultPrevented, false);
});

test("a start with --hidden and the icon keeps the window hidden until the icon is clicked", T, async () => {
  const main = await start({ hidden: true, tray: true, launchersJson: LAUNCHERS });
  await until(() => main.trays().length === 1);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(main.window().visible, false);
});

// ---------- more behaviour, found by mutation testing ----------

// Clicks the icon and returns the menu items it showed.
function menuOf(main) {
  const tray = main.trays()[0];
  tray.popped.length = 0;
  for (const fn of tray.handlers.click) fn();
  return tray.popped[tray.popped.length - 1].template;
}

test("closing to the tray still stops the replies and tool runs the window started", T, async (t) => {
  const main = await start({ tray: true, launchersJson: LAUNCHERS });
  const fa = require("../fileaccess-main");
  const real = fa.stopAll;
  let stops = 0;
  fa.stopAll = () => { stops++; return Promise.resolve(); };
  t.after(() => { fa.stopAll = real; });
  await until(() => main.trays().length === 1);
  await main.invoke("indicator:set", { keepRunning: true });
  stops = 0;
  main.emitWindow("close", closeEvent());
  assert.equal(stops, 1);
});

test("a window started hidden is still hidden after the 15-second fallback when the icon is there", T, async (ctx) => {
  ctx.mock.timers.enable({ apis: ["setTimeout"] });
  const main = await start({ hidden: true, tray: true, launchersJson: LAUNCHERS });
  for (const t0 = Date.now(); Date.now() - t0 < 8000 && main.trays().length < 1;) await new Promise((r) => setImmediate(r));
  assert.equal(main.trays().length, 1);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  ctx.mock.timers.tick(15000);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.equal(main.window().visible, false);
});

test("Start with Windows from the icon's menu registers with --hidden, as the Settings box does", T, async () => {
  const main = await start({ tray: true, launchersJson: LAUNCHERS, app: { isPackaged: true, requestSingleInstanceLock: () => true } });
  await until(() => main.trays().length === 1);
  const item = menuOf(main).find((m) => m.label && m.label.startsWith("Start with Windows"));
  assert.equal(item.enabled, true);
  item.click({ checked: true });
  assert.deepEqual(main.loginSets, [{ openAtLogin: true, args: ["--hidden"] }]);
});

test("Start with Windows in the icon's menu is greyed out in a copy run from source", T, async () => {
  const main = await start({ tray: true, launchersJson: LAUNCHERS });
  await until(() => main.trays().length === 1);
  const item = menuOf(main).find((m) => m.label && m.label.startsWith("Start with Windows"));
  assert.equal(item.enabled, false);
  assert.equal((await main.invoke("indicator:get")).packaged, false);
});

test("with the icon switched off while the window is hidden, the window comes back", T, async () => {
  const main = await start({ tray: true, launchersJson: LAUNCHERS });
  await until(() => main.trays().length === 1);
  await main.invoke("indicator:set", { keepRunning: true });
  main.emitWindow("close", closeEvent());
  assert.equal(main.window().visible, false);
  await main.invoke("indicator:set", { tray: false });
  assert.equal(main.window().visible, true);
});

test("every option the Settings page can change (but graphics routing) gets through the main process", T, async () => {
  const main = await start({ tray: true, launchersJson: LAUNCHERS });
  await until(() => main.trays().length === 1);
  // gpuRouting is deliberately not set here: with the icon shown it would run the real gpu.ps1
  const s = (await main.invoke("indicator:set", { gpuIdle: "Auto", vramWarnMiB: 900, notices: false, keepRunning: true })).settings;
  assert.equal(s.gpuIdle, "Auto");
  assert.equal(s.vramWarnMiB, 900);
  assert.equal(s.notices, false);
  assert.equal(s.keepRunning, true);
});

test("the options are kept in indicator.json in the data folder", T, async () => {
  const main = await start({ tray: true, launchersJson: LAUNCHERS });
  await until(() => main.trays().length === 1);
  await main.invoke("indicator:set", { vramWarnMiB: 900 });
  assert.equal(JSON.parse(fs.readFileSync(path.join(main.paths.userData, "indicator.json"), "utf8")).vramWarnMiB, 900);
});

test("Quit in the icon menu quits", T, async () => {
  const main = await start({ tray: true, launchersJson: LAUNCHERS });
  await until(() => main.trays().length === 1);
  menuOf(main).find((m) => m.label && m.label.startsWith("Quit Local LLM Chat")).click();
  assert.deepEqual(main.quitLog, ["quit"]);
});

test("a start that fails is announced by the icon (the launcher events reach it)", T, async (t) => {
  const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-x-")), "never-run.ps1");
  fs.writeFileSync(script, "# never run: spawnLauncher is replaced below\n");
  const L = require("../launchers");
  const real = { spawn: L.defaultSys.spawnLauncher, sleep: L.defaultSys.sleep };
  L.defaultSys.spawnLauncher = () => ({ exited: true, error: "no launcher in a test", pid: 0 });
  L.defaultSys.sleep = async () => {};
  t.after(() => { L.defaultSys.spawnLauncher = real.spawn; L.defaultSys.sleep = real.sleep; });
  const main = await start({ tray: true, launchersJson: { port: 18999, launchers: [{ name: "Qwen4-35B-A3B", script }] } });
  await until(() => main.trays().length === 1);
  const r = await main.invoke("launchers:start", "qwen4");
  assert.equal(r.ok, true);
  await until(() => main.notifications().some((n) => n.options.title === "The server did not start"));
});

test("the Start with Windows tick reads the entry that was written (with --hidden)", T, async () => {
  let saved = null;
  const same = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);
  const main = await start({ tray: true, launchersJson: LAUNCHERS, app: {
    isPackaged: true, requestSingleInstanceLock: () => true,
    setLoginItemSettings: (o) => { saved = o; },
    getLoginItemSettings: (o) => ({ openAtLogin: !!saved && saved.openAtLogin === true && same(o && o.args, saved.args) }),
  } });
  await until(() => main.trays().length === 1);
  const r = await main.invoke("indicator:login", true);
  assert.equal(r.loginItem, true);
});

// ---------- after the second review ----------

// A start with Windows is hidden and maximizes the window only when it is first shown: what is saved when the
// app is quit before that must still say maximized.
const SAVED_MAX = { x: 10, y: 10, width: 900, height: 700, maximized: true };

test("a hidden start with a saved maximized window: quitting before it was ever shown keeps 'maximized'", T, async () => {
  const main = await start({ hidden: true, tray: true, launchersJson: LAUNCHERS, windowState: SAVED_MAX });
  await until(() => main.trays().length === 1);
  assert.equal(main.window().visible, false);
  assert.ok(!main.window().maximizeCalls, "not maximized yet: that would show it");
  main.emitWindow("close", closeEvent());
  const saved = JSON.parse(fs.readFileSync(path.join(main.paths.userData, "window-state.json"), "utf8"));
  assert.equal(saved.maximized, true);
});

test("a hidden start with a saved maximized window maximizes it when it is first shown, and only then", T, async () => {
  const main = await start({ hidden: true, tray: true, launchersJson: LAUNCHERS, windowState: SAVED_MAX, app: { isPackaged: true, requestSingleInstanceLock: () => true } });
  await until(() => main.trays().length === 1);
  const w = main.window();
  assert.equal(w.visible, false);
  assert.ok(!w.maximizeCalls);
  main.emitApp("second-instance");                       // the window is brought forward
  assert.equal(w.visible, true);
  assert.equal(w.maximizeCalls, 1);
  w.hide();
  main.emitApp("second-instance");
  assert.equal(w.maximizeCalls, 1, "once, not at every show");
});

test("a window hidden while it was minimized comes back when the icon goes away (it cannot be told from a minimized one)", T, async () => {
  const main = await start({ tray: true, launchersJson: LAUNCHERS });
  await until(() => main.trays().length === 1);
  await main.invoke("indicator:set", { keepRunning: true });
  const w = main.window();
  w.minimized = true;                                    // closed from the taskbar thumbnail
  const e = closeEvent();
  main.emitWindow("close", e);
  assert.equal(e.defaultPrevented, true);
  assert.equal(w.isVisible(), false);
  await main.invoke("indicator:set", { tray: false });
  assert.ok(w.shownCalls >= 1, "shown again: an app with no icon and no window cannot be reached");
  assert.equal(w.visible, true);
});

test("a minimized window that was not hidden is left alone when the icon goes away (it is on the taskbar)", T, async () => {
  const main = await start({ tray: true, launchersJson: LAUNCHERS });
  await until(() => main.trays().length === 1);
  const w = main.window();
  w.minimized = true;
  await main.invoke("indicator:set", { tray: false });
  assert.ok(!w.shownCalls);
  assert.equal(w.minimized, true);
});

// The quit puts the graphics setting back first (indicator.js says when it is owed). The indicator is the real
// one with those two answers replaced, so what is checked is main.js's use of them.
async function startWithGpuSpies(t, owes) {
  delete require.cache[require.resolve("../main.js")];
  delete require.cache[require.resolve("../indicator.js")];
  const ind = require("../indicator");
  const real = ind.createIndicator;
  const spy = { owes, released: [], waiting: [] };
  ind.createIndicator = (o) => {
    const x = real(o);
    x.owesGpu = () => spy.owes;
    x.releaseGpu = () => { spy.released.push(1); return new Promise((resolve) => spy.waiting.push(resolve)); };
    return x;
  };
  t.after(() => { ind.createIndicator = real; });
  const main = loadMain({ tray: true, launchersJson: LAUNCHERS });
  await main.ready;
  await until(() => main.trays().length === 1);
  return { main, spy };
}

test("quit: while the graphics setting is owed the quit waits for it, then goes", T, async (t) => {
  const { main, spy } = await startWithGpuSpies(t, true);
  main.quit();
  assert.deepEqual(main.quitLog, ["prevented"], "held");
  assert.equal(spy.released.length, 1);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(main.quitLog, ["prevented"], "still held while the restore runs");
  spy.owes = false;
  spy.waiting[0]();
  await until(() => main.quitLog.length === 2);
  assert.equal(main.quitLog[1], "quit");
});

test("quit: with nothing owed and nothing running the quit is at once and puts nothing back", T, async (t) => {
  const { main, spy } = await startWithGpuSpies(t, false);
  main.quit();
  assert.deepEqual(main.quitLog, ["quit"]);
  assert.equal(spy.released.length, 0);
});

test("quit: a restore that throws does not hold the quit", T, async (t) => {
  delete require.cache[require.resolve("../main.js")];
  delete require.cache[require.resolve("../indicator.js")];
  const ind = require("../indicator");
  const real = ind.createIndicator;
  ind.createIndicator = (o) => { const x = real(o); x.owesGpu = () => true; x.releaseGpu = () => Promise.reject(new Error("boom")); return x; };
  t.after(() => { ind.createIndicator = real; });
  const main = loadMain({ tray: true, launchersJson: LAUNCHERS });
  await main.ready;
  main.quit();
  await until(() => main.quitLog.length === 2);
  assert.equal(main.quitLog[1], "quit");
});
