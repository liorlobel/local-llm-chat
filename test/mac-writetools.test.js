"use strict";
// What writetools.js does differently on macOS: a replace makes a fresh file next to the old one (Node cannot clone a
// file on macOS, so the extended attributes and the ACL are not carried over, the permission bits are);
// the name an existing file is kept under is the one a write uses; a refused write says what macOS did; the
// names a Mac's tools leave alone. The platform is an argument (replaceFile, writeError) or an option of the tool
// (opts.platform), so nearly all of this runs on Windows and Linux hosts too. The rows that need a real Mac say so
// and print what they saw. Every row has its Windows and Linux twin, so that those are pinned as well.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { mock } = test;

const wt = require("../writetools");
const ft = require("../filetools");

const WIN = process.platform === "win32";
const T = { timeout: 30000 };
const posixOnly = { skip: WIN ? "Windows files have no permission bits" : false };
const macOnly = { skip: process.platform === "darwin" ? false : "needs a real Mac" };

const NFD_E = "e" + String.fromCharCode(0x301);
const NFC_E = String.fromCharCode(0xe9);

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-macwt-")));
const own = path.join(base, "own-data");
const backups = path.join(base, "own-data", "backups");
fs.mkdirSync(backups, { recursive: true });
test.after(() => {
  try { fs.rmSync(base, { recursive: true, force: true }); } catch (e) { /* the system cleans temp */ }
});
let made = 0;
const mk = (name) => {
  const d = path.join(base, name + "-" + ++made);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const put = (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
const read = (p) => fs.readFileSync(p, "utf8");
const optsFor = (roots, extra) => Object.assign({ roots, denyDirs: [own], backupDir: backups, mode: "run" }, extra);
const stray = (dir) => fs.readdirSync(dir).filter((n) => /\.tmp$|\.restore-/.test(n));

const FICLONE = fs.constants.COPYFILE_FICLONE;
const EXCL = fs.constants.COPYFILE_EXCL;
const pathsOnly = { skip: WIN ? "needs POSIX path rules" : false, timeout: 30000 };

// Runs fn with process.platform set to platform, restoring it afterwards (also when fn throws).
async function withPlatformAsync(platform, fn) {
  const saved = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try { return await fn(); } finally { Object.defineProperty(process, "platform", saved); }
}

/* ---------------- replacing a file: a fresh file, not a clone ---------------- */

// libuv has no copyfile(3) or clonefile call, so on macOS fs.copyFile (with COPYFILE_FICLONE or not) is a plain byte
// copy that carries no extended attributes and no ACL: a replace does not ask for one, and says so (writetools.js).

test("a replace on a Mac makes a fresh file next to the old one and renames it over it: no clone is asked for", T, async () => {
  const dir = mk("fresh");
  const f = put(path.join(dir, "a.txt"), "old\n");
  const spy = mock.method(fs.promises, "copyFile");
  const rename = mock.method(fs.promises, "rename");
  try {
    await wt.replaceFile(f, Buffer.from("new text\n"), fs.statSync(f), "darwin");
    // IS_WIN is the system this runs on (a constant of the module): a Windows host still makes its own copy, with EXCL alone.
    const calls = spy.mock.calls.map((c) => c.arguments);
    assert.equal(calls.length, WIN ? 1 : 0, "no copy of the old file");
    for (const c of calls) { assert.equal(c[2] & FICLONE, 0, "never the clone flag"); assert.equal(c[2], EXCL); }
    const moves = rename.mock.calls.map((c) => c.arguments);
    assert.equal(moves.length, 1, "one rename");
    assert.match(path.basename(moves[0][0]), /\.tmp$/, "from a temporary name");
    assert.equal(moves[0][1], f, "over the file");
  } finally { spy.mock.restore(); rename.mock.restore(); }
  assert.equal(read(f), "new text\n");
  assert.deepEqual(stray(dir), []);
});

test("a replace on a Mac never writes into the old file: when the fresh file cannot be made, the old one is whole", { skip: WIN ? "a Windows host copies the old file first" : false, timeout: 30000 }, async () => {
  const dir = mk("nofresh");
  const f = put(path.join(dir, "a.txt"), "old old old\n");
  const realOpen = fs.promises.open;
  const open = mock.method(fs.promises, "open", async (p, flags, ...rest) => {
    if (flags === "wx") throw Object.assign(new Error("denied"), { code: "EPERM" });
    return realOpen.call(fs.promises, p, flags, ...rest);
  });
  let err;
  try {
    await wt.replaceFile(f, Buffer.from("new\n"), fs.statSync(f), "darwin");
  } catch (e) { err = e; } finally { open.mock.restore(); }
  assert.ok(err, "it failed");
  assert.match(err.message, /^macOS did not allow writing/);
  assert.equal(read(f), "old old old\n", "the old file is as it was");
  assert.deepEqual(stray(dir), []);
});

test("the Windows, Linux and macOS replaces never ask for a clone, and Windows asks for its own copy with EXCL alone", T, async () => {
  for (const platform of ["win32", "linux", "darwin"]) {
    const dir = mk("old-" + platform);
    const f = put(path.join(dir, "a.txt"), "old\n");
    const spy = mock.method(fs.promises, "copyFile");
    try {
      await wt.replaceFile(f, Buffer.from("new\n"), fs.statSync(f), platform);
      const calls = spy.mock.calls.map((c) => c.arguments);
      // IS_WIN is the system this runs on (a constant of the module), as it always was.
      assert.equal(calls.length, WIN ? 1 : 0, platform);
      for (const c of calls) assert.equal(c[2], EXCL, "no clone flag: " + platform);
    } finally { spy.mock.restore(); }
    assert.equal(read(f), "new\n");
    assert.deepEqual(stray(dir), []);
  }
});

test("the mode of the file is kept by a replace on a Mac (the new file is made with the old one's permission bits)", { skip: WIN ? "Windows files have no permission bits" : false, timeout: 30000 }, async () => {
  const dir = mk("mode");
  const f = put(path.join(dir, "run.sh"), "echo a\n");
  fs.chmodSync(f, 0o750);
  await wt.replaceFile(f, Buffer.from("echo b\n"), fs.statSync(f), "darwin");
  assert.equal(fs.statSync(f).mode & 0o777, 0o750);
  await wt.replaceFile(f, Buffer.from("echo c\n"), fs.statSync(f), "darwin");
  assert.equal(fs.statSync(f).mode & 0o777, 0o750, "and again");
  assert.equal(read(f), "echo c\n");
});

test("a rename that macOS refuses leaves the old file and no temporary file, and the answer says what macOS did", T, async () => {
  const dir = mk("rename");
  const f = put(path.join(dir, "a.txt"), "keep\n");
  const spy = mock.method(fs.promises, "rename", async () => { throw Object.assign(new Error("denied"), { code: "EPERM" }); });
  let err;
  try {
    await wt.replaceFile(f, Buffer.from("new\n"), fs.statSync(f), "darwin");
  } catch (e) { err = e; } finally { spy.mock.restore(); }
  assert.ok(err, "it failed");
  assert.match(err.message, /^macOS did not allow writing .* \(EPERM\)\. It may be locked in Finder, open in another program, read-only, or in a protected folder\./);
  assert.match(err.message, /Privacy & Security/, "where the user can allow it");
  assert.match(err.message, /The file was not changed\./);
  assert.equal(read(f), "keep\n");
  assert.deepEqual(stray(dir), []);
});

/* ---------------- what a refused write says ---------------- */

test("writeError: the sentence names the system, and a Mac's tells where macOS lets the user allow it", () => {
  const err = (code) => Object.assign(new Error(code), { code });
  const w = (code, platform, state = "replace", left = []) => wt.writeError(err(code), "/a/b.txt", state, left, platform).message;
  // The old sentences, word for word.
  assert.equal(w("EPERM", "win32"), "Windows did not allow writing /a/b.txt (EPERM). It may be open in another program, read-only, or in a protected folder. The file was not changed.");
  assert.equal(w("EBUSY", "linux"), "The system did not allow writing /a/b.txt (EBUSY). It may be open in another program, read-only, or in a protected folder. The file was not changed.");
  assert.equal(w("EACCES", "linux", "create"), "The system did not allow writing /a/b.txt (EACCES). It may be open in another program, read-only, or in a protected folder. No file was created.");
  // A Mac's.
  assert.match(w("EPERM", "darwin"), /^macOS did not allow writing \/a\/b\.txt \(EPERM\)\. It may be locked in Finder, open in another program, read-only, or in a protected folder\. macOS blocked access/);
  assert.match(w("EBUSY", "darwin"), /^macOS did not allow writing \/a\/b\.txt \(EBUSY\)\. It may be locked in Finder, .*The file was not changed\.$/, "EBUSY has no permission hint");
  assert.ok(!/blocked access/.test(w("EBUSY", "darwin")));
  // The rest is the same everywhere.
  for (const platform of ["win32", "linux", "darwin"]) {
    assert.equal(w("ENOSPC", platform), "The disk is full, so /a/b.txt could not be written. The file was not changed.", platform);
    assert.equal(w("EIO", platform, "partial"), "Writing /a/b.txt failed (EIO). The new file may be incomplete: check it before using it.", platform);
    assert.match(w("EPERM", platform, "replace", ["/a/x.tmp"]), / A temporary file was left at \/a\/x\.tmp; it can be deleted\.$/, platform);
    assert.match(w("EEXIST", platform, "create"), /appeared while it was being written/, platform);
  }
  assert.equal(wt.writeError(err("EPERM"), "/a/b.txt", "replace", []).message, w("EPERM", process.platform), "the platform is read when it is asked");
});

/* ---------------- the name a file is kept under ---------------- */

test("storedName: the folder's own spelling of a name, when exactly one name is that name", T, async () => {
  const dir = mk("stored");
  put(path.join(dir, "Notes.txt"), "x");
  put(path.join(dir, "caf" + NFD_E + ".md"), "x");
  const plain = path.join(dir, "Plain.txt");
  put(plain, "x");
  assert.equal(await wt.storedName(plain), plain, "already the stored name: unchanged");
  assert.equal(await wt.storedName(path.join(dir, "notes.txt")), path.join(dir, "Notes.txt"));
  assert.equal(await wt.storedName(path.join(dir, "NOTES.TXT")), path.join(dir, "Notes.txt"));
  assert.equal(await wt.storedName(path.join(dir, "caf" + NFC_E + ".md")), path.join(dir, "caf" + NFD_E + ".md"), "a Finder name is decomposed");
  assert.equal(await wt.storedName(path.join(dir, "CAF" + NFC_E + ".MD")), path.join(dir, "caf" + NFD_E + ".md"), "both at once");
  const missing = path.join(dir, "nothing.txt");
  assert.equal(await wt.storedName(missing), missing, "no such name: unchanged");
  const gone = path.join(dir, "no-folder", "a.txt");
  assert.equal(await wt.storedName(gone), gone, "no such folder: unchanged");
  // Two names that differ only in case (a case-sensitive volume): the name as given is kept.
  try {
    put(path.join(dir, "Dup.txt"), "1");
    put(path.join(dir, "dup.TXT"), "2");
  } catch (e) { /* not possible here */ }
  if (fs.readdirSync(dir).filter((n) => n.toLowerCase() === "dup.txt").length === 2) {
    const typed = path.join(dir, "DUP.txt");
    assert.equal(await wt.storedName(typed), typed, "ambiguous: unchanged");
  }
});

test("on a Mac an existing file is written under its own name, whatever case the path was typed in (where the volume ignores case)", T, async (t) => {
  const dir = mk("own-name");
  const p = put(path.join(dir, "Notes.txt"), "old\n");
  if (!fs.existsSync(path.join(dir, "NOTES.TXT"))) return t.skip("this file system tells upper and lower case apart");
  const o = optsFor([dir], { platform: "darwin" });
  const c = await wt.runWriteTool("edit_file", { path: path.join(dir, "NOTES.TXT"), old_text: "old", new_text: "newer" }, Object.assign({}, o, { mode: "check" }));
  assert.equal(c.ok, true, c.text);
  assert.equal(c.card.path, p, "the card shows the name the file has");
  assert.equal(c.expect.path, p);
  const r = await wt.runWriteTool("edit_file", { path: path.join(dir, "notes.txt"), old_text: "old", new_text: "newer" }, optsFor([dir], { platform: "darwin", expect: c.expect }));
  assert.equal(r.ok, true, r.text);
  assert.ok(r.text.includes(p), r.text);
  assert.deepEqual(fs.readdirSync(dir), ["Notes.txt"]);
  assert.equal(read(p), "newer\n");
});

/* ---------------- the names a Mac's tools leave alone ---------------- */

test("write_file on a Mac: metadata files and documents of iWork are not written; a launch agent, a private file and Terminal's own files are named for what they are", T, async () => {
  const dir = mk("names");
  const o = optsFor([dir], { platform: "darwin" });
  const run = (args) => wt.runWriteTool("write_file", Object.assign({ content: "x" }, args), o);
  let r = await run({ path: path.join(dir, "._notes.txt") });
  assert.equal(r.ok, false);
  assert.match(r.text, /a macOS metadata file, and write_file and edit_file write text files only/);
  r = await run({ path: path.join(dir, "Report.pages") });
  assert.equal(r.ok, false);
  assert.match(r.text, /an Apple iWork document/);
  r = await run({ path: path.join(dir, "Library", "LaunchAgents", "com.x.plist") });
  assert.equal(r.ok, false);
  assert.match(r.text, /launch agent or daemon/);
  assert.match(r.text, /Nothing was written/);
  assert.ok(!fs.existsSync(path.join(dir, "Library")), "and nothing was made on the way");
  r = await run({ path: path.join(dir, ".zsh_history") });
  assert.equal(r.ok, false);
  assert.match(r.text, /private file or folder/);
  // (The folders above a name are split at the system's own separator, so this one is for a host that has /.)
  if (!WIN) {
    r = await run({ path: path.join(dir, "Library", "Keychains", "a.txt") });
    assert.equal(r.ok, false);
    assert.match(r.text, /private file or folder/);
  }
  // A script is written, and its card says it can run code.
  const card = await wt.runWriteTool("write_file", { path: path.join(dir, "go.scpt"), content: "display dialog 1" }, Object.assign({}, o, { mode: "check" }));
  assert.equal(card.ok, true, card.text);
  assert.match(card.card.warnings[0], /^This file can run code: a script/);
  assert.deepEqual(fs.readdirSync(dir), [], "nothing was written by the refusals or the check");
});

test("the same names on Windows and Linux are the ones the tools wrote before", T, async () => {
  for (const platform of ["win32", "linux"]) {
    const dir = mk("names-" + platform);
    const o = optsFor([dir], { platform });
    for (const name of ["._notes.txt", ".zsh_history", "go.scpt"]) {
      const r = await wt.runWriteTool("write_file", { path: path.join(dir, name), content: "x" }, o);
      assert.equal(r.ok, true, platform + " " + name + ": " + r.text);
      assert.equal(read(path.join(dir, name)), "x");
    }
    // What was an Office document there is still one: iWork is a Mac's name for it.
    const r = await wt.runWriteTool("write_file", { path: path.join(dir, "a.numbers"), content: "x" }, o);
    assert.equal(r.ok, false);
    assert.match(r.text, /^Error: a\.numbers is an Office document, and write_file and edit_file write text files only\./, platform);
  }
});

test("on a Mac the writable folders and the names are looked at by the Mac's rules: the data volume, case and accents", T, async () => {
  const dir = mk("rules");
  const o = optsFor([dir], { platform: "darwin" });
  // A private name in another letter case, and with a decomposed accent: still private.
  let r = await wt.runWriteTool("write_file", { path: path.join(dir, ".ZSH_HISTORY"), content: "x" }, o);
  assert.equal(r.ok, false);
  assert.match(r.text, /private file or folder/);
  if (!WIN) {
    r = await wt.runWriteTool("write_file", { path: path.join(dir, "Library", "KEYCHAINS", "a.txt"), content: "x" }, o);
    assert.equal(r.ok, false);
    assert.match(r.text, /private file or folder/);
  }
  // A path with a pseudo path of the Mac's file system is refused (the shape is judged on a path written with /).
  if (!WIN) {
    r = await wt.runWriteTool("write_file", { path: path.join(dir, "a.txt", "..namedfork", "rsrc"), content: "x" }, o);
    assert.equal(r.ok, false);
    assert.match(r.text, /pseudo paths|namedfork/);
  }
});

test("a Mac's /System/Volumes/Data spelling of a folder writes, replaces and refuses as the short spelling does", pathsOnly, async () => {
  const dir = mk("dvol");
  const outside = mk("dvol-out");
  const long = (p) => "/System/Volumes/Data" + p;
  fs.symlinkSync(long(outside), path.join(dir, "link-out"), "dir");
  await withPlatformAsync("darwin", async () => {
    const o = optsFor([dir], { platform: "darwin" });
    const w = (p, content) => wt.runWriteTool("write_file", { path: p, content }, o);
    let r = await w(long(path.join(dir, "a.txt")), "one\n");
    assert.equal(r.ok, true, r.text);
    assert.equal(read(path.join(dir, "a.txt")), "one\n");
    r = await wt.runWriteTool("edit_file", { path: long(path.join(dir, "a.txt")), old_text: "one", new_text: "two" }, o);
    assert.equal(r.ok, true, r.text);
    assert.equal(read(path.join(dir, "a.txt")), "two\n");
    r = await w(long(path.join(dir, "sub", "deep", "n.txt")), "x\n");
    assert.equal(r.ok, true, r.text);
    assert.equal(read(path.join(dir, "sub", "deep", "n.txt")), "x\n");
    // the names below the folder are still judged, so what is private or runs by itself is still refused, and nothing is made on the way
    r = await w(long(path.join(dir, ".ssh", "id")), "x");
    assert.equal(r.ok, false);
    assert.match(r.text, /private file or folder/);
    assert.ok(!fs.existsSync(path.join(dir, ".ssh")));
    r = await w(long(path.join(dir, ".zsh_history")), "x");
    assert.equal(r.ok, false);
    assert.match(r.text, /private file or folder/);
    r = await w(long(path.join(dir, "Library", "LaunchAgents", "com.x.plist")), "x");
    assert.equal(r.ok, false);
    assert.match(r.text, /launch agent or daemon/);
    assert.ok(!fs.existsSync(path.join(dir, "Library")));
    // a link that leads out is not written through, whichever way it is reached
    for (const p of [path.join(dir, "link-out", "x.txt"), long(path.join(dir, "link-out", "x.txt"))]) {
      r = await w(p, "x");
      assert.equal(r.ok, false, p);
      assert.match(r.text, /outside the allowed folders/, p + ": " + r.text);
      assert.deepEqual(fs.readdirSync(outside), [], p);
    }
    // and a folder that is not one of the chosen ones is still outside, in either spelling
    for (const p of [path.join(outside, "y.txt"), long(path.join(outside, "y.txt"))]) {
      r = await w(p, "x");
      assert.equal(r.ok, false, p);
      assert.deepEqual(fs.readdirSync(outside), [], p);
    }
  });
});

test("write_file on a Mac: an app's own settings and workflow are refused as code that runs by itself, a link file is a script, and elsewhere none of it is", T, async () => {
  const dir = mk("autorun2");
  const o = optsFor([dir], { platform: "darwin" });
  for (const rel of [["X.app", "Contents", "Info.plist"], ["Y.app", "Contents", "document.wflow"]]) {
    const r = await wt.runWriteTool("write_file", { path: path.join(dir, ...rel), content: "x" }, o);
    assert.equal(r.ok, false, rel.join("/"));
    assert.match(r.text, /says what runs when the app starts/, r.text);
    assert.match(r.text, /Nothing was written/);
    assert.ok(!fs.existsSync(path.join(dir, rel[0])), "nothing was made on the way");
  }
  for (const e of ["webloc", "inetloc", "fileloc"]) {
    const card = await wt.runWriteTool("write_file", { path: path.join(dir, "go." + e), content: "x" }, Object.assign({}, o, { mode: "check" }));
    assert.equal(card.ok, true, e + ": " + card.text);
    assert.match(card.card.warnings[0], /^This file can run code: a script/, e);
  }
  assert.deepEqual(fs.readdirSync(dir), [], "nothing was written by the refusals or the checks");
  for (const platform of ["win32", "linux"]) {
    const d2 = mk("autorun2-" + platform);
    const o2 = optsFor([d2], { platform });
    for (const rel of [["X.app", "Contents", "Info.plist"], ["go.webloc"]]) {
      const r = await wt.runWriteTool("write_file", { path: path.join(d2, ...rel), content: "x" }, o2);
      assert.equal(r.ok, true, platform + " " + rel.join("/") + ": " + r.text);
    }
  }
});

/* ---------------- the copies of replaced files ---------------- */

test("on a Mac the folder of a day's copies and the list of them are made for their owner alone; elsewhere the calls are the plain ones", T, async () => {
  for (const platform of ["darwin", "linux", "win32"]) {
    const dir = mk("bk-" + platform);
    const f = put(path.join(dir, "a.txt"), "old\n");
    const store = path.join(base, "bk-store-" + platform, "backups");
    const mkdirs = mock.method(fs.promises, "mkdir");
    const appends = mock.method(fs.promises, "appendFile");
    let saved;
    try {
      saved = await asPlatform(platform, () => wt.runWriteTool("edit_file", { path: f, old_text: "old", new_text: "new" }, optsFor([dir], { platform, backupDir: store })));
    } finally { mkdirs.mock.restore(); appends.mock.restore(); }
    assert.equal(saved.ok, true, platform + ": " + saved.text);
    const days = mkdirs.mock.calls.map((c) => c.arguments).filter((a) => String(a[0]).startsWith(store));
    const lines = appends.mock.calls.map((c) => c.arguments).filter((a) => String(a[0]).includes("backups.index"));
    assert.equal(days.length, 1, platform);
    assert.equal(lines.length, 1, platform);
    if (platform === "darwin") {
      assert.deepEqual(days[0][1], { recursive: true, mode: 0o700 });
      assert.deepEqual(lines[0][2], { encoding: "utf8", mode: 0o600 });
    } else {
      assert.deepEqual(days[0][1], { recursive: true }, platform + ": the call it always was");
      assert.equal(lines[0][2], "utf8", platform);
    }
    if (!WIN && platform === "darwin") {
      const day = path.dirname(/saved as (.+)\.$/m.exec(saved.text)[1]);
      assert.equal(fs.statSync(day).mode & 0o777, 0o700, "the day's folder");
      assert.equal(fs.statSync(path.join(path.dirname(store), path.basename(store) + ".index.jsonl")).mode & 0o777, 0o600, "the list");
    }
  }
});

async function asPlatform(platform, fn) {
  const saved = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try { return await fn(); } finally { Object.defineProperty(process, "platform", saved); }
}

/* ---------------- a real Mac: what the volume does ---------------- */

test("a real Mac: an edit keeps the permission bits of the file (its extended attributes are only looked at), and a locked file is refused with the old file whole", macOnly, async (t) => {
  const dir = mk("real");
  const f = put(path.join(dir, "tagged.txt"), "one\ntwo\n");
  fs.chmodSync(f, 0o640);
  let tagged = true;
  try {
    execFileSync("xattr", ["-w", "com.llmchat.probe", "kept", f]);
  } catch (e) { tagged = false; }
  if (tagged) {
    const r = await wt.runWriteTool("edit_file", { path: f, old_text: "two", new_text: "three" }, optsFor([dir]));
    assert.equal(r.ok, true, r.text);
    let value = "";
    try { value = execFileSync("xattr", ["-p", "com.llmchat.probe", f], { encoding: "utf8" }).trim(); } catch (e) { value = "(gone: " + e.message.split("\n")[0] + ")"; }
    // Node cannot copy an extended attribute on macOS (no clonefile, no copyfile(3)): it is recorded, not required.
    t.diagnostic("extended attribute after an edit: " + value);
    assert.equal(fs.statSync(f).mode & 0o777, 0o640, "the permission bits are kept");
    assert.equal(read(f), "one\nthree\n");
  } else {
    t.diagnostic("xattr is not available here");
  }
  // A file the user locked in Finder (uchg): the replace fails, and nothing of it is changed.
  const locked = put(path.join(dir, "locked.txt"), "stay\n");
  let lockedOk = true;
  try { execFileSync("chflags", ["uchg", locked]); } catch (e) { lockedOk = false; }
  if (lockedOk) {
    try {
      const r = await wt.runWriteTool("edit_file", { path: locked, old_text: "stay", new_text: "go" }, optsFor([dir]));
      t.diagnostic("a locked file: " + (r.ok ? "written" : r.text.slice(0, 160)));
      assert.equal(r.ok, false);
      assert.match(r.text, /macOS did not allow writing|locked/);
      assert.equal(read(locked), "stay\n");
    } finally {
      try { execFileSync("chflags", ["-R", "nouchg", dir]); } catch (e) { /* the cleanup below tells */ }
    }
  } else {
    t.diagnostic("chflags is not available here");
  }
});

test("a real Mac: what the volume does with the case and the Unicode form of a name (printed; always passes)", macOnly, (t) => {
  const dir = mk("probe");
  put(path.join(dir, "Probe.txt"), "x");
  const insensitive = fs.existsSync(path.join(dir, "PROBE.TXT"));
  const real = insensitive ? path.basename(fs.realpathSync.native(path.join(dir, "PROBE.TXT"))) : "(not asked: the volume tells the cases apart)";
  t.diagnostic("case-insensitive: " + insensitive + "; realpath of PROBE.TXT: " + real);
  put(path.join(dir, "caf" + NFC_E + ".txt"), "x");
  const names = fs.readdirSync(dir).filter((n) => n.startsWith("caf"));
  t.diagnostic("a name made with an accent in one piece is listed as " + JSON.stringify(names.map((n) => [...n].map((c) => c.codePointAt(0).toString(16)).join(" "))));
  assert.ok(ft.foldCase(NFC_E, "darwin") === ft.foldCase(NFD_E, "darwin"));
});
