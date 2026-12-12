"use strict";
// The parts of test/smoke.js that depend on the system, tested without starting an app: which modifier is "Ctrl", which
// key opens the find bar, how the app is started and how it is ended, and how long the window may take. The real run is the
// "mac-smoke" job of ci.yml (and "npm run smoke" on a PC); this file only has to show that a Mac's choices are made on a
// Mac and nowhere else.

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("child_process");
const path = require("path");

const SMOKE = path.join(__dirname, "smoke.js");
const smoke = require("./smoke.js");

test("requiring smoke.js starts nothing and gives its helpers (the run itself is only for node test/smoke.js)", () => {
  assert.deepEqual(Object.keys(smoke).sort(), ["findKey", "keyModifiers", "killSteps", "launchPlan", "primaryModifier", "resolveApp", "startTimeoutMs", "watchdogMs"]);
});

test("smoke.js is valid JavaScript (node --check), as the build reads it", () => {
  const r = spawnSync(process.execPath, ["--check", SMOKE], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

test("the page's Ctrl is Control (bit 2) everywhere but on a Mac, where it is Command (Meta, bit 4)", () => {
  for (const platform of ["win32", "linux"]) {
    assert.equal(smoke.primaryModifier(platform), 2, platform);
    assert.equal(smoke.keyModifiers({ ctrl: true }, platform), 2, platform);
  }
  assert.equal(smoke.primaryModifier("darwin"), 4);
  assert.equal(smoke.keyModifiers({ ctrl: true }, "darwin"), 4);
  for (const platform of ["win32", "linux", "darwin"]) {
    assert.equal(smoke.keyModifiers({}, platform), 0, "no modifier asked: none sent");
    assert.equal(smoke.keyModifiers(undefined, platform), 0);
    assert.equal(smoke.keyModifiers({ code: "Equal", vk: 187 }, platform), 0);
  }
});

test("the find bar is opened with Ctrl+F as before, and on a Mac with Cmd+G (Cmd+F is the menu's, and the protocol's keys skip the menu)", () => {
  for (const platform of ["win32", "linux"]) {
    assert.deepEqual(smoke.findKey(platform), { key: "f", label: "Ctrl+F", checkName: "Ctrl+F opens the find bar" }, platform);
  }
  assert.deepEqual(smoke.findKey("darwin"), { key: "g", label: "Cmd+G", checkName: "Cmd+G opens the find bar" });
});

test("the window may take 30 seconds to open, or SMOKE_START_MS (1 s to 10 min); the run's own limit grows with it", () => {
  assert.equal(smoke.startTimeoutMs({}), 30000);
  assert.equal(smoke.startTimeoutMs(undefined), 30000);
  assert.equal(smoke.startTimeoutMs({ SMOKE_START_MS: "90000" }), 90000);
  assert.equal(smoke.startTimeoutMs({ SMOKE_START_MS: "1500.9" }), 1500);
  for (const bad of ["", "abc", "0", "999", "600001", "-5", "NaN", "Infinity"]) assert.equal(smoke.startTimeoutMs({ SMOKE_START_MS: bad }), 30000, JSON.stringify(bad));
  assert.equal(smoke.watchdogMs(30000), 240000, "four minutes, as it was");
  assert.equal(smoke.watchdogMs(90000), 300000);
  assert.equal(smoke.watchdogMs(1000), 240000, "never less");
});

test("a built app is started alone; the source is started with the electron program and the folder; a Mac gets its own process group", () => {
  const base = { electron: "/x/electron", root: "/src", debugPort: 9222, env: { A: "1" } };
  const win = smoke.launchPlan(Object.assign({ platform: "win32" }, base));
  assert.deepEqual(win, { command: "/x/electron", args: ["/src", "--remote-debugging-port=9222"], options: { env: { A: "1" }, stdio: ["ignore", "ignore", "pipe"], windowsHide: false } },
    "Windows: exactly the call it always was");
  const linux = smoke.launchPlan(Object.assign({ platform: "linux" }, base));
  assert.deepEqual(linux, win);
  const mac = smoke.launchPlan(Object.assign({ platform: "darwin" }, base));
  assert.equal(mac.command, "/x/electron");
  assert.deepEqual(mac.args, ["/src", "--remote-debugging-port=9222", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"]);
  assert.equal(mac.options.detached, true, "so that the whole group can be signalled");
  const built = smoke.launchPlan(Object.assign({}, base, { platform: "darwin", appPath: "/Apps/Local LLM Chat.app/Contents/MacOS/Local LLM Chat" }));
  assert.equal(built.command, "/Apps/Local LLM Chat.app/Contents/MacOS/Local LLM Chat");
  assert.ok(!built.args.includes("/src"), "a built app is not given the source folder");
  assert.ok(built.args.includes("--remote-debugging-port=9222"));
  assert.deepEqual(smoke.launchPlan(Object.assign({}, base, { platform: "win32", appPath: "C:\\a\\app.exe" })).args, ["--remote-debugging-port=9222"]);
});

test("the app that the run started is ended as its system does it: taskkill, the process group with a grace time, or a kill", () => {
  assert.deepEqual(smoke.killSteps("win32", 4242), [{ op: "taskkill", pid: 4242 }]);
  assert.deepEqual(smoke.killSteps("linux", 4242), [{ op: "kill", pid: 4242, signal: "SIGKILL" }], "Linux: as it was");
  assert.deepEqual(smoke.killSteps("darwin", 4242), [
    { op: "kill", pid: -4242, signal: "SIGTERM", waitMs: 3000 },
    { op: "kill", pid: -4242, signal: "SIGKILL" },
  ], "a negative id is the whole group, with what the app started");
  assert.deepEqual(smoke.killSteps("darwin", 4242, true), [{ op: "kill", pid: -4242, signal: "SIGKILL" }], "at the time limit there is no waiting");
  assert.deepEqual(smoke.killSteps("win32", 4242, true), [{ op: "taskkill", pid: 4242 }]);
});

test("a path to the .app is resolved to the program inside; a path to the program is left as it is", () => {
  const made = (names) => ({ readdirSync: (dir) => { assert.equal(dir, path.join(path.resolve("/Apps/Local LLM Chat.app"), "Contents", "MacOS")); return names; } });
  const app = path.resolve("/Apps/Local LLM Chat.app");
  assert.equal(smoke.resolveApp("", made([])), "");
  assert.equal(smoke.resolveApp("/Apps/Local LLM Chat.app", made(["Other", "Local LLM Chat"])), path.join(app, "Contents", "MacOS", "Local LLM Chat"), "the one named like the app");
  assert.equal(smoke.resolveApp("/Apps/Local LLM Chat.app", made(["Only"])), path.join(app, "Contents", "MacOS", "Only"));
  assert.equal(smoke.resolveApp("/Apps/Local LLM Chat.app", made([])), app, "nothing inside: the path as given");
  assert.equal(smoke.resolveApp("/Apps/Local LLM Chat.app", { readdirSync() { throw new Error("no such folder"); } }), app);
  const program = "/Apps/Local LLM Chat.app/Contents/MacOS/Local LLM Chat";
  assert.equal(smoke.resolveApp(program, { readdirSync() { throw new Error("must not be read"); } }), path.resolve(program));
});
