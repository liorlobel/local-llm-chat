const electron = require("electron");
const { app, BrowserWindow, ipcMain, shell, dialog, screen, Tray, Menu, nativeImage, Notification, globalShortcut, powerSaveBlocker, nativeTheme, clipboard } = electron;
const path = require("path");
const fs = require("fs");
const http = require("http");
const https = require("https");
const zlib = require("zlib");
const { Readable, pipeline } = require("stream");

// The system the app runs on. It is asked where a decision is made and never kept (a test starts the app as another system).
const plat = () => process.platform;
const APP_NAME = "Local LLM Chat";

// For tests and development: keep this run's chats and settings in another folder.
if (process.env.LLMCHAT_USER_DATA && typeof app.setPath === "function") {
  app.setPath("userData", process.env.LLMCHAT_USER_DATA);
}

// macOS: the menu bar, the About panel and the Dock show app.name, which is "local-llm-chat" (package.json has no
// productName, and must not get one: that would move the data folder on Windows). The name is changed for the
// display, and the data folder is pinned first, so that no name can ever move it: it is
// ~/Library/Application Support/local-llm-chat, as the folder of the same name on the other systems.
if (plat() === "darwin") {
  if (!process.env.LLMCHAT_USER_DATA && typeof app.setPath === "function") app.setPath("userData", path.join(app.getPath("appData"), "local-llm-chat"));
  if (typeof app.setName === "function") app.setName(APP_NAME);
}

// The installed app has one window: starting it again brings that window forward. Two copies
// would share one set of chats, and installing an update from one would close the other
// without warning. A copy run from source can still be started more than once. (The lock
// belongs to the profile folder, so this comes after the lines above.)
const alreadyRunning = !!app.isPackaged && !app.requestSingleInstanceLock();
if (alreadyRunning) app.quit();

// FILE-ACCESS: lets the model read files in folders chosen in Settings (fileaccess-main.js).
const fileAccess = require("./fileaccess-main");
// Upgrading the app from its GitHub releases (updates.js, Settings > Updates).
const { createUpdates } = require("./updates");
// Loading, switching and unloading models from the chat (launchers.js, launchers.json in the data folder).
const { createLaunchers } = require("./launchers");
// The status icon in the system tray: the model server's state, and the Models menu without the window (indicator.js).
const { createIndicator } = require("./indicator");
// The chats as files in the data folder, with backups (store.js).
const { createStore } = require("./store");
// The model this app was set up around (bundledmodel.js) and the download that gets it when it is
// not on the machine (modeldownload.js). The model itself is not in the app.
const bundledModel = require("./bundledmodel");
const { makeDownload } = require("./modeldownload");
const sampling = require("./sampling");
// Text size (Ctrl+plus, Ctrl+minus, Ctrl+0) and the key combination that brings the window up from anywhere.
const zoom = require("./zoom");
const { createHotkey } = require("./hotkey");
// Remote control: a paired phone watches and drives this window (remote.js; remote-bridge.js is the page's end).
const { createRemote } = require("./remote");
// The application menu of each system (menu.js), keeping a Mac awake while it has work (keepawake.js) and the login item (loginitem.js).
const { buildMenuTemplate, contextMenuTemplate } = require("./menu");
const { createKeepAwake } = require("./keepawake");
const login = require("./loginitem");

let mainWindow = null;
const activeStreams = new Map(); // generation id -> AbortController
// INTERRUPT: words the user has handed to a reply that is already being written (id -> list of
// texts), so that a request made later in the same turn (a tool round, a repeat after a
// refusal) carries them. Unlike Stop, an interrupt does not close the connection.
const pendingInterrupts = new Map(); // generation id -> [text, ...]
// Set when the app is really quitting, so that closing the window is not turned into "hide it in
// the tray" (see the close handler in createWindow).
let reallyQuitting = false;
// A window that is meant to start maximized but has not been shown yet (a start with Windows, hidden in the tray)
// is not maximized yet, and what is saved on quitting must still say it will be.
let pendingMaximize = false;
// The text size of the page (zoom.js), kept in window-state.json.
let zoomFactor = 1;
// The window was hidden by this app (closing to the tray). A minimized window that is hidden reports the same
// as one that is only minimized, so this is remembered instead of worked out.
let hiddenByApp = false;
// The login item of Windows (and Linux) starts the app with this argument: it comes up in the tray, without a window.
// A Mac's login item takes no argument, and the app opens its window (loginitem.js).
const START_HIDDEN = process.argv.includes("--hidden");
let indicator = null;
// macOS: a Mac that sleeps, or an app that is napped, stalls a reply, a tool run or a phone's connection. keepawake.js
// holds a power-save blocker while one of them is going on, and asks for what the app is doing.
let remoteClients = 0;
const keepAwake = createKeepAwake({
  powerSaveBlocker,
  sample: () => ({ chat: activeStreams.size > 0, tool: fileAccess.anyRunning(), remote: remoteClients > 0 }),
});
// macOS: the system is logging out, restarting or shutting down (powerMonitor): the quit must not be held back.
let systemShutdown = false;
// macOS: menu commands that came while the page was still loading (a command brings a hidden or closed window back first).
let pendingUI = [];

// ---------- window state (remembers size/position) ----------

function stateFile() {
  return path.join(app.getPath("userData"), "window-state.json");
}

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(), "utf8"));
    if (!s || typeof s !== "object") return {};
    for (const k of ["x", "y", "width", "height"]) {
      if (typeof s[k] !== "number" || !isFinite(s[k])) delete s[k];
    }
    return s;
  } catch (e) {
    return {};
  }
}

function saveState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    // The restored size and place, not the window's own now: maximized, it covers the screen (and
    // minimized, Windows puts it at -32000), and that is not where "restore down" should go.
    // macOS native full screen is not kept (the next start is a normal window): the window is then the whole display, so
    // what was kept before stays as it is (the size and place, maximized or not) and only the text size follows.
    const kept = plat() === "darwin" && typeof mainWindow.isFullScreen === "function" && mainWindow.isFullScreen() ? loadState() : null;
    const b = kept || (mainWindow.getNormalBounds || mainWindow.getBounds).call(mainWindow);
    fs.writeFileSync(
      stateFile(),
      JSON.stringify({
        x: b.x, y: b.y, width: b.width, height: b.height,
        maximized: kept ? kept.maximized === true : mainWindow.isMaximized() || pendingMaximize,
        // Only a text size that was changed is written: at 100 % the file is what it always was.
        ...(zoomFactor !== 1 ? { zoom: zoomFactor } : {}),
      })
    );
  } catch (e) { /* ignore */ }
}

const MIN_WIDTH = 720;
const MIN_HEIGHT = 520;

// The work areas (the screen without the taskbar) of the displays connected now; none when they
// cannot be asked.
function workAreas() {
  try {
    return screen.getAllDisplays().map((d) => d && d.workArea)
      .filter((a) => a && [a.x, a.y, a.width, a.height].every(Number.isFinite) && a.width > 0 && a.height > 0);
  } catch (e) {
    return [];
  }
}

function primaryWorkArea() {
  try {
    const a = screen.getPrimaryDisplay().workArea;
    return a && a.width > 0 && a.height > 0 ? a : null;
  } catch (e) {
    return null;
  }
}

// The size and place the window opens with, from what window-state.json holds. The place is used
// only when a part of the window that can be grabbed is on a display that is connected now, and
// then the window is moved and shrunk to fit that display's work area: a monitor that was
// unplugged since leaves a saved place outside every screen, and the app then looks as if it did
// not start. A window that was maximized and covers the whole work area is the rectangle an
// earlier version saved for it, not a real size: it opens at the default size.
function windowPlacement(saved) {
  const out = {};
  if (typeof saved.width !== "number" || saved.width < MIN_WIDTH) return out;
  let width = saved.width;
  let height = Math.max(MIN_HEIGHT, saved.height || 750);
  let area = null;
  if (typeof saved.x === "number" && typeof saved.y === "number") {
    let most = 0;
    for (const a of workAreas()) {
      const w = Math.min(saved.x + width, a.x + a.width) - Math.max(saved.x, a.x);
      const h = Math.min(saved.y + height, a.y + a.height) - Math.max(saved.y, a.y);
      if (w >= 100 && h >= 50 && w * h > most) { area = a; most = w * h; }
    }
  }
  const fit = area || primaryWorkArea();
  if (fit) {
    if (saved.maximized && width >= fit.width && height >= fit.height) return out;
    width = Math.max(MIN_WIDTH, Math.min(width, fit.width));
    height = Math.max(MIN_HEIGHT, Math.min(height, fit.height));
  }
  if (area) {
    out.x = Math.max(area.x, Math.min(saved.x, area.x + area.width - width));
    out.y = Math.max(area.y, Math.min(saved.y, area.y + area.height - height));
  }
  out.width = width;
  out.height = height;
  return out;
}

// The first window of this run is the one that may start hidden.
let firstWindow = true;

function createWindow() {
  const saved = loadState();
  const opts = {
    width: 1100,
    height: 750,
    minWidth: 720,
    minHeight: 520,
    backgroundColor: "#242422",
    title: "Local LLM Chat",
    // Started with Windows: no window until the icon in the tray is clicked (start-up shows it
    // if the icon turns out not to be there).
    show: !START_HIDDEN || !firstWindow,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  };
  Object.assign(opts, windowPlacement(saved));

  pendingMaximize = false;
  hiddenByApp = false;
  mainWindow = new BrowserWindow(opts);
  mainWindow.on("show", () => { hiddenByApp = false; });
  if (saved.maximized) {
    // maximize() on a window that is not shown also shows it (Electron), so a start that is meant to be
    // hidden (with Windows, in the tray) maximizes it at its first show instead.
    if (opts.show === false) {
      pendingMaximize = true;
      mainWindow.once("show", () => { pendingMaximize = false; mainWindow.maximize(); });
    } else mainWindow.maximize();
  }

  // External links open in the default browser, never in a new app window
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (e) => e.preventDefault());

  // FILE-ACCESS: a page that reloads (F5, View > Reload), crashes or closes leaves its tool
  // actions and its reply with nobody to show the result or to stop them, so they are stopped.
  // A navigation the page starts itself fires did-start-navigation too, before will-navigate
  // above refuses it; only one started from outside the page (no initiator) is a reload.
  // did-navigate, once a new page is in, also catches anything the old one started meanwhile.
  const wc = mainWindow.webContents;
  wc.on("did-start-navigation", (details) => {
    if (details && details.isMainFrame && !details.isSameDocument) remoteGone(); // REMOTE: the page that answered the phone is going
    if (details && details.isMainFrame && !details.isSameDocument && !details.initiator) stopEverything();
  });
  wc.on("did-navigate", () => { stopEverything(); });
  wc.on("render-process-gone", (_e, details) => {
    remoteGone();
    stopEverything();
    recoverPage(details);
  });

  // TEXT SIZE: Ctrl+plus, Ctrl+minus and Ctrl+0 (View has the same). The keys are read here, before the
  // page sees them, because a custom menu has none of the browser's own zoom keys.
  zoomFactor = zoom.clamp(saved.zoom === undefined ? 1 : saved.zoom);
  wc.on("did-finish-load", () => { if (zoomFactor !== 1 && !wc.isDestroyed()) wc.setZoomFactor(zoomFactor); });
  wc.on("before-input-event", (e, input) => {
    // macOS: the View menu has these accelerators (menu.js), and the menu and this must not both step the size. The
    // menu's "Bigger Text" is Command+Shift+= (Electron reads "Plus" as that), so the usual key, Command+= with no
    // Shift (and the numpad plus), is not the menu's: only a bigger-text key with no Shift is taken here, and it is
    // prevented, which keeps it from the menu as well. Smaller, normal size and Command+Shift+= stay the menu's.
    if (plat() === "darwin") {
      if (input.shift || zoom.direction(input, "darwin") !== 1) return;
      e.preventDefault();
      changeZoom(1);
      return;
    }
    const dir = zoom.direction(input);
    if (dir === null) return;
    e.preventDefault();
    changeZoom(dir);
  });
  // macOS: the menu commands that came while this page was loading.
  wc.on("did-finish-load", () => {
    for (const cmd of pendingUI.splice(0)) if (!wc.isDestroyed()) wc.send("ui:event", { cmd });
  });
  if (plat() === "darwin") wc.on("context-menu", macContextMenu);

  firstWindow = false;
  mainWindow.loadFile("index.html");
  // With "keep running in the tray" on, closing the window hides it: what a closed window ends
  // (replies, tool actions) is stopped as before, the app and its icon stay. Quitting, and a
  // system shutdown or sign-out, are not turned into a hide. On a Mac a close always hides.
  mainWindow.on("close", (e) => {
    saveState();
    if (!reallyQuitting && plat() === "darwin") { hideForMac(e); return; }
    if (!reallyQuitting && indicator && indicator.keepsRunning()) {
      e.preventDefault();
      stopEverything();
      mainWindow.hide();
      hiddenByApp = true;
      indicator.hiddenToTray();
    }
  });
  // Windows ends the process right after this (no "close"), so it is only a safeguard: nothing that runs
  // then is turned into a hide. (The graphics setting is not put back on a shutdown: README, "Quitting".)
  // A Mac does not send it: its shutdown arrives as powerMonitor's "shutdown" (macSetup).
  mainWindow.on("session-end", () => { reallyQuitting = true; });
  mainWindow.on("maximize", saveState);
  mainWindow.on("unmaximize", saveState);
  mainWindow.on("closed", () => {
    mainWindow = null;
    remoteGone();
    stopEverything();
  });
}

// macOS: the red button and Cmd+W hide the window and leave the app in the Dock, as in Mail and Messages; Quit (Cmd+Q)
// is the way out. As with the tray on Windows, what the window started is stopped first (a reply, a tool run, an
// approval card that nobody could answer from a hidden window).
function hideForMac(e) {
  e.preventDefault();
  stopEverything();
  const win = mainWindow;
  // A window in native full screen leaves it first: hiding it at once leaves a black Space behind.
  if (typeof win.isFullScreen === "function" && win.isFullScreen()) {
    win.once("leave-full-screen", () => { if (!win.isDestroyed()) win.hide(); });
    win.setFullScreen(false);
  } else win.hide();
  hiddenByApp = true;
  if (indicator) indicator.hiddenToTray();
}

// macOS: the right-click menu (menu.js says what is in it).
function macContextMenu(_e, params) {
  const items = contextMenuTemplate(params, { copyText: (text) => { if (clipboard) clipboard.writeText(text); } });
  if (!items.length || !mainWindow || mainWindow.isDestroyed()) return;
  const menu = Menu.buildFromTemplate(items);
  if (typeof menu.popup === "function") menu.popup({ window: mainWindow });
}

// dir: 1 bigger, -1 smaller, 0 back to 100 % (zoom.js).
function changeZoom(dir) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  zoomFactor = zoom.next(zoomFactor, dir);
  mainWindow.webContents.setZoomFactor(zoomFactor);
  saveState();
}

// A page whose process crashed (out of memory, killed) stays blank, and the reply that was being
// written is lost. The page is loaded again, and the user is told what happened. A fourth crash
// within a minute (a chat that crashes the page each time it opens, say) is not loaded again, so
// that this cannot loop.
const crashTimes = [];
function recoverPage(details) {
  if ((details && details.reason === "clean-exit") || quitStage) return;
  const now = Date.now();
  while (crashTimes.length && now - crashTimes[0] > 60 * 1000) crashTimes.shift();
  crashTimes.push(now);
  const again = crashTimes.length <= 3;
  try {
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
    if (again && win) win.webContents.reload();
    const options = {
      type: "warning",
      title: "Local LLM Chat",
      message: again ? "The window stopped working and was loaded again." : "The window keeps stopping.",
      detail: again
        ? "Your chats are saved (the last second may be lost). A reply that was being written is lost: send the message again."
        : "It stopped more than 3 times within a minute, so it was not loaded again. Close the app and start it again.",
    };
    dialog.showMessageBox.apply(dialog, win ? [win, options] : [options]).catch(() => {});
  } catch (e) { /* the window is gone */ }
}

// FILE-ACCESS: stops every chat reply, and every tool check and run (stopAll in
// fileaccess-main.js; a command is ended with the programs it started). Settles when they have
// ended, or after 5 seconds. When the app quits (quitting), no tool starts after this either
// (closeAll).
function stopEverything(quitting) {
  for (const controller of activeStreams.values()) controller.abort();
  return quitting === true ? fileAccess.closeAll() : fileAccess.stopAll();
}

// ---------- server detection ----------

// Turns what people paste into the base URL that the endpoint paths are appended to:
//   "127.0.0.1:1234"        -> "http://127.0.0.1:1234"
//   "http://host:1234/v1/"  -> "http://host:1234"
// Returns "" for anything that is not an http(s) URL.
function normalizeBaseUrl(input) {
  let s = String(input || "").trim();
  if (!s) return "";
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = "http://" + s;
  let u;
  try { u = new URL(s); } catch (e) { return ""; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "";
  const path = u.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "").replace(/\/+$/, "");
  return u.origin + path;
}

const namesOf = (list, key) =>
  list.map((m) => m && m[key]).filter((name) => typeof name === "string" && name);

// How long a server may take to answer the short questions asked about it: what kind it is (probe, 1.5 s)
// and how big its window is (contextWindow, 2 s). LLMCHAT_ASK_MS replaces both, for the tests only: there the
// server is a local one that answers at once, but a CI runner busy with every test file at the same time has
// taken longer than these to get the answer through, and the test then saw "no server".
const askMs = (ms) => { const n = Number(process.env.LLMCHAT_ASK_MS); return Number.isFinite(n) && n > 0 ? n : ms; };

// Probes exactly one server. Returns null unless it answers like a known backend.
async function probe(baseUrl) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) return null;

  // A 200 on its own does not identify the backend: some servers answer unknown paths
  // with "200 OK" and an error object (LM Studio has done this), so the body has to
  // have the expected shape as well.
  //
  // A redirect is never followed (redirect: "manual", so a 3xx is not ok): the chat request does
  // not follow one either (see postChat), so a server that is only reachable through a redirect
  // must not be reported as connected. The address to type is the one the redirect leads to.

  // Ollama
  try {
    const res = await fetch(base + "/api/tags", { redirect: "manual", signal: AbortSignal.timeout(askMs(1500)) });
    if (res.ok) {
      const data = await res.json();
      if (data && Array.isArray(data.models)) {
        return { baseUrl: base, backend: "ollama", models: namesOf(data.models, "name") };
      }
    }
  } catch (e) { /* not Ollama */ }

  // OpenAI-compatible (LM Studio, llama.cpp, Jan, vLLM, LocalAI, ...)
  try {
    const res = await fetch(base + "/v1/models", { redirect: "manual", signal: AbortSignal.timeout(askMs(1500)) });
    if (res.ok) {
      const data = await res.json();
      if (data && Array.isArray(data.data)) {
        return { baseUrl: base, backend: "openai", models: namesOf(data.data, "id") };
      }
    }
  } catch (e) { /* not OpenAI-compatible */ }

  return null;
}

const DEFAULT_SERVERS = [
  "http://127.0.0.1:11434", // Ollama
  "http://127.0.0.1:1234",  // LM Studio
  "http://127.0.0.1:8080",  // llama.cpp server
  "http://127.0.0.1:1337",  // Jan
];

// The preferred URL first (if any), then the default local ports.
async function detect(preferredUrl) {
  const preferred = normalizeBaseUrl(preferredUrl);
  const candidates = preferred ? [preferred] : [];
  for (const url of DEFAULT_SERVERS) {
    if (url !== preferred) candidates.push(url);
  }
  for (const url of candidates) {
    const r = await probe(url);
    if (r) return r;
  }
  return null;
}

// ---------- context window ----------

const positive = (x) => (Number.isFinite(Number(x)) && Number(x) > 0 ? Math.floor(Number(x)) : 0);

// CONTEXT: the window, in tokens, the connected server gives this model, or 0 when it does
// not say. The page's context meter and its compression use it.
async function contextWindow(baseUrl, backend, model) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) return 0;
  const get = async (route) => {
    try {
      const res = await fetch(base + route, { redirect: "manual", signal: AbortSignal.timeout(askMs(2000)) });
      return res.ok ? await res.json() : null;
    } catch (e) {
      return null;
    }
  };
  const listed = (data, key) => (data && Array.isArray(data[key]) ? data[key] : []);
  if (backend === "ollama") {
    // The window of the model as loaded now; unknown until it is loaded.
    const m = listed(await get("/api/ps"), "models").find((x) => x && (x.name === model || x.model === model));
    return positive(m && m.context_length);
  }
  // llama-server
  const props = await get("/props");
  const slot = positive(props && props.default_generation_settings && props.default_generation_settings.n_ctx);
  if (slot) return slot;
  // LM Studio's own list: the length the model is loaded with
  const lm = listed(await get("/api/v0/models"), "data").find((x) => x && x.id === model);
  if (lm) return positive(lm.loaded_context_length);
  // vLLM puts it in the model list
  const v = listed(await get("/v1/models"), "data").find((x) => x && x.id === model);
  return positive(v && v.max_model_len);
}

// ---------- streaming chat ----------

const OLLAMA_TOOLS_CTX = 16384;

// FILE-ACCESS: what a turn is told when its model was found earlier not to take tools.
const NO_TOOLS_AGAIN = "This model or server does not support tool calls, so it answers without files, the web or commands. " +
  "If you have changed the server, press Connect in Settings to try the tools again.";

// FILE-ACCESS: the tools to offer with a turn's request, or null. A model found earlier not
// to take them gets none, and the page is told so on every such turn; tools that cannot be
// loaded are left out with a notice, and the turn goes on without them.
function toolsForTurn(id, baseUrl, model, send) {
  if (fileAccess.knownNoTools(baseUrl, model)) {
    send("chat-notice", { id, text: NO_TOOLS_AGAIN });
    return null;
  }
  try {
    return fileAccess.toolsFor(baseUrl, model);
  } catch (err) {
    send("chat-notice", { id, text: "The tools could not be loaded (" + String((err && err.message) || err).slice(0, 200) + "), so the model answers without them." });
    return null;
  }
}

// POSTs a chat request and answers like fetch does (a Response), without two things fetch does.
// Node's fetch gives up when the response headers have not come within 5 minutes, which a long
// prompt on a slow graphics card can take to prefill, and when the body is idle that long; here
// the user's Stop (signal) is the only limit. And fetch follows redirects, re-sending the whole
// conversation (tool results and pictures too) to whatever address the server names; here a
// redirect is just an answer (status 3xx), which refuseRedirect turns into an error. It says who
// it is (User-Agent) and what it takes (Accept) as fetch did, because a gateway that checks either
// would take Connect (which still uses fetch) and then refuse every chat request. fetch also
// asked for gzip and decoded the answer; this asks for none (Accept-Encoding: identity, which a
// token stream gains nothing from), and decodes it all the same when a server or proxy
// compresses unasked (a gzip, deflate or br answer), so that its text is never read as bytes.
function postChat(url, bodyText, signal) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(new Error("The server address is not valid: " + String(url).slice(0, 200))); return; }
    if (u.protocol !== "http:" && u.protocol !== "https:") { reject(new Error("The server address must start with http:// or https://")); return; }
    const data = Buffer.from(bodyText, "utf8");
    const req = (u.protocol === "https:" ? https : http).request(u, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": data.length,
        "Accept": "text/event-stream, application/json, */*",
        "Accept-Encoding": "identity",
        "User-Agent": "Local-LLM-Chat/" + (typeof app.getVersion === "function" ? app.getVersion() : "dev"),
      },
      agent: false, // a connection of its own: no reused one that the server closed meanwhile
      signal,
    }, (res) => {
      const status = res.statusCode || 0;
      if (status < 200 || status > 599) { res.destroy(); reject(new Error("The server answered with status " + status + ".")); return; }
      const headers = new Headers();
      for (const name of ["content-type", "location"]) if (typeof res.headers[name] === "string") headers.set(name, res.headers[name]);
      const empty = status === 204 || status === 205 || status === 304;
      if (empty) res.resume();
      resolve(new Response(empty ? null : Readable.toWeb(decodedBody(res)), { status, headers }));
    });
    req.on("error", reject);
    req.on("socket", (socket) => socket.setKeepAlive(true, 30000)); // a silent wait must not look dead to a router
    req.end(data);
  });
}

// The body of a response, decoded when it carries a content coding that was not asked for. A
// stream made by pipeline() ends, errors and is destroyed together with the response, so the
// user's Stop (which destroys the request) and a body that is cut or corrupt reach the reader as
// before. A coding that is not known is left as it came.
function decodedBody(res) {
  const codings = String(res.headers["content-encoding"] || "").toLowerCase().split(",").map((c) => c.trim()).filter((c) => c && c !== "identity");
  const make = new Map([["gzip", zlib.createGunzip], ["x-gzip", zlib.createGunzip], ["deflate", zlib.createInflate], ["br", zlib.createBrotliDecompress]]);
  if (!codings.length || !codings.every((c) => make.has(c))) return res;
  // The codings are listed in the order they were applied, so they are undone from the last.
  return pipeline(res, ...codings.reverse().map((c) => make.get(c)()), () => {});
}

// A redirect on the chat request is not followed: the messages go only to the server the user
// connected to. The error says where it pointed, so that the address can be set in Settings.
function refuseRedirect(res) {
  if (res.status >= 300 && res.status < 400) {
    const where = (res.headers.get("location") || "").slice(0, 200);
    if (res.body) res.body.cancel().catch(() => {});
    throw new Error("The server answered with a redirect" + (where ? " to " + where : "") +
      ". The app does not follow redirects, so that your messages go only to the server you connected to. Set the address it points to in Settings.");
  }
  return res;
}

// The text of an error for the user. A refused connection can have an empty message (an
// AggregateError, when localhost has two addresses), and a timeout only a code.
function describeError(err, baseUrl) {
  const msg = String((err && err.message) || "");
  const code = err && (err.code || (err.cause && err.cause.code) || (Array.isArray(err.errors) && err.errors[0] && err.errors[0].code));
  let text;
  if (!code || msg.includes(code)) text = msg || String(err);
  else text = msg ? msg + " (" + code + ")" : "Could not connect to the server (" + code + ").";
  // macOS answers "no route to host" while the Local Network permission of the app is off. Only a chat with a model
  // server on a Mac, and not on this computer, gets the sentence; fetch_url does not, because it refuses private
  // addresses (the ones that permission is for) and so never needs the permission.
  return plat() === "darwin" && code === "EHOSTUNREACH" && !isLoopbackUrl(baseUrl) ? text + LOCAL_NETWORK_HINT : text;
}
const LOCAL_NETWORK_HINT = " macOS may be blocking local network access for this app (System Settings > Privacy & Security > Local Network).";
// True for a server address on this computer (localhost, 127.x.x.x, ::1), which the Local Network permission is not for.
function isLoopbackUrl(baseUrl) {
  let host;
  try { host = new URL(String(baseUrl || "")).hostname.toLowerCase(); } catch (e) { return false; }
  return host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127(\.[0-9]{1,3}){3}$/.test(host);
}

// The message of the error object a server sends (a string, or { message }).
const errorText = (err) => (typeof err === "string" ? err : err && typeof err.message === "string" && err.message ? err.message : JSON.stringify(err));

// What a body that is not text has in it: control characters other than tab and the line ends,
// and U+FFFD (what decoding invalid UTF-8 leaves).
const NOT_TEXT = new RegExp("[\\x00-\\x08\\x0e-\\x1f" + String.fromCharCode(0xfffd) + "]");

// SAMPLING: what a server says when it does not take one of the extra settings.
const SAMPLING_REFUSED = /top_k|top_p|min_p|presence_penalty|think|chat_template|unrecogni[sz]ed|unknown (field|param|arg)|extra inputs|additional properties/i;

async function streamChat(payload) {
  const { id, baseUrl, backend, model, messages, temperature, contextLength, maxTokens, useTools, keepToolHistory, noTruncate } = payload;
  // SAMPLING: the settings the user set for this model (only those are sent) and the thinking choice.
  const samp = sampling.cleanSampling(payload.sampling);
  const think = sampling.thinkingOf(payload.thinking);
  const hasExtras = Object.keys(samp).length > 0 || think !== undefined;
  let useExtras = true;
  // REASONING: the thinking of earlier replies goes back with them, unless the server refuses it.
  const hasThoughts = Array.isArray(messages) && messages.some((m) => m && m.reasoning_content);
  let dropThoughts = false;
  const withoutThoughts = (m) => {
    const x = { ...m };
    delete x.reasoning_content;
    return x;
  };
  const controller = new AbortController();
  activeStreams.set(id, controller);
  keepAwake.poll();

  const send = (channel, data) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, data);
  };

  let finished = false;  // the server sent its end-of-stream marker
  let errorSent = false; // chat-error went out, which already ends the turn for the renderer
  let aborted = false;   // the user pressed Stop
  // FILE-ACCESS: the tools go with the request when any are on; the tool calls the reply
  // makes are collected here and handed to the page with chat-done. A request without tools
  // has the tool calls and results taken out of its history, unless the page asks to keep
  // them (the last reply of a turn that used the tools as often as it may: it must answer
  // from what they returned).
  let tools = null;
  const toolCalls = [];
  // TOKENS: what the server said about this reply's tokens, handed to the page with chat-done.
  // prompt is the prefill (the prompt processed before the first token), completion what was
  // decoded. OpenAI-style servers report them only when asked (stream_options).
  let usage = null;
  let askUsage = backend !== "ollama";
  let finishReason = ""; // why the server says the reply ended ("stop", "length", ...)
  // SPEED: what the server measured for this reply, or the clock as a fallback.
  let speed = null;
  let firstAt = 0;
  const sawPiece = () => { if (!firstAt) firstAt = Date.now(); };
  try {
    // Inside the try, so that the turn still ends with chat-done or chat-error.
    if (useTools) tools = toolsForTurn(id, baseUrl, model, send);
    const request = (withTools, strip) => {
      // The tool calls and results stay in a request with tools, and in the last answer of a
      // long tool turn (keepToolHistory) unless the retry without tools strips them. The page
      // added its tools paragraph to the system prompt only when it offered tools (useTools).
      const keepHistory = !!(withTools || (keepToolHistory && !strip));
      let msgs = keepHistory ? messages : fileAccess.stripToolHistory(messages, { noteAdded: !!useTools });
      if (dropThoughts) msgs = msgs.map(withoutThoughts);
      // INTERRUPT: what the user has handed this reply while it is going on is put at the end of
      // what the model is asked, after the last message, so that the newest thing it is told is
      // the change. Only a request made after the words arrived carries them; a request already
      // on its way does not, which is why the tool round that follows can still be turned aside.
      const updates = takeInterrupts(id);
      if (updates.length) msgs = msgs.concat(updates.map((t) => ({ role: "user", content: "[Interrupted while you were answering] " + t })));
      let url;
      let body;
      if (backend === "ollama") {
        url = baseUrl + "/api/chat";
        // PHASE3-CTX: num_ctx widens the context window when the user asked for it.
        const ollamaOpts = { temperature };
        if (useExtras) Object.assign(ollamaOpts, samp);
        const ctx = Number(contextLength) || 0;
        if (ctx > 0) ollamaOpts.num_ctx = ctx;
        // MAXTOK: num_predict caps how many tokens the reply may decode. 0 means "server's own".
        const mt = Number(maxTokens) || 0;
        if (mt > 0) ollamaOpts.num_predict = mt;
        // FILE-ACCESS: Ollama's default window is 4,096 tokens on most GPUs, and a single file
        // or page can be longer; Ollama then drops the oldest messages, the user's question
        // first, without an error. So with tools on, or with what they returned in the history
        // (the last answer of a long tool turn), and no length set, ask for more.
        if (ctx <= 0 && keepHistory) {
          ollamaOpts.num_ctx = OLLAMA_TOOLS_CTX;
          fileAccess.noticeOnce("ctx " + baseUrl + " " + model, () => send("chat-notice", {
            id,
            text: "Tools need a longer context than Ollama's default, so this chat asks Ollama for " +
              OLLAMA_TOOLS_CTX.toLocaleString("en-US") + " tokens. Set Context length in Settings to change it.",
          }));
        }
        body = { model, messages: msgs, stream: true, options: ollamaOpts };
        if (useExtras && think !== undefined) body.think = think;
        // CONTEXT: Ollama drops the start of a prompt longer than the window without a word.
        // For a summary it is told not to, so that the page can send it in smaller parts.
        if (noTruncate) Object.assign(body, { truncate: false, shift: false });
      } else {
        url = baseUrl + "/v1/chat/completions";
        body = { model, messages: msgs, stream: true, temperature };
        // MAXTOK: max_tokens caps how many tokens the reply may decode. 0 means "server's own".
        const mt = Number(maxTokens) || 0;
        if (mt > 0) body.max_tokens = mt;
        if (askUsage) body.stream_options = { include_usage: true };
        if (useExtras) {
          Object.assign(body, samp);
          if (think !== undefined) body.chat_template_kwargs = { enable_thinking: think };
        }
      }
      if (withTools) body.tools = withTools;
      return postChat(url, JSON.stringify(body), controller.signal).then(refuseRedirect);
    };

    let res = await request(tools);
    // The text of a refused request, read once for each response (a body can be read once).
    let refusal = null;
    const refusalOf = async () => {
      if (refusal === null) refusal = await res.text().catch(() => "");
      return refusal;
    };
    // CONTEXT, SAMPLING: a server that refuses a request names the field it does not take, mostly
    // one at a time and in an order of its own. So the request is repeated without the field it
    // named, whichever comes first: without stream_options (usage), without the thinking of
    // earlier replies, or without the sampling and thinking settings, with a notice. Each can be
    // dropped once, so this ends.
    for (let tries = 0; tries < 3 && (res.status === 400 || res.status === 422); tries++) {
      const text = await refusalOf();
      if (askUsage && /stream_options|include_usage/.test(text)) {
        askUsage = false;
      } else if (hasThoughts && !dropThoughts && /reasoning/i.test(text)) {
        dropThoughts = true;
      } else if (hasExtras && useExtras && SAMPLING_REFUSED.test(text)) {
        useExtras = false;
        send("chat-notice", { id, text: "The server did not accept the sampling or thinking settings, so this reply was made without them." });
      } else {
        break;
      }
      refusal = null;
      res = await request(tools);
    }
    if (!res.ok) {
      const text = await refusalOf();
      // FILE-ACCESS: a model or server without tool support gets the request again without them.
      if (!tools || !fileAccess.isNoToolsError(res.status, text)) {
        throw new Error("HTTP " + res.status + ": " + text.slice(0, 300));
      }
      fileAccess.rememberNoTools(baseUrl, model);
      tools = null;
      send("chat-notice", { id, text: "This model or server does not support tool calls, so it cannot use files, the web or commands. It answers without them." });
      res = await request(null, true);
      refusal = null;
      if (!res.ok) {
        const text2 = await refusalOf();
        throw new Error("HTTP " + res.status + ": " + text2.slice(0, 300));
      }
    }
    if (!res.body) throw new Error("Server returned an empty response.");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let sawData = false; // a line that belongs to a stream came: a data: line, or an NDJSON object
    let plain = "";      // the lines that do not (see wholeBody)

    // Ollama: one JSON object a line. Returns true when it is the last.
    const ollamaChunk = (obj) => {
      if (obj.error) throw new Error(errorText(obj.error));
      const message = obj.message && typeof obj.message === "object" ? obj.message : null;
      const piece = message && message.content;
      // REASONING: Ollama sends what a thinking model works out in message.thinking.
      const thought = message && message.thinking;
      if (typeof thought === "string" && thought) { sawPiece(); send("chat-token", { id, text: thought, kind: "reasoning" }); }
      if (typeof piece === "string" && piece) { sawPiece(); send("chat-token", { id, text: piece }); }
      // FILE-ACCESS: Ollama sends each tool call whole.
      if (tools && message && Array.isArray(message.tool_calls)) {
        fileAccess.addOllamaCalls(toolCalls, message.tool_calls);
      }
      if (obj.done) {
        const p = positive(obj.prompt_eval_count);
        const c = positive(obj.eval_count);
        if (p || c) usage = { prompt: p || 0, completion: c || 0 };
        speed = sampling.speedFromOllama(obj) || speed;
        finishReason = String(obj.done_reason || "stop");
      }
      return !!obj.done;
    };

    // OpenAI-style: the object of one data: line (or of a whole answer, see wholeBody).
    const openaiChunk = (obj) => {
      // An error after the stream started (llama-server sends one when, for example, a tool
      // call does not parse) comes as data: {"error": ...} and the stream just ends.
      if (obj.error) throw new Error(errorText(obj.error));
      // TOKENS: usage arrives in a chunk of its own (or with the last one); prompt_tokens
      // is the prefill, completion_tokens what was decoded.
      const u = obj.usage && typeof obj.usage === "object" ? obj.usage : null;
      if (u && (positive(u.prompt_tokens) || positive(u.completion_tokens))) {
        usage = { prompt: positive(u.prompt_tokens) || 0, completion: positive(u.completion_tokens) || 0 };
      }
      const first = Array.isArray(obj.choices) ? obj.choices[0] : null;
      const choice = first && typeof first === "object" ? first : null;
      if (choice && choice.finish_reason) finishReason = String(choice.finish_reason);
      // SPEED: llama-server puts its own timings in the last chunk.
      if (obj.timings) speed = sampling.speedFromTimings(obj.timings) || speed;
      // REASONING: llama-server and DeepSeek send it as reasoning_content, vLLM and others as reasoning.
      const delta = choice && choice.delta && typeof choice.delta === "object" ? choice.delta : null;
      const thought = delta && (typeof delta.reasoning_content === "string" && delta.reasoning_content
        ? delta.reasoning_content : typeof delta.reasoning === "string" ? delta.reasoning : "");
      if (thought) { sawPiece(); send("chat-token", { id, text: thought, kind: "reasoning" }); }
      const piece = delta && delta.content;
      if (typeof piece === "string" && piece) { sawPiece(); send("chat-token", { id, text: piece }); }
      // FILE-ACCESS: tool calls arrive in pieces (delta.tool_calls); a few servers send them
      // whole in a final message instead.
      const deltaCalls = delta && delta.tool_calls;
      if (tools && Array.isArray(deltaCalls)) {
        fileAccess.addOpenAICallDeltas(toolCalls, deltaCalls);
      } else if (tools && !toolCalls.length && choice && choice.message && Array.isArray(choice.message.tool_calls)) {
        fileAccess.addOpenAICallDeltas(toolCalls, choice.message.tool_calls);
      }
      return false;
    };

    // Fields and comments of an event stream that carry no data.
    const SSE_FIELD = /^(?::|event:|id:|retry:)/;
    const addPlain = (line) => { if (plain.length < 8 * 1024 * 1024) plain += line + "\n"; };

    // Returns true when the stream is finished. A line that is not part of a stream is kept in
    // plain, for the end.
    const handleLine = (line) => {
      if (!line) return false;

      if (backend === "ollama") {
        let obj;
        try { obj = JSON.parse(line); } catch (e) { addPlain(line); return false; }
        if (!obj || typeof obj !== "object") return false; // null or a bare value: no chunk to read
        if (obj.message === undefined && obj.done === undefined && !obj.error) { addPlain(line); return false; }
        sawData = true;
        return ollamaChunk(obj);
      }

      // OpenAI-style SSE
      if (line.slice(0, 5) !== "data:") {
        if (!SSE_FIELD.test(line)) addPlain(line);
        return false;
      }
      const data = line.slice(5).trim();
      if (data === "[DONE]") { sawData = true; return true; }
      let obj;
      try { obj = JSON.parse(data); } catch (e) { addPlain(line); return false; }
      if (!obj || typeof obj !== "object") return false; // data: null
      sawData = true;
      return openaiChunk(obj);
    };

    // A server that ignored stream:true answers with one JSON body (a whole completion, or an
    // error object), and a proxy in the way with a page: a 200 answer, and no stream. The reply
    // is read from that body, or the user is told what came, so that the turn never ends with
    // an empty bubble and no word.
    const wholeBody = (text) => {
      let obj = null;
      try { obj = JSON.parse(text); } catch (e) { obj = null; }
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        if (obj.error) throw new Error(errorText(obj.error));
        if (backend === "ollama") {
          if (obj.message !== undefined || obj.done !== undefined) {
            ollamaChunk(obj);
            finished = true;
            return;
          }
        } else {
          const first = Array.isArray(obj.choices) ? obj.choices[0] : null;
          const message = first && typeof first === "object" && first.message && typeof first.message === "object" ? first.message : null;
          if (message) {
            openaiChunk({ choices: [{ delta: message, finish_reason: first.finish_reason }], usage: obj.usage, timings: obj.timings });
            finished = true;
            return;
          }
        }
      }
      // Bytes that are not text (a compressed answer that could not be decoded, a binary page) are
      // not printed: control characters and U+FFFD, which is what decoding invalid UTF-8 leaves.
      const shown = text.replace(/\s+/g, " ").trim();
      throw new Error("Unexpected response from the server: " +
        (NOT_TEXT.test(shown) ? "(" + text.length + " characters that are not text)" : shown.slice(0, 200)));
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (handleLine(line)) { finished = true; break; }
      }
      if (finished) break;
    }
    if (!finished && buf.trim() && handleLine(buf.trim())) finished = true;
    // Nothing of a stream came, but something did: the whole answer, or what is wrong with it.
    if (!finished && !sawData && plain.trim()) wholeBody(plain.trim());
    if (!finished && !sawData) throw new Error("The server sent an empty answer.");
  } catch (err) {
    if ((err && err.name === "AbortError") || controller.signal.aborted) {
      // User pressed Stop - the finally block sends chat-done.
      aborted = true;
    } else {
      send("chat-error", { id, error: describeError(err, baseUrl) });
      errorSent = true;
    }
  } finally {
    activeStreams.delete(id);
    // INTERRUPT: this reply is over, but the TURN it belongs to is not -- a reply that called
    // tools ends here and the page makes the next request (renderer.js, continueWithTools), which
    // is where words handed over mid-answer must arrive. So the owed words are left, not dropped:
    // takeInterrupts takes them on the next request. What is dropped here is the connection and the
    // controller, below. The map entry is cleared when a request takes the words, or by age
    // (pruneInterrupts), because nothing tells the main process when a turn is finished.
    // The connection is closed whichever way the turn ended: after an error, or a marker with the
    // rest unread, a server that goes on would otherwise go on generating into a socket nobody
    // reads (a Stop already did this). Nothing happens to a response that has been read to its end.
    if (!controller.signal.aborted) controller.abort();
    // Every turn ends with exactly one of chat-error or chat-done, however the stream
    // stopped: end-of-stream marker, connection closed, or aborted by the user.
    if (!errorSent) {
      // FILE-ACCESS: tool calls go to the page only if the tools were offered and the user
      // did not stop the reply.
      const calls = tools && !aborted ? fileAccess.finishCalls(toolCalls) : [];
      const done = { id };
      if (calls.length) done.toolCalls = calls;
      if (usage) done.usage = usage;
      // SPEED: the server's figures, or tokens over the time from the first piece to the end.
      const figures = speed || (usage && firstAt ? sampling.speedFromClock(usage.completion, firstAt, Date.now()) : null);
      if (figures && !aborted) done.speed = figures;
      // CONTEXT: a reply that did not end by itself is marked; a summary like that is not used.
      const incomplete = finishReason === "length" ? "length" : aborted ? "stopped" : finished || finishReason ? "" : "closed";
      if (incomplete) done.incomplete = incomplete;
      send("chat-done", done);
    }
  }
}

// ---------- IPC ----------

// FILE-ACCESS: connecting to a server again forgets which of its models were found without
// tool support, so that a server restarted with them (llama-server with --jinja) gets them.
function connected(found) {
  if (found) fileAccess.forgetNoTools(found.baseUrl);
  return found;
}

// Start-up and "Auto-detect": may fall back to the default local ports.
ipcMain.handle("app:detect", async (_e, preferredUrl) => connected(await detect(preferredUrl)));

// "Connect": the URL the user typed and nothing else.
ipcMain.handle("app:probe", async (_e, url) => connected(await probe(url)));

// CONTEXT: the window the server gives a model, for the context meter: `tokens` as it says
// now (0: it does not), and `withTools`, the length a reply with tools asks Ollama for when
// Context length is not set (streamChat); and `toolChars`, how many characters the tool
// definitions are that a request with tools carries besides its messages (0 when it would carry
// none: tools off, or a model found not to take them). It is what the tools are now: the page
// asks again at each refresh.
ipcMain.handle("app:context", async (_e, q) => {
  const { baseUrl, backend, model } = q || {};
  const withTools = backend === "ollama" && !fileAccess.knownNoTools(baseUrl, model) ? OLLAMA_TOOLS_CTX : 0;
  let toolChars = 0;
  try {
    const defs = fileAccess.toolsFor(baseUrl, model) || [];
    if (defs.length) toolChars = JSON.stringify(defs).length;
  } catch (e) { /* the tools cannot be loaded: a turn goes without them too (toolsForTurn) */ }
  return { tokens: await contextWindow(baseUrl, backend, model), withTools, toolChars };
});

ipcMain.handle("chat:start", (_e, payload) => {
  // FILE-ACCESS: once the app has begun to quit (see before-quit), no new request goes to the
  // model; the turn ends with an error instead.
  if (quitStage) {
    const id = payload && typeof payload === "object" ? payload.id : undefined;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("chat-error", { id, error: "The app is closing." });
    return;
  }
  // Runs in the background; results arrive as events. streamChat ends every turn with
  // chat-done or chat-error itself; this is for a payload it cannot even read.
  streamChat(payload).catch((err) => console.error("chat:start:", err));
});

ipcMain.handle("chat:stop", (_e, id) => {
  const c = activeStreams.get(id);
  if (c) c.abort();
});

// INTERRUPT: a mild way to reach a reply that is already being written. The reply keeps going --
// nothing is aborted and the connection stays open -- and the words are put where the model can
// see them: shown at once in the window, and handed to the request that this turn makes next (a
// tool round, or a repeat after a server refused a field), so that what the model is asked for
// can change before it does something it should not.
//
// A generation can only be reached while it is going on. One that has ended has nothing to take
// an update, and the words are then refused rather than silently dropped: the caller says so.
// INTERRUPT: owed words are kept after the reply they were given to ends, because the turn is not
// over until the page stops asking. Nothing tells the main process when a turn is finished, so the
// map is pruned by age instead: words that have waited longer than this belong to a turn that is
// gone for good. Ten minutes is far longer than any tool round, and short enough that the map does
// not grow without end over a long session.
const INTERRUPT_KEEP_MS = 10 * 60 * 1000;

function pruneInterrupts() {
  const now = Date.now();
  for (const [id, list] of [...pendingInterrupts]) {
    if (!list.length) { pendingInterrupts.delete(id); continue; }
    if (now - list[0].at > INTERRUPT_KEEP_MS) pendingInterrupts.delete(id);
  }
}

ipcMain.handle("chat:interrupt", (_e, id, text) => {
  if (!activeStreams.has(id)) return { ok: false, error: "That reply is not going on, so it cannot be updated." };
  pruneInterrupts();
  const words = typeof text === "string" ? text.trim() : "";
  if (!words) return { ok: false, error: "Nothing was written to send." };
  // A note the length of a paragraph is enough to change what is being done; the rest is cut, so
  // that a paste cannot fill the model's context.
  const CUT = 4000;
  const shown = words.length > CUT ? words.slice(0, CUT) + " [...]".slice(0, CUT + 5) : words;
  const list = pendingInterrupts.get(id) || [];
  list.push({ text: shown, at: Date.now() });
  pendingInterrupts.set(id, list);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("chat-interrupt", { id, text: shown, n: list.length });
  }
  return { ok: true, n: list.length };
});

// What a generation is owed at the end of its turn: the updates the user gave it, taken and
// cleared, so that a reply which finishes does not carry them into the next one.
function takeInterrupts(id) {
  const list = pendingInterrupts.get(id);
  pendingInterrupts.delete(id);
  if (!list) return [];
  return list.map((x) => (typeof x === "string" ? x : x && typeof x.text === "string" ? x.text : "")).filter(Boolean);
}

// ---------- upgrading the app ----------

const updates = createUpdates({
  app,
  load: () => require("electron-updater").autoUpdater,
  send: (state) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("update:state", state);
  },
  isBusy: () => activeStreams.size > 0 || fileAccess.anyRunning(),
  // macOS: electron-updater closes the windows before it quits, and a close that is turned into a hide would stop the install.
  beforeInstall: () => { if (plat() === "darwin") reallyQuitting = true; },
});
// A Mac does not install an update itself (updates.js): the page asks for the release page, and the address is not its to choose.
const RELEASES_PAGE = "https://github.com/liorlobel/local-llm-chat/releases/latest";
ipcMain.handle("update:open-page", () => {
  Promise.resolve(shell.openExternal(RELEASES_PAGE)).catch(() => {});
  return { ok: true };
});
ipcMain.handle("update:get", () => updates.state());
ipcMain.handle("update:check", () => updates.check());
ipcMain.handle("update:download", () => updates.download());
ipcMain.handle("update:install", () => updates.install());

// ---------- loading models ----------

const launchers = createLaunchers({
  userDataDir: app.getPath("userData"),
  homeDir: app.getPath("home"),
  // The questions (unload X and load Y?) belong to the window while it is there; a hidden window
  // (the app is in the tray) cannot show them, so they come up on their own.
  getWindow: () => (mainWindow && !mainWindow.isDestroyed() && !hiddenInTray() ? mainWindow : null),
  dialog,
  shell,
  send: (state) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("launcher:state", state);
    if (indicator) indicator.onLauncherState(state);
  },
  // A reply, or a tool the model is running, would be cut off by unloading its model.
  isBusy: () => activeStreams.size > 0 || fileAccess.anyRunning(),
});
ipcMain.handle("launchers:status", () => launchers.status());
ipcMain.handle("launchers:start", (_e, id) => launchers.start(String(id || "")));
ipcMain.handle("launchers:stop", (_e, opts) => launchers.stop({ auto: !!(opts && opts.auto === true) }));
ipcMain.handle("launchers:open-file", () => launchers.openFile());

// ---------- the bundled model and its download ----------

// What the model needs, and whether it is on this machine already. Nothing is downloaded or started
// here: the page asks, and then asks again.
ipcMain.handle("model:inspect", (_e, opts) => {
  const o = opts || {};
  const dir = typeof o.dir === "string" && o.dir ? o.dir : bundledModel.modelsDir(app.getPath("home"));
  const state = bundledModel.inspect({ dir });
  state.manifest = { id: bundledModel.MANIFEST.id, name: bundledModel.MANIFEST.name, license: bundledModel.MANIFEST.license, source: bundledModel.MANIFEST.source, size: bundledModel.MANIFEST.size };
  state.server = bundledModel.findServer({});
  return state;
});

// One download at a time: a second ask while one is going on is refused rather than run beside it,
// because both would write the same temporary names.
let modelDownload = null;

ipcMain.handle("model:download", (_e, opts) => {
  if (modelDownload) return { ok: false, error: "A download is already going on." };
  const o = opts || {};
  const dir = typeof o.dir === "string" && o.dir ? o.dir : bundledModel.modelsDir(app.getPath("home"));
  const dl = makeDownload({
    homeDir: app.getPath("home"),
    send: (state) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("model:state", state); },
  });
  const run = dl.start({ dir, files: Array.isArray(o.files) ? o.files : null });
  // The download is held only while it goes; whatever it answers, the next ask is allowed again,
  // and an error is handed back to the page as words rather than as a rejected promise.
  const cleared = run.then(
    (r) => { if (modelDownload === cleared) modelDownload = null; return r; },
    (e) => {
      if (modelDownload === cleared) modelDownload = null;
      return { ok: false, error: String((e && e.message) || e) };
    });
  modelDownload = cleared;
  return cleared;
});

ipcMain.handle("model:pick-dir", async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: "Where to put the model",
    defaultPath: bundledModel.modelsDir(app.getPath("home")),
    properties: ["openDirectory", "createDirectory"],
  });
  if (r.canceled || !r.filePaths.length) return { picked: false };
  return { picked: true, dir: r.filePaths[0] };
});

// ---------- the status icon in the tray ----------

// True while the window is hidden in the tray (on a Mac: hidden by its close button). A minimized window is not:
// Electron's isVisible() is false for that too, but it is on the taskbar (the Dock) for the user to restore.
function hiddenInTray() {
  return !!(mainWindow && !mainWindow.isDestroyed() && (hiddenByApp || (!mainWindow.isVisible() && !mainWindow.isMinimized())));
}

// Brings the window forward, from the tray, from a second start, or from a hidden state. opts.steal is for a call
// that the user made (the Dock icon, the menu bar item, the key combination, a second start): on a Mac a window
// is shown in front only when the app is active too, which app.focus makes it (never for a call the app made itself).
function showMainWindow(opts) {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  else {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
  if (opts && opts.steal && plat() === "darwin" && typeof app.focus === "function") app.focus({ steal: true });
}

// macOS: a menu command goes to the app's own window, which is made or shown first when there is none (Cmd+N with
// the window closed or hidden) and is sent the command when it has loaded. Windows sends it to the focused window.
function sendUIMac(cmd) {
  if (quitStage) return;
  const made = !mainWindow || mainWindow.isDestroyed();
  if (made || hiddenInTray() || mainWindow.isMinimized()) showMainWindow({ steal: true });
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // A window that was only just made has not started to load for isLoading() to say so: its command waits for the load.
  if (made || mainWindow.webContents.isLoading()) { if (pendingUI[pendingUI.length - 1] !== cmd) pendingUI.push(cmd); }
  else mainWindow.webContents.send("ui:event", { cmd });
}

// The login item, through loginitem.js: with --hidden on Windows and Linux, and on a Mac without (the system registers
// the app, and answers with a status).
function readLoginItem() {
  return login.readLogin(plat(), app.getLoginItemSettings(login.loginQueryFor(plat())));
}
// macOS: turns the login item on or off. Answers the sentence for the page when it was not done as asked or the system
// waits for the user's approval, and "" when it is done. The login item is for the copy in Applications.
function setLoginMac(on) {
  const want = on === true;
  let inApplications;
  try { if (typeof app.isInApplicationsFolder === "function") inApplications = !!app.isInApplicationsFolder(); } catch (err) { /* not known: not a reason to refuse */ }
  const wait = login.moveFirst(plat(), want, inApplications);
  if (wait) return wait;
  try {
    app.setLoginItemSettings(login.loginSettingsFor("darwin", want));
    return login.approvalText("darwin", readLoginItem().status);
  } catch (err) {
    return "The login item could not be changed: " + String((err && err.message) || err).slice(0, 200);
  }
}
// macOS: the switch in the menu bar item has no page to answer into, so a refusal (a copy that is not in Applications,
// or an error of the system) is shown in a message box, as Settings shows it as a sentence. The wait for the user's approval
// is already a line of that menu. A box is used because a notice may not be shown at all by an app that is not signed.
function loginRefusedMac(text) {
  if (!text || text === login.APPROVE) return;
  const win = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : null;
  const options = { type: "info", title: APP_NAME, message: text };
  try { dialog.showMessageBox.apply(dialog, win ? [win, options] : [options]).catch(() => {}); } catch (e) { /* no box: the menu shows what is set */ }
}
// The folder of the log. A Mac keeps its logs in ~/Library/Logs (Console and Finder look there).
function logFolder() {
  if (plat() === "darwin") {
    try { return app.getPath("logs"); } catch (err) { /* no such folder name here: the data folder has one */ }
  }
  return path.join(app.getPath("userData"), "logs");
}
indicator = createIndicator({
  electron: { Tray, Menu, nativeImage, Notification },
  launchers,
  // The status icon is the tray on Windows and the menu bar item on a Mac.
  supported: (plat() === "win32" || plat() === "darwin") && !!Tray,
  platform: plat(),
  settingsFile: path.join(app.getPath("userData"), "indicator.json"),
  logDir: logFolder(),
  host: {
    packaged: !!app.isPackaged,
    showWindow: () => showMainWindow({ steal: true }),
    quit: () => app.quit(),
    windowFocused: () => !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused()),
    windowHidden: hiddenInTray,
    openPath: (p) => shell.openPath(p),
    loginItem: () => { try { return readLoginItem().enabled; } catch (e) { return false; } },
    setLoginItem: (on) => {
      try {
        if (plat() === "darwin") loginRefusedMac(setLoginMac(on));
        else app.setLoginItemSettings(login.loginSettingsFor(plat(), on));
      } catch (e) { /* the menu shows what is set */ }
    },
    // What the indicator may use on a Mac, and does without where they are not (indicator.js).
    platform: plat(),
    loginItemStatus: () => { try { return readLoginItem().status; } catch (e) { return ""; } },
  },
});
// HOTKEY: a key combination that brings the window to the front from any program (hotkey.js).
const hotkey = createHotkey({
  globalShortcut,
  file: path.join(app.getPath("userData"), "hotkey.json"),
  onPress: () => {
    showMainWindow({ steal: true });
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) mainWindow.webContents.send("ui:event", { cmd: "focusInput" });
  },
});
ipcMain.handle("hotkey:get", () => hotkey.state());
ipcMain.handle("hotkey:set", (_e, accelerator) => hotkey.set(accelerator));

// ---------- remote control ----------

// The window answers the commands a phone sends (remote-bridge.js): each goes to it as remote:cmd with
// an id, and its remote:reply with that id is the answer. Only the app's own window is listened to.
const remoteWaits = new Map(); // command id -> { resolve, reject, timer }
let remoteSeq = 0;
const fromAppWindow = (e) => !!(mainWindow && !mainWindow.isDestroyed() && e && e.sender === mainWindow.webContents);
const remote = createRemote({
  file: path.join(app.getPath("userData"), "remote.json"),
  dir: __dirname,
  version: typeof app.getVersion === "function" ? app.getVersion() : "",
  platform: plat(),
  bridge: {
    send(msg, ms) {
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isLoading()) return Promise.reject(new Error("no window"));
      const id = ++remoteSeq;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { remoteWaits.delete(id); reject(new Error("timeout")); }, ms);
        remoteWaits.set(id, { resolve, reject, timer });
        // The command's own id can never be replaced by a field of msg. "by" is when the phone stops waiting: a command that
        // reaches the window later is not carried out (the phone was told it did not work, and may send it again).
        mainWindow.webContents.send("remote:cmd", Object.assign({}, msg, { id, by: Date.now() + ms }));
      });
    },
    // How many phones are connected: the page publishes what they see only while there are some. A
    // window hidden in the tray is not slowed down while one is watching.
    clients(n) {
      remoteClients = Number(n) > 0 ? Number(n) : 0; // macOS: a connected phone keeps the Mac awake (keepawake.js)
      keepAwake.poll();
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const wc = mainWindow.webContents;
      try { if (typeof wc.setBackgroundThrottling === "function") wc.setBackgroundThrottling(n === 0); } catch (err) { /* only a slower update */ }
      if (!wc.isLoading()) wc.send("remote:clients", { n });
    },
  },
  onChange: (st) => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) mainWindow.webContents.send("remote:state", st);
  },
});
// The page is reloading, crashed or closed: what a phone asked for will not be answered, and it is told.
function remoteGone() {
  for (const [id, w] of remoteWaits) { clearTimeout(w.timer); w.reject(new Error("no window")); remoteWaits.delete(id); }
  remote.rendererUp(false);
}
ipcMain.handle("remote:get", (e) => (fromAppWindow(e) ? remote.state() : null));
ipcMain.handle("remote:set", (e, patch) => (fromAppWindow(e) ? remote.set(patch) : null));
ipcMain.handle("remote:pair", (e, o) => (fromAppWindow(e) ? remote.startPairing(o) : { ok: false }));
ipcMain.handle("remote:cancel-pair", (e) => (fromAppWindow(e) ? remote.cancelPairing() : null));
ipcMain.handle("remote:revoke", (e, id) => (fromAppWindow(e) ? remote.revoke(id) : null));
ipcMain.handle("remote:revoke-all", (e) => (fromAppWindow(e) ? remote.revokeAll() : null));
ipcMain.on("remote:ready", (e) => {
  if (!fromAppWindow(e)) return;
  remote.rendererUp(true);
  // The page says this while its scripts are still loading, when the count made above is not sent (isLoading): a phone that
  // was connected before a reload would be left on its old view. This page is listening now.
  try { e.sender.send("remote:clients", { n: remote.state().clients }); } catch (err) { /* the page is gone */ }
});
ipcMain.on("remote:publish", (e, view) => { if (fromAppWindow(e)) remote.publish(view); });
ipcMain.on("remote:reply", (e, r) => {
  if (!fromAppWindow(e) || !r || typeof r !== "object") return;
  const w = remoteWaits.get(r.id);
  if (!w) return;
  clearTimeout(w.timer);
  remoteWaits.delete(r.id);
  w.resolve({ ok: r.ok === true, error: typeof r.error === "string" ? r.error : "" });
});
const INDICATOR_KEYS = ["tray", "keepRunning", "gpuRouting", "gpuIdle", "vramWarnMiB", "notices"];
ipcMain.handle("indicator:get", () => indicator.snapshot());
ipcMain.handle("indicator:set", (_e, patch) => {
  const clean = {};
  if (patch && typeof patch === "object") for (const k of INDICATOR_KEYS) if (k in patch) clean[k] = patch[k];
  return indicator.setSettings(clean);
});
// macOS: the page gets the snapshot, with a sentence (loginMessage) when the login item is not as asked or waits for the
// user's approval in System Settings. A Mac never throws into the page.
function loginReplyMac(on) {
  const message = app.isPackaged ? setLoginMac(on) : "";
  return Object.assign(indicator.snapshot(), message ? { loginMessage: message } : {});
}
ipcMain.handle("indicator:login", (_e, on) => {
  if (plat() === "darwin") return loginReplyMac(on);
  if (app.isPackaged) app.setLoginItemSettings(login.loginSettingsFor(plat(), on === true));
  return indicator.snapshot();
});
// macOS: the look the page has now, so that what is not the page's (menus, scroll bars, form controls, the title bar)
// follows it and not the system's. Nothing else asks, and on Windows it is refused.
ipcMain.handle("app:set-theme", (_e, mode) => {
  if (plat() !== "darwin" || !["light", "dark", "system"].includes(mode)) return { ok: false };
  if (nativeTheme) nativeTheme.themeSource = mode;
  return { ok: true };
});

// ---------- where the chats are kept ----------

// Files in the data folder, with daily backups (store.js). The page reads them once at start,
// then sends them back after each change.
const store = createStore({ dir: app.getPath("userData") });
const MAX_IMPORT_BYTES = 500 * 1024 * 1024;
// macOS shows a sheet's message and not its title, and a save sheet can make a folder only when asked (createDirectory).
// On the other systems the options are as they were.
function forMac(options, message, properties) {
  if (plat() !== "darwin") return options;
  return Object.assign({}, options, { message }, properties ? { properties } : {});
}
ipcMain.on("storage:load", (e) => { e.returnValue = store.load(); });
ipcMain.handle("storage:save", (_e, key, text) => store.save(String(key), text));
// Used when the window is closing, where an answer has to be waited for.
ipcMain.on("storage:save-sync", (e, key, text) => { e.returnValue = store.save(String(key), text); });
ipcMain.handle("storage:backups", () => store.listBackups());
ipcMain.handle("storage:read-backup", (_e, name) => store.readBackup(name));
ipcMain.handle("storage:open-folder", () => shell.openPath(store.backupDir).then((err) => ({ ok: !err, error: err || "" })));
ipcMain.handle("storage:export-all", async (event, text) => {
  try {
    const win = BrowserWindow.fromWebContents(event.sender) || BrowserWindow.getFocusedWindow();
    const d = new Date();
    const day = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
    const res = await dialog.showSaveDialog(win, forMac({
      title: "Export all chats",
      defaultPath: path.join(app.getPath("documents"), "local-llm-chat-all-" + day + ".json"),
      filters: [{ name: "JSON", extensions: ["json"] }],
    }, "Choose where to save all your chats.", ["createDirectory"]));
    if (res.canceled || !res.filePath) return { saved: false };
    fs.writeFileSync(res.filePath, String(text || ""), "utf8");
    return { saved: true, path: res.filePath };
  } catch (err) {
    return { saved: false, error: String((err && err.message) || err) };
  }
});
ipcMain.handle("storage:pick-import", async (event) => {
  try {
    const win = BrowserWindow.fromWebContents(event.sender) || BrowserWindow.getFocusedWindow();
    const res = await dialog.showOpenDialog(win, forMac({
      title: "Import chats",
      properties: ["openFile"],
      filters: [{ name: "JSON", extensions: ["json"] }],
    }, "Choose a chat file (.json) to import."));
    if (res.canceled || !res.filePaths.length) return { picked: false };
    const file = res.filePaths[0];
    if (fs.statSync(file).size > MAX_IMPORT_BYTES) return { picked: true, ok: false, error: "The file is over 500 MB." };
    return { picked: true, ok: true, name: path.basename(file), text: fs.readFileSync(file, "utf8") };
  } catch (err) {
    return { picked: true, ok: false, error: String((err && err.message) || err) };
  }
});

// ---------- app lifecycle ----------

// LIBRARY: the private copies of the Zotero database that a library call makes live in the temp
// folder (librarytools.js). A call ended half way (Stop, the time limit) cannot remove its own, so
// the app sweeps: at start-up (what an earlier run left), when a library worker has ended
// (fileaccess-main.js) and at quit. Only folders with the app's own name are touched, and a
// failure never reaches the app: whatever is left is removed by a later sweep.
function sweepLibraryCopies(opts) {
  try { require("./librarytools").sweepCopies(opts); } catch (e) { /* swept later */ }
}

// macOS, once the app is ready. Each step stands alone: what a Mac does differently is never a reason for the app not to start.
function macSetup() {
  const step = (what, fn) => { try { fn(); } catch (err) { console.error("macOS set-up (" + what + "):", err && err.message); } };
  step("About panel", () => {
    if (typeof app.setAboutPanelOptions !== "function") return;
    app.setAboutPanelOptions({
      applicationName: APP_NAME,
      applicationVersion: app.getVersion(),
      copyright: "Copyright (c) 2026 Lior Lobel",
      credits: "MIT license. Chats and settings stay on this Mac.",
    });
  });
  // A run from source has Electron's icon in the Dock; the installed app has its own, from its Info.plist.
  step("Dock icon", () => {
    if (!app.isPackaged && app.dock && typeof app.dock.setIcon === "function") app.dock.setIcon(path.join(__dirname, "icon.png"));
  });
  // The shell's PATH, asked for once now so that the first command does not wait for it (shellenv.js).
  step("PATH", () => { require("./shellenv").prime(); });
  step("sleep policy", () => keepAwake.start());
  step("shutdown", () => {
    const monitor = electron.powerMonitor;
    if (monitor && typeof monitor.on === "function") monitor.on("shutdown", () => { systemShutdown = true; reallyQuitting = true; });
  });
}

app.whenReady().then(() => {
  if (alreadyRunning) return; // quitting
  if (plat() === "darwin") macSetup();
  createWindow();
  // macOS: a click on the Dock icon brings the window back (it may be hidden, not gone) and makes one when there is none.
  // Not while the app is quitting.
  app.on("activate", () => {
    if (plat() === "darwin") { if (!quitStage) showMainWindow({ steal: true }); return; }
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
  setImmediate(() => sweepLibraryCopies()); // after the window is made, so it never delays it
  // macOS: read the Keychain's roots now, in a worker (webtools.js), and not at the model's first web page.
  if (plat() === "darwin") setImmediate(() => { try { require("./webtools").warmSystemRoots(); } catch (e) { /* the first fetch reads them */ } });
  hotkey.start();
  remote.start().catch(() => {}); // off until it is turned on in Settings
  // The icon in the tray. A copy started hidden (with Windows) has no window until it is clicked;
  // when the icon cannot be there (switched off, the separate LLM Tray program runs, no model in
  // launchers.json) the window is shown after all, so that the app is never invisible.
  const shownTimer = START_HIDDEN ? setTimeout(() => showMainWindow(), 15000) : null;
  indicator.start().catch(() => false).then((active) => {
    if (shownTimer) clearTimeout(shownTimer);
    if (START_HIDDEN && !active) showMainWindow();
  });
});

app.on("second-instance", () => {
  if (!mainWindow || mainWindow.isDestroyed()) {
    // macOS keeps the app alive with no window, so a start from outside makes one.
    if (plat() === "darwin" && !quitStage) showMainWindow({ steal: true });
    return;
  }
  showMainWindow({ steal: true });
});

// On a Mac the app stays until it is quit (Cmd+Q), as that system expects; elsewhere the last window closing ends it.
app.on("window-all-closed", () => {
  if (plat() !== "darwin") app.quit();
});

// FILE-ACCESS: the app quits only after the tool actions still running have stopped (at most
// 5 seconds), so that a command's programs are ended rather than left running on their own.
// The quit is held back once; when the tools have stopped, it goes ahead. Meanwhile the page
// is still there: the actions stopped answer it as interrupted, no new tool action starts
// (closeAll), and no new request goes to the model (chat:start).
let quitStage = "";  // "" -> "stopping" -> "go"
app.on("before-quit", (e) => {
  // A Mac's log out, restart or shutdown comes through here too, and holding it back makes the system call it off: it
  // goes ahead at once, and the tools are ended without waiting for them.
  if (quitStage === "go" || systemShutdown || (quitStage === "" && !fileAccess.anyRunning() && !indicator.owesGpu())) {
    reallyQuitting = true;             // the window's close is now a close, not a hide
    if (systemShutdown && quitStage === "") Promise.resolve(stopEverything(true)).catch(() => {});
    keepAwake.stop();
    sweepLibraryCopies({ all: true }); // the quit goes ahead: no library call is left to need its copy
    try { indicator.dispose(); } catch (err) { /* the icon goes with the process */ }
    try { hotkey.dispose(); } catch (err) { /* so does the shortcut */ }
    remote.dispose().catch(() => {});
    return;
  }
  e.preventDefault();
  if (quitStage === "stopping") return;
  quitStage = "stopping";
  const go = () => {
    quitStage = "go";
    app.quit();
  };
  // The graphics setting is put back first if the model is not running (indicator.js says when), so that the
  // quit does not leave new apps on the Intel GPU with nothing left to change it.
  Promise.all([stopEverything(true).catch(() => {}), indicator.releaseGpu().catch(() => {})]).then(go, go);
});
app.on("will-quit", () => keepAwake.stop());

// PHASE1
(function () {
  const { BrowserWindow, Menu, dialog, ipcMain } = require("electron");
  const fs = require("fs");

  function sendUI(cmd) {
    if (plat() === "darwin") { sendUIMac(cmd); return; }
    const w = BrowserWindow.getFocusedWindow();
    if (w && !w.isDestroyed()) w.webContents.send("ui:event", { cmd: cmd });
  }

  // The folder the export dialog opens in. Since Electron 43 a file dialog starts in
  // Downloads on every call (the OS no longer picks and remembers the folder), so the
  // folder of the last export is kept here and passed as an absolute defaultPath.
  let lastExportDir = "";
  function exportStartDir() {
    if (lastExportDir) return lastExportDir;
    try { return app.getPath("downloads"); } catch (e) { return app.getPath("home"); }
  }

  ipcMain.handle("export:chat", async (event, payload) => {
    try {
      // Only a file name is taken from the page; the folder is decided here.
      const base = path.basename(String((payload && payload.defaultName) || ""));
      const name = !base || base === "." || base === ".." ? "chat.md" : base;
      const win = BrowserWindow.fromWebContents(event.sender) || BrowserWindow.getFocusedWindow();
      const html = payload && typeof payload.html === "string" ? payload.html : "";
      const res = await dialog.showSaveDialog(win, forMac({
        title: "Export chat",
        defaultPath: path.join(exportStartDir(), name),
        filters: html ? [{ name: "Markdown", extensions: ["md"] }, { name: "Web page", extensions: ["html"] }] : [{ name: "Markdown", extensions: ["md"] }],
      }, "Choose where to save this chat.", ["createDirectory"]));
      if (res.canceled || !res.filePath) return { saved: false };
      // The kind of file is what the name ends in, whichever type the dialog shows.
      const asPage = !!html && /\.html?$/i.test(res.filePath);
      fs.writeFileSync(res.filePath, asPage ? html : String((payload && payload.content) || ""), "utf8");
      lastExportDir = path.dirname(res.filePath);
      return { saved: true, path: res.filePath };
    } catch (err) {
      return { saved: false, error: String((err && err.message) || err) };
    }
  });

  // The menu of the system the app runs on (menu.js). The Windows one is what the app always had.
  Menu.setApplicationMenu(Menu.buildFromTemplate(buildMenuTemplate(plat(), {
    sendUI,
    appName: APP_NAME,
    zoom: { in: () => changeZoom(1), out: () => changeZoom(-1), reset: () => changeZoom(0) },
    openExternal: (url) => { Promise.resolve(shell.openExternal(url)).catch(() => {}); },
  })));
})();
