"use strict";
// Where the chats live: files in the app's data folder, not the page's localStorage (which has
// a fixed size and no backup). Main process only; the page reaches it through preload.js.
//
//   <userData>/chats/conversations.json, presets.json   what the app reads at start
//   <userData>/chat-backups/                            copies, kept for a while
//
// A file is written to a temporary name and renamed, so a crash leaves the old file, not half
// of a new one. Two kinds of copies are made on the way:
//   - the first save of each day copies the file as it was (kept: the last 14 days);
//   - a save that would make the file less than half its size copies it first (kept: the last
//     5), because losing most of the chats in one write is what a bug looks like.
// Nothing here ever deletes a chat file itself.

const path = require("path");
const nodefs = require("fs");

const KEYS = ["conversations", "presets"];
const DAILY_KEEP = 14;
const SHRINK_KEEP = 5;
const SHRINK_MIN_BYTES = 20000; // below this a halving is a person deleting a chat, not a bug
const SHRINK_GAP_MS = 10 * 60 * 1000;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/;

function pad(n, w) { return String(n).padStart(w || 2, "0"); }
function dayOf(d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
function stampOf(d) { return dayOf(d) + "T" + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()); }

function createStore(opts) {
  const fs = opts.fs || nodefs;
  const now = opts.now || (() => new Date());
  const dataDir = path.join(opts.dir, "chats");
  const backupDir = path.join(opts.dir, "chat-backups");
  let lastShrink = 0;

  const fileOf = (key) => {
    if (!KEYS.includes(key)) throw new Error("unknown data " + key);
    return path.join(dataDir, key + ".json");
  };
  const mkdirs = () => { fs.mkdirSync(dataDir, { recursive: true }); fs.mkdirSync(backupDir, { recursive: true }); };
  const isList = (text) => { try { return Array.isArray(JSON.parse(text)); } catch (e) { return false; } };

  function prune() {
    let names = [];
    try { names = fs.readdirSync(backupDir); } catch (e) { return; }
    for (const [prefix, keep] of [["daily-", DAILY_KEEP], ["shrink-", SHRINK_KEEP]]) {
      // Names carry their date, so the newest sort last. Each key is pruned on its own.
      for (const key of KEYS) {
        const mine = names.filter((n) => n.startsWith(prefix + key + "-")).sort();
        for (const old of mine.slice(0, Math.max(0, mine.length - keep))) {
          try { fs.unlinkSync(path.join(backupDir, old)); } catch (e) { /* in use: next time */ }
        }
      }
    }
  }

  // The first save of a day: copy the file as it is now.
  function dailyCopy(key, file) {
    const name = "daily-" + key + "-" + dayOf(now()) + ".json";
    const to = path.join(backupDir, name);
    if (fs.existsSync(to) || !fs.existsSync(file)) return;
    fs.copyFileSync(file, to);
  }

  // What the page reads at start. A file that is missing gives null (the page then moves what
  // it had in localStorage over). A file that cannot be read as a list of chats is set aside
  // under another name, so that the next save does not write over it.
  function load() {
    const out = { dir: dataDir, backups: backupDir, notice: "" };
    try { mkdirs(); } catch (e) { return Object.assign(out, { error: String(e.message || e) }); }
    for (const key of KEYS) {
      const file = fileOf(key);
      let text = null;
      try { text = fs.readFileSync(file, "utf8"); }
      catch (e) { if (e.code !== "ENOENT") out.notice = "Could not read " + key + ".json: " + e.message; }
      if (text !== null && !isList(text)) {
        const aside = path.join(dataDir, key + ".damaged-" + stampOf(now()) + ".json");
        try { fs.renameSync(file, aside); } catch (e) { /* leave it */ }
        out.notice = "The saved " + key + " file could not be read. It was kept as " + path.basename(aside) + ".";
        text = null;
      }
      out[key] = text;
      if (text !== null) { try { dailyCopy(key, file); } catch (e) { /* a missing copy is not a reason to stop */ } }
    }
    try { prune(); } catch (e) { /* ignore */ }
    return out;
  }

  function save(key, text) {
    try {
      const file = fileOf(key);
      if (typeof text !== "string" || !isList(text)) return { ok: false, error: "Not a list of " + key + "." };
      mkdirs();
      let old = null;
      try { old = fs.statSync(file); } catch (e) { /* first write */ }
      if (old) {
        dailyCopy(key, file);
        const t = now().getTime();
        if (old.size >= SHRINK_MIN_BYTES && Buffer.byteLength(text) < old.size / 2 && t - lastShrink > SHRINK_GAP_MS) {
          fs.copyFileSync(file, path.join(backupDir, "shrink-" + key + "-" + stampOf(now()) + ".json"));
          lastShrink = t;
        }
      }
      const tmp = file + ".tmp";
      fs.writeFileSync(tmp, text, "utf8");
      fs.renameSync(tmp, file);
      prune();
      return { ok: true, bytes: Buffer.byteLength(text) };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  // The copies, newest first, for the list in Settings.
  function listBackups() {
    let names = [];
    try { names = fs.readdirSync(backupDir); } catch (e) { return []; }
    const out = [];
    for (const name of names) {
      const m = /^(daily|shrink)-(conversations|presets)-(\d{4}-\d{2}-\d{2})(?:T(\d{2})(\d{2})(\d{2}))?\.json$/.exec(name);
      if (!m) continue;
      let size = 0;
      try { size = fs.statSync(path.join(backupDir, name)).size; } catch (e) { continue; }
      const when = m[4] ? m[3] + " " + m[4] + ":" + m[5] : m[3];
      out.push({ name, kind: m[1], key: m[2], when, size });
    }
    return out.sort((a, b) => (a.name < b.name ? 1 : -1));
  }

  // The text of one copy. The name must be a plain file name that is in the list.
  function readBackup(name) {
    if (typeof name !== "string" || !NAME.test(name) || !listBackups().some((b) => b.name === name)) {
      return { ok: false, error: "No such backup." };
    }
    try { return { ok: true, text: fs.readFileSync(path.join(backupDir, name), "utf8") }; }
    catch (e) { return { ok: false, error: String(e.message || e) }; }
  }

  return { load, save, listBackups, readBackup, dataDir, backupDir };
}

module.exports = { createStore, KEYS, DAILY_KEEP, SHRINK_KEEP };
