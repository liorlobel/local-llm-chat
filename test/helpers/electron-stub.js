"use strict";
// Loads main.js under plain Node with a stand-in for the "electron" module, so the
// main-process logic (IPC handlers, server detection, streaming, menu, export, what happens on
// a reload or a quit) can be tested without launching Electron.
//
// It also holds a stand-in for a slow disk (a USB disk or a network share), for tests that
// press Stop while a tool writes: see slowDisk below.

const Module = require("module");
const path = require("path");
const os = require("os");
const fs = require("fs");

// The slow disk. It is used only in a process started with --require of this file (worker
// threads load such a file too) and only in its worker threads, where the tools run, when
// LLMCHAT_SLOW_DISK is a number of milliseconds (a worker reads it when it starts). Then, for
// files whose name contains SLOWREAD, fs.promises.readFile waits that long first; for files
// whose name contains SLOWWRITE (a temporary file next to one has it in its name too), a write
// through a file handle (FileHandle.writeFile) writes the first half, waits that long, then
// writes the rest. Nothing else is touched.
(function slowDisk() {
  const ms = Number(process.env.LLMCHAT_SLOW_DISK);
  if (!(ms > 0) || require("worker_threads").isMainThread) return;
  const fsp = fs.promises;
  const pause = () => new Promise((resolve) => setTimeout(resolve, ms));
  const readFile = fsp.readFile;
  fsp.readFile = async function (p, ...rest) {
    if (String(p).includes("SLOWREAD")) await pause();
    return readFile.call(this, p, ...rest);
  };
  const open = fsp.open;
  fsp.open = async function (p, ...rest) {
    const fh = await open.call(this, p, ...rest);
    if (String(p).includes("SLOWWRITE")) {
      fh.writeFile = async (data) => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
        const half = Math.floor(buf.length / 2);
        await fh.write(buf, 0, half, 0);
        await pause();
        await fh.write(buf, half, buf.length - half, half);
      };
    }
    return fh;
  };
})();

// The temporary folders made below are removed when the test process ends (node --test runs
// each test file in its own process).
const made = [];
process.once("exit", () => {
  for (const dir of made) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* still in use: the OS cleans temp */ }
  }
});

// opts.app: extra properties for the stand-in app (isPackaged, requestSingleInstanceLock).
// opts.displays: the connected displays (each with a workArea). opts.windowState: what
// window-state.json holds when main.js starts.
function loadMain(opts) {
  const sent = [];            // every webContents.send(channel, data), in order
  const handlers = new Map(); // ipcMain.handle registrations

  // app.getPath(name): separate temporary folders, so tests can tell them apart.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-test-"));
  made.push(root);
  const paths = {};
  for (const name of ["userData", "downloads", "home"]) {
    paths[name] = path.join(root, name);
    fs.mkdirSync(paths[name]);
  }

  // Listeners main.js registers on the app, the window and its webContents, so that a test
  // can fire those events (a reload, a crashed page, a quit).
  const listeners = { app: new Map(), window: new Map(), webContents: new Map() };
  const listen = (where, name, fn) => {
    const m = listeners[where];
    if (!m.has(name)) m.set(name, []);
    m.get(name).push(fn);
  };
  const emit = (where, name, ...args) => {
    for (const fn of listeners[where].get(name) || []) fn(...args);
  };

  let window = null;
  let windowOpenHandler = null; // what main.js gave setWindowOpenHandler
  const reloads = [];           // each webContents.reload() main.js asked for
  const externalLinks = [];     // each URL main.js handed to shell.openExternal
  // The connected displays (what screen.getAllDisplays answers); a test can pass its own.
  const displays = (opts && opts.displays) || [{
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 },
  }];
  // What window-state.json holds before main.js starts, for a test of the saved position.
  if (opts && opts.windowState) fs.writeFileSync(path.join(paths.userData, "window-state.json"), JSON.stringify(opts.windowState));
  class BrowserWindow {
    constructor(options) {
      window = this;
      // What main.js asked for (size, position, webPreferences), and the window's own state,
      // which a test can change: bounds, normalBounds (the restored size while maximized),
      // maximized.
      this.options = options || {};
      this.bounds = { x: 0, y: 0, width: 1100, height: 750 };
      this.normalBounds = null;
      this.maximized = false;
      this.webContents = {
        // The handler main.js sets for window.open() and target=_blank links.
        setWindowOpenHandler(fn) { windowOpenHandler = fn; },
        reload() { reloads.push("reload"); },
        on: (name, fn) => listen("webContents", name, fn),
        // JSON round trip: IPC hands the renderer a copy, never a shared object.
        send: (channel, data) => sent.push({ channel, data: JSON.parse(JSON.stringify(data)) }),
      };
    }
    maximize() { this.maximizeCalls = (this.maximizeCalls || 0) + 1; }
    loadFile() {}
    on(name, fn) { listen("window", name, fn); }
    isDestroyed() { return false; }
    isMaximized() { return this.maximized === true; }
    // A second start of the installed app brings the window forward.
    isMinimized() { return this.minimized === true; }
    restore() { this.minimized = false; }
    focus() { this.focused = (this.focused || 0) + 1; }
    getBounds() { return this.bounds; }
    // Electron: the restored size, whatever the window is doing now (maximized, minimized).
    getNormalBounds() { return this.normalBounds || this.bounds; }
    static getAllWindows() { return window ? [window] : []; }
    static getFocusedWindow() { return window; }
    static fromWebContents(webContents) { return window && window.webContents === webContents ? window : null; }
  }

  // The application menu is kept as the template it was built from.
  let applicationMenu = null;
  const Menu = {
    buildFromTemplate: (template) => ({ template }),
    setApplicationMenu: (menu) => { applicationMenu = menu; },
    getApplicationMenu: () => applicationMenu,
  };

  // The native save dialog: records what it was asked and answers with whatever the
  // test put in saveDialog.answer (by default the user cancels).
  const saveDialog = { calls: [], answer: { canceled: true } };
  // The folder picker and message box (file access) work the same way.
  const openDialog = { calls: [], answer: { canceled: true, filePaths: [] } };
  const messageBox = { calls: [], answer: { response: 1 } };
  const answer = (ctl, args) => {
    const opts = args[args.length - 1];
    ctl.calls.push(opts);
    return typeof ctl.answer === "function" ? ctl.answer(opts) : ctl.answer;
  };
  const dialog = {
    showSaveDialog: async (...args) => answer(saveDialog, args),
    showOpenDialog: async (...args) => answer(openDialog, args),
    showMessageBox: async (...args) => answer(messageBox, args),
  };

  // app.quit() as Electron does it: "before-quit" first, whose listeners can call
  // preventDefault() to keep the app running. Each call is recorded in quitLog as "prevented"
  // or "quit"; the test process itself goes on either way.
  const quitLog = [];
  const app = {
    getPath: (name) => {
      if (!paths[name]) throw new Error("app.getPath: no stand-in for " + name);
      return paths[name];
    },
    whenReady: () => Promise.resolve(),
    on(name, fn) { listen("app", name, fn); return app; },
    quit() {
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      emit("app", "before-quit", event);
      quitLog.push(event.defaultPrevented ? "prevented" : "quit");
    },
  };
  Object.assign(app, opts && opts.app);

  const electron = {
    app,
    BrowserWindow,
    Menu,
    dialog,
    // on() is for the synchronous calls (storage:load); the tests have no use for them.
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn), on() {} },
    shell: { openExternal(url) { externalLinks.push(url); }, openPath: async () => "", showItemInFolder() {} },
    // The displays: getAllDisplays and getPrimaryDisplay, each with a workArea.
    screen: { getAllDisplays: () => displays, getPrimaryDisplay: () => displays[0] },
  };

  const realLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === "electron" ? electron : realLoad.call(this, request, ...rest);
  };
  try {
    require(path.join(__dirname, "..", "..", "main.js"));
  } finally {
    Module._load = realLoad;
  }

  return {
    sent,
    paths,
    saveDialog,
    openDialog,
    messageBox,
    // The template passed to Menu.setApplicationMenu(Menu.buildFromTemplate(...)).
    menuTemplate: () => (applicationMenu ? applicationMenu.template : null),
    // Quitting, and firing the window's and its webContents' events (main.js registers them
    // once the window exists, after ready).
    quit: () => app.quit(),
    quitLog,
    emitApp: (name, ...args) => emit("app", name, ...args),
    window: () => window,
    // The window's creation options, what the page's links do (windowOpen answers like
    // setWindowOpenHandler's callback: { action }), and the reloads and external links so far.
    windowOptions: () => (window ? window.options : null),
    windowOpen: (url) => (windowOpenHandler ? windowOpenHandler({ url }) : null),
    reloads,
    externalLinks,
    displays,
    emitWebContents: (name, ...args) => emit("webContents", name, ...args),
    emitWindow: (name, ...args) => emit("window", name, ...args),
    invoke(channel, ...args) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error("no ipcMain handler registered for " + channel);
      return fn({ sender: window ? window.webContents : null }, ...args);
    },
    // main.js creates its window in app.whenReady().then(...); wait one turn for that.
    ready: new Promise((resolve) => setImmediate(resolve)),
  };
}

module.exports = { loadMain };
