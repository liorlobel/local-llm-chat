"use strict";
// store.js and dataio.js on macOS: the chat files and their copies are made for their owner alone on a Mac (and
// with the plain calls everywhere else), the daily and shrink copies and their pruning go on as they did, names
// that a Mac writes with a decomposed accent come through a save and a load and an export and an import byte for
// byte, and a copy is asked for by the exact name in the list, whatever the volume does with letter case.
// createStore takes the platform as an option, so every row runs on every host; the modes themselves are read
// back only where the file system has them.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { createStore, DAILY_KEEP, SHRINK_KEEP } = require("../store");
const DataIO = require("../dataio");

const WIN = process.platform === "win32";
const modes = { skip: WIN ? "Windows files have no permission bits" : false };

const NFD_E = "e" + String.fromCharCode(0x301);
const NFC_E = String.fromCharCode(0xe9);

// The real path of the temp folder: on a Mac os.tmpdir() is a link (/var is /private/var).
function tmp(name) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-macstore-")));
  if (!name) return root;
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  return dir;
}
function clockAt(iso) { const c = { t: new Date(iso) }; c.now = () => new Date(c.t); return c; }
const chat = (id, n, title) => ({ id, title: title || "Chat " + id, messages: Array.from({ length: n || 1 }, (_, i) => ({ role: "user", content: "message " + i + " " + "x".repeat(50) })) });
const list = (...cs) => JSON.stringify(cs);
const mode = (p) => fs.statSync(p).mode & 0o777;

// The file system of this host with the calls that matter recorded.
function recording() {
  const log = { open: [], mkdir: [], chmod: [] };
  const wrapped = Object.assign({}, fs, {
    openSync(p, ...rest) { log.open.push([path.basename(String(p)), ...rest]); return fs.openSync(p, ...rest); },
    mkdirSync(p, ...rest) { log.mkdir.push([path.basename(String(p)), ...rest]); return fs.mkdirSync(p, ...rest); },
    chmodSync(p, m) { log.chmod.push([path.basename(String(p)), m]); return fs.chmodSync(p, m); },
  });
  return { fs: wrapped, log };
}

/* ---------------- for their owner alone ---------------- */

test("on a Mac the chat folders are made 700 and the file is opened 600; elsewhere the calls are the plain ones", () => {
  for (const platform of ["darwin", "win32", "linux"]) {
    const dir = tmp(platform);
    const rec = recording();
    const s = createStore({ dir, now: clockAt("2026-12-10T10:00:00").now, fs: rec.fs, platform });
    assert.equal(s.save("conversations", list(chat(1))).ok, true, platform);
    const tmpOpen = rec.log.open.find((o) => /conversations\.json\.tmp$/.test(o[0]));
    assert.ok(tmpOpen, platform);
    if (platform === "darwin") {
      assert.deepEqual(tmpOpen.slice(1), ["w", 0o600]);
      assert.deepEqual(rec.log.mkdir.map((m) => m.slice(1)), [[{ recursive: true, mode: 0o700 }], [{ recursive: true, mode: 0o700 }]], "chats and chat-backups, each with its mode (load or save)");
    } else {
      assert.deepEqual(tmpOpen.slice(1), ["w"], platform + ": the same two arguments as before");
      for (const m of rec.log.mkdir) assert.deepEqual(m.slice(1), [{ recursive: true }], platform);
    }
    assert.equal(s.load().conversations, list(chat(1)), platform);
  }
});

test("the platform is read when the store is made: a store made on this computer is the plain one unless this is a Mac", () => {
  const dir = tmp("default");
  const rec = recording();
  const s = createStore({ dir, now: clockAt("2026-12-10T10:00:00").now, fs: rec.fs });
  s.save("conversations", list(chat(1)));
  const tmpOpen = rec.log.open.find((o) => /conversations\.json\.tmp$/.test(o[0]));
  assert.deepEqual(tmpOpen.slice(1), process.platform === "darwin" ? ["w", 0o600] : ["w"]);
});

test("the real modes of the files and folders a Mac's store makes: 600 and 700, in the copies too", modes, () => {
  const dir = tmp("modes");
  const c = clockAt("2026-12-10T09:00:00");
  const s = createStore({ dir, now: c.now, platform: "darwin" });
  s.save("conversations", list(chat(1)));
  s.save("conversations", list(chat(1), chat(2)));
  assert.equal(mode(path.join(dir, "chats", "conversations.json")), 0o600);
  assert.equal(mode(path.join(dir, "chats")), 0o700);
  assert.equal(mode(path.join(dir, "chat-backups")), 0o700);
  const copies = fs.readdirSync(path.join(dir, "chat-backups"));
  assert.deepEqual(copies, ["daily-conversations-2026-12-10.json"]);
  assert.equal(mode(path.join(dir, "chat-backups", copies[0])), 0o600, "a copy of a file is for its owner too");
});

test("the copies of a Mac's store are made, kept and pruned as before", () => {
  const dir = tmp("copies");
  const c = clockAt("2026-12-01T09:00:00");
  const s = createStore({ dir, now: c.now, platform: "darwin" });
  s.save("conversations", list(chat(1)));
  for (let d = 2; d <= DAILY_KEEP + 5; d++) {
    c.t = new Date(2026, 11, d, 9, 0, 0);
    s.save("conversations", list(chat(1), chat(d)));
  }
  const daily = fs.readdirSync(path.join(dir, "chat-backups")).filter((n) => n.startsWith("daily-conversations-"));
  assert.equal(daily.length, DAILY_KEEP, "the newest " + DAILY_KEEP + " days");
  // A save that would cut the file to less than half makes a copy first.
  const big = list(...Array.from({ length: 60 }, (_, i) => chat(i, 8)));
  c.t = new Date(2026, 11, 29, 9, 0, 0);
  s.save("conversations", big);
  c.t = new Date(2026, 11, 29, 9, 30, 0);
  assert.equal(s.save("conversations", list(chat(1))).ok, true);
  const shrink = fs.readdirSync(path.join(dir, "chat-backups")).filter((n) => n.startsWith("shrink-conversations-"));
  assert.ok(shrink.length >= 1 && shrink.length <= SHRINK_KEEP, shrink.join(","));
  assert.equal(fs.readFileSync(path.join(dir, "chat-backups", shrink[shrink.length - 1]), "utf8"), big, "the copy is the file as it was");
  assert.deepEqual(fs.readdirSync(path.join(dir, "chat-backups")).filter((n) => n.endsWith(".tmp")), [], "no half copy is left");
});

test("a copy that cannot be given its mode is still a copy", () => {
  const dir = tmp("nochmod");
  const rec = recording();
  rec.fs.chmodSync = () => { throw Object.assign(new Error("no"), { code: "EPERM" }); };
  const c = clockAt("2026-12-10T09:00:00");
  const s = createStore({ dir, now: c.now, fs: rec.fs, platform: "darwin" });
  s.save("conversations", list(chat(1)));
  assert.equal(s.save("conversations", list(chat(1), chat(2))).ok, true);
  assert.deepEqual(fs.readdirSync(path.join(dir, "chat-backups")), ["daily-conversations-2026-12-10.json"]);
});

/* ---------------- names ---------------- */

test("a profile folder whose name has a decomposed accent works: a save, a load and a copy", () => {
  const dir = tmp("Caf" + NFD_E + " data");
  const c = clockAt("2026-12-10T09:00:00");
  const s = createStore({ dir, now: c.now, platform: "darwin" });
  s.save("conversations", list(chat(1)));
  assert.equal(s.save("conversations", list(chat(1), chat(2))).ok, true);
  assert.equal(s.load().conversations, list(chat(1), chat(2)));
  assert.deepEqual(s.listBackups().map((b) => b.name), ["daily-conversations-2026-12-10.json"]);
  assert.equal(JSON.parse(s.readBackup("daily-conversations-2026-12-10.json").text).length, 1);
});

test("a chat with decomposed and composed accents in its title and its file paths comes back byte for byte", () => {
  const dir = tmp("bytes");
  const s = createStore({ dir, now: clockAt("2026-12-10T09:00:00").now, platform: "darwin" });
  const chats = [
    Object.assign(chat(1, 1, "Caf" + NFD_E), { messages: [{ role: "user", content: "r" + NFD_E + "sum" + NFD_E, files: [{ path: "/Users/me/Documents/R" + NFD_E + "sum" + NFD_E + ".pdf", file: true, name: "R" + NFD_E + "sum" + NFD_E + ".pdf" }] }] }),
    chat(2, 1, "Caf" + NFC_E),
  ];
  assert.equal(s.save("conversations", JSON.stringify(chats)).ok, true);
  const back = JSON.parse(s.load().conversations);
  assert.equal(back[0].title, "Caf" + NFD_E);
  assert.equal(back[1].title, "Caf" + NFC_E);
  assert.notEqual(back[0].title, back[1].title, "the two forms are not made one");
  assert.equal(back[0].messages[0].files[0].path, "/Users/me/Documents/R" + NFD_E + "sum" + NFD_E + ".pdf");
});

test("an export and an import keep the names as they are, and the same chat in the other form is a changed chat, not a lost one", () => {
  const nfd = chat("a", 1, "Caf" + NFD_E);
  nfd.messages[0].files = [{ path: "/Users/me/R" + NFD_E + "sum" + NFD_E + ".docx", file: true, name: "R" + NFD_E + "sum" + NFD_E + ".docx" }];
  const text = DataIO.buildExport([nfd], [], "1.5.5", Date.UTC(2026, 11, 12, 8, 0, 0));
  const r = DataIO.parseImport(text);
  assert.equal(r.ok, true);
  assert.equal(r.conversations[0].title, "Caf" + NFD_E);
  assert.equal(r.conversations[0].messages[0].files[0].path, "/Users/me/R" + NFD_E + "sum" + NFD_E + ".docx");
  assert.equal(r.conversations[0].messages[0].files[0].name, "R" + NFD_E + "sum" + NFD_E + ".docx");
  // The same id with the title in the other form: both are kept (the second as a copy), nothing is replaced.
  const other = Object.assign({}, nfd, { title: "Caf" + NFC_E });
  const merged = DataIO.mergeConversations([nfd], [other], () => "copy-id");
  assert.equal(merged.copies, 1);
  assert.equal(merged.list.length, 2);
  assert.equal(merged.list[0].title, "Caf" + NFD_E, "what was there is untouched");
  assert.ok(merged.list[1].title.startsWith("Caf" + NFC_E), "the other form is kept, as a copy");
});

test("a path written on another computer is kept as it is in an imported chat (nothing is rewritten, nothing is dropped)", () => {
  const c = chat("w", 1);
  c.messages[0].files = [{ path: "C:\\Users\\a\\AppData\\Roaming\\app\\attachments\\a.docx", file: true, name: "a.docx" }];
  const r = DataIO.parseImport(DataIO.buildExport([c], [], "1.5.5", 0));
  assert.equal(r.conversations[0].messages[0].files[0].path, "C:\\Users\\a\\AppData\\Roaming\\app\\attachments\\a.docx");
});

/* ---------------- restoring a copy ---------------- */

test("a copy is read by the exact name in the list: another letter case, a path, or a name not in the list is refused, on every volume", () => {
  const dir = tmp("restore");
  const c = clockAt("2026-12-10T09:00:00");
  const s = createStore({ dir, now: c.now, platform: "darwin" });
  s.save("conversations", list(chat(1)));
  s.save("conversations", list(chat(1), chat(2)));
  const name = "daily-conversations-2026-12-10.json";
  assert.equal(s.readBackup(name).ok, true);
  for (const bad of [name.toUpperCase(), "Daily-conversations-2026-12-10.json", "daily-conversations-2026-12-10.JSON", "../" + name, "chat-backups/" + name, name + " ", "daily-conversations-2026-12-11.json", ""]) {
    const r = s.readBackup(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.equal(r.error, "No such backup.");
  }
  // The list names each copy once, in the case the file system keeps it in.
  assert.deepEqual(s.listBackups().map((b) => b.name), [name]);
});

test("a copy restored through the page's import path has the chats it had", () => {
  const dir = tmp("roundtrip");
  const c = clockAt("2026-12-10T09:00:00");
  const s = createStore({ dir, now: c.now, platform: "darwin" });
  s.save("conversations", list(chat(1, 1, "Caf" + NFD_E)));
  s.save("conversations", list(chat(1, 1, "Caf" + NFD_E), chat(2)));
  const copy = s.readBackup("daily-conversations-2026-12-10.json");
  assert.equal(copy.ok, true);
  const r = DataIO.parseImport(copy.text, { trusted: true });
  assert.equal(r.ok, true);
  assert.deepEqual(r.conversations.map((x) => x.title), ["Caf" + NFD_E]);
});
