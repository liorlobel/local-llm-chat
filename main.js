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

async function probe(baseUrl) {
  const base = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!base) return null;

  // Ollama
  try {
    const res = await fetch(base + "/api/tags", { signal: AbortSignal.timeout(1500) });
    if (res.ok) {
      const data = await res.json();
      const models = (data.models || []).map((m) => m.name).filter(Boolean);
      return { baseUrl: base, backend: "ollama", models };
    }
  } catch (e) { /* not Ollama */ }

  // OpenAI-compatible (LM Studio, llama.cpp, Jan, vLLM, LocalAI, ...)
  try {
    const res = await fetch(base + "/v1/models", { signal: AbortSignal.timeout(1500) });
    if (res.ok) {
      const data = await res.json();
      const models = (data.data || []).map((m) => m.id).filter(Boolean);
      return { baseUrl: base, backend: "openai", models };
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

async function detect(preferredUrl) {
  const candidates = [];
  if (preferredUrl && preferredUrl.trim()) candidates.push(preferredUrl.trim());
  candidates.push(...DEFAULT_SERVERS);
  for (const url of candidates) {
    const r = await probe(url);
    if (r) return r;
  }
  return null;
}

// ---------- streaming chat ----------

async function streamChat(payload) {
  const { id, baseUrl, backend, model, messages, temperature } = payload;
  const controller = new AbortController();
  activeStreams.set(id, controller);

  const send = (channel, data) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, data);
  };

  let doneSent = false;
  try {
    let url;
    let body;
    const headers = { "Content-Type": "application/json" };

    if (backend === "ollama") {
      url = baseUrl + "/api/chat";
      body = JSON.stringify({ model, messages, stream: true, options: { temperature } });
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
        if (handleLine(line)) { doneSent = true; break; }
      }
      if (doneSent) break;
    }
    if (!doneSent && buf.trim()) handleLine(buf.trim());
  } catch (err) {
    if (err && err.name === "AbortError") {
      // User pressed Stop - the finally block sends chat-done.
    } else {
      send("chat-error", { id, error: String((err && err.message) || err) });
      doneSent = true;
    }
  } finally {
    activeStreams.delete(id);
    if (!doneSent) send("chat-done", { id });
  }
}

// ---------- IPC ----------

ipcMain.handle("app:detect", async (_e, preferredUrl) => detect(preferredUrl));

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

  ipcMain.handle("export:chat", async (event, payload) => {
    try {
      const name = (payload && payload.defaultName) || "chat.md";
      const win = BrowserWindow.fromWebContents(event.sender) || BrowserWindow.getFocusedWindow();
      const res = await dialog.showSaveDialog(win, {
        title: "Export chat",
        defaultPath: name,
        filters: [{ name: "Markdown", extensions: ["md"] }],
      });
      if (res.canceled || !res.filePath) return { saved: false };
      fs.writeFileSync(res.filePath, String((payload && payload.content) || ""), "utf8");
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
