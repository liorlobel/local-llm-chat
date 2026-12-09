"use strict";
// The model's view of the user's Zotero library: search it, read passages of a paper from the
// PDF text Zotero has already extracted, and list its collections. Read-only and local: it
// never writes, and no network is used. Runs in the tool worker (filetools-worker.js).
//
// Zotero keeps its metadata in zotero.sqlite, an FTS5 index of the PDF text in fulltext.sqlite
// and the extracted text of each PDF in storage/<key>/.zotero-ft-cache. Zotero locks its
// databases while it runs, so both are copied to a temporary file first (again only when the
// original changes) and the copy is read. Items in the trash are skipped.

const fs = require("fs");
const os = require("os");
const path = require("path");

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

class LibraryError extends Error {}

// ---------- where the library is ----------

// The Zotero data folder: ZOTERO_DIR if set, else ~/Zotero. Null when there is no zotero.sqlite.
function findLibrary(env = process.env, home = os.homedir()) {
  // ZOTERO_DIR, when set, is the only place looked at.
  const dir = env.ZOTERO_DIR ? env.ZOTERO_DIR : path.join(home, "Zotero");
  return fs.existsSync(path.join(dir, "zotero.sqlite")) ? dir : null;
}

function sqlite() {
  try { return require("node:sqlite"); } catch (e) {
    throw new LibraryError("this version of the app cannot read a Zotero database (node:sqlite is missing).");
  }
}

// A private copy of one database, refreshed when the original changes, opened read-only.
function openCopy(dir, name, tmpDir) {
  const src = path.join(dir, name);
  let st;
  try { st = fs.statSync(src); } catch (e) { throw new LibraryError("no " + name + " in " + dir + "."); }
  // One copy per library (the name carries a hash of its folder).
  const dst = path.join(tmpDir || os.tmpdir(), "llmchat_zotero_" + require("crypto").createHash("md5").update(dir).digest("hex").slice(0, 8) + "_" + name);
  let have = null;
  try { have = fs.statSync(dst); } catch (e) { /* no copy yet */ }
  if (!have || have.size !== st.size || Math.abs(have.mtimeMs - st.mtimeMs) > 2) {
    const part = dst + ".part";
    fs.copyFileSync(src, part);
    fs.utimesSync(part, st.atime, st.mtime);
    fs.renameSync(part, dst);
  }
  return new (sqlite().DatabaseSync)(dst, { readOnly: true });
}

// ---------- the library's tables ----------

const FIELDS = ["title", "date", "DOI", "publicationTitle", "abstractNote", "url", "journalAbbreviation"];
const marks = (n) => Array(n).fill("?").join(",");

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
  for (const r of db.prepare(
    "select ci.itemID, c.collectionName from collectionItems ci join collections c on c.collectionID = ci.collectionID " +
    "where ci.itemID in (" + marks(ids.length) + ")").all(...ids)) {
    (out[r.itemID].collections = out[r.itemID].collections || []).push(r.collectionName);
  }
  for (const r of db.prepare("select itemID, key from items where itemID in (" + marks(ids.length) + ")").all(...ids)) out[r.itemID].key = r.key;
  return out;
}

// {parentItemID: {id, key}} for stored PDFs.
function attachmentsOf(db, parents) {
  const out = {};
  if (!parents.length) return out;
  for (const r of db.prepare(
    "select a.itemID, a.parentItemID, i.key from itemAttachments a join items i on i.itemID = a.itemID " +
    "where a.parentItemID in (" + marks(parents.length) + ") and a.contentType = 'application/pdf' and a.path like 'storage:%'").all(...parents)) {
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

function words(text, limit = 12) {
  const out = [];
  const seen = new Set();
  for (const w of String(text).match(/[A-Za-z0-9][A-Za-z0-9'-]+/g) || []) {
    const k = w.toLowerCase();
    if (STOP.has(k) || seen.has(k) || k.length < 3) continue;
    seen.add(k);
    out.push(w);
  }
  return out.slice(0, limit);
}

// Attachment ids whose PDF text matches, best first, and the expression that matched.
function fulltextMatches(dir, tmpDir, query, limit) {
  const ws = words(query);
  if (!ws.length) return { ids: [], expr: "" };
  let db;
  try { db = openCopy(dir, "fulltext.sqlite", tmpDir); } catch (e) { return { ids: [], expr: "" }; }
  try {
    for (const n of [ws.length, Math.max(1, Math.floor(ws.length / 2)), 2, 1]) {
      if (n > ws.length) continue;
      const expr = ws.slice(0, n).map((w) => '"' + w.replace(/"/g, "") + '"').join(" AND ");
      let rows;
      try {
        rows = db.prepare("select rowid from fulltextContent where fulltextContent match ? order by bm25(fulltextContent) limit ?").all(expr, limit * 4);
      } catch (e) { continue; }
      if (rows.length) return { ids: rows.map((r) => Number(r.rowid)), expr };
    }
    return { ids: [], expr: ws.join(" AND ") };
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
  const q = String(args.query == null ? "" : args.query).split(/\s+/).filter(Boolean).join(" ");
  if (q.length < 3) throw new LibraryError("give at least a word or two to search for.");
  let limit = parseInt(args.limit, 10);
  limit = Number.isFinite(limit) ? Math.max(1, Math.min(limit, LIBRARY_LIMITS.maxResults)) : 8;
  const db = openCopy(o.dir, "zotero.sqlite", o.tmpDir);
  try {
    const trash = trashed(db);
    let wanted = null;
    if (args.collection) {
      const c = String(args.collection).trim().toLowerCase();
      const all = db.prepare("select collectionID, collectionName from collections").all();
      const found = all.find((r) => r.collectionName.toLowerCase() === c) || all.find((r) => r.collectionName.toLowerCase().includes(c));
      if (!found) throw new LibraryError("no collection matching " + JSON.stringify(String(args.collection)) + "; the collections are " + JSON.stringify(all.map((r) => r.collectionName).sort()) + ".");
      const hit = found.collectionID;
      wanted = new Set(db.prepare("select itemID from collectionItems where collectionID = ?").all(hit).map((r) => r.itemID));
    }
    const { ids: ranked, expr } = fulltextMatches(o.dir, o.tmpDir, q, limit);
    const order = [];
    const seen = new Set();
    if (ranked.length) {
      const link = {};
      for (const r of db.prepare("select itemID, parentItemID from itemAttachments where itemID in (" + marks(ranked.length) + ")").all(...ranked)) link[r.itemID] = r.parentItemID;
      for (const aid of ranked) {
        const pid = link[aid];
        if (pid && !seen.has(pid) && !trash.has(pid)) { seen.add(pid); order.push(pid); }
      }
    }
    // metadata too, so a paper with no stored PDF can still be found
    const metaIds = db.prepare(
      "select distinct d.itemID from itemData d join fields f on f.fieldID = d.fieldID join itemDataValues v on v.valueID = d.valueID " +
      "where f.fieldName in ('title', 'abstractNote') and v.value like ? limit 200").all("%" + q + "%").map((r) => r.itemID);
    for (const w of words(q, 4)) {
      metaIds.push(...db.prepare("select distinct ic.itemID from itemCreators ic join creators c on c.creatorID = ic.creatorID where c.lastName like ? limit 50").all(w + "%").map((r) => r.itemID));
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
    if (!papers.length) {
      return { ok: true, summary: "No papers", text: "Nothing in the library matches " + JSON.stringify(q) + (args.collection ? " in collection " + args.collection : "") +
        ". The full-text index covers only PDFs Zotero has processed; try fewer or more distinctive words." };
    }
    return {
      ok: true, summary: papers.length + (papers.length === 1 ? " paper" : " papers"),
      text: JSON.stringify({ found: papers.length, matched_on: expr || "titles, abstracts and authors only", papers,
        next: "read_library_paper with a key and a question returns the passages that answer it" }, null, 1),
    };
  } finally { db.close(); }
}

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
        if (p && p.parentItemID) iid = p.parentItemID;
      }
      return { id: iid, meta: metaOf(db, [iid])[iid] };
    }
  }
  const ids = db.prepare(
    "select d.itemID from itemData d join fields f on f.fieldID = d.fieldID join itemDataValues v on v.valueID = d.valueID " +
    "where f.fieldName in ('DOI', 'title') and lower(v.value) like ? limit 60").all("%" + s.toLowerCase() + "%")
    .map((r) => r.itemID).filter((i) => !trash.has(i) && real.has(i));
  if (!ids.length) throw new LibraryError("no paper in the library matches " + JSON.stringify(s) + "; search_library first and use the key it gives.");
  const meta = metaOf(db, ids);
  const best = ids.slice().sort((a, b) => (meta[a].title || "").length - (meta[b].title || "").length)[0];
  return { id: best, meta: meta[best] };
}

// PDF text reflowed into passages: single newlines are line wrap, blank lines are breaks.
function passagesOf(text) {
  const blocks = text.replace(/\r\n/g, "\n").replace(/ /g, " ").replace(/-\n(?=[a-z])/g, "").split(/\n\s*\n+/);
  const out = [];
  for (const b0 of blocks) {
    const b = b0.replace(/\s*\n\s*/g, " ").trim();
    if (b.length < 40) continue;
    for (let i = 0; i < b.length; i += LIBRARY_LIMITS.maxPassageChars) out.push(b.slice(i, i + LIBRARY_LIMITS.maxPassageChars));
  }
  return out;
}

// The k passages that best match the question, in the paper's order (BM25 over the passages).
function rankPassages(passages, question, k) {
  const q = words(question, 20).map((w) => w.toLowerCase());
  if (!q.length) return passages.map((_, i) => i).slice(0, k);
  const toks = passages.map((p) => (p.toLowerCase().match(/[a-z0-9][a-z0-9'-]+/g) || []));
  const avg = toks.reduce((n, t) => n + t.length, 0) / (toks.length || 1) || 1;
  const df = {};
  for (const w of q) df[w] = toks.filter((t) => t.includes(w)).length;
  const scores = toks.map((t) => {
    const tf = {};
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
  return (best.length ? best : passages.map((_, i) => i).slice(0, k)).sort((a, b) => a - b);
}

function readLibraryPaper(args, o) {
  const db = openCopy(o.dir, "zotero.sqlite", o.tmpDir);
  try {
    const { id, meta } = findItem(db, args.item);
    const atts = attachmentsOf(db, [id]);
    const head = [meta.title, [meta.publicationTitle, yearOf(meta)].filter(Boolean).join(" "), meta.DOI ? "doi:" + meta.DOI : "", "key " + meta.key].filter(Boolean).join(" -- ");
    const att = atts[id];
    if (!att) {
      if (meta.abstractNote) {
        return { ok: true, summary: "Abstract only", text: JSON.stringify({ paper: head, full_text: false, abstract: String(meta.abstractNote).slice(0, 2000),
          note: "this item has no stored PDF in the library, so only the abstract Zotero holds is available" }, null, 1) };
      }
      throw new LibraryError(head + ": no stored PDF and no abstract in the library.");
    }
    let text = "";
    if (/^[A-Z0-9]{8}$/.test(att.key)) {
      try { text = fs.readFileSync(path.join(o.dir, "storage", att.key, ".zotero-ft-cache"), "utf8").slice(0, LIBRARY_LIMITS.maxText); } catch (e) { text = ""; }
    }
    if (text.trim().length < 200) {
      return { ok: true, summary: "No text", text: JSON.stringify({ paper: head, full_text: false,
        note: "the PDF is in the library but Zotero has not indexed its text (it may be a scan without OCR)" }, null, 1) };
    }
    const passages = passagesOf(text);
    if (!passages.length) return { ok: true, summary: "No text", text: JSON.stringify({ paper: head, full_text: false, note: "no readable text in the PDF" }, null, 1) };
    const question = String(args.question == null ? "" : args.question).split(/\s+/).filter(Boolean).join(" ");
    const idx = rankPassages(passages, question, 6);
    return {
      ok: true, summary: idx.length + " of " + passages.length + " passages",
      text: JSON.stringify({ paper: head, full_text: true, collections: (meta.collections || []).slice(0, 4), passages_in_paper: passages.length,
        showing: question ? "the " + idx.length + " that best match " + JSON.stringify(question.slice(0, 140)) : "the first " + idx.length + " (no question given)",
        passages: idx.map((i) => passages[i]), note: "ask again with a different question to see other parts of the paper" }, null, 1),
    };
  } finally { db.close(); }
}

function listCollections(_args, o) {
  const db = openCopy(o.dir, "zotero.sqlite", o.tmpDir);
  try {
    const trash = trashed(db);
    const rows = db.prepare("select collectionID, collectionName from collections order by collectionName").all().map((r) => ({
      collection: r.collectionName,
      papers: db.prepare("select itemID from collectionItems where collectionID = ?").all(r.collectionID).filter((x) => !trash.has(x.itemID)).length,
    }));
    const total = db.prepare("select count(*) as n from items i join itemTypes t on t.itemTypeID = i.itemTypeID where t.typeName in " +
      "('journalArticle', 'preprint', 'bookSection', 'book', 'conferencePaper', 'thesis', 'report')").get().n;
    const pdfs = db.prepare("select count(*) as n from itemAttachments where contentType = 'application/pdf' and path like 'storage:%'").get().n;
    return { ok: true, summary: rows.length + " collections", text: JSON.stringify({ collections: rows, papers_in_library: total, stored_pdfs: pdfs,
      note: "pass a collection name to search_library to look only inside it" }, null, 1) };
  } finally { db.close(); }
}

// One call. opts: { dir } the Zotero folder (findLibrary), tmpDir for the copies (tests).
async function runLibraryTool(name, args, opts) {
  const o = Object.assign({}, opts);
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  try {
    if (!o.dir) throw new LibraryError("no Zotero library was found on this computer.");
    if (name === "search_library") return searchLibrary(a, o);
    if (name === "read_library_paper") return readLibraryPaper(a, o);
    if (name === "list_library_collections") return listCollections(a, o);
    throw new LibraryError("there is no such library tool.");
  } catch (e) {
    const known = e instanceof LibraryError;
    return { ok: false, summary: known ? "Not found" : "Failed", text: "Error: " + (known ? e.message : "the library could not be read (" + String((e && e.message) || e).slice(0, 200) + ").") };
  }
}

module.exports = { LIBRARY_TOOL_DEFS, LIBRARY_TOOL_NAMES, LIBRARY_LIMITS, findLibrary, runLibraryTool, passagesOf, rankPassages, words };
