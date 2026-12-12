"use strict";
// The Mac's side of main.js, tested under plain Node: the process is made to say "darwin" (and "win32" and
// "linux", for the pins that Windows and Linux do not change) while main.js loads and while its events run,
// with the stand-in for Electron of test/helpers/electron-stub.js. What the stand-in does not have (the power
// monitor, the native theme, a real window's full-screen methods) is added to the window, or left out and
// shown not to matter. The tray indicator is a recorded stand-in, so that nothing here depends on indicator.js.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const Module = require("module");
const os = require("os");
const path = require("path");
const { loadMain } = require("./helpers/electron-stub");

const MAIN = require.resolve("../main.js");
const PRELOAD = require.resolve("../preload.js");
// Loaded before the platform is changed, so that what they work out when they load stays real.
const indicatorModule = require("../indicator");
const remoteModule = require("../remote");
const shellenv = require("../shellenv");
const { MOVE_FIRST, APPROVE } = require("../loginitem");
const hotkeyModule = require("../hotkey");

delete process.env.LLMCHAT_USER_DATA;

const made = [];
process.once("exit", () => {
  for (const dir of made) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* the OS cleans temp */ }
  }
});

function setPlatform(name) {
  const real = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: name, configurable: true });
  return () => Object.defineProperty(process, "platform", real);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await sleep(10);
  }
}
const closeEvent = () => ({ defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } });
const uiEvents = (main) => main.sent.filter((e) => e.channel === "ui:event").map((e) => e.data);

// Everything main.js loads is loaded once under the real platform first, so that a Mac's start-up below runs
// the modules as they are, and only main.js is loaded again for each test.
let warmed = null;
function warmUp() {
  if (!warmed) {
    warmed = (async () => {
      delete require.cache[MAIN];
      const main = loadMain({});
      await main.ready;
      delete require.cache[MAIN];
    })();
  }
  return warmed;
}

// The folders of a user: what app.getPath gives, and the calls that main.js makes on the app.
function makeHost(opts) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-mac-"));
  made.push(root);
  const dirs = {};
  for (const n of ["appData", "home", "downloads", "documents", "logs"]) {
    dirs[n] = path.join(root, n);
    fs.mkdirSync(dirs[n]);
  }
  if (opts.noLogs) delete dirs.logs;
  dirs.userData = path.join(dirs.appData, "local-llm-chat"); // what Electron gives before the app renames itself
  fs.mkdirSync(dirs.userData);
  if (opts.windowState) fs.writeFileSync(path.join(dirs.userData, "window-state.json"), JSON.stringify(opts.windowState));
  if (opts.hotkeyJson) fs.writeFileSync(path.join(dirs.userData, "hotkey.json"), JSON.stringify(opts.hotkeyJson));
  const log = [];
  const app = {
    isPackaged: false,
    getPath: (n) => { if (!dirs[n]) throw new Error("no stand-in for " + n); return dirs[n]; },
    setPath: (n, v) => { log.push(["setPath", n, v]); dirs[n] = v; fs.mkdirSync(v, { recursive: true }); },
    setName: (n) => { log.push(["setName", n]); },
    focus: (o) => { log.push(["focus", o]); },
    isInApplicationsFolder: () => true,
    setAboutPanelOptions: (o) => { log.push(["about", o]); },
    dock: { setIcon: (p) => { log.push(["dockIcon", p]); } },
  };
  if (opts.packaged) { app.isPackaged = true; app.requestSingleInstanceLock = () => true; }
  Object.assign(app, opts.app);
  return { root, dirs, app, log };
}

// The tray indicator, recorded: what it was made with, and what main.js asked it.
function fakeIndicator(rec) {
  return (deps) => {
    rec.deps = deps;
    rec.hidden = 0;
    return {
      keepsRunning: () => rec.keeps === true,
      hiddenToTray: () => { rec.hidden++; },
      onLauncherState() {},
      snapshot: () => ({ settings: {}, loginItem: deps.host.loginItem(), loginStatus: deps.host.loginItemStatus ? deps.host.loginItemStatus() : "" }),
      setSettings: () => ({}),
      start: () => Promise.resolve(false),
      dispose() { rec.disposed = (rec.disposed || 0) + 1; },
      owesGpu: () => rec.owes === true,
      releaseGpu: () => rec.releaseGate || Promise.resolve(),
    };
  };
}

// Starts main.js as `platform`, which stays the platform of the process until the test is over.
async function start(t, platform, o) {
  const opts = o || {};
  await warmUp();
  const host = makeHost(opts);
  const rec = { primes: 0, keeps: !!opts.keeps, owes: !!opts.owes };
  const realIndicator = indicatorModule.createIndicator;
  const realRemote = remoteModule.createRemote;
  const realPrime = shellenv.prime;
  indicatorModule.createIndicator = fakeIndicator(rec);
  remoteModule.createRemote = (o2) => { rec.remoteOpts = o2; return realRemote(o2); };
  shellenv.prime = () => { rec.primes++; if (opts.primeThrows) throw new Error("no shell"); return Promise.resolve(); };
  const restorePlatform = setPlatform(platform);
  t.after(() => { restorePlatform(); shellenv.prime = realPrime; });
  delete require.cache[MAIN];
  let main;
  try {
    main = loadMain({ app: host.app, displays: opts.displays, tray: opts.tray, hidden: opts.hidden });
  } finally {
    indicatorModule.createIndicator = realIndicator;
    remoteModule.createRemote = realRemote;
  }
  await main.ready;
  main.host = host;
  main.rec = rec;
  return main;
}

const item = (main, label, from) => {
  const find = (list) => {
    for (const i of list) {
      if (i.label === label) return i;
      if (i.submenu) { const r = find(i.submenu); if (r) return r; }
    }
    return null;
  };
  return find(from || main.menuTemplate());
};
const focusCalls = (main) => main.host.log.filter((l) => l[0] === "focus");

// ---------- who the app is: its name, its data folder, its About panel, its Dock icon ----------

test("macOS: the data folder is pinned first and the app then takes its name (so that no name can move the data)", async (t) => {
  const m = await start(t, "darwin");
  const calls = m.host.log.filter((l) => l[0] === "setPath" || l[0] === "setName");
  assert.deepEqual(calls, [
    ["setPath", "userData", path.join(m.host.dirs.appData, "local-llm-chat")],
    ["setName", "Local LLM Chat"],
  ]);
});

test("macOS: a data folder that the run was given (LLMCHAT_USER_DATA) is the one used, and the name is still set", async (t) => {
  const given = fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-given-"));
  made.push(given);
  process.env.LLMCHAT_USER_DATA = given;
  let m;
  try { m = await start(t, "darwin"); } finally { delete process.env.LLMCHAT_USER_DATA; }
  const calls = m.host.log.filter((l) => l[0] === "setPath" || l[0] === "setName");
  assert.deepEqual(calls, [["setPath", "userData", given], ["setName", "Local LLM Chat"]]);
});

test("pins win32 and linux: the app's name and data folder are not touched", async (t) => {
  for (const platform of ["win32", "linux"]) {
    const m = await start(t, platform);
    assert.deepEqual(m.host.log.filter((l) => ["setPath", "setName", "about", "dockIcon"].includes(l[0])), [], platform);
  }
});

test("macOS: the About panel says what the app is, with the version, the licence's copyright and no website (Linux only)", async (t) => {
  const m = await start(t, "darwin");
  const about = m.host.log.find((l) => l[0] === "about")[1];
  assert.deepEqual(about, {
    applicationName: "Local LLM Chat",
    applicationVersion: "9.9.9",
    copyright: "Copyright (c) 2026 Lior Lobel",
    credits: "MIT license. Chats and settings stay on this Mac.",
  });
  assert.ok(!("website" in about));
  assert.match(fs.readFileSync(path.join(__dirname, "..", "LICENSE"), "utf8"), /Copyright \(c\) 2026 Lior Lobel/);
});

test("macOS: a run from source gets the app's own icon in the Dock; the installed app has its own from the bundle", async (t) => {
  const src = await start(t, "darwin");
  assert.deepEqual(src.host.log.filter((l) => l[0] === "dockIcon"), [["dockIcon", path.join(__dirname, "..", "icon.png")]]);
  assert.ok(fs.existsSync(path.join(__dirname, "..", "icon.png")));
  const installed = await start(t, "darwin", { packaged: true });
  assert.deepEqual(installed.host.log.filter((l) => l[0] === "dockIcon"), []);
});

test("macOS: what a Mac does not have is no reason for the app not to start (no About call, no Dock, a PATH that fails)", async (t) => {
  const m = await start(t, "darwin", { app: { setAboutPanelOptions: undefined, dock: undefined }, primeThrows: true });
  assert.ok(m.window(), "the window is made");
  const err = console.error;
  console.error = () => {};
  t.after(() => { console.error = err; });
  const broken = await start(t, "darwin", { app: { setAboutPanelOptions: () => { throw new Error("no"); }, dock: { setIcon: () => { throw new Error("no"); } } } });
  assert.ok(broken.window());
});

test("macOS: the shell's PATH is asked for once, at start; never on Windows or Linux", async (t) => {
  const mac = await start(t, "darwin");
  assert.equal(mac.rec.primes, 1);
  for (const platform of ["win32", "linux"]) assert.equal((await start(t, platform)).rec.primes, 0, platform);
});

// ---------- the preload ----------

function loadPreload(platform) {
  const exposed = {};
  const invoked = [];
  const real = Module._load;
  Module._load = function (request, ...rest) {
    if (request === "electron") {
      return {
        contextBridge: { exposeInMainWorld: (name, api) => { exposed[name] = api; } },
        ipcRenderer: { invoke: (...a) => { invoked.push(a); return Promise.resolve({ ok: true }); }, on() {}, send() {}, sendSync: () => ({}) },
        webUtils: {},
      };
    }
    return real.call(this, request, ...rest);
  };
  const restore = setPlatform(platform);
  try {
    delete require.cache[PRELOAD];
    require(PRELOAD);
  } finally {
    restore();
    Module._load = real;
    delete require.cache[PRELOAD];
  }
  return { api: exposed.api, invoked };
}

test("the page is told the system it runs on (a missing platform is Windows' page)", () => {
  for (const platform of ["darwin", "win32", "linux"]) assert.equal(loadPreload(platform).api.platform, platform);
});

test("the page can set the look of the window's native parts, and open the download page, and nothing else is asked", async () => {
  const { api, invoked } = loadPreload("darwin");
  await api.setTheme("dark");
  await api.openUpdatePage("https://evil.example/");
  assert.deepEqual(invoked, [["app:set-theme", "dark"], ["update:open-page"]], "the page's address is not passed on");
});

// ---------- the window: closing it, bringing it back ----------

test("macOS: the red button hides the window and leaves the app in the Dock, with no tray setting needed", async (t) => {
  const m = await start(t, "darwin");
  const ev = closeEvent();
  m.emitWindow("close", ev);
  assert.equal(ev.defaultPrevented, true);
  assert.equal(m.window().visible, false);
  assert.equal(m.rec.hidden, 1);
  assert.equal(m.rec.deps.host.windowHidden(), true, "the app knows it hid the window");
  assert.deepEqual(m.quitLog, [], "and the app does not quit");
});

test("macOS: closing the window stops what it started (a reply is ended, as it is when the window closes elsewhere)", async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: "Hello" } }] }) + "\n\n");
    // and the answer goes on and on
  });
  const sockets = new Set();
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { for (const s of sockets) s.destroy(); server.close(); });
  const m = await start(t, "darwin");
  const id = "close-" + Math.random().toString(36).slice(2);
  const mine = () => m.sent.filter((e) => e.data && e.data.id === id);
  await m.invoke("chat:start", { id, baseUrl: "http://127.0.0.1:" + server.address().port, backend: "openai", model: "mock", messages: [{ role: "user", content: "hi" }], temperature: 0.7 });
  await until(() => mine().some((e) => e.channel === "chat-token"));
  assert.ok(!mine().some((e) => e.channel === "chat-done"), "still going");
  const ev = closeEvent();
  m.emitWindow("close", ev);
  await until(() => mine().some((e) => e.channel === "chat-done"));
  assert.equal(ev.defaultPrevented, true);
  assert.equal(m.window().visible, false);
});

test("macOS: in full screen the window leaves it first, and is hidden when it has", async (t) => {
  const m = await start(t, "darwin");
  const w = m.window();
  const calls = [];
  w.isFullScreen = () => true;
  w.setFullScreen = (on) => { calls.push(on); };
  const ev = closeEvent();
  m.emitWindow("close", ev);
  assert.equal(ev.defaultPrevented, true);
  assert.deepEqual(calls, [false]);
  assert.equal(w.visible, true, "not hidden while the Space is still there");
  m.emitWindow("leave-full-screen");
  assert.equal(w.visible, false);
  m.emitWindow("leave-full-screen");
  assert.equal(w.visible, false, "the wait is once");
});

test("macOS: quitting still quits: Cmd+Q is a close that is not turned into a hide", async (t) => {
  const m = await start(t, "darwin");
  m.quit();
  assert.deepEqual(m.quitLog, ["quit"]);
  const ev = closeEvent();
  m.emitWindow("close", ev);
  assert.equal(ev.defaultPrevented, false);
  assert.equal(m.window().visible, true);
  assert.equal(m.rec.hidden, 0);
});

test("pins win32 and linux: without the tray setting a close is a close; with it, the window is hidden, as before", async (t) => {
  for (const platform of ["win32", "linux"]) {
    const plain = await start(t, platform);
    const ev = closeEvent();
    plain.emitWindow("close", ev);
    assert.equal(ev.defaultPrevented, false, platform);
    assert.equal(plain.window().visible, true, platform);
    assert.equal(plain.rec.hidden, 0, platform);
    const kept = await start(t, platform, { keeps: true });
    const ev2 = closeEvent();
    kept.window().isFullScreen = () => true;
    kept.window().setFullScreen = () => { throw new Error("only a Mac leaves full screen first"); };
    kept.emitWindow("close", ev2);
    assert.equal(ev2.defaultPrevented, true, platform);
    assert.equal(kept.window().visible, false, platform);
    assert.equal(kept.rec.hidden, 1, platform);
  }
});

test("pins: the last window closing quits the app everywhere but on a Mac", async (t) => {
  const mac = await start(t, "darwin");
  mac.emitApp("window-all-closed");
  assert.deepEqual(mac.quitLog, []);
  for (const platform of ["win32", "linux"]) {
    const m = await start(t, platform);
    m.emitApp("window-all-closed");
    assert.deepEqual(m.quitLog, ["quit"], platform);
  }
});

test("macOS: a click on the Dock icon brings back a hidden window, in front, and shows it again as the app's", async (t) => {
  const m = await start(t, "darwin");
  m.emitWindow("close", closeEvent());
  assert.equal(m.rec.deps.host.windowHidden(), true);
  m.emitApp("activate");
  assert.equal(m.window().visible, true);
  assert.ok(m.window().focused >= 1);
  assert.deepEqual(focusCalls(m), [["focus", { steal: true }]]);
  assert.equal(m.rec.deps.host.windowHidden(), false);
});

test("macOS: a click on the Dock icon makes a window when there is none", async (t) => {
  const m = await start(t, "darwin");
  const first = m.window();
  m.emitWindow("closed");
  m.emitApp("activate");
  assert.notEqual(m.window(), first);
  assert.deepEqual(focusCalls(m), [["focus", { steal: true }]]);
});

test("macOS: nothing is brought back while the app is quitting (no window, no focus)", async (t) => {
  const m = await start(t, "darwin", { owes: true });
  let open;
  m.rec.releaseGate = new Promise((r) => { open = r; });
  const first = m.window();
  m.emitWindow("close", closeEvent());
  m.quit();
  assert.deepEqual(m.quitLog, ["prevented"], "the quit is waiting for the graphics setting");
  m.emitApp("activate");
  assert.equal(first.visible, false);
  assert.deepEqual(focusCalls(m), []);
  m.emitWindow("closed");
  m.emitApp("activate");
  m.emitApp("second-instance");
  assert.equal(m.window(), first, "no new window");
  open();
  await until(() => m.quitLog.length === 2);
  assert.deepEqual(m.quitLog, ["prevented", "quit"]);
});

test("macOS: starting the app again brings its window forward, in front; with no window, it makes one", async (t) => {
  const m = await start(t, "darwin", { packaged: true });
  const w = m.window();
  w.hide();
  w.minimized = true;
  m.emitApp("second-instance");
  assert.equal(w.minimized, false);
  assert.equal(w.visible, true);
  assert.deepEqual(focusCalls(m), [["focus", { steal: true }]]);
  m.emitWindow("closed");
  m.emitApp("second-instance");
  assert.notEqual(m.window(), w);
  assert.equal(focusCalls(m).length, 2);
});

test("pins win32: starting the app again brings the window forward without taking the focus from the system, and makes no window", async (t) => {
  const m = await start(t, "win32", { packaged: true });
  const w = m.window();
  w.minimized = true;
  m.emitApp("second-instance");
  assert.equal(w.minimized, false);
  assert.equal(w.focused, 1);
  assert.deepEqual(focusCalls(m), []);
  m.emitWindow("closed");
  m.emitApp("second-instance");
  assert.equal(m.window(), w);
  m.emitApp("activate");
  assert.equal(m.window(), w, "activate is a Mac's event; elsewhere it does nothing but make a missing window");
});

// ---------- where the window opens, and what is kept ----------

const display = (x, y, width, height) => ({ bounds: { x, y, width, height: height + y }, workArea: { x, y, width, height } });
const placed = (m) => { const o = m.windowOptions(); return { x: o.x, y: o.y, width: o.width, height: o.height }; };

test("a Mac's display: a window saved under the menu bar, or the notch, opens below it; on every system alike", async (t) => {
  const cases = [
    ["menu bar", [display(0, 25, 1440, 875)], { x: 100, y: 0, width: 900, height: 700 }, { x: 100, y: 25, width: 900, height: 700 }],
    ["notch", [display(0, 38, 1512, 944)], { x: 50, y: 0, width: 1000, height: 700 }, { x: 50, y: 38, width: 1000, height: 700 }],
    ["too big", [display(0, 25, 1440, 875)], { x: 0, y: 25, width: 3000, height: 2000 }, { x: 0, y: 25, width: 1440, height: 875 }],
  ];
  for (const platform of ["darwin", "win32"]) {
    for (const [name, displays, windowState, expected] of cases) {
      const m = await start(t, platform, { displays, windowState });
      assert.deepEqual(placed(m), expected, platform + " " + name);
    }
  }
});

test("two displays, one left of the main one (negative x): the window stays where it was, and a display that is gone falls back", async (t) => {
  const displays = [display(0, 25, 1440, 875), display(-1920, 0, 1920, 1055)];
  const left = await start(t, "darwin", { displays, windowState: { x: -1700, y: 100, width: 1000, height: 700 } });
  assert.deepEqual(placed(left), { x: -1700, y: 100, width: 1000, height: 700 });
  const gone = await start(t, "darwin", { displays: [display(0, 25, 1440, 875)], windowState: { x: -1700, y: 100, width: 1000, height: 700 } });
  assert.equal(gone.windowOptions().x, undefined, "no place: the system decides");
  assert.equal(gone.windowOptions().y, undefined);
  assert.equal(gone.windowOptions().width, 1000);
});

test("macOS: full screen is not kept (the next start is a normal window); the text size still is", async (t) => {
  const was = { x: 100, y: 80, width: 900, height: 600, maximized: false };
  const m = await start(t, "darwin", { windowState: was });
  const w = m.window();
  w.bounds = { x: 0, y: 0, width: 1440, height: 900 };
  w.isFullScreen = () => true;
  const file = path.join(m.host.dirs.userData, "window-state.json");
  m.emitWindow("maximize");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), was);
  item(m, "Bigger Text").click();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), Object.assign({}, was, { zoom: 1.1 }));
  w.isFullScreen = () => false;
  w.bounds = { x: 120, y: 90, width: 950, height: 640 };
  m.emitWindow("unmaximize");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { x: 120, y: 90, width: 950, height: 640, maximized: false, zoom: 1.1 });
});

test("pins win32: what the window is now is what is kept, whatever a full-screen call says", async (t) => {
  const m = await start(t, "win32", { windowState: { x: 100, y: 80, width: 900, height: 600, maximized: false } });
  const w = m.window();
  w.bounds = { x: 0, y: 0, width: 1440, height: 900 };
  w.isFullScreen = () => true;
  m.emitWindow("maximize");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(m.host.dirs.userData, "window-state.json"), "utf8")), { x: 0, y: 0, width: 1440, height: 900, maximized: false });
});

// ---------- keys ----------

test("macOS: Command+= with no Shift (the usual key for bigger text) steps once, and the menu keeps Command+Shift+=, minus and 0, so no key steps twice", async (t) => {
  const m = await start(t, "darwin");
  const press = (input) => {
    const ev = closeEvent();
    m.emitWebContents("before-input-event", ev, Object.assign({ type: "keyDown" }, input));
    return ev;
  };
  const sizes = () => m.zoomCalls.map((z) => Math.round(z * 10) / 10);
  // Not the page's: the menu's keys (Command+Shift+= is the item's own Cmd+Plus), Control, Option, a release, other keys.
  for (const input of [
    { meta: true, shift: true, key: "+", code: "Equal" },
    { meta: true, key: "-", code: "Minus" },
    { meta: true, key: "0", code: "Digit0" },
    { control: true, key: "=", code: "Equal" },
    { meta: true, alt: true, key: "=", code: "Equal" },
    { meta: true, key: "=", code: "Equal", type: "keyUp" },
    { meta: true, key: "a", code: "KeyA" },
    { key: "=", code: "Equal" },
  ]) assert.equal(press(input).defaultPrevented, false, JSON.stringify(input));
  assert.deepEqual(m.zoomCalls, []);
  // The page's: Command+= and the numpad plus. It is prevented, which keeps it from the menu as well.
  assert.equal(press({ meta: true, key: "=", code: "Equal" }).defaultPrevented, true);
  assert.deepEqual(sizes(), [1.1]);
  assert.equal(press({ meta: true, key: "+", code: "NumpadAdd" }).defaultPrevented, true);
  assert.deepEqual(sizes(), [1.1, 1.2]);
  // The menu's items still step, once each.
  item(m, "Bigger Text").click();
  item(m, "Smaller Text").click();
  item(m, "Normal Text Size").click();
  assert.deepEqual(sizes(), [1.1, 1.2, 1.3, 1.2, 1]);
});

test("pins win32 and linux: Ctrl with = - 0 changes the text size from the page's key handler, as before", async (t) => {
  for (const platform of ["win32", "linux"]) {
    const m = await start(t, platform);
    const ev = closeEvent();
    m.emitWebContents("before-input-event", ev, { type: "keyDown", control: true, key: "=" });
    assert.equal(ev.defaultPrevented, true, platform);
    assert.deepEqual(m.zoomCalls.map((z) => Math.round(z * 10) / 10), [1.1], platform);
    // On a US keyboard Ctrl+plus is Ctrl+Shift+= (key "+") and Ctrl+minus with Shift is key "_": both still step here.
    // The Shift guard of the macOS branch (the menu owns Command+Shift+=) must never reach these two platforms.
    const plus = closeEvent();
    m.emitWebContents("before-input-event", plus, { type: "keyDown", control: true, shift: true, key: "+" });
    assert.equal(plus.defaultPrevented, true, platform);
    assert.deepEqual(m.zoomCalls.map((z) => Math.round(z * 10) / 10), [1.1, 1.2], platform);
    const minus = closeEvent();
    m.emitWebContents("before-input-event", minus, { type: "keyDown", control: true, shift: true, key: "_" });
    assert.equal(minus.defaultPrevented, true, platform);
    assert.deepEqual(m.zoomCalls.map((z) => Math.round(z * 10) / 10), [1.1, 1.2, 1.1], platform);
    const other = closeEvent();
    m.emitWebContents("before-input-event", other, { type: "keyDown", control: true, key: "a" });
    assert.equal(other.defaultPrevented, false, platform);
  }
});

test("macOS: the key combination that brings the window up is held, and a press shows it in front and puts the cursor in the box", async (t) => {
  const m = await start(t, "darwin", { hotkeyJson: { accelerator: "Shift+Super+K", platform: "darwin" } });
  assert.ok(m.shortcuts.has("Shift+Super+K"));
  m.emitWindow("close", closeEvent());
  m.shortcuts.get("Shift+Super+K")();
  assert.equal(m.window().visible, true);
  assert.deepEqual(focusCalls(m), [["focus", { steal: true }]]);
  assert.deepEqual(uiEvents(m), [{ cmd: "focusInput" }]);
});

test("macOS: Settings takes a Mac's combination only, with the Mac's words", async (t) => {
  const m = await start(t, "darwin");
  const bad = await m.invoke("hotkey:set", "alt+shift+k");
  assert.deepEqual([bad.ok, bad.error], [false, hotkeyModule.NOT_ONE_MAC]);
  const spot = await m.invoke("hotkey:set", "cmd+space");
  assert.equal(spot.error, hotkeyModule.RESERVED_MAC["Super+Space"]);
  const ok = await m.invoke("hotkey:set", "cmd+shift+j");
  assert.deepEqual([ok.ok, ok.accelerator, ok.registered], [true, "Shift+Super+J", true]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(m.host.dirs.userData, "hotkey.json"), "utf8")), { accelerator: "Shift+Super+J", platform: "darwin" });
  assert.equal((await m.invoke("hotkey:get")).accelerator, "Shift+Super+J");
});

test("a combination that was set on Windows is shown on a Mac, and is not held", async (t) => {
  const m = await start(t, "darwin", { hotkeyJson: { accelerator: "Ctrl+Alt+K", platform: "win32" } });
  const s = await m.invoke("hotkey:get");
  assert.deepEqual([s.accelerator, s.registered, s.elsewhere], ["Ctrl+Alt+K", false, "win32"]);
  assert.equal(m.shortcuts.size, 0);
});

test("pins win32: the combination is held, a press shows the window without taking the focus, and the file is as it was", async (t) => {
  const m = await start(t, "win32", { hotkeyJson: { accelerator: "Alt+Shift+K" } });
  assert.ok(m.shortcuts.has("Alt+Shift+K"));
  m.window().hide();
  m.shortcuts.get("Alt+Shift+K")();
  assert.equal(m.window().visible, true);
  assert.deepEqual(focusCalls(m), []);
  assert.deepEqual(uiEvents(m), [{ cmd: "focusInput" }]);
  const bad = await m.invoke("hotkey:set", "ctrl+k");
  assert.equal(bad.error, hotkeyModule.NOT_ONE);
  await m.invoke("hotkey:set", "ctrl+alt+j");
  assert.equal(fs.readFileSync(path.join(m.host.dirs.userData, "hotkey.json"), "utf8"), JSON.stringify({ accelerator: "Ctrl+Alt+J" }));
});

// ---------- the menu ----------

test("macOS: the menu is a Mac's, and its commands reach the page", async (t) => {
  const m = await start(t, "darwin");
  assert.equal(m.menuTemplate()[0].label, "Local LLM Chat");
  for (const [label, cmd] of [["Settings...", "settings"], ["Check for Updates...", "checkUpdates"], ["Models", "models"], ["New Chat", "newChat"], ["Export Chat", "export"], ["Search Chats", "search"], ["Find in Chat", "find"]]) {
    m.sent.length = 0;
    item(m, label).click();
    assert.deepEqual(uiEvents(m), [{ cmd }], label);
  }
});

test("pins win32 and linux: the menu is the app's own, and a command goes to the focused window", async (t) => {
  for (const platform of ["win32", "linux"]) {
    const m = await start(t, platform);
    assert.deepEqual(m.menuTemplate().map((x) => x.label), ["&File", "&Edit", "&View"], platform);
    assert.equal(item(m, "Models"), null);
    assert.equal(item(m, "Settings..."), null);
    m.window().hide();
    item(m, "New Chat").click();
    assert.deepEqual(uiEvents(m), [{ cmd: "newChat" }], platform);
    assert.equal(m.window().visible, false, "the menu does not bring a window back");
    assert.deepEqual(focusCalls(m), []);
  }
});

test("macOS: a command from the menu brings a hidden window back first", async (t) => {
  const m = await start(t, "darwin");
  m.emitWindow("close", closeEvent());
  item(m, "New Chat").click();
  assert.equal(m.window().visible, true);
  assert.deepEqual(focusCalls(m), [["focus", { steal: true }]]);
  assert.deepEqual(uiEvents(m), [{ cmd: "newChat" }]);
});

test("macOS: a command from the menu brings a minimized window back, and does not run in one nobody can see", async (t) => {
  const m = await start(t, "darwin");
  const w = m.window();
  for (const [label, cmd] of [["New Chat", "newChat"], ["Settings...", "settings"]]) {
    m.sent.length = 0;
    m.host.log.length = 0;
    w.minimized = true;
    item(m, label).click();
    assert.equal(w.minimized, false, label);
    assert.equal(w.visible, true, label);
    assert.deepEqual(focusCalls(m), [["focus", { steal: true }]], label);
    assert.deepEqual(uiEvents(m), [{ cmd }], label);
  }
});

test("pins win32 and linux: a command from the menu leaves a minimized window as it was", async (t) => {
  for (const platform of ["win32", "linux"]) {
    const m = await start(t, platform);
    m.window().minimized = true;
    item(m, "New Chat").click();
    assert.equal(m.window().minimized, true, platform);
    assert.deepEqual(uiEvents(m), [{ cmd: "newChat" }], platform);
    assert.deepEqual(focusCalls(m), [], platform);
  }
});

test("macOS: a command that comes while the page is loading waits for it, once however often it was given", async (t) => {
  const m = await start(t, "darwin");
  m.setLoading(true);
  item(m, "Settings...").click();
  item(m, "Settings...").click();
  item(m, "New Chat").click();
  item(m, "Settings...").click();
  assert.deepEqual(uiEvents(m), []);
  m.setLoading(false);
  m.emitWebContents("did-finish-load");
  assert.deepEqual(uiEvents(m), [{ cmd: "settings" }, { cmd: "newChat" }, { cmd: "settings" }]);
  m.emitWebContents("did-finish-load");
  assert.equal(uiEvents(m).length, 3, "what was sent is not sent again");
});

test("macOS: a command with no window makes one, and is given to it when it has loaded", async (t) => {
  const m = await start(t, "darwin");
  const first = m.window();
  m.emitWindow("closed");
  item(m, "Export Chat").click();
  assert.notEqual(m.window(), first);
  assert.deepEqual(uiEvents(m), [], "not before the page is there");
  m.emitWebContents("did-finish-load");
  assert.deepEqual(uiEvents(m), [{ cmd: "export" }]);
});

test("macOS: no command is given while the app is quitting", async (t) => {
  const m = await start(t, "darwin", { owes: true });
  m.rec.releaseGate = new Promise(() => {});
  m.quit();
  item(m, "New Chat").click();
  assert.deepEqual(uiEvents(m), []);
});

// ---------- the tray icon, the login item, the log ----------

test("the status icon is a Windows tray or a Mac's menu bar item, and no Linux one", async (t) => {
  const table = [["win32", true, true], ["darwin", true, true], ["linux", true, false], ["win32", false, false], ["darwin", false, false]];
  for (const [platform, tray, supported] of table) {
    const m = await start(t, platform, { tray });
    assert.equal(m.rec.deps.supported, supported, platform + (tray ? " with a tray" : " without one"));
    assert.equal(m.rec.deps.platform, platform);
    assert.equal(m.rec.deps.host.platform, platform);
  }
});

test("the log is in ~/Library/Logs on a Mac, and with the data elsewhere (and wherever the Mac has no such folder)", async (t) => {
  const mac = await start(t, "darwin");
  assert.equal(mac.rec.deps.logDir, mac.host.dirs.logs);
  const bare = await start(t, "darwin", { noLogs: true });
  assert.equal(bare.rec.deps.logDir, path.join(bare.host.dirs.userData, "logs"));
  for (const platform of ["win32", "linux"]) {
    const m = await start(t, platform);
    assert.equal(m.rec.deps.logDir, path.join(m.host.dirs.userData, "logs"), platform);
  }
});

test("macOS: the icon's \"show the window\" brings it in front; Windows' does not take the focus", async (t) => {
  const mac = await start(t, "darwin");
  mac.window().hide();
  mac.rec.deps.host.showWindow();
  assert.equal(mac.window().visible, true);
  assert.deepEqual(focusCalls(mac), [["focus", { steal: true }]]);
  const win = await start(t, "win32");
  win.window().hide();
  win.rec.deps.host.showWindow();
  assert.equal(win.window().visible, true);
  assert.deepEqual(focusCalls(win), []);
});

test("macOS: the login item has no arguments, is read with its status, and the icon's menu can set it", async (t) => {
  const m = await start(t, "darwin", { packaged: true });
  const host = m.rec.deps.host;
  assert.deepEqual([host.loginItem(), host.loginItemStatus()], [false, "not-registered"]);
  host.setLoginItem(true);
  assert.deepEqual(m.loginSets, [{ openAtLogin: true }]);
  assert.deepEqual([host.loginItem(), host.loginItemStatus()], [true, "enabled"]);
  host.setLoginItem(false);
  assert.deepEqual(m.loginSets[1], { openAtLogin: false });
});

test("macOS: a login item that cannot be had is no error for the icon's menu", async (t) => {
  const m = await start(t, "darwin", { packaged: true, app: { isInApplicationsFolder: () => false, getLoginItemSettings: () => { throw new Error("no"); } } });
  const host = m.rec.deps.host;
  assert.doesNotThrow(() => host.setLoginItem(true));
  assert.deepEqual(m.loginSets, [], "from outside Applications, turning it on waits");
  assert.equal(host.loginItem(), false);
  assert.equal(host.loginItemStatus(), "");
});

test("macOS: the icon's login switch says why it was refused; it is quiet when it works, when it is turned off, and when it only waits for approval", async (t) => {
  const said = (m) => m.messageBox.calls.map((o) => o.message);
  const outside = await start(t, "darwin", { packaged: true, app: { isInApplicationsFolder: () => false } });
  outside.rec.deps.host.setLoginItem(true);
  assert.deepEqual(outside.loginSets, []);
  assert.deepEqual(said(outside), [MOVE_FIRST]);
  assert.equal(outside.messageBox.calls[0].title, "Local LLM Chat");
  outside.rec.deps.host.setLoginItem(false);
  assert.deepEqual(outside.loginSets, [{ openAtLogin: false }], "turning it off is always allowed");
  assert.deepEqual(said(outside), [MOVE_FIRST], "and says nothing");

  const refused = await start(t, "darwin", { packaged: true, app: { setLoginItemSettings: () => { throw new Error("The operation could not be completed"); } } });
  refused.rec.deps.host.setLoginItem(true);
  assert.equal(said(refused).length, 1);
  assert.match(said(refused)[0], /could not be changed: The operation could not be completed/);

  const fine = await start(t, "darwin", { packaged: true });
  fine.rec.deps.host.setLoginItem(true);
  assert.deepEqual(fine.loginSets, [{ openAtLogin: true }]);
  assert.deepEqual(said(fine), []);

  const waits = await start(t, "darwin", { packaged: true, app: { getLoginItemSettings: () => ({ openAtLogin: false, status: "requires-approval" }) } });
  waits.rec.deps.host.setLoginItem(true);
  assert.deepEqual(said(waits), [], "the wait for approval is a line of the menu already");
});

test("pins win32 and linux: the icon's login switch never opens a message box", async (t) => {
  for (const platform of ["win32", "linux"]) {
    const m = await start(t, platform, { packaged: true, app: { isInApplicationsFolder: () => false, setLoginItemSettings: () => { throw new Error("no"); } } });
    assert.doesNotThrow(() => m.rec.deps.host.setLoginItem(true), platform);
    assert.deepEqual(m.messageBox.calls, [], platform);
  }
});

test("pins win32 and linux: the login item carries --hidden, and the icon's menu sets it so", async (t) => {
  for (const platform of ["win32", "linux"]) {
    const m = await start(t, platform, { packaged: true });
    const host = m.rec.deps.host;
    host.setLoginItem(true);
    assert.deepEqual(m.loginSets, [{ openAtLogin: true, args: ["--hidden"] }], platform);
    assert.equal(host.loginItem(), true);
    assert.equal(host.loginItemStatus(), "", "no status outside a Mac");
  }
});

test("macOS: Settings turns the login item on from Applications, with no argument", async (t) => {
  const m = await start(t, "darwin", { packaged: true });
  const reply = await m.invoke("indicator:login", true);
  assert.deepEqual(m.loginSets, [{ openAtLogin: true }]);
  assert.equal(reply.loginItem, true);
  assert.ok(!("loginMessage" in reply));
  const off = await m.invoke("indicator:login", false);
  assert.deepEqual(m.loginSets[1], { openAtLogin: false });
  assert.equal(off.loginItem, false);
});

test("macOS: from a copy that is not in Applications, it is not turned on, and the page is told why; turning it off is always allowed", async (t) => {
  const m = await start(t, "darwin", { packaged: true, app: { isInApplicationsFolder: () => false } });
  const reply = await m.invoke("indicator:login", true);
  assert.deepEqual(m.loginSets, []);
  assert.equal(reply.loginMessage, MOVE_FIRST);
  assert.equal(reply.loginItem, false);
  const off = await m.invoke("indicator:login", false);
  assert.deepEqual(m.loginSets, [{ openAtLogin: false }]);
  assert.ok(!("loginMessage" in off));
});

test("macOS: where it cannot be told whether the copy is in Applications, the login item is turned on", async (t) => {
  for (const app of [{ isInApplicationsFolder: undefined }, { isInApplicationsFolder: () => { throw new Error("no"); } }]) {
    const m = await start(t, "darwin", { packaged: true, app });
    const reply = await m.invoke("indicator:login", true);
    assert.deepEqual(m.loginSets, [{ openAtLogin: true }]);
    assert.ok(!("loginMessage" in reply));
  }
});

test("macOS: a login item that waits for the user's approval says where to give it", async (t) => {
  const m = await start(t, "darwin", { packaged: true, app: { getLoginItemSettings: () => ({ openAtLogin: false, status: "requires-approval" }) } });
  const reply = await m.invoke("indicator:login", true);
  assert.equal(reply.loginMessage, APPROVE);
  assert.equal(reply.loginStatus, "requires-approval");
});

test("macOS: a system that refuses the login item gives the page a sentence, not an error", async (t) => {
  const m = await start(t, "darwin", { packaged: true, app: { setLoginItemSettings: () => { throw new Error("The operation could not be completed"); } } });
  const reply = await m.invoke("indicator:login", true);
  assert.match(reply.loginMessage, /could not be changed: The operation could not be completed/);
});

test("macOS: only a real true turns the login item on, and a copy run from source never registers itself", async (t) => {
  const m = await start(t, "darwin", { packaged: true });
  await m.invoke("indicator:login", "yes");
  assert.deepEqual(m.loginSets, [{ openAtLogin: false }]);
  const src = await start(t, "darwin");
  const reply = await src.invoke("indicator:login", true);
  assert.deepEqual(src.loginSets, []);
  assert.ok(!("loginMessage" in reply));
});

test("pins win32 and linux: Settings sets the login item with --hidden, only from the installed app, only for a real true", async (t) => {
  for (const platform of ["win32", "linux"]) {
    const src = await start(t, platform);
    await src.invoke("indicator:login", true);
    assert.deepEqual(src.loginSets, [], platform);
    const m = await start(t, platform, { packaged: true });
    const reply = await m.invoke("indicator:login", true);
    assert.deepEqual(m.loginSets, [{ openAtLogin: true, args: ["--hidden"] }], platform);
    assert.equal(reply.loginItem, true);
    assert.ok(!("loginMessage" in reply));
    await m.invoke("indicator:login", "yes");
    assert.deepEqual(m.loginSets[1], { openAtLogin: false, args: ["--hidden"] }, platform);
  }
});

// ---------- the look, updates ----------

test("macOS: the page can say light, dark or system for the native parts, and nothing else; elsewhere it is refused", async (t) => {
  const mac = await start(t, "darwin");
  for (const mode of ["light", "dark", "system"]) assert.deepEqual(await mac.invoke("app:set-theme", mode), { ok: true }, mode);
  for (const bad of ["blue", "", undefined, null, 5, { themeSource: "dark" }]) assert.deepEqual(await mac.invoke("app:set-theme", bad), { ok: false }, String(bad));
  for (const platform of ["win32", "linux"]) {
    const m = await start(t, platform);
    assert.deepEqual(await m.invoke("app:set-theme", "dark"), { ok: false }, platform);
  }
});

test("macOS: the installed app's update is manual; a copy run from source cannot update", async (t) => {
  const installed = await start(t, "darwin", { packaged: true });
  const s = await installed.invoke("update:get");
  assert.deepEqual([s.supported, s.platform, s.mode], [true, "darwin", "manual"]);
  const src = await start(t, "darwin");
  const q = await src.invoke("update:get");
  assert.deepEqual([q.supported, q.mode], [false, "manual"]);
  assert.match(q.why, /git/);
});

test("pins win32: the installed app updates itself, as before", async (t) => {
  const m = await start(t, "win32", { packaged: true });
  const s = await m.invoke("update:get");
  assert.deepEqual([s.supported, s.platform, s.mode], [true, "win32", "auto"]);
  const linux = await start(t, "linux", { packaged: true });
  assert.equal((await linux.invoke("update:get")).supported, false);
});

test("the download page opens in the browser, at the project's releases, whatever the page asks for", async (t) => {
  const url = "https://github.com/liorlobel/local-llm-chat/releases/latest";
  const m = await start(t, "darwin", { packaged: true });
  assert.deepEqual(await m.invoke("update:open-page"), { ok: true });
  assert.deepEqual(await m.invoke("update:open-page", "https://evil.example/"), { ok: true });
  assert.deepEqual(await m.invoke("update:open-page", { url: "file:///etc/passwd" }), { ok: true });
  assert.deepEqual(m.externalLinks, [url, url, url]);
  const pub = require("../package.json").build.publish[0];
  assert.equal(url, "https://github.com/" + pub.owner + "/" + pub.repo + "/releases/latest");
});

// ---------- the dialogs ----------

const FILE = { canceled: true };

test("macOS: the save and open sheets say what they are for, and a save sheet can make a folder", async (t) => {
  const m = await start(t, "darwin");
  m.saveDialog.answer = FILE;
  await m.invoke("storage:export-all", "{}");
  await m.invoke("export:chat", { defaultName: "a.md", content: "x" });
  await m.invoke("export:chat", { defaultName: "a.md", content: "x", html: "<p>x</p>" });
  await m.invoke("storage:pick-import");
  const [all, chat, page] = m.saveDialog.calls;
  assert.equal(all.title, "Export all chats");
  assert.equal(all.message, "Choose where to save all your chats.");
  assert.deepEqual(all.properties, ["createDirectory"]);
  assert.equal(all.defaultPath, path.join(m.host.dirs.documents, all.defaultPath.slice(m.host.dirs.documents.length + 1)));
  assert.equal(chat.title, "Export chat");
  assert.equal(chat.message, "Choose where to save this chat.");
  assert.deepEqual(chat.properties, ["createDirectory"]);
  assert.deepEqual(chat.filters, [{ name: "Markdown", extensions: ["md"] }]);
  assert.equal(page.filters.length, 2, "a web page is offered when the page sends one");
  const open = m.openDialog.calls[0];
  assert.equal(open.title, "Import chats");
  assert.equal(open.message, "Choose a chat file (.json) to import.");
  assert.deepEqual(open.properties, ["openFile"], "an open sheet gets no folder-making");
});

test("pins win32 and linux: the sheets are asked for exactly what they were (no message, no extra property)", async (t) => {
  for (const platform of ["win32", "linux"]) {
    const m = await start(t, platform);
    await m.invoke("storage:export-all", "{}");
    await m.invoke("export:chat", { defaultName: "a.md", content: "x" });
    await m.invoke("storage:pick-import");
    assert.deepEqual(Object.keys(m.saveDialog.calls[0]), ["title", "defaultPath", "filters"], platform);
    assert.deepEqual(Object.keys(m.saveDialog.calls[1]), ["title", "defaultPath", "filters"], platform);
    assert.deepEqual(Object.keys(m.openDialog.calls[0]), ["title", "properties", "filters"], platform);
    assert.deepEqual(m.openDialog.calls[0].properties, ["openFile"]);
  }
});

// ---------- remote control, and keeping the Mac awake ----------

test("remote control is told the platform, and a phone's arrival and departure still slow and unslow the window", async (t) => {
  for (const platform of ["darwin", "win32"]) {
    const m = await start(t, platform);
    assert.equal(m.rec.remoteOpts.platform, platform);
    m.rec.remoteOpts.bridge.clients(2);
    m.rec.remoteOpts.bridge.clients(0);
    assert.deepEqual(m.throttles, [false, true], platform);
  }
});

test("without the power-save blocker (which the stand-in does not have) a start, a reply and a quit are as before", async (t) => {
  const m = await start(t, "darwin");
  m.quit();
  assert.deepEqual(m.quitLog, ["quit"]);
  assert.equal(m.rec.disposed, 1);
});

test("pins win32: a copy started hidden (the login item of Windows) is made without a window, and nothing takes the focus", async (t) => {
  const m = await start(t, "win32", { hidden: true });
  assert.equal(m.windowOptions().show, false);
  assert.deepEqual(focusCalls(m), []);
});

// ---------- a model server on the network that cannot be reached ----------

// A chat turn whose connection fails with error (what a refused route looks like), to the server at baseUrl: the
// words of the error that the page is given.
async function chatError(t, platform, baseUrl, error) {
  const { EventEmitter } = require("events");
  const m = await start(t, platform);
  const real = http.request;
  http.request = () => {
    const req = new EventEmitter();
    req.end = () => { setImmediate(() => req.emit("error", error)); };
    return req;
  };
  const id = "unreach-" + Math.random().toString(36).slice(2);
  const mine = () => m.sent.filter((e) => e.data && e.data.id === id);
  try {
    await m.invoke("chat:start", { id, baseUrl, backend: "openai", model: "mock", messages: [{ role: "user", content: "hi" }], temperature: 0.7 });
    await until(() => mine().some((e) => e.channel === "chat-error" || e.channel === "chat-done"));
  } finally { http.request = real; }
  const failed = mine().find((e) => e.channel === "chat-error");
  assert.ok(failed, "the turn ended with an error");
  return failed.data.error;
}
const withCode = (message, code) => Object.assign(new Error(message), { code });
const fetchFailed = (code) => Object.assign(new TypeError("fetch failed"), { cause: withCode("connect " + code + " 192.168.1.20:8080", code) });
const LAN_HINT = " macOS may be blocking local network access for this app (System Settings > Privacy & Security > Local Network).";

test("macOS: a model server on the network that gives no route says the Local Network permission may be off; one on this computer, or another failure, does not", async (t) => {
  const lan = "http://192.168.1.20:8080";
  assert.equal(await chatError(t, "darwin", lan, withCode("connect EHOSTUNREACH 192.168.1.20:8080", "EHOSTUNREACH")), "connect EHOSTUNREACH 192.168.1.20:8080" + LAN_HINT);
  assert.equal(await chatError(t, "darwin", "http://studio.local:1234", fetchFailed("EHOSTUNREACH")), "fetch failed (EHOSTUNREACH)" + LAN_HINT);
  for (const base of ["http://127.0.0.1:8080", "http://localhost:1234", "http://[::1]:8080", "http://127.1.2.3:80"]) {
    assert.equal(await chatError(t, "darwin", base, fetchFailed("EHOSTUNREACH")), "fetch failed (EHOSTUNREACH)", base);
  }
  for (const code of ["ECONNREFUSED", "ETIMEDOUT", "ENETUNREACH"]) {
    assert.equal(await chatError(t, "darwin", lan, fetchFailed(code)), "fetch failed (" + code + ")", code);
  }
});

test("pins win32 and linux: the error of a server that gives no route is the words it always was, with no Mac sentence", async (t) => {
  for (const platform of ["win32", "linux"]) {
    for (const base of ["http://192.168.1.20:8080", "http://127.0.0.1:8080"]) {
      assert.equal(await chatError(t, platform, base, withCode("connect EHOSTUNREACH 192.168.1.20:8080", "EHOSTUNREACH")), "connect EHOSTUNREACH 192.168.1.20:8080", platform + " " + base);
      assert.equal(await chatError(t, platform, base, fetchFailed("EHOSTUNREACH")), "fetch failed (EHOSTUNREACH)", platform + " " + base);
    }
    assert.equal(await chatError(t, platform, "http://192.168.1.20:8080", Object.assign(new Error(""), { code: "EHOSTUNREACH" })), "Could not connect to the server (EHOSTUNREACH).", platform);
  }
});
