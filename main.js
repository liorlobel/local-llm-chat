const { app, BrowserWindow, ipcMain, shell, dialog } = require("electron");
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
// Loading, switching and unloading models from the chat (launchers.js, launchers.json in the data folder).
const { createLaunchers } = require("./launchers");
// The chats as files in the data folder, with backups (store.js).
const { createStore } = require("./store");
const sampling = require("./sampling");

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

// ---------- context window ----------

const positive = (x) => (Number.isFinite(Number(x)) && Number(x) > 0 ? Math.floor(Number(x)) : 0);

// CONTEXT: the window, in tokens, the connected server gives this model, or 0 when it does
// not say. The page's context meter and its compression use it.
async function contextWindow(baseUrl, backend, model) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) return 0;
  const get = async (route) => {
    try {
      const res = await fetch(base + route, { signal: AbortSignal.timeout(2000) });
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

async function streamChat(payload) {
  const { id, baseUrl, backend, model, messages, temperature, contextLength, useTools, keepToolHistory, noTruncate } = payload;
  // SAMPLING: the settings the user set for this model (only those are sent) and the thinking choice.
  const samp = sampling.cleanSampling(payload.sampling);
  const think = sampling.thinkingOf(payload.thinking);
  const hasExtras = Object.keys(samp).length > 0 || think !== undefined;
  let useExtras = true;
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
        if (useExtras) Object.assign(ollamaOpts, samp);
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
        if (useExtras && think !== undefined) body.think = think;
        // CONTEXT: Ollama drops the start of a prompt longer than the window without a word.
        // For a summary it is told not to, so that the page can send it in smaller parts.
        if (noTruncate) Object.assign(body, { truncate: false, shift: false });
      } else {
        url = baseUrl + "/v1/chat/completions";
        body = { model, messages: msgs, stream: true, temperature };
        if (askUsage) body.stream_options = { include_usage: true };
        if (useExtras) {
          Object.assign(body, samp);
          if (think !== undefined) body.chat_template_kwargs = { enable_thinking: think };
        }
      }
      if (withTools) body.tools = withTools;
      return fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: controller.signal });
    };

    let res = await request(tools);
    // CONTEXT: a server that does not know stream_options gets the request without it.
    if ((res.status === 400 || res.status === 422) && askUsage &&
        /stream_options|include_usage/.test(await res.clone().text().catch(() => ""))) {
      askUsage = false;
      res = await request(tools);
    }
    // SAMPLING: a server that does not know one of the extra settings gets the request without them.
    if ((res.status === 400 || res.status === 422) && hasExtras && useExtras &&
        /top_k|top_p|min_p|presence_penalty|think|chat_template|unrecogni[sz]ed|unknown (field|param|arg)|extra inputs|additional properties/i
          .test(await res.clone().text().catch(() => ""))) {
      useExtras = false;
      send("chat-notice", { id, text: "The server did not accept the sampling or thinking settings, so this reply was made without them." });
      res = await request(tools);
    }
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
        // REASONING: Ollama sends what a thinking model works out in message.thinking.
        const thought = obj.message && obj.message.thinking;
        if (thought) { sawPiece(); send("chat-token", { id, text: thought, kind: "reasoning" }); }
        if (piece) { sawPiece(); send("chat-token", { id, text: piece }); }
        // FILE-ACCESS: Ollama sends each tool call whole.
        if (tools && obj.message && Array.isArray(obj.message.tool_calls)) {
          fileAccess.addOllamaCalls(toolCalls, obj.message.tool_calls);
        }
        if (obj.done) {
          const p = positive(obj.prompt_eval_count);
          const c = positive(obj.eval_count);
          if (p || c) usage = { prompt: p || 0, completion: c || 0 };
          speed = sampling.speedFromOllama(obj) || speed;
          finishReason = String(obj.done_reason || "stop");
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
      // TOKENS: usage arrives in a chunk of its own (or with the last one); prompt_tokens
      // is the prefill, completion_tokens what was decoded.
      if (obj.usage && (positive(obj.usage.prompt_tokens) || positive(obj.usage.completion_tokens))) {
        usage = { prompt: positive(obj.usage.prompt_tokens) || 0, completion: positive(obj.usage.completion_tokens) || 0 };
      }
      const choice = obj.choices && obj.choices[0];
      if (choice && choice.finish_reason) finishReason = String(choice.finish_reason);
      // SPEED: llama-server puts its own timings in the last chunk.
      if (obj.timings) speed = sampling.speedFromTimings(obj.timings) || speed;
      // REASONING: llama-server and DeepSeek send it as reasoning_content, vLLM and others as reasoning.
      const delta = choice && choice.delta;
      const thought = delta && (typeof delta.reasoning_content === "string" && delta.reasoning_content
        ? delta.reasoning_content : typeof delta.reasoning === "string" ? delta.reasoning : "");
      if (thought) { sawPiece(); send("chat-token", { id, text: thought, kind: "reasoning" }); }
      const piece = choice && choice.delta && choice.delta.content;
      if (piece) { sawPiece(); send("chat-token", { id, text: piece }); }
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
    if (!finished && buf.trim() && handleLine(buf.trim())) finished = true;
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
// Context length is not set (streamChat).
ipcMain.handle("app:context", async (_e, q) => {
  const { baseUrl, backend, model } = q || {};
  const withTools = backend === "ollama" && !fileAccess.knownNoTools(baseUrl, model) ? OLLAMA_TOOLS_CTX : 0;
  return { tokens: await contextWindow(baseUrl, backend, model), withTools };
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

// ---------- loading models ----------

const launchers = createLaunchers({
  userDataDir: app.getPath("userData"),
  homeDir: app.getPath("home"),
  getWindow: () => mainWindow,
  dialog,
  shell,
  send: (state) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("launcher:state", state);
  },
  // A reply, or a tool the model is running, would be cut off by unloading its model.
  isBusy: () => activeStreams.size > 0 || fileAccess.anyRunning(),
});
ipcMain.handle("launchers:status", () => launchers.status());
ipcMain.handle("launchers:start", (_e, id) => launchers.start(String(id || "")));
ipcMain.handle("launchers:stop", (_e, opts) => launchers.stop({ auto: !!(opts && opts.auto === true) }));
ipcMain.handle("launchers:open-file", () => launchers.openFile());

// ---------- where the chats are kept ----------

// Files in the data folder, with daily backups (store.js). The page reads them once at start,
// then sends them back after each change.
const store = createStore({ dir: app.getPath("userData") });
const MAX_IMPORT_BYTES = 500 * 1024 * 1024;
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
    const res = await dialog.showSaveDialog(win, {
      title: "Export all chats",
      defaultPath: path.join(app.getPath("documents"), "local-llm-chat-all-" + day + ".json"),
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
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
    const res = await dialog.showOpenDialog(win, {
      title: "Import chats",
      properties: ["openFile"],
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (res.canceled || !res.filePaths.length) return { picked: false };
    const file = res.filePaths[0];
    if (fs.statSync(file).size > MAX_IMPORT_BYTES) return { picked: true, ok: false, error: "The file is over 500 MB." };
    return { picked: true, ok: true, name: path.basename(file), text: fs.readFileSync(file, "utf8") };
  } catch (err) {
    return { picked: true, ok: false, error: String((err && err.message) || err) };
  }
});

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
