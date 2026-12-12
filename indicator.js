"use strict";
// The status icon in the system tray (main process): the LLM Tray indicator, built into the chat.
//
// It shows what the local model server (llama-server, as launchers.json describes it) is doing:
//   grey ring = stopped, amber = starting or loading, green = ready (a white dot while it answers),
//   red = something else holds the port. A click opens a menu with the models of launchers.json
// (Start, Switch to, unload), the options below, and Open the chat / Quit. The loading itself is
// launchers.js, the same code as the Models button; this adds what the button cannot do while the
// window is closed:
//   - notices: the model is loaded, the server stopped on its own, a load failed;
//   - graphics routing (opt-in): while the model runs, new apps are sent to the Intel GPU, so that
//     the card's memory is the model's (gpu.js, gpu.ps1);
//   - a warning when something else starts using the card's memory (click it to stop the server);
//   - "keep running in the tray" when the window is closed, and "start with Windows" (hidden).
//
// Settings are in indicator.json in the data folder (the page edits them through Settings >
// Local models). The separate LLM Tray program does the same job; while it runs, this icon stays
// off so that there are not two.
//
// On a Mac it is an item in the menu bar, with a menu of its own (menuMac). There is no graphics
// routing there (no NVIDIA driver, and the model lives in unified memory), so gpu.js is not used at
// all, and nothing about the card is shown. The newest notice is also the first line of the menu,
// because a notification needs a signed app and the menu is the place that always works.
//
// Everything that touches the system is in `sys` and `gpu`, and the Electron classes are passed
// in, so the logic is tested with fakes (test/indicator.test.js).

const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const trayicons = require("./trayicons");
const { loadedLauncher, defaultSys: launcherSys, imageMatches } = require("./launchers");

// Where the status icon exists: the tray on Windows, the menu bar on a Mac.
const isSupportedPlatform = (platform) => platform === "win32" || platform === "darwin";

// What stands in for gpu.js on a Mac: it says there is no card and does nothing.
const NO_GPU = Object.freeze({ router: null, usedMiB: async () => -1, memoryText: async () => "", holders: async () => [] });

const DEFAULTS = Object.freeze({
  tray: true,           // show the icon (only when launchers.json has a model)
  keepRunning: false,   // closing the window leaves the app in the tray
  gpuRouting: false,    // opt-in: it changes NVIDIA's global setting
  gpuIdle: "Nvidia",    // where new apps may run when the server is stopped: Nvidia | Auto
  vramWarnMiB: 400,     // warn when GPU memory rises by this much while the model is ready (0 = off)
  notices: true,        // desktop notices
  hintShown: false,     // the one-time "still running in the tray" hint has been shown
});

// What each setting accepts: the value, cleaned, or undefined when it is not a valid one.
const bool = (v) => (typeof v === "boolean" ? v : undefined);
const CHECK = {
  tray: bool, keepRunning: bool, gpuRouting: bool, notices: bool, hintShown: bool,
  gpuIdle: (v) => (v === "Nvidia" || v === "Auto" ? v : undefined),
  vramWarnMiB: (v) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(100000, Math.round(v))) : undefined),
};

// The valid entries of a patch. A value that is not valid is left out, so that it changes nothing.
function acceptedPatch(raw) {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const k of Object.keys(CHECK)) {
    const v = Object.prototype.hasOwnProperty.call(o, k) ? CHECK[k](o[k]) : undefined;
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function cleanSettings(raw) {
  return Object.assign({}, DEFAULTS, acceptedPatch(raw));
}

const TEXT = { stopped: "stopped", starting: "starting", loading: "loading the model", ready: "ready", unresponsive: "not answering", other: "" };
const ICON = { stopped: "stopped", starting: "loading", loading: "loading", unresponsive: "loading", ready: "ready", other: "other" };
// How often to ask the server, by state: quickly while it starts, slowly while nothing runs.
const POLL_MS = { starting: 1000, loading: 1000, unresponsive: 3000, ready: 3000, stopped: 5000, other: 5000 };
const isUp = (s) => s === "loading" || s === "ready" || s === "unresponsive";
const LAUNCH_PHASES = new Set(["stopping", "starting", "loading"]);
const VRAM_EVERY_MS = 10000;
const EXE_CHECK_MS = 30000;
const LOG_CAP = 1024 * 1024;
// The separate tray program that does this job too. LLMCHAT_TRAY_EXE_NAME names another one: the tests
// and a trial run use it, so that whether the real program runs on the machine does not matter.
const OTHER_TRAY = () => process.env.LLMCHAT_TRAY_EXE_NAME || "LLM Tray.exe";

// ---------- the Windows implementation of what touches the system ----------

function defaultSys() {
  return Object.assign({}, launcherSys, {
    // True while the model works on a request (the server's own /slots answer).
    async slots(port) {
      try {
        const res = await fetch("http://127.0.0.1:" + port + "/slots", { signal: AbortSignal.timeout(1500) });
        if (!res.ok) return false;
        return /"is_processing"\s*:\s*true/.test(await res.text());
      } catch (e) { return false; }
    },
    // Whether the separate LLM Tray program runs (it does this job too: one icon is enough).
    exeRunning() {
      return new Promise((resolve) => {
        if (process.platform !== "win32") { resolve(false); return; }
        const name = OTHER_TRAY();
        execFile("tasklist.exe", ["/FI", "IMAGENAME eq " + name, "/FO", "CSV", "/NH"], { windowsHide: true, timeout: 8000 }, (err, stdout) => {
          resolve(!err && String(stdout).toLowerCase().includes("\"" + name.toLowerCase() + "\""));
        });
      });
    },
  });
}

function defaultGpu() {
  const g = require("./gpu");
  return { router: g.createRouter(), usedMiB: g.usedMiB, memoryText: g.memoryText, holders: (o) => g.holders(o) };
}

// The last n non-empty lines of a log, without colour codes.
function tailLines(file, n) {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const take = Math.min(size, 65536);
      const buf = Buffer.alloc(take);
      fs.readSync(fd, buf, 0, take, size - take);
      return buf.toString("utf8").replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(-n);
    } finally { fs.closeSync(fd); }
  } catch (e) { return []; }
}

// ---------- the indicator ----------

function createIndicator(deps) {
  const { electron, launchers, host } = deps;
  const sys = deps.sys || defaultSys();
  // A fake sys that names no platform is the Windows one the tests were written for.
  const platform = deps.platform || (host && host.platform) || sys.platform || "win32";
  const mac = platform === "darwin";
  const gpu = mac ? NO_GPU : deps.gpu || defaultGpu();
  const settingsFile = deps.settingsFile;
  const logDir = deps.logDir;
  const autoPoll = deps.autoPoll !== false;
  const now = deps.now || (() => Date.now());
  const supported = deps.supported !== undefined ? !!deps.supported : !!sys.supported;

  let settings = load();
  let tray = null;
  let images = null;                       // kind -> nativeImage, made when the first icon is needed
  let blockedBy = "";                      // "LLM Tray.exe" while the separate program runs
  let hasLaunchers = false;

  let state = "stopped";
  let known = false;                       // the server has been looked at since the icon came up (before that, "stopped" is a guess)
  let busy = false;
  let modelName = "";
  let currentId = "";                      // the launcher whose model is loaded, when known
  let lastId = "";                         // the launcher that was last started or seen loaded (its log stays the one to show after a failed start)
  let phase = "idle";                      // the launcher manager's phase, from its events
  let expectedStop = false;                // an unload was asked for (here or in the page): no "stopped" warning
  let launchOp = "";                       // what the launcher manager last announced: "stop" (an unload) or "start"
  let probing = false;
  let timer = null;
  let exeTimer = null;
  let epoch = 0;
  let imageCache = { pid: 0, image: "" };
  let modelsCache = { pid: 0, ids: [] };

  let gpuApplied = "";
  let gpuMaybeIntegrated = false;          // the setting may be on the Intel GPU: a write to it started and no write to anything else has finished since
  let gpuFailedFor = "";
  let gpuTask = null;
  let quitWrite = false;                   // the restore for the quit was written: nothing is written after it (the look it was based on is going stale)
  let gpuMemText = "";
  let vramBase = 0;
  let vramWarned = false;
  let vramNext = 0;

  const notes = new Set();                 // notices stay referenced until they close
  let lastNote = { title: "", body: "", click: null };
  let noticeFailed = false;                // macOS: the system refused a notice, and that was logged (once)
  let lastPaint = "";                      // macOS: the icon and tooltip last set
  let disposed = false;

  // ----- settings -----

  function load() {
    try { return cleanSettings(JSON.parse(fs.readFileSync(settingsFile, "utf8"))); } catch (e) { return cleanSettings({}); }
  }
  function save() {
    try {
      fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
      const tmp = settingsFile + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n");
      fs.renameSync(tmp, settingsFile);
    } catch (e) { log("settings could not be saved: " + e.message); }
  }

  // ----- the log -----

  function append(file, line) {
    if (!logDir) return;
    try {
      fs.mkdirSync(logDir, { recursive: true });
      const p = path.join(logDir, file);
      try {
        if (fs.statSync(p).size > LOG_CAP) fs.renameSync(p, p.replace(/\.log$/, "") + ".previous.log");
      } catch (e) { /* no file yet */ }
      fs.appendFileSync(p, new Date(now()).toISOString() + " " + line + "\n");
    } catch (e) { /* a log must never stop the indicator */ }
  }
  const log = (line) => append("indicator.log", line);

  // ----- what to show -----

  const shown = () => !!tray;
  const text = () => (state === "other" ? "port " + launchers.getConfig().port + " is used by another program" : TEXT[state]);

  function iconFor(kind) {
    if (!images) images = {};
    if (!images[kind]) images[kind] = mac ? trayicons.icon(electron.nativeImage, kind, { platform }) : trayicons.icon(electron.nativeImage, kind);
    return images[kind];
  }

  // The newest notice in one line, for the menu and the settings page.
  function noticeText() {
    if (!lastNote.title) return "";
    const first = String(lastNote.body).split(/\r?\n/).map((s) => s.trim()).find(Boolean) || "";
    const s = lastNote.title + (first ? ": " + first : "");
    return s.length > 120 ? s.slice(0, 117) + "..." : s;
  }

  // The menu bar item is set only when what it shows has changed: the poll runs every few seconds.
  function paintMac() {
    const b = state === "ready" && busy;
    const kind = b ? "busy" : ICON[state];
    try {
      const tip = "Local LLM: " + (modelName && isUp(state) ? modelName + ", " : "") + text() + (b ? ", answering" : "");
      const key = kind + "|" + tip;
      if (key === lastPaint) return;
      tray.setImage(iconFor(kind));
      tray.setToolTip(tip.length > 120 ? tip.slice(0, 119) : tip);
      lastPaint = key;
    } catch (e) { log("icon failed: " + e.message); }
  }

  function paint() {
    if (!tray) return;
    if (mac) { paintMac(); return; }
    const b = state === "ready" && busy;
    try {
      tray.setImage(iconFor(b ? "busy" : ICON[state]));
      const tip = "Local LLM: " + (modelName && isUp(state) ? modelName + ", " : "") + text() + (b ? ", answering" : "");
      tray.setToolTip(tip.length > 120 ? tip.slice(0, 119) : tip);
    } catch (e) { log("icon failed: " + e.message); }
  }

  // A desktop notice. Clicking it runs click; for a warning without one it opens the log.
  function note(title, body, kind, click, always) {
    log("notice: " + title + " | " + String(body).replace(/\s*\r?\n\s*/g, " / "));
    const click2 = click || (kind === "warn" ? () => openLog() : null);
    lastNote = { title, body, click: click2 };
    if (!settings.notices || !electron.Notification || (electron.Notification.isSupported && !electron.Notification.isSupported())) return;
    // The window shows what it is doing itself (a toast, the red note under the top bar), so the
    // notice would say it twice.
    if (!always && host.windowFocused && host.windowFocused()) return;
    try {
      const n = new electron.Notification({ title: String(title).slice(0, 60), body: String(body).slice(0, 250), silent: kind !== "warn" });
      notes.add(n);
      const done = () => notes.delete(n);
      if (mac) {
        // A Mac may never say "close" (or show the notice at all: it needs a signed app and the user's
        // permission), so the list is capped, and a refusal is logged once, not once a notice.
        if (notes.size > 20) notes.delete(notes.values().next().value);
        n.on("failed", (e, why) => {
          done();
          if (noticeFailed) return;
          noticeFailed = true;
          log("notices cannot be shown by macOS (" + String(typeof why === "string" ? why : (e && e.message) || "no reason given") + "); the newest one is the first line of the menu");
        });
      }
      n.on("close", done);
      n.on("click", () => { done(); if (click2) { try { click2(); } catch (e) { log("notice click failed: " + e.message); } } });
      n.show();
    } catch (e) { log("notice failed: " + e.message); }
  }

  // ----- which model -----

  function serverLogPath() {
    const cfg = launchers.getConfig();
    const l = cfg.launchers.find((x) => x.id === (currentId || lastId)) || cfg.launchers[0];
    if (!l || !launchers.logPaths) return "";
    const files = launchers.logPaths(cfg, l);
    return files.server;
  }
  function openLog(file) {
    let p = file;
    if (!p || !fs.existsSync(p)) {
      const cfg = launchers.getConfig();
      const l = cfg.launchers.find((x) => x.id === (currentId || lastId)) || cfg.launchers[0];
      const all = l && launchers.logPaths ? launchers.logPaths(cfg, l) : null;
      p = [all && all.server, all && all.start].find((f) => f && fs.existsSync(f));
    }
    if (p) host.openPath(p);
    else note("Log", "There is no log yet.", "info", null, true);
  }

  // ----- polling -----

  const isServer = (cfg, image) => imageMatches(cfg.serverProcess, image);

  async function take() {
    const cfg = launchers.getConfig();
    const pid = await sys.listenerPid(cfg.port);
    if (pid === null) return { unknown: true };           // netstat did not answer: nothing is known
    if (!pid) { imageCache = { pid: 0, image: "" }; return { health: "stopped" }; }
    // A name that could not be read ("") is asked for again next time, not kept.
    if (imageCache.pid !== pid || !imageCache.image) imageCache = { pid, image: await sys.imageName(pid) };
    const image = imageCache.image;
    if (!isServer(cfg, image)) return { health: "other", pid, image };
    const h = await sys.health(cfg.port);
    const health = h === "ready" ? "ready" : h === "loading" ? "loading" : "unresponsive";
    let ids = modelsCache.pid === pid ? modelsCache.ids : [];
    if (health === "ready" && !ids.length) { ids = (await sys.models(cfg.port)) || []; modelsCache = { pid, ids }; }
    const answering = health === "ready" ? await sys.slots(cfg.port) : false;
    return { health, pid, image, ids, answering };
  }

  async function poll() {
    if (probing || !tray || disposed) return;
    probing = true;
    const ep = epoch;
    let snap;
    try { snap = await take(); } catch (e) { log("poll failed: " + (e && e.message)); snap = { unknown: true }; }
    probing = false;
    if (ep !== epoch) { schedule(0); return; }            // a start or stop came meanwhile: look again
    if (!tray || disposed) return;
    try { await apply(snap); } catch (e) { log("error: " + (e && e.message)); }
    schedule();
  }

  function schedule(ms) {
    if (!autoPoll) return;
    clearTimeout(timer);
    if (!tray || disposed) return;
    timer = setTimeout(poll, ms === undefined ? POLL_MS[state] : ms);
    if (timer.unref) timer.unref();
  }
  const pollSoon = () => { epoch++; if (autoPoll) schedule(0); };

  async function apply(snap) {
    if (snap.unknown) return;
    known = true;
    let h = snap.health;
    if (h === "stopped" && (phase === "starting" || phase === "loading")) h = "starting";   // the launcher runs, the server is not listening yet
    // An unload that did not end the server (it is still up, nothing is launching) is not an expected stop any more.
    if (isUp(h) && !LAUNCH_PHASES.has(phase)) expectedStop = false;
    // Which model it is comes before the state, so that "Model loaded" can name it.
    if (isUp(h) && snap.ids && snap.ids.length) {
      const l = loadedLauncher(launchers.getConfig(), snap.ids);
      modelName = l ? l.name : snap.ids[0];
      currentId = l ? l.id : currentId;
      if (currentId) lastId = currentId;
    }
    setState(h);
    const a = state === "ready" && !!snap.answering;
    if (a !== busy) { busy = a; log(a ? "model is answering" : "model is idle"); }
    paint();
    syncGpu();
    if (state === "ready") await watchVram();
  }

  function setState(nw) {
    if (nw === state) return;
    const old = state;
    state = nw;
    busy = false;
    vramBase = 0;
    vramWarned = false;
    log("state " + old + " -> " + nw);
    paint();
    if (nw === "ready" && (old === "starting" || old === "loading")) note("Model loaded", (modelName || "The model") + " is ready.", "info");
    if (nw === "stopped") {
      if (isUp(old) && !expectedStop && !LAUNCH_PHASES.has(phase)) {
        const log0 = serverLogPath();
        const tail = log0 ? tailLines(log0, 3).join("\n") : "";
        note("The server stopped", tail ? "It was not stopped from here. Last log lines:\n" + tail : "It was not stopped from here.", "warn", () => openLog(log0), true);
      }
      modelName = "";
      if (!LAUNCH_PHASES.has(phase)) currentId = "";
    }
  }

  // ----- graphics routing -----

  // Where new apps should be sent now ("" = leave it as it is).
  //  - Wanted (the option and the icon are on): the Intel GPU while the model runs or loads, the idle
  //    setting otherwise. While the icon is not up (the separate tray program runs, or there is no
  //    notification area) nothing is changed: whoever has the icon manages it.
  //  - Not wanted (the user switched the option or the icon off): if the card may have been handed to the
  //    model, put it back, so that the setting is never left on the Intel GPU with nobody to change it.
  function wantedGpu() {
    if (!settings.gpuRouting || !settings.tray) return gpuMaybeIntegrated ? settings.gpuIdle : "";
    if (!tray) return "";
    if (LAUNCH_PHASES.has(phase)) return "Integrated";
    if (!known) return "";                                         // not looked at yet: a model may be running already
    return state === "starting" || isUp(state) ? "Integrated" : settings.gpuIdle;
  }
  const gpuWords = { Integrated: "the Intel GPU", Nvidia: "the NVIDIA GPU", Auto: "the GPU Windows picks" };

  // One write of the setting. Every write goes through here, so there is only ever one at a time, and when
  // it ends what is wanted by then is looked at again: the last decision wins. "quiet" is for the quit.
  function writeGpu(want, quiet) {
    const before = gpuApplied;
    const managed = settings.gpuRouting && settings.tray && !quiet;
    if (want === "Integrated") gpuMaybeIntegrated = true;          // it may land even if the answer is a failure (a timeout, a read-back that differs)
    log("graphics routing: switching to " + want + (quiet ? " (at quit)" : ""));
    gpuTask = gpu.router.apply(want).then(
      (msg) => {
        gpuApplied = want;
        gpuMaybeIntegrated = want === "Integrated";
        const line = String(msg).replace(/\s+/g, " ").trim();
        log("graphics routing: " + want + " (" + line + ")");
        append("gpu-route.log", want + (quiet ? " (at quit)" : "") + ": " + line);
        if (managed && before === "Integrated" && want !== "Integrated") {
          note("Graphics routing", "New apps can use the NVIDIA GPU again. Apps that were started while the model ran stay on the Intel GPU until you restart them.", "info");
        }
      },
      (e) => {
        gpuFailedFor = want;
        const why = String((e && e.message) || e);
        append("gpu-route.log", want + (quiet ? " (at quit)" : "") + " FAILED: " + why);
        // The page shows nothing about this, so it is said with the window in front too.
        note("Graphics routing failed",
          why + (gpuMaybeIntegrated && want !== "Integrated" ? " New apps may still start on the Intel GPU: set it back in NVIDIA Control Panel (Manage 3D settings > Preferred graphics processor)." : ""),
          "warn", () => openLog(logDir ? path.join(logDir, "gpu-route.log") : ""), true);
      }
    ).then(() => { gpuTask = null; syncGpu(); });
    return gpuTask;
  }

  // Keeps NVIDIA's preferred graphics processor in step with what is wanted.
  function syncGpu() {
    if (gpuTask || !gpu.router || disposed || quitWrite) return;
    const want = wantedGpu();
    if (!want) return;
    if (gpuFailedFor && want !== gpuFailedFor) gpuFailedFor = "";
    // Already there, unless the setting may really be on the Intel GPU although the last write said otherwise.
    if (want === gpuApplied && (want === "Integrated" || !gpuMaybeIntegrated)) return;
    if (want === gpuFailedFor) return;
    writeGpu(want, false);
  }
  const gpuText = () => (settings.gpuRouting ? "New apps start on " + (gpuWords[gpuApplied] || "an unknown GPU (not set yet)") : "Graphics routing is not managed");

  // For the quit. True when the card may have been handed to the model by this app (so a restore may be
  // owed), or a write is under way (it may be that one).
  const owesGpu = () => !!gpu.router && (gpuMaybeIntegrated || !!gpuTask);

  // Said before the app quits, and waited for (at most 12 s): if the model is not running (it stopped, or
  // never loaded), put the setting back, because after the quit nothing will. If the model runs, it stays on
  // the Intel GPU on purpose: that is what the option is for, and the README says so. An unload that is
  // under way is waited for. Never rejects.
  async function releaseGpu() {
    if (!owesGpu()) return;
    let timer = null;
    const work = (async () => {
      for (let round = 0; round < 8; round++) {
        while (gpuTask) await gpuTask;                             // a write in flight ends first
        if (!gpuMaybeIntegrated) return;
        while (phase === "stopping") await new Promise((r) => setTimeout(r, 150));   // the server is being ended: look when that is over
        if (gpuTask) continue;
        const snap = await take();
        if (gpuTask) continue;                                     // a look during the wait started a write: that one first
        if (snap.unknown || isUp(snap.health) || LAUNCH_PHASES.has(phase)) return;
        quitWrite = true;
        await writeGpu(settings.gpuIdle, true);
        return;
      }
    })();
    work.catch((e) => { append("gpu-route.log", "restore at quit FAILED: " + ((e && e.message) || e)); });
    await Promise.race([work.catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, 12000); })]);
    clearTimeout(timer);
  }

  // ----- GPU memory: has something else started using the card? -----

  // True once when memory has risen by the warning level above the lowest seen since the model
  // was ready; true again only after it has come back down (below half of that).
  function testVramRise(used) {
    if (settings.vramWarnMiB <= 0 || used < 0) return false;
    if (vramBase <= 0 || used < vramBase) vramBase = used;
    const rise = used - vramBase;
    if (vramWarned) { if (rise < settings.vramWarnMiB / 2) vramWarned = false; return false; }
    if (rise >= settings.vramWarnMiB) { vramWarned = true; return true; }
    return false;
  }

  async function watchVram() {
    if (settings.vramWarnMiB <= 0 || now() < vramNext) return;
    vramNext = now() + VRAM_EVERY_MS;
    const used = await gpu.usedMiB();
    if (state !== "ready") return;
    if (!testVramRise(used)) return;
    const rise = used - vramBase;
    const who = await gpu.holders({ serverProcess: launchers.getConfig().serverProcess, minMB: 100, top: 3 }).catch(() => []);
    const names = who.length ? " (" + who.map((h) => h.name + " (" + (h.mb / 1024).toFixed(1) + " GB)").join(", ") + ")" : "";
    note("Something else is using the GPU",
      "GPU memory is up " + rise + " MB since the model loaded" + names + ". A game or app may run badly, or push the model out of VRAM. Click here to stop the server.",
      "warn", () => stopServer({ fromNotice: true }), true);
  }

  // ----- the launchers' events -----

  function onLauncherState(e) {
    if (!e || typeof e.phase !== "string") return;
    phase = e.phase === "ready" || e.phase === "failed" || e.phase === "unloaded" ? "idle" : e.phase;
    log("launcher: " + e.phase + (e.name ? " " + e.name : "") + (e.message ? " | " + String(e.message).split("\n")[0] : ""));
    if (e.phase === "stopping") { expectedStop = true; launchOp = "stop"; }
    if (e.phase === "starting") { expectedStop = false; launchOp = "start"; if (e.id) { currentId = e.id; lastId = e.id; } if (e.name) modelName = e.name; }
    if (e.phase === "unloaded") expectedStop = true;
    if (e.phase === "failed") {
      // Whatever the launcher ended is not "stopped from outside". If the server turns out to be still up
      // (an unload that did not work), the next look clears this again.
      expectedStop = true;
      note(launchOp === "stop" ? "The server could not be stopped" : "The server did not start", e.message || "No reason was written; see the logs folder.", "warn", () => openLog());
    }
    if (tray) { epoch++; paint(); syncGpu(); if (autoPoll) schedule(0); }
  }

  // ----- the menu -----

  // One entry for each model of launchers.json (Start, Switch to, is loaded), then the one that stops the server.
  function modelItems(cfg, up, switching) {
    const t = [];
    for (const l of cfg.launchers) {
      let label = "Start " + l.name;
      let enabled = !switching && state === "stopped";
      let checked = false;
      if (state === "starting" || state === "other") enabled = false;
      else if (isUp(state) && l.id === currentId) { label = l.name + " is loaded"; checked = true; enabled = false; }
      else if (isUp(state)) { label = "Switch to " + l.name; enabled = !switching; }
      t.push({ label, type: checked ? "checkbox" : "normal", checked, enabled, click: () => pick(l.id) });
    }
    t.push({ label: "Stop the server (unload the model)", enabled: up && !switching, click: () => stopServer({}) });
    return t;
  }

  // What the system says about the login item ('enabled', 'requires-approval', 'not-registered',
  // 'not-found'), "" when the host does not tell.
  function loginStatus() {
    try { return host.loginItemStatus ? String(host.loginItemStatus() || "") : ""; } catch (e) { return ""; }
  }

  // The folder of the server log: the logs of the launcher in use (the server's and the start's).
  function openLogFolder() {
    const file = serverLogPath();
    const dir = file ? path.dirname(file) : logDir;
    if (dir && fs.existsSync(dir)) host.openPath(dir);
    else note("Log", "There is no log yet.", "info", null, true);
  }

  // The menu on a Mac: the newest notice, the state, the window, the models, then what is set, then the files.
  function menuMac(cfg, up, switching, head) {
    const t = [];
    if (noticeText()) t.push({ label: "Last: " + noticeText(), enabled: false });
    t.push({ label: head, enabled: false }, { type: "separator" });
    t.push({ label: "Open Local LLM Chat", click: () => host.showWindow() }, { type: "separator" });
    t.push(...modelItems(cfg, up, switching), { type: "separator" });
    t.push({ label: "Open at login", type: "checkbox", checked: !!(host.loginItem && host.loginItem()), enabled: !!host.packaged, click: (item) => host.setLoginItem(!!item.checked) });
    if (loginStatus() === "requires-approval") t.push({ label: "Approve it in System Settings > General > Login Items", enabled: false });
    t.push({ type: "separator" }, { label: "Open log folder", click: () => openLogFolder() }, { label: "Edit launchers.json", click: editFile });
    t.push({ type: "separator" }, { label: "Quit Local LLM Chat (the model keeps running)", click: () => host.quit() });
    return t;
  }

  function menuTemplate() {
    const cfg = launchers.getConfig();
    const up = state === "starting" || isUp(state);
    const switching = phase === "stopping" || phase === "starting" || phase === "loading";
    const head = (modelName && up ? modelName + ": " : "Local LLM: ") + text();
    if (mac) return menuMac(cfg, up, switching, head);
    const t = [{ label: head, enabled: false }];
    if (gpuMemText) t.push({ label: gpuMemText, enabled: false });
    t.push({ label: gpuText(), enabled: false }, { type: "separator" });
    t.push(...modelItems(cfg, up, switching), { type: "separator" });
    t.push({ label: "Move new apps to the Intel GPU while the model runs", type: "checkbox", checked: settings.gpuRouting, enabled: process.platform === "win32", click: (item) => setSettings({ gpuRouting: !!item.checked }) });
    t.push({ label: "Keep running in the tray when the window is closed", type: "checkbox", checked: settings.keepRunning, click: (item) => setSettings({ keepRunning: !!item.checked }) });
    t.push({ label: "Start with Windows (hidden, in the tray)", type: "checkbox", checked: !!(host.loginItem && host.loginItem()), enabled: !!host.packaged, click: (item) => host.setLoginItem(!!item.checked) });
    t.push({ label: "Open Local LLM Chat", click: () => host.showWindow() });
    t.push({ label: "Show the server log", click: () => openLog() });
    t.push({ label: "Edit launchers.json", click: editFile });
    t.push({ type: "separator" }, { label: "Quit Local LLM Chat (the model keeps running)", click: () => host.quit() });
    return t;
  }

  async function editFile() {
    let r;
    try { r = await launchers.openFile(); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
    if (r && !r.ok) note("Edit launchers.json", r.error || "The file could not be opened.", "warn", null, true);
  }

  function popMenu() {
    if (!tray) return;
    refreshGpuText();
    try { tray.popUpContextMenu(electron.Menu.buildFromTemplate(menuTemplate())); } catch (e) { log("menu failed: " + e.message); }
  }
  // The memory line is read after the menu is up, for the next click (nvidia-smi takes a moment).
  function refreshGpuText() {
    Promise.resolve(gpu.memoryText && gpu.memoryText()).then((s) => { gpuMemText = s || ""; }, () => {});
  }

  // ----- start and stop (the menu's, and the notice's) -----

  async function pick(id) {
    let r;
    try { r = await launchers.start(id); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
    if (r && !r.ok && !r.cancelled) note("Start", r.error || "The model could not be started.", "warn", null, true);
    pollSoon();
    return r;
  }

  async function stopServer(o) {
    const opts = {};
    if (busy) opts.warn = "The model is in the middle of an answer; it will be cut off.";
    let r;
    try { r = await launchers.stop(opts); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
    if (r && !r.ok && !r.cancelled) note("Stop", r.error || "The server could not be stopped.", "warn", null, true);
    pollSoon();
    return r;
  }

  // ----- showing and hiding the icon -----

  function createTray() {
    if (tray || !electron.Tray) return;
    // The icon was away (switched off, or another tray program had it): what was known about the server
    // then is stale, and the first look must not report a change that happened meanwhile as a surprise.
    if (!LAUNCH_PHASES.has(phase)) { state = "stopped"; busy = false; modelName = ""; currentId = ""; expectedStop = false; vramBase = 0; vramWarned = false; }
    try {
      const t = new electron.Tray(iconFor(ICON[state]));
      // A click on a menu bar item opens the menu at once; a double click is two clicks, not a gesture.
      if (mac && typeof t.setIgnoreDoubleClickEvents === "function") t.setIgnoreDoubleClickEvents(true);
      t.on("click", popMenu);
      t.on("right-click", popMenu);
      tray = t;
      known = false;
      lastPaint = "";
    } catch (e) {
      // No notification area to put it in (Explorer is not running): no icon, and so no keeping running.
      log("the icon could not be made: " + e.message);
      return;
    }
    paint();
    log("indicator shown");
  }
  function destroyTray() {
    clearTimeout(timer);
    if (!tray) return;
    try { tray.destroy(); } catch (e) { /* gone */ }
    tray = null;
    lastPaint = "";
    log("indicator hidden");
  }

  // Decides whether the icon should be there: switched on, on Windows, a model in launchers.json, and
  // not while the separate LLM Tray program runs.
  async function refreshActive() {
    if (disposed) return;
    const cfg = launchers.getConfig();
    hasLaunchers = cfg.launchers.length > 0 || (!!cfg.error && !!tray);
    blockedBy = settings.tray && supported ? ((await sys.exeRunning()) ? OTHER_TRAY() : "") : "";
    if (disposed) return !!tray;                                  // the app quit while the program list was read
    const want = settings.tray && supported && hasLaunchers && !blockedBy;
    if (want && !tray) { createTray(); if (tray) { epoch++; if (autoPoll) schedule(0); } }
    else if (!want && tray) {
      destroyTray();
      // A window that was hidden "in the tray" would be left with nothing to bring it back: show it.
      if (host.windowHidden && host.windowHidden()) host.showWindow();
    }
    syncGpu();
    return !!tray;
  }

  // ----- the page's view of it, and the settings -----

  function snapshot() {
    return {
      settings: Object.assign({}, settings),
      supported, shown: shown(), blockedBy, hasLaunchers,
      state, text: text(),
      loginItem: !!(host.loginItem && host.loginItem()), packaged: !!host.packaged,
      platform, gpuSupported: platform === "win32", loginItemStatus: loginStatus(), lastNotice: noticeText(),
    };
  }

  async function setSettings(patch) {
    const before = settings;
    const accepted = acceptedPatch(patch);
    delete accepted.hintShown;                                     // the hint is the indicator's own
    settings = cleanSettings(Object.assign({}, before, accepted));
    save();
    if (settings.tray !== before.tray) await refreshActive();
    // A failure is not retried until something changes; these changes are what could make a retry work.
    if (settings.gpuRouting !== before.gpuRouting || settings.tray !== before.tray || settings.gpuIdle !== before.gpuIdle) gpuFailedFor = "";
    if (settings.gpuRouting && !before.gpuRouting) gpuApplied = "";   // look at the setting afresh
    // On, off, the idle choice, the icon: whichever it was, work out what is wanted now (and put the card back if
    // it is not wanted any more).
    syncGpu();
    if (settings.vramWarnMiB !== before.vramWarnMiB) { vramBase = 0; vramWarned = false; }
    return snapshot();
  }

  // ----- the window and the app -----

  // Whether closing the window leaves the app running (in the tray).
  const keepsRunning = () => !!tray && settings.keepRunning;

  // Said once, the first time a closed window leaves the app in the tray.
  function hiddenToTray() {
    if (mac || settings.hintShown) return;                         // a Mac keeps the app in the Dock: nothing to explain
    settings.hintShown = true;
    save();
    note("Still running", "Local LLM Chat is in the system tray. Click the icon to open the chat, load a model, or quit.", "info", () => host.showWindow(), true);
  }

  async function start() {
    log("started (" + (supported ? (mac ? "macos" : "windows") : "unsupported platform") + ")");
    await refreshActive();
    if (autoPoll && !exeTimer) {
      exeTimer = setInterval(() => { if (settings.tray) refreshActive().catch(() => {}); }, EXE_CHECK_MS);
      if (exeTimer.unref) exeTimer.unref();
    }
    return !!tray;
  }

  function dispose() {
    disposed = true;
    clearTimeout(timer);
    clearInterval(exeTimer);
    destroyTray();
  }

  return {
    start, dispose, snapshot, setSettings, keepsRunning, hiddenToTray, onLauncherState, menuTemplate, popMenu, refreshActive, owesGpu, releaseGpu,
    // for the tests
    pollOnce: async () => { const snap = await take(); await apply(snap); },
    state: () => ({ state, busy, modelName, currentId, phase, gpuApplied, gpuMaybeIntegrated, gpuFailedFor, expectedStop, lastNote, shown: !!tray }),
    isShown: shown,
  };
}

module.exports = { createIndicator, isSupportedPlatform, cleanSettings, DEFAULTS, defaultSys, tailLines };
