"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createStore, DAILY_KEEP, SHRINK_KEEP } = require("../store");
const DataIO = require("../dataio");

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-store-")); }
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
