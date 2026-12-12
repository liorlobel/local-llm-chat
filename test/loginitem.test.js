"use strict";
// The login item (loginitem.js): what is handed to Electron on each system, and how its answer is read.
// Windows and Linux keep the entry with --hidden; a Mac's takes no argument and answers with a status.

const test = require("node:test");
const assert = require("node:assert/strict");
const L = require("../loginitem");

test("pins win32: the entry carries --hidden, written and read with it", () => {
  assert.deepEqual(L.loginSettingsFor("win32", true), { openAtLogin: true, args: ["--hidden"] });
  assert.deepEqual(L.loginSettingsFor("win32", false), { openAtLogin: false, args: ["--hidden"] });
  assert.deepEqual(L.loginQueryFor("win32"), { args: ["--hidden"] });
  assert.deepEqual(L.LOGIN_ARGS, ["--hidden"]);
});

test("pins linux: as Windows", () => {
  assert.deepEqual(L.loginSettingsFor("linux", true), { openAtLogin: true, args: ["--hidden"] });
  assert.deepEqual(L.loginQueryFor("linux"), { args: ["--hidden"] });
});

test("pins win32: what is written is always a boolean (the page's value is checked with === true in main.js)", () => {
  assert.equal(L.loginSettingsFor("win32", "yes").openAtLogin, true);
  assert.equal(L.loginSettingsFor("win32", 0).openAtLogin, false);
  assert.equal(L.loginSettingsFor("win32", undefined).openAtLogin, false);
});

test("the arguments are not shared: a caller that changes them changes nothing for the next", () => {
  const a = L.loginSettingsFor("win32", true);
  a.args.push("--evil");
  assert.deepEqual(L.loginSettingsFor("win32", true).args, ["--hidden"]);
  const q = L.loginQueryFor("win32");
  q.args.length = 0;
  assert.deepEqual(L.loginQueryFor("win32").args, ["--hidden"]);
  assert.deepEqual(L.LOGIN_ARGS, ["--hidden"]);
});

test("macOS: no arguments (Electron ignores them there, and the app opens its window)", () => {
  assert.deepEqual(L.loginSettingsFor("darwin", true), { openAtLogin: true });
  assert.deepEqual(L.loginSettingsFor("darwin", false), { openAtLogin: false });
  assert.deepEqual(L.loginQueryFor("darwin"), {});
});

test("reading: Windows and Linux are on or off, with no status", () => {
  assert.deepEqual(L.readLogin("win32", { openAtLogin: true }), { enabled: true, status: "" });
  assert.deepEqual(L.readLogin("win32", { openAtLogin: false }), { enabled: false, status: "" });
  assert.deepEqual(L.readLogin("linux", { openAtLogin: true, status: "enabled" }), { enabled: true, status: "" });
});

test("reading: a Mac's status is passed on, and made up when the system does not give one", () => {
  assert.deepEqual(L.readLogin("darwin", { openAtLogin: true, status: "enabled" }), { enabled: true, status: "enabled" });
  assert.deepEqual(L.readLogin("darwin", { openAtLogin: false, status: "requires-approval" }), { enabled: false, status: "requires-approval" });
  assert.deepEqual(L.readLogin("darwin", { openAtLogin: false, status: "not-found" }), { enabled: false, status: "not-found" });
  assert.deepEqual(L.readLogin("darwin", { openAtLogin: true }), { enabled: true, status: "enabled" });
  assert.deepEqual(L.readLogin("darwin", { openAtLogin: false }), { enabled: false, status: "not-registered" });
  assert.deepEqual(L.readLogin("darwin", { openAtLogin: false, status: "" }), { enabled: false, status: "not-registered" });
});

test("reading: an answer that is not an object is a login item that is off", () => {
  for (const bad of [undefined, null, "enabled", 7]) {
    assert.deepEqual(L.readLogin("win32", bad), { enabled: false, status: "" });
    assert.deepEqual(L.readLogin("darwin", bad), { enabled: false, status: "not-registered" });
  }
  assert.deepEqual(L.readLogin("darwin", { openAtLogin: 1, status: 5 }), { enabled: true, status: "enabled" });
});

test("a Mac asked to turn it on from a copy that is not in Applications says to move it first", () => {
  assert.equal(L.moveFirst("darwin", true, false), L.MOVE_FIRST);
  assert.match(L.MOVE_FIRST, /Applications folder/);
});

test("moving first is asked only when turning it on, only when it is known, and only on a Mac", () => {
  assert.equal(L.moveFirst("darwin", false, false), "", "turning it off is always allowed");
  assert.equal(L.moveFirst("darwin", true, true), "");
  assert.equal(L.moveFirst("darwin", true, undefined), "", "not known is not a reason to refuse");
  assert.equal(L.moveFirst("win32", true, false), "");
  assert.equal(L.moveFirst("linux", true, false), "");
});

test("a login item that waits for the user's approval says where to give it, on a Mac only", () => {
  assert.equal(L.approvalText("darwin", "requires-approval"), L.APPROVE);
  assert.match(L.APPROVE, /System Settings/);
  for (const status of ["enabled", "not-registered", "not-found", "", undefined]) assert.equal(L.approvalText("darwin", status), "", String(status));
  assert.equal(L.approvalText("win32", "requires-approval"), "");
});
