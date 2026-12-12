"use strict";
// The Zotero library tools (librarytools.js): searching, reading a paper's passages, listing
// collections, against a small library made here; and how the app offers them (Settings,
// tool definitions, the run through the tool worker, the page's description of each call).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const L = require("../librarytools");
const { loadMain } = require("./helpers/electron-stub");
const { load } = require("./helpers/page");

const T = { timeout: 30000 };

// A library with: a paper with a PDF (and text), a paper with no PDF (an abstract only), a
// paper in the trash, a book, and two collections.
function makeLibrary(t) {
  const { DatabaseSync } = require("node:sqlite");
  // The real path of the temp folder: on a Mac os.tmpdir() is a link (/var is /private/var).
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-zot-")));
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-zot-copies-")));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(tmp, { recursive: true, force: true }); });
  const db = new DatabaseSync(path.join(dir, "zotero.sqlite"));
  db.exec(`
    create table itemTypes (itemTypeID integer primary key, typeName text);
    create table items (itemID integer primary key, itemTypeID integer, key text);
    create table fields (fieldID integer primary key, fieldName text);
    create table itemDataValues (valueID integer primary key, value text);
    create table itemData (itemID integer, fieldID integer, valueID integer);
    create table creators (creatorID integer primary key, lastName text);
    create table itemCreators (itemID integer, creatorID integer, orderIndex integer);
    create table collections (collectionID integer primary key, collectionName text);
    create table collectionItems (collectionID integer, itemID integer);
    create table deletedItems (itemID integer);
    create table itemAttachments (itemID integer primary key, parentItemID integer, contentType text, path text);
    insert into itemTypes values (1, 'journalArticle'), (2, 'attachment'), (3, 'book');
    insert into fields values (1, 'title'), (2, 'date'), (3, 'DOI'), (4, 'publicationTitle'), (5, 'abstractNote');
  `);
  let valueId = 0;
  const field = (item, f, v) => {
    db.prepare("insert into itemDataValues values (?, ?)").run(++valueId, v);
    db.prepare("insert into itemData values (?, ?, ?)").run(item, f, valueId);
  };
  const paper = (id, key, title, o = {}) => {
    db.prepare("insert into items values (?, ?, ?)").run(id, o.type || 1, key);
    field(id, 1, title);
    field(id, 2, o.date || "2021-05-01");
    if (o.doi) field(id, 3, o.doi);
    field(id, 4, o.journal || "Journal of Tests");
    if (o.abstract) field(id, 5, o.abstract);
    db.prepare("insert into creators values (?, ?)").run(id, o.author || "Smith");
    db.prepare("insert into itemCreators values (?, ?, 0)").run(id, id);
  };
  paper(10, "AAAA1111", "Fusobacterium nucleatum promotes colorectal tumours", { doi: "10.1000/fn.1", author: "Brennan" });
  paper(11, "BBBB2222", "A paper with no PDF about Bacteroides", { abstract: "Bacteroides fragilis toxin and the gut.", author: "Garrett" });
  paper(12, "CCCC3333", "Fusobacterium in the bin", { author: "Deleted" });
  paper(13, "DDDD4444", "Fusobacterium handbook", { type: 3, author: "Editor" });
  db.prepare("insert into deletedItems values (12)").run();
  // the PDF of paper 10 (attachment item 20, stored in storage/PDFKEY10)
  db.prepare("insert into items values (20, 2, 'PDFKEY10')").run();
  db.prepare("insert into itemAttachments values (20, 10, 'application/pdf', 'storage:paper.pdf')").run();
  db.prepare("insert into collections values (1, 'Cancer'), (2, 'Empty')").run();
  db.prepare("insert into collectionItems values (1, 10), (1, 12)").run();
  db.close();

  const ft = new DatabaseSync(path.join(dir, "fulltext.sqlite"));
  ft.exec("create virtual table fulltextContent using fts5(c)");
  ft.prepare("insert into fulltextContent (rowid, c) values (20, ?)").run("Fusobacterium nucleatum colorectal tumour invasion of the epithelium");
  ft.close();

  const para = (s) => s + "\n\n";
  fs.mkdirSync(path.join(dir, "storage", "PDFKEY10"), { recursive: true });
  fs.writeFileSync(path.join(dir, "storage", "PDFKEY10", ".zotero-ft-cache"),
    para("Introduction. Gut bacteria are found in many tumours and the literature on them is long and growing quickly.") +
    para("Fusobacterium nucleatum adheres to epithelial cells through the adhesin Fap2, which binds Gal-GalNAc displayed on tumour cells.") +
    para("Methods. Samples of stool were collected from forty patients and sequenced on a short read platform for later analysis.") +
    para("Short.") );
  return { dir, tmp };
}

const run = (lib, name, args) => L.runLibraryTool(name, args, { dir: lib.dir, tmpDir: lib.tmp });

test("search_library finds papers by PDF text and by title/abstract/author", T, async (t) => {
  const lib = makeLibrary(t);
  const r = await run(lib, "search_library", { query: "Fusobacterium nucleatum colorectal" });
  assert.equal(r.ok, true, r.text);
  const out = JSON.parse(r.text);
  assert.deepEqual(out.papers.map((p) => p.key), ["AAAA1111"], "found by the PDF text");
  assert.deepEqual(out.papers[0], { key: "AAAA1111", title: "Fusobacterium nucleatum promotes colorectal tumours", authors: "Brennan", year: "2021", journal: "Journal of Tests", collections: ["Cancer"], full_text: true, doi: "10.1000/fn.1" });
  assert.match(r.summary, /1 paper/);

  const meta = JSON.parse((await run(lib, "search_library", { query: "Bacteroides" })).text);
  assert.deepEqual(meta.papers.map((p) => [p.key, p.full_text]), [["BBBB2222", false]], "found by title, with no PDF");
  const byAuthor = JSON.parse((await run(lib, "search_library", { query: "Garrett" })).text);
  assert.deepEqual(byAuthor.papers.map((p) => p.key), ["BBBB2222"]);
});

test("search_library: a collection narrows it, an unknown one lists the collections, nothing found says so", T, async (t) => {
  const lib = makeLibrary(t);
  const inC = JSON.parse((await run(lib, "search_library", { query: "Fusobacterium", collection: "cancer" })).text);
  assert.deepEqual(inC.papers.map((p) => p.key), ["AAAA1111"]);
  const none = await run(lib, "search_library", { query: "Fusobacterium", collection: "Empty" });
  assert.equal(none.ok, true);
  assert.match(none.text, /Nothing in the library matches/);
  const bad = await run(lib, "search_library", { query: "Fusobacterium", collection: "Nope" });
  assert.equal(bad.ok, false);
  assert.match(bad.text, /no collection matching "Nope".*Cancer.*Empty/s);
  const tiny = await run(lib, "search_library", { query: "a" });
  assert.equal(tiny.ok, false);
  assert.match(tiny.text, /at least a word or two/);
  const nothing = await run(lib, "search_library", { query: "zzzzqqq nonexistent" });
  assert.match(nothing.text, /Nothing in the library matches/);
});

test("read_library_paper returns the passages that answer the question, by key, DOI or title", T, async (t) => {
  const lib = makeLibrary(t);
  const r = await run(lib, "read_library_paper", { item: "AAAA1111", question: "which adhesin binds tumour cells" });
  assert.equal(r.ok, true, r.text);
  const out = JSON.parse(r.text);
  assert.equal(out.full_text, true);
  assert.equal(out.passages_in_paper, 3, "the 'Short.' block is not a passage");
  assert.match(out.passages.join("\n"), /adhesin Fap2/);
  assert.match(out.paper, /Fusobacterium nucleatum promotes colorectal tumours -- Journal of Tests 2021 -- doi:10\.1000\/fn\.1 -- key AAAA1111/);
  // the same paper by its DOI, by a piece of its title, and by the key of its PDF
  for (const item of ["10.1000/fn.1", "promotes colorectal", "PDFKEY10"]) {
    const x = JSON.parse((await run(lib, "read_library_paper", { item, question: "Fap2" })).text);
    assert.match(x.paper, /key AAAA1111/, item);
  }
  const noq = JSON.parse((await run(lib, "read_library_paper", { item: "AAAA1111" })).text);
  assert.match(noq.showing, /no question given/);
});

test("read_library_paper: no PDF gives the abstract; an unknown paper and a trashed one are errors", T, async (t) => {
  const lib = makeLibrary(t);
  const ab = JSON.parse((await run(lib, "read_library_paper", { item: "BBBB2222" })).text);
  assert.equal(ab.full_text, false);
  assert.match(ab.abstract, /Bacteroides fragilis toxin/);
  const gone = await run(lib, "read_library_paper", { item: "no such paper anywhere" });
  assert.equal(gone.ok, false);
  assert.match(gone.text, /no paper in the library matches/);
  const trash = await run(lib, "read_library_paper", { item: "CCCC3333" });
  assert.equal(trash.ok, false, "a paper in the trash is not read");
  const empty = await run(lib, "read_library_paper", { item: "" });
  assert.equal(empty.ok, false);
});

test("list_library_collections counts the live papers in each collection", T, async (t) => {
  const lib = makeLibrary(t);
  const out = JSON.parse((await run(lib, "list_library_collections", {})).text);
  assert.deepEqual(out.collections, [{ collection: "Cancer", papers: 1 }, { collection: "Empty", papers: 0 }]);
  assert.equal(out.papers_in_library, 4, "journal articles and books, trash included, as Zotero counts items");
  assert.equal(out.stored_pdfs, 1);
});

test("a library is read through a private copy that is made again for every call and removed after it; the original is never touched", T, async (t) => {
  const lib = makeLibrary(t);
  const before = fs.statSync(path.join(lib.dir, "zotero.sqlite"));
  const r = await run(lib, "list_library_collections", {});
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(fs.readdirSync(lib.tmp), [], "nothing of the library is left in the temp folder");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(path.join(lib.dir, "zotero.sqlite"));
  db.prepare("insert into collections values (3, 'Later')").run();
  db.close();
  const out = JSON.parse((await run(lib, "list_library_collections", {})).text);
  assert.ok(out.collections.some((c) => c.collection === "Later"), "a changed library is copied again");
  assert.deepEqual(fs.readdirSync(lib.tmp), []);
  assert.equal(fs.statSync(path.join(lib.dir, "zotero.sqlite")).size >= before.size, true);
  assert.deepEqual(fs.readdirSync(lib.dir).sort(), ["fulltext.sqlite", "storage", "zotero.sqlite"], "no file is added to the library's folder");
});

test("no library: every call says so; findLibrary only looks where it is told", T, async (t) => {
  const r = await L.runLibraryTool("search_library", { query: "anything" }, { dir: null });
  assert.equal(r.ok, false);
  assert.match(r.text, /no Zotero library was found/);
  const lib = makeLibrary(t);
  assert.equal(L.findLibrary({ ZOTERO_DIR: lib.dir }, "/nowhere"), lib.dir);
  assert.equal(L.findLibrary({ ZOTERO_DIR: path.join(lib.dir, "missing") }, os.homedir()), null, "ZOTERO_DIR set: no fallback");
  assert.equal(L.findLibrary({}, lib.dir), null, "no Zotero folder in that home");
  assert.equal((await L.runLibraryTool("unknown_tool", {}, { dir: lib.dir })).ok, false);
});

test("passagesOf and rankPassages", T, () => {
  const text = "A first block of text that is long enough to count as a passage of its own.\nIt wraps onto a second line.\n\nshort\n\n" + "x".repeat(2500);
  const p = L.passagesOf(text);
  assert.equal(p[0], "A first block of text that is long enough to count as a passage of its own. It wraps onto a second line.");
  assert.equal(p.length, 4, "the long block is cut into 1100-character passages, the short one dropped");
  assert.deepEqual(L.rankPassages(["alpha beta", "gamma delta", "beta beta gamma"], "beta", 1), [2]);
  assert.deepEqual(L.rankPassages(["a", "b", "c"], "", 2), [0, 1]);
  assert.deepEqual(L.rankPassages(["a", "b", "c"], "zzz", 2), [0, 1]);
});

// ---------------- more of the library ----------------

const { DatabaseSync } = require("node:sqlite");

// Changes the library makeLibrary made. add({ id, key, title, doi, abstract, author, collections,
// pdf: { id, key, index, text } }) puts in a paper; index is the text in the full-text index and
// text the PDF's .zotero-ft-cache. ft is the full-text database.
function editLib(lib, fn) {
  const db = new DatabaseSync(path.join(lib.dir, "zotero.sqlite"));
  const ftdb = new DatabaseSync(path.join(lib.dir, "fulltext.sqlite"));
  let value = db.prepare("select coalesce(max(valueID), 0) as n from itemDataValues").get().n;
  const field = (item, f, v) => {
    db.prepare("insert into itemDataValues values (?, ?)").run(++value, v);
    db.prepare("insert into itemData values (?, ?, ?)").run(item, f, value);
  };
  const add = (p) => {
    db.prepare("insert into items values (?, 1, ?)").run(p.id, p.key);
    field(p.id, 1, p.title);
    field(p.id, 2, "2020-01-01");
    if (p.doi) field(p.id, 3, p.doi);
    if (p.abstract) field(p.id, 5, p.abstract);
    db.prepare("insert into creators values (?, ?)").run(p.id, p.author || "Smith");
    db.prepare("insert into itemCreators values (?, ?, 0)").run(p.id, p.id);
    for (const c of p.collections || []) db.prepare("insert into collectionItems values (?, ?)").run(c, p.id);
    if (p.pdf) {
      db.prepare("insert into items values (?, 2, ?)").run(p.pdf.id, p.pdf.key);
      db.prepare("insert into itemAttachments values (?, ?, 'application/pdf', 'storage:x.pdf')").run(p.pdf.id, p.id);
      if (p.pdf.index !== undefined) ftdb.prepare("insert into fulltextContent (rowid, c) values (?, ?)").run(p.pdf.id, p.pdf.index);
      if (p.pdf.text !== undefined) {
        fs.mkdirSync(path.join(lib.dir, "storage", p.pdf.key), { recursive: true });
        fs.writeFileSync(path.join(lib.dir, "storage", p.pdf.key, ".zotero-ft-cache"), p.pdf.text);
      }
    }
  };
  try {
    db.exec("begin");
    ftdb.exec("begin");
    fn(db, add, ftdb);
    db.exec("commit");
    ftdb.exec("commit");
  } finally { db.close(); ftdb.close(); }
}

const keysOf = (r) => JSON.parse(r.text).papers.map((p) => p.key);

test("search_library skips the trash; a book is a paper, a PDF's own entry is not", T, async (t) => {
  const lib = makeLibrary(t);
  const r = await run(lib, "search_library", { query: "Fusobacterium" });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(keysOf(r).sort(), ["AAAA1111", "DDDD4444"], "the live paper and the book; not the trashed paper CCCC3333");
});

test("a library that Zotero has open is read with what it committed since its last checkpoint (the write-ahead log)", T, async (t) => {
  const lib = makeLibrary(t);
  // Zotero keeps the database in WAL mode and writes through one connection that stays open.
  const w = new DatabaseSync(path.join(lib.dir, "zotero.sqlite"));
  try {
    w.exec("pragma journal_mode = wal; pragma wal_autocheckpoint = 0");
    w.exec("insert into collections values (3, 'Added while Zotero is open')");
    w.exec("insert into items values (70, 1, 'WALPAPER')");
    w.exec("insert into itemDataValues values (900, 'A zebrafish paper added while Zotero is open')");
    w.exec("insert into itemData values (70, 1, 900)");
    w.exec("insert into collectionItems values (3, 70)");
    assert.ok(fs.statSync(path.join(lib.dir, "zotero.sqlite-wal")).size > 0, "the new rows are only in the log");
    const out = JSON.parse((await run(lib, "list_library_collections", {})).text);
    assert.ok(out.collections.some((c) => c.collection === "Added while Zotero is open"), JSON.stringify(out));
    assert.deepEqual(keysOf(await run(lib, "search_library", { query: "zebrafish" })), ["WALPAPER"]);
    assert.deepEqual(fs.readdirSync(lib.tmp), [], "the copy of the log is removed too");
  } finally { w.close(); }
});

test("a copy made while Zotero was writing is made again; one that never holds still is refused", T, async (t) => {
  const lib = makeLibrary(t);
  const real = fs.copyFileSync;
  const main1 = path.join(lib.dir, "zotero.sqlite");
  try {
    let calls = 0;
    fs.copyFileSync = (a, b) => {
      real(a, b);
      if (a === main1 && ++calls === 1) { const later = new Date(Date.now() + 60000); fs.utimesSync(a, later, later); }
    };
    const r = await run(lib, "list_library_collections", {});
    assert.equal(r.ok, true, r.text);
    assert.equal(calls, 2, "the first copy was thrown away and made again");

    let n = 0;
    fs.copyFileSync = (a, b) => {
      real(a, b);
      if (a === main1) { n++; const later = new Date(Date.now() + 120000 + n * 1000); fs.utimesSync(a, later, later); }
    };
    const busy = await run(lib, "list_library_collections", {});
    assert.equal(busy.ok, false);
    assert.match(busy.text, /writing to its library all the time/);
    assert.deepEqual(fs.readdirSync(lib.tmp), []);
  } finally { fs.copyFileSync = real; }
});

test("the copies are removed after every call, a failed one too, and the ones an interrupted call left are swept", T, async (t) => {
  const lib = makeLibrary(t);
  const old = new Date(Date.now() - 3600 * 1000);
  const folder = path.join(lib.tmp, "llmchat_zotero_aaaaaa");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "zotero.sqlite"), "left by a call that was ended");
  fs.utimesSync(folder, old, old);
  const legacy = path.join(lib.tmp, "llmchat_zotero_deadbeef_fulltext.sqlite");
  fs.writeFileSync(legacy, "from an older version of the app");
  fs.utimesSync(legacy, old, old);
  fs.writeFileSync(path.join(lib.tmp, "not-ours.txt"), "x");
  const recent = path.join(lib.tmp, "llmchat_zotero_bbbbbb");
  fs.mkdirSync(recent);
  await run(lib, "search_library", { query: "Fusobacterium" });
  await run(lib, "read_library_paper", { item: "AAAA1111", question: "Fap2" });
  await run(lib, "list_library_collections", {});
  const bad = await run(lib, "search_library", { query: "Fusobacterium", collection: "Nope" });
  assert.equal(bad.ok, false);
  assert.deepEqual(fs.readdirSync(lib.tmp).sort(), ["llmchat_zotero_bbbbbb", "not-ours.txt"], "old leftovers swept; a recent folder and other files are not touched");
});

// A process that is gone, and one that is alive until the test ends.
async function deadPid() {
  const { spawn } = require("child_process");
  const c = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => c.on("exit", resolve));
  return c.pid;
}
function livePeer(t) {
  const { spawn } = require("child_process");
  const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
  t.after(() => c.kill());
  return c.pid;
}
const mkCopy = (tmp, name, ageMs) => {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "zotero.sqlite"), "a copy of the library");
  const when = new Date(Date.now() - ageMs);
  fs.utimesSync(dir, when, when);
  return dir;
};

test("each call's folder says which process and thread made it", T, async (t) => {
  const lib = makeLibrary(t);
  const real = fs.copyFileSync;
  const seen = [];
  try {
    fs.copyFileSync = (a, b) => { seen.push(...fs.readdirSync(lib.tmp)); return real(a, b); };
    const r = await run(lib, "list_library_collections", {});
    assert.equal(r.ok, true, r.text);
  } finally { fs.copyFileSync = real; }
  const { threadId } = require("worker_threads");
  assert.ok(seen.length > 0);
  for (const n of seen) assert.match(n, new RegExp("^llmchat_zotero_" + process.pid + "_" + threadId + "_[A-Za-z0-9]{6}$"), n);
  assert.deepEqual(fs.readdirSync(lib.tmp), []);
});

test("a folder left by a process that is gone is removed by the next call at once; one of a live process is not, until it is too old to be a call", T, async (t) => {
  const lib = makeLibrary(t);
  const gone = await deadPid();
  const peer = livePeer(t);
  const orphan = mkCopy(lib.tmp, "llmchat_zotero_" + gone + "_3_abcdef", 1000);
  const theirs = mkCopy(lib.tmp, "llmchat_zotero_" + peer + "_3_bbbbbb", 1000);
  const mine = mkCopy(lib.tmp, "llmchat_zotero_" + process.pid + "_77_cccccc", 1000);
  const mineOld = mkCopy(lib.tmp, "llmchat_zotero_" + process.pid + "_78_dddddd", 10 * 60 * 1000);
  await run(lib, "list_library_collections", {});
  assert.ok(!fs.existsSync(orphan), "the owner is gone: nothing can still be using it");
  assert.ok(fs.existsSync(theirs), "another living process may be in the middle of a call");
  assert.ok(fs.existsSync(mine), "a call of this process may be running on another thread");
  assert.ok(!fs.existsSync(mineOld), "no call lasts that long");
});

test("sweepCopies removes what a ended worker left, and at quit what this app left, never what another live process may be using", T, async (t) => {
  const lib = makeLibrary(t);
  const peer = livePeer(t);
  const a = mkCopy(lib.tmp, "llmchat_zotero_" + process.pid + "_5_aaaaaa", 1000);
  const b = mkCopy(lib.tmp, "llmchat_zotero_" + process.pid + "_6_bbbbbb", 1000);
  const c = mkCopy(lib.tmp, "llmchat_zotero_" + peer + "_5_cccccc", 1000);
  fs.writeFileSync(path.join(lib.tmp, "not-ours.txt"), "x");
  assert.equal(typeof L.sweepCopies, "function");
  L.sweepCopies({ tmpDir: lib.tmp, thread: 5 });
  assert.ok(!fs.existsSync(a), "the folder of the thread that ended");
  assert.ok(fs.existsSync(b), "another thread's call may be running");
  assert.ok(fs.existsSync(c), "thread 5 of another process is not this app's");
  L.sweepCopies({ tmpDir: lib.tmp, all: true });
  assert.ok(!fs.existsSync(b), "nothing of this app is running at quit");
  assert.ok(fs.existsSync(c), "another live process is left alone");
  assert.deepEqual(fs.readdirSync(lib.tmp).sort(), ["llmchat_zotero_" + peer + "_5_cccccc", "not-ours.txt"].sort());
  assert.doesNotThrow(() => L.sweepCopies({ tmpDir: path.join(lib.tmp, "no-such-folder"), all: true }));
});

test("search_library inside a collection ranks inside it, however many better matches there are elsewhere", T, async (t) => {
  const lib = makeLibrary(t);
  editLib(lib, (db, add) => {
    db.prepare("insert into collections values (3, 'Thesis'), (4, 'Other')").run();
    for (let i = 0; i < 120; i++) {
      add({ id: 100 + i, key: "OUT" + String(i).padStart(5, "0"), title: "Elsewhere " + i, collections: [4],
        pdf: { id: 300 + i, key: "PDFO" + String(i).padStart(4, "0"), index: "kefir kefir kefir kefir" } });
    }
    add({ id: 500, key: "INSIDE01", title: "A study of fermented milk", collections: [3],
      pdf: { id: 600, key: "PDFINSID", index: "a long paper about fermented milk that mentions kefir once among many other words about milk and cultures and so on" } });
  });
  for (const limit of [undefined, 20]) {
    const r = await run(lib, "search_library", { query: "kefir", collection: "Thesis", limit });
    assert.equal(r.ok, true, r.text);
    assert.deepEqual(keysOf(r), ["INSIDE01"], "limit " + limit);
  }
  const all = await run(lib, "search_library", { query: "kefir" });
  assert.ok(!keysOf(all).includes("INSIDE01"), "without the collection it is far down, as it should be");
});

test("search_library inside a collection finds title matches even when 200 papers elsewhere have the word too", T, async (t) => {
  const lib = makeLibrary(t);
  editLib(lib, (db, add) => {
    db.prepare("insert into collections values (3, 'Thesis'), (4, 'Other')").run();
    for (let i = 0; i < 250; i++) add({ id: 700 + i, key: "TIT" + String(i).padStart(5, "0"), title: "Kefir study " + i, collections: [4] });
    add({ id: 990, key: "TITLEIN1", title: "Kefir in my thesis", collections: [3] });
  });
  assert.deepEqual(keysOf(await run(lib, "search_library", { query: "kefir", collection: "Thesis" })), ["TITLEIN1"]);
});

test("a PDF, a collection and a paper in the trash are not read, searched or listed", T, async (t) => {
  const lib = makeLibrary(t);
  editLib(lib, (db, add, ftdb) => {
    db.exec("create table deletedCollections (collectionID integer)");
    // the paper's PDF is replaced: the old one (20) is in the trash, the new one (21) is not
    db.prepare("insert into items values (21, 2, 'PDFKEY21')").run();
    db.prepare("insert into itemAttachments values (21, 10, 'application/pdf', 'storage:new.pdf')").run();
    db.prepare("insert into deletedItems values (20)").run();
    ftdb.prepare("update fulltextContent set c = c || ' zebrafish' where rowid = 20").run();
    ftdb.prepare("insert into fulltextContent (rowid, c) values (21, ?)").run("Fusobacterium nucleatum colorectal tumour, the new version");
    db.prepare("insert into collections values (3, 'Trashed')").run();
    db.prepare("insert into collectionItems values (3, 10)").run();
    db.prepare("insert into deletedCollections values (3)").run();
    fs.mkdirSync(path.join(lib.dir, "storage", "PDFKEY21"));
    fs.writeFileSync(path.join(lib.dir, "storage", "PDFKEY21", ".zotero-ft-cache"),
      "The new version of the study enrolled 48 patients and the stool samples were sequenced on a short read platform for later analysis.\n\n" +
      "Introduction. Gut bacteria are found in many tumours and the literature on them is long and growing quickly, as the new version shows.\n\n");
  });
  const read = JSON.parse((await run(lib, "read_library_paper", { item: "AAAA1111", question: "patients" })).text);
  assert.match(read.passages.join("\n"), /enrolled 48 patients/);
  assert.doesNotMatch(read.passages.join("\n"), /forty patients/, "not the PDF in the trash");
  const gone = await run(lib, "search_library", { query: "zebrafish" });
  assert.match(gone.text, /Nothing in the library matches/, "a word only in the PDF in the trash");
  const out = JSON.parse((await run(lib, "list_library_collections", {})).text);
  assert.deepEqual(out.collections.map((c) => c.collection), ["Cancer", "Empty"]);
  assert.equal(out.stored_pdfs, 1, "the PDF in the trash is not counted");
  const bad = await run(lib, "search_library", { query: "Fusobacterium", collection: "Trashed" });
  assert.equal(bad.ok, false);
  assert.match(bad.text, /no collection matching "Trashed"/);
  const brief = JSON.parse((await run(lib, "search_library", { query: "Fusobacterium nucleatum colorectal" })).text).papers[0];
  assert.deepEqual(brief.collections, ["Cancer"], "not the collection in the trash");
});

test("words keep the letters of every script, and names with accents are found with or without them", T, async (t) => {
  assert.deepEqual(L.words("Müller glia"), ["Müller", "glia"]);
  assert.deepEqual(L.words("Gómez Šafránek"), ["Gómez", "Šafránek"]);
  assert.deepEqual(L.words("naïve über résumé"), ["naïve", "über", "résumé"]);
  assert.deepEqual(L.words("Mu" + String.fromCharCode(0x308) + "ller"), ["Müller"], "a letter and its accent as two characters is one letter");
  assert.deepEqual(L.words("מיקרוביום של המעי"), ["מיקרוביום", "המעי"]);

  const lib = makeLibrary(t);
  editLib(lib, (db, add) => {
    add({ id: 80, key: "MULLER01", title: "Glial responses", author: "Müller", pdf: { id: 81, key: "PDFMULLR", index: "Müller glia respond to injury in the retina" } });
    add({ id: 82, key: "GOMEZ001", title: "A paper without a PDF", author: "Gómez" });
    add({ id: 83, key: "NAIVE001", title: "Naïve Bayes classifiers for stool samples", author: "Smith" });
  });
  assert.deepEqual(keysOf(await run(lib, "search_library", { query: "Müller glia" })), ["MULLER01"], "by the text of the PDF");
  assert.deepEqual(keysOf(await run(lib, "search_library", { query: "Müller" })), ["MULLER01"], "by the author");
  assert.deepEqual(keysOf(await run(lib, "search_library", { query: "Gómez" })), ["GOMEZ001"]);
  assert.deepEqual(keysOf(await run(lib, "search_library", { query: "Gomez" })), ["GOMEZ001"], "without the accent");
  assert.deepEqual(keysOf(await run(lib, "search_library", { query: "naive bayes" })), ["NAIVE001"], "a title with an accent");
  assert.deepEqual(keysOf(await run(lib, "search_library", { query: "NAÏVE" })), ["NAIVE001"]);
});

test("read_library_paper ranks passages for a question in another script", T, async (t) => {
  const lib = makeLibrary(t);
  const para = (s) => s + "\n\n";
  let text = "";
  for (let i = 0; i < 8; i++) text += para("Opening paragraph number " + i + " of the paper, which talks about nothing in particular for a while.");
  text += para("הפסקה הזו מדברת על מיקרוביום המעי ועל הקשר שלו לסרטן המעי הגס ולתגובה לטיפול");
  editLib(lib, (db, add) => add({ id: 90, key: "HEBREW01", title: "A paper", pdf: { id: 91, key: "PDFHEBRW", text } }));
  const r = JSON.parse((await run(lib, "read_library_paper", { item: "HEBREW01", question: "מיקרוביום המעי" })).text);
  assert.match(r.passages.join("\n"), /מיקרוביום/);
  assert.match(r.showing, /best match/);
});

test("the library tools accept the argument names the page's step line accepts", T, async (t) => {
  const lib = makeLibrary(t);
  for (const key of ["query", "q", "search", "text", "keyword", "pattern", "search_text"]) {
    const r = await run(lib, "search_library", { [key]: "Bacteroides" });
    assert.equal(r.ok, true, key + ": " + r.text);
    assert.deepEqual(keysOf(r), ["BBBB2222"], key);
  }
  for (const key of ["item", "key", "doi", "title"]) {
    const r = await run(lib, "read_library_paper", { [key]: key === "doi" ? "10.1000/fn.1" : key === "title" ? "promotes colorectal" : "AAAA1111", question: "Fap2" });
    assert.equal(r.ok, true, key + ": " + r.text);
    assert.match(JSON.parse(r.text).paper, /key AAAA1111/, key);
  }
});

test("read_library_paper takes the paper whose DOI is the one given, not one whose DOI contains it", T, async (t) => {
  const lib = makeLibrary(t);
  editLib(lib, (db, add) => {
    add({ id: 800, key: "DOIPFX01", title: "A long title about glia and many other things besides", doi: "10.1016/j.cell.2020.01.001", abstract: "First." });
    add({ id: 801, key: "DOIPFX02", title: "Another paper", doi: "10.1016/j.cell.2020.01.0012", abstract: "Second." });
  });
  for (const item of ["10.1016/j.cell.2020.01.001", "doi:10.1016/j.cell.2020.01.001", "https://doi.org/10.1016/j.cell.2020.01.001",
    "DOI: 10.1016/J.CELL.2020.01.001", "http://dx.doi.org/10.1016/j.cell.2020.01.001."]) {
    const r = await run(lib, "read_library_paper", { item });
    assert.equal(r.ok, true, item + ": " + r.text);
    assert.match(JSON.parse(r.text).paper, /key DOIPFX01/, item);
  }
  // a piece of a DOI still finds a paper, and the other paper that fits is named
  const part = JSON.parse((await run(lib, "read_library_paper", { item: "cell.2020.01.00" })).text);
  assert.ok(part.also_matched && part.also_matched.length === 1, JSON.stringify(part));
  assert.match(JSON.stringify(part.also_matched), /DOIPFX0[12]/);
  // the exact title comes first
  editLib(lib, (db, add) => {
    add({ id: 802, key: "TITLEEXC", title: "Glia", abstract: "Exact." });
    add({ id: 803, key: "TITLEMOR", title: "Glia and neurons", abstract: "More." });
  });
  const exact = JSON.parse((await run(lib, "read_library_paper", { item: "glia" })).text);
  assert.match(exact.paper, /key TITLEEXC/);
  assert.equal(exact.also_matched, undefined);
});

test("passagesOf is linear in a long run of spaces", T, () => {
  const em = String.fromCharCode(0x2003).repeat(100000);
  const text = "Some opening words that are long enough to be a passage of their own." + em + "and closing words after the long run of spaces.";
  const t0 = Date.now();
  const p = L.passagesOf(text);
  const ms = Date.now() - t0;
  assert.ok(ms < 500, "took " + ms + " ms");
  assert.match(p.join(""), /closing words/);
  assert.equal(L.passagesOf("one line that is long enough to count as a passage of text\n   \n  next block, also long enough to be kept here   \nsecond line of it")[1],
    "next block, also long enough to be kept here second line of it");
});

test("rankPassages: the word 'constructor' is an ordinary word", T, () => {
  const p = ["unrelated opening text that comes first in the paper", "the plasmid constructor used for expression", "other stuff entirely about something else"];
  assert.deepEqual(L.rankPassages(p, "which constructor", 1), [1]);
  assert.deepEqual(L.rankPassages(p, "Constructor", 1), [1]);
  assert.equal(L.rankInfo(p, "which constructor", 1).matched, true);
});

test("a PDF text or a full-text index that cannot be read is not reported as 'not indexed' or 'not in your library'", T, async (t) => {
  const lib = makeLibrary(t);
  // an unreadable cache file (here a folder in its place), against a missing one
  const cache = path.join(lib.dir, "storage", "PDFKEY10", ".zotero-ft-cache");
  const original = fs.readFileSync(cache);
  fs.rmSync(cache);
  const missing = await run(lib, "read_library_paper", { item: "AAAA1111", question: "Fap2" });
  assert.equal(missing.ok, true);
  assert.match(missing.text, /has not indexed its text/, "no file: not indexed");
  fs.mkdirSync(cache);
  const locked = await run(lib, "read_library_paper", { item: "AAAA1111", question: "Fap2" });
  assert.equal(locked.ok, false);
  assert.match(locked.text, /could not be read just now/);
  assert.doesNotMatch(locked.text, /scan/);
  fs.rmdirSync(cache);
  fs.writeFileSync(cache, original);

  // an index that cannot be copied: the answer says that only the titles, abstracts and authors were searched
  const idx = path.join(lib.dir, "fulltext.sqlite");
  const kept = fs.readFileSync(idx);
  fs.rmSync(idx);
  fs.mkdirSync(idx);
  const none = await run(lib, "search_library", { query: "Fusobacterium nucleatum colorectal" });
  assert.equal(none.ok, true);
  assert.match(none.text, /full-text index could not be read/);
  assert.doesNotMatch(none.text, /covers only PDFs Zotero has processed/);
  const some = JSON.parse((await run(lib, "search_library", { query: "Fusobacterium" })).text);
  assert.match(some.warning, /full-text index could not be read/);
  assert.ok(some.papers.length >= 1);
  // no index at all is not an error
  fs.rmdirSync(idx);
  const absent = await run(lib, "search_library", { query: "Fusobacterium" });
  assert.equal(JSON.parse(absent.text).warning, undefined);
  fs.writeFileSync(idx, kept);
});

test("read_library_paper does not call unrelated passages the best match", T, async (t) => {
  const lib = makeLibrary(t);
  const none = await run(lib, "read_library_paper", { item: "AAAA1111", question: "what is the effect size" });
  const out = JSON.parse(none.text);
  assert.doesNotMatch(out.showing, /best match/);
  assert.match(out.showing, /no passage matched/);
  assert.match(out.note, /none of these passages was chosen because it fits/);
  assert.match(none.summary, /none matched/);
  const stop = JSON.parse((await run(lib, "read_library_paper", { item: "AAAA1111", question: "is it the" })).text);
  assert.match(stop.showing, /no usable words/);
  const hit = JSON.parse((await run(lib, "read_library_paper", { item: "AAAA1111", question: "which adhesin binds tumour cells" })).text);
  assert.match(hit.showing, /best match/);
});

// ---------------- the app ----------------

const main = loadMain();
const withEnv = async (dir, fn) => {
  const was = process.env.ZOTERO_DIR;
  process.env.ZOTERO_DIR = dir;
  try { return await fn(); } finally { if (was === undefined) delete process.env.ZOTERO_DIR; else process.env.ZOTERO_DIR = was; }
};

test("the app: the setting needs a library, the tools are offered only when it is on, and run through the worker", T, async (t) => {
  await main.ready;
  const lib = makeLibrary(t);
  await withEnv(lib.dir, async () => {
    let state = await main.invoke("tools:set", { library: false });
    assert.equal(state.library, false);
    assert.equal(state.libraryDir, lib.dir);
    const off = await main.invoke("tools:run", { runId: "l1", name: "search_library", args: { query: "Fusobacterium" } });
    assert.equal(off.ok, false);
    assert.match(off.text, /turned off in Settings/);

    state = await main.invoke("tools:set", { library: true });
    assert.equal(state.library, true);
    const names = (require("../fileaccess-main").toolsFor("http://127.0.0.1:1", "m") || []).map((x) => x.function.name);
    assert.ok(["search_library", "read_library_paper", "list_library_collections"].every((n) => names.includes(n)), names.join(","));

    const chk = await main.invoke("tools:check", { name: "search_library", args: { query: "x" } });
    assert.equal(chk.ok, true);
    const res = await main.invoke("tools:run", { runId: "l2", name: "search_library", args: { query: "Fusobacterium nucleatum colorectal" } });
    assert.equal(res.ok, true, res.text);
    assert.equal(JSON.parse(res.text).papers[0].key, "AAAA1111");
    state = await main.invoke("tools:set", { library: false });
    const after = (require("../fileaccess-main").toolsFor("http://127.0.0.1:1", "m") || []).map((x) => x.function.name);
    assert.ok(!after.includes("search_library"), "not offered once turned off");
  });
  await withEnv(path.join(lib.dir, "missing"), async () => {
    const state = await main.invoke("tools:set", { library: true });
    assert.equal(state.libraryDir, null, "no library there");
    const res = await main.invoke("tools:run", { runId: "l3", name: "search_library", args: { query: "Fusobacterium" } });
    assert.equal(res.ok, false);
    assert.match(res.text, /no Zotero library was found/);
    await main.invoke("tools:set", { library: false });
  });
});

// A call that Stop (or the time limit) ends half way cannot remove its private copy of the library:
// the thread is stopped where it is. The app removes it once the thread has exited, so that
// nothing of the user's database stays in the temp folder (fileaccess-main.js runInWorker).
test("a library call ended half way by Stop leaves no copy of the database in the temp folder; a call that ends by itself leaves none either", T, async (t) => {
  const { waitFor } = require("./helpers/mock-servers");
  const fa = require("../fileaccess-main");
  const lib = makeLibrary(t);
  // The worker thread makes its folder in os.tmpdir(), which these variables decide (the
  // worker gets the environment of this process when it starts).
  const was = {};
  for (const k of ["TEMP", "TMP", "TMPDIR"]) { was[k] = process.env[k]; process.env[k] = lib.tmp; }
  t.after(() => { for (const k of Object.keys(was)) { if (was[k] === undefined) delete process.env[k]; else process.env[k] = was[k]; } });
  const ours = () => fs.readdirSync(lib.tmp).filter((n) => n.startsWith("llmchat_zotero_"));

  // A call that runs to its end: its own cleanup, nothing left, and the sweep after its exit has
  // nothing to do (and does no harm).
  const ok = await fa.runInWorker("lib-done", "list_library_collections", {}, { libraryDir: lib.dir }, 30000);
  assert.equal(ok.ok, true, ok.text);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(ours(), []);

  // A library whose database takes a while to copy; Stop comes as soon as the call has made its folder.
  const big = path.join(lib.dir, "zotero.sqlite");
  fs.writeFileSync(big, "");
  fs.truncateSync(big, 300 * 1024 * 1024);
  const call = fa.runInWorker("lib-stop", "search_library", { query: "Fusobacterium" }, { libraryDir: lib.dir }, 30000);
  assert.ok(await waitFor(() => ours().length > 0, 10000), "the call made its folder");
  await main.invoke("tools:cancel", "lib-stop");
  const r = await call;
  assert.equal(r.ok, false);
  assert.ok(await waitFor(() => ours().length === 0, 10000), "the copy of the database is still there: " + JSON.stringify(ours()));
  // Only the folders of that thread: another one's (a call still running) is left alone.
  const other = mkCopy(lib.tmp, "llmchat_zotero_" + process.pid + "_999999_abcdef", 1000);
  const call2 = fa.runInWorker("lib-stop2", "list_library_collections", {}, { libraryDir: path.join(lib.dir, "missing") }, 30000);
  await call2;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(fs.existsSync(other), "a thread that is still running keeps its folder");
});

// ---------------- the page ----------------

test("the page: library calls are described, never asked about, and the checkbox sets the setting", T, async () => {
  const h = await load({ tools: { enabled: false, library: true, libraryDir: "C:/Zotero" } });
  const FA = require("../fileaccess.js");
  assert.equal(FA.KIND.search_library, "library");
  assert.equal(FA.needsAsk({ ask: true, askWrite: true, askWeb: true, askShell: true }, "library", {}, ""), false);
  assert.equal(FA.describeCall("search_library", { query: "fusobacterium", collection: "Cancer" }), 'Search the library for "fusobacterium" in Cancer');
  assert.equal(FA.describeCall("read_library_paper", { item: "AAAA1111", question: "Fap2" }), 'Read library paper AAAA1111 for "Fap2"');
  assert.equal(FA.describeCall("list_library_collections", {}), "List the library's collections");
  assert.equal(h.run("FileAccess.toolsOn()"), true, "the tools are offered with only the library on");
  assert.match(h.run("FileAccess.systemNote()"), /Library: search_library, read_library_paper and list_library_collections/);
  h.doc.getElementById("settingsBtn").click();
  await h.settle();
  const box = h.doc.getElementById("faLibrary");
  assert.equal(box.checked, true);
  assert.equal(box.disabled, false);
  assert.match(h.doc.getElementById("faLibraryHint").textContent, /C:\/Zotero/);
});

test("the page: with no library found, the checkbox is disabled and the tools are not offered", T, async () => {
  const h = await load({ tools: { enabled: false, library: true, libraryDir: "" } });
  assert.equal(h.run("FileAccess.toolsOn()"), false);
  h.doc.getElementById("settingsBtn").click();
  await h.settle();
  assert.equal(h.doc.getElementById("faLibrary").disabled, true);
  assert.match(h.doc.getElementById("faLibraryHint").textContent, /No Zotero library was found/);
});
