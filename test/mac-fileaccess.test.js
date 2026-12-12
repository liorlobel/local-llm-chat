"use strict";
// The main process side of the tools on macOS (fileaccess-main.js, librarytools.js findLibrary) and the page
// side of what it hands over (fileaccess.js): the sentence about the computer, the shell's name, the lines a
// command's card gets, the folder picker, a Windows settings file that comes to a Mac, owner-only files, the
// permission note, what an attached file may be, where Zotero keeps its data, and a Mac's script names.
//
// fileaccess-main.js is one module for the whole process, with no factory, so the platform is made by setting
// process.platform for a call (withPlatform) while the handlers answer; the worker threads that run the tools
// keep the real one and are passed the platform in their options. Every Mac row has its Windows and Linux twin,
// so that those are pinned too.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const { mock } = test;

const { loadMain } = require("./helpers/electron-stub");
const { load: loadPage, defaultCheck } = require("./helpers/page");

const WIN = process.platform === "win32";
const T = { timeout: 30000 };
const posixOnly = { skip: WIN ? "needs POSIX path rules" : false };

const main = loadMain();
const fa = require("../fileaccess-main");
const ft = require("../filetools");
const L = require("../librarytools");
const pageFa = require("../fileaccess");

const configFile = path.join(main.paths.userData, "file-access.json");
const setConfig = (c) => fs.writeFileSync(configFile, JSON.stringify(c));
const readConfig = () => JSON.parse(fs.readFileSync(configFile, "utf8"));

// Runs fn with process.platform set to platform, restoring it afterwards (also when fn throws).
async function as(platform, fn) {
  const saved = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try { return await fn(); } finally { Object.defineProperty(process, "platform", saved); }
}
const asSync = (platform, fn) => {
  const saved = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try { return fn(); } finally { Object.defineProperty(process, "platform", saved); }
};

// No library of the real computer is looked for: ZOTERO_DIR names the only place, and it is not there.
function noLibrary(t) {
  const was = process.env.ZOTERO_DIR;
  process.env.ZOTERO_DIR = path.join(os.tmpdir(), "llmchat-no-such-zotero-" + process.pid);
  t.after(() => { if (was === undefined) delete process.env.ZOTERO_DIR; else process.env.ZOTERO_DIR = was; });
}

const tempFolder = (t, prefix) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/* ---------------- the state the settings page and the system prompt are given ---------------- */

test("tools:get says nothing about the computer off macOS, and one sentence on a Mac that names the home folder", T, async (t) => {
  await main.ready;
  noLibrary(t);
  setConfig({ enabled: false });
  for (const platform of ["win32", "linux"]) {
    const s = await as(platform, () => main.invoke("tools:get"));
    assert.equal(s.systemNote, "", platform);
    assert.ok(!("libraryHint" in s), platform + ": no hint key");
  }
  const mac = await as("darwin", () => main.invoke("tools:get"));
  assert.match(mac.systemNote, /^You are on macOS /);
  assert.ok(mac.systemNote.includes("case-insensitive file system"), mac.systemNote);
  assert.ok(mac.systemNote.includes(os.homedir()), "the home folder is in it: " + mac.systemNote);
  assert.ok(mac.systemNote.includes("decomposed Unicode"), mac.systemNote);
  assert.equal(mac.systemNote, ft.systemNote("darwin", os.homedir(), os.arch()), "the pure helper gives the same sentence");
});

test("systemNote: the processor family is named, the home folder cannot carry a line break, nothing off macOS", () => {
  assert.match(ft.systemNote("darwin", "/Users/me", "arm64"), /^You are on macOS \(Apple silicon\) with a case-insensitive file system; the home folder is \/Users\/me; paths use \/ /);
  assert.match(ft.systemNote("darwin", "/Users/me", "x64"), /^You are on macOS \(Intel\) /);
  assert.match(ft.systemNote("darwin", "/Users/me", "mips"), /^You are on macOS with /);
  assert.ok(!/[\r\n]/.test(ft.systemNote("darwin", "/Users/m\ne\r", "arm64")));
  assert.equal(ft.systemNote("win32", "C:\\Users\\me", "x64"), "");
  assert.equal(ft.systemNote("linux", "/home/me", "x64"), "");
  assert.equal(asSync("darwin", () => ft.systemNote()), ft.systemNote("darwin", os.homedir(), os.arch()), "the platform is read when it is asked");
});

test("the shell is named by what it is on a Mac, and as before elsewhere", T, async (t) => {
  await main.ready;
  noLibrary(t);
  setConfig({ enabled: false, shell: true });
  const mac = await as("darwin", () => main.invoke("tools:get"));
  assert.match(mac.shellName, /^(bash 3\.2|zsh|sh) on macOS$/, mac.shellName);
  const other = await main.invoke("tools:get");
  if (process.platform !== "darwin") assert.doesNotMatch(other.shellName, /macOS/, "the real platform's name, as it was");
});

/* ---------------- the command's card: what the command touches ---------------- */

test("a command's card carries the lines about what it touches on a Mac, and has no such key anywhere else", T, async (t) => {
  await main.ready;
  noLibrary(t);
  setConfig({ enabled: false, shell: true, askShell: true });
  const mac = await as("darwin", () => main.invoke("tools:check", { name: "run_command", args: { command: "sudo ls -la" } }));
  assert.equal(mac.ok, true, mac.text);
  assert.ok(Array.isArray(mac.card.risks) && mac.card.risks.length >= 1, JSON.stringify(mac.card));
  assert.match(mac.card.risks[0], /sudo/);
  assert.ok(mac.card.risks.every((x) => typeof x === "string" && x.length <= 120), "short lines");
  assert.ok(mac.card.risks.length <= 4);
  // The same command, and a harmless one.
  const plain = await as("darwin", () => main.invoke("tools:check", { name: "run_command", args: { command: "ls -la" } }));
  assert.equal(plain.ok, true, plain.text);
  assert.ok(!("risks" in plain.card), "nothing to say, no key");
  for (const platform of ["win32", "linux"]) {
    const r = await as(platform, () => main.invoke("tools:check", { name: "run_command", args: { command: "sudo ls -la" } }));
    // (A Windows host answers for a run of 'sudo ls -la' as it always did; what matters is that no card has the key.)
    if (r.ok) assert.ok(!("risks" in r.card), platform + ": " + JSON.stringify(r.card));
  }
});

test("shellRisks: the lines for a Mac, nothing elsewhere, and it never throws", () => {
  const lines = asSync("darwin", () => fa.shellRisks("sudo rm -rf /tmp/x"));
  assert.ok(lines.length >= 1 && lines.every((x) => typeof x === "string"));
  for (const platform of ["win32", "linux"]) assert.deepEqual(asSync(platform, () => fa.shellRisks("sudo rm -rf /tmp/x")), [], platform);
  assert.deepEqual(asSync("darwin", () => fa.shellRisks("")), []);
  assert.deepEqual(asSync("darwin", () => fa.shellRisks(undefined)), []);
  assert.deepEqual(asSync("darwin", () => fa.shellRisks({ not: "text" })), []);
});

/* ---------------- the folder picker ---------------- */

test("the folder picker: a Mac's can make a folder and says what it is for; the Windows and Linux options are the old literal", T, async () => {
  await main.ready;
  main.openDialog.answer = { canceled: true, filePaths: [] };
  main.openDialog.calls.length = 0;
  await as("darwin", () => main.invoke("tools:add-root"));
  assert.deepEqual(main.openDialog.calls[0], {
    title: "Choose a folder the model may use",
    message: "Choose a folder the model may read",
    defaultPath: os.homedir(),
    properties: ["openDirectory", "createDirectory", "dontAddToRecent"],
  });
  for (const platform of ["win32", "linux"]) {
    main.openDialog.calls.length = 0;
    await as(platform, () => main.invoke("tools:add-root"));
    assert.deepEqual(main.openDialog.calls[0], { title: "Choose a folder the model may use", properties: ["openDirectory", "dontAddToRecent"] }, platform);
  }
});

/* ---------------- a settings file that came from Windows ---------------- */

const MIXED = { enabled: true, ask: true, roots: ["/Users/me/notes", "C:\\Users\\a\\Documents", "\\\\nas\\share"], writable: ["/Users/me/notes", "C:\\Users\\a\\Documents"] };

test("on a Mac the folders of a Windows settings file stay in the file, are shown as not on this computer, and are never used", T, async (t) => {
  await main.ready;
  noLibrary(t);
  setConfig(MIXED);
  const s = await as("darwin", () => main.invoke("tools:get"));
  assert.deepEqual(s.roots, [
    { path: "/Users/me/notes", exists: false, writable: true },
    { path: "C:\\Users\\a\\Documents", exists: false, writable: true, foreign: true },
    { path: "\\\\nas\\share", exists: false, writable: false, foreign: true },
  ]);
  // Any save keeps them (and in the same words), the folder that is used first.
  await as("darwin", () => main.invoke("tools:set", { web: true }));
  const saved = readConfig();
  assert.deepEqual(saved.roots, ["/Users/me/notes", "C:\\Users\\a\\Documents", "\\\\nas\\share"]);
  assert.deepEqual(saved.writable, ["/Users/me/notes", "C:\\Users\\a\\Documents"]);
  assert.equal(saved.web, true);
  // The tools get only the folders of this computer.
  const opts = asSync("darwin", () => {
    const c = fa.load();
    return { roots: c.roots.slice(), foreign: c.foreign.slice() };
  });
  assert.deepEqual(opts.roots, ["/Users/me/notes"]);
  assert.deepEqual(opts.foreign, ["C:\\Users\\a\\Documents", "\\\\nas\\share"]);
  // A foreign folder cannot be made writable here, and it can be removed.
  await as("darwin", () => main.invoke("tools:set", { writable: { path: "\\\\nas\\share", on: true } }));
  assert.ok(!readConfig().writable.includes("\\\\nas\\share"));
  const after = await as("darwin", () => main.invoke("tools:remove-root", "C:\\Users\\a\\Documents"));
  assert.deepEqual(after.roots.map((r) => r.path), ["/Users/me/notes", "\\\\nas\\share"]);
  assert.deepEqual(readConfig().roots, ["/Users/me/notes", "\\\\nas\\share"]);
  assert.deepEqual(readConfig().writable, ["/Users/me/notes"]);
});

test("FOREIGN_ROOT: a drive letter or a share, in either slash; not a path of this computer", () => {
  for (const p of ["C:\\a", "c:/a", "D:\\", "\\\\nas\\share", "\\\\?\\C:\\a"]) assert.equal(fa.FOREIGN_ROOT.test(p), true, p);
  for (const p of ["/Users/me", "relative/dir", "C:", "C:relative", "~", ""]) assert.equal(fa.FOREIGN_ROOT.test(p), false, p);
});

test("off macOS the folder list is the one it always was: every folder is local, nothing is flagged, and the Mac's keys are not kept", T, async (t) => {
  await main.ready;
  noLibrary(t);
  // Real folders of this computer, so that the answer does not depend on which system runs the test.
  const dir = tempFolder(t, "llmchat-fam-");
  setConfig({ enabled: true, roots: [dir], writable: [dir], libraryDir: "/Users/me/Zotero" });
  for (const platform of ["win32", "linux"]) {
    const s = await as(platform, () => main.invoke("tools:get"));
    assert.deepEqual(s.roots, [{ path: dir, exists: true, writable: true }], platform);
    assert.ok(!("libraryHint" in s));
    await as(platform, () => main.invoke("tools:set", { web: true }));
    assert.ok(!("libraryDir" in readConfig()), platform + ": the setting of a Mac is dropped as any unknown key was");
    setConfig({ enabled: true, roots: [dir], writable: [dir], libraryDir: "/Users/me/Zotero" });
  }
  // And on a Mac it is kept.
  await as("darwin", () => main.invoke("tools:set", { web: true }));
  assert.equal(readConfig().libraryDir, "/Users/me/Zotero");
});

/* ---------------- files for their owner ---------------- */

test("the settings file is written for its owner alone on a Mac, with the plain call elsewhere", T, async (t) => {
  await main.ready;
  noLibrary(t);
  setConfig({ enabled: false });
  const spy = mock.method(fs, "openSync");
  t.after(() => spy.mock.restore());
  const opened = () => spy.mock.calls.map((c) => c.arguments).filter((a) => /file-access\.json\.tmp$/.test(String(a[0])));
  await as("darwin", () => main.invoke("tools:set", { web: true }));
  assert.deepEqual(opened().map((a) => a.slice(1)), [["w", 0o600]]);
  spy.mock.resetCalls();
  for (const platform of ["win32", "linux"]) {
    await as(platform, () => main.invoke("tools:set", { web: false }));
  }
  assert.deepEqual(opened().map((a) => a.slice(1)), [["w"], ["w"]], "the same two arguments as before");
});

test("the settings file really has mode 600 after a save on a Mac", { skip: WIN ? "Windows files have no permission bits" : false, timeout: 30000 }, async (t) => {
  await main.ready;
  noLibrary(t);
  fs.rmSync(configFile, { force: true });
  await as("darwin", () => main.invoke("tools:set", { web: true }));
  assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);
});

/* ---------------- the permission note on a card ---------------- */

test("addMacWarning: a card for a folder macOS asks about says so, once; other folders and other systems get nothing", (t) => {
  const home = mock.method(os, "homedir", () => "/Users/me");
  t.after(() => home.mock.restore());
  const add = (card, platform) => { asSync(platform, () => fa.addMacWarning(card)); return card; };
  const w = add({ tool: "list_directory", path: "/Users/me/Documents/notes" }, "darwin").warnings;
  assert.equal(w.length, 1);
  assert.match(w[0], /macOS may ask for permission/);
  assert.equal(add({ tool: "read_file", path: "/Users/me/Downloads" }, "darwin").warnings.length, 1);
  assert.equal(add({ tool: "read_file", path: "/Volumes/Backup/x.txt" }, "darwin").warnings.length, 1);
  assert.equal(add({ tool: "run_command", cwd: "/Users/me/Desktop" }, "darwin").warnings.length, 1);
  assert.equal(add({ tool: "list_directory", folders: ["/Users/me/src", "/Users/me/Library/Mobile Documents/com~apple~CloudDocs"] }, "darwin").warnings.length, 1, "any of the folders");
  assert.equal(add({ tool: "read_file", path: "/USERS/ME/documents/x" }, "darwin").warnings.length, 1, "in any case");
  // Its own words are kept, and the sentence goes behind them.
  const own = add({ tool: "write_file", path: "/Users/me/Documents/a.txt", warnings: ["first"] }, "darwin").warnings;
  assert.equal(own.length, 2);
  assert.equal(own[0], "first");
  for (const card of [{ path: "/Users/me/src/a.txt" }, { path: "/Users/me/DocumentsX/a.txt" }, { cwd: "/tmp" }, { folders: [] }, { tool: "fetch_url" }]) {
    assert.ok(!("warnings" in add(card, "darwin")), JSON.stringify(card));
  }
  for (const platform of ["win32", "linux"]) {
    assert.ok(!("warnings" in add({ path: "/Users/me/Documents/a.txt" }, platform)), platform);
  }
});

/* ---------------- attaching a file ---------------- */

test("a file that is already attached, or lies in a folder of keys, is not copied again on a Mac; elsewhere the old answers stand", T, async (t) => {
  await main.ready;
  const dir = tempFolder(t, "llmchat-imp-");
  const ssh = path.join(dir, ".ssh");
  fs.mkdirSync(ssh);
  const inKeys = path.join(ssh, "notes.pdf");
  fs.writeFileSync(inKeys, "not a pdf");
  fs.mkdirSync(fa.attachmentsDir(), { recursive: true });
  const attached = path.join(fa.attachmentsDir(), "20260101-000000-a.pdf");
  fs.writeFileSync(attached, "not a pdf");
  t.after(() => fs.rmSync(attached, { force: true }));

  const mac = await as("darwin", () => main.invoke("tools:import-file", { path: inKeys }));
  assert.equal(mac.ok, false);
  assert.match(mac.text, /\.ssh, a folder of keys or credentials/, mac.text);
  const twice = await as("darwin", () => main.invoke("tools:import-file", { path: attached }));
  assert.equal(twice.ok, false);
  assert.match(twice.text, /already one of the attached files/, twice.text);
  // Elsewhere the same files get the answer the old code gave: they are read and found not to be PDFs.
  for (const platform of ["win32", "linux"]) {
    for (const file of [inKeys, attached]) {
      const r = await as(platform, () => main.invoke("tools:import-file", { path: file }));
      assert.equal(r.ok, false, platform);
      assert.match(r.text, /does not look like a Word, Excel, PowerPoint or PDF file/, platform + ": " + r.text);
    }
  }
  // A plain file elsewhere on a Mac goes on to the same check as before.
  const plain = path.join(dir, "plain.pdf");
  fs.writeFileSync(plain, "not a pdf");
  const r = await as("darwin", () => main.invoke("tools:import-file", { path: plain }));
  assert.match(r.text, /does not look like/);
});

test("importRefusal: the answers as sentences, and an empty one for an ordinary file", async (t) => {
  const dir = tempFolder(t, "llmchat-imp2-");
  const plain = path.join(dir, "paper.pdf");
  fs.writeFileSync(plain, "x");
  assert.equal(await fa.importRefusal(plain), "");
  assert.equal(await fa.importRefusal(path.join(dir, "missing.pdf")), "", "a name that is not there is for the stat above to refuse");
  fs.mkdirSync(path.join(dir, ".gnupg"));
  const key = path.join(dir, ".gnupg", "x.pdf");
  fs.writeFileSync(key, "x");
  assert.match(await fa.importRefusal(key), /\.gnupg/);
});

/* ---------------- where Zotero keeps its data ---------------- */

const SQLITE = "zotero.sqlite";
const existsIn = (...dirs) => { const set = new Set(dirs.map((d) => d + "/" + SQLITE)); return (p) => set.has(p); };
const denied = (code) => Object.assign(new Error(code), { code });
const PREFS = (dir) => '// Mozilla User Preferences\nuser_pref("extensions.zotero.lastOSVersion", "15.0");\nuser_pref("extensions.zotero.dataDir", ' + JSON.stringify(dir) + ");\nuser_pref(\"x\", 1);\n";

test("findLibrary on a Mac: ~/Zotero first, then the folder a profile names; ZOTERO_DIR alone when it is set", () => {
  const home = "/Users/me";
  const prefs = { "/Users/me/Library/Application Support/Zotero/Profiles/ab12.default/prefs.js": PREFS("/Volumes/Data/Zotero") };
  const base = {
    platform: "darwin",
    readDir: (d) => (d === "/Users/me/Library/Application Support/Zotero/Profiles" ? ["zz.other", "ab12.default"] : (() => { throw denied("ENOENT"); })()),
    readFile: (f) => { if (f in prefs) return prefs[f]; throw denied("ENOENT"); },
  };
  assert.equal(L.findLibrary({}, home, Object.assign({ exists: existsIn("/Users/me/Zotero", "/Volumes/Data/Zotero") }, base)), "/Users/me/Zotero", "the folder in the home first");
  assert.equal(L.findLibrary({}, home, Object.assign({ exists: existsIn("/Volumes/Data/Zotero") }, base)), "/Volumes/Data/Zotero", "then the one the profile names");
  assert.equal(L.findLibrary({}, home, Object.assign({ exists: existsIn() }, base)), null);
  // ZOTERO_DIR is the only place looked at.
  assert.equal(L.findLibrary({ ZOTERO_DIR: "/opt/z" }, home, Object.assign({ exists: existsIn("/opt/z", "/Users/me/Zotero") }, base)), "/opt/z");
  assert.equal(L.findLibrary({ ZOTERO_DIR: "/opt/missing" }, home, Object.assign({ exists: existsIn("/Users/me/Zotero") }, base)), null, "no fallback");
  // A folder the settings name comes before the others.
  assert.equal(L.findLibrary({}, home, Object.assign({ exists: existsIn("/Users/me/Zotero", "/Users/me/Elsewhere"), libraryDir: "/Users/me/Elsewhere" }, base)), "/Users/me/Elsewhere");
  assert.equal(L.findLibrary({}, home, Object.assign({ exists: existsIn("/Users/me/Zotero"), libraryDir: "relative/dir" }, base)), "/Users/me/Zotero", "a relative one is not taken");
});

test("findLibrary on a Mac: a profile that says to use its own data folder comes before a ~/Zotero left behind; one that does not say so does not", () => {
  const home = "/Users/me";
  const dir = "/Users/me/Library/Application Support/Zotero/Profiles";
  const prefsOf = (files) => ({
    platform: "darwin",
    readDir: (d) => { if (d === dir) return Object.keys(files); throw denied("ENOENT"); },
    readFile: (f) => { const name = f.slice(dir.length + 1).split("/")[0]; if (name in files) return files[name]; throw denied("ENOENT"); },
  });
  const USE = (data, use) => PREFS(data) + "user_pref(\"extensions.zotero.useDataDir\", " + use + ");\n";
  const find = (files, existing, extra, env) => L.findLibrary(env || {}, home, Object.assign({ exists: existsIn(...existing) }, prefsOf(files), extra || {}));
  const both = ["/Users/me/Zotero", "/Volumes/Data/Zotero"];
  // the profile uses its own folder: it is the library in use, whatever is left in ~/Zotero
  assert.equal(find({ "a.default": USE("/Volumes/Data/Zotero", "true") }, both), "/Volumes/Data/Zotero");
  assert.equal(find({ "a.default": USE("/Volumes/Data/Zotero", "true") }, ["/Users/me/Zotero"]), "/Users/me/Zotero", "its folder is not there: ~/Zotero");
  // the profile names a folder but does not use it (or does not say): ~/Zotero stays first, as it was
  assert.equal(find({ "a.default": USE("/Volumes/Data/Zotero", "false") }, both), "/Users/me/Zotero");
  assert.equal(find({ "a.default": PREFS("/Volumes/Data/Zotero") }, both), "/Users/me/Zotero");
  assert.equal(find({ "a.default": USE("/Volumes/Data/Zotero", "false") }, ["/Volumes/Data/Zotero"]), "/Volumes/Data/Zotero", "and it is still tried when ~/Zotero is not there");
  // only a plain true counts: not a string, not a comment, not a longer name
  assert.equal(find({ "a.default": USE("/Volumes/Data/Zotero", "\"true\"") }, both), "/Users/me/Zotero");
  assert.equal(find({ "a.default": PREFS("/Volumes/Data/Zotero") + "// user_pref(\"extensions.zotero.useDataDir\", true);\n" }, both), "/Users/me/Zotero");
  assert.equal(find({ "a.default": PREFS("/Volumes/Data/Zotero") + "user_pref(\"extensions.zotero.useDataDirX\", true);\n" }, both), "/Users/me/Zotero");
  // the default profile is read first among those that use their folder
  assert.equal(find({ "b.other": USE("/Volumes/B", "true"), "a.default": USE("/Volumes/A", "true") }, ["/Volumes/A", "/Volumes/B", "/Users/me/Zotero"]), "/Volumes/A");
  assert.equal(find({ "b.other": USE("/Volumes/B", "true"), "a.default": USE("/Volumes/A", "false") }, ["/Volumes/A", "/Volumes/B", "/Users/me/Zotero"]), "/Volumes/B", "a profile that uses its folder beats one that only names it");
  // the setting of the app and ZOTERO_DIR still come first, and ZOTERO_DIR alone
  assert.equal(find({ "a.default": USE("/Volumes/Data/Zotero", "true") }, [...both, "/Users/me/Elsewhere"], { libraryDir: "/Users/me/Elsewhere" }), "/Users/me/Elsewhere");
  assert.equal(find({ "a.default": USE("/Volumes/Data/Zotero", "true") }, [...both, "/opt/z"], null, { ZOTERO_DIR: "/opt/z" }), "/opt/z");
  assert.equal(find({ "a.default": USE("/Volumes/Data/Zotero", "true") }, both, null, { ZOTERO_DIR: "/opt/missing" }), null);
});

test("findLibrary reads the profile's line only as text, in a plain absolute form, from a small file", () => {
  const home = "/Users/me";
  const profile = "/Users/me/Library/Application Support/Zotero/Profiles";
  const find = (text, names = ["p.default"], exists = existsIn("/Z/Lib", "/Z/My \"Lib\"")) => L.findLibrary({}, home, {
    platform: "darwin", exists, readDir: () => names, readFile: () => text,
  });
  assert.equal(find(PREFS("/Z/Lib")), "/Z/Lib");
  assert.equal(find(PREFS('/Z/My "Lib"')), '/Z/My "Lib"', "a quote in the path is escaped in the file");
  assert.equal(find('  user_pref( "extensions.zotero.dataDir" , "/Z/Lib" ) ;\n'), "/Z/Lib", "spaces are allowed");
  assert.equal(find(PREFS("Z/Lib")), null, "not absolute");
  assert.equal(find(PREFS("/Z/Lib\nrm")), null, "no control character");
  assert.equal(find('user_pref("extensions.zotero.dataDir", "/Z/Lib" + evil());\n'), null, "not a plain string");
  assert.equal(find('// user_pref("extensions.zotero.dataDir", "/Z/Lib");\n'), null, "a comment is not a setting");
  assert.equal(find("x".repeat((1 << 20) + 1) + PREFS("/Z/Lib")), null, "over 1 MiB");
  assert.equal(find(undefined), null);
  assert.equal(find(PREFS("/Z/Lib"), ["..", ".", "a/b", "a\\b", ""]), null, "only plain names of folders in the profiles folder");
  // The default profile is read first.
  const seen = [];
  L.findLibrary({}, home, { platform: "darwin", exists: () => false, readDir: () => ["b.other", "a.default", "c.default-release"], readFile: (f) => { seen.push(f.slice(profile.length + 1)); return ""; } });
  assert.deepEqual(seen, ["a.default/prefs.js", "c.default-release/prefs.js", "b.other/prefs.js"]);
});

test("findLibrary says when macOS refused the look, instead of 'not found'; nothing else gives a hint", () => {
  const home = "/Users/me";
  const hint = (extra, platform = "darwin") => L.libraryHint({}, home, Object.assign({ platform }, extra));
  const eperm = (code) => () => { throw denied(code); };
  for (const code of ["EPERM", "EACCES"]) {
    assert.match(hint({ exists: eperm(code), readDir: eperm("ENOENT") }), /macOS blocked access/, code);
    assert.equal(L.findLibrary({}, home, { platform: "darwin", exists: eperm(code), readDir: eperm("ENOENT") }), null);
  }
  assert.match(hint({ exists: () => false, readDir: eperm("EACCES") }), /macOS blocked access/, "the profiles folder refused");
  assert.match(hint({ exists: () => false, readDir: () => ["p.default"], readFile: eperm("EPERM") }), /macOS blocked access/, "the prefs.js refused");
  assert.equal(hint({ exists: () => false, readDir: eperm("ENOENT") }), "", "not there is not a refusal");
  assert.equal(hint({ exists: eperm("EIO"), readDir: eperm("ENOENT") }), "", "another error has no hint");
  assert.equal(hint({ exists: existsIn("/Users/me/Zotero") }), "", "found: nothing to say");
  assert.equal(hint({ exists: eperm("EPERM") }, "win32"), "", "not off macOS");
  assert.equal(hint({ exists: eperm("EPERM") }, "linux"), "");
});

test("findLibrary off macOS looks where it always did: the one folder, in the Windows or Linux way, with no look at a profile", () => {
  for (const platform of ["win32", "linux"]) {
    const seen = [];
    const extra = { platform, exists: (p) => { seen.push(p); return false; }, readDir: () => { throw new Error("no profile look"); }, readFile: () => { throw new Error("no profile look"); }, libraryDir: "/x/ignored" };
    assert.equal(L.findLibrary({}, path.join("home", "me"), extra), null);
    assert.deepEqual(seen, [path.join("home", "me", "Zotero", "zotero.sqlite")], platform);
    seen.length = 0;
    assert.equal(L.findLibrary({ ZOTERO_DIR: "/opt/z" }, "home", extra), null);
    assert.deepEqual(seen, [path.join("/opt/z", "zotero.sqlite")], platform);
  }
});

test("findLibrary with the real file system on a Mac-style tree (default look, default read)", posixOnly, (t) => {
  const home = tempFolder(t, "llmchat-zhome-");
  const data = path.join(home, "Elsewhere", "ZoteroData");
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, SQLITE), "");
  const profile = path.join(home, "Library", "Application Support", "Zotero", "Profiles", "q1.default");
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, "prefs.js"), PREFS(data));
  assert.equal(L.findLibrary({}, home, { platform: "darwin" }), data);
  fs.mkdirSync(path.join(home, "Zotero"));
  fs.writeFileSync(path.join(home, "Zotero", SQLITE), "");
  assert.equal(L.findLibrary({}, home, { platform: "darwin" }), path.join(home, "Zotero"));
  // A prefs.js that is a link is not followed, and a big one is not read.
  fs.rmSync(path.join(home, "Zotero"), { recursive: true });
  fs.rmSync(path.join(profile, "prefs.js"));
  fs.writeFileSync(path.join(home, "real-prefs.js"), PREFS(data));
  fs.symlinkSync(path.join(home, "real-prefs.js"), path.join(profile, "prefs.js"));
  assert.equal(L.findLibrary({}, home, { platform: "darwin" }), null, "a link is refused");
  fs.rmSync(path.join(profile, "prefs.js"));
  fs.writeFileSync(path.join(profile, "prefs.js"), PREFS(data) + "// " + "x".repeat((1 << 20) + 10));
  assert.equal(L.findLibrary({}, home, { platform: "darwin" }), null, "over 1 MiB");
});

test("the library tools keep the answer they gave when no library is found (the sentence is the old one)", T, async (t) => {
  await main.ready;
  noLibrary(t);
  setConfig({ enabled: false, library: true });
  for (const platform of ["win32", "linux"]) {
    const r = await as(platform, () => main.invoke("tools:run", { runId: "z-" + platform, name: "search_library", args: { query: "x" } }));
    assert.equal(r.ok, false);
    assert.equal(r.text, "Error: no Zotero library was found on this computer.", platform);
  }
});

/* ---------------- the page: cards, folders, Zotero and script names on a Mac ---------------- */

const ROOT = path.join(__dirname, "..");
const PLATFORM_SRC = fs.readFileSync(path.join(ROOT, "platform.js"), "utf8");
const call = (id, name, args) => ({ id, name, arguments: JSON.stringify(args) });
const ALL = {
  enabled: true, ask: true, roots: [{ path: "/Users/me/notes", exists: true, writable: true }],
  askWrite: true, web: false, askWeb: true, shell: true, askShell: true,
  shellName: "bash 3.2 on macOS", shellCwd: "/Users/me/notes", backupDir: "/Users/me/backups",
};

// The page with platform.js loaded as index.html does (first, with api.platform set); undefined = no platform.js.
async function pageAs(platform, opts) {
  const real = vm.runInContext;
  let primed = false;
  vm.runInContext = function (code, sandbox, options) {
    if (!primed && sandbox && sandbox.api) {
      primed = true;
      if (platform !== undefined) {
        sandbox.api.platform = platform;
        if (!(options && options.filename === "platform.js")) real.call(vm, PLATFORM_SRC, sandbox, { filename: "platform.js" });
      }
    }
    return real.call(vm, code, sandbox, options);
  };
  try { return await loadPage(opts); } finally { vm.runInContext = real; }
}
const VARIANTS = [["a Mac", "darwin", true], ["Windows", "win32", false], ["Linux", "linux", false], ["no platform.js", undefined, false]];

for (const [label, platform, mac] of VARIANTS) {
  test("the page, " + label + ": a command's risk lines " + (mac ? "are shown under the warnings, in the card's style, and a phone is given them" : "are not shown, whatever the card holds"), T, async () => {
    const risks = ["Uses sudo, su or doas: it runs as administrator where no password is needed.", "osascript can control other apps on this Mac."];
    const check = (req) => {
      const r = defaultCheck(req);
      if (r.ok && req.name === "run_command") r.card = { tool: "run_command", command: String(req.args.command), cwd: "/Users/me/notes", timeoutSec: 60, shell: "bash 3.2 on macOS", risks };
      return r;
    };
    const h = await pageAs(platform, { tools: ALL, check });
    await h.send("do it");
    await h.done([call("c1", "run_command", { command: "sudo ls" })]);
    assert.equal(h.cards().length, 1);
    const lines = h.doc.querySelectorAll(".fa-risk");
    if (mac) {
      assert.equal(lines.length, 2);
      assert.match(lines[0].className, /fa-card-warn/);
      assert.equal(lines[0].textContent, risks[0]);
      assert.match(h.cardText(), /Uses sudo/);
      // The warning about permissions stays first.
      assert.ok(h.cardText().indexOf("A command runs with your permissions") < h.cardText().indexOf("Uses sudo"));
      const ask = h.run("JSON.stringify(window.FileAccess.pendingAsk())");
      const warnings = JSON.parse(ask).warnings;
      assert.deepEqual(warnings.slice(-2), risks, "the phone is shown the same lines");
    } else {
      assert.equal(lines.length, 0);
      assert.doesNotMatch(h.cardText(), /Uses sudo/);
      const warnings = JSON.parse(h.run("JSON.stringify(window.FileAccess.pendingAsk())")).warnings;
      assert.ok(warnings.every((w) => !/sudo/.test(w)));
    }
  });

  test("the page, " + label + ": a read card's note about macOS permission " + (mac ? "is shown" : "is not shown"), T, async () => {
    const note = "macOS may ask for permission on the Mac itself";
    const check = (req) => {
      const r = defaultCheck(req);
      if (r.ok && req.name === "list_directory") r.card.warnings = [note];
      return r;
    };
    const h = await pageAs(platform, { tools: ALL, check });
    await h.send("look");
    await h.done([call("c1", "list_directory", { path: "/Users/me/notes" })]);
    assert.equal(h.cards().length, 1);
    if (mac) assert.match(h.cardText(), /macOS may ask for permission/);
    else assert.doesNotMatch(h.cardText(), /macOS may ask for permission/);
  });

  test("the page, " + label + ": a write to " + (mac ? "an AppleScript, a Terminal file or an Automator workflow asks" : "those files does not ask") + " even where the chat allows writing", T, async () => {
    const h = await pageAs(platform, { tools: ALL });
    await h.send("write some files");
    await h.done([call("c1", "write_file", { path: "/Users/me/notes/a.txt", content: "one" })]);
    await h.choose("Allow writing for this chat");
    await h.finishRun({ ok: true, text: "Created a.txt", summary: "Created a.txt" });
    for (const [i, name] of ["x.scpt", "y.applescript", "z.workflow", "t.terminal", "u.tool", "S.SCPTD"].entries()) {
      const checked = h.log.checkTool.length;
      await h.done([call("w" + i, "write_file", { path: "/Users/me/notes/" + name, content: "x" })]);
      if (mac) {
        assert.equal(h.log.checkTool.length, checked + 1, name + " was checked");
        assert.equal(h.cards().length, 1, name + " asks");
        await h.choose("Deny");
      } else {
        // Allowed for the chat, a write runs with no card and no look ahead.
        assert.equal(h.log.checkTool.length, checked, name + " was not checked");
        assert.equal(h.cards().length, 0, name + " runs under the chat's permission");
        await h.finishRun({ ok: true, text: "Created " + name, summary: "Created " + name });
      }
    }
  });
}

test("the page's helpers: a Mac's script names count only when a Mac is asked, and the list equals filetools.js's", () => {
  assert.deepEqual([...pageFa.SCRIPT_EXTS_MAC].sort(), [...ft.SCRIPT_EXTS_MAC].sort());
  for (const p of ["a.scpt", "dir/y.applescript", "z.workflow", "T.terminal", "u.tool", "S.SCPTD", "file:///Users/me/a.scpt"]) {
    assert.equal(pageFa.isScriptPath(p, "darwin"), true, p);
    assert.equal(pageFa.isScriptPath(p, "win32"), false, p);
    assert.equal(pageFa.isScriptPath(p, "linux"), false, p);
    assert.equal(pageFa.isScriptPath(p), false, p + ": under Node there is no page platform");
  }
  // The Windows names are scripts everywhere, as they were.
  for (const platform of ["darwin", "win32", "linux", undefined]) assert.equal(pageFa.isScriptPath("run.bat", platform), true, String(platform));
  // Where filetools.js says script or autorun for the extension, so does the page (the terminal files are a script there too).
  for (const ext of pageFa.SCRIPT_EXTS_MAC.concat("terminal")) {
    const code = ft.codeBearing("/Users/me/x." + ext, "darwin");
    assert.equal(code && code.kind, "script", ext);
  }
});

test("the page, a Mac: the folders of another computer are listed as not here, and offer nothing", T, async () => {
  const roots = [{ path: "/Users/me/notes", exists: true, writable: false }, { path: "C:\\Users\\a\\Documents", exists: false, writable: false, foreign: true }];
  const h = await pageAs("darwin", { tools: { enabled: true, ask: true, roots } });
  h.doc.getElementById("settingsBtn").click();
  await h.settle();
  const list = h.doc.getElementById("faRoots").textContent;
  assert.match(list, /C:\\Users\\a\\Documents \(not on this computer\)/);
  assert.match(list, /\/Users\/me\/notes/);
  assert.doesNotMatch(h.run("FileAccess.systemNote()"), /Documents/, "the model is not told of it");
  // Only that folder: the tools are not offered.
  const only = await pageAs("darwin", { tools: { enabled: true, ask: true, roots: [roots[1]] } });
  assert.equal(only.run("FileAccess.toolsOn()"), false);
  only.doc.getElementById("settingsBtn").click();
  await only.settle();
  assert.doesNotMatch(only.doc.getElementById("faRoots").textContent, /No folders yet/);
  // The button removes it through the main process, as it does any folder.
  const rm = only.doc.getElementById("faRoots").querySelectorAll("button").find((b) => /Remove/.test(b.textContent));
  assert.ok(rm, "a Remove button");
});

for (const [label, platform, mac] of VARIANTS) {
  test("the page, " + label + ": with no Zotero library the Settings line " + (mac ? "names ~/Zotero and says why macOS may hide it" : "is the old sentence"), T, async () => {
    const h = await pageAs(platform, { tools: { enabled: false, library: true, libraryDir: "", libraryHint: "macOS blocked access (Privacy & Security). Allow Local LLM Chat there." } });
    h.doc.getElementById("settingsBtn").click();
    await h.settle();
    const text = h.doc.getElementById("faLibraryHint").textContent;
    if (mac) {
      assert.match(text, /~\/Zotero/);
      assert.match(text, /macOS blocked access/);
    } else {
      assert.equal(text, "No Zotero library was found (the app looks in your Zotero folder, or the one named by ZOTERO_DIR).");
    }
    assert.equal(h.doc.getElementById("faLibrary").disabled, true);
  });
}
