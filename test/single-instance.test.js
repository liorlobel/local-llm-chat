"use strict";
// The installed app has one window; a copy run from source can be started more than once.

const test = require("node:test");
const { pcTest } = require("./helpers/fake-platform");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { loadMain } = require("./helpers/electron-stub");

// main.js does its start-up work when it is loaded, so each start loads it afresh.
async function start(app) {
  delete require.cache[require.resolve("../main.js")];
  const main = loadMain({ app });
  await main.ready;
  return main;
}

const lock = (obtained) => ({ isPackaged: true, requestSingleInstanceLock: () => obtained });

test("the installed app: starting it again brings the open window forward", async () => {
  const main = await start(lock(true));
  const window = main.window();
  assert.ok(window);
  window.minimized = true;
  main.emitApp("second-instance");
  assert.equal(window.minimized, false);
  assert.equal(window.focused, 1);
});

test("the installed app: the second start opens no window and quits", async () => {
  const main = await start(lock(false));
  assert.equal(main.window(), null);
  assert.deepEqual(main.quitLog, ["quit"]);
});

test("a copy run from source does not ask for the lock", async () => {
  const main = await start({ requestSingleInstanceLock: () => { throw new Error("must not be asked"); } });
  assert.ok(main.window());
  assert.deepEqual(main.quitLog, []);
});

// ---------- the window: what it is made with, where it opens, what it does on a crash ----------

async function startWith(opts) {
  delete require.cache[require.resolve("../main.js")];
  const main = loadMain(opts);
  await main.ready;
  return main;
}

const display = (x, y, width, height) => ({ bounds: { x, y, width, height: height + 40 }, workArea: { x, y, width, height } });
const placed = (main) => {
  const o = main.windowOptions();
  return { x: o.x, y: o.y, width: o.width, height: o.height };
};

test("the page gets no Node and its own context; only http(s) links leave the app, in the browser; the page cannot navigate away", async () => {
  const main = await startWith({});
  const prefs = main.windowOptions().webPreferences;
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.match(prefs.preload, /preload\.js$/);

  for (const url of ["https://example.com/a?b=1", "HTTP://example.com", "http://127.0.0.1:8080/x"]) {
    assert.deepEqual(main.windowOpen(url), { action: "deny" }, url);
  }
  const refused = ["file:///C:/Windows/System32/calc.exe", "javascript:alert(1)", "data:text/html,<b>x</b>", "ms-msdt:/id", "vscode://file/x", "\\\\server\\share", "about:blank", "ftp://example.com/"];
  for (const url of refused) assert.deepEqual(main.windowOpen(url), { action: "deny" }, url + " opens no window either");
  assert.deepEqual(main.externalLinks, ["https://example.com/a?b=1", "HTTP://example.com", "http://127.0.0.1:8080/x"], "only the http(s) ones go to the browser");

  const nav = { prevented: false, preventDefault() { this.prevented = true; } };
  main.emitWebContents("will-navigate", nav, "https://example.com/");
  assert.equal(nav.prevented, true);
});

test("a saved window position on a display that is gone is not used; one that is connected is, and kept on the screen", async () => {
  const one = [display(0, 0, 1920, 1040)];
  const two = [display(0, 0, 1920, 1040), display(1920, 0, 1920, 1040)];
  const cases = [
    // [what was saved, the displays now, what the window opens with]
    [{ x: 2200, y: 100, width: 1100, height: 750 }, one, { x: undefined, y: undefined, width: 1100, height: 750 }],   // the docked monitor is gone
    [{ x: 2200, y: 100, width: 1100, height: 750 }, two, { x: 2200, y: 100, width: 1100, height: 750 }],              // it is still there
    [{ x: 300, y: 200, width: 1100, height: 750 }, one, { x: 300, y: 200, width: 1100, height: 750 }],
    [{ x: 1800, y: 100, width: 1100, height: 750 }, one, { x: 820, y: 100, width: 1100, height: 750 }],               // mostly outside: moved in
    [{ x: 1850, y: 100, width: 1100, height: 750 }, one, { x: undefined, y: undefined, width: 1100, height: 750 }],   // 70 px at the edge cannot be grabbed
    [{ x: 100, y: -500, width: 1100, height: 750 }, one, { x: 100, y: 0, width: 1100, height: 750 }],                 // title bar above the screen
    [{ x: 100, y: 3000, width: 1100, height: 750 }, one, { x: undefined, y: undefined, width: 1100, height: 750 }],
    [{ x: -32000, y: -32000, width: 1100, height: 750 }, one, { x: undefined, y: undefined, width: 1100, height: 750 }],   // saved while minimized
    [{ x: 0, y: 0, width: 5000, height: 3000 }, one, { x: 0, y: 0, width: 1920, height: 1040 }],                      // larger than the screen: shrunk
    [{ width: 5000, height: 3000 }, one, { x: undefined, y: undefined, width: 1920, height: 1040 }],
    [{ x: 10, y: 10, width: 300, height: 100 }, one, { x: undefined, y: undefined, width: 1100, height: 750 }],       // below the minimum: ignored
  ];
  for (const [windowState, displays, expected] of cases) {
    const main = await startWith({ windowState, displays });
    assert.deepEqual(placed(main), expected, JSON.stringify(windowState) + " on " + displays.length + " display(s)");
  }
});

test("a window saved as maximized by an older version (the whole screen as its size) opens at the default size, maximized", async () => {
  const main = await startWith({ windowState: { x: -8, y: -8, width: 1936, height: 1056, maximized: true }, displays: [display(0, 0, 1920, 1040)] });
  assert.deepEqual(placed(main), { x: undefined, y: undefined, width: 1100, height: 750 });
  assert.equal(main.window().maximizeCalls, 1);
});

pcTest("the window state keeps the restored size while the window is maximized or minimized, not the screen-sized rectangle", async () => {
  const main = await startWith({});
  const w = main.window();
  w.bounds = { x: -8, y: -8, width: 1936, height: 1056 };        // what getBounds says while maximized
  w.normalBounds = { x: 300, y: 200, width: 1100, height: 750 };
  w.maximized = true;
  for (const event of ["maximize", "close"]) {
    fs.rmSync(path.join(main.paths.userData, "window-state.json"), { force: true });
    main.emitWindow(event);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(main.paths.userData, "window-state.json"), "utf8")),
      { x: 300, y: 200, width: 1100, height: 750, maximized: true }, event);
  }
  w.bounds = { x: -32000, y: -32000, width: 160, height: 28 };    // minimized, as Windows reports it
  w.maximized = false;
  main.emitWindow("close");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(main.paths.userData, "window-state.json"), "utf8")),
    { x: 300, y: 200, width: 1100, height: 750, maximized: false });
});

test("a page whose process crashed is loaded again, with a word to the user; not when it exited cleanly, and not three times in a minute", async () => {
  const main = await startWith({});
  main.emitWebContents("render-process-gone", {}, { reason: "clean-exit", exitCode: 0 });
  assert.deepEqual([main.reloads.length, main.messageBox.calls.length], [0, 0]);
  main.emitWebContents("render-process-gone", {}, { reason: "oom", exitCode: 1 });
  assert.equal(main.reloads.length, 1);
  assert.match(main.messageBox.calls[0].message, /loaded again/);
  main.emitWebContents("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
  main.emitWebContents("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
  assert.equal(main.reloads.length, 3);
  main.emitWebContents("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
  assert.equal(main.reloads.length, 3, "a page that crashes on every load is not reloaded for ever");
  assert.match(main.messageBox.calls[3].message, /keeps stopping/);
  // The refusal comes with the fourth crash, so it says "more than 3 times", not "3 times"; and
  // the reload message does not promise more than is true (the last moments before a crash can
  // be missing from the saved chats).
  assert.match(main.messageBox.calls[3].detail, /more than 3 times within a minute/);
  assert.doesNotMatch(main.messageBox.calls[3].detail, /stopped 3 times/);
  assert.match(main.messageBox.calls[0].detail, /last second may be lost/);
});

// ---------- the copies of the Zotero library that a stopped call leaves in the temp folder ----------

// librarytools.js can remove them (sweepCopies); the app has to ask: at start-up, and when the quit
// goes ahead (after a library worker has ended it is fileaccess-main.js: see test/library.test.js).
test("the app sweeps the library copies at start-up, once the window is up, and when the quit goes ahead (not while a tool still runs); a sweep that fails is not the app's failure", async (t) => {
  const { waitFor } = require("./helpers/mock-servers");
  const L = require("../librarytools");
  const fa = require("../fileaccess-main");
  const real = { sweep: L.sweepCopies, running: fa.anyRunning, closeAll: fa.closeAll };
  t.after(() => { L.sweepCopies = real.sweep; fa.anyRunning = real.running; fa.closeAll = real.closeAll; });
  // The start-up sweep of the test before this one is still on its way (it runs one turn after
  // the window is made).
  await new Promise((resolve) => setTimeout(resolve, 20));
  const calls = [];
  let main = null;
  let windowUp = null;
  L.sweepCopies = (opts) => {
    calls.push(opts === undefined ? "start-up" : JSON.stringify(opts));
    if (windowUp === null) windowUp = !!(main && main.window());
  };

  main = await start({});
  assert.ok(await waitFor(() => calls.length > 0, 2000), "no sweep at start-up");
  assert.deepEqual(calls, ["start-up"]);
  assert.equal(windowUp, true, "the window comes first");

  // Nothing runs: the quit goes ahead at once, and the copies of this app are swept with it.
  main.quit();
  assert.deepEqual([main.quitLog, calls.slice(1)], [["quit"], ['{"all":true}']]);

  // A tool still running: the quit is held back and sweeps nothing; the quit that follows does.
  fa.anyRunning = () => true;
  fa.closeAll = async () => {}; // the real one would also close the tools for the rest of this process
  const main2 = await start({});
  await waitFor(() => calls.length > 2, 2000);
  const before = calls.length;
  main2.quit();
  assert.deepEqual(main2.quitLog, ["prevented"]);
  assert.equal(calls.length, before, "a tool is still running: nothing is swept yet");
  assert.ok(await waitFor(() => main2.quitLog.length === 2, 2000), JSON.stringify(main2.quitLog));
  assert.deepEqual([main2.quitLog, calls.slice(before)], [["prevented", "quit"], ['{"all":true}']]);
  fa.anyRunning = real.running;

  // A second copy of the installed app opens no window and quits at once: it sweeps nothing.
  const n = calls.length;
  const second = await start(lock(false));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual([second.window(), calls.length], [null, n]);

  // A failing sweep (a folder in use, a temp folder that is gone) never reaches the app.
  L.sweepCopies = () => { throw new Error("the temp folder is not there"); };
  const main3 = await start({});
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(main3.window(), "start-up went on");
  assert.doesNotThrow(() => main3.quit());
  assert.deepEqual(main3.quitLog, ["quit"]);
});
