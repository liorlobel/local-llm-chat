const { app, BrowserWindow, ipcMain, shell } = require("electron");
const path = require("path");
const fs = require("fs");

let mainWindow = null;
const activeStreams = new Map(); // generation id -> AbortController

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
    const b = mainWindow.getBounds();
    fs.writeFileSync(
      stateFile(),
      JSON.stringify({
        x: b.x, y: b.y, width: b.width, height: b.height,
        maximized: mainWindow.isMaximized(),
      })
    );
  } catch (e) { /* ignore */ }
}

function createWindow() {
  const saved = loadState();
  const opts = {
    width: 1100,
    height: 750,
    minWidth: 720,
    minHeight: 520,
    backgroundColor: "#242422",
    title: "Local LLM Chat",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  };
  if (typeof saved.width === "number" && saved.width >= 720) {
    opts.width = saved.width;
    opts.height = Math.max(520, saved.height || 750);
    if (typeof saved.x === "number" && typeof saved.y === "number") {
      opts.x = saved.x;
      opts.y = saved.y;
    }
  }

  mainWindow = new BrowserWindow(opts);
  if (saved.maximized) mainWindow.maximize();

  // External links open in the default browser, never in a new app window
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (e) => e.preventDefault());

  mainWindow.loadFile("index.html");
  mainWindow.on("close", saveState);
  mainWindow.on("maximize", saveState);
  mainWindow.on("unmaximize", saveState);
  mainWindow.on("closed", () => { mainWindow = null; });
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

// Probes exactly one server. Returns null unless it answers like a known backend.
async function probe(baseUrl) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) return null;

  // A 200 on its own does not identify the backend: some servers answer unknown paths
  // with "200 OK" and an error object (LM Studio has done this), so the body has to
  // have the expected shape as well.

  // Ollama
  try {
    const res = await fetch(base + "/api/tags", { signal: AbortSignal.timeout(1500) });
    if (res.ok) {
      const data = await res.json();
      if (data && Array.isArray(data.models)) {
        return { baseUrl: base, backend: "ollama", models: namesOf(data.models, "name") };
      }
    }
  } catch (e) { /* not Ollama */ }

  // OpenAI-compatible (LM Studio, llama.cpp, Jan, vLLM, LocalAI, ...)
  try {
    const res = await fetch(base + "/v1/models", { signal: AbortSignal.timeout(1500) });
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

// ---------- streaming chat ----------

async function streamChat(payload) {
  const { id, baseUrl, backend, model, messages, temperature, contextLength } = payload;
  const controller = new AbortController();
  activeStreams.set(id, controller);

  const send = (channel, data) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, data);
  };

  let finished = false;  // the server sent its end-of-stream marker
  let errorSent = false; // chat-error went out, which already ends the turn for the renderer
  try {
    let url;
    let body;
    const headers = { "Content-Type": "application/json" };

    if (backend === "ollama") {
      url = baseUrl + "/api/chat";
      // PHASE3-CTX: num_ctx widens the context window when the user asked for it.
      const ollamaOpts = { temperature };
      const ctx = Number(contextLength) || 0;
      if (ctx > 0) ollamaOpts.num_ctx = ctx;
      body = JSON.stringify({ model, messages, stream: true, options: ollamaOpts });
    } else {
      url = baseUrl + "/v1/chat/completions";
      body = JSON.stringify({ model, messages, stream: true, temperature });
    }

    const res = await fetch(url, { method: "POST", headers, body, signal: controller.signal });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error("HTTP " + res.status + ": " + text.slice(0, 300));
    }
    if (!res.body) throw new Error("Server returned an empty response.");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";

    // Returns true when the stream is finished.
    const handleLine = (line) => {
      if (!line) return false;

      if (backend === "ollama") {
        let obj;
        try { obj = JSON.parse(line); } catch (e) { return false; }
        if (obj.error) throw new Error(String(obj.error));
        const piece = obj.message && obj.message.content;
        if (piece) send("chat-token", { id, text: piece });
        return !!obj.done;
      }

      // OpenAI-style SSE
      if (line.slice(0, 5) !== "data:") return false;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return true;
      let obj;
      try { obj = JSON.parse(data); } catch (e) { return false; }
      const choice = obj.choices && obj.choices[0];
      const piece = choice && choice.delta && choice.delta.content;
      if (piece) send("chat-token", { id, text: piece });
      return false;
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
    if (!finished && buf.trim()) handleLine(buf.trim());
  } catch (err) {
    if (err && err.name === "AbortError") {
      // User pressed Stop - the finally block sends chat-done.
    } else {
      send("chat-error", { id, error: String((err && err.message) || err) });
      errorSent = true;
    }
  } finally {
    activeStreams.delete(id);
    // Every turn ends with exactly one of chat-error or chat-done, however the stream
    // stopped: end-of-stream marker, connection closed, or aborted by the user.
    if (!errorSent) send("chat-done", { id });
  }
}

// ---------- IPC ----------

// Start-up and "Auto-detect": may fall back to the default local ports.
ipcMain.handle("app:detect", async (_e, preferredUrl) => detect(preferredUrl));

// "Connect": the URL the user typed and nothing else.
ipcMain.handle("app:probe", async (_e, url) => probe(url));

ipcMain.handle("chat:start", (_e, payload) => {
  streamChat(payload); // runs in background; results arrive as events
});

ipcMain.handle("chat:stop", (_e, id) => {
  const c = activeStreams.get(id);
  if (c) c.abort();
});

// ---------- app lifecycle ----------

app.whenReady().then(() => {
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// PHASE1
(function () {
  const { BrowserWindow, Menu, dialog, ipcMain } = require("electron");
  const fs = require("fs");

  function sendUI(cmd) {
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
      const res = await dialog.showSaveDialog(win, {
        title: "Export chat",
        defaultPath: path.join(exportStartDir(), name),
        filters: [{ name: "Markdown", extensions: ["md"] }],
      });
      if (res.canceled || !res.filePath) return { saved: false };
      fs.writeFileSync(res.filePath, String((payload && payload.content) || ""), "utf8");
      lastExportDir = path.dirname(res.filePath);
      return { saved: true, path: res.filePath };
    } catch (err) {
      return { saved: false, error: String((err && err.message) || err) };
    }
  });

  const template = [
    {
      label: "&File",
      submenu: [
        { label: "New Chat", accelerator: "CmdOrCtrl+N", click: () => sendUI("newChat") },
        { label: "Export Chat", accelerator: "CmdOrCtrl+E", click: () => sendUI("export") },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "&Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "&View",
      submenu: [
        { label: "Search Chats", accelerator: "CmdOrCtrl+K", click: () => sendUI("search") },
        { type: "separator" },
        { role: "reload", accelerator: "F5" },
        { role: "toggleDevTools" },
        { role: "togglefullscreen" },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
})();
