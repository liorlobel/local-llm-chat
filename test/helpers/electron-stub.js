"use strict";
// Loads main.js under plain Node with a stand-in for the "electron" module, so the
// main-process logic (IPC handlers, server detection, streaming, menu, export, what happens on
// a reload or a quit) can be tested without launching Electron.
//
// It also holds a stand-in for a slow disk (a USB disk or a network share), for tests that
// press Stop while a tool writes: see slowDisk below.
//
// And it can make main.js believe it runs on another system (opts.platform of loadMain), with the
// parts of Electron that only a Mac has: see "what a Mac has" below.

const Module = require("module");
const path = require("path");
const os = require("os");
const fs = require("fs");
const { EventEmitter } = require("events");

// The slow disk. It is used only in a process started with --require of this file (worker
// threads load such a file too) and only in its worker threads, where the tools run, when
// LLMCHAT_SLOW_DISK is a number of milliseconds (a worker reads it when it starts). Then, for
// files whose name contains SLOWREAD, fs.promises.readFile waits that long first; for files
// whose name contains SLOWWRITE (a temporary file next to one has it in its name too), a write
// through a file handle (FileHandle.writeFile) writes the first half, waits that long, then
// writes the rest. For files whose name contains SLOWCOPY, a copy (fs.copyFileSync, and
// fs.promises.copyFile) waits that long first: a Mac copies a big file with copyfile(3), which can finish
// at once, and a test that presses Stop during a copy needs the copy to take time. Nothing else is touched.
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
  const slowCopy = (from, to) => String(from).includes("SLOWCOPY") || String(to).includes("SLOWCOPY");
  const copyFileSync = fs.copyFileSync;
  fs.copyFileSync = function (from, to, ...rest) {
    // The thread sleeps, as it does while the real copy runs (a synchronous call blocks it either way).
    if (slowCopy(from, to)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    return copyFileSync.call(this, from, to, ...rest);
  };
  const copyFile = fsp.copyFile;
  fsp.copyFile = async function (from, to, ...rest) {
    if (slowCopy(from, to)) await pause();
    return copyFile.call(this, from, to, ...rest);
  };
})();

// The platform main.js sees. loadMain({ platform: "darwin" }) makes process.platform say so from before
// main.js loads until dispose() (or the end of the process), and the real value comes back after that.
// Modules that work something out from the platform when they load (a constant such as IS_WIN) are loaded
// once under the real platform first (warmUp), so that only main.js and what it reads at call time
// see the other one.
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
let platformChanged = false;
function setPlatform(name) {
  Object.defineProperty(process, "platform", { value: name, configurable: true });
  platformChanged = true;
}
function restorePlatform() {
  if (!platformChanged) return;
  Object.defineProperty(process, "platform", realPlatform);
  platformChanged = false;
}
process.once("exit", restorePlatform);

const MAIN_FILE = path.join(__dirname, "..", "..", "main.js");
function warmUp() {
  const names = new Set();
  for (const m of fs.readFileSync(MAIN_FILE, "utf8").matchAll(/require\("\.\/([A-Za-z0-9_-]+)"\)/g)) names.add(m[1]);
  // Under the real platform, whatever a test (withPlatform) has made the process say meanwhile.
  const now = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", realPlatform);
  try {
    for (const name of names) {
      try { require(path.join(__dirname, "..", "..", name + ".js")); } catch (e) { /* main.js reports it when it needs it */ }
    }
  } finally {
    Object.defineProperty(process, "platform", now);
  }
}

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
// opts.platform: "darwin", "win32" or "linux": what process.platform says from before main.js loads until
// the returned dispose() is called (and main.js is evaluated afresh by each call that has it). It also adds what a Mac has (below) unless opts.extras is false;
// opts.extras: true adds those without changing the platform. opts.electron: members merged into the
// stand-in for the "electron" module last (a value of undefined removes one). opts.inApplications:
// false = app.isInApplicationsFolder() says no. opts.loginStatus: the status a Mac's login item reports
// ("requires-approval", ...); opts.openedAtLogin: wasOpenedAtLogin says so.
function loadMain(opts) {
  const o = opts || {};
  // The test servers answer at once, but a CI runner busy with every test file at the same time has taken more than
  // main.js's 1.5 s and 2 s to get the answer through (Windows, 13 December 2026), and the test then saw no server.
  // Ten seconds here; the app keeps its own limits. A test that sets the variable itself keeps its value.
  if (!process.env.LLMCHAT_ASK_MS) process.env.LLMCHAT_ASK_MS = "10000";
  // What a Mac has and the stand-in has not had until now: the Dock, the sleep blocker, the power monitor, the
  // theme, a menu that pops up, the clipboard, images that can be a template. All of it is recorded, never done.
  const extras = o.extras !== undefined ? !!o.extras : typeof o.platform === "string";
  const appCalls = [];          // what main.js asked of the app and the stand-in ignores: ["setName", "x"], ["focus", {...}], ...
  const dockCalls = [];         // each call on app.dock: ["setIcon", path], ["bounce"], ...
  const blockers = new Map();   // powerSaveBlocker: id -> type, for the ones that are held
  const blockerCalls = [];      // ["start", type, id] and ["stop", id], in order
  const menuPopups = [];        // each menu main.js popped up: { template, options }
  const clipboardTexts = [];    // each clipboard.writeText
  const allWindows = [];        // every window that was made, destroyed or not
  const sent = [];            // every webContents.send(channel, data), in order
  const handlers = new Map(); // ipcMain.handle registrations
  const ons = new Map();      // ipcMain.on registrations (the messages the page sends without waiting for an answer)

  // app.getPath(name): separate temporary folders, so tests can tell them apart.
  // The real path: a Mac's temp folder is behind a link (/var -> /private/var), and a program that resolves links
  // (the file tools do) must find the same name. Not the .native form: on Windows it would spell the folder differently.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-test-")));
  made.push(root);
  const paths = {};
  for (const name of extras ? ["appData", "downloads", "home", "documents", "logs"] : ["userData", "downloads", "home"]) {
    paths[name] = path.join(root, name);
    fs.mkdirSync(paths[name]);
  }
  // As Electron on a Mac: the data folder is in the Application Support folder, under the app's name.
  if (extras) {
    paths.userData = path.join(paths.appData, "local-llm-chat");
    fs.mkdirSync(paths.userData);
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
    for (const fn of (listeners[where].get(name) || []).slice()) fn(...args);   // a copy: once() takes itself out while this runs
  };

  let window = null;
  let windowOpenHandler = null; // what main.js gave setWindowOpenHandler
  const reloads = [];           // each webContents.reload() main.js asked for
  const throttles = [];         // each webContents.setBackgroundThrottling() main.js made
  let loading = false;          // what webContents.isLoading() says (setLoading)
  const zoomCalls = [];         // each webContents.setZoomFactor() main.js made (the text size)
  // Global shortcuts: the combinations main.js holds (opts.takenShortcuts: ones another program has already).
  const shortcuts = new Map();
  const externalLinks = [];     // each URL main.js handed to shell.openExternal
  // The connected displays (what screen.getAllDisplays answers); a test can pass its own.
  const displays = (opts && opts.displays) || [{
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 },
  }];
  // What window-state.json holds before main.js starts, for a test of the saved position.
  if (opts && opts.windowState) fs.writeFileSync(path.join(paths.userData, "window-state.json"), JSON.stringify(opts.windowState));
  // opts.launchersJson: what launchers.json holds (the tray indicator shows only when it lists a model).
  if (opts && opts.launchersJson) fs.writeFileSync(path.join(paths.userData, "launchers.json"), JSON.stringify(opts.launchersJson));
  // opts.hotkeyJson: what hotkey.json holds when main.js starts (the combination that brings the window up).
  if (opts && opts.hotkeyJson) fs.writeFileSync(path.join(paths.userData, "hotkey.json"), JSON.stringify(opts.hotkeyJson));
  // opts.remoteJson: what remote.json holds when main.js starts (remote control: on or off, port, paired devices).
  if (opts && opts.remoteJson) fs.writeFileSync(path.join(paths.userData, "remote.json"), JSON.stringify(opts.remoteJson));
  if (opts && typeof opts.remoteText === "string") fs.writeFileSync(path.join(paths.userData, "remote.json"), opts.remoteText); // the file as it is, damaged or not
  class BrowserWindow {
    constructor(options) {
      window = this;
      allWindows.push(this);
      // What main.js asked for (size, position, webPreferences), and the window's own state,
      // which a test can change: bounds, normalBounds (the restored size while maximized),
      // maximized.
      this.options = options || {};
      this.visible = this.options.show !== false;   // show: false = made hidden (started with Windows)
      this.bounds = { x: 0, y: 0, width: 1100, height: 750 };
      this.normalBounds = null;
      this.maximized = false;
      this.webContents = {
        // The handler main.js sets for window.open() and target=_blank links.
        setWindowOpenHandler(fn) { windowOpenHandler = fn; },
        reload() { reloads.push("reload"); },
        setZoomFactor: (f) => { zoomCalls.push(f); },
        isDestroyed: () => this.destroyed === true,
        isLoading: () => loading,
        // remote control: a window hidden in the tray is not slowed down while a phone watches it
        setBackgroundThrottling: (on) => { throttles.push(on); },
        on: (name, fn) => listen("webContents", name, fn),
        once: (name, fn) => {
          const wrapper = (...args) => { const l = listeners.webContents.get(name) || []; const i = l.indexOf(wrapper); if (i >= 0) l.splice(i, 1); fn(...args); };
          listen("webContents", name, wrapper);
        },
        // JSON round trip: IPC hands the renderer a copy, never a shared object.
        send: (channel, data) => sent.push({ channel, data: JSON.parse(JSON.stringify(data)) }),
      };
    }
    // As in Electron, maximizing a window that is not shown shows it.
    maximize() { this.maximizeCalls = (this.maximizeCalls || 0) + 1; this.maximized = true; this.visible = true; }
    loadFile() {}
    on(name, fn) { listen("window", name, fn); }
    once(name, fn) {
      const wrapper = (...args) => { const l = listeners.window.get(name) || []; const i = l.indexOf(wrapper); if (i >= 0) l.splice(i, 1); fn(...args); };
      listen("window", name, wrapper);
    }
    isDestroyed() { return this.destroyed === true; }
    isMaximized() { return this.maximized === true; }
    // Native full screen (a Mac): entering and leaving it are events, as in Electron.
    isFullScreen() { return this.fullScreen === true; }
    setFullScreen(on) {
      const was = this.fullScreen === true;
      this.fullScreen = !!on;
      if (was !== this.fullScreen) emit("window", this.fullScreen ? "enter-full-screen" : "leave-full-screen");
    }
    // As Electron: "close" first, and a listener can keep the window with preventDefault(); otherwise it is gone.
    close() {
      if (this.destroyed === true) return;
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      emit("window", "close", event);
      if (!event.defaultPrevented) this.destroy();
    }
    destroy() {
      if (this.destroyed === true) return;
      this.destroyed = true;
      this.visible = false;
      emit("window", "closed");
    }
    // A second start of the installed app brings the window forward.
    isMinimized() { return this.minimized === true; }
    restore() { this.minimized = false; }
    focus() { this.focused = (this.focused || 0) + 1; }
    // Showing and hiding (the tray): visible by default, like a window that was made with show: true.
    show() { this.visible = true; this.shownCalls = (this.shownCalls || 0) + 1; emit("window", "show"); }
    hide() { this.visible = false; }
    // Electron on Windows: a minimized window is not "visible" either.
    isVisible() { return this.visible !== false && this.minimized !== true; }
    isFocused() { return this.focusedNow === true; }
    getBounds() { return this.bounds; }
    // Electron: the restored size, whatever the window is doing now (maximized, minimized).
    getNormalBounds() { return this.normalBounds || this.bounds; }
    static getAllWindows() { return window && window.destroyed !== true ? [window] : []; }
    static getFocusedWindow() { return window && window.destroyed !== true ? window : null; }
    static fromWebContents(webContents) { return window && window.webContents === webContents ? window : null; }
  }

  // The application menu is kept as the template it was built from.
  let applicationMenu = null;
  const Menu = {
    // A Mac's menus pop up (the right-click menu): the call is recorded in menuPopups.
    buildFromTemplate: (template) => (extras ? { template, popup: (options) => { menuPopups.push({ template, options }); } } : { template }),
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
  // The login item (start with Windows): what main.js set, and what it reads back.
  const loginSets = [];
  const login = { openAtLogin: false, args: [] };
  // The platform is asked when the call comes (a test may change it). As on Windows, the entry is read back only with
  // the arguments it was written with. A Mac has no arguments (and no path): it answers with a status, which
  // opts.loginStatus can set ("requires-approval", ...).
  app.getLoginItemSettings = (q) => {
    if (process.platform === "darwin") {
      const status = (o.loginStatus) || (login.openAtLogin ? "enabled" : "not-registered");
      return { openAtLogin: login.openAtLogin, openAsHidden: false, wasOpenedAtLogin: !!o.openedAtLogin, wasOpenedAsHidden: false, restoreState: false, status, executableWillLaunchAtLogin: login.openAtLogin, launchItems: [] };
    }
    return { openAtLogin: login.openAtLogin && JSON.stringify((q && q.args) || []) === JSON.stringify(login.args) };
  };
  app.setLoginItemSettings = (s) => {
    loginSets.push(JSON.parse(JSON.stringify(s)));
    login.openAtLogin = s.openAtLogin;
    login.args = process.platform === "darwin" ? [] : s.args || [];
  };
  app.getVersion = () => "9.9.9";
  // The app's own members that a Mac uses (opts.app can replace any of them, or remove one with undefined).
  if (extras) {
    app.name = "local-llm-chat";
    app.getName = () => app.name;
    app.setName = (name) => { appCalls.push(["setName", name]); app.name = name; };
    app.setPath = (name, value) => { appCalls.push(["setPath", name, value]); paths[name] = value; fs.mkdirSync(value, { recursive: true }); };
    app.setAboutPanelOptions = (options) => { appCalls.push(["setAboutPanelOptions", options]); };
    app.focus = (options) => { appCalls.push(["focus", options]); };
    app.isInApplicationsFolder = () => o.inApplications !== false;
    app.moveToApplicationsFolder = () => { appCalls.push(["moveToApplicationsFolder"]); return true; };
    app.dock = {};
    for (const name of ["setIcon", "bounce", "setBadge", "hide", "show", "setMenu"]) app.dock[name] = (...args) => { dockCalls.push([name, ...args]); };
  }
  Object.assign(app, opts && opts.app);

  const electron = {
    app,
    BrowserWindow,
    Menu,
    dialog,
    // on() is for the synchronous calls (storage:load); the tests have no use for them.
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn), on: (channel, fn) => { (ons.get(channel) || ons.set(channel, []).get(channel)).push(fn); } },
    shell: { openExternal(url) { externalLinks.push(url); }, openPath: async () => "", showItemInFolder() {} },
    // The displays: getAllDisplays and getPrimaryDisplay, each with a workArea.
    // (the tray classes are added below, only when opts.tray: most tests have no use for an icon)
    screen: { getAllDisplays: () => displays, getPrimaryDisplay: () => displays[0] },
    globalShortcut: {
      register: (acc, fn) => {
        if (((opts && opts.takenShortcuts) || []).includes(acc)) return false;
        shortcuts.set(acc, fn);
        return true;
      },
      unregister: (acc) => { shortcuts.delete(acc); },
    },
  };

  // An image: what nativeImage makes. A template image is what the menu bar of a Mac wants (it is drawn in the menu bar's colour).
  const makeImage = (kind, source, options) => ({
    kind, source, options: options || null, representations: [], template: false,
    addRepresentation(r) { this.representations.push(r); },
    setTemplateImage(on) { this.template = !!on; },
    isTemplateImage() { return this.template === true; },
    isEmpty() { return false; },
  });
  const nativeImage = {
    createFromBuffer: (buffer, options) => makeImage("buffer", buffer, options),
    createFromPath: (p) => makeImage("path", p),
    createFromBitmap: (buffer, options) => makeImage("bitmap", buffer, options),
    createEmpty: () => makeImage("empty", null),
  };
  // The things a Mac has (Electron's powerSaveBlocker, powerMonitor, nativeTheme, autoUpdater, clipboard). The event
  // emitters are for the test to emit on: main.powerMonitor.emit("shutdown").
  const powerSaveBlocker = {
    start: (type) => { const id = blockerCalls.filter((c) => c[0] === "start").length + 1; blockers.set(id, type); blockerCalls.push(["start", type, id]); return id; },
    stop: (id) => { blockers.delete(id); blockerCalls.push(["stop", id]); },
    isStarted: (id) => blockers.has(id),
  };
  const powerMonitor = new EventEmitter();
  const nativeTheme = Object.assign(new EventEmitter(), { themeSource: "system", shouldUseDarkColors: false });
  const autoUpdater = Object.assign(new EventEmitter(), {
    setFeedURL: (feed) => { appCalls.push(["autoUpdater.setFeedURL", feed]); },
    checkForUpdates: () => { appCalls.push(["autoUpdater.checkForUpdates"]); },
    quitAndInstall: () => { appCalls.push(["autoUpdater.quitAndInstall"]); },
  });
  const clipboard = { writeText: (text) => { clipboardTexts.push(String(text)); }, readText: () => (clipboardTexts.length ? clipboardTexts[clipboardTexts.length - 1] : "") };
  if (extras) Object.assign(electron, { powerSaveBlocker, powerMonitor, nativeTheme, autoUpdater, clipboard, nativeImage });

  // The tray icon and its notices, when a test asks (opts.tray): recorded, never shown.
  const trays = [];
  const notifications = [];
  if (opts && opts.tray) {
    // The real LLM Tray program may be running on this machine: the icon must not depend on that.
    process.env.LLMCHAT_TRAY_EXE_NAME = "LLM Tray (no such test program).exe";
    // And the graphics card is never touched from a test: no nvidia-smi, no driver setting (gpu.js honours this).
    process.env.LLMCHAT_NO_GPU = "1";
    electron.Tray = class {
      constructor(image) { this.image = image; this.handlers = {}; this.destroyed = false; this.popped = []; trays.push(this); }
      on(name, fn) { (this.handlers[name] = this.handlers[name] || []).push(fn); }
      setImage(image) { this.image = image; }
      setToolTip(text) { this.tooltip = text; }
      popUpContextMenu(menu) { this.popped.push(menu); }
      // A Mac's menu bar item: a title next to the icon, no double click, a menu that opens on a click.
      setTitle(title) { this.title = title; }
      setIgnoreDoubleClickEvents(on) { this.ignoreDoubleClick = !!on; }
      setContextMenu(menu) { this.contextMenu = menu; }
      destroy() { this.destroyed = true; }
    };
    if (!extras) electron.nativeImage = { createFromBitmap: () => ({ addRepresentation() {} }) };
    electron.Notification = class {
      constructor(o) { this.options = o; this.handlers = {}; notifications.push(this); }
      on(name, fn) { (this.handlers[name] = this.handlers[name] || []).push(fn); }
      show() { this.shown = true; }
      static isSupported() { return true; }
    };
  }

  // opts.electron goes in last, over everything above.
  if (opts && opts.electron) {
    for (const [key, value] of Object.entries(opts.electron)) {
      if (value === undefined) delete electron[key];
      else electron[key] = value;
    }
  }

  const realLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === "electron" ? electron : realLoad.call(this, request, ...rest);
  };
  // opts.hidden: started with --hidden, as the login item does (main.js reads it when it loads).
  if (opts && opts.hidden) process.argv.push("--hidden");
  const requested = typeof o.platform === "string" && o.platform ? o.platform : "";
  try {
    if (requested) {
      restorePlatform();        // a platform an earlier call left in place is not the real one
      warmUp();
      setPlatform(requested);
      delete require.cache[require.resolve(MAIN_FILE)];   // main.js is read again for this platform, as many times as a test asks
    }
    require(MAIN_FILE);
  } catch (err) {
    if (requested) restorePlatform();
    throw err;
  } finally {
    Module._load = realLoad;
    if (opts && opts.hidden) process.argv.splice(process.argv.lastIndexOf("--hidden"), 1);
  }

  return {
    sent,
    paths,
    // The platform main.js was loaded for (the one process.platform says until dispose()), and the way back to the real one.
    platform: requested || process.platform,
    dispose: restorePlatform,
    // The stand-in for the "electron" module that main.js was given (a test can call its members or look at what main.js did to them).
    electron,
    // What a Mac has, recorded (see above): calls on the app, the Dock, the sleep blocker, pop-up menus, the clipboard.
    appCalls,
    dockCalls,
    power: { calls: blockerCalls, held: () => [...blockers.entries()].map(([id, type]) => ({ id, type })) },
    powerMonitor,
    nativeTheme,
    autoUpdater,
    menuPopups,
    clipboardTexts,
    windows: () => allWindows.slice(),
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
    throttles,
    setLoading(on) { loading = !!on; },
    zoomCalls,
    shortcuts,
    externalLinks,
    trays: () => trays,
    notifications: () => notifications,
    loginSets,
    displays,
    emitWebContents: (name, ...args) => emit("webContents", name, ...args),
    emitWindow: (name, ...args) => emit("window", name, ...args),
    invoke(channel, ...args) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error("no ipcMain handler registered for " + channel);
      return fn({ sender: window ? window.webContents : null }, ...args);
    },
    // The same from another sender (another window, a frame that is not the app's): what a handler must not trust.
    invokeFrom(sender, channel, ...args) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error("no ipcMain handler registered for " + channel);
      return fn({ sender }, ...args);
    },
    // A message the page sends with ipcRenderer.send (ipcMain.on): from the window, or from another sender.
    emitIpc(channel, ...args) { for (const fn of ons.get(channel) || []) fn({ sender: window ? window.webContents : null }, ...args); },
    emitIpcFrom(sender, channel, ...args) { for (const fn of ons.get(channel) || []) fn({ sender }, ...args); },
    // main.js creates its window in app.whenReady().then(...); wait one turn for that.
    ready: new Promise((resolve) => setImmediate(resolve)),
  };
}

module.exports = { loadMain };
