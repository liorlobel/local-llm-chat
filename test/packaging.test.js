"use strict";
// The installer packs only the files listed in package.json build.files. A module that the
// app loads but that is missing from that list works in "npm start" and breaks only in the
// installed app, so this test follows what the app loads, starting from main.js, and checks
// that every one of those files is listed (and that every listed file exists).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const listed = new Set(pkg.build.files);

// The app's own files that one file refers to: local require() calls, files named next to
// __dirname (the worker, the page), loadFile(), and the page's scripts and styles.
function refsOf(rel) {
  const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
  const dir = path.dirname(rel);
  const out = [];
  const add = (p) => {
    let r = path.posix.normalize(path.posix.join(dir.split(path.sep).join("/"), p));
    if (!path.extname(r)) r += ".js";
    out.push(r);
  };
  if (rel.endsWith(".js")) {
    for (const m of text.matchAll(/require\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g)) add(m[1]);
    // (png, icns, json, plist and sh too: the Dock icon of a run from source is icon.png next to __dirname, and a script
    // or a property list that is read from the app's own folder must be packed as well.)
    for (const m of text.matchAll(/__dirname\s*,\s*["']([\w.-]+\.(?:js|html|css|ps1|png|icns|json|plist|sh))["']/g)) add(m[1]);
    for (const m of text.matchAll(/loadFile\(\s*["']([\w.-]+\.html)["']/g)) add(m[1]);
  } else if (rel.endsWith(".html")) {
    for (const m of text.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)) add(m[1]);
    for (const m of text.matchAll(/<link[^>]*\shref="([^"]+)"/g)) add(m[1]);
  }
  return out.filter((r) => !/^[a-z]+:/i.test(r));
}

test("every file the app loads is in build.files", () => {
  const seen = new Set();
  const todo = [pkg.main];
  while (todo.length) {
    const f = todo.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    assert.ok(fs.existsSync(path.join(ROOT, f)), f + " is loaded but does not exist");
    for (const r of refsOf(f)) if (!seen.has(r)) todo.push(r);
  }
  // icon.png is the Dock icon of a copy run from source (main.js, only while app.isPackaged is false); an installed app
  // has its icon from the Info.plist that electron-builder writes from build.mac.icon, so nothing in the package reads it.
  const sourceRunOnly = new Set(["icon.png"]);
  const missing = [...seen].filter((f) => !listed.has(f) && !sourceRunOnly.has(f));
  assert.deepEqual(missing, [], "loaded by the app but not packed: " + missing.join(", "));
  // The walk reached the tool modules, so it really follows the lazy requires.
  for (const f of ["preload.js", "index.html", "renderer.js", "filetools-worker.js", "filetools.js", "writetools.js"]) {
    assert.ok(seen.has(f), f + " was not reached from " + pkg.main);
  }
});

test("the files the remote control page is made of are packed (remote.js serves them by name, which the walk above cannot see)", () => {
  const { STATIC } = require("../remote.js");
  const served = Object.values(STATIC).map((v) => v[0]);
  assert.deepEqual(served.slice().sort(), ["markdown.js", "phone.css", "phone.html", "phone.js"]);
  const needed = new Set([...served, ...refsOf("phone.html"), "remote.js", "remote-bridge.js", "remote-ui.js"]);
  const missing = [...needed].filter((f) => !listed.has(f));
  assert.deepEqual(missing, [], "the remote page needs these, and the installer would leave them out: " + missing.join(", "));
  for (const f of needed) assert.ok(fs.existsSync(path.join(ROOT, f)), f);
});

test("every file in build.files exists", () => {
  for (const f of listed) assert.ok(fs.existsSync(path.join(ROOT, f)), f + " is listed but missing");
});

test("each release carries what the app needs to update itself", () => {
  assert.ok(pkg.dependencies && pkg.dependencies["electron-updater"]);
  assert.deepEqual(pkg.build.publish.map((p) => p.provider + " " + p.owner + "/" + p.repo), ["github liorlobel/local-llm-chat"]);
  // GitHub renames spaces in asset names, and latest.yml would then point at a missing file.
  assert.ok(pkg.build.nsis.artifactName && !/\s|\$\{productName\}/.test(pkg.build.nsis.artifactName));
  const workflow = fs.readFileSync(path.join(ROOT, ".github", "workflows", "release.yml"), "utf8");
  for (const f of ["dist/*.exe", "dist/*.exe.blockmap", "dist/latest.yml"]) assert.ok(workflow.includes(f), f);
  // The build hands these over and the publish job attaches them: both name all three.
  for (const job of ["build", "publish"]) {
    for (const f of ["dist/*.exe", "dist/*.exe.blockmap", "dist/latest.yml"]) assert.ok(jobOf(workflow, job).includes(f), job + ": " + f);
  }
});

// ---------- the workflows ----------

const workflowText = (name) => fs.readFileSync(path.join(ROOT, ".github", "workflows", name), "utf8");
// Every workflow file there is, so that a new one cannot escape the checks that name no file.
const workflowFiles = () => fs.readdirSync(path.join(ROOT, ".github", "workflows")).filter((f) => /\.ya?ml$/.test(f)).sort();

// The text of one job: from its "  name:" line to the next job, or the end.
function jobOf(text, name) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l === "  " + name + ":");
  assert.ok(start >= 0, "no job " + name);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^  \S/.test(lines[i])) { end = i; break; }
  }
  return lines.slice(start, end).join("\n");
}

test("every action the workflows use is pinned to a commit, not to a tag that can be moved", () => {
  assert.deepEqual(workflowFiles(), ["ci.yml", "release-mac.yml", "release.yml"], "a new workflow is one more file to look at here");
  for (const file of workflowFiles()) {
    const uses = [...workflowText(file).matchAll(/^\s*(?:- )?uses:\s*(\S+)/gm)].map((m) => m[1]);
    assert.ok(uses.length > 0, file + " uses no action?");
    for (const u of uses) assert.match(u, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, file + ": " + u);
  }
});

test("CI runs on Windows too, where the Windows-only tests are not skipped", () => {
  const ci = workflowText("ci.yml");
  assert.match(ci, /os:\s*\[[^\]]*ubuntu-latest[^\]]*\]/);
  assert.match(ci, /os:\s*\[[^\]]*windows-latest[^\]]*\]/);
  assert.match(ci, /runs-on:\s*\$\{\{\s*matrix\.os\s*\}\}/);
  assert.match(ci, /fail-fast:\s*false/, "a failure on one system does not hide the other");
  assert.match(ci, /persist-credentials:\s*false/);
});

test("CI also runs on a Mac with Apple silicon, and on no other Mac image", () => {
  const ci = workflowText("ci.yml");
  assert.match(ci, /os:\s*\[[^\]]*macos-15[^\]]*\]/);
  // macos-14 is retired (2 November 2026); "latest" moves to a newer image under us; "-intel" and "-large" are x64 machines,
  // which would hide what only arm64 shows. Every label in every workflow is macos-15.
  for (const file of workflowFiles()) {
    const labels = [...workflowText(file).matchAll(/\bmacos-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/g)].map((m) => m[0]);
    for (const label of labels) assert.equal(label, "macos-15", file + ": " + label);
  }
  assert.match(jobOf(ci, "test"), /npm run test:serial/, "the tests that measure time run one file at a time on the Mac");
});

test("the release build has a read-only token that is not kept, and only the publish job, which runs no npm, can write", () => {
  const release = workflowText("release.yml");
  assert.match(release, /^permissions:\r?\n  contents: read\r?\n/m, "read-only by default");
  assert.equal((release.match(/contents:\s*write/g) || []).length, 1, "one place has write access");
  const build = jobOf(release, "build");
  const publish = jobOf(release, "publish");
  assert.ok(!/contents:\s*write/.test(build));
  assert.match(publish, /permissions:\r?\n\s+contents: write/);
  assert.match(build, /persist-credentials:\s*false/);
  assert.match(publish, /needs:\s*build/);
  assert.ok(!/\bnpm\b|\bnode\b|^\s+run:/m.test(publish), "the job that can write runs no project or npm code");
});

test("a release is built only when its tag is the version in package.json", () => {
  const build = jobOf(workflowText("release.yml"), "build");
  const guard = build.indexOf("GITHUB_REF_NAME");
  assert.ok(guard > 0, "the tag is compared");
  assert.ok(guard < build.indexOf("npm ci"), "before anything is installed");
  assert.ok(guard < build.indexOf("npm run dist"), "and before the installer is built");
  assert.match(build.slice(guard - 300, guard + 300), /package\.json/);
  assert.match(build.slice(guard, guard + 300), /exit 1/);
  assert.match(build.slice(guard - 400, guard), /shell:\s*bash/, "the same shell on every runner");
});

// ---------- the Mac ----------

const readText = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");

test("platform.js is the first script of the page and is packed; the phone's page has none", () => {
  const srcs = [...readText("index.html").matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(srcs[0], "platform.js", "before everything that asks it");
  assert.ok(listed.has("platform.js"));
  assert.ok(!/platform\.js|window\.Platform/.test(readText("phone.html") + readText("phone.js")), "the phone's browser has no platform.js, and its page never reads one");
});

test("the files the Mac port added to the program are packed", () => {
  for (const f of ["platform.js", "shellenv.js", "shellrisk.js", "menu.js", "keepawake.js", "loginitem.js"]) {
    assert.ok(listed.has(f), f + " is not in build.files");
    assert.ok(fs.existsSync(path.join(ROOT, f)), f);
  }
  // Nothing of the tests, the fixtures or the build folder is packed.
  const notPacked = [...listed].filter((f) => /^(test|build|\.github)\b|fixtures|\.test\.js$/.test(f));
  assert.deepEqual(notPacked, []);
});

test("every test file is in the test list, and the one-file-at-a-time list holds the same files", () => {
  const files = fs.readdirSync(__dirname).filter((f) => f.endsWith(".test.js")).map((f) => "test/" + f).sort();
  const listOf = (script) => pkg.scripts[script].split(/\s+/).filter((x) => /^test\/.*\.test\.js$/.test(x)).sort();
  assert.deepEqual(listOf("test"), files, "a test file that is not in package.json's test script never runs in CI");
  assert.deepEqual(listOf("test:serial"), files);
});

test("no secret in the pull-request workflow or in the Windows release", () => {
  // Secrets only in the steps that sign (release-mac.yml), by name, never in the pull-request build.
  assert.ok(!/secrets\./.test(workflowText("ci.yml")), "ci.yml runs for pull requests: no secret in it");
  assert.ok(!/secrets\./.test(workflowText("release.yml")), "the Windows release uses the token and nothing else");
});

// ---------- the README ----------

// The README states limits and behaviours as numbers and names; they are checked here against the
// code that has them, so that a limit changed in the code cannot go on being documented as the old one.
test("the README states the limits the code has, and none of the claims that stopped being true", () => {
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8").replace(/\s+/g, " ");
  const source = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
  const limit = (file, name) => {
    const m = new RegExp("\\b" + name + "\\s*[:=]\\s*(\\d+)").exec(source(file));
    assert.ok(m, file + " has no " + name);
    return Number(m[1]);
  };
  const fmt = (n) => n.toLocaleString("en-US");
  const says = (text) => assert.ok(readme.includes(text), "the README does not say: " + text);

  says("up to " + limit("markdown.js", "MAX_TABLE_COLS") + " columns, and " + fmt(limit("markdown.js", "MAX_TABLE_CELLS")) + " cells");
  says("more than " + limit("diagram.js", "MAX_NODES") + " nodes or " + limit("diagram.js", "MAX_EDGES") + " edges");
  says("lists up to " + fmt(limit("fileaccess-main.js", "BACKUP_LIST_MAX")) + " of them");
  says("over " + fmt(limit("filetools.js", "lineChars")) + " characters is shown as several lines");
  says("more than " + fmt(limit("docx.js", "MAX_PARAGRAPHS")) + " lines");
  says("does not answer within " + limit("filetools.js", "folderWaitMs") / 1000 + " seconds");
  // Behaviours that are documented by name.
  assert.match(source("shelltools.js"), /"-ExecutionPolicy", "RemoteSigned"/);
  says("RemoteSigned");
  assert.match(source("shelltools.js"), /env\.PYTHONUTF8 = "1"/);
  says("`PYTHONUTF8=1`");
  assert.match(source("filetools.js"), /DOCX_RE = \/\\\.\(docx\|docm\|dotx\|dotm\)\$\/i/);
  says("`.docm`, `.dotx` and `.dotm`");
  assert.equal(pkg.engines.node, ">=22.13.0");
  says("22.13 or newer");

  // Said once, and no longer true.
  for (const stale of [
    "so the folder does not have to be added in Settings",
    "It checks again after every redirect",
    "no runtime dependencies",
    "Node.js](https://nodejs.org) 22.12",
  ]) assert.ok(!readme.includes(stale), "the README still says: " + stale);
});

// What a Mac user must be able to find in the README: the system it needs, how an app that is not notarized is let in,
// and where the data is.
test("the README tells a Mac user what is needed, how to open the app, and where the data is", () => {
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8").replace(/\s+/g, " ");
  const says = (text) => assert.ok(readme.includes(text), "the README does not say: " + text);
  says("macOS 13");
  says("Apple silicon");
  says("Open Anyway");
  says("xattr -dr com.apple.quarantine");
  says("Application Support/local-llm-chat");
  // The build is what the README says it is.
  assert.equal(pkg.build.mac.minimumSystemVersion, "13.0");
  assert.deepEqual(pkg.build.mac.target.map((t) => t.target + ":" + t.arch.join(",")), ["dmg:arm64", "zip:arm64"]);
});
