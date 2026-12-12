"use strict";
// The status icon on macOS (indicator.js), and gpu.js's refusal to do anything there, checked on any
// system: the platform is passed in ("darwin") and every Electron class, the server and the
// programs are fakes. The "win32 pins" say that the Windows menu, icons and calls are what they were.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const trayicons = require("../trayicons");
const gpuModule = require("../gpu");
const { createIndicator, isSupportedPlatform } = require("../indicator");

const dirs = [];
process.once("exit", () => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* the OS cleans temp */ } } });

// ---------- the fakes ----------

// The PNG the app should make for each kind, to tell which kind an image is.
const PNG18 = {};
for (const k of trayicons.KINDS) PNG18[k] = trayicons.encodePng(trayicons.drawStatusIcon(k, 18), 18, 18);

function fakeElectron() {
  const trays = [];
  const notifications = [];
  const images = [];
  class Tray {
    constructor(image) { this.image = image; this.tooltip = ""; this.handlers = {}; this.destroyed = false; this.popped = []; this.sets = 0; this.ignoreDouble = []; trays.push(this); }
    on(name, fn) { (this.handlers[name] = this.handlers[name] || []).push(fn); }
    emit(name) { for (const fn of this.handlers[name] || []) fn(); }
    setImage(image) { this.image = image; this.sets++; }
    setToolTip(t) { this.tooltip = t; }
    setIgnoreDoubleClickEvents(on) { this.ignoreDouble.push(on); }
    popUpContextMenu(menu) { this.popped.push(menu); }
    destroy() { this.destroyed = true; }
  }
  class Notification {
    constructor(o) { this.options = o; this.handlers = {}; notifications.push(this); }
    on(name, fn) { (this.handlers[name] = this.handlers[name] || []).push(fn); }
    emit(name, ...a) { for (const fn of this.handlers[name] || []) fn({}, ...a); }
    show() {}
    static isSupported() { return true; }
  }
  // Images of the two kinds: a bitmap (Windows) and a file (a Mac). The kind is found by comparing.
  const nativeImage = {
    bitmapCalls: 0,
    createFromBitmap: (buffer) => {
      nativeImage.bitmapCalls++;
      return { kind: trayicons.KINDS.find((k) => trayicons.draw(k, 16).equals(buffer)), reps: [], addRepresentation() {} };
    },
    createFromBuffer: (buffer, o) => {
      const img = { kind: trayicons.KINDS.find((k) => PNG18[k].equals(buffer)), opts: o, reps: [], template: undefined };
      img.addRepresentation = (r) => { img.reps.push(r); };
      img.setTemplateImage = (v) => { img.template = v; };
      images.push(img);
      return img;
    },
  };
  const Menu = { buildFromTemplate: (template) => ({ template }) };
  return { Tray, Notification, nativeImage, Menu, trays, notifications, images };
}

function fakeLaunchers(dir) {
  const cfg = {
    port: 18080, serverProcess: "llama-server", error: "", logDir: "",
    launchers: [
      { id: "qwen4", name: "Qwen4-35B-A3B", match: "qwen4", script: "/m/q.sh", log: "qwen4.log" },
      { id: "inkling", name: "Inkling-2-Mini", match: "inkling", script: "/m/i.sh", log: "inkling.log" },
    ],
  };
  const calls = [];
  return {
    cfg, calls, getConfig: () => cfg,
    start: async (id) => { calls.push(["start", id]); return { ok: true }; },
    stop: async (o) => { calls.push(["stop", o]); return { ok: true }; },
    openFile: async () => { calls.push(["openFile"]); return { ok: true }; },
    logPaths: (c, x) => ({ dir, server: path.join(dir, x.log), start: path.join(dir, "chat-start.log"), startErr: path.join(dir, "chat-start.err.log") }),
  };
}

function fakeWorld(platform) {
  const w = { pid: 0, image: "/opt/homebrew/bin/llama-server", health: "ready", ids: ["Qwen4-35B-A3B-Q3.gguf"], answering: false };
  w.up = (o) => Object.assign(w, { pid: 4242, health: "ready", answering: false }, o);
  w.down = () => { w.pid = 0; };
  w.sys = {
    supported: true,
    listenerPid: async () => w.pid,
    imageName: async () => w.image,
    health: async () => w.health,
    models: async () => w.ids,
    slots: async () => w.answering,
    exeRunning: async () => false,
  };
  if (platform !== undefined) w.sys.platform = platform;
  return w;
}

// A graphics object that notes every call: on a Mac none may come.
function spyGpu() {
  const g = { calls: [], applies: [] };
  g.router = { apply: async (m) => { g.applies.push(m); return "0x10F9DC80=0x00000000 0x10F9DC81=0x00000000"; } };
  g.usedMiB = async () => { g.calls.push("usedMiB"); return 14000; };
  g.memoryText = async () => { g.calls.push("memoryText"); return "GPU memory 14.0 of 16.0 GB used"; };
  g.holders = async () => { g.calls.push("holders"); return []; };
  return g;
}

// o.platform is what is passed as deps.platform; o.sysPlatform names the platform on the fake sys; o.host adds host members.
function rig(o) {
  const opts = o || {};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mac-ind-"));
  dirs.push(dir);
  const electron = fakeElectron();
  const launchers = fakeLaunchers(dir);
  const world = fakeWorld(opts.sysPlatform);
  const gpu = spyGpu();
  const settingsFile = path.join(dir, "indicator.json");
  if (opts.settings) fs.writeFileSync(settingsFile, JSON.stringify(opts.settings));
  const hostCalls = [];
  const host = Object.assign({
    packaged: opts.packaged === true, focused: false, login: false, hidden: false,
    showWindow: () => hostCalls.push("show"), quit: () => hostCalls.push("quit"),
    windowFocused: () => host.focused, windowHidden: () => host.hidden,
    openPath: (p) => hostCalls.push("open " + p),
    loginItem: () => host.login, setLoginItem: (on) => { host.login = on; hostCalls.push("login " + on); },
  }, opts.host || {});
  const deps = {
    electron: { Tray: electron.Tray, Menu: electron.Menu, nativeImage: electron.nativeImage, Notification: electron.Notification },
    launchers, host, sys: world.sys, gpu, settingsFile, logDir: path.join(dir, "logs"), autoPoll: false, now: () => 1000000, supported: true,
  };
  if (opts.platform !== undefined) deps.platform = opts.platform;
  const t = { dir, electron, launchers, world, gpu, host, hostCalls, settingsFile, ind: createIndicator(deps) };
  t.tray = () => electron.trays[electron.trays.length - 1];
  t.labels = () => t.ind.menuTemplate().map((m) => (m.type === "separator" ? "-" : m.label));
  t.log = () => { try { return fs.readFileSync(path.join(dir, "logs", "indicator.log"), "utf8"); } catch (e) { return ""; } };
  return t;
}
const mac = (o) => rig(Object.assign({ platform: "darwin" }, o));

// ---------- which systems ----------

test("the status icon is for Windows and macOS only", () => {
  assert.equal(isSupportedPlatform("win32"), true);
  assert.equal(isSupportedPlatform("darwin"), true);
  for (const p of ["linux", "freebsd", "", undefined, null, "Darwin"]) assert.equal(isSupportedPlatform(p), false, String(p));
});

test("the platform is the argument, else the host's, else the sys's, else Windows", async () => {
  assert.equal(rig({ platform: "darwin" }).ind.snapshot().platform, "darwin");
  assert.equal(rig({ host: { platform: "darwin" } }).ind.snapshot().platform, "darwin");
  assert.equal(rig({ sysPlatform: "darwin" }).ind.snapshot().platform, "darwin");
  assert.equal(rig({ platform: "win32", host: { platform: "darwin" } }).ind.snapshot().platform, "win32", "the argument wins");
  assert.equal(rig().ind.snapshot().platform, "win32", "a rig that says nothing is the Windows one");
});

// ---------- the menu ----------

const MAC_STOPPED = [
  "Local LLM: stopped", "-",
  "Open Local LLM Chat", "-",
  "Start Qwen4-35B-A3B", "Start Inkling-2-Mini", "Stop the server (unload the model)", "-",
  "Open at login", "-",
  "Open log folder", "Edit launchers.json", "-",
  "Quit Local LLM Chat (the model keeps running)",
];

test("the menu on a Mac, top to bottom", async () => {
  const t = mac();
  await t.ind.start();
  assert.deepEqual(t.labels(), MAC_STOPPED);
  const m = t.ind.menuTemplate();
  const item = (label) => m.find((x) => x.label === label);
  // Closing the window always hides it on a Mac, so there is no "keep running" choice to offer.
  assert.equal(item("Keep running in the menu bar"), undefined);
  assert.ok(!t.labels().some((l) => /keep running/i.test(l)));
  assert.equal(item("Open at login").type, "checkbox");
  assert.equal(item("Open at login").enabled, false, "only an installed app can open at login");
  assert.equal(item("Stop the server (unload the model)").enabled, false, "nothing runs");
  assert.equal(item("Start Qwen4-35B-A3B").enabled, true);
});

test("the menu follows the server: switch, loaded, stop", async () => {
  const t = mac();
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  const m = t.ind.menuTemplate();
  assert.equal(m[0].label, "Qwen4-35B-A3B: ready");
  const loaded = m.find((x) => x.label === "Qwen4-35B-A3B is loaded");
  assert.deepEqual([loaded.type, loaded.checked, loaded.enabled], ["checkbox", true, false]);
  assert.equal(m.find((x) => x.label === "Switch to Inkling-2-Mini").enabled, true);
  assert.equal(m.find((x) => x.label === "Stop the server (unload the model)").enabled, true);
  m.find((x) => x.label === "Switch to Inkling-2-Mini").click();
  m.find((x) => x.label === "Stop the server (unload the model)").click();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(t.launchers.calls.map((c) => c[0]), ["start", "stop"]);
  assert.equal(t.launchers.calls[0][1], "inkling");
});

test("the newest notice is the first line of the menu, whether or not notices are shown", async () => {
  const t = mac({ settings: { notices: false } });
  await t.ind.start();
  assert.ok(!t.labels()[0].startsWith("Last:"), "no notice yet");
  t.ind.onLauncherState({ phase: "failed", message: "Only 1234 MiB free.\nClose other apps." });
  const m = t.ind.menuTemplate();
  assert.equal(m[0].label, "Last: The server did not start: Only 1234 MiB free.");
  assert.equal(m[0].enabled, false);
  assert.equal(m[1].label, "Local LLM: stopped");
  assert.equal(t.electron.notifications.length, 0, "notices are off: only the menu says it");
  assert.equal(t.ind.snapshot().lastNotice, "The server did not start: Only 1234 MiB free.");
  t.ind.onLauncherState({ phase: "failed", message: "x".repeat(300) });
  assert.equal(t.ind.menuTemplate()[0].label.length, "Last: ".length + 120);
  assert.match(t.ind.menuTemplate()[0].label, /\.\.\.$/);
});

test("Open at login is bound to the host, and says when the system waits for the user", async () => {
  const t = mac({ packaged: true, host: { loginItemStatus: () => "requires-approval" } });
  await t.ind.start();
  const labels = t.labels();
  const at = labels.indexOf("Open at login");
  assert.equal(labels[at + 1], "Approve it in System Settings > General > Login Items");
  assert.equal(t.ind.menuTemplate()[at + 1].enabled, false);
  const login = t.ind.menuTemplate()[at];
  assert.equal(login.enabled, true);
  assert.equal(login.checked, false);
  login.click({ checked: true });
  assert.deepEqual(t.hostCalls.filter((c) => c.startsWith("login")), ["login true"]);
  assert.equal(t.ind.snapshot().loginItemStatus, "requires-approval");
  const plain = mac({ packaged: true, host: { loginItemStatus: () => "enabled" } });
  assert.ok(!plain.labels().some((l) => /Approve it/.test(l)));
  const none = mac({ packaged: true });
  assert.equal(none.ind.snapshot().loginItemStatus, "", "a host that does not say");
  const broken = mac({ packaged: true, host: { loginItemStatus: () => { throw new Error("x"); } } });
  assert.equal(broken.ind.snapshot().loginItemStatus, "");
});

test("Open log folder opens the folder of the server log; with no folder it says so", async () => {
  const t = mac();
  await t.ind.start();
  t.ind.menuTemplate().find((x) => x.label === "Open log folder").click();
  assert.deepEqual(t.hostCalls.filter((c) => c.startsWith("open")), ["open " + t.dir]);
  const gone = mac();
  gone.launchers.logPaths = (c, x) => ({ dir: path.join(gone.dir, "none"), server: path.join(gone.dir, "none", x.log) });
  gone.ind.menuTemplate().find((x) => x.label === "Open log folder").click();
  assert.deepEqual(gone.hostCalls.filter((c) => c.startsWith("open")), []);
  assert.match(gone.ind.snapshot().lastNotice, /^Log: There is no log yet\.$/);
});

test("Edit launchers.json and Quit work as on Windows", async () => {
  const t = mac();
  const m = t.ind.menuTemplate();
  m.find((x) => x.label === "Edit launchers.json").click();
  m.find((x) => x.label === "Open Local LLM Chat").click();
  m.find((x) => x.label && x.label.startsWith("Quit")).click();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(t.launchers.calls, [["openFile"]]);
  assert.deepEqual(t.hostCalls, ["show", "quit"]);
});

// ---------- no graphics routing on a Mac ----------

test("there is no graphics routing on a Mac: nothing about it is shown, asked or written", async () => {
  const t = mac({ settings: { gpuRouting: true, vramWarnMiB: 100 } });
  await t.ind.start();
  t.world.up();
  await t.ind.pollOnce();
  t.tray().emit("click");
  await new Promise((r) => setImmediate(r));
  t.world.down();
  await t.ind.pollOnce();
  assert.deepEqual(t.gpu.applies, [], "no write to the driver");
  assert.deepEqual(t.gpu.calls, [], "no nvidia-smi, no list of programs");
  assert.equal(t.ind.owesGpu(), false);
  await t.ind.releaseGpu();
  assert.deepEqual(t.gpu.applies, []);
  assert.ok(!t.labels().some((l) => /GPU|graphics|Intel|NVIDIA/i.test(l)), t.labels().join("\n"));
  assert.ok(!t.electron.notifications.some((n) => /Graphics|GPU/.test(n.options.title)));
  // The saved setting is left as it was (it may be read back on a Windows machine that shares the folder).
  await t.ind.setSettings({ keepRunning: true });
  const saved = JSON.parse(fs.readFileSync(t.settingsFile, "utf8"));
  assert.equal(saved.gpuRouting, true);
  assert.equal(saved.keepRunning, true);
  const snap = t.ind.snapshot();
  assert.equal(snap.gpuSupported, false);
});

test("the graphics is a Windows thing in the snapshot: gpuSupported follows the platform", () => {
  assert.equal(rig({ platform: "win32" }).ind.snapshot().gpuSupported, true);
  assert.equal(rig().ind.snapshot().gpuSupported, true);
  assert.equal(rig({ platform: "linux" }).ind.snapshot().gpuSupported, false);
  assert.equal(mac().ind.snapshot().gpuSupported, false);
});

// ---------- the item, its icons and its notices ----------

test("a click opens the menu where the item is; a double click is not a gesture", async () => {
  const t = mac();
  await t.ind.start();
  const tray = t.tray();
  assert.deepEqual(tray.ignoreDouble, [true]);
  assert.ok(tray.handlers.click && tray.handlers["right-click"]);
  assert.equal(tray.handlers["double-click"], undefined);
  tray.emit("click");
  assert.equal(tray.popped.length, 1);
  assert.deepEqual(tray.popped[0].template.map((m) => (m.type === "separator" ? "-" : m.label)), MAC_STOPPED);
  tray.emit("right-click");
  assert.equal(tray.popped.length, 2);
});

test("a tray without setIgnoreDoubleClickEvents is fine", async () => {
  const t = mac();
  delete t.electron.Tray.prototype.setIgnoreDoubleClickEvents;
  await t.ind.start();
  assert.ok(t.tray());
});

test("the icons are PNG files: only 'stopped' is a template, and each state has its own", async () => {
  const t = mac();
  await t.ind.start();
  const kinds = [];
  const seen = () => { const img = t.tray().image; kinds.push(img.kind); return img; };
  let img = seen();
  assert.equal(img.kind, "stopped");
  assert.equal(img.template, true, "a template: the system colours it");
  assert.deepEqual(img.opts, { scaleFactor: 1 });
  assert.equal(img.reps.length, 1);
  assert.equal(img.reps[0].scaleFactor, 2);
  assert.ok(img.reps[0].buffer.equals(trayicons.encodePng(trayicons.drawStatusIcon("stopped", 36), 36, 36)), "36 px for a Retina screen");
  t.world.up({ health: "loading" });
  await t.ind.pollOnce();
  img = seen();
  assert.equal(img.kind, "loading");
  assert.equal(img.template, undefined, "colour is not a template");
  t.world.up();
  await t.ind.pollOnce();
  assert.equal(seen().kind, "ready");
  t.world.up({ answering: true });
  await t.ind.pollOnce();
  assert.equal(seen().kind, "busy");
  t.world.up({ pid: 5555, image: "/usr/bin/python3" });
  await t.ind.pollOnce();
  assert.equal(seen().kind, "other");
  t.world.down();
  await t.ind.pollOnce();
  assert.equal(seen().kind, "stopped");
  assert.equal(new Set(kinds).size, 5, "five different shapes: " + kinds.join(","));
  assert.ok(t.electron.images.every((i) => i.kind), "every image was one of the five");
  assert.equal(t.electron.nativeImage.bitmapCalls, 0, "no raw bitmap: its byte order is not certain on every Mac");
});

test("the item is set again only when its picture or its words change", async () => {
  const t = mac();
  await t.ind.start();
  const tray = t.tray();
  const after = () => tray.sets;
  const base = after();
  for (let i = 0; i < 4; i++) await t.ind.pollOnce();
  assert.equal(after(), base, "the same state four times: the item is left alone");
  t.world.up();
  await t.ind.pollOnce();
  const ready = after();
  assert.ok(ready > base);
  await t.ind.pollOnce();
  await t.ind.pollOnce();
  assert.equal(after(), ready);
  assert.match(tray.tooltip, /Qwen4-35B-A3B, ready/);
  t.world.up({ answering: true });
  await t.ind.pollOnce();
  assert.ok(after() > ready, "busy is another picture");
});

test("a notice the system refuses is logged once, and the menu still has it", async () => {
  const t = mac();
  await t.ind.start();
  t.ind.onLauncherState({ phase: "failed", message: "first" });
  t.ind.onLauncherState({ phase: "failed", message: "second" });
  assert.equal(t.electron.notifications.length, 2);
  for (const n of t.electron.notifications) assert.ok(n.handlers.failed && n.handlers.close && n.handlers.click, "it listens for failed");
  t.electron.notifications[0].emit("failed", "Notifications are not allowed");
  t.electron.notifications[1].emit("failed", "Notifications are not allowed");
  const lines = t.log().split("\n").filter((l) => /cannot be shown by macOS/.test(l));
  assert.equal(lines.length, 1, t.log());
  assert.match(lines[0], /Notifications are not allowed/);
  assert.equal(t.ind.menuTemplate()[0].label, "Last: The server did not start: second");
});

test("closing the window raises no 'still running in the tray' notice on a Mac", async () => {
  const t = mac({ settings: { keepRunning: true } });
  await t.ind.start();
  t.ind.hiddenToTray();
  assert.equal(t.electron.notifications.length, 0);
  assert.equal(t.ind.snapshot().settings.hintShown, false, "the hint is not used up");
  assert.equal(t.ind.snapshot().lastNotice, "");
});

test("the log says which system started the item", async () => {
  const t = mac();
  await t.ind.start();
  assert.match(t.log(), /started \(macos\)/);
  const w = rig();
  await w.ind.start();
  assert.match(w.log(), /started \(windows\)/);
});

// ---------- win32 pins ----------

const WIN_STOPPED = [
  "Local LLM: stopped", "Graphics routing is not managed", "-",
  "Start Qwen4-35B-A3B", "Start Inkling-2-Mini", "Stop the server (unload the model)", "-",
  "Move new apps to the Intel GPU while the model runs", "Keep running in the tray when the window is closed", "Start with Windows (hidden, in the tray)",
  "Open Local LLM Chat", "Show the server log", "Edit launchers.json", "-", "Quit Local LLM Chat (the model keeps running)",
];

test("win32 pins: the Windows menu is what it was, with the platform named and without", async () => {
  for (const o of [{}, { platform: "win32" }, { sysPlatform: "win32" }]) {
    const t = rig(o);
    await t.ind.start();
    assert.deepEqual(t.labels(), WIN_STOPPED, JSON.stringify(o));
    const m = t.ind.menuTemplate();
    assert.equal(m.find((x) => x.label && x.label.startsWith("Start with Windows")).enabled, false, "not packaged");
    assert.equal(m.find((x) => x.label && x.label.startsWith("Move new apps")).type, "checkbox");
    assert.equal(m.find((x) => x.label && x.label.startsWith("Keep running")).checked, false);
  }
});

test("win32 pins: icons are bitmaps of 16 px, nothing is set that a Windows tray does not have, the old notices come", async () => {
  const t = rig({ platform: "win32", settings: { keepRunning: true } });
  await t.ind.start();
  assert.equal(t.tray().image.kind, "stopped");
  assert.equal(t.tray().image.template, undefined);
  assert.deepEqual(t.tray().ignoreDouble, [], "no double-click setting on Windows");
  assert.equal(t.electron.images.length, 0, "no file images");
  t.world.up({ image: "llama-server.exe" });
  await t.ind.pollOnce();
  assert.equal(t.tray().image.kind, "ready");
  t.ind.hiddenToTray();
  assert.equal(t.electron.notifications[0].options.title, "Still running");
  assert.match(t.electron.notifications[0].options.body, /system tray/);
  assert.equal(t.electron.notifications[0].handlers.failed, undefined, "no 'failed' listener on Windows");
  assert.equal(t.ind.snapshot().settings.hintShown, true);
});

test("win32 pins: the graphics routing still goes through the gpu object on Windows", async () => {
  const t = rig({ platform: "win32", settings: { gpuRouting: true } });
  await t.ind.start();
  t.world.up({ image: "llama-server.exe" });
  await t.ind.pollOnce();
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(t.gpu.applies, ["Integrated"]);
  assert.ok(t.gpu.calls.includes("usedMiB"));
  assert.equal(t.ind.owesGpu(), true);
});

test("win32 pins: the snapshot keeps its fields and says the platform", () => {
  const s = rig({ platform: "win32" }).ind.snapshot();
  for (const k of ["settings", "supported", "shown", "blockedBy", "hasLaunchers", "state", "text", "loginItem", "packaged"]) assert.ok(k in s, k);
  assert.deepEqual([s.platform, s.gpuSupported, s.loginItemStatus, s.lastNotice], ["win32", true, "", ""]);
});

// ---------- gpu.js is a no-op on a Mac ----------

// A child process that says something and ends, as spawn would give.
function fakeProcess(stdout, code) {
  const c = new EventEmitter();
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.kill = () => {};
  setImmediate(() => { c.stdout.emit("data", stdout); c.emit("close", code); });
  return c;
}
const withoutSwitch = async (fn) => {
  const saved = process.env.LLMCHAT_NO_GPU;
  delete process.env.LLMCHAT_NO_GPU;
  try { return await fn(); } finally { if (saved !== undefined) process.env.LLMCHAT_NO_GPU = saved; }
};

test("gpu.js on a Mac starts nothing and says why", async () => {
  await withoutSwitch(async () => {
    const spawns = [];
    const r = await gpuModule.runScript("Integrated", { platform: "darwin", pwsh: "pwsh", spawn: (...a) => { spawns.push(a); return fakeProcess("x", 0); } });
    assert.deepEqual(spawns, []);
    assert.equal(r.code, -1);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /for Windows with an NVIDIA card/);
    const asked = [];
    const execFile = (...a) => { asked.push(a); a[a.length - 1](null, "14000\n"); };
    assert.equal(await gpuModule.usedMiB({ platform: "darwin", execFile }), -1);
    assert.equal(await gpuModule.memoryText({ platform: "darwin", execFile }), "");
    assert.deepEqual(asked, [], "nvidia-smi was not started");
    // The router and the list of programs fail or are empty, they do not throw out of the process.
    const run = (mode) => gpuModule.runScript(mode, { platform: "darwin", spawn: () => assert.fail("no spawn") });
    await assert.rejects(() => gpuModule.createRouter({ run }).apply("Integrated"), /for Windows with an NVIDIA card/);
    assert.deepEqual(await gpuModule.holders({}, { run }), []);
  });
});

test("win32 pins: gpu.js on Windows still starts PowerShell with the script, and nvidia-smi", async () => {
  await withoutSwitch(async () => {
    const spawns = [];
    const r = await gpuModule.runScript("Show", { platform: "win32", pwsh: "pwsh-test", spawn: (file, args, o) => { spawns.push({ file, args, o }); return fakeProcess("0x10F9DC80=0x00000000 0x10F9DC81=0x00000000\n", 0); } });
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].file, "pwsh-test");
    assert.deepEqual(spawns[0].args.slice(0, 5), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"]);
    assert.equal(spawns[0].o.env.LLMCHAT_GPU_MODE, "Show");
    assert.equal(spawns[0].o.windowsHide, true);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /0x10F9DC80/);
    const asked = [];
    const execFile = (file, args, o, cb) => { asked.push([file, args[0]]); cb(null, "14000, 16303\n"); };
    assert.equal(await gpuModule.usedMiB({ platform: "win32", execFile }), 14000);
    assert.equal(await gpuModule.memoryText({ platform: "win32", execFile }), "GPU memory 13.7 of 15.9 GB used");
    assert.deepEqual(asked.map((a) => a[0]), ["nvidia-smi", "nvidia-smi"]);
    assert.equal(asked[0][1], "--query-gpu=memory.used");
  });
});

test("the switch LLMCHAT_NO_GPU still comes first on every system", async () => {
  const saved = process.env.LLMCHAT_NO_GPU;
  process.env.LLMCHAT_NO_GPU = "1";
  try {
    for (const platform of ["darwin", "win32"]) {
      const r = await gpuModule.runScript("Show", { platform, spawn: () => assert.fail("no spawn") });
      assert.match(r.stderr, /switched off \(LLMCHAT_NO_GPU\)/, platform);
      assert.equal(await gpuModule.usedMiB({ platform, execFile: () => assert.fail("no nvidia-smi") }), -1);
    }
  } finally { if (saved === undefined) delete process.env.LLMCHAT_NO_GPU; else process.env.LLMCHAT_NO_GPU = saved; }
});
