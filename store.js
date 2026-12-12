"use strict";
// Where the chats live: files in the app's data folder, not the page's localStorage (which has
// a fixed size and no backup). Main process only; the page reaches it through preload.js.
//
//   <userData>/chats/conversations.json, presets.json   what the app reads at start
//   <userData>/chat-backups/                            copies, kept for a while
//
// A file is written to a temporary name, flushed to disk and renamed, so a crash or a power cut
// leaves the old file, not half of a new one. Two kinds of copies are made on the way (each
// under a temporary name too, so that a copy cut short is not taken for a finished one):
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
// A file that antivirus, a sync client or a backup tool holds for a moment is tried again.
const READ_TRIES = 4;
const READ_WAIT_MS = 60;
const BUSY = new Set(["EBUSY", "EPERM", "EACCES", "EAGAIN", "EMFILE", "ENFILE"]);

function pad(n, w) { return String(n).padStart(w || 2, "0"); }
function sleepNow(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch (e) { /* no wait: try again at once */ }
}
// Some Windows tools put a byte order mark in front of a JSON file; JSON.parse does not accept it.
const stripBom = (text) => (typeof text === "string" && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
function dayOf(d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
function stampOf(d) { return dayOf(d) + "T" + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()); }

// opts.platform: the platform the files are written for (default: the real one, read here). On macOS the
// chats are written for their owner only (folders 0700, files 0600): a Time Machine disk, an external
// drive or a sync folder that holds a copy of the app's data would otherwise show them to every
// account that can read it. Elsewhere nothing is asked of the system, so the calls are as they were.
function createStore(opts) {
  const fs = opts.fs || nodefs;
  const mac = (opts.platform || process.platform) === "darwin";
  const now = opts.now || (() => new Date());
  const sleep = opts.sleep || sleepNow;
  const dataDir = path.join(opts.dir, "chats");
  const backupDir = path.join(opts.dir, "chat-backups");
  let lastShrink = 0;
  // A file that exists but could not be read, or could not be set aside, is not written over:
  // key -> what to tell the page. Only the next load() can lift it (it is the page's start).
  const blocked = new Map();

  const fileOf = (key) => {
    if (!KEYS.includes(key)) throw new Error("unknown data " + key);
    return path.join(dataDir, key + ".json");
  };
  const dirOpts = mac ? { recursive: true, mode: 0o700 } : { recursive: true };
  const mkdirs = () => { fs.mkdirSync(dataDir, dirOpts); fs.mkdirSync(backupDir, dirOpts); };
  const isList = (text) => { try { return Array.isArray(JSON.parse(stripBom(text))); } catch (e) { return false; } };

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

  // A copy is made under a temporary name and renamed when whole, so that a copy cut short (a
  // full disk) is never taken for a finished one: if the name exists, the copy is complete.
  function copyWhole(from, to) {
    const tmp = to + ".tmp";
    try {
      fs.copyFileSync(from, tmp);
      if (mac) { try { fs.chmodSync(tmp, 0o600); } catch (e) { /* the copy is made; its mode stays as it is */ } }
      fs.renameSync(tmp, to);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (e2) { /* nothing was made */ }
      throw e;
    }
  }

  // The first save of a day: copy the file as it is now.
  function dailyCopy(key, file) {
    const name = "daily-" + key + "-" + dayOf(now()) + ".json";
    const to = path.join(backupDir, name);
    if (fs.existsSync(to) || !fs.existsSync(file)) return;
    copyWhole(file, to);
  }

  // The text of a file for load(): tried again when it is busy for a moment. Returns
  // { text } (null if the file is not there) or { error } when it cannot be read.
  function readFile(file) {
    for (let n = 1; ; n++) {
      try { return { text: stripBom(fs.readFileSync(file, "utf8")) }; }
      catch (e) {
        if (e && e.code === "ENOENT") return { text: null };
        if (!(e && BUSY.has(e.code)) || n >= READ_TRIES) return { error: e };
        sleep(READ_WAIT_MS);
      }
    }
  }

  // What the page reads at start. A file that is missing gives null (the page then moves what
  // it had in localStorage over). A file that cannot be read as a list of chats is set aside
  // under another name (renamed, or copied if it cannot be renamed), so that the next save does
  // not write over it. A file that is there but cannot be read, or cannot be set aside, also
  // gives null, but is named in `unreadable`, and save() will not write it until the next load():
  // it is not "missing", and the old copy the page may have must not replace it.
  function load() {
    const out = { dir: dataDir, backups: backupDir, notice: "", unreadable: [] };
    const note = (msg) => { out.notice = out.notice ? out.notice + " " + msg : msg; };
    blocked.clear();
    try { mkdirs(); } catch (e) { return Object.assign(out, { error: String(e.message || e) }); }
    for (const key of KEYS) {
      const file = fileOf(key);
      const read = readFile(file);
      let text = read.text === undefined ? null : read.text;
      if (read.error) {
        const why = String((read.error && read.error.message) || read.error);
        blocked.set(key, key + ".json could not be read when the app started (" + why + "), so it is not being written over. Restart the app.");
        out.unreadable.push(key);
        note("Could not read " + key + ".json: " + why + ". Nothing will be saved to it until the app is restarted.");
      } else if (text !== null && !isList(text)) {
        const aside = path.join(dataDir, key + ".damaged-" + stampOf(now()) + ".json");
        let kept = false;
        try { fs.renameSync(file, aside); kept = true; }
        catch (e) { try { fs.copyFileSync(file, aside); kept = true; } catch (e2) { /* told below */ } }
        if (kept) note("The saved " + key + " file could not be read. It was kept as " + path.basename(aside) + ".");
        else {
          blocked.set(key, key + ".json is damaged and could not be set aside, so it is not being written over. Restart the app.");
          out.unreadable.push(key);
          note("The saved " + key + " file could not be read, and it could not be set aside, so it is left as it is and nothing will be saved to it until the app is restarted.");
        }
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
      if (blocked.has(key)) return { ok: false, error: blocked.get(key) };
      if (typeof text !== "string" || !isList(text)) return { ok: false, error: "Not a list of " + key + "." };
      mkdirs();
      let old = null;
      try { old = fs.statSync(file); } catch (e) { /* first write */ }
      if (old) {
        // The day's copy is for a bad day; not being able to make it must not stop today's save.
        try { dailyCopy(key, file); } catch (e) { /* as in load() */ }
        const t = now().getTime();
        // The copy before a big cut is different: if it cannot be made, the save does not go on.
        if (old.size >= SHRINK_MIN_BYTES && Buffer.byteLength(text) < old.size / 2 && t - lastShrink > SHRINK_GAP_MS) {
          copyWhole(file, path.join(backupDir, "shrink-" + key + "-" + stampOf(now()) + ".json"));
          lastShrink = t;
        }
      }
      const tmp = file + ".tmp";
      // Flushed to disk before the rename, so that a power cut cannot leave the new name on an
      // empty file. (On macOS fsync leaves the drive's own cache alone, as F_FULLFSYNC would not:
      // flushed as far as the system allows, and the rename after it still keeps the old file
      // whole until the new one is complete.)
      const fd = mac ? fs.openSync(tmp, "w", 0o600) : fs.openSync(tmp, "w");
      try { fs.writeFileSync(fd, text, "utf8"); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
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
    const rows = [];
    for (const name of names) {
      const m = /^(daily|shrink)-(conversations|presets)-(\d{4}-\d{2}-\d{2})(?:T(\d{2})(\d{2})(\d{2}))?\.json$/.exec(name);
      if (!m) continue;
      let size = 0;
      try { size = fs.statSync(path.join(backupDir, name)).size; } catch (e) { continue; }
      const when = m[4] ? m[3] + " " + m[4] + ":" + m[5] : m[3];
      // A daily copy has no time in its name: it counts as the start of its day.
      const stamp = m[3] + "T" + (m[4] ? m[4] + m[5] + m[6] : "000000");
      rows.push({ stamp, item: { name, kind: m[1], key: m[2], when, size } });
    }
    // By date and time, not by name (which would group by "daily-" and "shrink-" first); chats
    // before presets within the same moment.
    rows.sort((a, b) => (a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1
      : KEYS.indexOf(a.item.key) - KEYS.indexOf(b.item.key) || (a.item.name < b.item.name ? 1 : -1)));
    return rows.map((r) => r.item);
  }

  // The text of one copy. The name must be a plain file name that is in the list.
  function readBackup(name) {
    if (typeof name !== "string" || !NAME.test(name) || !listBackups().some((b) => b.name === name)) {
      return { ok: false, error: "No such backup." };
    }
    try { return { ok: true, text: stripBom(fs.readFileSync(path.join(backupDir, name), "utf8")) }; }
    catch (e) { return { ok: false, error: String(e.message || e) }; }
  }

  return { load, save, listBackups, readBackup, dataDir, backupDir };
}

module.exports = { createStore, KEYS, DAILY_KEEP, SHRINK_KEEP };
