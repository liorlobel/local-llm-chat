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
// paper in the trash, a book that is no paper, and two collections.
function makeLibrary(t) {
  const { DatabaseSync } = require("node:sqlite");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-zot-"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-zot-copies-"));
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

test("search_library finds papers by PDF text and by title/abstract/author, skipping the trash and non-papers", T, async (t) => {
  const lib = makeLibrary(t);
  const r = await run(lib, "search_library", { query: "Fusobacterium nucleatum colorectal" });
  assert.equal(r.ok, true, r.text);
  const out = JSON.parse(r.text);
  assert.deepEqual(out.papers.map((p) => p.key), ["AAAA1111"], "only the live paper: not the trashed one, not the book");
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

test("a library is read through a private copy, refreshed when the original changes; the original is never touched", T, async (t) => {
  const lib = makeLibrary(t);
  const before = fs.statSync(path.join(lib.dir, "zotero.sqlite"));
  await run(lib, "list_library_collections", {});
  const copies = fs.readdirSync(lib.tmp).filter((n) => /zotero\.sqlite$/.test(n));
  assert.equal(copies.length, 1);
  const copy = path.join(lib.tmp, copies[0]);
  assert.ok(Math.abs(fs.statSync(copy).mtimeMs - before.mtimeMs) <= 2, "the copy carries the original's time");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(path.join(lib.dir, "zotero.sqlite"));
  db.prepare("insert into collections values (3, 'Later')").run();
  db.close();
  const out = JSON.parse((await run(lib, "list_library_collections", {})).text);
  assert.ok(out.collections.some((c) => c.collection === "Later"), "a changed library is copied again");
  assert.equal(fs.statSync(path.join(lib.dir, "zotero.sqlite")).size > 0, true);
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
