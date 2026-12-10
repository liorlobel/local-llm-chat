"use strict";
// Small defects of the page's own modules that no other test file covers: the Models button
// (launchers-ui.js: loading counts as activity, a remote server is not let go, Esc closes the
// menu only, the button does not shrink away), and the Model settings boxes (sampling-ui.js).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { load } = require("./helpers/page");

const T = { timeout: 15000 };

const running = (extra) => Object.assign({ pid: 77, image: "llama-server.exe", health: "ready", models: ["qwen4.gguf"], id: "qwen4", name: "Qwen4-35B-A3B", ours: true }, extra);
const status = (over) => Object.assign({
  supported: true, launchers: [{ id: "qwen4", name: "Qwen4-35B-A3B" }, { id: "inkling", name: "Inkling-2-Mini" }],
  port: 8080, warnings: [], error: "", phase: "idle", id: "", message: "", running: running(),
}, over);
const ready = (extra) => Object.assign({ phase: "ready", id: "qwen4", name: "Qwen4-35B-A3B", message: "Qwen4-35B-A3B is ready", port: 8080 }, extra);

const field = (h, id) => h.doc.getElementById(id);
async function change(h, id, value) {
  const f = field(h, id);
  f.value = value;
  (f.listeners && f.listeners.change ? f.listeners.change : []).forEach((fn) => fn({ target: f }));
  await h.settle();
}
const openSettings = async (h) => { h.doc.getElementById("settingsBtn").click(); await h.settle(); };
const sampling = (h) => JSON.parse(h.run("JSON.stringify(settings.sampling || {})"));
// The page's clock, moved on by hand: `skew` milliseconds ahead of the real one.
const clock = (h) => h.run("(() => { const real = Date.now; window.skew = 0; Date.now = () => real() + window.skew; })()");
const later = (h, ms) => h.run("window.skew += " + ms);

// ---------------- loading a model is activity ----------------

test("a model that has just been loaded is not idle, after however long nothing was chatted", T, async () => {
  const h = await load({ launchers: { status: status() } });
  await h.settle();
  clock(h);
  h.run("settings.idleUnloadMin = 30");
  later(h, 2 * 3600 * 1000); // two hours with nothing loaded and nobody chatting
  h.cbs.launcherState(ready());
  await h.settle();
  await h.sleep(20);
  later(h, 15000); // the next tick of the 30-second timer
  assert.equal(await h.run("idleCheck()"), false, "it was loaded a moment ago");
  assert.deepEqual(h.log.launcherStops, []);
  later(h, 31 * 60000);
  assert.equal(await h.run("idleCheck()"), true, "after the minutes set, from the load");
  assert.deepEqual(h.log.launcherStops, [{ auto: true }]);
});

test("'Load X again' after a long rest starts the idle time from the click", T, async () => {
  const h = await load({ launchers: { status: status({ running: null }) } });
  clock(h);
  h.run("settings.idleUnloadMin = 30; settings.lastUnloaded = { id: 'qwen4', name: 'Qwen4-35B-A3B' }");
  later(h, 3 * 3600 * 1000);
  h.doc.getElementById("loadBtn").click();
  await h.settle();
  await h.sleep(20);
  h.doc.getElementById("loadMenu").querySelectorAll(".lm-row")[0].click();
  await h.settle();
  await h.sleep(20);
  assert.deepEqual(h.log.launcherStarts, ["qwen4"]);
  assert.ok(h.run("Date.now() - window.chatActivityAt") < 5000, "a launcher that was started counts as activity");
});

// ---------------- a remote server on the launcher's port ----------------

test("a failed or unloaded launch does not disconnect a server on another computer with the same port", T, async () => {
  const remote = { baseUrl: "http://192.168.1.20:8080", backend: "openai", models: ["m1"] };
  for (const phase of ["failed", "unloaded"]) {
    const h = await load({ server: remote, launchers: { status: status({ running: null }) } });
    await h.settle();
    h.run("window.api.probe = async () => null"); // nothing on this computer's port
    h.cbs.launcherState({ phase, id: "inkling", name: "Inkling-2-Mini", message: "Not loaded", port: 8080 });
    await h.settle();
    await h.sleep(20);
    assert.equal(h.run("server && server.baseUrl"), remote.baseUrl, phase);
    assert.equal(field(h, "statusText").textContent, "192.168.1.20:8080", phase);
  }
});

test("a failed launch still lets go of a server on this computer that is gone", T, async () => {
  for (const baseUrl of ["http://127.0.0.1:8080", "http://localhost:8080", "http://[::1]:8080"]) {
    const h = await load({ server: { baseUrl, backend: "openai", models: ["m1"] }, launchers: { status: status({ running: null }) } });
    await h.settle();
    h.run("window.api.probe = async () => null");
    h.cbs.launcherState({ phase: "failed", id: "inkling", name: "Inkling-2-Mini", message: "Not loaded", port: 8080 });
    await h.settle();
    await h.sleep(20);
    assert.equal(h.run("server"), null, baseUrl);
    assert.equal(field(h, "statusText").textContent, "No server");
  }
});

// ---------------- Esc ----------------

test("Esc that closes the Models menu does not also stop the reply that is being written", T, async () => {
  const h = await load({ launchers: { status: status() } });
  await h.settle();
  await h.send("write a long story");
  assert.equal(h.generating(), true);
  const menu = field(h, "loadMenu");
  field(h, "loadBtn").click();
  await h.settle();
  await h.sleep(20);
  assert.equal(menu.classList.contains("hidden"), false, "the menu is open");
  await h.escape();
  assert.equal(menu.classList.contains("hidden"), true, "Esc closed it");
  assert.deepEqual(h.log.stopChat, [], "and that was all");
  assert.equal(h.generating(), true);
  await h.escape();
  assert.equal(h.log.stopChat.length, 1, "with no menu open, Esc stops the reply as before");
});

// ---------------- the button and the note in the top bar ----------------

test("the Models button and its note keep a readable width when the top bar is crowded", T, () => {
  const css = fs.readFileSync(path.join(__dirname, "..", "launchers.css"), "utf8");
  const rule = (sel) => {
    const m = new RegExp("(?:^|\\n)" + sel.replace(/[#.]/g, "\\$&") + "\\s*\\{([^}]*)\\}").exec(css);
    assert.ok(m, sel + " has a rule");
    return m[1];
  };
  // overflow: hidden gives a flex item a minimum width of 0, so it must say it does not shrink
  assert.match(rule("#loadBtn"), /flex-shrink:\s*0/);
  // the note has a row of its own (the whole width, after the controls), not what is left of one
  assert.match(rule("#loadNote"), /flex:\s*1 0 100%/);
  assert.match(rule("#loadNote"), /order:\s*\d+/);
  // and the bar wraps before it squeezes anything out
  assert.match(rule("#topbar"), /flex-wrap:\s*wrap/);
});

// ---------------- Settings > Model settings ----------------

test("model settings follow the model picked when a load finishes while Settings is open", T, async () => {
  const server = { baseUrl: "http://127.0.0.1:8080", backend: "openai", models: ["m1"] };
  const h = await load({ server, launchers: { status: status() } });
  await h.settle();
  await openSettings(h);
  await change(h, "smp_top_p", "0.5");
  await change(h, "smp_top_k", "20");
  assert.match(field(h, "smpText").textContent, /For m1/);

  server.models = ["m2"]; // the load that finishes offers another model
  h.cbs.launcherState(ready());
  await h.settle();
  await h.sleep(20);
  assert.equal(h.run("model"), "m2");
  assert.match(field(h, "smpText").textContent, /For m2/, "the label follows");
  assert.equal(field(h, "smp_top_p").value, "", "and the boxes show the model's own values");
  await change(h, "smp_min_p", "0.1");
  assert.deepEqual(sampling(h), { m1: { top_p: 0.5, top_k: 20 }, m2: { min_p: 0.1 } }, "the values of m1 are not copied to m2");
});

test("an edit goes to the model that the boxes are labelled with, even if the picked model changed unseen", T, async () => {
  const h = await load({ server: { baseUrl: "http://127.0.0.1:8080", backend: "openai", models: ["m1", "m2"] } });
  await openSettings(h);
  await change(h, "smp_top_p", "0.5");
  h.run("model = 'm2'"); // changed with no word to the boxes
  await change(h, "smp_min_p", "0.1");
  assert.deepEqual(sampling(h), { m1: { top_p: 0.5, min_p: 0.1 } });
  assert.match(field(h, "smpText").textContent, /For m2/, "and after the edit the boxes follow the picked model");
  assert.equal(field(h, "smp_top_p").value, "");
});

// ---------------- a model started outside the app is not idle on arrival (F009) ----------------

test("a model started from outside the app (the tray, a script) counts as activity from the moment it is seen", T, async () => {
  let outside = null; // what the main process reports as running
  const h = await load({ launchers: { status: () => status({ running: outside }) } });
  await h.settle();
  clock(h);
  h.run("settings.idleUnloadMin = 30");
  later(h, 45 * 60000); // nothing loaded, and nobody chatting, for 45 minutes
  assert.equal(await h.run("idleCheck()"), false, "nothing is loaded");
  outside = running({ pid: 4242 }); // started from the tray: this app was not asked
  assert.equal(await h.run("idleCheck()"), false, "it came up after the last status: it is not idle at once");
  assert.deepEqual(h.log.launcherStops, []);
  later(h, 29 * 60000);
  assert.equal(await h.run("idleCheck()"), false, "29 minutes after it was seen");
  later(h, 2 * 60000);
  assert.equal(await h.run("idleCheck()"), true, "31 minutes after it was seen, nobody has chatted");
  assert.deepEqual(h.log.launcherStops, [{ auto: true }]);
});

test("a model that was already running when the app started, and one that was restarted outside it", T, async () => {
  // Running at the start (seen by the first status): idle time counts from the start, as before.
  const was = await load({ launchers: { status: status() } });
  await was.settle();
  clock(was);
  was.run("settings.idleUnloadMin = 30");
  later(was, 31 * 60000);
  assert.equal(await was.run("idleCheck()"), true, "it was there from the start");

  // A restart outside the app is another process: it counts as activity again.
  let pid = 77;
  const h = await load({ launchers: { status: () => status({ running: running({ pid }) }) } });
  await h.settle();
  clock(h);
  h.run("settings.idleUnloadMin = 30");
  later(h, 40 * 60000);
  pid = 78;
  assert.equal(await h.run("idleCheck()"), false, "a new process");
  assert.deepEqual(h.log.launcherStops, []);
});

// ---------------- a name that starts with 127. is not this computer (F019) ----------------

test("a failed launch does not let go of a server on a name that merely starts with 127., and does of one on 127.x.y.z", T, async () => {
  const gone = async (baseUrl) => {
    const h = await load({ server: { baseUrl, backend: "openai", models: ["m1"] }, launchers: { status: status({ running: null }) } });
    await h.settle();
    h.run("window.api.probe = async () => null");
    h.cbs.launcherState({ phase: "failed", id: "inkling", name: "Inkling-2-Mini", message: "Not loaded", port: 8080 });
    await h.settle();
    await h.sleep(20);
    return h.run("server") === null;
  };
  assert.equal(await gone("http://127.example.com:8080"), false, "a DNS name is another computer");
  assert.equal(await gone("http://127.0.0.1:8080"), true);
  assert.equal(await gone("http://127.0.0.5:8080"), true, "the whole 127.x.y.z range is this computer");
});

// ---------------- the Esc of an input method does not close the Models menu ----------------

test("Esc that an input method handles leaves the Models menu open and the reply running", T, async () => {
  const h = await load({ launchers: { status: status() } });
  await h.settle();
  await h.send("write a long story");
  const menu = field(h, "loadMenu");
  field(h, "loadBtn").click();
  await h.settle();
  await h.sleep(20);
  assert.equal(menu.classList.contains("hidden"), false);
  await h.escape(undefined, { isComposing: true });
  await h.escape(undefined, { keyCode: 229 });
  assert.equal(menu.classList.contains("hidden"), false, "still open");
  assert.deepEqual(h.log.stopChat, []);
  await h.escape();
  assert.equal(menu.classList.contains("hidden"), true, "a plain Esc closes it");
});
