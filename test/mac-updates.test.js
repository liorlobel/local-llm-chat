"use strict";
// Updates on a Mac (updates.js, updates-ui.js). The Mac's update is manual: the app checks the release, says
// that a newer version exists, and opens the release page; it downloads and installs nothing itself (a build
// without a Developer ID cannot be updated in place by macOS). Windows keeps check, download and restart.
// A stand-in for electron-updater, and the tests' fake page.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { EventEmitter } = require("events");
const { createUpdates, shortError } = require("../updates");
const { Document, buildPage } = require("./helpers/fakedom");

function fakeUpdater() {
  const u = new EventEmitter();
  u.calls = [];
  u.next = "9.9.9";
  u.checkForUpdates = async () => {
    u.calls.push("check");
    if (u.next) u.emit("update-available", { version: u.next });
    else u.emit("update-not-available", { version: "1.1.0" });
    return { isUpdateAvailable: !!u.next, updateInfo: { version: u.next || "1.1.0" } };
  };
  u.downloadUpdate = async () => {
    u.calls.push("download");
    u.emit("update-downloaded", { version: u.next });
  };
  u.quitAndInstall = () => u.calls.push("install");
  return u;
}

function setup(over) {
  const u = fakeUpdater();
  const sent = [];
  const flags = { busy: false };
  const updates = createUpdates(Object.assign({
    app: { isPackaged: true, getVersion: () => "1.1.0" },
    platform: "darwin",
    load: () => u,
    send: (s) => sent.push(s),
    isBusy: () => flags.busy,
  }, over));
  return { u, sent, flags, updates };
}

// ---------- the main process ----------

test("macOS, installed: updating is supported, and it is manual", () => {
  const { updates } = setup();
  assert.deepEqual(updates.state(), {
    current: "1.1.0", supported: true, why: "", platform: "darwin", mode: "manual",
    phase: "idle", version: "", percent: 0, error: "",
  });
});

test("pins win32: updating is supported, automatic, and the state has the fields it had, with the platform and mode added", () => {
  const { updates } = setup({ platform: "win32" });
  assert.deepEqual(updates.state(), {
    current: "1.1.0", supported: true, why: "", platform: "win32", mode: "auto",
    phase: "idle", version: "", percent: 0, error: "",
  });
});

test("a copy run from source never loads the updater on a Mac, and says to use git", async () => {
  const load = () => { throw new Error("must not be loaded"); };
  const { updates, sent } = setup({ app: { isPackaged: false, getVersion: () => "1.1.0" }, load });
  await updates.check();
  await updates.download();
  updates.install();
  const s = updates.state();
  assert.deepEqual([s.supported, s.phase], [false, "idle"]);
  assert.match(s.why, /git/);
  assert.equal(sent.length, 0);
});

test("pins linux: the installed app does not update itself, and says what it always said", async () => {
  const load = () => { throw new Error("must not be loaded"); };
  const { updates } = setup({ platform: "linux", load });
  await updates.check();
  const s = updates.state();
  assert.equal(s.supported, false);
  assert.equal(s.why, "Updating from the app works in the installed Windows app.");
  assert.equal(s.mode, "auto");
});

test("macOS: a check finds a newer version, and nothing is ever downloaded or installed by the app", async () => {
  const { u, sent, updates } = setup();
  const found = await updates.check();
  assert.deepEqual([found.phase, found.version, found.mode], ["available", "9.9.9", "manual"]);
  assert.equal(u.autoDownload, false);
  assert.equal(u.autoInstallOnAppQuit, false, "a downloaded update would not be started on quit either");
  const sentBefore = sent.length;
  const d = await updates.download();
  assert.equal(d.phase, "available", "Download does nothing");
  assert.equal(updates.install().phase, "available");
  assert.deepEqual(u.calls, ["check"]);
  assert.equal(sent.length, sentBefore, "nothing was announced");
});

test("macOS: up to date, and the check can be made again", async () => {
  const { u, updates } = setup();
  u.next = "";
  assert.equal((await updates.check()).phase, "latest");
  u.next = "2.0.0";
  assert.equal((await updates.check()).version, "2.0.0");
});

test("pins win32: electron-updater is set to install a downloaded update when the app closes", async () => {
  const { u, updates } = setup({ platform: "win32" });
  await updates.check();
  assert.equal(u.autoDownload, false);
  assert.equal(u.autoInstallOnAppQuit, true);
});

test("pins win32: check, download and restart, in that order, as before", async () => {
  const { u, updates } = setup({ platform: "win32" });
  assert.equal((await updates.check()).phase, "available");
  assert.equal((await updates.download()).phase, "ready");
  updates.install();
  assert.deepEqual(u.calls, ["check", "download", "install"]);
});

test("the app is told it is about to be closed for an installation, just before the installer is asked (not when it is refused)", async () => {
  const order = [];
  const { u, flags, updates } = setup({ platform: "win32", beforeInstall: () => order.push("before") });
  u.quitAndInstall = () => order.push("install");
  await updates.check();
  await updates.download();
  flags.busy = true;
  updates.install();
  assert.deepEqual(order, [], "a reply is running: nothing is started");
  flags.busy = false;
  updates.install();
  updates.install();
  assert.deepEqual(order, ["before", "install"], "once, and in this order");
});

test("a manual update never tells the app that it is closing", async () => {
  let told = 0;
  const { updates } = setup({ beforeInstall: () => { told++; } });
  await updates.check();
  updates.install();
  assert.equal(told, 0);
});

test("without a beforeInstall (an older caller) the installer is still started", async () => {
  const { u, updates } = setup({ platform: "win32" });
  await updates.check();
  await updates.download();
  updates.install();
  assert.deepEqual(u.calls, ["check", "download", "install"]);
});

// ---------- the sentences for what goes wrong ----------

test("a release without the Mac's update information says so, in the words that Windows has", () => {
  const same = "The newest release has no update information yet. Try again in a few minutes.";
  assert.equal(shortError(new Error("Cannot find latest-mac.yml in the latest release artifacts (https://github.com/x/y/releases/download/v1/latest-mac.yml): HttpError: 404")), same);
  assert.equal(shortError(new Error("HttpError: 404 latest-mac.yml")), same);
  assert.equal(shortError(new Error("Cannot find latest.yml in the latest release artifacts: HttpError: 404")), same, "Windows");
});

test("a release without a zip for the Mac says so (the error is a code in electron-updater, and a message too)", () => {
  const sentence = "The newest release has no download for this Mac yet. Try again in a few minutes.";
  const coded = Object.assign(new Error("ZIP file not provided: []"), { code: "ERR_UPDATER_ZIP_FILE_NOT_FOUND" });
  assert.equal(shortError(coded), sentence);
  assert.equal(shortError(new Error("ZIP file not provided: []")), sentence);
  assert.equal(shortError(new Error("failed: ERR_UPDATER_ZIP_FILE_NOT_FOUND")), sentence);
});

test("a build that the system will not update in place says to download the new version and drag it to Applications", () => {
  const sentence = "This build is not signed with a developer certificate, so macOS cannot update it in place. Download the new version from the releases page and drag it to Applications.";
  assert.equal(shortError(new Error("Code signature at URL file:///Applications/App.app/ did not pass validation: code failed to satisfy specified code requirement(s)")), sentence);
  assert.equal(shortError(new Error("The code signature is not valid")), sentence);
  assert.match(shortError(new Error("Cannot update while running on a read-only volume. The application is on a read-only volume.")), /Drag the app to Applications/);
  assert.match(shortError(new Error("running under App Translocation")), /Drag the app to Applications/);
});

test("pins: the sentences that were there are as they were (the network first, then the checksum, then the first line)", () => {
  assert.equal(shortError(new Error("getaddrinfo ENOTFOUND github.com")), "GitHub could not be reached (ENOTFOUND). Check the internet connection.");
  assert.equal(shortError(new Error("net::ERR_INTERNET_DISCONNECTED")), "GitHub could not be reached (net::ERR_INTERNET_DISCONNECTED). Check the internet connection.");
  assert.equal(shortError(new Error("sha512 checksum mismatch, expected a, got b")), "The download did not match the release (checksum). Try again.");
  assert.equal(shortError(new Error("something odd\nHeaders: {...}")), "something odd");
  assert.equal(shortError(undefined), "unknown error");
  const long = shortError(new Error("x".repeat(900)));
  assert.equal(long.length, 203);
  assert.equal(shortError(new Error("net::ERR_FAILED while reading latest-mac.yml 404")), "GitHub could not be reached (net::ERR_FAILED). Check the internet connection.", "a network error is a network error");
});

// ---------- Settings > Updates ----------

function loadSection(answers) {
  const doc = new Document();
  buildPage(doc);
  const calls = [];
  let push = null;
  const api = {
    getUpdate: async () => answers.get,
    checkUpdate: async () => { calls.push("check"); return answers.check || answers.get; },
    downloadUpdate: async () => { calls.push("download"); return answers.get; },
    installUpdate: async () => { calls.push("install"); return answers.get; },
    onUpdate: (cb) => { push = cb; },
  };
  if (!answers.noOpenPage) api.openUpdatePage = async () => { calls.push("open-page"); return { ok: true }; };
  const sandbox = vm.createContext({ window: { api }, document: doc, generating: false, storeSettings: () => calls.push("store") });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "updates-ui.js"), "utf8"), sandbox);
  const el = (id) => doc.getElementById(id);
  const view = () => ({
    text: el("updText").textContent,
    buttons: ["updCheck", "updDownload", "updInstall", "updOpenPage"].filter((id) => !el(id).classList.contains("hidden")),
  });
  return { el, view, calls, sandbox, push: (s) => push(s) };
}

const mac = { current: "1.1.0", supported: true, why: "", platform: "darwin", mode: "manual", phase: "idle", version: "", percent: 0, error: "" };
const win = Object.assign({}, mac, { platform: "win32", mode: "auto" });
const old = { current: "1.1.0", supported: true, why: "", phase: "idle", version: "", percent: 0, error: "" }; // a state without platform or mode
const settle = () => new Promise((r) => setImmediate(r));

test("Settings on a Mac: a newer version is shown with a button that opens the download page, and no Download", async () => {
  const p = loadSection({ get: mac });
  await settle();
  assert.deepEqual(p.view(), { text: "Version 1.1.0.", buttons: ["updCheck"] });
  p.push(Object.assign({}, mac, { phase: "available", version: "1.2.0" }));
  const v = p.view();
  assert.match(v.text, /^Version 1\.1\.0\. Version 1\.2\.0 is available\. /);
  assert.match(v.text, /does not install it by itself/);
  assert.deepEqual(v.buttons, ["updOpenPage"]);
  p.el("updOpenPage").click();
  await settle();
  assert.deepEqual(p.calls, ["open-page"]);
});

test("Settings on a Mac: the other phases show the check button only, and an unsupported copy shows nothing", async () => {
  const p = loadSection({ get: mac });
  await settle();
  const cases = [
    [{ phase: "checking" }, "Checking...", ["updCheck"]],
    [{ phase: "latest" }, "This is the latest version.", ["updCheck"]],
    [{ phase: "error", error: "No." }, "Could not update: No.", ["updCheck"]],
  ];
  for (const [patch, line, buttons] of cases) {
    p.push(Object.assign({}, mac, patch));
    assert.deepEqual(p.view(), { text: "Version 1.1.0. " + line, buttons }, patch.phase);
  }
  p.push(Object.assign({}, mac, { supported: false, why: "Runs from source." }));
  assert.deepEqual(p.view(), { text: "Version 1.1.0. Runs from source.", buttons: [] });
});

test("Settings on a Mac: a ready update (a build that updates itself) says Cmd+Q, not that it closes", async () => {
  const p = loadSection({ get: mac });
  await settle();
  p.push(Object.assign({}, mac, { mode: "auto", phase: "ready", version: "1.2.0" }));
  assert.deepEqual(p.view(), { text: "Version 1.1.0. Version 1.2.0 is ready. It installs when you quit the app (Cmd+Q).", buttons: ["updInstall"] });
});

test("pins win32: every line and button is what it was (with a state that has the platform, and with one that does not)", async () => {
  for (const base of [win, old]) {
    const p = loadSection({ get: base });
    await settle();
    assert.deepEqual(p.view(), { text: "Version 1.1.0.", buttons: ["updCheck"] });
    const cases = [
      [{ phase: "checking" }, "Checking...", ["updCheck"]],
      [{ phase: "latest" }, "This is the latest version.", ["updCheck"]],
      [{ phase: "available", version: "1.2.0" }, "Version 1.2.0 is available.", ["updDownload"]],
      [{ phase: "downloading", version: "1.2.0", percent: 40 }, "Downloading version 1.2.0: 40%", []],
      [{ phase: "ready", version: "1.2.0" }, "Version 1.2.0 is ready. It installs when you close the app.", ["updInstall"]],
      [{ phase: "error", error: "No." }, "Could not update: No.", ["updCheck"]],
    ];
    for (const [patch, line, buttons] of cases) {
      p.push(Object.assign({}, base, patch));
      assert.deepEqual(p.view(), { text: "Version 1.1.0. " + line, buttons }, patch.phase);
    }
    p.push(Object.assign({}, base, { supported: false, why: "Runs from source." }));
    assert.deepEqual(p.view(), { text: "Version 1.1.0. Runs from source.", buttons: [] });
  }
});

test("pins win32: Download and Restart still ask the app, and the download-page button never shows", async () => {
  const p = loadSection({ get: Object.assign({}, win, { phase: "available", version: "1.2.0" }) });
  await settle();
  assert.deepEqual(p.view().buttons, ["updDownload"]);
  p.el("updDownload").click();
  await settle();
  p.push(Object.assign({}, win, { phase: "ready", version: "1.2.0" }));
  p.el("updInstall").click();
  await settle();
  assert.deepEqual(p.calls, ["download", "store", "install"]);
  assert.ok(p.el("updOpenPage").classList.contains("hidden"));
});

test("the menu's Check for Updates runs the same check as the button, and shows the answer", async () => {
  const p = loadSection({ get: mac, check: Object.assign({}, mac, { phase: "latest" }) });
  await settle();
  assert.equal(typeof p.sandbox.window.checkUpdatesNow, "function");
  await p.sandbox.window.checkUpdatesNow();
  assert.deepEqual(p.calls, ["check"]);
  assert.equal(p.view().text, "Version 1.1.0. This is the latest version.");
  p.el("updCheck").click();
  await settle();
  assert.deepEqual(p.calls, ["check", "check"], "the button does the same");
});

test("the menu's check works while the check button is hidden (a newer version is already shown)", async () => {
  const found = Object.assign({}, mac, { phase: "available", version: "1.2.0" });
  const p = loadSection({ get: found, check: found });
  await settle();
  assert.ok(p.el("updCheck").classList.contains("hidden"));
  await p.sandbox.window.checkUpdatesNow();
  assert.deepEqual(p.calls, ["check"]);
});

test("a page whose app has no download-page call does not fail when its button is pressed", async () => {
  const p = loadSection({ get: Object.assign({}, mac, { phase: "available", version: "1.2.0" }), noOpenPage: true });
  await settle();
  assert.doesNotThrow(() => p.el("updOpenPage").click());
  assert.deepEqual(p.calls, []);
});
