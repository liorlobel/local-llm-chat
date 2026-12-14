"use strict";
// What the Mac build is made of, checked without a Mac: package.json's build configuration and scripts, the files the
// build reads (entitlements, icon), the repository's line-ending and ignore rules, and the three workflows. None of
// this can run electron-builder's own signing or hdiutil; what can be checked is that the configuration is one that
// electron-builder accepts, that each npm script says what the workflows rely on, and that nothing of the Windows
// build moved. The workflows are read as YAML, so a step that is in the wrong place, or a secret that is in the
// wrong one, is found here and not on a tag.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const pkg = JSON.parse(read("package.json"));
const scripts = pkg.scripts;
const workflowText = (name) => read(".github/workflows/" + name);

// Modules that may not be installed on every machine that runs the tests: what needs them is skipped, with the reason.
function tryRequire(name) {
  try { return require(name); } catch (e) { return null; }
}
const yaml = tryRequire("js-yaml");
const validateSchema = (tryRequire("app-builder-lib/out/util/config/schemaValidator") || {}).validateSchema;
const scheme = tryRequire("app-builder-lib/scheme.json");
const builder = tryRequire("electron-builder/out/builder");
const builderUtil = tryRequire("builder-util");
const NEEDS_YAML = { skip: yaml ? false : "js-yaml is not installed" };
const NEEDS_BUILDER = { skip: validateSchema && scheme && builder && builderUtil ? false : "electron-builder is not installed" };

/* ---------------- the Windows build is what it was ---------------- */

test("pins win32: the names, the Windows build, its scripts and the update feed are as they were", () => {
  assert.equal(pkg.name, "local-llm-chat");
  assert.equal(pkg.main, "main.js");
  assert.equal(pkg.build.appId, "com.localllmchat.app");
  // The data folder of every system is named after package.json's name; a top-level productName would move it on Windows.
  assert.equal(pkg.productName, undefined, "no productName at the top of package.json");
  assert.equal(pkg.build.productName, "Local LLM Chat");
  assert.deepEqual(pkg.build.directories, { output: "dist" });
  assert.deepEqual(pkg.engines, { node: ">=22.13.0" });
  assert.deepEqual(pkg.build.win, { target: "nsis", icon: "icon.png" });
  assert.deepEqual(pkg.build.nsis, {
    oneClick: true,
    perMachine: false,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: "Local LLM Chat",
    artifactName: "Local-LLM-Chat-Setup-${version}.${ext}",
  });
  assert.deepEqual(pkg.build.publish, [{ provider: "github", owner: "liorlobel", repo: "local-llm-chat" }]);
  assert.equal(scripts.start, "electron .");
  assert.equal(scripts.dist, "electron-builder --win nsis --publish never");
  assert.equal(scripts.lint, "eslint .");
  assert.equal(scripts.smoke, "node test/smoke.js");
  assert.deepEqual(Object.keys(pkg.dependencies), ["electron-updater"], "still one runtime dependency");
});

test("the scripts are the old ones and the four that belong to the Mac: nothing else came in", () => {
  assert.deepEqual(Object.keys(scripts).sort(), ["dist", "dist:mac", "dist:mac:signed", "lint", "pack:mac", "smoke", "start", "test", "test:serial"]);
  assert.ok(scripts.test.startsWith("node --test test/"), "npm test is node --test and the files");
});

test("test:serial is the test list with --test-concurrency=1 right after node --test (a flag after the files is not read as a flag)", () => {
  assert.equal(scripts["test:serial"], scripts.test.replace("node --test ", "node --test --test-concurrency=1 "));
  assert.equal(scripts["test:serial"].split("--test-concurrency=1").length, 2, "once");
  assert.ok(scripts["test:serial"].startsWith("node --test --test-concurrency=1 test/"));
});

/* ---------------- the Mac build ---------------- */

test("build.mac: Apple silicon only, a dmg and a zip, macOS 13, a name GitHub keeps as it is", () => {
  const mac = pkg.build.mac;
  assert.deepEqual(mac.target, [{ target: "dmg", arch: ["arm64"] }, { target: "zip", arch: ["arm64"] }],
    "arm64 only: an Intel Mac is not supported, and a universal build would double the download");
  assert.equal(mac.minimumSystemVersion, "13.0");
  assert.equal(mac.category, "public.app-category.productivity");
  // GitHub renames a file with a space in its name, and latest-mac.yml would then point at a file that is not there.
  assert.ok(!/\s|\$\{productName\}/.test(mac.artifactName), mac.artifactName);
  assert.match(mac.artifactName, /^Local-LLM-Chat-\$\{version\}-mac-\$\{arch\}\.\$\{ext\}$/, "one name for the dmg and the zip, and the arch in it");
  // Signing is decided by the npm script and the workflow, never by what is in package.json.
  for (const key of ["identity", "notarize", "provisioningProfile", "type"]) assert.equal(mac[key], undefined, key + " is not set in package.json");
  assert.equal(mac.hardenedRuntime, false, "the plain build is ad hoc signed, which the hardened runtime would only complicate");
  assert.equal(mac.gatekeeperAssess, false);
  assert.deepEqual(pkg.build.dmg, { title: "Local LLM Chat ${version}", sign: false });
});

test("build.mac.extendInfo: the reasons macOS shows when the app asks for the network or for a folder; nothing it does not use", () => {
  const info = pkg.build.mac.extendInfo;
  const folderKeys = ["NSDocumentsFolderUsageDescription", "NSDesktopFolderUsageDescription", "NSDownloadsFolderUsageDescription", "NSRemovableVolumesUsageDescription", "NSNetworkVolumesUsageDescription"];
  assert.deepEqual(Object.keys(info).sort(), ["NSHumanReadableCopyright", "NSLocalNetworkUsageDescription", ...folderKeys].sort());
  for (const key of [...folderKeys, "NSLocalNetworkUsageDescription"]) assert.ok(typeof info[key] === "string" && info[key].length > 20, key);
  assert.match(info.NSLocalNetworkUsageDescription, /model servers/);
  for (const key of folderKeys) assert.match(info[key], /folders you choose in Settings/, key);
  // A reason for a permission the app never asks for would be a promise it does not keep.
  for (const key of Object.keys(info)) assert.ok(!/^NS(Microphone|Camera|AudioCapture|Bluetooth|Location|Contacts|Calendars|Reminders|Photo|SpeechRecognition|AppleEvents|SystemAdministration)/.test(key), key);
});

test("the entitlements: the three that Electron needs with the hardened runtime, and no sandbox", () => {
  const keys = (file) => [...read(file).matchAll(/<key>([^<]+)<\/key>\s*<true\/>/g)].map((m) => m[1]);
  const wanted = ["com.apple.security.cs.allow-jit", "com.apple.security.cs.allow-unsigned-executable-memory", "com.apple.security.cs.disable-library-validation"];
  for (const key of ["entitlements", "entitlementsInherit"]) {
    const file = pkg.build.mac[key];
    assert.ok(fs.existsSync(path.join(ROOT, file)), file + " is named in build.mac." + key + " and is not there");
    const text = read(file);
    assert.deepEqual(keys(file), wanted, file);
    assert.ok(!/com\.apple\.security\.app-sandbox/.test(text), "the app reads and writes the folders the user chooses: it is not sandboxed");
    assert.ok(!/\r/.test(text), "a property list has Unix line endings");
    assert.match(text, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<!DOCTYPE plist/, file);
  }
  assert.deepEqual(fs.readdirSync(path.join(ROOT, "build")).sort(), ["entitlements.mac.inherit.plist", "entitlements.mac.plist"], "nothing else is in the build folder");
});

test("the icon the Mac build names is there and is big enough for an icns (512 x 512 at least)", () => {
  const file = path.join(ROOT, pkg.build.mac.icon);
  assert.ok(fs.existsSync(file), pkg.build.mac.icon);
  const png = fs.readFileSync(file);
  assert.equal(png.slice(1, 4).toString("latin1"), "PNG");
  const [w, h] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  assert.ok(w >= 512 && h >= 512 && w === h, w + " x " + h);
});

test("build.files: the old list in its old order, then the files the Mac port added; nothing of the build or the tests", () => {
  const old = ["main.js", "preload.js", "index.html", "styles.css", "mathml.js", "diagram.js", "markdown.js", "highlight.js", "renderer.js", "updates.js", "updates-ui.js", "launchers.js", "launchers-ui.js", "indicator.js", "indicator-ui.js", "trayicons.js", "gpu.js", "gpu.ps1", "dataio.js", "data-ui.js", "store.js", "librarytools.js", "projects-ui.js", "compare-ui.js", "settings-nav.js", "findbar.js", "htmlexport.js", "hotkey.js", "hotkey-ui.js", "remote.js", "remote-bridge.js", "remote-ui.js", "phone.html", "phone.css", "phone.js", "zoom.js", "sampling.js", "sampling-ui.js", "speed.js", "launchers.css", "fileaccess.js", "contextmeter.js", "fileaccess.css", "fileaccess-main.js", "filetools.js", "filetools-worker.js", "writetools.js", "docx.js", "webtools.js", "shelltools.js", "officetools.js", "officewrite.js", "xlsx.js", "pptx.js", "pdf.js", "zip.js", "xml.js"];
  const files = pkg.build.files;
  assert.deepEqual(files.slice(0, old.length), old, "the Windows installer packs what it packed");
  // The model recipe (bundledmodel.js) and its download (modeldownload.js) come after the Mac port's
  // files. The model itself is not here: it is 53 GB, and is downloaded by the app, not packed.
  assert.deepEqual(files.slice(old.length), ["platform.js", "shellenv.js", "shellrisk.js", "menu.js", "keepawake.js", "loginitem.js", "bundledmodel.js", "modeldownload.js"]);
  assert.equal(new Set(files).size, files.length, "no file twice");
  assert.ok(files.every((f) => !f.startsWith("build/") && !f.startsWith("test/") && !f.includes("*")), "the build folder is read by electron-builder, not packed");
});

/* ---------------- the npm scripts, as electron-builder reads them ---------------- */

test("the Mac scripts say what the workflows rely on: dmg and zip, arm64, never publish, ad hoc by default, the hardened runtime on the signed one", () => {
  assert.equal(scripts["dist:mac"], "electron-builder --mac dmg zip --arm64 --publish never -c.mac.identity=- -c.mac.hardenedRuntime=false -c.mac.notarize=false");
  assert.equal(scripts["dist:mac:signed"], "electron-builder --mac dmg zip --arm64 --publish never -c.forceCodeSigning=true -c.mac.hardenedRuntime=true");
  assert.equal(scripts["pack:mac"], "electron-builder --mac --dir --arm64 --publish never -c.mac.identity=- -c.mac.hardenedRuntime=false -c.mac.notarize=false");
  // Notarizing is not a flag of the signed script: electron-builder does it when the APPLE_* variables are there, and the
  // plain script cannot, because it names no identity that a notarization could be for.
  assert.ok(!/notarize=true/.test(scripts["dist:mac:signed"]));
  for (const name of ["dist:mac", "dist:mac:signed", "pack:mac"]) assert.ok(!/--ia32|--x64|--universal|--win|--linux/.test(scripts[name]), name);
});

function parseFlags(script) {
  let got = null;
  const y = builder.createYargs();
  y.command(["build", "*"], "Build", builder.configureBuildCommand, (argv) => { got = argv; });
  y.exitProcess(false).parse(script.replace(/^electron-builder\s+/, "").split(/\s+/));
  return builder.normalizeOptions(got);
}
function effectiveConfig(opts) {
  const cfg = JSON.parse(JSON.stringify(pkg.build));
  for (const [key, value] of Object.entries(opts.config || {})) cfg[key] = value && typeof value === "object" ? Object.assign({}, cfg[key], value) : value;
  return cfg;
}
function targetsOf(opts) {
  const out = [];
  for (const [platform, byArch] of opts.targets) {
    for (const [arch, names] of byArch) out.push(platform.name + ":" + builderUtil.Arch[arch] + ":" + [...names].join("+"));
  }
  return out;
}

test("electron-builder accepts the build configuration, with the flags of each Mac script merged over it", NEEDS_BUILDER, () => {
  const plain = JSON.parse(JSON.stringify(pkg.build));
  assert.doesNotThrow(() => validateSchema(scheme, plain, { name: "package.json build" }));
  for (const name of ["dist", "dist:mac", "dist:mac:signed", "pack:mac"]) {
    const opts = parseFlags(scripts[name]);
    const cfg = effectiveConfig(opts);
    assert.doesNotThrow(() => validateSchema(scheme, cfg, { name }), name);
    assert.equal(opts.publish, "never", name + " never publishes: the workflow does that");
  }
});

test("each Mac script builds what it says: the targets, the identity, the hardened runtime", NEEDS_BUILDER, () => {
  const mac = parseFlags(scripts["dist:mac"]);
  assert.deepEqual(targetsOf(mac), ["mac:arm64:dmg+zip"]);
  const adhoc = effectiveConfig(mac);
  validateSchema(scheme, adhoc, { name: "dist:mac" }); // the command line gives strings; the schema makes them what they are
  assert.equal(adhoc.mac.identity, "-", "ad hoc: the signature an arm64 program needs to start, with no certificate");
  assert.equal(adhoc.mac.hardenedRuntime, false);
  assert.equal(adhoc.mac.notarize, false);

  const signed = parseFlags(scripts["dist:mac:signed"]);
  assert.deepEqual(targetsOf(signed), ["mac:arm64:dmg+zip"]);
  const real = effectiveConfig(signed);
  validateSchema(scheme, real, { name: "dist:mac:signed" });
  assert.equal(real.forceCodeSigning, true, "without a certificate the build stops, and does not quietly make an unsigned app");
  assert.equal(real.mac.hardenedRuntime, true);
  assert.equal(real.mac.identity, undefined, "the certificate that CSC_LINK brings is the identity");
  assert.equal(real.mac.notarize, undefined, "notarization follows the APPLE_* variables");

  assert.deepEqual(targetsOf(parseFlags(scripts["pack:mac"])), ["mac:arm64:dir"]);
  // And the Windows script still builds the Windows installer and only that. (With no flag that names one, electron-builder builds for
  // the architecture of the machine it runs on: x64 where the release is built, arm64 on an Apple silicon Mac. So the architecture is
  // pinned only where this runs on x64.)
  const windows = targetsOf(parseFlags(scripts.dist));
  assert.deepEqual(windows.map((t) => t.replace(/^windows:[a-z0-9]+:/, "windows:ARCH:")), ["windows:ARCH:nsis"]);
  if (process.arch === "x64") assert.deepEqual(windows, ["windows:x64:nsis"]);
});

/* ---------------- the repository's own rules ---------------- */

test(".gitattributes: Unix line endings for what a Unix shell or an Apple tool reads and for the file itself, binary for images, and no rule for everything", () => {
  const text = read(".gitattributes");
  // A CR before the newline is white space to git, so the rules read the same either way. The file has a rule of its own
  // because a checkout on Windows (core.autocrlf=true, as on windows-latest) would otherwise write it with CRLF.
  const rules = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  assert.deepEqual(rules.sort(), ["*.command text eol=lf", "*.icns binary", "*.plist text eol=lf", "*.png binary", "*.sh text eol=lf", ".gitattributes text eol=lf"].sort());
  // A rule for every file would turn the whole tree over on the next checkout (the sources are CRLF on Windows).
  assert.ok(!rules.some((r) => /^\*\s/.test(r)), "no '* text' or '* eol' line");
});

// What git itself makes of the rules, where there is a git and this is a work tree (a copy of the sources has neither).
function gitAttributes(files) {
  const r = spawnSync("git", ["-C", ROOT, "check-attr", "text", "eol", "binary", "--", ...files], { encoding: "utf8" });
  if (r.error || r.status !== 0) return null;
  const got = {};
  for (const line of r.stdout.split(/\r?\n/)) {
    const m = /^(.*): (text|eol|binary): (.*)$/.exec(line);
    if (m) (got[m[1]] = got[m[1]] || {})[m[2]] = m[3];
  }
  return got;
}
const ATTRIBUTE_FILES = [".gitattributes", "build/x.plist", "scripts/x.sh", "dir/x.command", "icon.png", "mac.icns"];
const attributes = gitAttributes(ATTRIBUTE_FILES);

test(".gitattributes: git reads the rules as written, and gives the attributes file LF whatever core.autocrlf says", { skip: attributes ? false : "no git here, or this is not a work tree" }, () => {
  for (const f of [".gitattributes", "build/x.plist", "scripts/x.sh", "dir/x.command"]) assert.deepEqual([attributes[f].text, attributes[f].eol], ["set", "lf"], f);
  for (const f of ["icon.png", "mac.icns"]) assert.equal(attributes[f].binary, "set", f);
});

test(".gitignore keeps what a build and a run make out of the repository, and does not hide the folder the build reads", () => {
  const lines = read(".gitignore").split(/\r?\n/).map((l) => l.trim());
  for (const wanted of ["dist/", ".DS_Store", "smoke-shots/"]) assert.ok(lines.includes(wanted), wanted);
  assert.ok(!lines.some((l) => /^\/?build\/?$/.test(l)), "build/ holds the entitlements: it is part of the source");
});

test("package-lock.json says the Node version package.json says", () => {
  const lock = JSON.parse(read("package-lock.json"));
  assert.deepEqual(lock.packages[""].engines, pkg.engines);
  assert.equal(lock.packages[""].version, pkg.version);
  assert.equal(lock.name, pkg.name);
});

// A shell script with a CR in it fails with "bad interpreter" or "command not found"; a plist with one is read, but git
// would show the file as changed on every system that checks it out otherwise.
test("no shell script, command file or property list has a carriage return", () => {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", ".git", "dist", "smoke-shots"].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(sh|command|plist)$/.test(entry.name)) found.push(full);
    }
  };
  walk(ROOT);
  for (const file of found) assert.ok(!fs.readFileSync(file).includes(13), path.relative(ROOT, file) + " has a carriage return");
});

/* ---------------- index.html and the platform's words ---------------- */

test("index.html has no row that only one system shows: the indicator's page builds those itself, from the platform it is told", () => {
  assert.ok(!/data-os/.test(read("index.html")));
  assert.ok(/data-os="win32"/.test(read("indicator-ui.js")));
});

/* ---------------- the workflows ---------------- */

const mac15 = ["ubuntu-latest", "windows-latest", "macos-15"];
const flip = "FLIP AFTER FIRST GREEN RUN";
const load = (name) => yaml.load(workflowText(name));
const stepByName = (job, name) => job.steps.find((s) => s.name === name);

test("every workflow is YAML, reads with a read-only token by default, and every checkout leaves no token behind", NEEDS_YAML, () => {
  for (const file of fs.readdirSync(path.join(ROOT, ".github", "workflows")).filter((f) => /\.ya?ml$/.test(f))) {
    const wf = load(file);
    assert.deepEqual(wf.permissions, { contents: "read" }, file);
    for (const [name, job] of Object.entries(wf.jobs)) {
      for (const step of job.steps) {
        if (/^actions\/checkout@/.test(step.uses || "")) assert.equal(step.with["persist-credentials"], false, file + " " + name);
      }
    }
  }
});

test("ci.yml: Linux and Windows as before, and a Mac that may fail until it has been green once", NEEDS_YAML, () => {
  const ci = load("ci.yml");
  assert.deepEqual(Object.keys(ci.jobs), ["test", "mac-build", "mac-smoke"]);
  const t = ci.jobs.test;
  assert.deepEqual(t.strategy.matrix.os, mac15);
  assert.equal(t.strategy["fail-fast"], false);
  assert.equal(t["runs-on"], "${{ matrix.os }}");
  // Only the Mac leg may fail without failing the run, and the line that says so carries its own reminder.
  assert.equal(t["continue-on-error"], "${{ matrix.os == 'macos-15' }}");
  const names = t.steps.map((s) => s.run || s.name || s.uses);
  assert.ok(names.includes("npm ci") && names.includes("npm run lint"));
  const plain = t.steps.find((s) => s.run === "npm test");
  const serial = t.steps.find((s) => s.run === "npm run test:serial");
  assert.equal(plain.if, "runner.os != 'macOS'", "Linux and Windows run the tests as they always did");
  assert.equal(serial.if, "runner.os == 'macOS'");
  assert.ok(Number(String(t["timeout-minutes"]).match(/&& (\d+) \|\|/)[1]) <= 45, "a hung Mac leg is ended");
  // Every continue-on-error of the file has the reminder in the lines above it.
  const text = workflowText("ci.yml");
  const marks = [...text.matchAll(/continue-on-error:/g)].map((m) => m.index);
  assert.equal(marks.length, 3, "the Mac test leg, the Mac smoke job, and the smoke step of the built app");
  for (const at of marks) assert.ok(text.slice(Math.max(0, at - 700), at).includes(flip), "no '" + flip + "' above the continue-on-error at " + at);
});

test("ci.yml: the Mac build job builds with the real script, as a pull request does, and has no secret", NEEDS_YAML, () => {
  const ci = load("ci.yml");
  const job = ci.jobs["mac-build"];
  assert.equal(job["runs-on"], "macos-15");
  assert.equal(job["continue-on-error"], undefined, "a build that does not build is not allowed to be green");
  assert.ok(job["timeout-minutes"] <= 45);
  assert.deepEqual(job.env, { CSC_FOR_PULL_REQUEST: "true" }, "without this electron-builder does not sign a pull request's build, and the ad hoc signature is missing");
  const run = job.steps.find((s) => /npm run dist:mac/.test(s.run || ""));
  assert.ok(run, "the build step");
  assert.match(run.run, /for attempt in 1 2 3/, "the download of dmg-builder's tools and hdiutil are tried three times");
  assert.ok(!/dist:mac:signed/.test(run.run));
  const all = JSON.stringify(job);
  assert.ok(!/secrets\.|APPLE_|CSC_LINK|CSC_KEY_PASSWORD/.test(all), "a pull request's build has no certificate and no Apple account");
  assert.ok(!/ELECTRON_SKIP_BINARY_DOWNLOAD/.test(all));
  // What a user's Mac would check, in the order of the job.
  const runs = job.steps.map((s) => s.run || "").join("\n");
  for (const must of ["codesign --verify --deep --strict", "lipo -archs", "plutil -lint", "CFBundleName", "LSMinimumSystemVersion", "NSLocalNetworkUsageDescription",
    "latest-mac.yml", "-mac-arm64\\.zip", "hdiutil attach -nobrowse -readonly -mountpoint", "ditto -x -k", "spctl --assess"]) assert.ok(runs.includes(must), must);
  assert.ok(runs.indexOf("npm run dist:mac") < runs.indexOf("codesign --verify"), "the checks come after the build");
  const detach = stepByName(job, "Let go of the dmg");
  assert.equal(detach.if, "always()", "a dmg that stays mounted breaks the next step");
  assert.match(detach.run, /hdiutil detach/);
  // Only the dmg and the zip are uploaded: an artifact does not keep the links and the executable bits of a .app folder.
  const uploads = job.steps.filter((s) => /^actions\/upload-artifact@/.test(s.uses || ""));
  const app = uploads.find((s) => s.with.name === "mac-app");
  assert.deepEqual(app.with.path.trim().split("\n"), ["dist/*.dmg", "dist/*.zip"]);
  assert.equal(app.with["if-no-files-found"], "error");
});

test("ci.yml: the Mac smoke job fetches the Electron program itself and may fail until it has been green once", NEEDS_YAML, () => {
  const job = load("ci.yml").jobs["mac-smoke"];
  assert.equal(job["runs-on"], "macos-15");
  assert.equal(job["continue-on-error"], true);
  assert.ok(job["timeout-minutes"] <= 45);
  const runs = job.steps.map((s) => s.run || "");
  const install = runs.findIndex((r) => r === "node node_modules/electron/install.js");
  const smoke = runs.findIndex((r) => /npm run smoke/.test(r));
  assert.ok(install > 0 && smoke > install, "the program is there before the window is started");
  assert.ok(!/ELECTRON_SKIP_BINARY_DOWNLOAD/.test(JSON.stringify(job)), "it would leave nothing to start");
  const shots = job.steps.find((s) => /^actions\/upload-artifact@/.test(s.uses || ""));
  assert.equal(shots.if, "always()");
});

test("release.yml (Windows): as it was; the release of the Mac is another workflow", NEEDS_YAML, () => {
  const rel = load("release.yml");
  assert.deepEqual(Object.keys(rel.jobs), ["build", "publish"]);
  assert.equal(rel.jobs.build["runs-on"], "windows-latest");
  assert.equal(rel.jobs.publish.needs, "build");
  const text = workflowText("release.yml");
  for (const glob of ["dist/*.exe", "dist/*.exe.blockmap", "dist/latest.yml"]) assert.ok(text.includes(glob), glob);
  assert.ok(!/mac|dmg|zip/i.test(text.replace(/GITHUB_REF_NAME/g, "")), "nothing of the Mac in the Windows release");
  assert.equal((text.match(/contents:\s*write/g) || []).length, 1);
});

test("release-mac.yml: a tag builds the Mac app on macos-15; only the publish job can write, and it runs nothing of ours", NEEDS_YAML, () => {
  const text = workflowText("release-mac.yml");
  const wf = load("release-mac.yml");
  assert.deepEqual(wf.on, { push: { tags: ["v*"] } });
  assert.deepEqual(Object.keys(wf.jobs), ["build-mac", "publish-mac"]);
  const build = wf.jobs["build-mac"];
  const publish = wf.jobs["publish-mac"];
  assert.equal(build["runs-on"], "macos-15");
  assert.equal(build.permissions, undefined, "the build job has the read-only token of the workflow");
  assert.equal(publish["runs-on"], "ubuntu-latest");
  assert.equal(publish.needs, "build-mac");
  assert.deepEqual(publish.permissions, { contents: "write" });
  assert.equal((text.match(/contents:\s*write/g) || []).length, 1, "one place has write access");
  assert.deepEqual(publish.concurrency, { group: "release-assets-${{ github.ref_name }}", "cancel-in-progress": false });
  assert.ok(publish.steps.every((s) => !("run" in s)), "the job that can write runs no program of the project and no package manager");
  assert.ok(!/\bnpm\b|\bnode\b/.test(JSON.stringify(publish)), "nor mentions one");
  assert.equal(build["timeout-minutes"], 60);
});

test("release-mac.yml: the tag is checked against package.json before anything is installed or built", NEEDS_YAML, () => {
  const steps = load("release-mac.yml").jobs["build-mac"].steps;
  const at = (re) => steps.findIndex((s) => re.test(s.run || ""));
  const guard = steps.findIndex((s) => /GITHUB_REF_NAME/.test(s.run || ""));
  assert.ok(guard > 0);
  assert.equal(steps[guard].shell, "bash");
  assert.match(steps[guard].run, /package\.json/);
  assert.match(steps[guard].run, /exit 1/);
  assert.ok(guard < at(/^npm ci$/), "before npm ci");
  assert.ok(at(/^npm ci$/) < at(/^npm run lint$/) && at(/^npm run lint$/) < at(/^npm run test:serial$/), "lint, then the tests one file at a time");
  assert.ok(at(/^npm run test:serial$/) < at(/npm run dist:mac/), "and only then the build");
});

test("release-mac.yml: ad hoc by default, Developer ID signed and notarized when the secrets are there; a secret only in the step that needs it", NEEDS_YAML, () => {
  const build = load("release-mac.yml").jobs["build-mac"];
  const probe = stepByName(build, "Is there a Developer ID to sign with");
  const adhoc = stepByName(build, "Build the app (ad hoc signed)");
  const signed = stepByName(build, "Build the app (Developer ID signed and notarized)");
  assert.equal(probe.id, "signing");
  assert.deepEqual(Object.keys(probe.env).sort(), ["APPLE_APP_SPECIFIC_PASSWORD", "APPLE_ID", "APPLE_TEAM_ID", "CSC_KEY_PASSWORD", "CSC_LINK"],
    "all five: a certificate without the Apple account gives an app that is signed but not notarized");
  assert.match(probe.run, /signed=true/);
  for (const name of Object.keys(probe.env)) assert.ok(probe.run.includes('[ -n "$' + name + '" ]'), name + " is asked for");
  // The two builds exclude each other.
  assert.equal(adhoc.if, "steps.signing.outputs.signed != 'true'");
  assert.equal(signed.if, "steps.signing.outputs.signed == 'true'");
  // The ad hoc build has no Apple variable and no certificate: electron-builder would notarize or sign with what it finds.
  assert.ok(!/APPLE_|CSC_|secrets\./.test(JSON.stringify(adhoc)), "no APPLE_* and no CSC_* in the ad hoc step");
  assert.match(adhoc.run, /npm run dist:mac\b(?!:)/);
  assert.equal(signed.run, "npm run dist:mac:signed");
  assert.deepEqual(signed.env, {
    CSC_LINK: "${{ secrets.CSC_LINK }}",
    CSC_KEY_PASSWORD: "${{ secrets.CSC_KEY_PASSWORD }}",
    APPLE_ID: "${{ secrets.APPLE_ID }}",
    APPLE_APP_SPECIFIC_PASSWORD: "${{ secrets.APPLE_APP_SPECIFIC_PASSWORD }}",
    APPLE_TEAM_ID: "${{ secrets.APPLE_TEAM_ID }}",
  });
  // Nowhere else: not on the job, not in a run line, not in a with: block.
  assert.equal(build.env, undefined);
  for (const step of build.steps) {
    const inEnv = JSON.stringify(step.env || {});
    const elsewhere = JSON.stringify(Object.assign({}, step, { env: undefined }));
    assert.ok(!/secrets\./.test(elsewhere), (step.name || step.uses) + ": a secret outside its env");
    if (/secrets\./.test(inEnv)) assert.ok([probe, signed].includes(step), (step.name || step.uses) + " has secrets and is not one of the two that need them");
  }
  const after = build.steps.slice(build.steps.indexOf(signed) + 1);
  assert.ok(after.every((s) => !/secrets\./.test(JSON.stringify(s))), "what runs after the signed build never sees a secret");
});

test("release-mac.yml: the app is checked as a Mac would, and the four files go to the release with their checksums", NEEDS_YAML, () => {
  const wf = load("release-mac.yml");
  const build = wf.jobs["build-mac"];
  const runs = build.steps.map((s) => s.run || "").join("\n");
  for (const must of ["codesign --verify --deep --strict", "lipo -archs", "plutil -lint", "latest-mac.yml", "hdiutil attach -nobrowse -readonly -mountpoint", "ditto -x -k",
    "spctl --assess", "xcrun stapler validate", "shasum -a 256 *.dmg *.zip > SHA256SUMS-mac.txt"]) assert.ok(runs.includes(must), must);
  assert.equal(stepByName(build, "Let go of the dmg").if, "always()");
  assert.equal(stepByName(build, "Gatekeeper (ad hoc signed)").if, "steps.signing.outputs.signed != 'true'");
  assert.equal(stepByName(build, "Gatekeeper and notarization (Developer ID)").if, "steps.signing.outputs.signed == 'true'");
  const up = build.steps.find((s) => /^actions\/upload-artifact@/.test(s.uses || ""));
  assert.equal(up.with.name, "installer-mac");
  assert.equal(up.with["if-no-files-found"], "error", "no files is a failure, not an empty release");
  assert.deepEqual(up.with.path.trim().split("\n"), ["dist/*.dmg", "dist/*.zip", "dist/latest-mac.yml", "dist/SHA256SUMS-mac.txt"]);
  const publish = wf.jobs["publish-mac"];
  const down = publish.steps.find((s) => /^actions\/download-artifact@/.test(s.uses || ""));
  assert.equal(down.with.name, "installer-mac");
  const releases = publish.steps.filter((s) => /^softprops\/action-gh-release@/.test(s.uses || ""));
  assert.equal(releases.length, 2, "the second try for a release that the Windows workflow made at the same moment");
  assert.equal(releases[1].if, "failure()");
  for (const rel of releases) {
    assert.deepEqual(rel.with.files.trim().split("\n"), ["dist-mac/*.dmg", "dist-mac/*.zip", "dist-mac/latest-mac.yml", "dist-mac/SHA256SUMS-mac.txt"]);
    assert.equal(rel.with.fail_on_unmatched_files, true);
  }
  // The Mac's update feed is latest-mac.yml and the Windows one is latest.yml: the two workflows never write the same file.
  assert.ok(!publish.steps.some((s) => /latest\.yml|\.exe/.test(JSON.stringify(s))));
});

// The probe step is a few lines of shell: it is run, as the runner would run it, with every combination of the five secrets.
const BASH = (process.platform === "win32" ? ["C:/Program Files/Git/bin/bash.exe", "C:/Program Files/Git/usr/bin/bash.exe"] : ["/bin/bash", "/usr/bin/bash"]).find((f) => fs.existsSync(f));
const NEEDS_YAML_AND_BASH = { skip: !yaml ? "js-yaml is not installed" : !BASH ? "no bash here" : false };
const SECRETS = ["CSC_LINK", "CSC_KEY_PASSWORD", "APPLE_ID", "APPLE_APP_SPECIFIC_PASSWORD", "APPLE_TEAM_ID"];

test("release-mac.yml: the Developer ID build is chosen only when all five secrets are set, and a missing one never fails the step", NEEDS_YAML_AND_BASH, () => {
  const probe = stepByName(load("release-mac.yml").jobs["build-mac"], "Is there a Developer ID to sign with");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-probe-"));
  try {
    const out = path.join(dir, "output").replace(/\\/g, "/");
    // set: the secrets that have a value; empty: the ones that arrive as an empty string (what the runner gives for a secret that is not set).
    const ask = (set, empty) => {
      fs.writeFileSync(out, "");
      const env = Object.assign({}, process.env, { GITHUB_OUTPUT: out });
      for (const name of SECRETS) delete env[name];
      for (const name of set) env[name] = "value-of-" + name;
      for (const name of empty || []) env[name] = "";
      const r = spawnSync(BASH, ["--noprofile", "--norc", "-eo", "pipefail", "-c", probe.run], { env, encoding: "utf8" });
      return { code: r.status, out: fs.readFileSync(out, "utf8").trim(), err: r.stderr };
    };
    const all = ask(SECRETS);
    assert.deepEqual([all.code, all.out], [0, "signed=true"]);
    const none = ask([]);
    assert.deepEqual([none.code, none.out], [0, "signed=false"]);
    for (const missing of SECRETS) {
      for (const how of ["absent", "empty"]) {
        const r = ask(SECRETS.filter((n) => n !== missing), how === "empty" ? [missing] : []);
        assert.deepEqual([r.code, r.out], [0, "signed=false"], missing + " " + how + ": the ad hoc build, not a failure");
        assert.ok(r.err.includes(missing), missing + " is named in the log: " + r.err);
        for (const present of SECRETS.filter((n) => n !== missing)) assert.ok(!r.err.includes(present), present + " is set and is not named: " + r.err);
      }
    }
    // The secrets' values are never printed.
    assert.ok(!all.err.includes("value-of-") && !ask(SECRETS.slice(0, 4)).err.includes("value-of-"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- one artifact name per upload, and the race for the release ---------------- */

test("no workflow uploads two artifacts under one name (upload-artifact v4 refuses the second upload of a name within a run)", NEEDS_YAML, () => {
  for (const file of fs.readdirSync(path.join(ROOT, ".github", "workflows")).filter((f) => /\.ya?ml$/.test(f))) {
    const names = [];
    for (const job of Object.values(load(file).jobs)) {
      // (an upload with no name is called "artifact" by the action)
      for (const step of job.steps) if (/^actions\/upload-artifact@/.test(step.uses || "")) names.push((step.with && step.with.name) || "artifact");
    }
    assert.ok(names.length > 0, file + " uploads something");
    assert.deepEqual(names.filter((n, i) => names.indexOf(n) !== i), [], file + " uses a name twice: " + names.join(", "));
  }
  // The two Mac jobs of ci.yml that make smoke-test pictures keep one name each.
  const ci = load("ci.yml");
  const picture = (job) => ci.jobs[job].steps.find((s) => /^actions\/upload-artifact@/.test(s.uses || "") && /smoke-shots$/.test(s.with.name)).with.name;
  assert.notEqual(picture("mac-build"), picture("mac-smoke"));
});

test("the race for the release is written down: the Mac workflow does not wait for the Windows one, and the README says what a Windows copy sees meanwhile", () => {
  const header = workflowText("release-mac.yml").split(/\r?\nname:/)[0].replace(/\r?\n#\s?/g, " ");
  assert.ok(header.includes("the release has no latest.yml"), "the header of release-mac.yml says so");
  assert.ok(header.includes("run the failed Windows workflow again"));
  const readme = read("README.md").replace(/\s+/g, " ");
  assert.ok(readme.includes("the release has no `latest.yml`"), "the README says so");
  assert.ok(readme.includes("no update information yet"), "and what the installed Windows app says then");
});

/* ---------------- README sentences that the review found false, and what stands in their place ---------------- */

test("the README no longer promises what the Mac code does not do, and says what it does", () => {
  const readme = read("README.md").replace(/\s+/g, " ");
  const says = (text) => assert.ok(readme.includes(text), "the README does not say: " + text);
  for (const stale of [
    "to the whole group only for a launcher this app started in this run", // Unload signals the process that holds the port, never a group
    "an APFS clone where the disk allows it", // a replaced file is a new file: only its permission bits are kept
    "A replaced file keeps its Finder tags",
    "one without it is still used, and Settings warns", // an address without Tailscale's IPv6 address is not listened on
    "does plain Cmd+= work too", // the page takes Cmd+= and the View menu takes Cmd+Shift+=
    "the code asks which system it runs on in one place", // about twenty modules read the platform
    "The `.zip` beside it is what the update check reads", // the check reads latest-mac.yml
    "that Gatekeeper does not accept an ad-hoc signed app), and attaches", // only where the runner enforces Gatekeeper
    "hold a Developer ID certificate (with the Apple account's secrets for notarization); without one", // all five secrets
  ]) assert.ok(!readme.includes(stale), "the README still says: " + stale);
  says("signals that one process and never a group");
  says("the quarantine mark and the access list of the old file are not carried over");
  says("one without it is not listened on");
  says("each of **Cmd+=**, **Cmd+Shift+=** and the numpad plus makes the text one step bigger");
  says("the choices between systems are made in several modules");
  says("`latest-mac.yml` is the file that the app's update check reads");
  says("where the runner enforces Gatekeeper");
  says("all five of `CSC_LINK`, `CSC_KEY_PASSWORD`");
  says("the two that call `lsof` run on Linux only where `lsof` is installed");
  says("are also where `pwsh` and `python3` are looked for");
});
