"use strict";
// The model's view of the user's Zotero library: search it, read passages of a paper from the
// PDF text Zotero has already extracted, and list its collections. Read-only and local: it
// never writes, and no network is used. Runs in the tool worker (filetools-worker.js).
//
// Zotero keeps its metadata in zotero.sqlite, an FTS5 index of the PDF text in fulltext.sqlite
// and the extracted text of each PDF in storage/<key>/.zotero-ft-cache. Zotero locks its
// databases while it runs, so each call copies what it needs to a private folder under the
// temp folder (the write-ahead log too: Zotero keeps new work there until a checkpoint), reads
// the copy, and removes the folder when the call ends. Items, attachments and collections in
// the trash are skipped.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { threadId } = require("worker_threads");

const LIBRARY_LIMITS = { maxPassageChars: 1100, maxText: 2000000, maxResults: 20 };
const fn = (name, description, properties, required) => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties, required } },
});
const str = (description) => ({ type: "string", description });

const LIBRARY_TOOL_DEFS = [
  fn("search_library",
    "Search the user's own Zotero library: the papers they collected, including the full text of " +
      "their stored PDFs. Use it for \"what do I already have on X\" and whenever the answer should " +
      "come from work already read and kept. Returns title, authors, year, journal, DOI, the " +
      "collections each paper is in, and a key to read it with.",
    {
      query: str("Words to search for."),
      collection: str("Optional: only search inside this collection."),
      limit: { type: "integer", description: "Default 8, at most 20." },
    },
    ["query"]),
  fn("read_library_paper",
    "Read a paper from the user's Zotero library: returns the passages of its stored PDF that " +
      "best match a question. Identify the paper by the key from search_library, by its DOI, or " +
      "by a distinctive piece of its title.",
    {
      item: str("Zotero key, DOI, or words from the title."),
      question: str("What to look for, in specific words."),
    },
    ["item"]),
  fn("list_library_collections",
    "The collections in the user's Zotero library and how many papers are in each, with the " +
      "totals. Use it to see what the library covers before searching inside one.",
    {}, []),
];
const LIBRARY_TOOL_NAMES = LIBRARY_TOOL_DEFS.map((t) => t.function.name);

// A problem the model should hear about in words. summary is the short line for the chat step.
class LibraryError extends Error {
  constructor(message, summary) {
    super(message);
    this.summary = summary || "Not found";
  }
}

// Other names small models use for the arguments (the page's step line accepts the same).
const KEYS = {
  query: ["query", "text", "search", "keyword", "pattern", "search_text", "q"],
  item: ["item", "key", "doi", "title"],
  question: ["question"],
  collection: ["collection"],
  limit: ["limit"],
};

function pick(args, keys) {
  for (const k of keys) {
    const v = args[k];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

// ---------- where the library is ----------

// What a Mac's Zotero profile says about where its data is: the folder is in a line of the
// profile's prefs.js, user_pref("extensions.zotero.dataDir", "/path"); (a JavaScript string
// literal; JSON.parse reads the spellings Firefox writes, and a line it cannot read is passed
// over). The file is only read, never run, and only a small plain file in a profile folder of
// Zotero's own is taken.
const PREFS_MAX_BYTES = 1 << 20;
const MAC_PROFILES = "Library/Application Support/Zotero/Profiles";
const DATA_DIR_PREF = /^[ \t]*user_pref\(\s*"extensions\.zotero\.dataDir"\s*,\s*("(?:[^"\\\r\n]|\\.)*")\s*\)\s*;/m;
// "Use custom data directory": Zotero reads dataDir only when this is true, else it uses ~/Zotero.
const USE_DATA_DIR_PREF = /^[ \t]*user_pref\(\s*"extensions\.zotero\.useDataDir"\s*,\s*true\s*\)\s*;/m;

// On a Mac a file that is not there is false, and a file that cannot be looked at (macOS
// refusing, EPERM or EACCES) is thrown, so that the answer can say so: fs.existsSync would call
// both "not there".
function macExists(p) {
  try {
    fs.statSync(p);
    return true;
  } catch (e) {
    if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) return false;
    throw e;
  }
}

// The text of a small plain file, or "" when it is anything else (a link, a device, a big file).
function readSmallFile(p) {
  const fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > PREFS_MAX_BYTES) return "";
    const buf = Buffer.alloc(st.size);
    let n = 0;
    while (n < st.size) {
      const k = fs.readSync(fd, buf, n, st.size - n, n);
      if (!k) break;
      n += k;
    }
    return buf.toString("utf8", 0, n);
  } finally {
    fs.closeSync(fd);
  }
}

// The dataDir a prefs.js names, or "": an absolute path, one line, no control characters.
function dataDirOf(text) {
  if (typeof text !== "string" || !text || text.length > PREFS_MAX_BYTES) return "";
  const m = DATA_DIR_PREF.exec(text);
  if (!m) return "";
  let v;
  try { v = JSON.parse(m[1]); } catch (e) { return ""; }
  return typeof v === "string" && v.startsWith("/") && !/[\x00-\x1f]/.test(v) ? v : "";
}

// Looks for the library: { dir, hint }. dir is the folder or null; hint is a sentence about why
// macOS may be hiding it (permission), or "". The way it looks:
//  - ZOTERO_DIR, when set, is the only place looked at (on every system);
//  - elsewhere ~/Zotero;
//  - on a Mac also the folder an explicit setting names (extra.libraryDir, tried first), and the
//    folder in the dataDir line of a Zotero profile (~/Library/Application Support/Zotero/Profiles).
//    When the profile says to use that folder (useDataDir, as Zotero itself reads it) it comes before
//    ~/Zotero, so that an old ~/Zotero left behind does not hide the library in use; a dataDir
//    that the profile does not say to use is only looked at after ~/Zotero.
// extra (for tests; every part is optional): platform, exists(file), readFile(file), readDir(dir),
// libraryDir.
function lookFor(env, home, extra) {
  const x = extra && typeof extra === "object" ? extra : {};
  const platform = x.platform || process.platform;
  const mac = platform === "darwin";
  const join = mac ? path.posix.join : path.join;
  const exists = typeof x.exists === "function" ? x.exists : mac ? macExists : fs.existsSync;
  let hint = "";
  const note = (e) => {
    if (hint) return;
    try { hint = require("./filetools").errorHint(e, platform) || ""; } catch (e2) { /* no hint */ }
  };
  const has = (dir) => {
    try { return !!exists(join(dir, "zotero.sqlite")); } catch (e) { note(e); return false; }
  };
  // ZOTERO_DIR, when set, is the only place looked at.
  if (env.ZOTERO_DIR) return { dir: has(env.ZOTERO_DIR) ? env.ZOTERO_DIR : null, hint };
  if (mac && typeof x.libraryDir === "string" && x.libraryDir.startsWith("/") && has(x.libraryDir)) return { dir: x.libraryDir, hint: "" };
  const dir = join(home, "Zotero");
  const custom = []; // the folders the profiles name: { dir, use }
  if (mac) {
    const readDir = typeof x.readDir === "function" ? x.readDir : (d) => fs.readdirSync(d);
    const readFile = typeof x.readFile === "function" ? x.readFile : readSmallFile;
    const profiles = join(home, MAC_PROFILES);
    let names = [];
    try { names = readDir(profiles); } catch (e) { if (!e || (e.code !== "ENOENT" && e.code !== "ENOTDIR")) note(e); }
    // The default profile first; a name with a separator or a dot-name is not a profile folder.
    names = names.filter((n) => typeof n === "string" && n && n !== "." && n !== ".." && !/[\\/\0]/.test(n))
      .sort((a, b) => (/\.default/.test(b) ? 1 : 0) - (/\.default/.test(a) ? 1 : 0) || (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      let text = "";
      try { text = readFile(join(profiles, name, "prefs.js")); } catch (e) { if (!e || (e.code !== "ENOENT" && e.code !== "ENOTDIR")) note(e); continue; }
      const found = dataDirOf(text);
      if (found) custom.push({ dir: found, use: typeof text === "string" && USE_DATA_DIR_PREF.test(text) });
    }
  }
  for (const c of custom) if (c.use && has(c.dir)) return { dir: c.dir, hint: "" };
  if (has(dir)) return { dir, hint: "" };
  for (const c of custom) if (!c.use && has(c.dir)) return { dir: c.dir, hint: "" };
  return { dir: null, hint };
}

// The Zotero data folder: ZOTERO_DIR if set, else ~/Zotero (and on a Mac, where its profile says
// the data is). Null when there is no zotero.sqlite.
function findLibrary(env = process.env, home = os.homedir(), extra = {}) {
  return lookFor(env, home, extra).dir;
}

// Why the library may not have been found, when macOS refused to let the app look: a sentence,
// or "". Empty when the library was found, or was simply not there.
function libraryHint(env = process.env, home = os.homedir(), extra = {}) {
  const r = lookFor(env, home, extra);
  return r.dir ? "" : r.hint;
}

function sqlite() {
  try { return require("node:sqlite"); } catch (e) {
    throw new LibraryError("this version of the app cannot read a Zotero database (node:sqlite is missing).");
  }
}

// The copies one call makes. Each call has a folder of its own under the temp folder, removed
// when the call ends (dispose), so that nothing of the library is left in %TEMP% and two calls
// at once never share a file. A call that is ended half way (the user's Stop, the time limit:
// the thread is stopped where it is) cannot clean up after itself, so the folder says whose it
// is (llmchat_zotero_<process>_<thread>_<random>) and sweepCopies removes what is left:
//  - by the next call, and by the app when it starts, a folder whose process is gone, or that
//    is older than any call can be (the limit for a library call is 120 s);
//  - by the app, after it has ended a library worker, the folders of that thread
//    ({ thread: worker.threadId }, noted before it ends: the number is -1 afterwards);
//  - by the app when it quits, those of every thread of this process ({ all: true }).
const COPY_PREFIX = "llmchat_zotero_";
const COPY_STALE_MS = 4 * 60 * 1000;
const COPY_OWNER = /^llmchat_zotero_(\d+)_(\d+)_[A-Za-z0-9]{6}$/;

function processAlive(pid) {
  if (!(pid > 0)) return true; // not a real process number: left to the age test
  try { process.kill(pid, 0); return true; } catch (e) { return !(e && e.code === "ESRCH"); }
}

// opts: { tmpDir } where to look (tests), { thread } also the folders this process made for that
// thread, { all: true } also all of this process's.
function sweepCopies(opts) {
  const o = opts || {};
  const root = o.tmpDir || os.tmpdir();
  let names;
  try { names = fs.readdirSync(root); } catch (e) { return; }
  const cutoff = Date.now() - COPY_STALE_MS;
  for (const n of names) {
    if (!n.startsWith(COPY_PREFIX)) continue;
    const full = path.join(root, n);
    try {
      const m = COPY_OWNER.exec(n);
      let gone = false;
      if (m) {
        const pid = Number(m[1]);
        gone = pid === process.pid ? !!o.all || (o.thread !== undefined && Number(m[2]) === o.thread) : !processAlive(pid);
      }
      if (gone || fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch (e) { /* in use, or gone already: left for a later sweep */ }
  }
}

function makeScratch(tmpDir) {
  const root = tmpDir || os.tmpdir();
  sweepCopies({ tmpDir: root });
  const folder = fs.mkdtempSync(path.join(root, COPY_PREFIX + process.pid + "_" + threadId + "_"));
  return {
    folder,
    dispose() {
      try { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch (e) { /* swept by a later call */ }
    },
  };
}

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// What shows that nothing was written to a database while it was copied: the main file's size
// and time, and the first 32 bytes of the write-ahead log (its salts change when Zotero
// restarts the log after a checkpoint, which is the one change that makes a copy of the main
// file and a later copy of the log disagree). Growth of the log is harmless: a copy of it ends
// at the last complete commit.
function stamp(src) {
  let main = "-";
  try { const s = fs.statSync(src); main = s.size + ":" + s.mtimeMs; } catch (e) { /* gone */ }
  let wal = "-";
  try {
    const fd = fs.openSync(src + "-wal", "r");
    try {
      const b = Buffer.alloc(32);
      const n = fs.readSync(fd, b, 0, 32, 0);
      wal = b.subarray(0, n).toString("hex");
    } finally { fs.closeSync(fd); }
  } catch (e) { /* no log */ }
  return main + "|" + wal;
}

// The database file and its write-ahead log, copied to dst as they are at one moment. In WAL
// mode (Zotero's) what was committed since the last checkpoint is only in the log.
function snapshot(src, dst) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const before = stamp(src);
    fs.copyFileSync(src, dst);
    try {
      fs.copyFileSync(src + "-wal", dst + "-wal");
    } catch (e) {
      if (!e || e.code !== "ENOENT") throw e;
      try { fs.rmSync(dst + "-wal", { force: true }); } catch (e2) { /* none */ }
    }
    if (stamp(src) === before) return;
    sleepMs(50 + 100 * attempt);
  }
  throw new LibraryError("Zotero was writing to its library all the time just now, so a consistent copy could not be made. Try again in a moment.", "Could not read");
}

// A private copy of one database (and its log) in the call's folder, opened read-only.
function openCopy(dir, name, scratch) {
  const src = path.join(dir, name);
  try { fs.statSync(src); } catch (e) {
    const err = new LibraryError("no " + name + " in " + dir + ".");
    err.missing = !e || e.code === "ENOENT";
    throw err;
  }
  snapshot(src, path.join(scratch.folder, name));
  return new (sqlite().DatabaseSync)(path.join(scratch.folder, name), { readOnly: true });
}

// Why a database could not be copied or opened, in a few words for the model.
const reasonOf = (e) => (e && (e.code || e.message) ? String(e.code || e.message).slice(0, 120) : "error");

// ---------- the library's tables ----------

const FIELDS = ["title", "date", "DOI", "publicationTitle", "abstractNote", "url", "journalAbbreviation"];
const marks = (n) => Array(n).fill("?").join(",");

const hasTable = (db, name) => !!db.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(name);

// Collections in the trash (a library from before Zotero kept them has no such table).
const deadCollections = (db) => (hasTable(db, "deletedCollections")
  ? new Set(db.prepare("select collectionID from deletedCollections").all().map((r) => r.collectionID))
  : new Set());

// The collections that are not in the trash.
const liveCollections = (db) => {
  const dead = deadCollections(db);
  return db.prepare("select collectionID, collectionName from collections").all().filter((r) => !dead.has(r.collectionID));
};

function metaOf(db, ids) {
  const out = {};
  for (const i of ids) out[i] = { itemID: i };
  if (!ids.length) return out;
  for (const r of db.prepare(
    "select d.itemID, f.fieldName, v.value from itemData d join fields f on f.fieldID = d.fieldID " +
    "join itemDataValues v on v.valueID = d.valueID where d.itemID in (" + marks(ids.length) + ") " +
    "and f.fieldName in (" + marks(FIELDS.length) + ")").all(...ids, ...FIELDS)) out[r.itemID][r.fieldName] = r.value;
  for (const r of db.prepare(
    "select ic.itemID, c.lastName from itemCreators ic join creators c on c.creatorID = ic.creatorID " +
    "where ic.itemID in (" + marks(ids.length) + ") order by ic.itemID, ic.orderIndex").all(...ids)) {
    (out[r.itemID].authors = out[r.itemID].authors || []).push(r.lastName);
  }
  const dead = deadCollections(db);
  for (const r of db.prepare(
    "select ci.itemID, ci.collectionID, c.collectionName from collectionItems ci join collections c on c.collectionID = ci.collectionID " +
    "where ci.itemID in (" + marks(ids.length) + ")").all(...ids)) {
    if (dead.has(r.collectionID)) continue;
    (out[r.itemID].collections = out[r.itemID].collections || []).push(r.collectionName);
  }
  for (const r of db.prepare("select itemID, key from items where itemID in (" + marks(ids.length) + ")").all(...ids)) out[r.itemID].key = r.key;
  return out;
}

// {parentItemID: {id, key}} for stored PDFs that are not in the trash. A paper with several
// keeps the first one added, so the same one is read every time.
function attachmentsOf(db, parents) {
  const out = {};
  if (!parents.length) return out;
  for (const r of db.prepare(
    "select a.itemID, a.parentItemID, i.key from itemAttachments a join items i on i.itemID = a.itemID " +
    "where a.parentItemID in (" + marks(parents.length) + ") and a.contentType = 'application/pdf' and a.path like 'storage:%' " +
    "and a.itemID not in (select itemID from deletedItems) order by a.itemID").all(...parents)) {
    if (!out[r.parentItemID]) out[r.parentItemID] = { id: r.itemID, key: r.key };
  }
  return out;
}

const trashed = (db) => new Set(db.prepare("select itemID from deletedItems").all().map((r) => r.itemID));

// Real bibliographic items: attachments carry a title too (the PDF's file name).
const biblio = (db) => new Set(db.prepare(
  "select i.itemID from items i join itemTypes t on t.itemTypeID = i.itemTypeID where t.typeName not in ('attachment', 'note', 'annotation')").all().map((r) => r.itemID));

const STOP = new Set(("the a an of in on and or for to with is are was were be by from that this it as at what which do does did " +
  "how why when paper papers study studies have has about any all my i we").split(" "));

// A word: letters of any script (Muller with an umlaut, Hebrew, ...), digits, and marks that
// belong to a letter, with ' and - inside.
const WORD = /[\p{L}\p{N}][\p{L}\p{N}\p{M}'-]+/gu;

// Lower case without accents, for comparing names and titles the way Zotero's search does.
const fold = (s) => String(s).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

// SQL for comparing a column with fold(): { col(c), val(s) }; plain comparison when this
// SQLite binding cannot define functions.
function folding(db) {
  if (typeof db.function !== "function") return { col: (c) => c, val: (s) => s };
  db.function("fold", { deterministic: true }, (s) => (s === null || s === undefined ? null : fold(s)));
  return { col: (c) => "fold(" + c + ")", val: fold };
}

function words(text, limit = 12) {
  const out = [];
  const seen = new Set();
  for (const w of String(text).normalize("NFC").match(WORD) || []) {
    const k = w.toLowerCase();
    if (STOP.has(k) || seen.has(k) || k.length < 3) continue;
    seen.add(k);
    out.push(w);
  }
  return out.slice(0, limit);
}

// Attachment ids whose PDF text matches, best first, and the expression that matched: the best
// limit * 4 of those that accept(id) allows (not in the trash, in the collection asked for).
// The index ranks all its matches; they are taken in that order until enough are allowed, so a
// paper in a small collection is not lost behind better matches elsewhere. (A condition on
// rowid in the same statement is no use here: FTS5 does not apply a single one reliably.)
// `unavailable` says why the index could not be read, when it could not.
function fulltextMatches(o, query, limit, accept) {
  const ws = words(query);
  if (!ws.length) return { ids: [], expr: "" };
  let db;
  try { db = openCopy(o.dir, "fulltext.sqlite", o.scratch); } catch (e) {
    return e && e.missing ? { ids: [], expr: "" } : { ids: [], expr: "", unavailable: reasonOf(e) };
  }
  try {
    const tried = new Set();
    let failed = null;
    let errors = 0;
    for (const n of [ws.length, Math.max(1, Math.floor(ws.length / 2)), 2, 1]) {
      if (n > ws.length || tried.has(n)) continue;
      tried.add(n);
      const expr = ws.slice(0, n).map((w) => '"' + w.replace(/"/g, "") + '"').join(" AND ");
      const ids = [];
      try {
        for (const r of db.prepare("select rowid from fulltextContent where fulltextContent match ? order by bm25(fulltextContent)").iterate(expr)) {
          const id = Number(r.rowid);
          if (accept(id)) ids.push(id);
          if (ids.length >= limit * 4) break;
        }
      } catch (e) { failed = e; errors++; continue; }
      if (ids.length) return { ids, expr };
    }
    const out = { ids: [], expr: ws.join(" AND ") };
    if (errors && errors === tried.size) out.unavailable = reasonOf(failed);
    return out;
  } finally { db.close(); }
}

const yearOf = (m) => ((/(19|20)\d\d/.exec(String(m.date || "")) || [""])[0]);

function brief(m, hasText) {
  const a = m.authors || [];
  const row = {
    key: m.key, title: (m.title || "").slice(0, 200),
    authors: a.length ? a[0] + (a.length > 1 ? " et al." : "") : "",
    year: yearOf(m), journal: m.publicationTitle || m.journalAbbreviation || "",
    collections: (m.collections || []).slice(0, 4), full_text: !!hasText,
  };
  if (m.DOI) row.doi = m.DOI;
  for (const k of Object.keys(row)) if (row[k] === "" || (Array.isArray(row[k]) && !row[k].length)) delete row[k];
  return row;
}

// ---------- the tools ----------

function searchLibrary(args, o) {
  const rawQuery = pick(args, KEYS.query);
  const q = String(rawQuery === undefined ? "" : rawQuery).split(/\s+/).filter(Boolean).join(" ");
  if (q.length < 3) throw new LibraryError("give at least a word or two to search for.");
  let limit = parseInt(pick(args, KEYS.limit), 10);
  limit = Number.isFinite(limit) ? Math.max(1, Math.min(limit, LIBRARY_LIMITS.maxResults)) : 8;
  const collectionArg = pick(args, KEYS.collection);
  const db = openCopy(o.dir, "zotero.sqlite", o.scratch);
  try {
    const trash = trashed(db);
    let wanted = null;
    let hit = null; // the collection, for the title and author searches
    if (collectionArg) {
      const c = String(collectionArg).trim().toLowerCase();
      const all = liveCollections(db);
      const found = all.find((r) => r.collectionName.toLowerCase() === c) || all.find((r) => r.collectionName.toLowerCase().includes(c));
      if (!found) throw new LibraryError("no collection matching " + JSON.stringify(String(collectionArg)) + "; the collections are " + JSON.stringify(all.map((r) => r.collectionName).sort()) + ".");
      hit = found.collectionID;
      wanted = new Set(db.prepare("select itemID from collectionItems where collectionID = ?").all(hit).map((r) => r.itemID));
    }
    // The attachments whose text may match: not in the trash, of a paper that is not in the
    // trash and, when a collection was asked for, is in it.
    const parentOf = new Map(db.prepare("select itemID, parentItemID from itemAttachments").all().map((r) => [r.itemID, r.parentItemID]));
    const allowed = (aid) => {
      const pid = parentOf.get(aid);
      return !!pid && !trash.has(aid) && !trash.has(pid) && (!wanted || wanted.has(pid));
    };
    const { ids: ranked, expr, unavailable } = fulltextMatches(o, q, limit, allowed);
    const order = [];
    const seen = new Set();
    for (const aid of ranked) {
      const pid = parentOf.get(aid);
      if (!seen.has(pid)) { seen.add(pid); order.push(pid); }
    }
    // metadata too, so a paper with no stored PDF can still be found
    const fo = folding(db);
    // Inside a collection the limit is applied after the collection, not before it.
    const inColl = (alias) => (hit === null ? "" : " and " + alias + ".itemID in (select itemID from collectionItems where collectionID = ?)");
    const collArg = hit === null ? [] : [hit];
    const metaIds = db.prepare(
      "select distinct d.itemID from itemData d join fields f on f.fieldID = d.fieldID join itemDataValues v on v.valueID = d.valueID " +
      "where f.fieldName in ('title', 'abstractNote') and " + fo.col("v.value") + " like ?" + inColl("d") + " limit 200")
      .all("%" + fo.val(q) + "%", ...collArg).map((r) => r.itemID);
    for (const w of words(q, 4)) {
      metaIds.push(...db.prepare("select distinct ic.itemID from itemCreators ic join creators c on c.creatorID = ic.creatorID where " +
        fo.col("c.lastName") + " like ?" + inColl("ic") + " limit 50").all(fo.val(w) + "%", ...collArg).map((r) => r.itemID));
    }
    const real = biblio(db);
    for (const pid of metaIds) if (!seen.has(pid) && !trash.has(pid) && real.has(pid)) { seen.add(pid); order.push(pid); }
    const kept = (wanted ? order.filter((p) => wanted.has(p)) : order).slice(0, limit * 3);
    const meta = metaOf(db, kept);
    const atts = attachmentsOf(db, kept);
    const papers = [];
    for (const pid of kept) {
      const m = meta[pid] || {};
      if (!m.title) continue;
      papers.push(brief(m, atts[pid]));
      if (papers.length >= limit) break;
    }
    // The full-text index could not be read (not: there is none): only the titles, abstracts
    // and authors were searched, and the reply must not read as a complete answer.
    const warning = unavailable
      ? "the full-text index could not be read just now (" + unavailable + "), so only titles, abstracts and authors were searched; try again in a moment"
      : "";
    if (!papers.length) {
      return { ok: true, summary: "No papers", text: "Nothing in the library matches " + JSON.stringify(q) + (collectionArg ? " in collection " + collectionArg : "") +
        (warning ? ": " + warning + "."
          : ". The full-text index covers only PDFs Zotero has processed; try fewer or more distinctive words.") };
    }
    const out = { found: papers.length, matched_on: expr || "titles, abstracts and authors only", papers,
      next: "read_library_paper with a key and a question returns the passages that answer it" };
    if (warning) out.warning = warning;
    return {
      ok: true, summary: papers.length + (papers.length === 1 ? " paper" : " papers"),
      text: JSON.stringify(out, null, 1),
    };
  } finally { db.close(); }
}

// A DOI as Zotero stores it (bare, lower case): "doi:10.1000/x", "https://doi.org/10.1000/x"
// and the like lose their prefix. null when the text does not look like a DOI.
function doiOf(s) {
  const d = String(s).trim().replace(/^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)/i, "").replace(/[\s.,;]+$/, "").toLowerCase();
  return /^10\.\d{4,9}\/\S+$/.test(d) ? d : null;
}

// The paper meant by a key, a DOI or words from its title: { id, meta, others }, where others
// are other papers the words fit just as well (so the model can say that it chose).
function findItem(db, item) {
  const s = String(item == null ? "" : item).trim();
  if (!s) throw new LibraryError("say which paper: a Zotero key, a DOI, or words from its title.");
  const trash = trashed(db);
  const real = biblio(db);
  if (/^[A-Z0-9]{8}$/.test(s)) {
    const r = db.prepare("select itemID from items where key = ?").get(s);
    if (r && !trash.has(r.itemID)) {
      let iid = r.itemID;
      if (!real.has(iid)) {
        const p = db.prepare("select parentItemID from itemAttachments where itemID = ?").get(iid);
        if (p && p.parentItemID && !trash.has(p.parentItemID)) iid = p.parentItemID;
      }
      return { id: iid, meta: metaOf(db, [iid])[iid], others: [] };
    }
  }
  const doi = doiOf(s);
  const needle = (doi || s).toLowerCase();
  const rows = db.prepare(
    "select d.itemID, f.fieldName, v.value from itemData d join fields f on f.fieldID = d.fieldID join itemDataValues v on v.valueID = d.valueID " +
    "where f.fieldName in ('DOI', 'title') and lower(v.value) like ? order by d.itemID limit 60").all("%" + needle + "%")
    .filter((r) => !trash.has(r.itemID) && real.has(r.itemID));
  if (!rows.length) throw new LibraryError("no paper in the library matches " + JSON.stringify(s) + "; search_library first and use the key it gives.");
  const ids = [...new Set(rows.map((r) => r.itemID))];
  const meta = metaOf(db, ids);
  // The exact DOI, or the exact title, comes before a name that merely contains the words
  // (10.1000/x.1 is inside 10.1000/x.12).
  const exact = [...new Set(rows.filter((r) => (r.fieldName === "DOI" ? (doiOf(r.value) || String(r.value).trim().toLowerCase()) === needle
    : String(r.value).trim().toLowerCase() === needle)).map((r) => r.itemID))];
  const pool = exact.length ? exact : ids;
  const best = pool.slice().sort((a, b) => (meta[a].title || "").length - (meta[b].title || "").length)[0];
  const others = pool.filter((i) => i !== best).slice(0, 4).map((i) => ({ key: meta[i].key, title: String(meta[i].title || "").slice(0, 120) }));
  return { id: best, meta: meta[best], others };
}

// PDF text reflowed into passages: single newlines are line wrap, blank lines are breaks.
function passagesOf(text) {
  const blocks = text.replace(/\r\n/g, "\n").replace(/ /g, " ").replace(/-\n(?=[a-z])/g, "").split(/\n\s*\n+/);
  const out = [];
  for (const b0 of blocks) {
    // One pass, trimming each line: a regular expression for "spaces around a newline" starts
    // over at every space of a long run of them (a crafted PDF can have 100,000).
    const b = b0.split("\n").map((l) => l.trim()).filter(Boolean).join(" ");
    if (b.length < 40) continue;
    for (let i = 0; i < b.length; i += LIBRARY_LIMITS.maxPassageChars) out.push(b.slice(i, i + LIBRARY_LIMITS.maxPassageChars));
  }
  return out;
}

// The k passages that best match the question, in the paper's order (BM25 over the passages),
// and whether any passage matched at all: { idx, matched, words }. When none does (the question
// has no usable words, or the paper has none of them) idx is the first k passages, which are
// not matches, and `matched` says so.
function rankInfo(passages, question, k) {
  const q = words(question, 20).map((w) => w.toLowerCase());
  const first = () => passages.map((_, i) => i).slice(0, k);
  if (!q.length) return { idx: first(), matched: false, words: q };
  const toks = passages.map((p) => (p.normalize("NFC").toLowerCase().match(WORD) || []));
  const avg = toks.reduce((n, t) => n + t.length, 0) / (toks.length || 1) || 1;
  // Maps with no prototype: a question word such as "constructor" is not a key that is there already.
  const df = Object.create(null);
  for (const w of q) df[w] = toks.filter((t) => t.includes(w)).length;
  const scores = toks.map((t) => {
    const tf = Object.create(null);
    for (const x of t) if (df[x] !== undefined) tf[x] = (tf[x] || 0) + 1;
    let s = 0;
    for (const w of q) {
      if (!tf[w]) continue;
      const idf = Math.log(1 + (toks.length - df[w] + 0.5) / (df[w] + 0.5));
      s += idf * (tf[w] * 2.2) / (tf[w] + 1.2 * (0.25 + 0.75 * t.length / avg));
    }
    return s;
  });
  const best = scores.map((s, i) => [s, i]).filter((x) => x[0] > 0).sort((a, b) => b[0] - a[0]).slice(0, k).map((x) => x[1]);
  return { idx: (best.length ? best : first()).sort((a, b) => a - b), matched: best.length > 0, words: q };
}

const rankPassages = (passages, question, k) => rankInfo(passages, question, k).idx;

function readLibraryPaper(args, o) {
  const db = openCopy(o.dir, "zotero.sqlite", o.scratch);
  try {
    const { id, meta, others } = findItem(db, pick(args, KEYS.item));
    const atts = attachmentsOf(db, [id]);
    const head = [meta.title, [meta.publicationTitle, yearOf(meta)].filter(Boolean).join(" "), meta.DOI ? "doi:" + meta.DOI : "", "key " + meta.key].filter(Boolean).join(" -- ");
    const att = atts[id];
    // Every reply says when other papers fit the words just as well: this is the one that was read.
    const reply = (summary, out) => {
      if (others && others.length) {
        out.also_matched = others;
        out.also_matched_note = "other papers fit " + JSON.stringify(String(pick(args, KEYS.item)).slice(0, 80)) + " too; this is the one read. Use its key to choose another.";
      }
      return { ok: true, summary, text: JSON.stringify(out, null, 1) };
    };
    if (!att) {
      if (meta.abstractNote) {
        return reply("Abstract only", { paper: head, full_text: false, abstract: String(meta.abstractNote).slice(0, 2000),
          note: "this item has no stored PDF in the library, so only the abstract Zotero holds is available" });
      }
      throw new LibraryError(head + ": no stored PDF and no abstract in the library.");
    }
    let text = "";
    if (/^[A-Z0-9]{8}$/.test(att.key)) {
      try {
        text = fs.readFileSync(path.join(o.dir, "storage", att.key, ".zotero-ft-cache"), "utf8").slice(0, LIBRARY_LIMITS.maxText);
      } catch (e) {
        // No such file is the one case that means "not indexed"; a file that is locked or
        // unreadable for the moment must not be reported as a scan.
        if (!e || (e.code !== "ENOENT" && e.code !== "ENOTDIR")) {
          throw new LibraryError("the text of " + head + " could not be read just now (" + reasonOf(e) + "); try again in a moment.", "Could not read");
        }
      }
    }
    if (text.trim().length < 200) {
      return reply("No text", { paper: head, full_text: false,
        note: "the PDF is in the library but Zotero has not indexed its text (it may be a scan without OCR)" });
    }
    const passages = passagesOf(text);
    if (!passages.length) return reply("No text", { paper: head, full_text: false, note: "no readable text in the PDF" });
    const rawQuestion = pick(args, KEYS.question);
    const question = String(rawQuestion === undefined ? "" : rawQuestion).split(/\s+/).filter(Boolean).join(" ");
    const r = rankInfo(passages, question, 6);
    const idx = r.idx;
    let showing;
    let note = "ask again with a different question to see other parts of the paper";
    if (!question) showing = "the first " + idx.length + " (no question given)";
    else if (r.matched) showing = "the " + idx.length + " that best match " + JSON.stringify(question.slice(0, 140));
    else {
      // Nothing matched: these are the opening passages, not answers.
      showing = "the first " + idx.length + " of the paper; no passage matched " + JSON.stringify(question.slice(0, 140)) +
        (r.words.length ? "" : " (it has no usable words: only common words or very short ones)");
      note = "none of these passages was chosen because it fits the question. Ask again with specific words the paper itself would use (terms, names, numbers), not a paraphrase.";
    }
    const out = { paper: head, full_text: true, collections: (meta.collections || []).slice(0, 4), passages_in_paper: passages.length,
      showing, passages: idx.map((i) => passages[i]), note };
    return reply(idx.length + " of " + passages.length + " passages" + (r.matched || !question ? "" : ", none matched"), out);
  } finally { db.close(); }
}

function listCollections(_args, o) {
  const db = openCopy(o.dir, "zotero.sqlite", o.scratch);
  try {
    const trash = trashed(db);
    const rows = liveCollections(db).sort((a, b) => (a.collectionName < b.collectionName ? -1 : a.collectionName > b.collectionName ? 1 : 0)).map((r) => ({
      collection: r.collectionName,
      papers: db.prepare("select itemID from collectionItems where collectionID = ?").all(r.collectionID).filter((x) => !trash.has(x.itemID)).length,
    }));
    const total = db.prepare("select count(*) as n from items i join itemTypes t on t.itemTypeID = i.itemTypeID where t.typeName in " +
      "('journalArticle', 'preprint', 'bookSection', 'book', 'conferencePaper', 'thesis', 'report')").get().n;
    const pdfs = db.prepare("select count(*) as n from itemAttachments where contentType = 'application/pdf' and path like 'storage:%' " +
      "and itemID not in (select itemID from deletedItems)").get().n;
    return { ok: true, summary: rows.length + " collections", text: JSON.stringify({ collections: rows, papers_in_library: total, stored_pdfs: pdfs,
      note: "pass a collection name to search_library to look only inside it" }, null, 1) };
  } finally { db.close(); }
}

// One call. opts: { dir } the Zotero folder (findLibrary), tmpDir for the copies (tests). The
// copies the call made are removed when it ends, whatever the outcome.
async function runLibraryTool(name, args, opts) {
  const o = Object.assign({}, opts);
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  let scratch = null;
  try {
    if (!o.dir) throw new LibraryError("no Zotero library was found on this computer.");
    if (!LIBRARY_TOOL_NAMES.includes(name)) throw new LibraryError("there is no such library tool.");
    scratch = makeScratch(o.tmpDir);
    o.scratch = scratch;
    if (name === "search_library") return searchLibrary(a, o);
    if (name === "read_library_paper") return readLibraryPaper(a, o);
    return listCollections(a, o);
  } catch (e) {
    const known = e instanceof LibraryError;
    return { ok: false, summary: known ? e.summary : "Failed", text: "Error: " + (known ? e.message : "the library could not be read (" + String((e && e.message) || e).slice(0, 200) + ").") };
  } finally {
    if (scratch) scratch.dispose();
  }
}

module.exports = { LIBRARY_TOOL_DEFS, LIBRARY_TOOL_NAMES, LIBRARY_LIMITS, findLibrary, libraryHint, runLibraryTool, sweepCopies, passagesOf, rankPassages, rankInfo, words, doiOf };
