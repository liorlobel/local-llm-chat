"use strict";
// Loads the page scripts (markdown.js, highlight.js, renderer.js, fileaccess.js,
// contextmeter.js) into one vm
// context with a fake DOM (fakedom.js) and a fake window.api, so that the tool loop of a turn
// (the reply's tool calls, the approval cards, the runs, the next request) can be driven from
// Node: the test plays the server (token, done) and the main process (checkTool, runTool).

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { Document, FakeStorage, buildPage, makeEvent } = require("./fakedom");

const APP = path.join(__dirname, "..", "..");
const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
const tick = () => new Promise((r) => setImmediate(r));
async function settle(n = 8) { for (let i = 0; i < n; i++) await tick(); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// What tools:check returns in the app, worked out from the arguments alone, for the chosen
// folder C:\notes: the same fields as the real check (tools-stream.test.js compares them).
function defaultCheck(req) {
  const a = req.args || {};
  const given = typeof a.path === "string" && a.path.trim() ? a.path : "";
  const where = given ? { path: given, folders: null } : { path: null, folders: ["C:\\notes"] };
  // A read runs only on what its card shows: the file, or the folders when no path is given.
  const shown = given ? { path: given } : { folders: ["C:\\notes"] };
  const fail = (text, summary) => ({ ok: false, text: "Error: " + text, summary });
  const pass = (card, expect) => (expect ? { ok: true, text: "", summary: "", card, expect } : { ok: true, text: "", summary: "", card });
  const now = (p) => ({ exists: true, size: 120, mtimeMs: 1700000000000, path: p });
  switch (req.name) {
    case "list_directory":
      return pass(Object.assign({ tool: req.name }, where), shown);
    case "find_files":
      return pass(Object.assign({ tool: req.name }, where, { pattern: String(a.pattern || "") }), shown);
    case "search_text": {
      const card = Object.assign({ tool: req.name }, where, { query: String(a.query || ""), regex: a.regex === true });
      if (typeof a.include === "string" && a.include.trim()) card.include = a.include;
      return pass(card, shown);
    }
    case "read_file":
      if (!given) return fail("A path is needed.", "A path is needed.");
      return pass({ tool: req.name, path: given, folders: null, start: Number(a.start_line) || null, end: Number(a.end_line) || null }, shown);
    case "read_docx":
      if (!given) return fail("A path is needed.", "A path is needed.");
      return pass({ tool: req.name, path: given, folders: null, start: Number(a.start_line) || null, end: Number(a.end_line) || null }, shown);
    case "write_file": {
      const content = String(a.content || "");
      const card = {
        tool: "write_file", action: a.overwrite === true ? "Replace" : "Create", path: given, exists: a.overwrite === true,
        oldSize: a.overwrite === true ? 120 : 0, newSize: content.length, newLines: content ? content.split("\n").length : 0,
        encoding: "UTF-8", preview: content, previewCut: 0,
      };
      if (a.overwrite === true) {
        card.oldEncoding = "UTF-8";
        // What the real check adds for a file it replaces: the lines that change.
        card.diff = [{ n: 1, t: "-", text: "(the old text)" }, { n: null, t: "+", text: content.replace(/\n$/, "") }];
        card.diffCut = 0;
      }
      return pass(card, a.overwrite === true ? now(given) : { exists: false, path: given });
    }
    case "write_docx": {
      const content = String(a.content || "");
      const paragraphs = content.split("\n").filter((l) => l.trim()).length;
      const card = {
        tool: "write_docx", action: a.overwrite === true ? "Replace" : "Create", path: given, exists: a.overwrite === true,
        oldSize: a.overwrite === true ? 120 : 0, newSize: content.length, newLines: paragraphs,
        encoding: "Office Open XML", preview: content, previewCut: 0,
      };
      if (a.overwrite === true) card.warnings = ["This document is replaced by a new one made from the text below."];
      return pass(card, a.overwrite === true ? now(given) : { exists: false, path: given });
    }
    // The other Office tools (officetools.js, officewrite.js), as their checks give them. Additive.
    case "read_xlsx": {
      if (!given) return fail("A path is needed.", "A path is needed.");
      const card = { tool: req.name, path: given, folders: null };
      if (typeof a.sheet === "string" && a.sheet) card.sheet = a.sheet;
      if (typeof a.range === "string" && a.range) card.range = a.range;
      return pass(card, shown);
    }
    case "read_pdf": {
      if (!given) return fail("A path is needed.", "A path is needed.");
      const card = { tool: req.name, path: given, folders: null };
      if (a.pages !== undefined) card.pages = String(a.pages);
      card.start = Number(a.start_line) || null;
      card.end = Number(a.end_line) || null;
      return pass(card, shown);
    }
    case "read_pptx": {
      if (!given) return fail("A path is needed.", "A path is needed.");
      const card = { tool: req.name, path: given, folders: null };
      if (Number(a.slide)) card.slide = Number(a.slide);
      card.start = Number(a.start_line) || null;
      card.end = Number(a.end_line) || null;
      return pass(card, shown);
    }
    case "write_xlsx":
    case "write_pptx": {
      const text = String(a.content || "");
      const card = {
        tool: req.name, action: a.overwrite === true ? "Replace" : "Create", path: given, exists: a.overwrite === true,
        oldSize: a.overwrite === true ? 120 : 0, newSize: text.length, detail: "1 sheet", preview: text, previewCut: 0,
      };
      if (a.overwrite === true) card.warnings = ["This file is replaced by a new one made from the text below."];
      return pass(card, a.overwrite === true ? now(given) : { exists: false, path: given });
    }
    case "edit_file":
      return pass({
        tool: "edit_file", action: "Edit", path: given, count: 1, encoding: "UTF-8", oldEncoding: "UTF-8",
        diff: [{ n: 1, t: "-", text: String(a.old_text || "") }, { n: null, t: "+", text: String(a.new_text || "") }],
      }, now(given));
    case "fetch_url": {
      // The address and the start, read the way webtools.js fetchArgs reads them.
      const raw = ["url", "link", "href", "address", "uri", "website", "page"].map((k) => a[k]).find((v) => typeof v === "string" && v.trim());
      if (!raw) return fail("url is required: the web address to read, e.g. https://example.com/page.", "No URL given");
      const v = ["start", "offset", "start_char"].map((k) => a[k]).find((x) => x !== undefined && x !== null && x !== "");
      const n = v === undefined ? 0 : typeof v === "number" ? v : Number(String(v).trim().replace(/[,_]/g, ""));
      if (!Number.isFinite(n)) return fail("start must be a whole number (a character position), not " + JSON.stringify(String(v).slice(0, 50)) + ".", "Bad start");
      const s = raw.trim();
      let u;
      try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : "https://" + s); } catch (e) { return fail("not a web address.", "Bad address"); }
      if (u.protocol !== "http:" && u.protocol !== "https:") return fail("not a web address.", "Bad address");
      if (/^(localhost|127\.|0\.0\.0\.0$|\[::1?\]$)/i.test(u.hostname)) return fail("Refused: " + u.hostname + " is on this computer.", "Refused");
      return pass({ tool: "fetch_url", url: u.href, host: u.hostname, start: Math.max(0, Math.trunc(n)) });
    }
    case "run_command": {
      const command = String(a.command || "");
      if (!command.trim()) return fail("The command is empty.", "Empty command");
      return pass({ tool: "run_command", command, cwd: "C:\\work", timeoutSec: 60, shell: "PowerShell 7" }, { cwd: "C:\\work" });
    }
    default:
      return fail("there is no tool named " + JSON.stringify(String(req.name)) + ".", "Unknown tool");
  }
}

// What the page's own navigator says on each system (fileaccess.js reads navigator.platform to name the shell).
const NAVIGATORS = {
  darwin: { platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36" },
  win32: { platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36" },
  linux: { platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36" },
};

// opts: { disk, backups, backupTexts, pick, saveFails (see STORAGE below),
//   tools: the state tools:get returns, server, check(req), autoRun(req), storage,
//         holdChecks: checks wait for finishCheck() or cancelTool, as a slow one does,
//   platform: "darwin" | "win32" | "linux": the page as index.html loads it on that system: window.api.platform
//         is set, navigator says the same, and platform.js is the FIRST script (without this option it is not
//         loaded at all, which is what every older test relies on: window.Platform is then undefined),
//   setTheme / openUpdatePage: true gives the page that api call (recorded in log.themeSets and
//         log.updatePageOpens); a "darwin" page has setTheme unless opts.setTheme is false }
async function load(opts = {}) {
  const doc = new Document();
  buildPage(doc);
  const storage = new FakeStorage(opts.storage);
  const observers = []; // the callbacks of the page's MutationObservers; h.mutate() calls them, as the browser would
  const log = { exports: [], hotkeySets: [], indicatorSets: [], indicatorLogins: [], launcherStarts: [], launcherStops: [], modelDownloads: [], modelPicks: [], startChat: [], stopChat: [], interrupts: [], checkTool: [], runTool: [], cancelTool: [], contextWindow: [], notifications: [], errors: [], confirms: [], remoteSets: [], remotePairs: [], remoteCancels: 0, remoteRevokes: [], remoteReady: 0, remotePublished: [], remoteReplies: [], themeSets: [], updatePageOpens: 0 };
  const cbs = {};
  const tools = clone(opts.tools || { enabled: true, ask: true, roots: [{ path: "C:\\notes", exists: true, writable: false }] });
  const pendingRuns = new Map();
  const pendingChecks = new Map(); // check id -> { req, resolve }
  const server = opts.server || { baseUrl: "http://127.0.0.1:8080", backend: "openai", models: ["m1"] };

  const api = {
    detect: async () => clone(server),
    probe: async () => clone(server),
    // CONTEXT: the window the server reports (opts.window), 0 when it does not say, and what a
    // reply with tools asks Ollama for (opts.toolsWindow). A test may change both later.
    contextWindow: async (q) => {
      log.contextWindow.push(clone(q));
      return { tokens: opts.window || 0, withTools: opts.toolsWindow || 0 };
    },
    startChat: async (p) => { log.startChat.push(clone(p)); },
    stopChat: async (id) => { log.stopChat.push(id); },
    // INTERRUPT: the words a test gave to a reply that is going on (log.interrupts), and what
    // goes back to the page (cbs.interrupt), which a test calls to say the words arrived.
    interruptChat: async (id, text) => {
      log.interrupts.push({ id, text });
      return clone(opts.interruptResult || { ok: true, n: log.interrupts.length });
    },
    onToken: (cb) => { cbs.token = cb; },
    onDone: (cb) => { cbs.done = cb; },
    onError: (cb) => { cbs.error = cb; },
    onUI: (cb) => { cbs.ui = cb; },
    onNotice: (cb) => { cbs.notice = cb; },
    onInterrupt: (cb) => { cbs.interrupt = cb; },
    exportChat: async (p) => { log.exports.push(clone(p)); return { saved: false }; },
    getFileAccess: async () => clone(tools),
    // Models button (launchers-ui.js): only when a test gives opts.launchers = { status, stopResult }.
    // The bundled model (bundledmodel.js in the main process). Only when a test gives
    // opts.model, so that the Settings section is not shown by accident in other tests.
    model: opts.model ? {
      inspect: async () => clone(typeof opts.model.inspect === "function" ? opts.model.inspect() : opts.model.inspect),
      download: async (o) => { log.modelDownloads.push(clone(o)); return clone(opts.model.downloadResult || { ok: true }); },
      pickDir: async () => { log.modelPicks.push(1); return clone(opts.model.picked || null); },
      onState: () => () => {},
    } : undefined,
    launchers: opts.launchers ? {
      status: async () => clone(typeof opts.launchers.status === "function" ? opts.launchers.status() : opts.launchers.status),
      start: async (id) => { log.launcherStarts.push(id); return { ok: true }; },
      stop: async (o) => { log.launcherStops.push(clone(o === undefined ? null : o)); return clone(opts.launchers.stopResult || { ok: true }); },
      openFile: async () => ({ ok: true }),
      onState: (fn) => { cbs.launcherState = fn; },
    } : undefined,
    // Status icon settings (indicator-ui.js): only when a test gives opts.indicator = the snapshot the main process answers with.
    indicator: opts.indicator ? {
      get: async () => clone(opts.indicator),
      set: async (patch) => { log.indicatorSets.push(clone(patch)); Object.assign(opts.indicator.settings, patch); return clone(opts.indicator); },
      login: async (on) => { log.indicatorLogins.push(on); opts.indicator.loginItem = on === true; return clone(opts.indicator); },
    } : undefined,
    // The key combination that brings the window up (hotkey-ui.js): only when a test gives opts.hotkey = { accelerator, registered, error, answer(acc) }.
    hotkey: opts.hotkey ? {
      get: async () => ({ accelerator: opts.hotkey.accelerator || "", registered: !!opts.hotkey.registered, error: opts.hotkey.error || "" }),
      set: async (acc) => {
        log.hotkeySets.push(acc);
        const r = opts.hotkey.answer ? opts.hotkey.answer(acc) : { ok: true };
        if (r.ok) { opts.hotkey.accelerator = acc; opts.hotkey.registered = !!acc; opts.hotkey.error = ""; }
        return { ok: r.ok, accelerator: opts.hotkey.accelerator || "", registered: !!opts.hotkey.registered, error: r.error || opts.hotkey.error || "" };
      },
    } : undefined,
    // Remote control (remote-bridge.js, remote-ui.js): only when a test gives opts.remote = { state, pairResult }. state is what
    // the main process answers with; the test fires what the main process sends with h.cbs.remoteCommand / remoteClients / remoteState.
    remote: opts.remote ? {
      get: async () => clone(opts.remote.state),
      set: async (patch) => { log.remoteSets.push(clone(patch)); Object.assign(opts.remote.state, patch); return clone(opts.remote.state); },
      pair: async (o) => {
        log.remotePairs.push(clone(o));
        const r = opts.remote.pairResult || { ok: true, pairing: { code: "ABCD-EFGH", expires: Date.now() + 300000, tools: !!(o && o.tools), commands: !!(o && o.commands) } };
        if (r.ok) opts.remote.state.pairing = r.pairing;
        return clone(r);
      },
      cancelPair: async () => { log.remoteCancels++; opts.remote.state.pairing = null; return clone(opts.remote.state); },
      revoke: async (id) => { log.remoteRevokes.push(id); opts.remote.state.devices = (opts.remote.state.devices || []).filter((d) => d.id !== id); return clone(opts.remote.state); },
      revokeAll: async () => { log.remoteRevokes.push("all"); opts.remote.state.devices = []; return clone(opts.remote.state); },
      onState: (fn) => { cbs.remoteState = fn; },
      ready: () => { log.remoteReady++; },
      publish: (v) => { log.remotePublished.push(clone(v)); },
      reply: (r) => { log.remoteReplies.push(clone(r)); },
      onCommand: (fn) => { cbs.remoteCommand = fn; },
      onClients: (fn) => { cbs.remoteClients = fn; },
    } : undefined,
    // The two calls only a Mac's page makes (renderer.js: the look the page has now; updates-ui.js: the download page).
    setTheme: opts.setTheme === true || (opts.setTheme !== false && opts.platform === "darwin") ? async (mode) => { log.themeSets.push(mode); return { ok: true }; } : undefined,
    openUpdatePage: opts.openUpdatePage === true ? async () => { log.updatePageOpens++; return { ok: true }; } : undefined,
    setFileAccess: async (patch) => { Object.assign(tools, patch); return clone(tools); },
    addFileRoot: async () => ({ added: false, state: clone(tools) }),
    removeFileRoot: async () => clone(tools),
    checkTool: async (req) => {
      log.checkTool.push(clone(req));
      const answer = () => clone(opts.check ? opts.check(clone(req)) : defaultCheck(req));
      if (opts.holdChecks) return new Promise((resolve) => pendingChecks.set(req.runId, { req: clone(req), resolve, answer }));
      return answer();
    },
    runTool: (req) => {
      log.runTool.push(clone(req));
      if (opts.autoRun) return Promise.resolve(clone(opts.autoRun(clone(req))));
      return new Promise((resolve) => pendingRuns.set(req.runId, resolve));
    },
    // As in the main process: a stopped run answers with what it has; a stopped check
    // answers that it was stopped.
    cancelTool: async (runId) => {
      log.cancelTool.push(runId);
      const r = pendingRuns.get(runId);
      if (r) { pendingRuns.delete(runId); r({ ok: false, text: "Stopped by the user.", summary: "Stopped", stopped: true }); }
      const c = pendingChecks.get(runId);
      if (c) { pendingChecks.delete(runId); c.resolve({ ok: false, error: "Stopped by the user." }); }
    },
  };

  // STORAGE: opts.disk = { conversations, presets } (texts, or null for "no file yet") gives the
  // page an api.storage like the main process's: load returns that, save records each write in
  // log.saves and keeps it, as the file would. Without opts.disk the page keeps its chats in
  // localStorage, as when there is no api.storage.
  const listeners = {};
  let diskFiles = null;
  log.saves = [];
  log.syncSaves = [];
  log.storageCalls = [];
  const disk = opts.disk ? { conversations: null, presets: null, notice: "", ...clone(opts.disk) } : null;
  if (disk) {
    const files = { conversations: disk.conversations, presets: disk.presets };
    const backups = clone(opts.backups || []);
    diskFiles = files;
    api.storage = {
      // unreadable: the keys of a file that is there but could not be read, as store.js load() names them (opts.disk.unreadable).
      load: () => ({ dir: "C:\\data\\chats", backups: "C:\\data\\chat-backups", notice: disk.notice, unreadable: clone(disk.unreadable || []), ...files }),
      save: async (key, text) => {
        log.saves.push({ key, text });
        if (opts.saveFails) return { ok: false, error: opts.saveFails };
        files[key] = text;
        return { ok: true };
      },
      saveSync: (key, text) => { log.syncSaves.push({ key, text }); files[key] = text; return { ok: true }; },
      backups: async () => clone(backups),
      readBackup: async (name) => {
        log.storageCalls.push(["readBackup", name]);
        const b = (opts.backupTexts || {})[name];
        return b === undefined ? { ok: false, error: "No such backup." } : { ok: true, text: b };
      },
      openFolder: async () => { log.storageCalls.push(["openFolder"]); return { ok: true }; },
      exportAll: async (text) => { log.storageCalls.push(["exportAll", text]); return { saved: true, path: "C:\\x\\all.json" }; },
      pickImport: async () => { log.storageCalls.push(["pickImport"]); return clone(opts.pick || { picked: false }); },
    };
  }

  // opts.fileBackups / opts.attachmentFiles: what Settings > Your chats lists for the files the
  // tools replaced and the attached Office files; restoreResult / removeResult are the answers.
  if (opts.fileBackups || opts.attachmentFiles) {
    api.fileBackups = {
      list: async () => clone(opts.fileBackups || []),
      restore: async (id) => { log.storageCalls.push(["restore", id]); return clone(opts.restoreResult || { ok: true, restored: "C:\\notes\\a.txt", previous: "C:\\backups\\x" }); },
      show: async (id) => { log.storageCalls.push(["show", id]); return { ok: true }; },
    };
    api.attachments = {
      list: async () => clone(opts.attachmentFiles || []),
      remove: async (names) => { log.storageCalls.push(["remove", names]); return clone(opts.removeResult || { ok: true, deleted: names.length, freed: 1500000 }); },
    };
  }

  const sandbox = {
    document: doc,
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
    localStorage: storage,
    navigator: { clipboard: { writeText: async () => {} } },
    console: { log: () => {}, warn: () => {}, error: (...a) => log.errors.push(a.join(" ")) },
    setTimeout, clearTimeout, clearInterval, URL,
    // A turn left running at the end of a test must not keep Node alive.
    setInterval: (fn, ms) => { const t = setInterval(fn, ms); if (t.unref) t.unref(); return t; },
    requestAnimationFrame: (fn) => setImmediate(fn),
    MutationObserver: class { constructor(cb) { observers.push(cb); } observe() {} disconnect() {} },
    Notification: class {
      constructor(title, o) { log.notifications.push(o && o.body); }
      static get permission() { return "granted"; }
      static requestPermission() { return Promise.resolve("granted"); }
    },
    FileReader: class {},
    Image: class {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    confirm: (text) => { log.confirms.push(text); return true; },
    api,
  };
  sandbox.window = sandbox;
  // The page of a given system: platform.js comes first, as in index.html, and reads api.platform when it loads.
  const files = ["mathml.js", "diagram.js", "markdown.js", "highlight.js", "dataio.js", "speed.js", "renderer.js", "fileaccess.js", "remote-bridge.js", "contextmeter.js", "data-ui.js", "sampling-ui.js", "launchers-ui.js", "indicator-ui.js", "hotkey-ui.js", "remote-ui.js", "projects-ui.js", "compare-ui.js", "findbar.js", "htmlexport.js"];
  if (typeof opts.platform === "string" && opts.platform) {
    api.platform = opts.platform;
    sandbox.navigator = Object.assign({}, sandbox.navigator, NAVIGATORS[opts.platform] || NAVIGATORS.linux);
    files.unshift("platform.js");
  }
  vm.createContext(sandbox);
  for (const f of files) {
    vm.runInContext(fs.readFileSync(path.join(APP, f), "utf8"), sandbox, { filename: f });
  }
  const run = (code) => vm.runInContext(code, sandbox);
  await settle();

  const h = {
    doc, log, cbs, run, pendingRuns, pendingChecks, settle, sleep, mutate: () => observers.forEach((cb) => cb([])),
    // STORAGE: what the files would hold now (opts.disk), and the handlers the page set on the window.
    files: () => diskFiles,
    fireWindow: (type) => (listeners[type] || []).forEach((fn) => fn({})),
    generating: () => run("generating"),
    conv: () => clone(run("currentConv()")),
    lastStart: () => log.startChat[log.startChat.length - 1],
    // The user sends a message.
    send: async (text) => {
      doc.getElementById("input").value = text;
      doc.getElementById("sendBtn").click();
      await settle();
    },
    // The server streams text, then ends the reply, with tool calls or without.
    token: (text) => cbs.token({ id: run("streamId"), text }),
    // TOKENS: extra fields on the done (e.g. { usage: { prompt, completion } }), as the
    // main process sends them.
    done: async (toolCalls, extra) => {
      cbs.done(clone(Object.assign({ id: run("streamId") }, toolCalls ? { toolCalls } : {}, extra)));
      await settle();
    },
    cards: () => doc.querySelectorAll(".fa-card"),
    cardText: (which = 0) => {
      const c = doc.querySelectorAll(".fa-card")[which];
      return c ? c.textContent : null;
    },
    buttons: (which = 0) => {
      const c = doc.querySelectorAll(".fa-card")[which];
      return c ? c.querySelectorAll("button").map((b) => b.textContent) : [];
    },
    // Clicks a card button once it is enabled (a new card waits ASK_DELAY_MS).
    choose: async (label, which = 0) => {
      for (let i = 0; i < 60; i++) {
        const c = doc.querySelectorAll(".fa-card")[which];
        const b = c && c.querySelectorAll("button").find((x) => x.textContent === label);
        if (!b) throw new Error("no button " + label + " on card " + which + ": " + JSON.stringify(h.buttons(which)));
        if (!b.disabled) {
          b.click();
          await settle();
          return;
        }
        await sleep(50);
      }
      throw new Error("the button " + label + " stayed disabled");
    },
    // The click a user makes the moment the card appears.
    clickNow: async (label, which = 0) => {
      const c = doc.querySelectorAll(".fa-card")[which];
      const b = c.querySelectorAll("button").find((x) => x.textContent === label);
      b.click();
      await settle();
    },
    stop: async () => {
      doc.getElementById("stopBtn").click();
      await settle();
    },
    // Esc pressed with nothing focused, or in the element `on` (the key goes up from there to
    // the document, as in the browser).
    escape: async (on, extra) => {
      (on || doc).dispatchEvent(makeEvent("keydown", Object.assign({ key: "Escape" }, extra)));
      await settle();
    },
    // The main process finishes the run that is waiting.
    finishRun: async (res) => {
      const [id, r] = [...pendingRuns.entries()][0];
      pendingRuns.delete(id);
      r(clone(res));
      await settle();
    },
    // The main process answers the check that is waiting (holdChecks), with res or what
    // opts.check or defaultCheck say.
    finishCheck: async (res) => {
      const [id, c] = [...pendingChecks.entries()][0];
      pendingChecks.delete(id);
      c.resolve(res === undefined ? c.answer() : clone(res));
      await settle();
    },
    waitFor: async (fn, what, ms = 3000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (fn()) return;
        await sleep(20);
      }
      throw new Error("timed out waiting for " + what);
    },
  };
  return h;
}

module.exports = { load, settle, clone, defaultCheck };
