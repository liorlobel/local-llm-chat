"use strict";
// updates.js (what the app does about newer versions) and updates-ui.js (Settings > Updates),
// with a stand-in for electron-updater and the tests' fake page.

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
  u.next = "9.9.9"; // what a check finds; "" means up to date
  u.checkForUpdates = async () => {
    u.calls.push("check");
    if (u.fail) {
      const e = new Error(u.fail);
      u.emit("error", e);
      throw e;
    }
    if (u.next) u.emit("update-available", { version: u.next });
    else u.emit("update-not-available", { version: "1.1.0" });
    return { isUpdateAvailable: !!u.next, updateInfo: { version: u.next || "1.1.0" } };
  };
  u.downloadUpdate = async () => {
    u.calls.push("download");
    u.emit("download-progress", { percent: 40.7 });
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
    platform: "win32",
    load: () => u,
    send: (s) => sent.push(s),
    isBusy: () => flags.busy,
  }, over));
  return { u, sent, flags, updates };
}

test("a copy run from source, or not on Windows, never loads the updater", async () => {
  const load = () => { throw new Error("must not be loaded"); };
  for (const over of [
    { app: { isPackaged: false, getVersion: () => "1.1.0" }, load },
    { platform: "linux", load },
  ]) {
    const { updates, sent } = setup(over);
    await updates.check();
    await updates.download();
    updates.install();
    const s = updates.state();
    assert.equal(s.supported, false);
    assert.equal(s.phase, "idle");
    assert.ok(s.why.length > 0);
    assert.equal(sent.length, 0);
  }
  assert.match(setup({ app: { isPackaged: false, getVersion: () => "1" }, load }).updates.state().why, /git/);
});

test("check, download and restart happen only in that order, and only when asked", async () => {
  const { u, sent, updates } = setup();
  await updates.download(); // nothing found yet
  updates.install();
  assert.deepEqual(u.calls, []);
  assert.equal((await updates.check()).phase, "available");
  assert.equal(updates.state().version, "9.9.9");
  assert.equal(u.autoDownload, false, "no download until the user presses Download");
  assert.equal(u.autoInstallOnAppQuit, true);
  assert.deepEqual(u.calls, ["check"]);
  assert.equal((await updates.download()).phase, "ready");
  assert.ok(sent.some((s) => s.phase === "downloading" && s.percent === 40));
  await updates.check(); // a ready download is not thrown away by another check
  updates.install();
  assert.deepEqual(u.calls, ["check", "download", "install"]);
});

test("no newer version, then a newer one on the next check", async () => {
  const { u, updates } = setup();
  u.next = "";
  assert.equal((await updates.check()).phase, "latest");
  u.next = "2.0.0";
  assert.equal((await updates.check()).version, "2.0.0");
});

test("restarting is refused while a reply or a tool is running", async () => {
  const { u, flags, updates } = setup();
  await updates.check();
  await updates.download();
  flags.busy = true;
  assert.equal(updates.install().busy, true);
  assert.ok(!u.calls.includes("install"));
  flags.busy = false;
  assert.equal(updates.install().busy, undefined);
  assert.ok(u.calls.includes("install"));
});

test("pressing Restart and update twice starts the installer once", async () => {
  const { u, updates } = setup();
  await updates.check();
  await updates.download();
  updates.install();
  updates.install();
  assert.deepEqual(u.calls, ["check", "download", "install"]);
  u.emit("error", new Error("the installer could not be started"));
  assert.equal(updates.state().phase, "error");
  await updates.check();
  await updates.download();
  updates.install();
  assert.equal(u.calls.filter((c) => c === "install").length, 2, "a failed install can be tried again");
});

test("a second press while checking does not check again", async () => {
  const { u, updates } = setup();
  let done = null;
  u.checkForUpdates = () => { u.calls.push("check"); return new Promise((r) => { done = r; }); };
  const first = updates.check();
  await updates.check();
  assert.deepEqual(u.calls, ["check"]);
  done({ isUpdateAvailable: false, updateInfo: { version: "1.1.0" } });
  assert.equal((await first).phase, "latest");
});

test("a failed check gives one short line and can be tried again", async () => {
  const { u, updates } = setup();
  u.fail = "net::ERR_INTERNET_DISCONNECTED";
  const s = await updates.check();
  assert.equal(s.phase, "error");
  assert.equal(s.error, "GitHub could not be reached (net::ERR_INTERNET_DISCONNECTED). Check the internet connection.");
  u.fail = "";
  assert.equal((await updates.check()).phase, "available");
  assert.match(shortError(new Error("getaddrinfo ENOTFOUND github.com")), /could not be reached \(ENOTFOUND\)/);
  assert.match(shortError(new Error("Cannot find latest.yml in the latest release artifacts: HttpError: 404")), /no update information yet/);
  assert.match(shortError(new Error("sha512 checksum mismatch, expected a, got b")), /checksum/);
  const long = shortError(new Error("HttpError: 500 " + "x".repeat(900) + "\nHeaders: {...}"));
  assert.ok(long.length <= 203 && !long.includes("Headers"));
});

// ---------- Settings > Updates ----------

function loadSection(answers) {
  const doc = new Document();
  buildPage(doc);
  const calls = [];
  let push = null;
  const api = {
    getUpdate: async () => answers.get,
    checkUpdate: async () => { calls.push("check"); return answers.get; },
    downloadUpdate: async () => { calls.push("download"); return answers.get; },
    installUpdate: async () => { calls.push("install"); return answers.install || answers.get; },
    onUpdate: (cb) => { push = cb; },
  };
  const storeSettings = () => calls.push("store"); // renderer.js's, which the page script calls
  const sandbox = vm.createContext({ window: { api }, document: doc, generating: false, storeSettings });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "updates-ui.js"), "utf8"), sandbox);
  const el = (id) => doc.getElementById(id);
  const view = () => ({
    text: el("updText").textContent,
    buttons: ["updCheck", "updDownload", "updInstall"].filter((id) => !el(id).classList.contains("hidden")),
  });
  return { el, view, calls, sandbox, push: (s) => push(s) };
}

const base = { current: "1.1.0", supported: true, why: "", phase: "idle", version: "", percent: 0, error: "" };
const settle = () => new Promise((r) => setImmediate(r));

test("Settings shows what the app knows, with only the button that fits", async () => {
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
});

test("restart waits for the reply in progress, in the page and in the app", async () => {
  const ready = Object.assign({}, base, { phase: "ready", version: "1.2.0" });
  const p = loadSection({ get: ready, install: Object.assign({ busy: true }, ready) });
  await settle();
  p.sandbox.generating = true; // a reply, or an approval card, in progress
  p.el("updInstall").click();
  await settle();
  assert.deepEqual(p.calls, []);
  assert.match(p.view().text, /still running/);
  p.sandbox.generating = false;
  p.sandbox.window.refreshUpdates(); // what opening Settings does
  await settle();
  assert.match(p.view().text, /is ready/, "the old busy line is gone");
  p.el("updInstall").click();
  await settle();
  assert.deepEqual(p.calls, ["store", "install"], "the dialog is saved before the restart");
  assert.match(p.view().text, /still running/, "the app says a tool is running");
});
