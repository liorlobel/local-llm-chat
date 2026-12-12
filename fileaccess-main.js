"use strict";
// Main-process side of the model's tools. The tools themselves are in filetools.js (read
// files), writetools.js (write files), webtools.js (fetch web pages) and shelltools.js (run
// commands).
//  - Settings, kept in file-access.json in the app's userData folder: file access on or off,
//    the folders (each read-only or writable), fetching on or off, commands on or off, for
//    each kind whether to ask before each use, and the most rounds of tool calls in one turn. A folder can be added only through the native
//    folder picker opened here, so the page cannot add one by itself, and the tools always get
//    the folders from this file, never from the page.
//  - A call is first checked (tools:check): what the approval card shows, or the error the
//    model gets without the user being asked. Then it runs (tools:run). File and web tools run
//    in a worker thread with a time limit and can be stopped; commands run in a child process
//    started here, whose whole process tree is killed on Stop or at its time limit. A run that
//    was asked about runs only as its card said: a command only in the folder the card showed,
//    a write only on the file the card showed (writetools.js checks that), a read only on the
//    file or folders the card showed (runRead).
//  - A write is not stopped half way: once it starts changing the disk (its commit), Stop and
//    the time limit let it finish, and the answer says what really happened (runInWorker).
//  - stopAll() stops every check and run, for main.js when the page reloads or crashes, and
//    closeAll() before the app quits; each answers as interrupted, not as stopped by the user.
//  - Helpers for streamChat in main.js: the tool definitions for a request, collecting the
//    tool calls a reply makes, and recognising a model or server without tool support.

const { app, BrowserWindow, dialog, ipcMain, shell: appShell } = require("electron");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Worker } = require("worker_threads");
const ft = require("./filetools");
const docx = require("./docx");
const { WRITE_TOOL_DEFS, WRITE_TOOL_NAMES } = require("./writetools");
// The page script's pure helpers (it loads under Node and in this process without a window):
// the limit on tool rounds in a turn is one rule for both ends.
const { roundsOf, cleanRounds } = require("./fileaccess");

// Loaded when first needed: most sessions never fetch or run a command.
const web = () => require("./webtools");
const library = () => require("./librarytools");
const shell = () => require("./shelltools");

// The sentences about what a command touches, for its approval card (shellrisk.js; macOS only).
// Advice never stops a card: a module that cannot be loaded, or fails, gives no lines.
function shellRisks(command) {
  if (process.platform !== "darwin") return [];
  try {
    const m = require("./shellrisk");
    const lines = typeof m.describeRisks === "function" ? m.describeRisks(command, process.platform) : [];
    return Array.isArray(lines) ? lines.filter((x) => typeof x === "string" && x) : [];
  } catch (e) {
    return [];
  }
}

const TIMEOUT_MS = 30000;        // a file tool still running then is stopped (find and search stop themselves at 20 s)
const WEB_TIMEOUT_MS = 20000;    // fetch_url's own deadline; its worker gets a little longer
const CHECK_TIMEOUT_MS = 10000;  // the look-ahead for the approval card
const MAX_RESULT_CHARS = 40000;  // a result is cut here, whatever the tool sent
const TAIL_CHARS = 2000;         // ...keeping its end: the tools put their notes there
const NEAR_BREAK = 1000;         // a cut moves to a line break this close to it
const BACKUP_DAYS = 30;          // copies of replaced or edited files are kept this long
const STOP_ALL_MS = 5000;        // stopAll() waits at most this long for the runs to end
const FOLDER_WAIT_MS = 2000;     // a chosen folder that has not answered by then (an offline share) is passed over
const COMMIT_LIMIT_MS = 120000;  // a write that has started changing the disk is waited for this long at most
const EXIT_WAIT_MS = 2000;       // a write ended before that is answered once its thread has exited, or after this
const LIBRARY_TIMEOUT_MS = 120000; // a library search that has not answered by then is stopped
const TIMED_OUT = "Timed out";   // the summary of a check or run ended at its time limit (runRead looks for it)

// The paragraph the page adds to the system prompt while tools are on starts with this line
// (fileaccess.js); stripToolHistory removes it for a request sent without tools.
const NOTE_MARK = "[Tools]";

// Which setting each tool belongs to.
function kindOf(name) {
  if (ft.TOOL_NAMES.includes(name)) return "read";
  if (WRITE_TOOL_NAMES.includes(name)) return "write";
  if (name === "fetch_url") return "web";
  if (library().LIBRARY_TOOL_NAMES.includes(name)) return "library";
  if (name === "run_command") return "shell";
  return null;
}

// ---------- settings ----------

const configPath = () => path.join(app.getPath("userData"), "file-access.json");
const backupDir = () => path.join(app.getPath("userData"), "backups");

// A folder written the way another system writes it: a Windows drive letter or share. A settings file
// can come to a Mac that way (a copy of a backup, a migration); load() keeps these for the file, and the
// tools never use them (they are not absolute here, so absStrings and prepareContext leave them out).
const FOREIGN_ROOT = /^(?:[a-z]:[\\/]|\\\\)/i;

// The settings, with defaults for what is missing. A file that is not there (the first run) gives
// the defaults. So does a file that could not be used, and then the result says why in c.unreadable
// (not listed in what it holds): "io" when it could not be read (a scanner holds it: it may be
// fine a moment later), "damaged" when what was read is not settings. save() never writes over
// such a file as if it were nothing: the folder list and the "Can write" marks are in it.
function load() {
  const c = { enabled: false, auto: false, ask: true, roots: [], writable: [], askWrite: true, web: false, askWeb: true, shell: false, askShell: true, library: false, maxRounds: cleanRounds() };
  let raw = null;
  let unreadable = null;
  try {
    raw = JSON.parse(fs.readFileSync(configPath(), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) unreadable = "damaged";
  } catch (e) {
    if (e && e.code === "ENOENT") { /* first run */ } else unreadable = e instanceof SyntaxError ? "damaged" : "io";
  }
  if (unreadable) Object.defineProperty(c, "unreadable", { value: unreadable });
  if (raw && typeof raw === "object") {
    for (const k of ["enabled", "auto", "ask", "askWrite", "web", "askWeb", "shell", "askShell", "library"]) {
      if (typeof raw[k] === "boolean") c[k] = raw[k];
    }
    c.maxRounds = cleanRounds(raw.maxRounds);
    if (Array.isArray(raw.roots)) {
      for (const r of raw.roots) {
        if (typeof r === "string" && path.isAbsolute(r) && !c.roots.includes(r)) c.roots.push(r);
      }
    }
    // Only folders in the list can be writable, and they are kept in the list's order (the
    // order the model is shown them in), whatever order their boxes were ticked in.
    if (Array.isArray(raw.writable)) c.writable = c.roots.filter((r) => raw.writable.includes(r));
    if (process.platform === "darwin") {
      // On a Mac: the folders of another computer stay in the file (saving must not delete what the
      // user chose on Windows), apart from the folders that are used; and the folder of the Zotero
      // library, when the file names one (there is no box for it in Settings).
      c.foreign = [];
      c.foreignWritable = [];
      if (Array.isArray(raw.roots)) {
        for (const r of raw.roots) {
          if (typeof r === "string" && FOREIGN_ROOT.test(r) && !c.foreign.includes(r)) c.foreign.push(r);
        }
      }
      // (A drive-letter path is absolute only to a Windows path module: on a Mac it is not a folder here.)
      c.roots = c.roots.filter((r) => !c.foreign.includes(r));
      c.writable = c.writable.filter((r) => !c.foreign.includes(r));
      if (Array.isArray(raw.writable)) c.foreignWritable = c.foreign.filter((r) => raw.writable.includes(r));
      if (typeof raw.libraryDir === "string" && raw.libraryDir.startsWith("/")) c.libraryDir = raw.libraryDir;
    }
  }
  return c;
}

function save(c) {
  const file = configPath();
  if (c.unreadable === "io") {
    throw new Error("The settings file could not be read just now (another program may hold it), so this setting was not saved: " +
      "saving would have replaced the folder list in it. Try again in a moment.");
  }
  if (c.unreadable === "damaged") {
    // Kept next to it, so that the folders in it can be found again.
    try {
      fs.renameSync(file, file + ".bad");
    } catch (e) {
      if (!e || e.code !== "ENOENT") throw new Error("The settings file is damaged and could not be set aside (" + (e && e.code) + "), so this setting was not saved.");
    }
  }
  const tmp = file + ".tmp";
  const keep = {
    enabled: c.enabled, auto: c.auto, ask: c.ask, roots: c.roots, writable: c.writable.filter((r) => c.roots.includes(r)),
    askWrite: c.askWrite, web: c.web, askWeb: c.askWeb, shell: c.shell, askShell: c.askShell, library: c.library,
    maxRounds: c.maxRounds,
  };
  if (c.foreign && c.foreign.length) {
    keep.roots = c.roots.concat(c.foreign);
    keep.writable = keep.writable.concat((c.foreignWritable || []).filter((r) => c.foreign.includes(r)));
  }
  if (c.libraryDir) keep.libraryDir = c.libraryDir;
  // Flushed to disk before the rename, so that a power cut cannot leave the settings name on an
  // empty file (the same as store.js). On macOS the file is for its owner alone, and fsync leaves
  // the drive's own cache alone (F_FULLFSYNC would not): flushed as far as the system allows.
  const fd = process.platform === "darwin" ? fs.openSync(tmp, "w", 0o600) : fs.openSync(tmp, "w");
  try { fs.writeFileSync(fd, JSON.stringify(keep, null, 2), "utf8"); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

function shellName() {
  try {
    const st = shell();
    // On a Mac the name says which shell it is and which version (the bash there is 3.2).
    if (process.platform === "darwin" && typeof st.shellName === "function") return st.shellName(st.shellInfo(), "darwin");
    const k = st.shellInfo().kind;
    return { pwsh: "PowerShell 7", powershell: "Windows PowerShell", bash: "bash", sh: "sh" }[k] || k;
  } catch (e) {
    return process.platform === "win32" ? "PowerShell" : "sh";
  }
}

// Where the Zotero library is (librarytools.js findLibrary); on a Mac also the folder the settings
// file names, and why it may be hidden when macOS refused the look.
const findZotero = (c) => library().findLibrary(process.env, os.homedir(),
  process.platform === "darwin" && c && c.libraryDir ? { libraryDir: c.libraryDir } : {});
const zoteroHint = (c) => (process.platform === "darwin"
  ? library().libraryHint(process.env, os.homedir(), c && c.libraryDir ? { libraryDir: c.libraryDir } : {}) : "");

async function publicState(c) {
  const [there, opts] = await Promise.all([
    Promise.all(c.roots.map((p) => isFolderSoon(p))),
    c.shell ? shellOpts(c) : null,
  ]);
  // exists: true, false (missing), or null when the folder did not answer in time (an
  // offline share): Settings says which, and does not wait half a minute for it.
  // private: the name of the private folder (.ssh, gcloud...) that a chosen folder is or is inside,
  // by its name as chosen (the tools leave such a folder out of every call and say so to the model:
  // filetools.js prepareContext). Only there when it applies.
  const roots = c.roots.map((p, i) => {
    const r = { path: p, exists: there[i], writable: c.writable.includes(p) };
    const priv = ft.privateRootName(p);
    if (priv) r.private = priv;
    return r;
  });
  // A Mac: the folders another computer's settings named, shown as not on this computer.
  for (const p of c.foreign || []) roots.push({ path: p, exists: false, writable: (c.foreignWritable || []).includes(p), foreign: true });
  const state = {
    enabled: c.enabled, auto: c.auto, ask: c.ask, roots, askWrite: c.askWrite,
    web: c.web, askWeb: c.askWeb, shell: c.shell, askShell: c.askShell,
    // The Zotero library: on or off, and where it was found (null: nowhere, so it cannot be turned on).
    library: c.library, libraryDir: findZotero(c),
    // The most rounds of tool calls (replies that call tools) in one turn, 1 to 100.
    maxRounds: c.maxRounds,
    // For the system prompt and Settings: the shell, where commands start, and where the
    // copies of changed files go.
    shellName: shellName(), shellCwd: opts ? opts.defaultCwd : "", backupDir: backupDir(),
    // One sentence about the computer for the system prompt (renderer.js adds it behind the tool note);
    // empty where there is nothing to say.
    systemNote: ft.systemNote(),
  };
  if (!state.libraryDir) {
    const hint = zoteroHint(c);
    if (hint) state.libraryHint = hint;
  }
  return state;
}

// Whether p is a folder. Looked at without blocking the main process, and at most one look
// per folder at a time: on a share that does not answer, a look can take half a minute.
const looking = new Map(); // folder -> the look under way
const lookingSince = new Map(); // folder -> when that look began
function isFolder(p) {
  let pending = looking.get(p);
  if (!pending) {
    pending = fs.promises.stat(p).then((s) => s.isDirectory(), () => false);
    looking.set(p, pending);
    lookingSince.set(p, Date.now());
    pending.then(() => { if (looking.get(p) === pending) { looking.delete(p); lookingSince.delete(p); } });
  }
  return pending;
}

// The chosen folders that do not answer (an offline drive or share): those whose look has not
// ended FOLDER_WAIT_MS after it began. A tool's worker is a new thread for every call, so it
// cannot remember that, and its own look at such a folder would hold one more thread of the
// process's pool (four, shared with the file system, DNS and zlib) until the system gives up,
// for every call, until they are all taken. So the look is made here, once per folder (isFolder),
// before any worker starts, and the workers get the late ones as opts.lateFolders and pass them
// over without a look: a call that comes while a look is under way waits for the rest of its
// FOLDER_WAIT_MS, never for more, and a worker never looks at a folder that has not answered.
async function lateFolders(roots) {
  const answers = await Promise.all(roots.map((p) => {
    isFolder(p); // starts the look when none is under way
    return isFolderSoon(p, Math.max(0, FOLDER_WAIT_MS - (Date.now() - lookingSince.get(p))));
  }));
  return roots.filter((p, i) => answers[i] === null);
}

// The same, but waiting at most waitMs: null when the folder has not answered by then.
function isFolderSoon(p, waitMs = FOLDER_WAIT_MS) {
  let timer = null;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, waitMs, null); });
  return Promise.race([isFolder(p), late]).finally(() => clearTimeout(timer));
}

// Folders the tools never open, whichever folders were chosen: the app's own data (which
// also holds the backups).
const denyDirs = () => [app.getPath("userData")];

// Why a folder deserves a second question before it is added, or null.
function broadReason(real) {
  if (path.resolve(real) === path.parse(real).root) return "This is a whole drive";
  if (ft.isInside(os.homedir(), real)) return "This folder holds your whole user profile";
  // A Mac's folders to be careful with: /Volumes/<disk>, /Users, /System, /Library, /Applications...
  return process.platform === "darwin" ? ft.broadReason(real, "darwin", os.homedir()) : null;
}

ipcMain.handle("tools:get", async () => publicState(load()));

ipcMain.handle("tools:set", async (_e, patch) => {
  const c = load();
  const p = patch && typeof patch === "object" ? patch : {};
  for (const k of ["enabled", "auto", "ask", "askWrite", "web", "askWeb", "shell", "askShell", "library"]) {
    if (typeof p[k] === "boolean") c[k] = p[k];
  }
  // A number is moved into the range; anything else leaves the limit as it is.
  const rounds = roundsOf(p.maxRounds);
  if (rounds !== null) c.maxRounds = rounds;
  // One folder at a time, and only a folder already in the list (chosen with the picker).
  if (p.writable && typeof p.writable === "object" && typeof p.writable.path === "string" && c.roots.includes(p.writable.path)) {
    const on = new Set(c.writable);
    if (p.writable.on === true) on.add(p.writable.path);
    else on.delete(p.writable.path);
    c.writable = c.roots.filter((r) => on.has(r)); // in the list's order (see load)
  }
  save(c);
  return publicState(c);
});

ipcMain.handle("tools:add-root", async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  // On a Mac the picker can make a folder, says in its message what the folder is for (a Mac's open
  // panel shows the message, not the title) and starts in the home folder.
  const pick = process.platform === "darwin"
    ? { title: "Choose a folder the model may use", message: "Choose a folder the model may read", defaultPath: os.homedir(), properties: ["openDirectory", "createDirectory", "dontAddToRecent"] }
    : { title: "Choose a folder the model may use", properties: ["openDirectory", "dontAddToRecent"] };
  const res = win ? await dialog.showOpenDialog(win, pick) : await dialog.showOpenDialog(pick);
  const unchanged = async (error) => ({ added: false, error, state: await publicState(load()) });
  if (!res || res.canceled || !Array.isArray(res.filePaths) || !res.filePaths.length) return unchanged();

  // The folder is kept as picked (through a junction, a subst or a mapped drive, the user
  // and the model know it by that name); the tools take its real path as the boundary each
  // time they run. The checks here use the real path.
  const picked = path.resolve(res.filePaths[0]);
  let real;
  try {
    real = await fs.promises.realpath(picked);
    if (!(await fs.promises.stat(real)).isDirectory()) return unchanged("That is not a folder.");
  } catch (e) {
    return unchanged("That folder cannot be opened.");
  }
  const own = app.getPath("userData");
  let ownReal = own;
  try { ownReal = await fs.promises.realpath(own); } catch (e) { /* not created yet */ }
  if (ft.isInside(real, own) || ft.isInside(real, ownReal)) return unchanged("That is this app's own data folder.");
  // The tools leave such a folder out of every call (filetools.js prepareContext), so adding it
  // would only look as if it worked: the user is told here.
  const priv = ft.privateRootName(real);
  if (priv) {
    return unchanged("This folder is or is inside " + priv + ", a folder of keys or credentials, which the file tools will not use, " +
      "so it was not added.");
  }
  const realOf = async (p) => { try { return await fs.promises.realpath(p); } catch (e) { return null; } };
  const before = load();
  for (const p of before.roots) {
    const r = await realOf(p);
    if (p === picked || (r && r === real)) return unchanged("That folder is already in the list.");
  }

  const reason = broadReason(real);
  if (reason) {
    const box = {
      type: "warning",
      title: "Large folder",
      message: "Let the model read everything in " + real + "?",
      detail: reason + ". Searches there are slow, and the model could read browser data and other " +
        "private files that the built-in filter does not know about. A smaller folder is safer.",
      buttons: ["Add anyway", "Cancel"],
      defaultId: 1,
      cancelId: 1,
    };
    const answer = win ? await dialog.showMessageBox(win, box) : await dialog.showMessageBox(box);
    if (!answer || answer.response !== 0) return unchanged();
  }

  const c = load(); // again: the dialogs above took time
  const wasEmpty = c.roots.length === 0;
  if (!c.roots.includes(picked)) c.roots.push(picked);
  if (wasEmpty) c.enabled = true; // the first folder turns file access on
  save(c);
  return { added: true, state: await publicState(c) };
});

ipcMain.handle("tools:remove-root", async (_e, target) => {
  const c = load();
  c.roots = c.roots.filter((p) => p !== String(target));
  c.writable = c.writable.filter((p) => p !== String(target));
  if (c.foreign) {
    c.foreign = c.foreign.filter((p) => p !== String(target));
    c.foreignWritable = (c.foreignWritable || []).filter((p) => p !== String(target));
  }
  save(c);
  return publicState(c);
});

// ---------- running a tool ----------

// Every check and run under way, as { id, stop, ended }: id is the run id the page gave it
// (null when it gave none), stop(why) ends it (a worker at once, a command with its process
// tree, a write that has started changing the disk not at all: see runInWorker), and ended
// settles once it is over. tools:cancel stops those with the page's id (the user's Stop);
// stopAll() stops them all, with why BY_APP.
const running = new Set();
const BY_APP = "app";

// True once the app is quitting (closeAll).
let closing = false;

// The answer for a check or run that stopAll() ended, and for one asked for while the app
// quits: the page that asked is going away. It is not the user's Stop. The page gives a call
// that a reload or a crash left without an answer the same text (INTERRUPTED in fileaccess.js).
const INTERRUPTED_TEXT = "Interrupted: the app was closed or reloaded while this was running or waiting. " +
  "It may have run partly or fully; check before trying it again.";
const endedByApp = () => ({ ok: false, text: INTERRUPTED_TEXT, summary: "Interrupted", interrupted: true });

function track(id, stop, ended) {
  const entry = { id: typeof id === "string" && id ? id : null, stop, ended };
  running.add(entry);
  const forget = () => running.delete(entry);
  ended.then(forget, forget);
  return entry;
}

// Whether any check or run is under way.
function anyRunning() {
  return running.size > 0;
}

// Restores under way (Settings > Replaced files > Restore). A restore is registered as a run, so
// that quitting and updating wait for it, and a write that would start meanwhile is refused:
// the restore takes a backup of the file as it is, copies the old version beside it and renames
// that over it, and a write in between would be lost with no backup that holds it.
let restoring = 0;
const FILE_BEING_RESTORED = "Error: the user is putting back an earlier version of a file right now, so nothing was written. " +
  "Try again in a moment.";

// Stops every check and run: the page that started them is gone (reloaded or crashed), or
// the app is quitting. Each one answers as interrupted (endedByApp), not as stopped by the
// user. A write that has started changing the disk is not stopped but left to finish, with
// its real result (see runInWorker). Settles once all of them have ended, or after limitMs at
// the latest.
function stopAll(limitMs = STOP_ALL_MS) {
  const all = [...running];
  if (!all.length) return Promise.resolve();
  for (const entry of all) {
    try { entry.stop(BY_APP); } catch (e) { /* it ends at its own time limit */ }
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, limitMs);
    Promise.all(all.map((entry) => entry.ended.catch(() => {}))).then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

// stopAll() when the app quits, for good: from now on a check or run is not started but
// answered as interrupted, and every answer says the app is closing (closing: true), so that
// the page starts no more calls and no new request to the model.
function closeAll(limitMs = STOP_ALL_MS) {
  closing = true;
  return stopAll(limitMs);
}

const workerFile = () => path.join(__dirname, "filetools-worker.js");

const wellFormed = (s) => (typeof s.toWellFormed === "function" ? s.toWellFormed() : s);

const isHigh = (c) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c) => c >= 0xdc00 && c <= 0xdfff;

// Text cut to at most limit characters by taking out its middle: the start and at least the
// last tailChars characters stay, because the tools put their notes at the end (what was not
// searched, where a list stopped). A line in between says how much was cut. Each cut moves to
// a line break when there is one within NEAR_BREAK characters, and never splits a surrogate
// pair. The end's cut moves back, never forward, so the end kept is never shorter than
// tailChars: the page cuts a long result again and keeps the same length of end, so its cut
// falls inside this end and takes this line out with the rest (the page's own line then
// counts both cuts), instead of leaving it next to the page's line.
function cutMiddle(text, limit, tailChars = TAIL_CHARS) {
  if (text.length <= limit) return text;
  const mark = (n) => "\n[... " + n + " characters cut here ...]\n";
  // Room for the start and the end. The count in the line is never longer than the text's length.
  const room = limit - mark(text.length).length;
  let tail = text.length - tailChars;
  const br2 = text.lastIndexOf("\n", tail - 1);
  if (br2 >= 0 && tail - (br2 + 1) <= NEAR_BREAK && text.length - (br2 + 1) <= room) tail = br2 + 1; // the end starts with a whole line
  else if (isLow(text.charCodeAt(tail))) tail += text.length - tail < room ? -1 : 1;
  let head = Math.max(0, room - (text.length - tail));
  const br = text.lastIndexOf("\n", head);
  if (br >= 0 && head - br <= NEAR_BREAK) head = br; // the start ends where that line ends
  else if (head > 0 && isHigh(text.charCodeAt(head - 1))) head--;
  return text.slice(0, head) + mark(tail - head) + text.slice(tail);
}

function cleanResult(r) {
  const o = r && typeof r === "object" ? r : {};
  const text = typeof o.text === "string" ? cutMiddle(o.text, MAX_RESULT_CHARS) : "Error: the tool returned nothing.";
  const out = {
    ok: o.ok === true,
    text: wellFormed(text),
    summary: typeof o.summary === "string" ? wellFormed(ft.cutAt(o.summary, 300)) : "",
    stopped: o.stopped === true,
  };
  if (o.interrupted === true) out.interrupted = true; // stopAll() ended it (endedByApp)
  return out;
}

// On a Mac the first look into Desktop, Documents, Downloads, iCloud Drive or an external disk makes macOS
// ask the user for permission, on the Mac itself, behind this window: the card says so. Added here, in the
// main process, to the card the tool made (ft.tccWarning has the rule); nothing off macOS.
function addMacWarning(card) {
  if (process.platform !== "darwin") return;
  const where = [card.path, card.cwd].concat(Array.isArray(card.folders) ? card.folders : []);
  for (const p of where) {
    const w = typeof p === "string" && p ? ft.tccWarning(p, "darwin", os.homedir()) : null;
    if (w) {
      card.warnings = (Array.isArray(card.warnings) ? card.warnings : []).concat(w);
      return;
    }
  }
}

// A check's answer: the result fields, and the card and file state when it passed.
function cleanCheck(r) {
  const out = cleanResult(r);
  if (out.ok && r.card && typeof r.card === "object") {
    out.card = r.card;
    addMacWarning(out.card);
  }
  if (out.ok && r.expect && typeof r.expect === "object") out.expect = r.expect;
  return out;
}

// The answer for an error thrown by a tool. A ShellError or a web ToolError carries a short
// summary of its own; otherwise the message is the summary too.
function fromError(e) {
  const message = String((e && e.message) || e);
  const summary = e && typeof e.summary === "string" && e.summary ? e.summary : message;
  return { ok: false, text: "Error: " + message, summary };
}

// The answer for a write that ended after it had started changing the disk, without a result.
function interrupted(target, why) {
  return {
    ok: false,
    text: "Error: The write was interrupted after it started" + (why ? " (" + why + ")" : "") + "; " +
      (target || "the file") + " may be incomplete. Check it before using it.",
    summary: "Interrupted",
  };
}

const LATE_STOP = "Stop came after the write had started, so it was finished.";

// A tool in a worker thread. A call on the chosen folders (opts.roots) first finds out which of
// them do not answer (lateFolders), so that its worker never has a look of its own at one; the
// worker starts with those as opts.lateFolders. Stop and stopAll() end the call at once while it
// waits for that, as they would a worker (nothing has started, so nothing was written). Never
// rejects.
function runInWorker(runId, name, args, opts, timeoutMs = TIMEOUT_MS, commitLimitMs = COMMIT_LIMIT_MS) {
  if (!opts || !Array.isArray(opts.roots) || !opts.roots.length) return startWorker(runId, name, args, opts, timeoutMs, commitLimitMs);
  let stoppedBy = ""; // "user" (Stop) or BY_APP (stopAll), once it is stopped
  let wake = () => {};
  const woken = new Promise((resolve) => { wake = resolve; });
  const ended = (async () => {
    const late = await Promise.race([lateFolders(opts.roots).catch(() => []), woken]);
    if (stoppedBy === BY_APP) return endedByApp();
    if (stoppedBy) {
      const writes = WRITE_TOOL_NAMES.includes(name) && opts.mode !== "check";
      return { ok: false, text: writes ? "Stopped by the user. Nothing was written." : "Stopped by the user.", summary: "Stopped", stopped: true };
    }
    return startWorker(runId, name, args, Object.assign({}, opts, { lateFolders: late }), timeoutMs, commitLimitMs);
  })();
  // Once the worker runs, its own entry (startWorker) stops it; this one only ends the wait.
  track(runId, (why) => { if (!stoppedBy) stoppedBy = why === BY_APP ? BY_APP : "user"; wake(); }, ended);
  return ended;
}

// Never rejects: every way a run can end is a result. Registered in running (see there).
//
// A write (write_file or edit_file, run mode) posts { type: "commit", path } just before it
// first changes the disk (writetools.js, through filetools-worker.js); any other message is the
// result. Until the commit, Stop and the time limit end the worker. After it they do not, since
// that could leave a cut-off file or a stray temporary file behind: Stop is only noted, and the
// result is waited for, up to commitLimitMs from the commit; only then is the worker ended, and
// the answer says the file may be incomplete.
// Two things keep a commit that is on its way from being missed. Stop and the time limit end a
// write only after the messages its thread has sent by then have been handled (endSoon): when
// the main process was busy as the write began, its commit is waiting, and the write is then
// finished rather than cut off. And a write that is ended is answered once its thread has
// exited (or after EXIT_WAIT_MS): Node still delivers what the thread posted until then, so a
// commit sent at the last moment still counts, and the answer says the file may be incomplete.
function startWorker(runId, name, args, opts, timeoutMs, commitLimitMs) {
  const writes = WRITE_TOOL_NAMES.includes(name) && !(opts && opts.mode === "check");
  let stop = () => {};
  const ended = new Promise((resolve) => {
    let worker = null;
    let timer = null;
    let settled = false;
    let committed = false;
    let target = "";     // the file the write said it was about to change
    let stopAsked = false; // Stop was pressed
    let stopLate = false; // ...after the commit, or while it was on its way
    let deciding = false; // a write is about to be ended (endSoon)
    let endedBy = "";    // "stop", "time" or BY_APP: a write ended before its commit, whose thread is exiting...
    let ending = null;   // ...and its answer so far

    const answer = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r && typeof r === "object" ? r : {});
    };
    const finish = (r) => {
      if (worker) worker.terminate().catch(() => {});
      answer(r);
    };
    // Before the commit: ends the worker (a write: see above).
    const end = (why, r) => {
      if (settled || ending) return;
      if (!writes || !worker) {
        finish(r);
        return;
      }
      endedBy = why;
      ending = r;
      clearTimeout(timer);
      timer = setTimeout(() => answer(ending), EXIT_WAIT_MS);
      worker.terminate().catch(() => {});
    };
    // Stop or the time limit, before the commit. A write is ended two turns of the event loop
    // later (the first can come before the messages that are waiting), unless its commit has
    // come by then.
    const endSoon = (why, r) => {
      if (!writes || !worker) {
        end(why, r);
        return;
      }
      if (deciding) return;
      deciding = true;
      setImmediate(() => setImmediate(() => {
        if (!settled && !committed) end(why, r);
      }));
    };
    // The user's Stop, or stopAll() (why is BY_APP). After the commit neither ends the write,
    // and only the user's Stop is mentioned in the answer.
    stop = (why) => {
      if (settled) return;
      const byApp = why === BY_APP;
      if (committed) {
        if (!byApp) stopLate = true;
        return;
      }
      if (byApp) {
        endSoon(BY_APP, endedByApp());
        return;
      }
      stopAsked = true;
      endSoon("stop", { ok: false, text: writes ? "Stopped by the user. Nothing was written." : "Stopped by the user.", summary: "Stopped", stopped: true });
    };
    try {
      worker = new Worker(workerFile(), {
        workerData: { name, args, opts },
        resourceLimits: { maxOldGenerationSizeMb: 1024 },
      });
    } catch (e) {
      answer({ ok: false, text: "Error: the tool could not start (" + e.message + ").", summary: "Failed" });
      return;
    }
    // A library call makes a private copy of the Zotero database that only its own end removes;
    // a thread that is stopped half way cannot, so once it has exited the copy is swept here.
    // The number is noted now: worker.threadId is -1 after the exit.
    const libraryThread = kindOf(name) === "library" ? worker.threadId : -1;
    timer = setTimeout(() => endSoon("time", {
      ok: false,
      text: "Error: the tool took longer than " + timeoutMs / 1000 + " seconds and was stopped. " +
        (writes ? "Nothing was written." : "Try a smaller folder or a simpler pattern."),
      summary: TIMED_OUT,
    }), timeoutMs);
    worker.on("message", (m) => {
      if (settled) return;
      if (m && typeof m === "object" && m.type === "commit") {
        if (!writes || committed) return; // only a write in run mode commits, and once
        committed = true;
        target = typeof m.path === "string" ? m.path : "";
        if (ending) {
          // It had started to write when it was ended. Not marked stopped, also after a Stop:
          // the page shows a stopped step as one that did nothing, and this file may be
          // incomplete.
          ending = interrupted(target);
          return;
        }
        // From now on the worker is not ended, except at the hard limit. A Stop that came while
        // this was on its way counts as a Stop after the commit.
        if (stopAsked) stopLate = true;
        clearTimeout(timer);
        timer = setTimeout(() => finish(interrupted(target, "it did not finish within " + commitLimitMs / 1000 + " seconds")), commitLimitMs);
        return;
      }
      // The result: the real one, also when Stop came after the write had started.
      let r = m && typeof m === "object" ? m : {};
      if ((stopLate || endedBy === "stop") && r.ok === true) {
        r = Object.assign({}, r, { text: String(r.text || "") + "\n" + LATE_STOP, stopped: false });
      }
      finish(r);
    });
    worker.on("error", (e) => {
      if (settled || ending) return; // a thread being ended answers when it has exited
      const why = String((e && e.message) || e);
      finish(committed ? interrupted(target, why) : { ok: false, text: "Error: " + why, summary: "Failed" });
    });
    worker.on("exit", (code) => {
      // Before the answer is looked at: a library call ended by Stop or the time limit has
      // answered already, and it is then that its copy is left behind. Nothing else of the
      // thread's is touched, and nothing of a thread that is still running (the id is its own).
      if (libraryThread > 0) {
        try { library().sweepCopies({ thread: libraryThread }); } catch (e) { /* swept by the next call */ }
      }
      if (settled) return;
      if (ending) {
        answer(ending);
        return;
      }
      answer(committed ? interrupted(target, "the tool stopped unexpectedly, exit code " + code) :
        { ok: false, text: "Error: the tool stopped unexpectedly (exit code " + code + ").", summary: "Failed" });
    });
  });
  track(runId, (why) => stop(why), ended);
  return ended;
}

// A command in a child process. Never rejects. With expect.cwd (the folder its approval card
// showed), it runs only if it would still start in that folder.
function runShell(runId, args, c, expect) {
  let stoppedBy = ""; // "user" (Stop) or BY_APP (stopAll), once it is stopped
  let handle = null;
  const notRun = () => (stoppedBy === BY_APP ? endedByApp() : { ok: false, text: "Stopped by the user before this ran.", summary: "Stopped", stopped: true });
  const ended = (async () => {
    try {
      const opts = await shellOpts(c);
      if (stoppedBy) return notRun();
      const moved = await folderMoved(args, opts, expect);
      if (moved) return moved;
      if (stoppedBy) return notRun(); // stopped while the folder was looked at
      handle = shell().runCommand(args, opts);
      const res = await handle.promise;
      return stoppedBy === BY_APP && res && res.stopped === true ? endedByApp() : res;
    } catch (e) {
      return fromError(e);
    }
  })();
  track(runId, (why) => {
    if (!stoppedBy) stoppedBy = why === BY_APP ? BY_APP : "user";
    if (handle) handle.cancel();
  }, ended);
  return ended;
}

// The answer when the folder a command would start in is not the one its card showed: the
// settings changed while the card waited, or the first chosen folder went away. Null when
// they are the same, or when there was no card (expect has no cwd).
async function folderMoved(args, opts, expect) {
  if (!expect || !Object.prototype.hasOwnProperty.call(expect, "cwd")) return null;
  let now;
  try {
    now = (await shell().checkCommand(args, opts)).cwd;
  } catch (e) {
    return null; // the run refuses it with the same message
  }
  const shown = typeof expect.cwd === "string" ? expect.cwd : "";
  if (shown && samePath(shown, now)) return null;
  return {
    ok: false,
    text: "Error: the folder changed after the user was asked (the card showed " + (shown || "no folder") +
      "; the command would now start in " + now + "), so nothing was run. Call the tool again if it is still needed.",
    summary: "Folder changed",
  };
}

// Whether two paths name the same file or folder: on Windows in any letter case, with / or \.
function samePath(a, b) {
  const x = path.resolve(a);
  const y = path.resolve(b);
  // On a Mac a name differs from itself in letter case, and in how an accent is written (a Finder name is
  // decomposed): the same folder is the same folder.
  if (process.platform === "darwin") return ft.foldCase(x, "darwin") === ft.foldCase(y, "darwin");
  return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

// A read runs only on what its approval card showed (as a write and a command do): its check
// gives an expect naming the file, or the folders it looks in when no path is given, and the
// run checks again, in check mode, and compares. Without an expect (asking is off) it just
// runs. Never rejects.
function runRead(runId, name, args, c, expect, checkMs = CHECK_TIMEOUT_MS) {
  const shown = expect ? readTarget(expect) : null;
  if (!shown) return runInWorker(runId, name, args, readOpts(c));
  let stoppedBy = ""; // "user" (Stop) or BY_APP (stopAll), once it is stopped
  const ended = (async () => {
    const again = await runInWorker(runId, name, args, Object.assign(readOpts(c), { mode: "check" }), checkMs);
    if (again.stopped === true || again.interrupted === true) return again;
    // Nothing runs when this check fails: the run would give the same error. A check that ran
    // out of time may be waiting for the folder the card showed, gone offline, which the run
    // could pass over to read the same name in another folder.
    if (again.ok !== true) {
      if (again.summary !== TIMED_OUT) return again;
      return {
        ok: false,
        text: "Error: The target could not be checked again in time (a chosen folder may be slow or offline), so it may not be " +
          "what the user was asked about. Nothing was read. Call the tool again if it is still needed.",
        summary: TIMED_OUT,
      };
    }
    const now = readTarget(again.card);
    if (!now || !sameTarget(shown, now)) {
      return {
        ok: false,
        text: "Error: The target changed after the user was asked: the card showed " + targetText(shown) + ", but the call now leads to " +
          targetText(now) + " (the folders in Settings may have changed). Nothing was read. Call the tool again if it is still needed.",
        summary: "Target changed",
      };
    }
    if (stoppedBy) return stoppedBy === BY_APP ? endedByApp() : { ok: false, text: "Stopped by the user before this ran.", summary: "Stopped", stopped: true };
    return runInWorker(runId, name, args, readOpts(c));
  })();
  // The check and the run stop themselves (same run id); this notes a Stop that comes between them.
  track(runId, (why) => { if (!stoppedBy) stoppedBy = why === BY_APP ? BY_APP : "user"; }, ended);
  return ended;
}

// What a read's card shows it reaches, from the card or from the expect the page sends back:
// { path } (a file or a folder) or { folders } (every chosen folder), or null.
function readTarget(x) {
  if (!x || typeof x !== "object") return null;
  if (typeof x.path === "string" && x.path) return { path: x.path };
  if (Array.isArray(x.folders) && x.folders.every((f) => typeof f === "string" && f)) return { folders: x.folders.slice() };
  return null;
}

function sameTarget(a, b) {
  if (a.path || b.path) return !!a.path && !!b.path && samePath(a.path, b.path);
  return a.folders.length === b.folders.length && a.folders.every((f, i) => samePath(f, b.folders[i]));
}

function targetText(t) {
  if (!t) return "nothing";
  if (t.path) return t.path;
  return t.folders.length ? "the folders " + t.folders.join(", ") : "no folder";
}

// Commands start in the first chosen folder that is there, or the home folder when Files is
// off or none is. The folders are looked at together, without blocking the main process, and
// taken in the list's order: the first one that is there decides, without waiting for the
// folders after it. One that has not answered within FOLDER_WAIT_MS (an offline share) is
// passed over.
async function shellOpts(c) {
  let first = "";
  if (c.enabled) {
    const looks = c.roots.map((p) => isFolderSoon(p));
    for (let i = 0; i < looks.length && !first; i++) {
      if ((await looks[i]) === true) first = c.roots[i];
    }
  }
  return { defaultCwd: first || os.homedir(), defaultTimeoutSec: 60, maxTimeoutSec: 600 };
}

// Whether a kind of tool is on, or the message for the model when it is not.
function offMessage(kind, c) {
  switch (kind) {
    case "read": return c.enabled && c.roots.length ? null : "file access is turned off in Settings.";
    case "write":
      if (!c.enabled || !c.roots.length) return "file access is turned off in Settings.";
      return c.writable.length ? null : "no folder is writable. The user can allow writing in a folder in Settings.";
    case "web": return c.web ? null : "fetching web pages is turned off in Settings.";
    case "library": return !c.library ? "the Zotero library is turned off in Settings." : findZotero(c) ? null : "no Zotero library was found on this computer." + (zoteroHint(c) ? " " + zoteroHint(c) : "");
    case "shell": return c.shell ? null : "running commands is turned off in Settings.";
    default: return "there is no such tool.";
  }
}

function parseArgs(raw) {
  let args = raw;
  if (typeof args === "string") { try { args = JSON.parse(args); } catch (e) { args = null; } }
  return args && typeof args === "object" && !Array.isArray(args) ? args : {};
}

// The attachments folder (where attached Office files are copied) is the one folder inside
// the app's data the read tools may open: the user put those files there to be read.
// platform: the worker thread has the same one as this process, and a test that sets another here passes it on.
function readOpts(c) { return { roots: c.roots, denyDirs: denyDirs(), allowDirs: [attachmentsDir()], platform: process.platform }; }

// The write tools get every chosen folder, in the list's order, and the ones ticked "Can
// write", in the same order: a relative path is looked up the way the read tools do it, and the
// innermost chosen folder around a file decides whether it may be written (writetools.js).
function writeOpts(c) {
  return {
    roots: c.roots.slice(),
    writable: c.roots.filter((r) => c.writable.includes(r)),
    denyDirs: denyDirs(),
    backupDir: backupDir(),
    platform: process.platform,
  };
}

// A check that Stop ended (tools:cancel with its run id).
const stoppedCheck = () => ({ ok: false, text: "Stopped by the user.", summary: "Stopped", stopped: true, error: "Stopped by the user." });

// The answer to a check or run asked for while the app quits (closeAll): nothing is started.
const whileClosing = () => Object.assign(cleanResult(endedByApp()), { closing: true });

// The approval card's look-ahead (see the top). The page sends this only when it is going to
// ask the user; the run checks everything again. With a run id of its own (req.runId), Stop
// can end a check that takes long (a big folder, a slow disk) through tools:cancel. While the
// app quits, no card is shown.
ipcMain.handle("tools:check", async (_e, req) => {
  if (closing) return whileClosing();
  const out = await checkCall(req);
  return closing ? whileClosing() : out;
});

async function checkCall(req) {
  const r = req && typeof req === "object" ? req : {};
  const name = typeof r.name === "string" ? r.name : "";
  const kind = kindOf(name);
  if (!kind) return cleanResult({ ok: false, text: "Error: there is no tool named " + JSON.stringify(name.slice(0, 60)) + ".", summary: "Unknown tool" });
  const c = load();
  const off = offMessage(kind, c);
  if (off) return cleanResult({ ok: false, text: "Error: " + off, summary: "Turned off" });
  const args = parseArgs(r.args);
  const checkId = typeof r.runId === "string" ? r.runId : "";
  if (kind === "read" || kind === "write") {
    const opts = Object.assign(kind === "read" ? readOpts(c) : writeOpts(c), { mode: "check" });
    const res = await runInWorker(checkId, name, args, opts, CHECK_TIMEOUT_MS);
    if (res.interrupted === true) return cleanResult(res);
    if (res.stopped === true) return stoppedCheck();
    // A read runs only on what this card shows (runRead).
    if (kind === "read" && res.ok === true) res.expect = readTarget(res.card);
    return cleanCheck(res);
  }
  if (kind === "library") {
    // Nothing to look ahead at: the tools only read the user's own library, which Settings turned on.
    return cleanCheck({ ok: true, text: "", summary: "", card: { tool: name } });
  }
  if (kind === "web") {
    // The address and start read the way the run reads them (webtools.js fetchArgs), so the
    // card shows what runs, and a missing address or a bad start gets the run's own error.
    // No DNS before the user says yes: a host name can carry data too.
    try {
      const { url, start } = web().fetchArgs(args);
      const u = web().checkUrl(url).url;
      return cleanCheck({ ok: true, text: "", summary: "", card: { tool: "fetch_url", url: u.href, host: u.hostname, start } });
    } catch (e) {
      return cleanResult(fromError(e));
    }
  }
  try {
    const x = await shell().checkCommand(args, await shellOpts(c));
    const card = { tool: "run_command", command: x.command, cwd: x.cwd, timeoutSec: x.timeoutSec, shell: shellName() };
    // On a Mac, a few sentences about what the command reaches (sudo, osascript, the keychain...).
    const risks = shellRisks(x.command);
    if (risks.length) card.risks = risks;
    return cleanCheck({
      ok: true, text: "", summary: "",
      card,
      // The run starts only in this folder (see folderMoved).
      expect: { cwd: x.cwd },
    });
  } catch (e) {
    return cleanResult(fromError(e));
  }
}

// A run. While the app quits nothing is started, and an answer that comes in meanwhile (a
// write that had started, which is left to finish) says so (closing), so that the page goes no
// further.
ipcMain.handle("tools:run", async (_e, req) => {
  if (closing) return whileClosing();
  const out = await runCall(req);
  if (closing) out.closing = true;
  return out;
});

async function runCall(req) {
  const r = req && typeof req === "object" ? req : {};
  const name = typeof r.name === "string" ? r.name : "";
  const kind = kindOf(name);
  if (!kind) {
    return { ok: false, text: "Error: there is no tool named " + JSON.stringify(name.slice(0, 60)) + ".", summary: "Unknown tool", stopped: false };
  }
  const c = load();
  const off = offMessage(kind, c);
  if (off) return { ok: false, text: "Error: " + off, summary: "Turned off", stopped: false };
  const args = parseArgs(r.args);
  const runId = String(r.runId || "");
  const expect = r.expect && typeof r.expect === "object" && !Array.isArray(r.expect) ? r.expect : null;
  if (kind === "read") return cleanResult(await runRead(runId, name, args, c, expect));
  if (kind === "write") {
    if (restoring) return { ok: false, text: FILE_BEING_RESTORED, summary: "Busy", stopped: false };
    pruneBackups();
    return cleanResult(await runInWorker(runId, name, args, Object.assign(writeOpts(c), { mode: "run", expect })));
  }
  if (kind === "web") {
    return cleanResult(await runInWorker(runId, name, args, { timeoutMs: WEB_TIMEOUT_MS }, WEB_TIMEOUT_MS + 10000));
  }
  if (kind === "library") {
    // Copying a big database the first time (and after Zotero changes it) takes a while.
    return cleanResult(await runInWorker(runId, name, args, { libraryDir: findZotero(c) }, LIBRARY_TIMEOUT_MS));
  }
  return cleanResult(await runShell(runId, args, c, expect));
}

ipcMain.handle("tools:cancel", (_e, runId) => {
  const id = typeof runId === "string" ? runId : String(runId || "");
  if (!id) return;
  for (const entry of [...running]) {
    if (entry.id === id) entry.stop();
  }
});

// ---------- attaching a file ----------

// An Office file (Word, Excel, PowerPoint) is not an image attachment: the page copies it into
// the app's attachments folder and hands the model its path, so the read tools can open it.
// The copy is made here, never in the page: the page cannot name where it goes, and the file
// is checked as what it is (a ZIP of XML parts, not a renamed image or program).
const IMPORT_MAX_BYTES = 200 << 20;
const IMPORT_EXTENSIONS = new Set(["docx", "xlsx", "pptx", "docm", "xlsm", "pptm", "pdf"]);
const attachmentsDir = () => path.join(app.getPath("userData"), "attachments");

// The name the copy gets: a safe version of the file's own name, with its extension.
// Returns null when the name is not an Office file at all. Separators of either kind are
// cut off, so a name that carries a path keeps only its last name on every platform (the
// name is split at the separators, whatever characters are around them: a newline in it
// hides nothing). The name is at most IMPORT_NAME_MAX characters, and it is the stem that is
// shortened, so a long name keeps the extension that says what the file is.
const IMPORT_NAME_MAX = 120;

// On a Mac a source is refused when it is already one of the attached files (a copy of a copy would pile up
// in the folder, and the page would name the wrong file), or lies in a folder of keys or credentials, which the
// file tools do not open for the model either. Returns the sentence, or "".
async function importRefusal(file) {
  let real = path.resolve(file);
  try { real = await fs.promises.realpath(real); } catch (e) { /* stat found it a moment ago */ }
  const dir = attachmentsDir();
  let dirReal = dir;
  try { dirReal = await fs.promises.realpath(dir); } catch (e) { /* not made yet */ }
  if (ft.isInside(real, dir) || ft.isInside(real, dirReal)) {
    return "that file is already one of the attached files (it is in this app's attachments folder), so it was not copied again.";
  }
  const priv = ft.privateRootName(real);
  if (priv) return "that file is in " + priv + ", a folder of keys or credentials, which is not handed to the model.";
  return "";
}
function importName(name) {
  const base = String(name || "").split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f<>:"|?*]/g, "_");
  const ext = path.extname(base).slice(1).toLowerCase();
  if (!IMPORT_EXTENSIONS.has(ext)) return null;
  let stem = ft.cutAt(base.slice(0, base.length - ext.length - 1), IMPORT_NAME_MAX - ext.length - 1).replace(/^\.+/, "").trim();
  if (!stem) stem = "attachment";
  // A name that is only dots or spaces would not survive Windows; the stem check above
  // cannot catch "..." (its extension is not one of the Office ones), so this does.
  if (!/[a-z0-9]/i.test(stem)) stem = "attachment";
  return stem + "." + ext;
}

ipcMain.handle("tools:import-file", async (_e, req) => {
  const r = req && typeof req === "object" ? req : {};
  const file = r.path && typeof r.path === "string" ? r.path : "";
  if (!file) return { ok: false, text: "Error: no file was given." };
  const name = importName(r.name || file);
  if (!name) return { ok: false, text: "Error: " + String(r.name || file).slice(0, 120) + " is not a Word, Excel, PowerPoint or PDF file (.docx, .xlsx, .pptx, .pdf and the macro formats)." };
  let st;
  try { st = await fs.promises.stat(file); } catch (e) { return { ok: false, text: "Error: cannot read the file (" + (e.code || e.message) + ")." }; }
  if (!st.isFile()) return { ok: false, text: "Error: that is not a file." };
  if (st.size > IMPORT_MAX_BYTES) return { ok: false, text: "Error: the file is too large (the limit is 200 MB)." };
  if (process.platform === "darwin") {
    const why = await importRefusal(file);
    if (why) return { ok: false, text: "Error: " + why };
  }
  let buf;
  try { buf = await fs.promises.readFile(file); } catch (e) { return { ok: false, text: "Error: cannot read the file (" + (e.code || e.message) + ")." }; }
  // An Office file is a ZIP of XML parts and a PDF starts with %PDF; the check catches a renamed image or program.
  if (name.endsWith(".pdf") ? !require("./pdf").isPdf(buf) : !docx.isDocx(buf)) return { ok: false, text: "Error: " + path.basename(file) + " does not look like a Word, Excel, PowerPoint or PDF file. Older formats (.doc, .xls, .ppt) have to be saved in a newer one first." };
  // A copy of the file, under a name of its own, in the app's attachments folder.
  const dir = attachmentsDir();
  await fs.promises.mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  // The name is taken by creating an empty file with it, which fails when it exists: two
  // imports of the same name in the same second (they overlap while the file is written) get
  // two files, never one over the other. The copy is then written beside it and renamed over
  // the empty file.
  let target = "";
  for (let n = 1; ; n++) {
    target = path.join(dir, stamp + (n > 1 ? "-" + n : "") + "-" + name);
    // Whatever the name held, the copy goes into the attachments folder and nowhere else.
    if (path.dirname(path.resolve(target)) !== path.resolve(dir)) return { ok: false, text: "Error: that name cannot be used for a copy." };
    try {
      await (await fs.promises.open(target, "wx")).close();
      break;
    } catch (e) {
      if (e && e.code === "EEXIST" && n < 10000) continue;
      return { ok: false, text: "Error: the file could not be copied (" + ((e && (e.code || e.message)) || "unknown") + ")." };
    }
  }
  const tmp = target + ".tmp";
  try {
    await fs.promises.writeFile(tmp, buf);
    await fs.promises.rename(tmp, target);
  } catch (e) {
    // Nothing of this copy stays: not the temporary file (up to 200 MB, and the list below
    // never shows it), not the empty file that held the name.
    await fs.promises.unlink(tmp).catch(() => {});
    await fs.promises.unlink(target).catch(() => {});
    return { ok: false, text: "Error: the file could not be copied (" + (e.code || e.message) + ")." };
  }
  return { ok: true, path: target, name };
});

// ---------- Settings > Your chats: the files the tools replaced, and the attachments folder ----------

const confirmBox = async (event, box) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  return win ? dialog.showMessageBox(win, box) : dialog.showMessageBox(box);
};
const fmtBytes = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB");

// The copies made before a file was replaced or edited, newest first. The page gets an id (the
// copy's path), a name and a time; it can only ask for an id that is in this list.
// More rows than one session makes (each edit or replace is a row, and a model may edit a file
// many times): the first copy of a file is the oldest, so a short list loses exactly the
// versions the user may want most.
const BACKUP_LIST_MAX = 1000;
// The answer is { items, truncated }: one row more than is returned is asked for, so that
// truncated is true only when copies were really left out (a list of exactly the most is whole).
ipcMain.handle("tools:backups", async () => {
  const rows = await require("./writetools").listBackups(backupDir(), BACKUP_LIST_MAX + 1);
  const items = rows.slice(0, BACKUP_LIST_MAX).map((r) => ({ id: r.backup, original: r.original, name: path.basename(r.original), t: r.t, size: r.size }));
  return { items, truncated: rows.length > BACKUP_LIST_MAX };
});

ipcMain.handle("tools:restore-backup", async (event, id) => {
  if (anyRunning()) return { ok: false, text: "A tool is running. Try again when it has finished." };
  const wt = require("./writetools");
  const row = (await wt.listBackups(backupDir(), 100000)).find((r) => r.backup === String(id));
  if (!row) return { ok: false, text: "That backup is not in the list any more." };
  const answer = await confirmBox(event, {
    type: "question",
    buttons: ["Restore", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    title: "Restore a file",
    message: "Put back " + path.basename(row.original) + "?",
    detail: "This replaces\n" + row.original + "\nwith the copy saved on " + new Date(row.t).toLocaleString() + " (" + fmtBytes(row.size) +
      "). The version there now is saved as another backup first, so this can be undone the same way.",
  });
  if (answer.response !== 0) return { ok: false, cancelled: true };
  // The dialog took time: a tool may have started meanwhile (it is not stopped by the dialog).
  if (anyRunning()) return { ok: false, text: "A tool started while you were deciding. Try again when it has finished." };
  // From here to the end of the restore nothing else writes (see restoring).
  let done = () => {};
  const ended = new Promise((resolve) => { done = resolve; });
  track(null, () => {}, ended);
  restoring++;
  try {
    const r = await wt.restoreBackup(backupDir(), row.backup);
    return { ok: true, restored: r.restored, previous: r.previous };
  } catch (e) {
    return { ok: false, text: String((e && e.message) || e) };
  } finally {
    restoring--;
    done();
  }
});

ipcMain.handle("tools:show-backup", async (_e, id) => {
  const row = (await require("./writetools").listBackups(backupDir(), 100000)).find((r) => r.backup === String(id));
  if (!row) return { ok: false };
  appShell.showItemInFolder(row.backup);
  return { ok: true };
});

// The Office files that were attached to messages (they stay in the attachments folder).
ipcMain.handle("tools:attachments", async () => {
  const dir = attachmentsDir();
  let names = [];
  try { names = await fs.promises.readdir(dir); } catch (e) { return []; }
  const out = [];
  const sweeps = [];
  for (const name of names) {
    if (name.endsWith(".tmp")) {
      // A copy that was cut off (a crash, the app killed) leaves its temporary file. A day-old
      // one is not in use any more.
      sweeps.push(fs.promises.stat(path.join(dir, name)).then((st) => {
        if (st.isFile() && Date.now() - st.mtimeMs > 86400000) return fs.promises.unlink(path.join(dir, name));
        return null;
      }).catch(() => {}));
      continue;
    }
    try {
      const st = await fs.promises.stat(path.join(dir, name));
      if (st.isFile()) out.push({ name, size: st.size, t: st.mtimeMs });
    } catch (e) { /* gone meanwhile */ }
  }
  // The reply says the sweep is done, so a caller that lists again does not race it.
  await Promise.all(sweeps);
  return out;
});

// Deletes attachments the page says no chat uses. Only plain names of files that are in the
// folder are taken, and the user is asked first, with the count and the size.
ipcMain.handle("tools:delete-attachments", async (event, names) => {
  if (!Array.isArray(names) || !names.length) return { ok: true, deleted: 0, freed: 0 };
  const dir = attachmentsDir();
  const found = [];
  for (const name of names.slice(0, 5000)) {
    if (typeof name !== "string" || name !== path.basename(name) || name === "." || name === "..") continue;
    try {
      const st = await fs.promises.stat(path.join(dir, name));
      if (st.isFile()) found.push({ name, size: st.size });
    } catch (e) { /* not there */ }
  }
  if (!found.length) return { ok: true, deleted: 0, freed: 0 };
  const total = found.reduce((s, f) => s + f.size, 0);
  const answer = await confirmBox(event, {
    type: "warning",
    buttons: ["Delete", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    title: "Delete attachments",
    message: "Delete " + found.length + (found.length === 1 ? " attached file" : " attached files") + " (" + fmtBytes(total) + ")?",
    detail: "These files are not used by any chat. They cannot be brought back from the recycle bin.",
  });
  if (answer.response !== 0) return { ok: false, cancelled: true };
  let deleted = 0;
  let freed = 0;
  for (const f of found) {
    try { await fs.promises.unlink(path.join(dir, f.name)); deleted++; freed += f.size; } catch (e) { /* in use: left */ }
  }
  return { ok: true, deleted, freed };
});

// Old day folders of backups go, once per session, before the first write.
let pruned = false;
function pruneBackups() {
  if (pruned) return;
  pruned = true;
  const dir = backupDir();
  const cutoff = Date.now() - BACKUP_DAYS * 86400000;
  fs.promises.readdir(dir, { withFileTypes: true }).then((ents) => {
    for (const e of ents) {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(e.name);
      if (!e.isDirectory() || !m) continue;
      if (new Date(+m[1], +m[2] - 1, +m[3]).getTime() < cutoff) {
        fs.promises.rm(path.join(dir, e.name), { recursive: true, force: true }).catch(() => {});
      }
    }
  }, () => {});
}

// ---------- helpers for streamChat (main.js) ----------

const noToolModels = new Set(); // models found during this session not to support tools
const modelKey = (baseUrl, model) => String(baseUrl) + "\n" + String(model);

function defsFor(c) {
  const defs = [];
  if (c.enabled && c.roots.length) defs.push(...ft.TOOL_DEFS);
  if (c.enabled && c.roots.length && c.writable.length) defs.push(...WRITE_TOOL_DEFS);
  if (c.web) defs.push(...web().WEB_TOOL_DEFS);
  if (c.library && findZotero(c)) defs.push(...library().LIBRARY_TOOL_DEFS);
  if (c.shell) defs.push(...shell().SHELL_TOOL_DEFS);
  return defs;
}

// The tool definitions to send with a request, or null.
function toolsFor(baseUrl, model) {
  if (noToolModels.has(modelKey(baseUrl, model))) return null;
  const defs = defsFor(load());
  return defs.length ? defs : null;
}

function rememberNoTools(baseUrl, model) {
  noToolModels.add(modelKey(baseUrl, model));
}

// Whether this model was found during this session not to support tools.
function knownNoTools(baseUrl, model) {
  return noToolModels.has(modelKey(baseUrl, model));
}

// Forgets the models of a server found without tool support: the user connected to it again,
// perhaps after restarting it with tools (llama-server with --jinja) or with another model.
function forgetNoTools(baseUrl) {
  const prefix = String(baseUrl) + "\n";
  for (const key of [...noToolModels]) {
    if (key.startsWith(prefix)) noToolModels.delete(key);
  }
}

// Runs show() the first time a key is seen in this session (a notice shown once per model).
const noticed = new Set();
function noticeOnce(key, show) {
  if (noticed.has(key)) return;
  noticed.add(key);
  show();
}

// Errors that mean "this model or server does not take tools": Ollama ("... does not
// support tools"), llama.cpp started without --jinja (older builds: "Cannot use tools with
// stream", or before tool support "Unsupported param: tools"), vLLM without tool parsing,
// and similar.
const NO_TOOLS_RE = /does not support tools|tools? (?:are|is) not supported|not supported for tools|tools param requires|requires --jinja|enable-auto-tool-choice|function calling is not (?:supported|enabled)|cannot use tools with stream|unsupported param: tools/i;
function isNoToolsError(status, text) {
  return status >= 400 && status < 600 && NO_TOOLS_RE.test(String(text || ""));
}

// The same conversation for a request without tools: no tool results, no tool calls, and, when
// the page added it (opts.noteAdded, the default), no tools paragraph in the system prompt.
// What is left can hold two replies in a row (the text a model wrote before its tool calls),
// two user messages in a row (around a reply that only called tools), and replies after the
// user's last message. Strict chat templates refuse the first two, and llama-server takes a
// trailing reply as the start of the answer to continue. So messages in a row from the same
// side are joined, and the trailing replies dropped.
function stripToolHistory(messages, opts) {
  const noteAdded = !(opts && opts.noteAdded === false);
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || m.role === "tool") continue;
    let x = m;
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      if (!m.content) continue;
      x = { role: "assistant", content: m.content };
    } else if (m.role === "system" && noteAdded && typeof m.content === "string") {
      const rest = withoutNote(m.content);
      if (!rest) continue;
      if (rest !== m.content) x = { role: "system", content: rest };
    }
    const prev = out[out.length - 1];
    const joined = prev && prev.role === x.role && (x.role === "assistant" || x.role === "user") ? joinMessages(prev, x) : null;
    if (joined) out[out.length - 1] = joined;
    else out.push(x);
  }
  while (out.length && out[out.length - 1].role === "assistant" && out.some((m) => m.role === "user")) out.pop();
  return out;
}

// A system prompt without the paragraph the page adds while tools are on (fileaccess.js). The
// page puts it last, after the user's own prompt and a blank line, and it starts with a line
// that is NOTE_MARK alone; the user's own prompt stays whole, even where it has "[Tools]" too.
function withoutNote(content) {
  const head = NOTE_MARK + "\n";
  const k = content.lastIndexOf("\n\n" + head);
  if (k >= 0) return content.slice(0, k);
  return content.startsWith(head) ? "" : content;
}

// Two messages in a row from the same side as one, or null when their contents do not join
// (strict chat templates refuse the pair).
function joinMessages(a, b) {
  if (typeof a.content === "string" && typeof b.content === "string") {
    const out = { role: a.role, content: [a.content, b.content].filter(Boolean).join("\n\n") };
    const images = [].concat(Array.isArray(a.images) ? a.images : [], Array.isArray(b.images) ? b.images : []);
    if (images.length) out.images = images; // Ollama's pictures
    return out;
  }
  // OpenAI-style parts (text and pictures).
  const parts = (m) => (Array.isArray(m.content) ? m.content : typeof m.content === "string" ? (m.content ? [{ type: "text", text: m.content }] : []) : null);
  const pa = parts(a);
  const pb = parts(b);
  return pa && pb ? { role: a.role, content: pa.concat(pb) } : null;
}

// OpenAI-compatible servers stream a call in pieces: the first piece of each call has its
// index, id and name, and later pieces add to its arguments string. Some gateways number every
// call 0 (parallel calls from the Gemini compatibility endpoint, some proxies): a piece that
// brings a new id and a name for an index whose call has a name already starts a new call,
// and the pieces after it that carry that index go to it. Where each index lands is kept per
// list of calls (callSlots).
const callSlots = new WeakMap(); // the list of calls being collected -> Map: the index a server used -> the place of its call in the list
function addOpenAICallDeltas(acc, deltas) {
  let slots = callSlots.get(acc);
  if (!slots) callSlots.set(acc, (slots = new Map()));
  for (const d of deltas) {
    if (!d || typeof d !== "object") continue;
    const f = d.function && typeof d.function === "object" ? d.function : {};
    let idx;
    if (Number.isInteger(d.index)) {
      idx = slots.has(d.index) ? slots.get(d.index) : d.index;
      const had = idx >= 0 && idx <= 64 ? acc[idx] : null;
      if (had && had.name && had.id && typeof d.id === "string" && d.id && d.id !== had.id && typeof f.name === "string" && f.name) {
        idx = acc.length;
        slots.set(d.index, idx);
      }
    } else {
      idx = f.name ? acc.length : acc.length - 1;
    }
    if (idx < 0) idx = 0;
    if (idx > 64) continue;
    const c = acc[idx] || (acc[idx] = { id: "", name: "", arguments: "" });
    if (typeof d.id === "string" && d.id) c.id = d.id;
    if (typeof f.name === "string" && f.name && !c.name) c.name = f.name;
    if (typeof f.arguments === "string") c.arguments += f.arguments;
    else if (f.arguments && typeof f.arguments === "object") c.arguments = JSON.stringify(f.arguments);
  }
}

// Ollama sends each call whole, with its arguments as an object.
function addOllamaCalls(acc, calls) {
  for (const tc of calls) {
    const f = tc && tc.function;
    if (!f || typeof f.name !== "string" || !f.name) continue;
    acc.push({
      id: typeof tc.id === "string" ? tc.id : "",
      name: f.name,
      arguments: typeof f.arguments === "string" ? f.arguments : JSON.stringify(f.arguments || {}),
    });
  }
}

// The calls passed to the page: named ones only, each with a distinct id.
function finishCalls(acc) {
  const stamp = Date.now().toString(36);
  const seen = new Set();
  const out = [];
  for (const c of acc) {
    if (!c || !c.name || out.length >= 32) continue;
    let id = typeof c.id === "string" && c.id ? c.id.slice(0, 100) : "call_" + stamp + "_" + out.length;
    if (seen.has(id)) id += "_" + out.length;
    seen.add(id);
    out.push({ id, name: String(c.name).slice(0, 100), arguments: typeof c.arguments === "string" && c.arguments ? c.arguments : "{}" });
  }
  return out;
}

module.exports = {
  NOTE_MARK, MAX_RESULT_CHARS,
  toolsFor, rememberNoTools, knownNoTools, forgetNoTools, noticeOnce, isNoToolsError, stripToolHistory,
  addOpenAICallDeltas, addOllamaCalls, finishCalls,
  runInWorker, runRead, stopAll, closeAll, anyRunning, cutMiddle, load, kindOf, INTERRUPTED_TEXT,
  importName, attachmentsDir,
  // for the tests: the parts a platform decides
  addMacWarning, shellRisks, importRefusal, FOREIGN_ROOT,
};
