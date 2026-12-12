"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createStore, DAILY_KEEP, SHRINK_KEEP } = require("../store");
const DataIO = require("../dataio");

// The real path of the temp folder: on a Mac os.tmpdir() is a link (/var is /private/var).
function tmp() { return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-store-"))); }
function clockAt(iso) { const c = { t: new Date(iso) }; c.now = () => new Date(c.t); return c; }
const chat = (id, n) => ({ id, title: "Chat " + id, messages: Array.from({ length: n || 1 }, (_, i) => ({ role: "user", content: "message " + i + " " + "x".repeat(50) })) });
const list = (...cs) => JSON.stringify(cs);

test("a new profile has no files, and the first save is written and read back", () => {
  const dir = tmp();
  const s = createStore({ dir, now: clockAt("2026-12-10T10:00:00").now });
  const first = s.load();
  assert.equal(first.conversations, null);
  assert.equal(first.presets, null);
  assert.equal(first.notice, "");
  assert.deepEqual(s.save("conversations", list(chat(1))), { ok: true, bytes: Buffer.byteLength(list(chat(1))) });
  assert.equal(s.load().conversations, list(chat(1)));
  assert.equal(fs.existsSync(path.join(dir, "chats", "conversations.json.tmp")), false, "no temporary file is left");
});

test("only a list is written; anything else is refused and the file stays", () => {
  const dir = tmp();
  const s = createStore({ dir, now: clockAt("2026-12-10T10:00:00").now });
  s.save("conversations", list(chat(1)));
  assert.equal(s.save("conversations", "{}").ok, false);
  assert.equal(s.save("conversations", "not json").ok, false);
  assert.equal(s.save("conversations", null).ok, false);
  assert.equal(s.save("other", "[]").ok, false);
  assert.equal(s.load().conversations, list(chat(1)));
});

test("a damaged file is set aside and not written over", () => {
  const dir = tmp();
  const s = createStore({ dir, now: clockAt("2026-12-10T10:00:00").now });
  s.load();
  fs.writeFileSync(path.join(dir, "chats", "conversations.json"), "[{\"id\":1,", "utf8");
  const r = s.load();
  assert.equal(r.conversations, null);
  assert.match(r.notice, /could not be read.*conversations\.damaged-2026-12-10T100000\.json/);
  const files = fs.readdirSync(path.join(dir, "chats"));
  assert.ok(files.includes("conversations.damaged-2026-12-10T100000.json"));
  assert.equal(files.includes("conversations.json"), false);
});

test("the first save of a day copies the file as it was; the second does not", () => {
  const dir = tmp();
  const c = clockAt("2026-12-10T09:00:00");
  const s = createStore({ dir, now: c.now });
  s.save("conversations", list(chat(1)));
  s.save("conversations", list(chat(1), chat(2)));
  const b = path.join(dir, "chat-backups");
  assert.deepEqual(fs.readdirSync(b), ["daily-conversations-2026-12-10.json"]);
  assert.equal(fs.readFileSync(path.join(b, "daily-conversations-2026-12-10.json"), "utf8"), list(chat(1)), "the state before that day's first change");
  s.save("conversations", list(chat(1), chat(2), chat(3)));
  assert.equal(fs.readFileSync(path.join(b, "daily-conversations-2026-12-10.json"), "utf8"), list(chat(1)), "not replaced the same day");
  c.t = new Date("2026-12-11T09:00:00");
  s.save("conversations", list(chat(1), chat(2), chat(3), chat(4)));
  assert.deepEqual(fs.readdirSync(b).sort(), ["daily-conversations-2026-12-10.json", "daily-conversations-2026-12-11.json"]);
  assert.equal(fs.readFileSync(path.join(b, "daily-conversations-2026-12-11.json"), "utf8"), list(chat(1), chat(2), chat(3)));
});

test("loading also makes the day's copy, so a day with no change is still covered", () => {
  const dir = tmp();
  const c = clockAt("2026-12-10T09:00:00");
  const s = createStore({ dir, now: c.now });
  s.save("conversations", list(chat(1)));
  c.t = new Date("2026-12-12T08:00:00");
  s.load();
  assert.ok(fs.existsSync(path.join(dir, "chat-backups", "daily-conversations-2026-12-12.json")));
});

test("only the last 14 daily copies are kept", () => {
  const dir = tmp();
  const c = clockAt("2026-11-01T09:00:00");
  const s = createStore({ dir, now: c.now });
  for (let d = 0; d < DAILY_KEEP + 6; d++) {
    c.t = new Date(2026, 10, 1 + d, 9, 0, 0);
    s.save("conversations", list(chat(1, d + 1)));
  }
  const names = fs.readdirSync(path.join(dir, "chat-backups")).filter((n) => n.startsWith("daily-conversations"));
  assert.equal(names.length, DAILY_KEEP);
  assert.equal(names.sort()[0], "daily-conversations-2026-11-07.json", "the oldest were removed, not the newest");
});

test("a save that would cut a large file to under half first copies it", () => {
  const dir = tmp();
  const c = clockAt("2026-12-10T09:00:00");
  const s = createStore({ dir, now: c.now });
  const big = list(chat(1, 200), chat(2, 200));
  assert.ok(big.length > 20000);
  s.save("conversations", big);
  s.save("conversations", list(chat(2, 1)));
  const shrink = fs.readdirSync(path.join(dir, "chat-backups")).filter((n) => n.startsWith("shrink-"));
  assert.equal(shrink.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, "chat-backups", shrink[0]), "utf8"), big);
  // A second cut within ten minutes does not make another copy; ten minutes on, it does.
  s.save("conversations", list(chat(3, 300)));
  s.save("conversations", list(chat(4, 1)));
  assert.equal(fs.readdirSync(path.join(dir, "chat-backups")).filter((n) => n.startsWith("shrink-")).length, 1);
  c.t = new Date("2026-12-10T09:20:00");
  s.save("conversations", list(chat(5, 300)));
  s.save("conversations", list(chat(6, 1)));
  assert.equal(fs.readdirSync(path.join(dir, "chat-backups")).filter((n) => n.startsWith("shrink-")).length, 2);
});

test("a small file that halves (one chat deleted) is not a shrink", () => {
  const dir = tmp();
  const s = createStore({ dir, now: clockAt("2026-12-10T09:00:00").now });
  s.save("conversations", list(chat(1), chat(2)));
  s.save("conversations", list(chat(1)));
  assert.equal(fs.readdirSync(path.join(dir, "chat-backups")).filter((n) => n.startsWith("shrink-")).length, 0);
});

test("only the last 5 shrink copies are kept", () => {
  const dir = tmp();
  const c = clockAt("2026-12-10T09:00:00");
  const s = createStore({ dir, now: c.now });
  for (let i = 0; i < SHRINK_KEEP + 3; i++) {
    c.t = new Date(2026, 11, 10, 9, i * 20, 0);
    s.save("conversations", list(chat(100 + i, 300)));
    s.save("conversations", list(chat(1, 1)));
  }
  assert.equal(fs.readdirSync(path.join(dir, "chat-backups")).filter((n) => n.startsWith("shrink-")).length, SHRINK_KEEP);
});

test("the backups are listed newest first and can be read by name only", () => {
  const dir = tmp();
  const c = clockAt("2026-12-10T09:00:00");
  const s = createStore({ dir, now: c.now });
  s.save("conversations", list(chat(1)));
  s.save("conversations", list(chat(1), chat(2)));
  c.t = new Date("2026-12-11T09:00:00");
  s.save("conversations", list(chat(1), chat(2), chat(3)));
  const l = s.listBackups();
  assert.deepEqual(l.map((b) => b.name), ["daily-conversations-2026-12-11.json", "daily-conversations-2026-12-10.json"]);
  assert.equal(l[0].kind, "daily");
  assert.equal(l[0].when, "2026-12-11");
  const r = s.readBackup("daily-conversations-2026-12-10.json");
  assert.deepEqual(r, { ok: true, text: list(chat(1)) });
  for (const bad of ["../chats/conversations.json", "..\\x.json", "conversations.json", "daily-conversations-2026-12-10.json/..", "", null, 5]) {
    assert.equal(s.readBackup(bad).ok, false, String(bad));
  }
  fs.writeFileSync(path.join(dir, "chat-backups", "notes.json"), "[]");
  assert.equal(s.readBackup("notes.json").ok, false, "a file that is not a backup of ours");
});

test("a backup can be imported into the chats that are there without losing any", () => {
  const dir = tmp();
  const c = clockAt("2026-12-10T09:00:00");
  const s = createStore({ dir, now: c.now });
  s.save("conversations", list(chat(1), chat(2)));
  s.save("conversations", list(chat(1))); // chat 2 deleted by mistake
  const back = s.readBackup("daily-conversations-2026-12-10.json");
  const parsed = DataIO.parseImport(back.text);
  const merged = DataIO.mergeConversations(JSON.parse(s.load().conversations), parsed.conversations, () => 99);
  assert.deepEqual(merged.list.map((x) => x.id), [1, 2]);
  assert.equal(merged.added, 1);
  assert.equal(merged.same, 1);
});

// ---------- files that cannot be read, copied or written ----------

const BOM = String.fromCharCode(0xfeff);
const fault = (code, msg) => Object.assign(new Error(code + ": " + msg), { code });
// The real fs with some calls replaced, to make a file busy, a copy fail, or to watch the order of calls.
const withFs = (over) => Object.assign({}, fs, over);
const noSleep = () => {};
const chatsDir = (dir) => path.join(dir, "chats");
const backupsDir = (dir) => path.join(dir, "chat-backups");

test("a file that exists but cannot be read is not 'missing': nothing is written over it until it can be read", () => {
  const dir = tmp();
  const c = clockAt("2026-12-10T10:00:00");
  const good = createStore({ dir, now: c.now });
  good.save("conversations", list(chat(1), chat(2)));
  good.save("presets", JSON.stringify([{ name: "p", text: "t" }]));
  let locked = true;
  const flaky = withFs({
    readFileSync(p, enc) {
      if (locked && /(conversations|presets)\.json$/.test(String(p))) throw fault("EBUSY", "resource busy or locked");
      return fs.readFileSync(p, enc);
    },
  });
  const s = createStore({ dir, now: c.now, fs: flaky, sleep: noSleep });
  const r = s.load();
  assert.equal(r.conversations, null);
  assert.equal(r.presets, null);
  assert.deepEqual(r.unreadable, ["conversations", "presets"], "the page can tell this from a file that is not there");
  assert.match(r.notice, /Could not read.*EBUSY/);
  const refused = s.save("conversations", list(chat(9)));
  assert.equal(refused.ok, false);
  assert.match(refused.error, /conversations\.json.*restart/i);
  assert.equal(s.save("presets", "[]").ok, false);
  assert.equal(fs.readFileSync(path.join(chatsDir(dir), "conversations.json"), "utf8"), list(chat(1), chat(2)), "the file is as it was");
  locked = false;
  const again = s.load();
  assert.equal(again.conversations, list(chat(1), chat(2)));
  assert.deepEqual(again.unreadable, []);
  assert.equal(s.save("conversations", list(chat(1), chat(2), chat(3))).ok, true, "a load that could read lifts the block");
});

test("a file that is busy for a moment is read on a later try", () => {
  const dir = tmp();
  const c = clockAt("2026-12-10T10:00:00");
  createStore({ dir, now: c.now }).save("conversations", list(chat(1)));
  let busy = 2;
  const sleeps = [];
  const flaky = withFs({
    readFileSync(p, enc) {
      if (busy > 0 && /conversations\.json$/.test(String(p))) { busy--; throw fault("EPERM", "operation not permitted"); }
      return fs.readFileSync(p, enc);
    },
  });
  const r = createStore({ dir, now: c.now, fs: flaky, sleep: (ms) => sleeps.push(ms) }).load();
  assert.equal(r.conversations, list(chat(1)));
  assert.deepEqual(r.unreadable, []);
  assert.equal(r.notice, "");
  assert.equal(sleeps.length, 2, "it waited between the tries");
});

test("a file that is simply not there is still 'missing' and is not blocked", () => {
  const s = createStore({ dir: tmp(), now: clockAt("2026-12-10T10:00:00").now, sleep: noSleep });
  const r = s.load();
  assert.deepEqual(r.unreadable, []);
  assert.equal(s.save("conversations", list(chat(1))).ok, true);
});

test("a damaged file whose set-aside rename fails is copied instead, and the notice says only what is true", () => {
  const dir = tmp();
  const c = clockAt("2026-12-10T10:00:00");
  createStore({ dir, now: c.now }).load();
  const file = path.join(chatsDir(dir), "conversations.json");
  const damaged = "[{\"id\":1,\"title\":\"recent\"},{\"id\":2,";
  fs.writeFileSync(file, damaged, "utf8");
  const stuck = withFs({
    renameSync(a, b) {
      if (/damaged/.test(String(b))) throw fault("EPERM", "operation not permitted");
      return fs.renameSync(a, b);
    },
  });
  const s = createStore({ dir, now: c.now, fs: stuck, sleep: noSleep });
  const r = s.load();
  const aside = path.join(chatsDir(dir), "conversations.damaged-2026-12-10T100000.json");
  assert.equal(fs.readFileSync(aside, "utf8"), damaged, "the damaged bytes were copied");
  assert.match(r.notice, /kept as conversations\.damaged-2026-12-10T100000\.json/);
  assert.equal(r.conversations, null);
  assert.deepEqual(r.unreadable, []);
  assert.equal(s.save("conversations", list(chat(5))).ok, true);
  assert.equal(fs.readFileSync(aside, "utf8"), damaged, "and the copy is still there after the file is written over");
});

test("a damaged file that can be neither renamed nor copied is not written over", () => {
  const dir = tmp();
  const c = clockAt("2026-12-10T10:00:00");
  createStore({ dir, now: c.now }).load();
  const file = path.join(chatsDir(dir), "conversations.json");
  const damaged = "[{\"id\":1,\"title\":\"recent\"},{\"id\":2,";
  fs.writeFileSync(file, damaged, "utf8");
  const stuck = withFs({
    renameSync(a, b) { if (/damaged/.test(String(b))) throw fault("EPERM", "operation not permitted"); return fs.renameSync(a, b); },
    copyFileSync(a, b) { if (/damaged/.test(String(b))) throw fault("EPERM", "operation not permitted"); return fs.copyFileSync(a, b); },
  });
  const s = createStore({ dir, now: c.now, fs: stuck, sleep: noSleep });
  const r = s.load();
  assert.doesNotMatch(r.notice, /kept as/, "it must not claim a copy that does not exist");
  assert.match(r.notice, /could not be set aside/);
  assert.deepEqual(r.unreadable, ["conversations"]);
  const refused = s.save("conversations", list(chat(5)));
  assert.equal(refused.ok, false);
  assert.equal(fs.readFileSync(file, "utf8"), damaged, "the damaged file is left alone");
  // Next start, with the file free: it is set aside as usual.
  const r2 = createStore({ dir, now: c.now }).load();
  assert.match(r2.notice, /kept as conversations\.damaged-/);
  assert.equal(fs.existsSync(file), false);
});

test("a file that starts with a byte order mark is read, and handed over without it", () => {
  const dir = tmp();
  const c = clockAt("2026-12-10T10:00:00");
  createStore({ dir, now: c.now }).load();
  fs.writeFileSync(path.join(chatsDir(dir), "conversations.json"), BOM + list(chat(1)), "utf8");
  fs.writeFileSync(path.join(chatsDir(dir), "presets.json"), BOM + "[]", "utf8");
  const s = createStore({ dir, now: c.now });
  const r = s.load();
  assert.equal(r.notice, "");
  assert.equal(r.conversations, list(chat(1)));
  assert.equal(r.presets, "[]");
  assert.deepEqual(fs.readdirSync(chatsDir(dir)).filter((n) => n.includes("damaged")), []);
  assert.equal(s.save("conversations", list(chat(1), chat(2))).ok, true);
  assert.equal(fs.readFileSync(path.join(chatsDir(dir), "conversations.json"), "utf8").charCodeAt(0), "[".charCodeAt(0), "written back without it");
  // A backup that was saved with one reads without it too.
  fs.writeFileSync(path.join(backupsDir(dir), "daily-conversations-2026-12-01.json"), BOM + list(chat(7)), "utf8");
  assert.deepEqual(s.readBackup("daily-conversations-2026-12-01.json"), { ok: true, text: list(chat(7)) });
});

test("a daily copy that cannot be made does not stop the save", () => {
  const dir = tmp();
  const c = clockAt("2026-12-10T09:00:00");
  createStore({ dir, now: c.now }).save("conversations", list(chat(1)));
  c.t = new Date("2026-12-11T09:00:00");
  const broken = withFs({
    copyFileSync(a, b) { if (/chat-backups/.test(String(b))) throw fault("EPERM", "operation not permitted"); return fs.copyFileSync(a, b); },
  });
  const s = createStore({ dir, now: c.now, fs: broken });
  const r = s.save("conversations", list(chat(1), chat(2)));
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(path.join(chatsDir(dir), "conversations.json"), "utf8"), list(chat(1), chat(2)));
});

test("a daily copy that is cut short is not left behind as the day's copy", () => {
  const dir = tmp();
  const c = clockAt("2026-12-10T09:00:00");
  createStore({ dir, now: c.now }).save("conversations", list(chat(1)));
  c.t = new Date("2026-12-11T09:00:00");
  const cut = withFs({
    copyFileSync(a, b) {
      if (/chat-backups/.test(String(b))) { fs.writeFileSync(b, fs.readFileSync(a, "utf8").slice(0, 10)); throw fault("ENOSPC", "no space left on device"); }
      return fs.copyFileSync(a, b);
    },
  });
  assert.equal(createStore({ dir, now: c.now, fs: cut }).save("conversations", list(chat(1), chat(2))).ok, true);
  assert.deepEqual(fs.readdirSync(backupsDir(dir)).filter((n) => n.includes("2026-12-11")), [], "no half copy, no temporary file");
  // With room again, the next save makes the day's copy, whole.
  assert.equal(createStore({ dir, now: c.now }).save("conversations", list(chat(1), chat(2), chat(3))).ok, true);
  const text = fs.readFileSync(path.join(backupsDir(dir), "daily-conversations-2026-12-11.json"), "utf8");
  assert.equal(text, list(chat(1), chat(2)));
  assert.equal(Array.isArray(JSON.parse(text)), true);
});

test("a copy before a big cut that cannot be made stops that save, and leaves no half copy", () => {
  const dir = tmp();
  const c = clockAt("2026-12-10T09:00:00");
  const big = list(chat(1, 200), chat(2, 200));
  createStore({ dir, now: c.now }).save("conversations", big);
  const cut = withFs({
    copyFileSync(a, b) {
      if (/shrink-/.test(String(b))) { fs.writeFileSync(b, "[{"); throw fault("ENOSPC", "no space left on device"); }
      return fs.copyFileSync(a, b);
    },
  });
  const r = createStore({ dir, now: c.now, fs: cut }).save("conversations", list(chat(3, 1)));
  assert.equal(r.ok, false);
  assert.equal(fs.readFileSync(path.join(chatsDir(dir), "conversations.json"), "utf8"), big, "the big file is still the file");
  assert.deepEqual(fs.readdirSync(backupsDir(dir)).filter((n) => n.startsWith("shrink-")), []);
});

test("the new file is flushed to disk before it is renamed into place", () => {
  const dir = tmp();
  const calls = [];
  const spy = withFs({
    openSync(p, flags) { const fd = fs.openSync(p, flags); calls.push("open " + path.basename(String(p))); return fd; },
    fsyncSync(fd) { calls.push("fsync"); return fs.fsyncSync(fd); },
    closeSync(fd) { calls.push("close"); return fs.closeSync(fd); },
    renameSync(a, b) { calls.push("rename " + path.basename(String(a)) + " " + path.basename(String(b))); return fs.renameSync(a, b); },
  });
  const s = createStore({ dir, now: clockAt("2026-12-10T10:00:00").now, fs: spy });
  assert.equal(s.save("conversations", list(chat(1))).ok, true);
  const at = (what) => calls.indexOf(what);
  assert.ok(at("open conversations.json.tmp") >= 0, "the temporary file is opened by the store");
  assert.ok(at("fsync") > at("open conversations.json.tmp"), "flushed after it was written");
  assert.ok(at("close") > at("fsync"));
  assert.ok(at("rename conversations.json.tmp conversations.json") > at("close"), "and only then renamed");
  assert.equal(fs.readFileSync(path.join(chatsDir(dir), "conversations.json"), "utf8"), list(chat(1)));
});

test("the backups are listed newest first by their date, not by their name", () => {
  const dir = tmp();
  const s = createStore({ dir, now: clockAt("2026-12-10T09:00:00").now });
  s.load();
  const b = backupsDir(dir);
  for (const name of [
    "shrink-conversations-2026-12-01T100000.json",
    "daily-presets-2026-12-09.json",
    "daily-presets-2026-12-01.json",
    "daily-conversations-2026-12-09.json",
    "daily-conversations-2026-12-01.json",
    "shrink-presets-2026-12-09T080000.json",
    "shrink-conversations-2026-12-09T181500.json",
  ]) fs.writeFileSync(path.join(b, name), "[]");
  assert.deepEqual(s.listBackups().map((x) => x.name), [
    "shrink-conversations-2026-12-09T181500.json",
    "shrink-presets-2026-12-09T080000.json",
    "daily-conversations-2026-12-09.json",
    "daily-presets-2026-12-09.json",
    "shrink-conversations-2026-12-01T100000.json",
    "daily-conversations-2026-12-01.json",
    "daily-presets-2026-12-01.json",
  ]);
});
