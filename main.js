const { app, BrowserWindow, ipcMain, shell } = require("electron");
const path = require("path");
const fs = require("fs");

// For tests and development: keep this run's chats and settings in another folder.
if (process.env.LLMCHAT_USER_DATA && typeof app.setPath === "function") {
  app.setPath("userData", process.env.LLMCHAT_USER_DATA);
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

  // FILE-ACCESS: a page that reloads (F5, View > Reload), crashes or closes leaves its tool
  // actions and its reply with nobody to show the result or to stop them, so they are stopped.
  // A navigation the page starts itself fires did-start-navigation too, before will-navigate
  // above refuses it; only one started from outside the page (no initiator) is a reload.
  // did-navigate, once a new page is in, also catches anything the old one started meanwhile.
  const wc = mainWindow.webContents;
  wc.on("did-start-navigation", (details) => {
    if (details && details.isMainFrame && !details.isSameDocument && !details.initiator) stopEverything();
  });
  wc.on("did-navigate", () => { stopEverything(); });
  wc.on("render-process-gone", () => { stopEverything(); });

  mainWindow.loadFile("index.html");
  mainWindow.on("close", saveState);
  mainWindow.on("maximize", saveState);
  mainWindow.on("unmaximize", saveState);
  mainWindow.on("closed", () => {
    mainWindow = null;
    stopEverything();
  });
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

const OLLAMA_TOOLS_CTX = 16384;

// ---------- auto-compression of long chats ----------

// When the history grows past this fraction of the context window, the older part is
// replaced by a summary the model writes of it (summarizeOld). The window is the Context
// length setting, or 8,192 tokens when it is 0 (the window a server defaults to is not
// known here, and small chats are never touched).
const COMPRESS_FRACTION = 0.8;
const COMPRESS_DEFAULT_CTX = 8192;
// The last exchanges are never summarized: the model has to see what it is answering.
const COMPRESS_KEEP_MESSAGES = 6;
// A summary must be shorter than what it replaces, or compression did nothing.
const COMPRESS_MIN_RATIO = 0.6;
// Rough tokens per character, for the threshold only (a real count needs the server).
const COMPRESS_CHARS_PER_TOKEN = 4;

const COMPRESS_PROMPT = "Write a summary of the conversation so far, to replace its older part in a " +
  "longer conversation. Keep: what the user asked for and why; decisions and conclusions; file paths, " +
  "names, numbers and settings that matter; what was already done and what is still open. Write it as a " +
  "plain note to yourself, in the same language as the conversation. Answer with the summary only.";

// The text of a message, whatever its content is (a plain string, or OpenAI-style parts).
function messageText(m) {
  if (!m) return "";
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content.map((p) => (p && typeof p === "object" && typeof p.text === "string" ? p.text : "")).join("\n");
  }
  return "";
}

// About as many tokens as this history holds, characters being a rough stand-in.
function historyTokens(messages) {
  let chars = 0;
  for (const m of messages || []) {
    chars += messageText(m).length;
    if (m && Array.isArray(m.images)) chars += m.images.length * 1000; // a picture is worth many tokens
  }
  return Math.ceil(chars / COMPRESS_CHARS_PER_TOKEN);
}

// The messages to ask for a summary, and the index its place starts at: the plain messages
// from the start, up to messages.length - COMPRESS_KEEP_MESSAGES, without the system
// prompt and without anything carrying tool calls or results (a summary cannot carry them,
// and the reply whose calls they belong to is dropped with them). Returns null when there
// is nothing old enough to summarize.
function compressionSplit(messages) {
  const msgs = Array.isArray(messages) ? messages : [];
  const lastOld = msgs.length - COMPRESS_KEEP_MESSAGES;
  if (lastOld < 1) return null;
  const part = [];
  for (let j = 0; j < lastOld; j++) {
    const m = msgs[j];
    if (!m || m.role === "system") continue;
    if (m.role === "tool" || m.tool_calls || m.tool_call_id) continue;
    if (!messageText(m).trim()) continue;
    part.push((m.role === "assistant" ? "Assistant: " : "User: ") + messageText(m).trim());
  }
  if (!part.length) return null;
  return { text: part.join("\n\n"), from: lastOld };
}

// One non-streaming request to the model; resolves its text, or throws.
async function askOnce(baseUrl, backend, model, messages, temperature, signal) {
  const body = backend === "ollama"
    ? { model, messages, stream: false }
    : { model, messages, stream: false, temperature };
  const res = await fetch(backend === "ollama" ? baseUrl + "/api/chat" : baseUrl + "/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw new Error("HTTP " + res.status + ": " + (await res.text().catch(() => "")).slice(0, 200));
  const data = await res.json().catch(() => null);
  if (!data) return "";
  const m = data.message || (data.choices && data.choices[0] && data.choices[0].message);
  return m && typeof m.content === "string" ? m.content.trim() : "";
}

// The history of one request, with its older part replaced by a summary of it. Returns the
// messages to send (or null: nothing to do, or the summary did not help), a note for the
// chat, and what was replaced, for the chat to keep.
async function compressIfNeeded(payload, send) {
  const { id, baseUrl, backend, model, messages, temperature } = payload;
  const window_ = (Number(payload.contextLength) || 0) > 0 ? Number(payload.contextLength) : COMPRESS_DEFAULT_CTX;
  const limit = Math.floor(window_ * COMPRESS_FRACTION);
  if (historyTokens(messages) <= limit) return { messages: null, note: null, replaced: null };

  const split = compressionSplit(messages);
  if (!split) return { messages: null, note: null, replaced: null };
  const before = historyTokens(messages);
  const head = messages.slice(0, split.from).filter((m) => m && m.role === "system");
  const tail = messages.slice(split.from);

  let summary = "";
  try {
    summary = await askOnce(baseUrl, backend, model,
      head.concat([{ role: "user", content: COMPRESS_PROMPT + "\n\n" + split.text }]),
      temperature, AbortSignal.timeout(120000));
  } catch (e) {
    // Stop, or a failed summary: the request goes as it is (Ollama then drops the oldest
    // messages itself, as it always has).
    send("chat-notice", { id, text: "The chat is long and it could not be summarized (" + String((e && e.message) || e).slice(0, 120) + "), so it goes on as it is." });
    return { messages: null, note: null, replaced: null };
  }
  if (!summary || historyTokens([{ role: "user", content: summary }]) >= before * COMPRESS_MIN_RATIO) {
    return { messages: null, note: null, replaced: null };
  }

  const note = "[Summary of the earlier part of this chat]\n" + summary;
  send("chat-notice", { id, text: "This chat got long; its older part was replaced by a summary so the conversation can go on." });
  return {
    messages: head.concat([{ role: "user", content: note }], tail),
    note,
    replaced: { from: split.from, to: messages.length, text: split.text },
  };
}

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

async function streamChat(payload) {
  const { id, baseUrl, backend, model, temperature, contextLength, useTools, keepToolHistory } = payload;
  let messages = payload.messages; // AUTO-COMPRESS may replace the older part with a summary
  const controller = new AbortController();
  activeStreams.set(id, controller);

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
  try {
    // Inside the try, so that the turn still ends with chat-done or chat-error.
    if (useTools) tools = toolsForTurn(id, baseUrl, model, send);
    const headers = { "Content-Type": "application/json" };
    const request = (withTools, strip) => {
      // The tool calls and results stay in a request with tools, and in the last answer of a
      // long tool turn (keepToolHistory) unless the retry without tools strips them. The page
      // added its tools paragraph to the system prompt only when it offered tools (useTools).
      const keepHistory = !!(withTools || (keepToolHistory && !strip));
      const msgs = keepHistory ? messages : fileAccess.stripToolHistory(messages, { noteAdded: !!useTools });
      let url;
      let body;
      if (backend === "ollama") {
        url = baseUrl + "/api/chat";
        // PHASE3-CTX: num_ctx widens the context window when the user asked for it.
        const ollamaOpts = { temperature };
        const ctx = Number(contextLength) || 0;
        if (ctx > 0) ollamaOpts.num_ctx = ctx;
        // FILE-ACCESS: Ollama's default window is 4,096 tokens on most GPUs, and a single file
        // or page can be longer; Ollama then drops the oldest messages, the user's question
        // first, without an error. So with tools on, or with what they returned in the history
        // (the last answer of a long tool turn), and no length set, ask for more.
        else if (keepHistory) {
          ollamaOpts.num_ctx = OLLAMA_TOOLS_CTX;
          fileAccess.noticeOnce("ctx " + baseUrl + " " + model, () => send("chat-notice", {
            id,
            text: "Tools need a longer context than Ollama's default, so this chat asks Ollama for " +
              OLLAMA_TOOLS_CTX.toLocaleString("en-US") + " tokens. Set Context length in Settings to change it.",
          }));
        }
        body = { model, messages: msgs, stream: true, options: ollamaOpts };
      } else {
        url = baseUrl + "/v1/chat/completions";
        body = { model, messages: msgs, stream: true, temperature };
      }
      if (withTools) body.tools = withTools;
      return fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: controller.signal });
    };

    // AUTO-COMPRESS: a history past most of the context window goes with its older part
    // replaced by a summary the model writes of it. Stop ends the wait for the summary.
    if (payload.compress) {
      const comp = await compressIfNeeded(payload, send);
      if (comp.messages) {
        messages = comp.messages;
        send("chat-compressed", { id, note: comp.note, replaced: comp.replaced });
      }
    }
    let res = await request(tools);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      // FILE-ACCESS: a model or server without tool support gets the request again without them.
      if (!tools || !fileAccess.isNoToolsError(res.status, text)) {
        throw new Error("HTTP " + res.status + ": " + text.slice(0, 300));
      }
      fileAccess.rememberNoTools(baseUrl, model);
      tools = null;
      send("chat-notice", { id, text: "This model or server does not support tool calls, so it cannot use files, the web or commands. It answers without them." });
      res = await request(null, true);
      if (!res.ok) {
        const text2 = await res.text().catch(() => "");
        throw new Error("HTTP " + res.status + ": " + text2.slice(0, 300));
      }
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
        // FILE-ACCESS: Ollama sends each tool call whole.
        if (tools && obj.message && Array.isArray(obj.message.tool_calls)) {
          fileAccess.addOllamaCalls(toolCalls, obj.message.tool_calls);
        }
        return !!obj.done;
      }

      // OpenAI-style SSE
      if (line.slice(0, 5) !== "data:") return false;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return true;
      let obj;
      try { obj = JSON.parse(data); } catch (e) { return false; }
      // An error after the stream started (llama-server sends one when, for example, a tool
      // call does not parse) comes as data: {"error": ...} and the stream just ends.
      if (obj && obj.error) {
        const err = obj.error;
        throw new Error(typeof err === "string" ? err : (err && err.message) || JSON.stringify(err));
      }
      const choice = obj.choices && obj.choices[0];
      const piece = choice && choice.delta && choice.delta.content;
      if (piece) send("chat-token", { id, text: piece });
      // FILE-ACCESS: tool calls arrive in pieces (delta.tool_calls); a few servers send them
      // whole in a final message instead.
      const deltaCalls = choice && choice.delta && choice.delta.tool_calls;
      if (tools && Array.isArray(deltaCalls)) {
        fileAccess.addOpenAICallDeltas(toolCalls, deltaCalls);
      } else if (tools && !toolCalls.length && choice && choice.message && Array.isArray(choice.message.tool_calls)) {
        fileAccess.addOpenAICallDeltas(toolCalls, choice.message.tool_calls);
      }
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
      aborted = true;
    } else {
      send("chat-error", { id, error: String((err && err.message) || err) });
      errorSent = true;
    }
  } finally {
    activeStreams.delete(id);
    // Every turn ends with exactly one of chat-error or chat-done, however the stream
    // stopped: end-of-stream marker, connection closed, or aborted by the user.
    if (!errorSent) {
      // FILE-ACCESS: tool calls go to the page only if the tools were offered and the user
      // did not stop the reply.
      const calls = tools && !aborted ? fileAccess.finishCalls(toolCalls) : [];
      send("chat-done", calls.length ? { id, toolCalls: calls } : { id });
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

// ---------- upgrading the app ----------

const updates = createUpdates({
  app,
  load: () => require("electron-updater").autoUpdater,
  send: (state) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("update:state", state);
  },
  isBusy: () => activeStreams.size > 0 || fileAccess.anyRunning(),
});
ipcMain.handle("update:get", () => updates.state());
ipcMain.handle("update:check", () => updates.check());
ipcMain.handle("update:download", () => updates.download());
ipcMain.handle("update:install", () => updates.install());

// ---------- app lifecycle ----------

app.whenReady().then(() => {
  if (alreadyRunning) return; // quitting
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("second-instance", () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// FILE-ACCESS: the app quits only after the tool actions still running have stopped (at most
// 5 seconds), so that a command's programs are ended rather than left running on their own.
// The quit is held back once; when the tools have stopped, it goes ahead. Meanwhile the page
// is still there: the actions stopped answer it as interrupted, no new tool action starts
// (closeAll), and no new request goes to the model (chat:start).
let quitStage = "";  // "" -> "stopping" -> "go"
app.on("before-quit", (e) => {
  if (quitStage === "go") return;
  if (quitStage === "" && !fileAccess.anyRunning()) return;
  e.preventDefault();
  if (quitStage === "stopping") return;
  quitStage = "stopping";
  const go = () => {
    quitStage = "go";
    app.quit();
  };
  stopEverything(true).then(go, go);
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

// AUTO-COMPRESS: for the tests (test/compress.test.js), which drive streamChat through the
// electron stub and check the split and the token estimate directly.
module.exports = { historyTokens, compressionSplit, COMPRESS_FRACTION, COMPRESS_DEFAULT_CTX, COMPRESS_KEEP_MESSAGES };
