"use strict";
// The status icon in the tray (indicator.js). Everything it touches is a fake here: the Electron
// classes, the server (listener, health, models, slots), the graphics routing and the launchers.
// No port is opened, no process is started, and the NVIDIA setting is never written.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const trayicons = require("../trayicons");
const { createIndicator, cleanSettings, DEFAULTS, tailLines } = require("../indicator");

const WIN = process.platform === "win32";
const POPUP = "Something else is using the GPU";
const dirs = [];
process.once("exit", () => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* the OS cleans temp */ } } });
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };

// ---------- the fakes ----------

function fakeElectron() {
  const trays = [];
  const notifications = [];
  class Tray {
    constructor(image) { this.image = image; this.tooltip = ""; this.handlers = {}; this.destroyed = false; this.popped = []; trays.push(this); }
    on(name, fn) { (this.handlers[name] = this.handlers[name] || []).push(fn); }
    emit(name) { for (const fn of this.handlers[name] || []) fn(); }
    setImage(image) { this.image = image; }
    setToolTip(t) { this.tooltip = t; }
    popUpContextMenu(menu) { this.popped.push(menu); }
    destroy() { this.destroyed = true; }
  }
  class Notification {
    constructor(o) { this.options = o; this.handlers = {}; this.shown = false; notifications.push(this); }
    on(name, fn) { (this.handlers[name] = this.handlers[name] || []).push(fn); }
    show() { this.shown = true; }
    click() { for (const fn of this.handlers.click || []) fn(); }
    static isSupported() { return Notification.supported !== false; }
  }
  Notification.supported = true;
  // An image knows which kind it was drawn as: the bitmap is compared with each kind's.
  const nativeImage = {
    createFromBitmap: (buffer) => ({ kind: trayicons.KINDS.find((k) => trayicons.draw(k, 16).equals(buffer)), addRepresentation() {} }),
  };
  const Menu = { buildFromTemplate: (template) => ({ template }) };
  return { Tray, Notification, nativeImage, Menu, trays, notifications };
}

function fakeLaunchers(dir) {
  const cfg = {
    port: 18080, serverProcess: "llama-server", error: "", logDir: "",
    launchers: [
      { id: "qwen4", name: "Qwen4-35B-A3B", match: "qwen4", script: path.join(dir, "q.ps1"), log: "qwen4.log" },
      { id: "inkling", name: "Inkling-2-Mini", match: "inkling", script: path.join(dir, "i.ps1"), log: "inkling.log" },
    ],
  };
  const calls = [];
  const l = {
    cfg, calls,
    startResult: { ok: true },
    stopResult: { ok: true },
    getConfig: () => cfg,
    start: async (id) => { calls.push(["start", id]); return l.startResult; },
    stop: async (o) => { calls.push(["stop", o]); return l.stopResult; },
    openFile: async () => { calls.push(["openFile"]); return { ok: true }; },
    logPaths: (c, x) => ({ dir, server: path.join(dir, x.log), start: path.join(dir, "chat-start.log"), startErr: path.join(dir, "chat-start.err.log") }),
  };
  return l;
}

// The "server" the fake sys answers from: change it, then poll.
function fakeWorld() {
  const w = {
    pid: 0, image: "llama-server.exe", health: "ready", ids: ["Qwen4-35B-A3B-Q3.gguf"], answering: false, unknown: false, exe: false,
    imageCalls: 0, pidCalls: 0,
    up(opts) { Object.assign(w, { pid: 4242, image: "llama-server.exe", health: "ready", answering: false }, opts); },
    down() { w.pid = 0; },
  };
  w.sys = {
    supported: true,
    listenerPid: async () => { w.pidCalls++; return w.unknown ? null : w.pid; },
    imageName: async () => { w.imageCalls++; return w.image; },
    health: async () => w.health,
    models: async () => w.ids,
    slots: async () => w.answering,
    exeRunning: async () => w.exe,
  };
  return w;
}

function fakeGpu() {
  const g = { calls: [], fail: null, hold: false, pending: [], used: 14000, holderRows: [], memText: "GPU memory: 14000 of 16303 MiB" };
  g.router = {
    apply(mode) {
      g.calls.push(mode);
      if (g.hold) return new Promise((resolve, reject) => g.pending.push({ resolve: () => resolve("ok " + mode), reject }));
      return g.fail ? Promise.reject(new Error(g.fail)) : Promise.resolve("0x10F9DC80=0x00000000");
    },
  };
  g.usedMiB = async () => g.used;
  g.memoryText = async () => g.memText;
  g.holders = async () => g.holderRows;
  return g;
}

// A whole rig: an indicator over fakes, with a throwaway folder for its files.
function rig(opts) {
  const o = opts || {};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-ind-"));
  dirs.push(dir);
  const electron = fakeElectron();
  const launchers = fakeLaunchers(dir);
  if (o.noModels) launchers.cfg.launchers = [];
  const world = fakeWorld();
  if (o.unsupported) world.sys.supported = false;
  const gpu = fakeGpu();
  const settingsFile = path.join(dir, "indicator.json");
  if (o.settings) fs.writeFileSync(settingsFile, JSON.stringify(o.settings));
  const hostCalls = [];
  const host = {
    packaged: o.packaged === true,
    focused: false,
    login: false,
    showWindow: () => hostCalls.push("show"),
    quit: () => hostCalls.push("quit"),
    windowFocused: () => host.focused,
    hidden: false,
    windowHidden: () => host.hidden,
    openPath: (p) => hostCalls.push("open " + p),
    loginItem: () => host.login,
    setLoginItem: (on) => { host.login = on; hostCalls.push("login " + on); },
  };
  const clock = { t: 1000000 };
  const make = () => createIndicator({
    electron: { Tray: electron.Tray, Menu: electron.Menu, nativeImage: electron.nativeImage, Notification: electron.Notification },
    launchers, host, sys: world.sys, gpu, settingsFile, logDir: path.join(dir, "logs"),
    autoPoll: o.autoPoll === true, now: () => clock.t, supported: o.unsupported ? false : true,
  });
  const t = { dir, electron, launchers, world, gpu, host, hostCalls, clock, settingsFile, make, ind: make() };
  t.tray = () => electron.trays[electron.trays.length - 1];
  t.titles = () => electron.notifications.map((n) => n.options.title);
  t.note = (title) => electron.notifications.find((n) => n.options.title === title);
  t.kind = () => t.tray().image.kind;
  t.item = (start) => t.ind.menuTemplate().find((m) => m.label && m.label.startsWith(start));
  return t;
}

// ---------- settings ----------

test("settings: defaults, wrong types ignored, numbers clamped", () => {
  assert.deepEqual(cleanSettings(undefined), DEFAULTS);
  assert.deepEqual(cleanSettings("x"), DEFAULTS);
  assert.deepEqual(cleanSettings([1, 2]), DEFAULTS);
  assert.deepEqual(cleanSettings({ tray: "yes", keepRunning: 1, gpuRouting: null, gpuIdle: "Intel", vramWarnMiB: "big", notices: {} }), DEFAULTS);
  const c = cleanSettings({ tray: false, keepRunning: true, gpuRouting: true, gpuIdle: "Auto", vramWarnMiB: 1e9, notices: false, hintShown: true, evil: 1 });
  assert.deepEqual(c, { tray: false, keepRunning: true, gpuRouting: true, gpuIdle: "Auto", vramWarnMiB: 100000, notices: false, hintShown: true });
  assert.equal(cleanSettings({ vramWarnMiB: -5 }).vramWarnMiB, 0);
  assert.equal(cleanSettings({ vramWarnMiB: 250.6 }).vramWarnMiB, 251);
  assert.equal(cleanSettings({ vramWarnMiB: NaN }).vramWarnMiB, 400);
});

test("what is risky is off by default: keep running, graphics routing, start with Windows", async () => {
  assert.equal(DEFAULTS.keepRunning, false);
  assert.equal(DEFAULTS.gpuRouting, false);
  const t = rig({ packaged: true });
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  t.world.down();
  await t.ind.pollOnce();
  assert.deepEqual(t.gpu.calls, [], "the graphics setting is not touched");
  assert.equal(t.hostCalls.filter((c) => c.startsWith("login")).length, 0, "start with Windows is never switched on by the indicator");
  assert.equal(t.ind.keepsRunning(), false);
});

test("settings are saved to indicator.json and read again by the next run", async () => {
  const t = rig();
  await t.ind.start();
  const snap = await t.ind.setSettings({ keepRunning: true, gpuIdle: "Auto", vramWarnMiB: 800, notices: false, evil: 1, hintShown: true });
  assert.equal(snap.settings.keepRunning, true);
  assert.equal(snap.settings.gpuIdle, "Auto");
  assert.equal(snap.settings.vramWarnMiB, 800);
  assert.equal(snap.settings.evil, undefined);
  const onDisk = JSON.parse(fs.readFileSync(t.settingsFile, "utf8"));
  assert.deepEqual(onDisk, snap.settings);
  assert.equal(fs.existsSync(t.settingsFile + ".tmp"), false, "no half-written file is left");
  const again = t.make();
  assert.deepEqual(again.snapshot().settings, snap.settings);
});

test("a broken indicator.json gives the defaults", () => {
  const t = rig();
  fs.writeFileSync(t.settingsFile, "{not json");
  assert.deepEqual(t.make().snapshot().settings, DEFAULTS);
});

test("the one-time hint cannot be switched back on from the page", async () => {
  const t = rig();
  await t.ind.start();
  t.ind.hiddenToTray();
  assert.equal(t.ind.snapshot().settings.hintShown, true);
  const snap = await t.ind.setSettings({ hintShown: false });
  assert.equal(snap.settings.hintShown, true);
});

// ---------- when the icon is there ----------

test("the icon appears when launchers.json has a model, and not before", async () => {
  const none = rig({ noModels: true });
  assert.equal(await none.ind.start(), false);
  assert.equal(none.electron.trays.length, 0);
  assert.equal(none.ind.snapshot().hasLaunchers, false);
  assert.equal(none.ind.keepsRunning(), false);

  const t = rig();
  assert.equal(await t.ind.start(), true);
  assert.equal(t.electron.trays.length, 1);
  assert.equal(t.kind(), "stopped");
  assert.equal(t.ind.snapshot().shown, true);
});

test("the icon stays off outside Windows and while the tray program (LLM Tray.exe) runs", async () => {
  const off = rig({ unsupported: true });
  assert.equal(await off.ind.start(), false);
  assert.equal(off.ind.snapshot().supported, false);

  const t = rig();
  t.world.exe = true;
  assert.equal(await t.ind.start(), false);
  assert.equal(t.electron.trays.length, 0);
  assert.equal(t.ind.snapshot().blockedBy, "LLM Tray.exe");
  t.world.exe = false;
  assert.equal(await t.ind.refreshActive(), true);
  assert.equal(t.electron.trays.length, 1);
  assert.equal(t.ind.snapshot().blockedBy, "");
  // and when it starts later, this one goes away
  t.world.exe = true;
  assert.equal(await t.ind.refreshActive(), false);
  assert.equal(t.electron.trays[0].destroyed, true);
});

test("Show the icon off removes it, and on brings it back; closing keeps running only with an icon", async () => {
  const t = rig();
  await t.ind.start();
  await t.ind.setSettings({ keepRunning: true });
  assert.equal(t.ind.keepsRunning(), true);
  await t.ind.setSettings({ tray: false });
  assert.equal(t.electron.trays[0].destroyed, true);
  assert.equal(t.ind.keepsRunning(), false, "no icon: the window's close is a close");
  assert.equal(t.ind.snapshot().shown, false);
  await t.ind.setSettings({ tray: true });
  assert.equal(t.electron.trays.length, 2);
  assert.equal(t.ind.keepsRunning(), true);
});

test("a copy with the icon switched off in indicator.json starts without one", async () => {
  const t = rig({ settings: { tray: false } });
  assert.equal(await t.ind.start(), false);
  assert.equal(t.electron.trays.length, 0);
});

test("if the icon goes away while the window is hidden in the tray, the window is shown (never an invisible app)", async () => {
  const t = rig();
  await t.ind.start();
  t.host.hidden = true;
  t.world.exe = true;                       // the separate tray program starts
  assert.equal(await t.ind.refreshActive(), false);
  assert.deepEqual(t.hostCalls, ["show"]);
  const v = rig();
  await v.ind.start();
  v.world.exe = true;
  await v.ind.refreshActive();
  assert.deepEqual(v.hostCalls, [], "a visible window is left alone");
  // and switching the icon off from Settings (the window is in front) shows nothing either
  const w = rig();
  await w.ind.start();
  await w.ind.setSettings({ tray: false });
  assert.deepEqual(w.hostCalls, []);
});

test("a notification area that cannot take the icon leaves no icon, and keep running does not apply", async () => {
  const t = rig({ settings: { keepRunning: true } });
  t.electron.Tray = class { constructor() { throw new Error("no notification area"); } };
  const ind = createIndicator({
    electron: { Tray: t.electron.Tray, Menu: t.electron.Menu, nativeImage: t.electron.nativeImage, Notification: t.electron.Notification },
    launchers: t.launchers, host: t.host, sys: t.world.sys, gpu: t.gpu, settingsFile: t.settingsFile, logDir: path.join(t.dir, "logs"),
    autoPoll: false, now: () => t.clock.t, supported: true,
  });
  assert.equal(await ind.start(), false);
  assert.equal(ind.isShown(), false);
  assert.equal(ind.keepsRunning(), false);
  assert.match(fs.readFileSync(path.join(t.dir, "logs", "indicator.log"), "utf8"), /the icon could not be made: no notification area/);
});

test("dispose takes the icon away", async () => {
  const t = rig();
  await t.ind.start();
  t.ind.dispose();
  assert.equal(t.tray().destroyed, true);
  assert.equal(t.ind.isShown(), false);
});

// ---------- the states ----------

test("the icon follows the server: stopped, loading, ready, answering, not answering, another program", async () => {
  const t = rig();
  await t.ind.start();
  await t.ind.pollOnce();
  assert.equal(t.kind(), "stopped");
  assert.equal(t.tray().tooltip, "Local LLM: stopped");

  t.world.up({ health: "loading" });
  await t.ind.pollOnce();
  assert.equal(t.ind.state().state, "loading");
  assert.equal(t.kind(), "loading");
  assert.equal(t.tray().tooltip, "Local LLM: loading the model");

  t.world.up({ health: "ready" });
  await t.ind.pollOnce();
  assert.equal(t.kind(), "ready");
  assert.equal(t.tray().tooltip, "Local LLM: Qwen4-35B-A3B, ready");

  t.world.answering = true;
  await t.ind.pollOnce();
  assert.equal(t.kind(), "busy");
  assert.equal(t.tray().tooltip, "Local LLM: Qwen4-35B-A3B, ready, answering");
  t.world.answering = false;
  await t.ind.pollOnce();
  assert.equal(t.kind(), "ready");

  t.world.up({ health: "wedged" });
  await t.ind.pollOnce();
  assert.equal(t.ind.state().state, "unresponsive");
  assert.equal(t.kind(), "loading");
  assert.match(t.tray().tooltip, /not answering/);

  t.world.up({ pid: 777, image: "chrome.exe" });
  await t.ind.pollOnce();
  assert.equal(t.ind.state().state, "other");
  assert.equal(t.kind(), "other");
  assert.equal(t.tray().tooltip, "Local LLM: port 18080 is used by another program");

  t.world.down();
  await t.ind.pollOnce();
  assert.equal(t.kind(), "stopped");
});

test("the server's name is matched with or without .exe and in any case", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up({ image: "LLAMA-SERVER" });
  await t.ind.pollOnce();
  assert.equal(t.ind.state().state, "ready");
});

test("when the port cannot be read nothing is concluded", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  t.world.unknown = true;
  await t.ind.pollOnce();
  assert.equal(t.ind.state().state, "ready", "the last state stands");
  assert.equal(t.titles().includes("The server stopped"), false);
});

test("the program's name is looked up once for a process, not on every poll", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  await t.ind.pollOnce();
  await t.ind.pollOnce();
  assert.equal(t.world.imageCalls, 1);
  t.world.up({ pid: 5000 });
  await t.ind.pollOnce();
  assert.equal(t.world.imageCalls, 2);
});

test("the model's name comes from what the server lists, the way the Models button reads it", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up({ ids: ["Inkling-2-Mini-Q3_K_XL.gguf"] });
  await t.ind.pollOnce();
  assert.equal(t.ind.state().modelName, "Inkling-2-Mini");
  assert.equal(t.ind.state().currentId, "inkling");
  t.world.up({ pid: 4243, ids: ["some-other-model.gguf"] });
  await t.ind.pollOnce();
  assert.equal(t.ind.state().modelName, "some-other-model.gguf");
});

test("while a launcher runs and nothing listens yet, the icon is amber (starting)", async () => {
  const t = rig();
  await t.ind.start();
  t.ind.onLauncherState({ phase: "starting", id: "inkling", name: "Inkling-2-Mini" });
  await t.ind.pollOnce();
  assert.equal(t.ind.state().state, "starting");
  assert.equal(t.kind(), "loading");
  assert.equal(t.ind.state().currentId, "inkling");
  assert.equal(t.ind.state().modelName, "Inkling-2-Mini");
  t.world.up({ health: "loading" });
  await t.ind.pollOnce();
  t.world.up({ health: "ready", ids: ["Inkling-2-Mini.gguf"] });
  t.ind.onLauncherState({ phase: "ready" });
  await t.ind.pollOnce();
  assert.equal(t.ind.state().state, "ready");
  assert.equal(t.ind.state().phase, "idle");
});

// ---------- notices ----------

test("Model loaded is said when loading ends, with the model's name, quietly", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up({ health: "loading" });
  await t.ind.pollOnce();
  assert.deepEqual(t.titles(), []);
  t.world.up({ health: "ready" });
  await t.ind.pollOnce();
  assert.deepEqual(t.titles(), ["Model loaded"]);
  const n = t.note("Model loaded");
  assert.equal(n.options.body, "Qwen4-35B-A3B is ready.");
  assert.equal(n.options.silent, true);
  assert.equal(n.shown, true);
});

test("a model that was already running when the app started is not announced", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  assert.deepEqual(t.titles(), []);
});

test("a server that disappears by itself is reported with the end of its log; an unload from here is not", async () => {
  const t = rig();
  await t.ind.start();
  fs.writeFileSync(path.join(t.dir, "qwen4.log"), "line one\n\u001b[31mred line\u001b[0m\n\nCUDA error: out of memory\nshutting down\n");
  t.world.up();
  await t.ind.pollOnce();
  t.world.down();
  await t.ind.pollOnce();
  assert.deepEqual(t.titles(), ["The server stopped"]);
  const n = t.note("The server stopped");
  assert.match(n.options.body, /It was not stopped from here\./);
  assert.match(n.options.body, /red line\nCUDA error: out of memory\nshutting down$/);
  assert.doesNotMatch(n.options.body, /\u001b/);
  assert.equal(n.options.silent, false, "a warning has its sound");
  n.click();
  assert.equal(t.hostCalls.some((c) => c.startsWith("open ") && c.endsWith("qwen4.log")), true, "clicking opens the log");

  const u = rig();
  await u.ind.start();
  u.world.up();
  await u.ind.pollOnce();
  u.ind.onLauncherState({ phase: "stopping" });
  u.world.down();
  u.ind.onLauncherState({ phase: "unloaded" });
  await u.ind.pollOnce();
  assert.deepEqual(u.titles(), [], "asked for here: no warning");
  // and the next time it stops by itself, it is reported again
  u.world.up();
  await u.ind.pollOnce();
  u.world.down();
  await u.ind.pollOnce();
  assert.deepEqual(u.titles(), ["The server stopped"]);
});

test("a switch of model (stop, then start) is not a server that stopped", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  t.ind.onLauncherState({ phase: "stopping" });
  t.world.down();
  await t.ind.pollOnce();
  t.ind.onLauncherState({ phase: "starting", id: "inkling", name: "Inkling-2-Mini" });
  await t.ind.pollOnce();
  assert.deepEqual(t.titles(), []);
  assert.equal(t.ind.state().state, "starting");
});

test("a launcher that fails is reported with the launcher's reason", async () => {
  const t = rig();
  await t.ind.start();
  t.ind.onLauncherState({ phase: "starting", id: "qwen4", name: "Qwen4-35B-A3B" });
  t.ind.onLauncherState({ phase: "failed", message: "Not enough free GPU memory.\nsecond line" });
  assert.deepEqual(t.titles(), ["The server did not start"]);
  assert.equal(t.note("The server did not start").options.body, "Not enough free GPU memory.\nsecond line");
  t.ind.onLauncherState({ phase: "failed" });
  assert.match(t.electron.notifications[1].options.body, /No reason was written/);
  assert.equal(t.ind.state().phase, "idle");
});

test("junk launcher events are ignored", async () => {
  const t = rig();
  await t.ind.start();
  for (const e of [null, undefined, 5, {}, { phase: 3 }]) t.ind.onLauncherState(e);
  assert.equal(t.ind.state().phase, "idle");
});

test("notices off, an unsupported system, or a window in front say nothing", async () => {
  const off = rig({ settings: { notices: false } });
  await off.ind.start();
  off.ind.onLauncherState({ phase: "failed", message: "x" });
  assert.equal(off.electron.notifications.length, 0);
  assert.equal(off.ind.state().lastNote.title, "The server did not start", "but it is still logged and remembered");

  const nosys = rig();
  nosys.electron.Notification.supported = false;
  await nosys.ind.start();
  nosys.ind.onLauncherState({ phase: "failed", message: "x" });
  assert.equal(nosys.electron.notifications.length, 0);

  const front = rig();
  await front.ind.start();
  front.host.focused = true;
  front.world.up({ health: "loading" });
  await front.ind.pollOnce();
  front.world.up();
  await front.ind.pollOnce();
  assert.equal(front.electron.notifications.length, 0, "the window shows it itself");
});

test("a notice's title and text are cut to what Windows shows", async () => {
  const t = rig();
  await t.ind.start();
  t.ind.onLauncherState({ phase: "failed", message: "x".repeat(900) });
  assert.equal(t.electron.notifications[0].options.body.length, 250);
});

test("the one-time hint comes once, even with the window in front, and opens the window when clicked", async () => {
  const t = rig();
  await t.ind.start();
  t.host.focused = true;
  t.ind.hiddenToTray();
  t.ind.hiddenToTray();
  assert.deepEqual(t.titles(), ["Still running"]);
  t.electron.notifications[0].click();
  assert.deepEqual(t.hostCalls, ["show"]);
  assert.equal(t.make().snapshot().settings.hintShown, true, "remembered");
});

// ---------- the menu ----------

test("the menu while stopped: Start for each model, no Stop", async () => {
  const t = rig();
  await t.ind.start();
  await t.ind.pollOnce();
  const m = t.ind.menuTemplate();
  assert.equal(m[0].label, "Local LLM: stopped");
  assert.equal(m[0].enabled, false);
  assert.equal(t.item("Start Qwen4-35B-A3B").enabled, true);
  assert.equal(t.item("Start Inkling-2-Mini").enabled, true);
  assert.equal(t.item("Stop the server").enabled, false);
});

test("the menu while a model is loaded: it is checked, the other is Switch to, Stop works", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  const loaded = t.item("Qwen4-35B-A3B is loaded");
  assert.equal(loaded.checked, true);
  assert.equal(loaded.enabled, false);
  const sw = t.item("Switch to Inkling-2-Mini");
  assert.equal(sw.enabled, true);
  assert.equal(t.item("Stop the server").enabled, true);
  await sw.click();
  assert.deepEqual(t.launchers.calls, [["start", "inkling"]]);
});

test("the menu while a switch is under way, or another program holds the port: nothing can be started", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  t.ind.onLauncherState({ phase: "stopping" });
  assert.equal(t.item("Switch to Inkling-2-Mini").enabled, false);
  assert.equal(t.item("Stop the server").enabled, false);

  const o = rig();
  await o.ind.start();
  o.world.up({ pid: 9, image: "nginx.exe" });
  await o.ind.pollOnce();
  assert.equal(o.item("Start Qwen4-35B-A3B").enabled, false);
  assert.equal(o.item("Start Inkling-2-Mini").enabled, false);
  assert.match(o.ind.menuTemplate()[0].label, /port 18080 is used by another program/);
});

test("Start asks the launchers; a refusal is shown, a cancelled question is not", async () => {
  const t = rig();
  await t.ind.start();
  await t.item("Start Inkling-2-Mini").click();
  assert.deepEqual(t.launchers.calls, [["start", "inkling"]]);
  assert.deepEqual(t.titles(), []);
  t.launchers.startResult = { ok: false, error: "Another start is under way." };
  await t.item("Start Inkling-2-Mini").click();
  assert.deepEqual(t.titles(), ["Start"]);
  assert.equal(t.note("Start").options.body, "Another start is under way.");
  t.launchers.startResult = { ok: false, cancelled: true };
  await t.item("Start Inkling-2-Mini").click();
  assert.equal(t.electron.notifications.length, 1);
  t.launchers.start = async () => { throw new Error("boom"); };
  await t.item("Start Inkling-2-Mini").click();
  assert.equal(t.electron.notifications.length, 2);
});

test("Stop unloads through the launchers, and warns when the model is answering", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  await t.item("Stop the server").click();
  assert.deepEqual(t.launchers.calls.pop(), ["stop", {}]);
  t.world.answering = true;
  await t.ind.pollOnce();
  await t.item("Stop the server").click();
  const [, opts] = t.launchers.calls.pop();
  assert.match(opts.warn, /middle of an answer/);
});

test("the options in the menu change the settings; Start with Windows only in the installed app", async () => {
  const t = rig();
  await t.ind.start();
  await t.item("Keep running in the tray").click({ checked: true });
  assert.equal(t.ind.snapshot().settings.keepRunning, true);
  await t.item("Move new apps to the Intel GPU").click({ checked: true });
  assert.equal(t.ind.snapshot().settings.gpuRouting, true);
  const login = t.item("Start with Windows");
  assert.equal(login.enabled, false, "a copy run from source cannot register itself");
  const p = rig({ packaged: true });
  await p.ind.start();
  const pl = p.item("Start with Windows");
  assert.equal(pl.enabled, true);
  assert.equal(pl.checked, false);
  pl.click({ checked: true });
  assert.deepEqual(p.hostCalls, ["login true"]);
});

test("the menu's other entries: Open, the log, launchers.json, Quit", async () => {
  const t = rig();
  await t.ind.start();
  t.item("Open Local LLM Chat").click();
  t.item("Edit launchers.json").click();
  t.item("Quit Local LLM Chat").click();
  assert.deepEqual(t.hostCalls, ["show", "quit"]);
  assert.deepEqual(t.launchers.calls, [["openFile"]]);
  t.item("Show the server log").click();
  assert.deepEqual(t.electron.notifications.map((n) => n.options.title), ["Log"], "no log yet: it says so");
  fs.writeFileSync(path.join(t.dir, "qwen4.log"), "hello\n");
  t.item("Show the server log").click();
  assert.equal(t.hostCalls[t.hostCalls.length - 1].endsWith("qwen4.log"), true);
});

test("clicking the icon pops the menu up, with the card's memory on the line after the first click", async () => {
  const t = rig();
  await t.ind.start();
  t.tray().emit("click");
  assert.equal(t.tray().popped.length, 1);
  await settle();
  t.tray().emit("right-click");
  assert.equal(t.tray().popped.length, 2);
  const labels = t.tray().popped[1].template.map((m) => m.label);
  assert.ok(labels.includes("GPU memory: 14000 of 16303 MiB"));
  assert.ok(labels.includes("Graphics routing is not managed"));
});

// ---------- graphics routing ----------

test("routing: the Intel GPU while the server runs, the idle setting when it stops, one change at a time", async () => {
  const t = rig({ settings: { gpuRouting: true } });
  await t.ind.start();
  await t.ind.pollOnce();
  await settle();
  assert.deepEqual(t.gpu.calls, ["Nvidia"], "stopped: the idle mode");
  t.world.up({ health: "loading" });
  await t.ind.pollOnce();
  await settle();
  assert.deepEqual(t.gpu.calls, ["Nvidia", "Integrated"]);
  assert.equal(t.ind.state().gpuApplied, "Integrated");
  await t.ind.pollOnce();
  await settle();
  assert.equal(t.gpu.calls.length, 2, "nothing is written when it is already right");
  t.world.up();
  await t.ind.pollOnce();
  await settle();
  assert.equal(t.gpu.calls.length, 2);
  assert.match(t.ind.menuTemplate()[1].label || t.ind.menuTemplate()[2].label, /New apps start on the Intel GPU/);
  t.world.down();
  await t.ind.pollOnce();
  await settle();
  assert.deepEqual(t.gpu.calls, ["Nvidia", "Integrated", "Nvidia"]);
  assert.ok(t.titles().includes("Graphics routing"), "back from the Intel GPU is said once");
});

test("routing: the idle mode can be Auto, and changing it applies at once while stopped", async () => {
  const t = rig({ settings: { gpuRouting: true, gpuIdle: "Auto" } });
  await t.ind.start();
  await t.ind.pollOnce();
  await settle();
  assert.deepEqual(t.gpu.calls, ["Auto"]);
  await t.ind.setSettings({ gpuIdle: "Nvidia" });
  await settle();
  assert.deepEqual(t.gpu.calls, ["Auto", "Nvidia"]);
});

test("routing is not done at all while it is off", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up({ health: "loading" });
  await t.ind.pollOnce();
  t.ind.onLauncherState({ phase: "starting", id: "qwen4" });
  t.world.up();
  await t.ind.pollOnce();
  await settle();
  assert.deepEqual(t.gpu.calls, []);
});

test("routing starts with the launch, before the server answers", async () => {
  const t = rig({ settings: { gpuRouting: true } });
  await t.ind.start();
  await t.ind.pollOnce();
  await settle();
  t.ind.onLauncherState({ phase: "starting", id: "qwen4", name: "Qwen4-35B-A3B" });
  await settle();
  assert.deepEqual(t.gpu.calls, ["Nvidia", "Integrated"]);
});

test("routing: a failure is said once, is not retried for the same mode, and is tried again when the mode changes", async () => {
  const t = rig({ settings: { gpuRouting: true } });
  t.gpu.fail = "DRS_SetSetting failed: -137";
  await t.ind.start();
  await t.ind.pollOnce();
  await settle();
  await t.ind.pollOnce();
  await settle();
  assert.deepEqual(t.gpu.calls, ["Nvidia"]);
  assert.deepEqual(t.titles(), ["Graphics routing failed"]);
  assert.equal(t.note("Graphics routing failed").options.body, "DRS_SetSetting failed: -137");
  assert.equal(t.ind.state().gpuApplied, "", "nothing is claimed that was not set");
  t.gpu.fail = null;
  t.world.up();
  await t.ind.pollOnce();
  await settle();
  assert.deepEqual(t.gpu.calls, ["Nvidia", "Integrated"]);
  assert.equal(t.ind.state().gpuFailedFor, "");
});

test("routing: a change that comes while one is being written waits for it, then follows", async () => {
  const t = rig({ settings: { gpuRouting: true } });
  t.gpu.hold = true;
  await t.ind.start();
  await t.ind.pollOnce();
  await settle();
  assert.deepEqual(t.gpu.calls, ["Nvidia"]);
  t.world.up();
  await t.ind.pollOnce();
  await settle();
  assert.deepEqual(t.gpu.calls, ["Nvidia"], "still one at a time");
  t.gpu.hold = false;
  t.gpu.pending.shift().resolve();
  await settle();
  assert.deepEqual(t.gpu.calls, ["Nvidia", "Integrated"]);
});

test("routing: switching it off while the server runs puts the idle mode back; on again re-applies", async () => {
  const t = rig({ settings: { gpuRouting: true, gpuIdle: "Auto" } });
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  await settle();
  assert.deepEqual(t.gpu.calls, ["Integrated"]);
  await t.ind.setSettings({ gpuRouting: false });
  await settle();
  assert.deepEqual(t.gpu.calls, ["Integrated", "Auto"]);
  await t.ind.pollOnce();
  await settle();
  assert.equal(t.gpu.calls.length, 2, "and then it leaves the setting alone");
  await t.ind.setSettings({ gpuRouting: true });
  await settle();
  assert.deepEqual(t.gpu.calls, ["Integrated", "Auto", "Integrated"]);
});

// ---------- GPU memory ----------

test("memory: a rise by the warning level warns once, names the holders, and Click stops the server", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up({ health: "loading" });
  await t.ind.pollOnce();
  t.world.up();
  t.gpu.used = 14000;
  await t.ind.pollOnce();
  t.gpu.holderRows = [{ name: "game", mb: 2200 }, { name: "chrome", mb: 700 }];
  t.clock.t += 11000;
  t.gpu.used = 14300;
  await t.ind.pollOnce();
  assert.equal(t.titles().includes("Something else is using the GPU"), false, "300 MB is below the level");
  t.clock.t += 11000;
  t.gpu.used = 14600;
  await t.ind.pollOnce();
  const n = t.note("Something else is using the GPU");
  assert.ok(n);
  assert.match(n.options.body, /up 600 MB/);
  assert.match(n.options.body, /game \(2\.1 GB\), chrome \(0\.7 GB\)/);
  assert.equal(n.options.silent, false);
  n.click();
  await settle();
  assert.deepEqual(t.launchers.calls.pop(), ["stop", {}]);
  // still high: not again
  t.clock.t += 11000;
  t.gpu.used = 14700;
  await t.ind.pollOnce();
  assert.equal(t.electron.notifications.filter((x) => x.options.title === "Something else is using the GPU").length, 1);
  // back down, then up again: warned again
  t.clock.t += 11000;
  t.gpu.used = 14100;
  await t.ind.pollOnce();
  t.clock.t += 11000;
  t.gpu.used = 14700;
  await t.ind.pollOnce();
  assert.equal(t.electron.notifications.filter((x) => x.options.title === "Something else is using the GPU").length, 2);
});

test("memory: the check runs at most every ten seconds, is off at 0, and is said even with the window in front", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up();
  t.gpu.used = 14000;
  await t.ind.pollOnce();
  t.gpu.used = 15000;
  await t.ind.pollOnce();
  assert.equal(t.titles().includes("Something else is using the GPU"), false, "asked too soon");
  t.host.focused = true;
  t.clock.t += 11000;
  await t.ind.pollOnce();
  assert.equal(t.titles().includes("Something else is using the GPU"), true, "a warning is not hidden by the window");

  const z = rig({ settings: { vramWarnMiB: 0 } });
  await z.ind.start();
  z.world.up();
  z.gpu.used = 100;
  await z.ind.pollOnce();
  z.clock.t += 11000;
  z.gpu.used = 9000;
  await z.ind.pollOnce();
  assert.equal(z.titles().includes("Something else is using the GPU"), false);
});

test("memory: a failed holder lookup still warns", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up();
  t.gpu.used = 14000;
  await t.ind.pollOnce();
  t.gpu.holders = () => Promise.reject(new Error("no counters"));
  t.clock.t += 11000;
  t.gpu.used = 15000;
  await t.ind.pollOnce();
  assert.match(t.note("Something else is using the GPU").options.body, /up 1000 MB/);
});

// ---------- polling on its own ----------

test("polling: quickly while loading, slowly while stopped, and none after dispose", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const t = rig({ autoPoll: true });
  await t.ind.start();
  assert.equal(t.world.pidCalls, 0);
  ctx.mock.timers.tick(0);
  await settle();
  assert.equal(t.world.pidCalls, 1, "first look at once");
  ctx.mock.timers.tick(4999);
  await settle();
  assert.equal(t.world.pidCalls, 1, "stopped: every 5 seconds");
  ctx.mock.timers.tick(1);
  await settle();
  assert.equal(t.world.pidCalls, 2);
  t.world.up({ health: "loading" });
  ctx.mock.timers.tick(5000);
  await settle();
  assert.equal(t.world.pidCalls, 3);
  ctx.mock.timers.tick(1000);
  await settle();
  assert.equal(t.world.pidCalls, 4, "loading: every second");
  t.ind.dispose();
  ctx.mock.timers.tick(60000);
  await settle();
  assert.equal(t.world.pidCalls, 4);
});

test("polling: a launcher event brings the next look forward", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const t = rig({ autoPoll: true });
  await t.ind.start();
  ctx.mock.timers.tick(0);
  await settle();
  const before = t.world.pidCalls;
  t.ind.onLauncherState({ phase: "starting", id: "qwen4", name: "Qwen4-35B-A3B" });
  ctx.mock.timers.tick(0);
  await settle();
  assert.equal(t.world.pidCalls, before + 1);
  t.ind.dispose();
});

// ---------- the log reader ----------

test("tailLines: the last lines, without colour codes, empty lines, or an error for a missing file", () => {
  const t = rig();
  const f = path.join(t.dir, "x.log");
  fs.writeFileSync(f, "a\r\n\u001b[1;32mb\u001b[0m\r\n\r\nc\r\nd\r\n");
  assert.deepEqual(tailLines(f, 3), ["b", "c", "d"]);
  assert.deepEqual(tailLines(f, 10), ["a", "b", "c", "d"]);
  assert.deepEqual(tailLines(path.join(t.dir, "missing.log"), 3), []);
});

test("the indicator's own log is capped: a big one is moved aside", async () => {
  const t = rig();
  const logs = path.join(t.dir, "logs");
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, "indicator.log"), "x".repeat(1024 * 1024 + 10));
  await t.ind.start();
  assert.equal(fs.existsSync(path.join(logs, "indicator.previous.log")), true);
  assert.ok(fs.statSync(path.join(logs, "indicator.log")).size < 1000);
});

// ---------- more behaviour, found by mutation testing (a change to the code that no test noticed) ----------

const count = (t, title) => t.electron.notifications.filter((x) => x.options.title === title).length;

test("a server that stops answering while it is being stopped is not reported as 'stopped by itself'", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  t.ind.onLauncherState({ phase: "stopping" });
  t.world.up({ health: "wedged" });
  await t.ind.pollOnce();                     // unresponsive: up again, so the 'expected' flag is reset
  t.world.down();
  await t.ind.pollOnce();
  assert.deepEqual(t.titles(), []);
});

test("a rise of exactly the warning level warns", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up();
  t.gpu.used = 14000;
  await t.ind.pollOnce();
  t.clock.t += 11000;
  t.gpu.used = 14400;
  await t.ind.pollOnce();
  assert.equal(count(t, POPUP), 1);
});

test("memory that stays high for several checks warns once, not every other check", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up();
  t.gpu.used = 14000;
  await t.ind.pollOnce();
  for (const u of [14600, 14700, 14800, 14900, 15000, 15100]) {
    t.clock.t += 11000;
    t.gpu.used = u;
    await t.ind.pollOnce();
  }
  assert.equal(count(t, POPUP), 1);
});

test("a launch that fails after the server came up is one notice, not also 'the server stopped'", async () => {
  const t = rig();
  await t.ind.start();
  t.ind.onLauncherState({ phase: "starting", id: "qwen4", name: "Qwen4-35B-A3B" });
  t.world.up({ health: "loading" });
  await t.ind.pollOnce();
  t.world.down();
  t.ind.onLauncherState({ phase: "failed", message: "boom" });
  await t.ind.pollOnce();
  assert.deepEqual(t.titles(), ["The server did not start"]);
});

test("the baseline is the lowest memory seen since the model was ready", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up();
  t.gpu.used = 14000;
  await t.ind.pollOnce();
  t.clock.t += 11000;
  t.gpu.used = 12000;                         // another program let go
  await t.ind.pollOnce();
  t.clock.t += 11000;
  t.gpu.used = 12500;                         // 500 MB above the lowest
  await t.ind.pollOnce();
  assert.equal(count(t, POPUP), 1);
});

test("switching to a bigger model does not look like another program taking memory", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up({ ids: ["Inkling-2-Mini.gguf"] });
  t.gpu.used = 9000;
  await t.ind.pollOnce();                     // small model: base 9000
  t.world.down();
  await t.ind.pollOnce();
  t.clock.t += 11000;
  t.world.up({ pid: 4243, ids: ["Qwen4-35B-A3B-Q3.gguf"] });
  t.gpu.used = 14000;
  await t.ind.pollOnce();
  assert.equal(count(t, POPUP), 0);
});

test("changing the warning level starts the baseline again", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up();
  t.gpu.used = 9000;
  await t.ind.pollOnce();
  t.clock.t += 11000;
  t.gpu.used = 14000;                         // 5000 up: warned
  await t.ind.pollOnce();
  assert.equal(count(t, POPUP), 1);
  await t.ind.setSettings({ vramWarnMiB: 1000 });
  t.clock.t += 11000;
  await t.ind.pollOnce();                     // base is now 14000: nothing to say, and a new warning is possible
  t.clock.t += 11000;
  t.gpu.used = 15200;
  await t.ind.pollOnce();
  assert.equal(count(t, POPUP), 2);
});

test("a look taken before a switch does not rename the model afterwards", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const t = rig({ autoPoll: true });
  t.world.up({ ids: ["Qwen4-35B-A3B-Q3.gguf"] });
  await t.ind.start();
  ctx.mock.timers.tick(0);
  await settle();
  assert.equal(t.ind.state().modelName, "Qwen4-35B-A3B");
  let release;
  const gate = new Promise((r) => { release = r; });
  t.world.sys.listenerPid = async () => { const pid = t.world.pid; await gate; return pid; };
  ctx.mock.timers.tick(3000);                 // the next look starts, and waits
  await settle();
  t.ind.onLauncherState({ phase: "stopping" });
  t.ind.onLauncherState({ phase: "starting", id: "inkling", name: "Inkling-2-Mini" });
  release();
  await settle();
  assert.equal(t.ind.state().modelName, "Inkling-2-Mini");
  t.ind.dispose();
});

test("the separate tray program starting later takes the icon away (no restart needed)", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const t = rig({ autoPoll: true });
  await t.ind.start();
  assert.equal(t.electron.trays.length, 1);
  t.world.exe = true;
  ctx.mock.timers.tick(30000);
  await settle();
  assert.equal(t.electron.trays[0].destroyed, true);
  t.ind.dispose();
});

test("a launchers.json that is broken for a moment does not remove the icon", async () => {
  const t = rig();
  await t.ind.start();
  t.launchers.cfg.launchers = [];
  t.launchers.cfg.error = "launchers.json is not valid JSON";
  await t.ind.refreshActive();
  assert.equal(t.ind.isShown(), true);
});

test("graphics routing is not written while the icon is off (another tray program runs)", async () => {
  const t = rig();
  t.world.exe = true;
  await t.ind.start();
  await t.ind.setSettings({ gpuRouting: true });
  await settle();
  assert.deepEqual(t.gpu.calls, []);
});

test("the menu shows Start with Windows as ticked when it is on", async () => {
  const p = rig({ packaged: true });
  p.host.login = true;
  await p.ind.start();
  assert.equal(p.item("Start with Windows").checked, true);
});

test("the stopped notice shows the log of the model that was loaded, not the first one's", async () => {
  const t = rig();
  await t.ind.start();
  fs.writeFileSync(path.join(t.dir, "qwen4.log"), "qwen line\n");
  fs.writeFileSync(path.join(t.dir, "inkling.log"), "inkling line\nCUDA error\n");
  t.world.up({ ids: ["Inkling-2-Mini.gguf"] });
  await t.ind.pollOnce();
  t.world.down();
  await t.ind.pollOnce();
  const n = t.note("The server stopped");
  assert.match(n.options.body, /CUDA error/);
  n.click();
  assert.ok(t.hostCalls.some((c) => c.endsWith("inkling.log")));
});

test("with no server log yet, the start log is opened", async () => {
  const t = rig();
  await t.ind.start();
  fs.writeFileSync(path.join(t.dir, "chat-start.log"), "start\n");
  t.item("Show the server log").click();
  assert.ok(t.hostCalls[t.hostCalls.length - 1].endsWith("chat-start.log"));
});

test("a refused Start is said even when the chat window is in front", async () => {
  const t = rig();
  await t.ind.start();
  t.host.focused = true;
  t.launchers.startResult = { ok: false, error: "A reply is still being written." };
  await t.item("Start Inkling-2-Mini").click();
  assert.deepEqual(t.titles(), ["Start"]);
});

test("ready is looked at every 3 seconds, a foreign program on the port every 5", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const t = rig({ autoPoll: true });
  t.world.up();
  await t.ind.start();
  ctx.mock.timers.tick(0);
  await settle();
  const a = t.world.pidCalls;
  ctx.mock.timers.tick(3000);
  await settle();
  assert.equal(t.world.pidCalls, a + 1);
  t.ind.dispose();
});

test("the answering flag is read from the server's own /slots", async () => {
  const { defaultSys } = require("../indicator");
  const sys = defaultSys();
  const reply = { status: 200, body: "[{\"id\":0,\"is_processing\":true}]" };
  const srv = http.createServer((req, res) => { res.statusCode = reply.status; res.end(reply.body); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  try {
    assert.equal(await sys.slots(port), true);
    reply.body = "[{\"id\":0,\"is_processing\": false}]";
    assert.equal(await sys.slots(port), false);
    reply.status = 500;
    reply.body = "[{\"is_processing\":true}]";
    assert.equal(await sys.slots(port), false);
  } finally { srv.close(); }
});

test("exeRunning finds a running program by name", { skip: !WIN && "tasklist is Windows" }, async () => {
  const { defaultSys } = require("../indicator");
  const sys = defaultSys();
  process.env.LLMCHAT_TRAY_EXE_NAME = "node.exe";
  try { assert.equal(await sys.exeRunning(), true); } finally { delete process.env.LLMCHAT_TRAY_EXE_NAME; }
  process.env.LLMCHAT_TRAY_EXE_NAME = "no-such-program-xyz.exe";
  try { assert.equal(await sys.exeRunning(), false); } finally { delete process.env.LLMCHAT_TRAY_EXE_NAME; }
});

test("no 'New apps can use the NVIDIA GPU again' notice when the app starts with the server stopped", async () => {
  const t = rig({ settings: { gpuRouting: true } });
  await t.ind.start();
  await t.ind.pollOnce();
  await settle();
  assert.deepEqual(t.gpu.calls, ["Nvidia"]);
  assert.equal(count(t, "Graphics routing"), 0);
});

test("the memory holders are those of the busiest card, wherever it is listed", () => {
  const rows = [{ name: "intelapp", luid: "0xB", mb: 5000 }, { name: "game", luid: "0xA", mb: 9000 }, { name: "chrome", luid: "0xA", mb: 1500 }];
  assert.deepEqual(require("../gpu").pickHolders(rows, {}).map((h) => h.name), ["game", "chrome"]);
});

test("the menu ticks show the settings that are on", async () => {
  const t = rig();
  await t.ind.start();
  await t.ind.setSettings({ keepRunning: true, gpuRouting: true });
  assert.equal(t.item("Keep running in the tray").checked, true);
  assert.equal(t.item("Move new apps to the Intel GPU").checked, true);
  await t.ind.setSettings({ keepRunning: false });
  assert.equal(t.item("Keep running in the tray").checked, false);
});

test("the menu's first line names the loaded model", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  assert.equal(t.ind.menuTemplate()[0].label, "Qwen4-35B-A3B: ready");
});

test("nothing can be started while an unload is still under way, even once the port is free", async () => {
  const t = rig();
  await t.ind.start();
  await t.ind.pollOnce();
  t.ind.onLauncherState({ phase: "stopping" });
  assert.equal(t.item("Start Inkling-2-Mini").enabled, false);
});

test("a server that hung while it was being unloaded is not reported as stopped by itself", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  t.ind.onLauncherState({ phase: "stopping" });
  t.world.up({ health: "wedged" });
  await t.ind.pollOnce();
  t.world.down();
  t.ind.onLauncherState({ phase: "unloaded" });
  await t.ind.pollOnce();
  assert.deepEqual(t.titles(), []);
});

// ---------- after the independent review: graphics routing is never left on the Intel GPU, and other fixes ----------

test("routing: nothing is written before the server has been looked at (a model may be running already)", async () => {
  const t = rig({ settings: { gpuRouting: true } });
  t.world.up();
  await t.ind.start();
  await settle();
  assert.deepEqual(t.gpu.calls, [], "start-up alone writes nothing");
  await t.ind.pollOnce();
  await settle();
  assert.deepEqual(t.gpu.calls, ["Integrated"], "and then it goes straight to the Intel GPU, not via the idle setting");
});

test("routing: switched off while the first write is running, the card is put back when that write ends", async () => {
  const t = rig({ settings: { gpuRouting: true } });
  t.gpu.hold = true;
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  await settle();
  assert.deepEqual(t.gpu.calls, ["Integrated"]);
  await t.ind.setSettings({ gpuRouting: false });       // nothing is applied yet: nothing to put back yet
  assert.deepEqual(t.gpu.calls, ["Integrated"]);
  t.gpu.hold = false;
  t.gpu.pending.shift().resolve();
  await settle();
  assert.deepEqual(t.gpu.calls, ["Integrated", "Nvidia"], "the write that was running is undone, not left");
  assert.equal(t.ind.state().gpuApplied, "Nvidia");
  assert.equal(count(t, "Graphics routing"), 0, "the user switched it off: no notice about it");
});

test("routing: off and on again while the restore runs ends on the Intel GPU, in the order decided", async () => {
  const t = rig({ settings: { gpuRouting: true } });
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  await settle();
  assert.deepEqual(t.gpu.calls, ["Integrated"]);
  t.gpu.hold = true;
  await t.ind.setSettings({ gpuRouting: false });       // the restore is running
  await t.ind.setSettings({ gpuRouting: true });
  assert.deepEqual(t.gpu.calls, ["Integrated", "Nvidia"], "one write at a time");
  t.gpu.hold = false;
  t.gpu.pending.shift().resolve();
  await settle();
  assert.deepEqual(t.gpu.calls, ["Integrated", "Nvidia", "Integrated"]);
  assert.equal(t.ind.state().gpuApplied, "Integrated", "what is believed is what was written last");
});

test("routing: switching the icon off while the model runs puts the card back; another tray program taking over leaves it", async () => {
  const t = rig({ settings: { gpuRouting: true } });
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  await settle();
  await t.ind.setSettings({ tray: false });
  await settle();
  assert.deepEqual(t.gpu.calls, ["Integrated", "Nvidia"]);
  assert.equal(count(t, "Graphics routing"), 0);

  const o = rig({ settings: { gpuRouting: true } });
  await o.ind.start();
  o.world.up();
  await o.ind.pollOnce();
  await settle();
  o.world.exe = true;                                    // LLM Tray.exe starts: it manages the setting now
  await o.ind.refreshActive();
  await settle();
  assert.equal(o.ind.isShown(), false);
  assert.deepEqual(o.gpu.calls, ["Integrated"], "left as it is for the program that has the icon");
});

test("routing: a failed restore says so with the way to fix it by hand, also with the window in front", async () => {
  const t = rig({ settings: { gpuRouting: true } });
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  await settle();
  t.gpu.fail = "needs an elevated prompt";
  t.host.focused = true;
  await t.ind.setSettings({ gpuRouting: false });
  await settle();
  assert.deepEqual(t.gpu.calls, ["Integrated", "Nvidia"]);
  const n = t.note("Graphics routing failed");
  assert.ok(n, "said although the window is in front: the page shows nothing about it");
  assert.match(n.options.body, /needs an elevated prompt/);
  assert.match(n.options.body, /NVIDIA Control Panel/);
});

test("quit: when the model is not running the setting is put back first; when it runs it is left", async () => {
  const t = rig({ settings: { gpuRouting: true } });
  await t.ind.start();
  assert.equal(t.ind.owesGpu(), false, "nothing was handed over yet");
  t.world.up();
  await t.ind.pollOnce();
  await settle();
  assert.equal(t.ind.owesGpu(), true);
  await t.ind.releaseGpu();
  assert.deepEqual(t.gpu.calls, ["Integrated"], "the model runs: the Intel GPU stays, on purpose");
  t.world.down();                                        // it stopped a moment ago and has not been seen yet
  await t.ind.releaseGpu();
  assert.deepEqual(t.gpu.calls, ["Integrated", "Nvidia"]);
  assert.equal(t.ind.owesGpu(), false);
  await t.ind.releaseGpu();
  assert.equal(t.gpu.calls.length, 2);
});

test("quit: it waits for a write in flight, treats a launch under way as running, and never throws", async () => {
  const t = rig({ settings: { gpuRouting: true } });
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  await settle();
  t.world.down();
  t.ind.onLauncherState({ phase: "starting", id: "qwen4", name: "Qwen4-35B-A3B" });
  await t.ind.releaseGpu();
  assert.deepEqual(t.gpu.calls, ["Integrated"], "a model that is loading counts as running");
  t.ind.onLauncherState({ phase: "failed", message: "x" });
  t.gpu.fail = "no driver";
  await t.ind.releaseGpu();                              // a failing restore is logged, not thrown
  assert.match(fs.readFileSync(path.join(t.dir, "logs", "gpu-route.log"), "utf8"), /Nvidia \(at quit\) FAILED: no driver/);
});

test("quit: a restore that hangs does not hold the quit for more than 12 seconds", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["setTimeout"] });
  const t = rig({ settings: { gpuRouting: true } });
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  await settle();
  t.world.down();
  t.gpu.hold = true;
  const done = t.ind.releaseGpu();
  await settle();
  assert.deepEqual(t.gpu.calls, ["Integrated", "Nvidia"]);
  ctx.mock.timers.tick(12000);
  await done;
});

test("a failed unload says so, and the server crashing later is still reported", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  t.ind.onLauncherState({ phase: "stopping" });
  t.ind.onLauncherState({ phase: "failed", message: "The server (pid 4242) did not end within 20 seconds." });
  assert.deepEqual(t.titles(), ["The server could not be stopped"]);
  await t.ind.pollOnce();                                // it is still there
  assert.equal(t.ind.state().expectedStop, false);
  t.world.down();                                        // and now it crashes
  await t.ind.pollOnce();
  assert.deepEqual(t.titles(), ["The server could not be stopped", "The server stopped"]);
});

test("a switch whose second half fails is a start that failed, not an unload that failed", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  t.ind.onLauncherState({ phase: "stopping" });
  t.world.down();
  t.ind.onLauncherState({ phase: "starting", id: "inkling", name: "Inkling-2-Mini" });
  t.ind.onLauncherState({ phase: "failed", message: "Not enough memory." });
  await t.ind.pollOnce();
  assert.deepEqual(t.titles(), ["The server did not start"]);
});

test("the stopped warning and a failed routing write are said with the window in front (the page shows neither)", async () => {
  const t = rig({ settings: { gpuRouting: true } });
  t.gpu.fail = "no driver";
  await t.ind.start();
  t.host.focused = true;
  t.world.up();
  await t.ind.pollOnce();
  await settle();
  t.world.down();
  await t.ind.pollOnce();
  assert.ok(t.titles().includes("Graphics routing failed"));
  assert.ok(t.titles().includes("The server stopped"));
  assert.equal(t.titles().includes("Model loaded"), false, "what the window shows itself is still left to it");
});

test("a program name that could not be read is asked for again, and a new process on the same pid is not taken for the server", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up({ image: "" });                             // tasklist failed once
  await t.ind.pollOnce();
  assert.equal(t.ind.state().state, "other");
  t.world.image = "llama-server.exe";
  await t.ind.pollOnce();
  assert.equal(t.ind.state().state, "ready", "it looked again");
  t.world.down();
  await t.ind.pollOnce();
  t.world.up({ image: "nginx.exe" });                    // the same pid, another program
  await t.ind.pollOnce();
  assert.equal(t.ind.state().state, "other");
});

test("Edit launchers.json says why it did nothing, and a throw is not an unhandled rejection", async () => {
  const t = rig();
  await t.ind.start();
  t.launchers.openFile = async () => ({ ok: false, error: "No application is associated with .json files." });
  await t.item("Edit launchers.json").click();
  assert.equal(t.note("Edit launchers.json").options.body, "No application is associated with .json files.");
  t.launchers.openFile = async () => { throw new Error("EACCES: the data folder is read-only"); };
  await t.item("Edit launchers.json").click();
  assert.equal(count(t, "Edit launchers.json"), 2);
});

test("a setting that is sent with a wrong value keeps what it had", async () => {
  const t = rig();
  await t.ind.start();
  await t.ind.setSettings({ keepRunning: true, vramWarnMiB: 0, gpuIdle: "Auto" });
  const s = (await t.ind.setSettings({ keepRunning: "yes", vramWarnMiB: "abc", gpuIdle: "Intel", notices: 7, evil: 1 })).settings;
  assert.equal(s.keepRunning, true);
  assert.equal(s.vramWarnMiB, 0, "not back to the default 400");
  assert.equal(s.gpuIdle, "Auto");
  assert.equal(s.notices, true);
  assert.equal((await t.ind.setSettings(null)).settings.keepRunning, true);
  assert.equal((await t.ind.setSettings("tray")).settings.keepRunning, true);
});

test("the program list read at quit time does not bring the icon back", async () => {
  const t = rig();
  t.world.exe = true;
  await t.ind.start();
  assert.equal(t.electron.trays.length, 0);
  let release;
  t.world.sys.exeRunning = () => new Promise((r) => { release = r; });
  const p = t.ind.refreshActive();
  t.ind.dispose();
  release(false);
  await p;
  assert.equal(t.electron.trays.length, 0);
});

// ---------- after the second review ----------

// Runs fn(), counting how many graphics writes are in flight at once.
function trackOverlap(g) {
  const o = { now: 0, max: 0 };
  const real = g.router.apply;
  g.router.apply = (mode) => {
    o.now++; o.max = Math.max(o.max, o.now);
    return real(mode).then((v) => { o.now--; return v; }, (e) => { o.now--; throw e; });
  };
  return o;
}

test("quit: a write to the Intel GPU still under way when the launch fails is waited for and undone", async () => {
  const t = rig({ settings: { gpuRouting: true } });
  await t.ind.start();
  await t.ind.pollOnce();
  t.gpu.hold = true;
  t.ind.onLauncherState({ phase: "starting", id: "qwen4", name: "Qwen4-35B-A3B" });
  await settle();
  assert.deepEqual(t.gpu.calls, ["Nvidia", "Integrated"], "the write to the Intel GPU is running");
  t.ind.onLauncherState({ phase: "failed", message: "boom" });
  assert.equal(t.ind.owesGpu(), true, "a write in flight may be the one that hands the card over");
  const done = t.ind.releaseGpu();
  await settle();
  t.gpu.pending.shift().resolve();                       // the Intel write lands
  await settle();
  t.gpu.pending.shift().resolve();                       // and so does the restore
  await done;
  assert.deepEqual(t.gpu.calls, ["Nvidia", "Integrated", "Nvidia"]);
  assert.equal(t.ind.owesGpu(), false);
});

test("a write that failed after it may have landed is still undone once the model is gone", async () => {
  const t = rig({ settings: { gpuRouting: true } });
  await t.ind.start();
  await t.ind.pollOnce();                                // server down: Nvidia is written
  await settle();
  t.gpu.fail = "timed out after 30 s";
  t.world.up();
  await t.ind.pollOnce();                                // the write to Intel fails, but may have been saved
  await settle();
  assert.equal(t.ind.state().gpuApplied, "Nvidia", "what the last good write said");
  assert.equal(t.ind.state().gpuMaybeIntegrated, true);
  assert.equal(t.ind.owesGpu(), true);
  t.gpu.fail = null;
  t.world.down();
  await t.ind.pollOnce();
  await settle();
  assert.deepEqual(t.gpu.calls, ["Nvidia", "Integrated", "Nvidia"], "written again although it equals the last good write");
  assert.equal(t.ind.state().gpuMaybeIntegrated, false);
});

test("quit right after Stop: it waits for the server to be gone, then puts the setting back", async () => {
  const t = rig({ settings: { gpuRouting: true } });
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  await settle();
  t.ind.onLauncherState({ phase: "stopping" });          // the kill has been issued, the server is dying
  const done = t.ind.releaseGpu();
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(t.gpu.calls, ["Integrated"], "not yet: the unload is not over");
  t.world.down();
  t.ind.onLauncherState({ phase: "unloaded" });
  await done;
  assert.deepEqual(t.gpu.calls, ["Integrated", "Nvidia"]);
});

test("quit right after Stop as the first half of a switch: the next model counts as running", async () => {
  const t = rig({ settings: { gpuRouting: true } });
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  await settle();
  t.ind.onLauncherState({ phase: "stopping" });
  const done = t.ind.releaseGpu();
  await new Promise((r) => setTimeout(r, 30));
  t.world.down();
  t.ind.onLauncherState({ phase: "starting", id: "inkling", name: "Inkling-2-Mini" });
  await done;
  assert.deepEqual(t.gpu.calls, ["Integrated"]);
});

test("quit: a poll that sees the stop during the restore does not start a second write", async () => {
  const t = rig({ settings: { gpuRouting: true } });
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  await settle();
  const overlap = trackOverlap(t.gpu);
  t.world.down();
  t.gpu.hold = true;
  const done = t.ind.releaseGpu();
  await settle();
  await t.ind.pollOnce();                                // sees the server gone while the quit's write runs
  await settle();
  t.gpu.hold = false;
  while (t.gpu.pending.length) t.gpu.pending.shift().resolve();
  await settle();
  await done;
  assert.equal(overlap.max, 1, "never two writes at once");
  assert.deepEqual(t.gpu.calls, ["Integrated", "Nvidia"]);
});

test("a failed restore is tried again when the option is switched off", async () => {
  const t = rig({ settings: { gpuRouting: true } });
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  await settle();
  t.gpu.fail = "needs an elevated prompt";
  t.world.down();
  await t.ind.pollOnce();
  await settle();
  assert.deepEqual(t.gpu.calls, ["Integrated", "Nvidia"]);
  t.gpu.fail = null;
  await t.ind.setSettings({ gpuRouting: false });
  await settle();
  assert.deepEqual(t.gpu.calls, ["Integrated", "Nvidia", "Nvidia"], "the user's way of asking again");
  assert.equal(t.ind.state().gpuApplied, "Nvidia");
  assert.equal(t.ind.state().gpuMaybeIntegrated, false);
});

test("the quit's restore is not undone by the next look at a state that is going stale", async () => {
  const t = rig({ settings: { gpuRouting: true } });
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  await settle();
  t.world.down();                                        // the poll has not seen it
  await t.ind.releaseGpu();
  await settle();
  await t.ind.pollOnce();
  await settle();
  assert.deepEqual(t.gpu.calls, ["Integrated", "Nvidia"]);
});

test("after a failed start the log of the model that failed is the one that opens, not the first one's", async () => {
  const t = rig();
  await t.ind.start();
  fs.writeFileSync(path.join(t.dir, "qwen4.log"), "old qwen run\n");
  fs.writeFileSync(path.join(t.dir, "inkling.log"), "CUDA error\n");
  t.ind.onLauncherState({ phase: "starting", id: "inkling", name: "Inkling-2-Mini" });
  await t.ind.pollOnce();
  t.ind.onLauncherState({ phase: "failed", message: "boom" });
  await t.ind.pollOnce();                                // stopped again: the current model is forgotten
  assert.equal(t.ind.state().currentId, "");
  t.note("The server did not start").click();
  assert.ok(t.hostCalls[t.hostCalls.length - 1].endsWith("inkling.log"), t.hostCalls.join(" | "));
  t.item("Show the server log").click();
  assert.ok(t.hostCalls[t.hostCalls.length - 1].endsWith("inkling.log"));
});

test("when the icon comes back after another tray program had it, the first look is not reported as a surprise", async () => {
  const t = rig();
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  assert.equal(t.ind.state().state, "ready");
  t.world.exe = true;                                    // LLM Tray.exe starts
  await t.ind.refreshActive();
  assert.equal(t.ind.isShown(), false);
  t.world.down();                                        // and the model is stopped there
  t.world.exe = false;
  await t.ind.refreshActive();
  assert.equal(t.ind.isShown(), true);
  assert.equal(t.ind.state().state, "stopped", "what was known is stale: the icon starts from the beginning");
  assert.equal(t.kind(), "stopped");
  await t.ind.pollOnce();
  assert.deepEqual(t.titles(), [], "no 'The server stopped'");
});

test("polling: ready and unresponsive are looked at every 3 s, a foreign program on the port every 5 s, not sooner", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const t = rig({ autoPoll: true });
  t.world.up();
  await t.ind.start();
  ctx.mock.timers.tick(0);
  await settle();
  const cadence = async (every) => {
    const a = t.world.pidCalls;
    ctx.mock.timers.tick(every - 1);
    await settle();
    assert.equal(t.world.pidCalls, a, "not yet, after " + (every - 1) + " ms");
    ctx.mock.timers.tick(1);
    await settle();
    assert.equal(t.world.pidCalls, a + 1, "now, after " + every + " ms");
  };
  await cadence(3000);                                   // ready
  t.world.up({ health: "wedged" });
  await cadence(3000);                                   // the look that sees it moves the state
  await cadence(3000);                                   // unresponsive
  t.world.up({ pid: 5555, image: "nginx.exe" });
  await cadence(3000);                                   // sees the foreign program
  await cadence(5000);                                   // other
  t.ind.dispose();
});

test("quit: the restore is given 12 seconds, not less", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["setTimeout"] });
  const t = rig({ settings: { gpuRouting: true } });
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  await settle();
  t.world.down();
  t.gpu.hold = true;
  let over = false;
  const done = t.ind.releaseGpu().then(() => { over = true; });
  await settle();
  ctx.mock.timers.tick(11999);
  await settle();
  assert.equal(over, false, "still waiting at 11.999 s");
  ctx.mock.timers.tick(1);
  await settle();
  assert.equal(over, true, "gives up at 12 s");
  await done;
});
