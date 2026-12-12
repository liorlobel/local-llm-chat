"use strict";
// What filetools.js does differently on macOS, and that it does nothing differently anywhere else.
// The platform is an argument (or an option of prepareContext), so nearly all of this runs on
// Windows and Linux hosts too; the few checks that need the host's own path rules or a real Mac
// say so. The first half pins Windows and Linux against test/fixtures/sandbox-golden.json, the
// answers the file gave before macOS was added.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ft = require("../filetools");

const WIN = process.platform === "win32";
const posixOnly = { skip: WIN ? "needs POSIX path rules" : false };
const winOnly = { skip: WIN ? false : "needs Windows path rules" };
const macOnly = { skip: process.platform === "darwin" ? false : "needs a real Mac" };

const golden = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "sandbox-golden.json"), "utf8"));
const HOST = WIN ? "win" : "posix";
const NFD_E = "e" + String.fromCharCode(0x301);
const NFC_E = String.fromCharCode(0xe9);
const KELVIN = String.fromCharCode(0x212a);

// Runs fn with process.platform set to platform, restoring it afterwards (also when fn throws).
function withPlatform(platform, fn) {
  const saved = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try { return fn(); } finally { Object.defineProperty(process, "platform", saved); }
}
async function withPlatformAsync(platform, fn) {
  const saved = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try { return await fn(); } finally { Object.defineProperty(process, "platform", saved); }
}

const DIRS = [true, false, undefined];

// ---------- Windows and Linux answer as they did ----------

test("golden: isPrivateName answers on win32 and linux are what they were", () => {
  const bad = [];
  for (const e of golden.privateName) {
    if (e.flavor === "any") {
      for (const [plat, want] of [["win32", e.win32], ["linux", e.linux]]) {
        const got = DIRS.map((d) => ft.isPrivateName(e.name, d, undefined, plat));
        if (JSON.stringify(got) !== JSON.stringify(want)) bad.push([plat, e.name, got, want]);
      }
    } else if (e.flavor === HOST) {
      const plat = WIN ? "win32" : "linux";
      const got = DIRS.map((d) => ft.isPrivateName(e.name, d, e.above, plat));
      if (JSON.stringify(got) !== JSON.stringify(e[plat])) bad.push([plat, e.name, e.above, got, e[plat]]);
    }
  }
  assert.deepEqual(bad, []);
  assert.ok(golden.privateName.length > 1000);
});

test("golden: the default platform is the real one (nothing is chosen at load time)", () => {
  const plat = WIN ? "win32" : "linux";
  for (const e of golden.privateName) {
    if (e.flavor !== "any") continue;
    const got = DIRS.map((d) => ft.isPrivateName(e.name, d));
    if (process.platform === "darwin") continue;
    assert.deepEqual(got, e[plat], e.name);
  }
});

test("golden: privateRootName answers on win32 and linux are what they were", () => {
  const bad = [];
  for (const e of golden.privateRoot) {
    if (e.flavor !== HOST) continue;
    const plat = WIN ? "win32" : "linux";
    const got = ft.privateRootName(e.path, plat);
    if (got !== e[plat]) bad.push([e.path, got, e[plat]]);
  }
  assert.deepEqual(bad, []);
});

test("golden: codeBearing answers on win32 and linux are what they were", () => {
  const bad = [];
  for (const e of golden.codeBearing) {
    for (const plat of ["win32", "linux"]) {
      const got = ft.codeBearing(e.path, plat);
      if (JSON.stringify(got) !== JSON.stringify(e.value)) bad.push([plat, e.path, got, e.value]);
    }
  }
  assert.deepEqual(bad, []);
});

test("golden: the folders the walks skip on win32 and linux are the same", () => {
  assert.ok(golden.skipDirs.length >= 20);
  const bad = [];
  for (const e of golden.skipProbe) {
    for (const plat of ["win32", "linux"]) {
      if (ft.isSkipDir(e.name, plat) !== e.skip) bad.push([plat, e.name]);
      // the parent never matters off macOS
      if (ft.isSkipDir(e.name, plat, "Library") !== e.skip) bad.push([plat, e.name, "Library"]);
    }
  }
  assert.deepEqual(bad, []);
  for (const n of golden.skipDirs) assert.equal(ft.isSkipDir(n, "win32"), true, n);
});

test("golden: isInside answers on this host's platform are what they were", () => {
  const bad = [];
  for (const e of golden.inside) {
    if (e.flavor !== HOST) continue;
    const plat = WIN ? "win32" : "linux";
    const got = withPlatform(plat, () => ft.isInside(e.child, e.parent));
    if (got !== e[plat]) bad.push([e.child, e.parent, got, e[plat]]);
  }
  assert.deepEqual(bad, []);
});

test("golden: checkShape answers on win32 and linux are what they were", () => {
  const run = (abs, plat) => {
    try { const v = ft.checkShape(abs, plat); return { ok: true, value: v === undefined ? null : v }; } catch (e) { return { ok: false, message: e.message }; }
  };
  const bad = [];
  for (const e of golden.shape) {
    // the Windows rules are text rules, so any host can run them
    const plat = e.flavor === "win" ? "win32" : "linux";
    const got = run(e.abs, plat);
    if (JSON.stringify(got) !== JSON.stringify(e[plat])) bad.push([plat, e.abs, got, e[plat]]);
  }
  assert.deepEqual(bad, []);
  // Linux never refuses on shape: macOS's ..namedfork stays an ordinary name there.
  assert.equal(ft.checkShape("/a/b/..namedfork/rsrc", "linux"), undefined);
});

test("golden: isOnlineOnly answers on win32 and linux are what they were", () => {
  const bad = [];
  for (const e of golden.online) {
    const st = { isFile: () => e.st.isFile, blocks: e.st.blocks, size: e.st.size };
    if (ft.isOnlineOnly(st, "win32") !== e.win32) bad.push(["win32", e.st]);
    if (ft.isOnlineOnly(st, "linux") !== e.linux) bad.push(["linux", e.st]);
    // a name changes nothing there
    if (ft.isOnlineOnly(st, "win32", ".Doc.icloud") !== e.win32) bad.push(["win32 name", e.st]);
    if (ft.isOnlineOnly(st, "linux", ".Doc.icloud") !== e.linux) bad.push(["linux name", e.st]);
  }
  assert.deepEqual(bad, []);
});

// ---------- a folder, listed, found in and searched ----------

function buildTree() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-macft-")));
  const { files, dirs } = golden.listing;
  for (const f of files) fs.writeFileSync(path.join(dir, f), "a needle in a haystack\n");
  for (const [d, kids] of Object.entries(dirs)) {
    fs.mkdirSync(path.join(dir, d), { recursive: true });
    for (const k of kids) {
      if (k.endsWith("/")) fs.mkdirSync(path.join(dir, d, k), { recursive: true });
      else fs.writeFileSync(path.join(dir, d, k), "needle inside\n");
    }
  }
  fs.writeFileSync(path.join(dir, "Library", "Caches", "cc.txt"), "needle in library caches\n");
  fs.writeFileSync(path.join(dir, "proj", "Library", "w.txt"), "needle in proj library\n");
  fs.writeFileSync(path.join(dir, "proj", "src", "s.txt"), "needle in proj src\n");
  return dir;
}

// The same reading of the three tools as the one the fixture was made with.
async function listing(dir, platform) {
  const base = dir.split("\\").join("/");
  const norm = (t) => t.split(dir).join("<BASE>").split(base).join("<BASE>").split("\\").join("/");
  const opts = { roots: [dir], platform };
  const names = (text) => text.split("\n").slice(1).map((l) => l.replace(/\s+\(.*\)$/, "").replace(/\s{2}\(link.*$/, "")).sort();
  const out = {};
  const lst = await ft.runTool("list_directory", { path: dir }, opts);
  out.list = { head: norm(lst.text.split("\n")[0]), names: names(norm(lst.text)) };
  const sub = await ft.runTool("list_directory", { path: dir + "/proj" }, opts);
  out.listProj = { head: norm(sub.text.split("\n")[0]), names: names(norm(sub.text)) };
  const found = await ft.runTool("find_files", { pattern: "*", path: dir }, opts);
  out.find = norm(found.text).split("\n").map((l) => l.replace(/\s+\([^)]*\)$/, "")).filter((l) => l.startsWith("<BASE>")).sort();
  out.findHead = norm(found.text).split("\n")[0].replace(/\d+ matches/, "N matches");
  const txt = await ft.runTool("find_files", { pattern: "*.txt", path: dir }, opts);
  out.findTxt = norm(txt.text).split("\n").map((l) => l.replace(/\s+\([^)]*\)$/, "")).filter((l) => l.startsWith("<BASE>")).sort();
  const se = await ft.runTool("search_text", { query: "needle", path: dir }, opts);
  out.search = norm(se.text).split("\n").filter((l) => l.startsWith("<BASE>")).sort();
  out.searchHead = norm(se.text).split("\n")[0];
  out.searchNot = norm(se.text).split("\n").filter((l) => l.startsWith("Not searched"));
  return out;
}

test("golden: a folder with macOS leftovers is listed, found in and searched on win32 and linux as it always was", async () => {
  const dir = buildTree();
  try {
    for (const plat of ["win32", "linux"]) {
      const got = await listing(dir, plat);
      assert.deepEqual(got, golden.listing.result, plat);
    }
    // and with no platform given, on a host that is neither Mac
    if (process.platform !== "darwin") assert.deepEqual(await listing(dir, undefined), golden.listing.result);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("on macOS the leftovers are hidden, the system's folders are not walked, and everything else is as before", async () => {
  const dir = buildTree();
  try {
    const got = await listing(dir, "darwin");
    const old = golden.listing.result;
    const litter = [".DS_Store", "._a.txt", "._report.docx", ".localized", ".com.apple.timemachine.donotpresent"];
    for (const n of litter) {
      assert.ok(old.list.names.includes(n), n + " was listed before");
      assert.ok(!got.list.names.includes(n), n + " is hidden on macOS");
      assert.ok(!got.find.includes("<BASE>/" + n), n + " is not found");
    }
    assert.match(got.list.head, /\(5 macOS system files not shown\)/);
    // not entered: the folders are still there, their contents are not
    for (const d of [".Trash", "__MACOSX", ".Spotlight-V100", ".fseventsd", ".TemporaryItems", ".DocumentRevisions-V100"]) {
      assert.ok(got.find.includes("<BASE>/" + d + "/"), d + " is listed");
      assert.ok(!got.find.some((l) => l.startsWith("<BASE>/" + d + "/") && l.length > d.length + 9), d + " is not entered");
    }
    assert.ok(got.find.includes("<BASE>/Library/Caches/"));
    assert.ok(!got.find.includes("<BASE>/Library/Caches/cc.txt"), "Library/Caches is not entered");
    assert.ok(got.find.includes("<BASE>/Caches/c.txt"), "a Caches folder outside Library is");
    assert.ok(got.find.includes("<BASE>/proj/Library/w.txt"), "a Library folder below another folder is walked");
    assert.ok(got.search.every((l) => !/__MACOSX|\.Trash|Library\/Caches/.test(l)));
    // nothing that was found before is lost, except the leftovers and what is below the skipped folders
    const gone = old.find.filter((l) => !got.find.includes(l));
    for (const l of gone) {
      // the names that are private on macOS are not listed either (a folder called Keychains only below a Library folder, posix paths only)
      const priv = [".zsh_history", "Cookies.binarycookies", "a.keychain-db"].some((n) => l === "<BASE>/" + n) || (!WIN && l === "<BASE>/Library/Keychains/");
      assert.ok(priv || litter.some((n) => l === "<BASE>/" + n) || /^<BASE>\/(\.Trash|__MACOSX|\.Spotlight-V100|\.fseventsd|\.TemporaryItems|\.DocumentRevisions-V100|Library\/Caches)\//.test(l), l);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("on macOS a name with a carriage return does not break the line of a listing", async () => {
  if (WIN) return; // Windows cannot hold such a name
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-macft-")));
  try {
    fs.writeFileSync(path.join(dir, "a" + String.fromCharCode(13) + "b.txt"), "x\n");
    const r = await ft.runTool("list_directory", { path: dir }, { roots: [dir], platform: "darwin" });
    assert.ok(!/\r/.test(r.text), "no raw carriage return");
    assert.ok(r.text.includes("a" + String.fromCharCode(0xfffd) + "b.txt"));
    const f = await ft.runTool("find_files", { pattern: "*.txt", path: dir }, { roots: [dir], platform: "darwin" });
    assert.ok(!/\r/.test(f.text));
    // other platforms are untouched
    const old = await ft.runTool("list_directory", { path: dir }, { roots: [dir], platform: "linux" });
    assert.ok(/a\rb\.txt/.test(old.text));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- macOS is never less strict ----------

test("everything that was private, code or skipped on win32 and linux still is on macOS", () => {
  const bad = [];
  for (const e of golden.privateName) {
    if (e.flavor === "any") {
      DIRS.forEach((d, i) => {
        if ((e.win32[i] || e.linux[i]) && !ft.isPrivateName(e.name, d, undefined, "darwin")) bad.push(["private", e.name, d]);
      });
    } else if (e.flavor === HOST && !WIN) {
      DIRS.forEach((d, i) => {
        if (e.linux[i] && !ft.isPrivateName(e.name, d, e.above, "darwin")) bad.push(["private", e.name, e.above, d]);
      });
    }
  }
  const rank = { script: 1, autorun: 2 };
  for (const e of golden.codeBearing) {
    const now = ft.codeBearing(e.path, "darwin");
    if (e.value && (!now || rank[now.kind] < rank[e.value.kind])) bad.push(["code", e.path]);
    if (e.value && now && now.kind === e.value.kind && now.reason !== e.value.reason) bad.push(["reason", e.path]);
  }
  for (const e of golden.skipProbe) if (e.skip && !ft.isSkipDir(e.name, "darwin")) bad.push(["skip", e.name]);
  for (const e of golden.privateRoot) {
    if (e.flavor === "posix" && e.linux && !WIN && !ft.privateRootName(e.path, "darwin")) bad.push(["root", e.path]);
  }
  for (const e of golden.online) {
    const st = { isFile: () => e.st.isFile, blocks: e.st.blocks, size: e.st.size };
    if (e.win32 && !ft.isOnlineOnly(st, "darwin")) bad.push(["online", e.st]);
  }
  if (!WIN) {
    for (const e of golden.inside) {
      if (e.flavor === "posix" && e.linux && !withPlatform("darwin", () => ft.isInside(e.child, e.parent))) bad.push(["inside", e.child, e.parent]);
    }
  }
  assert.deepEqual(bad, []);
});

// ---------- the fold ----------

const FOLD_SAMPLES = ["", "abc", "ABC", "Mixed Case.TXT", "C:\\Users\\Me", "/Users/Me/Docs", "caf" + NFC_E, "caf" + NFD_E, "CAF" + NFC_E.toUpperCase(),
  "work" + KELVIN, "WORK" + KELVIN, "Stra" + String.fromCharCode(0xdf) + "e", "STRASSE", String.fromCharCode(0x131) + "stanbul", "I", "i", String.fromCharCode(0x130),
  "Ma" + String.fromCharCode(0xf1) + "ana", "MA" + String.fromCharCode(0xd1) + "ANA", "A" + String.fromCharCode(0x30a) + "ngstr" + String.fromCharCode(0xf6) + "m", "a b", "  A  ", "A" + String.fromCharCode(0x300),
  String.fromCharCode(0x3a3), String.fromCharCode(0x3c3), String.fromCharCode(0x3c2), "Z" + String.fromCharCode(0x1e9e), "A" + String.fromCharCode(0x30a), "ONE two THREE", "x".repeat(40) + "Y"];

test("foldCase: win32 lower-cases, linux changes nothing, exactly as sameCase did", () => {
  assert.ok(FOLD_SAMPLES.length >= 28);
  for (const s of FOLD_SAMPLES) {
    assert.equal(ft.foldCase(s, "win32"), s.toLowerCase(), JSON.stringify(s));
    assert.equal(ft.foldCase(s, "linux"), s, JSON.stringify(s));
    assert.equal(ft.foldCase(s, "freebsd"), s);
  }
  // sameCase reads the platform when it is called
  for (const s of FOLD_SAMPLES) {
    assert.equal(withPlatform("win32", () => ft.sameCase(s)), s.toLowerCase());
    assert.equal(withPlatform("linux", () => ft.sameCase(s)), s);
  }
});

test("foldCase: macOS ignores case and the two forms of an accent, and keeps ss apart from the sharp s", () => {
  assert.equal(ft.foldCase("Caf" + NFD_E, "darwin"), ft.foldCase("CAF" + NFC_E, "darwin"));
  assert.equal(ft.foldCase("caf" + NFD_E, "darwin"), "caf" + NFC_E);
  assert.notEqual(ft.foldCase("Stra" + String.fromCharCode(0xdf) + "e", "darwin"), ft.foldCase("STRASSE", "darwin"));
  assert.equal(ft.foldCase("README.md", "darwin"), "readme.md");
  assert.equal(ft.foldCase("", "darwin"), "");
  // win32 does not merge the accent forms
  assert.notEqual(ft.foldCase("caf" + NFD_E, "win32"), ft.foldCase("caf" + NFC_E, "win32"));
});

test("normalizeDataVolume strips /System/Volumes/Data from the front only", () => {
  const n = ft.normalizeDataVolume;
  assert.equal(n("/System/Volumes/Data/Users/me"), "/Users/me");
  assert.equal(n("/System/Volumes/Data"), "/");
  assert.equal(n("/System/Volumes/Data/"), "/");
  assert.equal(n("/system/volumes/data/Users/me"), "/Users/me");
  assert.equal(n("/System/Volumes/DataX/a"), "/System/Volumes/DataX/a");
  assert.equal(n("/System/Volumes/Data2"), "/System/Volumes/Data2");
  assert.equal(n("/System/Volumes/Preboot/a"), "/System/Volumes/Preboot/a");
  assert.equal(n("/Users/me/System/Volumes/Data/x"), "/Users/me/System/Volumes/Data/x");
  assert.equal(n("/Users/me"), "/Users/me");
  assert.equal(n(""), "");
});

test("on macOS isInside folds case, accents and the data volume; elsewhere it does not", posixOnly, () => {
  const inside = (c, p, plat) => withPlatform(plat, () => ft.isInside(c, p));
  assert.equal(inside("/Users/Me/Docs/a.txt", "/users/me", "darwin"), true);
  assert.equal(inside("/Users/me/caf" + NFD_E + "/a", "/Users/me/CAF" + NFC_E, "darwin"), true);
  assert.equal(inside("/System/Volumes/Data/Users/me/x", "/Users/me", "darwin"), true);
  assert.equal(inside("/Users/me/x", "/System/Volumes/Data/Users/me", "darwin"), true);
  assert.equal(inside("/System/Volumes/Data/Users/me", "/Users/me2", "darwin"), false);
  assert.equal(inside("/Users/mex", "/Users/me", "darwin"), false);
  assert.equal(inside("/Users/Me/x", "/users/me", "linux"), false);
  assert.equal(inside("/System/Volumes/Data/Users/me/x", "/Users/me", "linux"), false);
  assert.equal(inside("/a", "/a", "darwin"), true);
});

test("on macOS isInsideReal treats the data volume as the same folder", posixOnly, () => {
  assert.equal(withPlatform("darwin", () => ft.isInsideReal("/System/Volumes/Data/Users/me/x", "/Users/me")), true);
  assert.equal(withPlatform("darwin", () => ft.isInsideReal("/Users/me/x", "/System/Volumes/Data/Users/me")), true);
  assert.equal(withPlatform("linux", () => ft.isInsideReal("/System/Volumes/Data/Users/me/x", "/Users/me")), false);
  // case still counts below the volume name (the file ID decides, see insideRoot)
  assert.equal(withPlatform("darwin", () => ft.isInsideReal("/Users/Me/x", "/Users/me")), false);
});

// ---------- shape ----------

test("checkShape on macOS refuses resource forks, odd components and over-long paths", () => {
  const shape = (p) => ft.checkShape(p, "darwin");
  assert.throws(() => shape("/Users/me/a.txt/..namedfork/rsrc"), /These pseudo paths \(\.\.namedfork\) are not allowed\./);
  assert.throws(() => shape("/Users/me/a.txt/..NAMEDFORK/data"), /\.\.namedfork/);
  assert.throws(() => shape("/Users/me/a" + String.fromCharCode(0) + "b"), /NUL/);
  assert.throws(() => shape("/Users/me/./a"), /not allowed/);
  assert.throws(() => shape("/Users/me/../a"), /not allowed/);
  assert.throws(() => shape("/Users/" + "x".repeat(256)), /too long/);
  assert.throws(() => shape("/" + "dir/".repeat(300) + "x"), /too long/);
  // a name that only contains it is an ordinary name
  assert.doesNotThrow(() => shape("/Users/me/..namedforks/a"));
  assert.doesNotThrow(() => shape("/Users/me/a..namedfork"));
  assert.doesNotThrow(() => shape("/Users/me/" + "x".repeat(255)));
  assert.doesNotThrow(() => shape("/Users/me/Library/Mobile Documents/com~apple~CloudDocs/a b.txt"));
  // and nothing of the Windows rules applies there: a colon, a trailing dot, a device name
  assert.doesNotThrow(() => shape("/Users/me/a:b"));
  assert.doesNotThrow(() => shape("/Users/me/con"));
  assert.doesNotThrow(() => shape("/Users/me/a."));
});

test("resolveInside on macOS refuses a resource fork before it touches the disk", posixOnly, async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-macft-")));
  try {
    fs.writeFileSync(path.join(dir, "a.txt"), "hello\n");
    const r = await ft.runTool("read_file", { path: path.join(dir, "a.txt", "..namedfork", "rsrc") }, { roots: [dir], platform: "darwin" });
    assert.equal(r.ok, false);
    assert.match(r.text, /pseudo paths/);
    // the same path on Linux is just a path that does not exist
    const l = await ft.runTool("read_file", { path: path.join(dir, "a.txt", "..namedfork", "rsrc") }, { roots: [dir], platform: "linux" });
    assert.equal(l.ok, false);
    assert.doesNotMatch(l.text, /pseudo paths/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- private names ----------

test("macPrivate: Library's folders are private straight below Library, and the history files everywhere", () => {
  const p = (n, d, above) => ft.macPrivate(n, d, above, "darwin");
  for (const n of ["Keychains", "Cookies", "Mail", "Messages", "Safari", "Group Containers", "KEYCHAINS", "mail"]) {
    assert.equal(p(n, true, "/Users/me/Library"), true, n);
    assert.equal(p(n, undefined, "/Users/me/Library"), true, n);
    assert.equal(p(n, false, "/Users/me/Library"), false, n + " as a file");
    assert.equal(p(n, true, "/Users/me/Documents"), false, n + " elsewhere");
    assert.equal(p(n, true, undefined), false, n + " without a place");
    assert.equal(p(n, true, "/Users/me/Library/Application Support"), false, n + " below Application Support");
  }
  for (const n of ["MobileSync", "BraveSoftware", "Microsoft Edge", "1Password"]) assert.equal(p(n, true, "/Users/me/Library/Application Support"), true, n);
  assert.equal(p("Chrome", true, "/Users/me/Library/Application Support/Google"), true);
  assert.equal(p("Chrome", true, "/Users/me/Library/Application Support"), false);
  assert.equal(p("Google", true, "/Users/me/Library/Application Support"), false, "Google itself holds Drive and others");
  assert.equal(p("Profiles", true, "/Users/me/Library/Application Support/Firefox"), true);
  assert.equal(p("Profiles", true, "/Users/me/Library/Application Support/Zotero"), false);
  assert.equal(p("group.com.apple.notes", true, "/Users/me/Library/Group Containers"), true);
  assert.equal(p("group.com.other", true, "/Users/me/Library/Group Containers"), false);
  assert.equal(p("Caches", true, "/Users/me/Library"), false, "Caches is skipped by walks, not private");
  // files, wherever they are
  for (const n of [".zsh_history", ".bash_history", ".python_history", ".node_repl_history", ".lesshst", ".viminfo", ".psql_history", ".mysql_history",
    "Cookies.binarycookies", "login.keychain", "login.keychain-db", "System.keychain-db", "A.KEYCHAIN"]) {
    assert.equal(p(n, false, "/anywhere"), true, n);
    assert.equal(p(n, undefined, undefined), true, n);
    assert.equal(p(n, true, "/anywhere"), false, n + " as a folder");
  }
  assert.equal(p("keychain.txt", false, "/a"), false);
  assert.equal(p("notes.txt", false, "/a"), false);
  // never off macOS
  for (const plat of ["win32", "linux", undefined]) {
    assert.equal(ft.macPrivate("Keychains", true, "/Users/me/Library", plat === undefined ? "linux" : plat), false);
    assert.equal(ft.macPrivate(".zsh_history", false, "/a", plat === undefined ? "win32" : plat), false);
  }
  // names compare the way macOS compares them
  assert.equal(p("Caf" + NFD_E, true, "/Users/me/Library"), false);
});

test("isPrivateName: the macOS names are private on macOS only, and the old names still are", () => {
  for (const plat of ["win32", "linux"]) {
    assert.equal(ft.isPrivateName(".zsh_history", false, undefined, plat), false);
    assert.equal(ft.isPrivateName("Keychains", true, "/Users/me/Library", plat), false);
  }
  assert.equal(ft.isPrivateName(".zsh_history", false, undefined, "darwin"), true);
  assert.equal(ft.isPrivateName("Keychains", true, "/Users/me/Library", "darwin"), true);
  // the old rules apply on macOS as they do elsewhere, the key pattern included (a Keynote file named .key is refused too)
  for (const n of [".ssh", ".env", "id_rsa", "server.pem", "Talk.key", ".aws", "credentials.json"]) {
    assert.equal(ft.isPrivateName(n, undefined, undefined, "darwin"), true, n);
  }
  assert.equal(ft.isPrivateName("id_rsa.pub", false, undefined, "darwin"), false);
  assert.equal(ft.isPrivateName("notes.txt", false, "/Users/me", "darwin"), false);
});

test("privateRootName on macOS: a folder in or under a private Library folder is not used; the old answers stand", () => {
  const r = (p) => ft.privateRootName(p, "darwin");
  assert.equal(r("/Users/me/Library/Keychains"), "Keychains");
  assert.equal(r("/Users/me/Library/Mail/V10"), "Mail");
  assert.equal(r("/Users/me/Library/Application Support/Google/Chrome/Default"), "Chrome");
  assert.equal(r("/Users/me/Library/Application Support/Firefox/Profiles/x.default"), "Profiles");
  assert.equal(r("/Users/me/Library/Application Support/MobileSync/Backup"), "MobileSync");
  assert.equal(r("/Users/me/Library/Application Support/Zotero"), null);
  assert.equal(r("/Users/me/Library"), null);
  assert.equal(r("/Users/me/Documents/Mail"), null);
  assert.equal(r("/Users/me/Documents"), null);
  assert.equal(r("/Volumes/Backup/MobileSync"), null);
  assert.equal(ft.privateRootName("/Users/me/Library/Keychains", "linux"), null);
  assert.equal(ft.privateRootName("/Users/me/Library/Keychains", "win32"), null);
  if (!WIN) {
    assert.equal(r("/Users/me/.ssh/keys"), ".ssh");
    assert.equal(r("/Users/me/.config/gcloud"), "gcloud");
    assert.equal(r("/Users/me/src/gnupg"), "gnupg");
  }
});

// ---------- code that runs ----------

test("macCodeBearing: what runs by itself or by name on macOS", () => {
  const c = (p) => ft.codeBearing(p, "darwin");
  const kind = (p) => (c(p) ? c(p).kind : null);
  for (const p of ["/Users/me/Library/LaunchAgents/com.x.plist", "/Library/LaunchDaemons/com.x.plist", "/Users/me/library/launchagents/A.PLIST",
    "/Library/StartupItems/X/X", "/Users/me/Library/Scripts/run", "/Library/Scripts/Folder Action Scripts/x", "/Users/me/Library/Services/X.workflow",
    "/Users/me/Library/Application Support/BBEdit/Scripts/x.sh", "/Applications/X.app/Contents/MacOS/x", "/etc/paths.d/10-x", "/etc/sudoers.d/me",
    "/private/etc/sudoers.d/me", "/etc/periodic/daily/500.x", "/etc/zshrc", "/private/etc/zprofile", "/etc/sudoers", "/var/at/tabs/me", "/usr/lib/cron/tabs/me",
    "/Users/me/.zlogout", "/Users/me/x.workflow/Contents/document.wflow", "/Users/me/y.scptd/Contents/Resources/Scripts/main.scpt"]) {
    assert.equal(kind(p), "autorun", p);
    assert.ok(c(p).reason.length > 10, p);
  }
  for (const p of ["/Users/me/a.scpt", "/Users/me/a.scptd", "/Users/me/a.applescript", "/Users/me/a.tool", "/Users/me/a.workflow", "/Users/me/A.SCPT",
    "/Users/me/a.terminal", "/Users/me/a.command", "/Users/me/a.sh", "/Users/me/a.zsh"]) {
    assert.equal(kind(p), "script", p);
  }
  for (const p of ["/Users/me/Library/LaunchAgents/readme.txt", "/Users/me/Documents/notes.txt", "/Users/me/a.plist", "/Applications/X.app/Contents/Resources/a.txt",
    "/Users/me/etc/zshrc", "/Users/me/Scripts/a.txt", "/etc/hosts", "/Users/me/a.py", "/Users/me/package.json"]) {
    assert.equal(kind(p), null, p);
  }
  // what was code before still is, with the same answer
  assert.deepEqual(c("/p/.git/hooks/pre-commit"), ft.codeBearing("/p/.git/hooks/pre-commit", "linux"));
  assert.deepEqual(c("/home/me/.zshrc"), ft.codeBearing("/home/me/.zshrc", "win32"));
  // and none of the new names is code anywhere else
  for (const plat of ["win32", "linux"]) {
    assert.equal(ft.codeBearing("/Users/me/Library/LaunchAgents/com.x.plist", plat), null);
    assert.equal(ft.codeBearing("/Users/me/a.scpt", plat), null);
    assert.equal(ft.codeBearing("/Users/me/.zlogout", plat), null);
  }
});

test("SCRIPT_EXTS_MAC is exported and kept apart from SCRIPT_EXTS", () => {
  assert.deepEqual(ft.SCRIPT_EXTS_MAC, ["scpt", "scptd", "applescript", "tool", "workflow", "webloc", "inetloc", "fileloc"]);
  for (const e of ft.SCRIPT_EXTS_MAC) assert.ok(!ft.SCRIPT_EXTS.includes(e), e + " is not in the old list");
  assert.ok(ft.SCRIPT_EXTS.includes("command"));
});

// ---------- walks and litter ----------

test("isSkipDir: the system's folders on macOS, Library's caches only below Library, nothing new elsewhere", () => {
  for (const n of [".Trash", ".Trashes", ".Spotlight-V100", ".fseventsd", ".DocumentRevisions-V100", ".TemporaryItems", ".PKInstallSandboxManager", "__MACOSX",
    "Photos Library.photoslibrary", ".TRASH"]) {
    assert.equal(ft.isSkipDir(n, "darwin"), true, n);
    assert.equal(ft.isSkipDir(n, "win32"), false, n);
    assert.equal(ft.isSkipDir(n, "linux"), false, n);
  }
  assert.equal(ft.isSkipDir("Caches", "darwin", "Library"), true);
  assert.equal(ft.isSkipDir("caches", "darwin", "LIBRARY"), true);
  assert.equal(ft.isSkipDir("Caches", "darwin", "Documents"), false);
  assert.equal(ft.isSkipDir("Caches", "darwin"), false);
  assert.equal(ft.isSkipDir("Caches", "linux", "Library"), false);
  // the old ones stay skipped on a Mac
  for (const n of golden.skipDirs) assert.equal(ft.isSkipDir(n, "darwin"), true, n);
  assert.equal(ft.isSkipDir("Library", "darwin", "me"), false, "a folder called Library is walked");
});

test("isLitter: AppleDouble, Finder and Time Machine files, on macOS only", () => {
  for (const n of [".DS_Store", "._a.txt", "._", "._report.docx", ".localized", ".com.apple.timemachine.donotpresent", "Icon" + String.fromCharCode(13), ".ds_store"]) {
    assert.equal(ft.isLitter(n, "darwin"), true, JSON.stringify(n));
    assert.equal(ft.isLitter(n, "win32"), false);
    assert.equal(ft.isLitter(n, "linux"), false);
  }
  for (const n of ["a.txt", ".env", ".hidden", "_a.txt", "Icon", ".gitignore", "x._a"]) assert.equal(ft.isLitter(n, "darwin"), false, n);
});

test("printable replaces control characters on macOS only", () => {
  const cr = String.fromCharCode(13);
  const tab = String.fromCharCode(9);
  assert.equal(ft.printable("a" + cr + "b" + tab + "c", "darwin"), "a" + String.fromCharCode(0xfffd) + "b" + String.fromCharCode(0xfffd) + "c");
  assert.equal(ft.printable("a" + cr + "b", "linux"), "a" + cr + "b");
  assert.equal(ft.printable("a" + cr + "b", "win32"), "a" + cr + "b");
  assert.equal(ft.printable("plain name.txt", "darwin"), "plain name.txt");
});

// ---------- kinds and binary files ----------

test("kindOf on macOS: iWork files, sidecars, programs; the old kinds stay", () => {
  const k = (n, p) => ft.kindOf(n, p);
  assert.equal(k("Talk.pages", "darwin"), "iwork");
  assert.equal(k("Data.numbers", "darwin"), "iwork");
  assert.equal(k("Deck.key", "darwin"), "iwork");
  assert.equal(k("Talk.pages", "linux"), "office");
  assert.equal(k("Talk.pages", "win32"), "office");
  assert.equal(k("Deck.key", "linux"), null);
  assert.equal(k("._report.docx", "darwin"), "appledouble");
  assert.equal(k("/a/b/._report.docx", "darwin"), "appledouble");
  assert.equal(k("._report.docx", "linux"), "office");
  assert.equal(k("a.pkg", "darwin"), "binary");
  assert.equal(k("a.pkg", "linux"), null);
  assert.equal(k("a.icns", "darwin"), "image");
  assert.equal(k("a.caf", "darwin"), "media");
  for (const n of ["a.pdf", "a.docx", "a.png", "a.mp3", "a.zip", "a.exe", "a.txt", "a.dmg", "noext"]) {
    assert.equal(k(n, "darwin"), k(n, "linux"), n);
  }
  assert.equal(k("a.constructor", "darwin"), k("a.constructor", "linux"));
});

test("kindMessage says what to do with an iWork file and a sidecar", () => {
  assert.match(ft.kindMessage("iwork", "Talk.pages"), /iWork.*export it as \.docx, \.xlsx, \.pptx or PDF/);
  assert.match(ft.kindMessage("appledouble", "._a.docx"), /metadata file.*without the \._/);
  // the old messages are as they were
  assert.equal(ft.kindMessage("office", "a.xls"), "a.xls is an Office document, which these tools cannot open. Saved as .txt, .md or .csv, it could be read.");
  assert.equal(ft.kindMessage("binary", "a.exe"), "a.exe is a binary file (.exe), not text.");
});

test("read_file on macOS: an iWork file and a sidecar get their own answer", posixOnly, async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-macft-")));
  try {
    fs.writeFileSync(path.join(dir, "Talk.pages"), "PK x");
    fs.writeFileSync(path.join(dir, "._a.docx"), "x");
    const run = (name, plat) => withPlatformAsync(plat, () => ft.runTool("read_file", { path: path.join(dir, name) }, { roots: [dir], platform: plat }));
    assert.match((await run("Talk.pages", "darwin")).text, /Apple iWork file/);
    assert.match((await run("._a.docx", "darwin")).text, /macOS metadata file/);
    assert.match((await run("Talk.pages", "linux")).text, /Office document/);
    const d = await withPlatformAsync("darwin", () => ft.runTool("read_docx", { path: path.join(dir, "._a.docx") }, { roots: [dir], platform: "darwin" }));
    assert.match(d.text, /metadata file/);
    const dl = await withPlatformAsync("linux", () => ft.runTool("read_docx", { path: path.join(dir, "._a.docx") }, { roots: [dir], platform: "linux" }));
    assert.doesNotMatch(dl.text, /metadata file/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a binary property list is binary on macOS even without a zero byte; elsewhere nothing changes", () => {
  const plist = Buffer.from("bplist00" + "x".repeat(100), "latin1");
  assert.equal(ft.looksBinary(plist, "darwin"), true);
  assert.equal(ft.looksBinary(plist, "linux"), false);
  assert.equal(ft.looksBinary(plist, "win32"), false);
  assert.equal(ft.looksBinary(Buffer.from("<?xml version=\"1.0\"?><plist/>"), "darwin"), false);
  assert.equal(ft.looksBinary(Buffer.from("bplis"), "darwin"), false);
  assert.equal(ft.looksBinary(Buffer.from([0, 1, 2]), "linux"), true);
  assert.equal(withPlatform("darwin", () => ft.decodeWhole(plist)), null);
});

// ---------- cloud files, errors, broad folders ----------

test("isOnlineOnly: macOS counts a file with no blocks and an iCloud placeholder", () => {
  const f = (blocks, size) => ({ isFile: () => true, blocks, size });
  assert.equal(ft.isOnlineOnly(f(0, 100000), "darwin"), true);
  assert.equal(ft.isOnlineOnly(f(0, 4096), "darwin"), false);
  assert.equal(ft.isOnlineOnly(f(8, 100000), "darwin"), false);
  assert.equal(ft.isOnlineOnly({ isFile: () => false, blocks: 0, size: 100000 }, "darwin"), false);
  assert.equal(ft.isOnlineOnly(f(8, 160), "darwin", ".Thesis.docx.icloud"), true);
  assert.equal(ft.isOnlineOnly(f(8, 160), "darwin", "Thesis.docx.icloud"), false, "a placeholder starts with a dot");
  assert.equal(ft.isOnlineOnly(f(8, 160), "darwin", ".Thesis.docx"), false);
  assert.equal(ft.isOnlineOnly(f(8, 160), "linux", ".Thesis.docx.icloud"), false);
  assert.equal(ft.isOnlineOnly(f(0, 100000), "linux"), false);
  assert.equal(ft.isOnlineOnly(f(0, 100000), "win32"), true);
});

test("offlineHint keeps the OneDrive words and adds iCloud's", () => {
  const w = ft.offlineHint("win32");
  assert.equal(w.where, "online-only in OneDrive");
  assert.equal(w.fix, "The user can make it available offline first (right-click > Always keep on this device).");
  assert.equal(w.files, "online-only OneDrive file");
  assert.deepEqual(ft.offlineHint("linux"), w);
  const m = ft.offlineHint("darwin");
  assert.match(m.where, /in iCloud Drive \(or another cloud folder\) and not downloaded to this Mac/);
  assert.match(m.fix, /Download Now/);
  // the sentences the tools build from it, as they were
  assert.equal("a.docx is " + w.where + " (60.0 MB), and reading it would download all of it. " + w.fix,
    "a.docx is online-only in OneDrive (60.0 MB), and reading it would download all of it. " +
    "The user can make it available offline first (right-click > Always keep on this device).");
});

test("errorHint: EPERM and EACCES on macOS point at Privacy & Security; nothing else does", () => {
  const e = (code) => Object.assign(new Error("x"), { code });
  const want = "macOS blocked access (Privacy & Security > Files and Folders, or Full Disk Access). Allow Local LLM Chat there, then try again.";
  assert.equal(ft.errorHint(e("EPERM"), "darwin"), want);
  assert.equal(ft.errorHint(e("EACCES"), "darwin"), want);
  assert.equal(ft.errorHint(e("ENOENT"), "darwin"), "");
  assert.equal(ft.errorHint(null, "darwin"), "");
  assert.equal(ft.errorHint(e("EPERM"), "win32"), "");
  assert.equal(ft.errorHint(e("EACCES"), "linux"), "");
});

test("broadReason on macOS names the whole disk, the home folder and the system's folders", () => {
  const b = (p, plat) => ft.broadReason(p, plat === undefined ? "darwin" : plat, "/Users/me");
  assert.equal(b("/"), "This is a whole drive");
  assert.equal(b("/Volumes/Backup"), "This is a whole drive");
  assert.equal(b("/Volumes/Backup/Photos"), null);
  assert.equal(b("/Users/me"), "This folder holds your whole user profile");
  assert.equal(b("/Users/me/"), "This folder holds your whole user profile");
  assert.equal(b("/Users"), "This folder holds your whole user profile");
  assert.equal(b("/users/ME"), "This folder holds your whole user profile");
  assert.equal(b("/Users/me/Documents"), null);
  assert.equal(b("/Users/other"), null);
  for (const p of ["/System", "/Library", "/Volumes", "/private", "/Applications"]) assert.match(b(p), /system folder/, p);
  assert.equal(b("/System/Volumes/Data/Users/me"), "This folder holds your whole user profile");
  assert.equal(b("/Applications/Safari.app"), null);
  assert.equal(b("/", "win32"), null);
  assert.equal(b("/Users/me", "linux"), null);
});

test("tccWarning: the folders macOS asks about, on macOS only", () => {
  const t = (p, plat) => ft.tccWarning(p, plat === undefined ? "darwin" : plat, "/Users/me");
  const want = "macOS may ask for permission on the Mac itself";
  for (const p of ["/Users/me/Desktop", "/Users/me/Documents/a.txt", "/Users/me/Downloads/x/y", "/Users/me/Library/Mobile Documents/com~apple~CloudDocs/a",
    "/Volumes/Backup/x", "/Volumes", "/users/ME/documents"]) assert.equal(t(p), want, p);
  for (const p of ["/Users/me/Projects/a", "/Users/me", "/Users/me/DocumentsX/a", "/tmp/x", "/Users/other/Documents"]) assert.equal(t(p), null, p);
  assert.equal(t("/Users/me/Documents", "win32"), null);
  assert.equal(t("/Volumes/x", "linux"), null);
});

// ---------- the context ----------

test("prepareContext carries the platform, and leaves the real one when none is given", async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-macft-")));
  try {
    assert.equal((await ft.prepareContext({ roots: [dir] })).platform, process.platform);
    assert.equal((await ft.prepareContext({ roots: [dir], platform: "darwin" })).platform, "darwin");
    assert.equal((await ft.prepareContext({ roots: [dir], platform: "" })).platform, process.platform);
    assert.equal((await ft.prepareContext({ roots: [dir], platform: 7 })).platform, process.platform);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a chosen folder that does not answer says macOS may be asking, on macOS only", posixOnly, async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-macft-")));
  try {
    for (const [plat, has] of [["darwin", true], ["linux", false]]) {
      const ctx = await ft.prepareContext({ roots: [dir, "/nowhere-llmchat-late"], lateFolders: ["/nowhere-llmchat-late"], platform: plat });
      const late = ctx.skipped.find((s) => s.path === "/nowhere-llmchat-late");
      assert.ok(late, plat);
      assert.equal(/permission prompt on the Mac itself/.test(late.why), has, plat);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a path through the data volume is the same folder on macOS", posixOnly, async () => {
  // the data volume prefix is text on a Linux host, so only the normalization of what the context stores is seen here
  const ctx = await ft.prepareContext({ roots: [os.tmpdir()], denyDirs: ["/System/Volumes/Data/Users/me/App"], platform: "darwin" });
  assert.ok(ctx.denyDirs.includes("/Users/me/App"));
  const other = await ft.prepareContext({ roots: [os.tmpdir()], denyDirs: ["/System/Volumes/Data/Users/me/App"], platform: "linux" });
  assert.ok(other.denyDirs.includes(path.resolve("/System/Volumes/Data/Users/me/App")));
  assert.ok(!other.denyDirs.includes("/Users/me/App"));
});

test("find_files and search_text match an accented name typed either way on macOS", async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-macft-")));
  try {
    fs.writeFileSync(path.join(dir, "caf" + NFD_E + ".txt"), "needle\n");
    fs.writeFileSync(path.join(dir, "plain.txt"), "needle\n");
    const find = async (pattern, plat) => (await ft.runTool("find_files", { pattern, path: dir }, { roots: [dir], platform: plat })).text;
    assert.match(await find("caf" + NFC_E + "*", "darwin"), /Found 1 match/);
    assert.match(await find("caf" + NFC_E, "darwin"), /Found 1 match/);
    assert.match(await find("CAF" + NFC_E, "darwin"), /Found 1 match/);
    assert.match(await find("caf" + NFD_E + "*", "darwin"), /Found 1 match/);
    // elsewhere an exact spelling is needed, as before
    assert.match(await find("caf" + NFC_E + "*", "linux"), /Nothing matches/);
    assert.match(await find("caf" + NFD_E + "*", "linux"), /Found 1 match/);
    const se = async (include, plat) => (await ft.runTool("search_text", { query: "needle", include, path: dir }, { roots: [dir], platform: plat })).text;
    assert.match(await se("caf" + NFC_E + "*", "darwin"), /Found 1 match/);
    assert.match(await se("caf" + NFC_E + "*", "linux"), /No matches/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- after the review: what the lists of names match, and what the tools say about a name ----------

const LONG_S = String.fromCharCode(0x17f);
const SHARP_S = String.fromCharCode(0xdf);
const LIGATURE_FL = String.fromCharCode(0xfb02);
const LF = String.fromCharCode(10);
const FFFD = String.fromCharCode(0xfffd);

// The default APFS volume folds case fully (the sharp s is ss, the long s is s, a ligature is its letters), so a name
// that the deny lists know can be typed in a spelling that foldCase keeps apart. The lists compare with denyFold.
test("denyFold: folds as APFS does on macOS (sharp s, long s, ligatures), plain lower case elsewhere, never narrower than foldCase", () => {
  assert.equal(ft.denyFold("STRA" + SHARP_S + "E", "darwin"), "strasse");
  assert.equal(ft.denyFold("." + LONG_S + "sh", "darwin"), ".ssh");
  assert.equal(ft.denyFold("a" + LIGATURE_FL + "b", "darwin"), "aflb");
  assert.equal(ft.denyFold("Caf" + NFD_E, "darwin"), "caf" + NFC_E);
  assert.equal(ft.denyFold("README.md", "darwin"), "readme.md");
  assert.equal(ft.denyFold("", "darwin"), "");
  for (const s of ["Mixed.TXT", ".SSH", "work" + KELVIN, "Stra" + SHARP_S + "e", "caf" + NFD_E]) {
    assert.equal(ft.denyFold(s, "win32"), s.toLowerCase(), "win32 " + s);
    assert.equal(ft.denyFold(s, "linux"), s.toLowerCase(), "linux " + s);
  }
  // wherever foldCase gives a plain ASCII name (a name a deny list could hold), denyFold gives the same one
  for (const s of FOLD_SAMPLES) {
    const f = ft.foldCase(s, "darwin");
    if (/^[\x00-\x7f]*$/.test(f)) assert.equal(ft.denyFold(s, "darwin"), f, JSON.stringify(s));
  }
  // and foldCase itself (isInside's fold) is not widened: a path must not pass as inside a folder it is not in
  assert.notEqual(ft.foldCase("." + LONG_S + "sh", "darwin"), ft.foldCase(".ssh", "darwin"));
});

test("a private, code-bearing or skipped name typed with the long s, the sharp s or a ligature is still that name on macOS, and only there", () => {
  // private: a folder, a file, a file of Library, a folder of Library, and the folder a chosen folder is inside
  assert.equal(ft.isPrivateName("." + LONG_S + "sh", true, undefined, "darwin"), true);
  assert.equal(ft.isPrivateName("credential" + LONG_S + ".json", false, undefined, "darwin"), true);
  assert.equal(ft.isPrivateName("Keychain" + LONG_S, true, "/Users/me/Library", "darwin"), true);
  assert.equal(ft.isPrivateName("Cookies.binarycookie" + LONG_S, false, "/Users/me/Library", "darwin"), true);
  assert.equal(ft.isPrivateName("Library", true, "/Users/me", "darwin"), false, "an ordinary name stays ordinary");
  // (privateRootName splits at the system's own separator, so these are for a host that has /.)
  if (!WIN) assert.equal(ft.privateRootName("/Users/me/." + LONG_S + "sh/keys", "darwin"), "." + LONG_S + "sh");
  for (const plat of ["win32", "linux"]) {
    assert.equal(ft.isPrivateName("." + LONG_S + "sh", true, undefined, plat), false, plat);
    assert.equal(ft.isPrivateName("credential" + LONG_S + ".json", false, undefined, plat), false, plat);
    assert.equal(ft.privateRootName("/Users/me/." + LONG_S + "sh/keys", plat), null, plat);
  }
  // code that runs by itself
  const kind = (p, plat) => { const c = ft.codeBearing(p, plat); return c ? c.kind : null; };
  assert.equal(kind("/Users/me/.z" + LONG_S + "henv", "darwin"), "autorun");
  assert.equal(kind("/p/.vscode/ta" + LONG_S + "ks.json", "darwin"), "autorun");
  assert.equal(kind("/p/.git/hook" + LONG_S + "/pre-commit", "darwin"), "autorun");
  assert.equal(kind("/Users/me/Library/Scripts/x".replace("Scripts", "Script" + LONG_S), "darwin"), "autorun");
  for (const plat of ["win32", "linux"]) {
    assert.equal(kind("/Users/me/.z" + LONG_S + "henv", plat), null, plat);
    assert.equal(kind("/p/.vscode/ta" + LONG_S + "ks.json", plat), null, plat);
    assert.equal(kind("/p/.git/hook" + LONG_S + "/pre-commit", plat), null, plat);
  }
  // folders and files that the walks leave alone
  assert.equal(ft.isSkipDir(".Trashe" + LONG_S, "darwin"), true);
  assert.equal(ft.isSkipDir("node_module" + LONG_S, "darwin"), true);
  assert.equal(ft.isLitter(".com.apple.timemachine.donotpre" + LONG_S + "ent", "darwin"), true);
  for (const plat of ["win32", "linux"]) {
    assert.equal(ft.isSkipDir("node_module" + LONG_S, plat), false, plat);
    assert.equal(ft.isSkipDir(".Trashe" + LONG_S, plat), false, plat);
  }
});

test("macCodeBearing: a Library or Application Support folder inside Scripts, Services or StartupItems does not take the rule away", () => {
  const kind = (p) => { const c = ft.codeBearing(p, "darwin"); return c ? c.kind : null; };
  for (const p of ["/Users/me/Library/Scripts/Library/x", "/Users/me/Library/Scripts/Library/Misc/x.txt", "/Users/me/Library/Services/Library/y",
    "/Users/me/Library/StartupItems/Library/z", "/Users/me/Library/Scripts/Library/Application Support/Scripts/a",
    "/Users/me/Library/Application Support/Foo/Scripts/Application Support/Bar/x", "/Users/me/Library/Application Support/Foo/Scripts/Library/y"]) {
    assert.equal(kind(p), "autorun", p);
  }
  // and the ordinary ones stay as they were
  for (const p of ["/Users/me/Library/Scripts/x", "/Users/me/Library/Application Support/Foo/Scripts/x", "/Library/StartupItems/X/X"]) assert.equal(kind(p), "autorun", p);
  for (const p of ["/Users/me/Documents/Scripts/x.txt", "/Users/me/Library/Documents/x.txt", "/Users/me/Library/Application Support/Foo/x.txt",
    "/Users/me/Library/Library/x.txt", "/Users/me/Library/Application Support/Application Support/x.txt"]) assert.equal(kind(p), null, p);
});

test("macCodeBearing: the settings of an app and the workflow of an Automator application run when the app does", () => {
  const kind = (p, plat = "darwin") => { const c = ft.codeBearing(p, plat); return c ? c.kind : null; };
  for (const p of ["/Applications/X.app/Contents/Info.plist", "/Users/me/Y.app/Contents/Info.plist", "/Applications/Z.app/Contents/document.wflow",
    "/Applications/X.APP/Contents/INFO.PLIST", "/Applications/Q.app/Contents/Document.WFlow"]) {
    assert.equal(kind(p), "autorun", p);
    assert.ok(ft.codeBearing(p, "darwin").reason.length > 10, p);
  }
  // not its resources, nor the same names somewhere else; the plain files stay writable as they were
  for (const p of ["/Applications/X.app/Contents/Resources/a.txt", "/Applications/X.app/Contents/Resources/main.js", "/Applications/X.app/Contents/Resources/Info.plist",
    "/Users/me/Info.plist", "/Users/me/Contents/Info.plist", "/Applications/X.app/Info.plist", "/Applications/X.app/Contents/Frameworks/Info.plist",
    "/Applications/X.app/Contents/Resources/document.wflow"]) {
    assert.equal(kind(p), null, p);
  }
  for (const plat of ["win32", "linux"]) assert.equal(kind("/Applications/X.app/Contents/Info.plist", plat), null, plat);
});

test("macCodeBearing: a link to a web page, a server or a file opens it, so a write to one is a script's write", () => {
  const kind = (p, plat = "darwin") => { const c = ft.codeBearing(p, plat); return c ? c.kind : null; };
  for (const e of ["webloc", "inetloc", "fileloc"]) {
    assert.equal(kind("/Users/me/a." + e), "script", e);
    assert.equal(kind("/Users/me/A." + e.toUpperCase()), "script", e);
    assert.ok(ft.SCRIPT_EXTS_MAC.includes(e), e);
    for (const plat of ["win32", "linux"]) assert.equal(kind("/Users/me/a." + e, plat), null, plat);
    assert.ok(!ft.SCRIPT_EXTS.includes(e), e + " is not in the old list");
  }
});

test("macPrivate: more of what other programs keep in Library and in the home folder", () => {
  const p = (n, isDir, above) => ft.isPrivateName(n, isDir, above, "darwin");
  const lib = "/Users/me/Library";
  const sup = "/Users/me/Library/Application Support";
  for (const n of ["Containers", "Accounts", "Calendars", "Reminders", "CONTAINERS"]) assert.equal(p(n, true, lib), true, n);
  for (const n of ["Bitwarden", "Signal", "Slack", "Discord", "LastPass", "Dashlane", "KeePassXC", "Chromium", "Vivaldi", "Arc", "com.operasoftware.Opera",
    "Telegram Desktop", "Telegram", "AddressBook", "com.apple.TCC", "1Password", "BraveSoftware"]) assert.equal(p(n, true, sup), true, n);
  for (const n of ["Chrome", "Chrome Beta", "Chrome Dev", "Chrome Canary"]) assert.equal(p(n, true, sup + "/Google"), true, n);
  for (const n of [".zsh_history", ".zhistory", ".sh_history", ".sqlite_history", ".irb_history", ".rediscli_history", ".psql_history"]) {
    assert.equal(p(n, false, "/Users/me"), true, n);
    assert.equal(p(n, undefined, "/Users/me/src"), true, n);
  }
  for (const n of ["login.keychain-db", "login.keychain", "login.keychain-db-wal", "login.keychain-db-shm", "x.keychain-shm", "x.keychain-wal"]) assert.equal(p(n, false, lib + "/Keychains"), true, n);
  // only straight inside those folders, and only on macOS
  assert.equal(p("Containers", true, "/Users/me/Documents"), false);
  assert.equal(p("Slack", true, "/Users/me/Documents"), false);
  assert.equal(p("Arc", true, sup + "/Foo"), false);
  assert.equal(p("Chrome Beta", true, sup), false);
  assert.equal(p("Calendars", false, lib), false, "a file called that is not the folder");
  assert.equal(p("keychain-db-wal", false, "/Users/me"), false);
  for (const plat of ["win32", "linux"]) {
    assert.equal(ft.isPrivateName("Containers", true, lib, plat), false, plat);
    assert.equal(ft.isPrivateName("Slack", true, sup, plat), false, plat);
    assert.equal(ft.isPrivateName("Chrome Beta", true, sup + "/Google", plat), false, plat);
    assert.equal(ft.isPrivateName(".zhistory", false, "/Users/me", plat), false, plat);
    assert.equal(ft.isPrivateName("login.keychain-db-wal", false, "/Users/me", plat), false, plat);
  }
  // a chosen folder inside one of them is not used either
  assert.equal(ft.privateRootName(sup + "/Slack/Cache", "linux"), null);
  if (!WIN) {
    assert.equal(ft.privateRootName(sup + "/Slack/Cache", "darwin"), "Slack");
    assert.equal(ft.privateRootName(sup + "/Google/Chrome Beta/Default", "darwin"), "Chrome Beta");
  }
});

test("a path spelled through /System/Volumes/Data is the same file on macOS: read, listed and searched, links followed by it, private names refused", posixOnly, async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-macft-")));
  const out = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-macft-out-")));
  const long = (p) => "/System/Volumes/Data" + p;
  try {
    fs.writeFileSync(path.join(dir, "a.txt"), "hello needle\n");
    fs.mkdirSync(path.join(dir, "sub"));
    fs.writeFileSync(path.join(dir, "sub", "b.txt"), "inner needle\n");
    fs.mkdirSync(path.join(dir, ".ssh"));
    fs.writeFileSync(path.join(dir, ".ssh", "id"), "secret needle\n");
    fs.writeFileSync(path.join(out, "o.txt"), "outside needle\n");
    // links whose targets are spelled the long way: one that stays inside, two that lead out (one to a folder that is not there)
    fs.symlinkSync(long(path.join(dir, "sub")), path.join(dir, "link-in"), "dir");
    fs.symlinkSync(long(out), path.join(dir, "link-out"), "dir");
    fs.symlinkSync(long(path.join(out, "gone")), path.join(dir, "link-gone"), "dir");
    await withPlatformAsync("darwin", async () => {
      const run = (name, args) => ft.runTool(name, args, { roots: [dir], platform: "darwin" });
      let r = await run("read_file", { path: long(path.join(dir, "a.txt")) });
      assert.equal(r.ok, true, r.text);
      assert.match(r.text, /hello needle/);
      r = await run("read_file", { path: long(path.join(dir, "sub", "b.txt")) });
      assert.equal(r.ok, true, r.text);
      assert.match(r.text, /inner needle/);
      r = await run("list_directory", { path: long(dir) });
      assert.equal(r.ok, true, r.text);
      assert.match(r.text, /a\.txt/);
      r = await run("find_files", { pattern: "*.txt", path: long(dir) });
      assert.equal(r.ok, true, r.text);
      assert.match(r.text, /a\.txt/);
      r = await run("search_text", { query: "needle", path: long(dir) });
      assert.equal(r.ok, true, r.text);
      assert.match(r.text, /hello needle/);
      assert.match(r.text, /inner needle/);
      assert.ok(!/secret needle/.test(r.text), "the private folder is not searched");
      // the private folder is refused whichever way the path is spelled
      for (const p of [path.join(dir, ".ssh", "id"), long(path.join(dir, ".ssh", "id"))]) {
        r = await run("read_file", { path: p });
        assert.equal(r.ok, false, p);
        assert.match(r.text, /private file or folder/, p + ": " + r.text);
      }
      // a link that leads out is "outside" whatever its target's spelling, and whether or not the target is there
      for (const n of ["link-out/o.txt", "link-out/nope.txt", "link-gone/x.txt"]) {
        for (const p of [path.join(dir, n), long(path.join(dir, n))]) {
          r = await run("read_file", { path: p });
          assert.equal(r.ok, false, p);
          assert.match(r.text, /leads outside the allowed folders/, p + ": " + r.text);
        }
      }
      // a link whose target is inside, spelled the long way, is followed (the walk only looks at the names: that folder is not here on a Linux host)
      const ctx = await ft.prepareContext({ roots: [dir], platform: "darwin" });
      assert.equal(await ft.walkLinks(path.join(dir, "link-in", "b.txt"), ctx), "ok");
      assert.equal(await ft.walkLinks(path.join(dir, "link-in", "none.txt"), ctx), "missing");
      assert.equal(await ft.walkLinks(long(path.join(dir, "sub", "b.txt")), ctx), "ok");
      assert.equal(await ft.walkLinks(long(path.join(dir, "sub", "none.txt")), ctx), "missing");
    });
    // elsewhere that spelling is a path of its own, as it was
    const el = await ft.runTool("read_file", { path: long(path.join(dir, "a.txt")) }, { roots: [dir], platform: "linux" });
    assert.equal(el.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("on macOS a name with a line break does not break the lines of a read, a search or an error", posixOnly, async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-macft-")));
  const odd = "no" + LF + "te.txt";
  const shown = "no" + FFFD + "te.txt";
  const oddDir = "fo" + LF + "lder";
  try {
    fs.writeFileSync(path.join(dir, odd), "needle in an odd name\n");
    fs.mkdirSync(path.join(dir, oddDir));
    fs.writeFileSync(path.join(dir, oddDir, "in.txt"), "needle in an odd folder\n");
    const run = (name, args, plat) => ft.runTool(name, args, { roots: [dir], platform: plat || "darwin" });
    const clean = (r, what) => {
      assert.ok(!r.text.includes("no" + LF + "te"), what + ": the raw name is not in the text: " + JSON.stringify(r.text));
      assert.ok(!r.text.includes("fo" + LF + "lder"), what + ": nor is the folder's: " + JSON.stringify(r.text));
    };
    let r = await run("search_text", { query: "needle", path: dir });
    assert.equal(r.ok, true, r.text);
    assert.ok(r.text.includes(shown) && r.text.includes("fo" + FFFD + "lder"), r.text);
    clean(r, "search_text");
    r = await run("search_text", { query: "needle", path: path.join(dir, odd) });
    assert.equal(r.ok, true, r.text);
    clean(r, "search_text of the file");
    r = await run("read_file", { path: path.join(dir, odd) });
    assert.equal(r.ok, true, r.text);
    assert.ok(r.text.includes(shown), r.text);
    clean(r, "read_file");
    r = await run("list_directory", { path: path.join(dir, odd) });
    assert.equal(r.ok, false);
    assert.match(r.text, /is a file, not a folder/);
    clean(r, "list_directory of a file");
    r = await run("list_directory", { path: path.join(dir, oddDir) });
    assert.equal(r.ok, true, r.text);
    assert.ok(r.text.includes("fo" + FFFD + "lder"), r.text);
    clean(r, "list_directory");
    r = await run("read_file", { path: path.join(dir, oddDir) });
    assert.equal(r.ok, false);
    clean(r, "read_file of a folder");
    r = await run("find_files", { pattern: "*.txt", path: path.join(dir, odd) });
    assert.equal(r.ok, false);
    clean(r, "find_files of a file");
    // elsewhere the name is what it was
    r = await run("read_file", { path: path.join(dir, odd) }, "linux");
    assert.equal(r.ok, true, r.text);
    assert.ok(r.text.includes(odd), "linux: the name as it is");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- the real thing, only on a Mac ----------

test("on a Mac the file system folds case and accents the way foldCase says", macOnly, (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-macft-")));
  try {
    fs.writeFileSync(path.join(dir, "Notes.TXT"), "x");
    const insensitive = fs.existsSync(path.join(dir, "notes.txt"));
    t.diagnostic("case-insensitive volume: " + insensitive);
    if (insensitive) assert.equal(ft.sameCase(path.join(dir, "Notes.TXT")), ft.sameCase(path.join(dir, "notes.txt")));
    fs.writeFileSync(path.join(dir, "caf" + NFC_E + ".txt"), "x");
    const names = fs.readdirSync(dir);
    t.diagnostic("names as stored: " + JSON.stringify(names.map((n) => Array.from(n).map((c) => c.charCodeAt(0).toString(16)).join(" "))));
    assert.ok(fs.existsSync(path.join(dir, "caf" + NFD_E + ".txt")), "APFS finds the name in either form");
    // what realpath gives for a differently cased name: recorded, not asserted
    t.diagnostic("realpath of the lower-case name: " + path.basename(fs.realpathSync.native(path.join(dir, "notes.txt"))));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("on a Mac isOnlineOnly is false for the files of an ordinary folder", macOnly, async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-macft-")));
  try {
    fs.writeFileSync(path.join(dir, "a.txt"), "x".repeat(10000));
    assert.equal(ft.isOnlineOnly(fs.statSync(path.join(dir, "a.txt")), "darwin", "a.txt"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
