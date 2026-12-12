"use strict";
// The page side of the status icon and the models on a Mac: Settings > Local models > Status icon
// (indicator-ui.js) and the words of the Models menu and of Settings > Local models (launchers-ui.js).
// The Mac is known two ways: from the snapshot or status the main process answers with (platform:
// "darwin"), or from window.Platform, which a test loads into the page and sets after the page has
// run. Every Windows text is pinned too. The page is the one test/helpers/page.js builds; index.html
// is not read here.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { load } = require("./helpers/page");

const T = { timeout: 15000 };
const PLATFORM_SRC = fs.readFileSync(path.join(__dirname, "..", "platform.js"), "utf8");
const installPlatform = (h, name) => { h.run(PLATFORM_SRC); h.run("window.Platform.set(" + JSON.stringify(name) + ")"); };

const snap = (over) => Object.assign({
  settings: { tray: true, keepRunning: false, gpuRouting: false, gpuIdle: "Nvidia", vramWarnMiB: 400, notices: true, hintShown: false },
  supported: true, shown: true, blockedBy: "", hasLaunchers: true, state: "ready", text: "ready", loginItem: false, packaged: true,
}, over || {});
const field = (h, id) => h.doc.getElementById(id);
const section = (h) => field(h, "indicatorSection");
const hidden = (h, id) => field(h, id).classList.contains("hidden");
const gpuRows = (h) => section(h).querySelectorAll('[data-os="win32"]');
const words = (h) => {
  const out = {};
  for (const el of section(h).querySelectorAll("[data-os-text]")) out[el.getAttribute("data-os-text")] = el.textContent;
  return out;
};
async function fire(h, id, type, set) {
  const f = field(h, id);
  Object.assign(f, set);
  (f.listeners[type] || []).forEach((fn) => fn({ target: f }));
  await h.settle();
}

const WINDOWS_WORDS = [
  "Status icon in the system tray", "Show the status icon in the system tray", "Keep running in the tray when the window is closed",
  "Start with Windows, hidden in the tray (installed app only)", "Show desktop notices (model loaded, server stopped, memory warning)",
  "The icon: grey ring = stopped, amber = loading, green = ready (a white dot while it answers), red = something else uses the port.",
];

// ---------- Settings > Local models > Status icon ----------

test("win32 pins: the section is what it was, however Windows is named", T, async () => {
  for (const how of ["no platform", "snapshot win32", "Platform win32"]) {
    const h = await load({ indicator: snap(how === "snapshot win32" ? { platform: "win32", gpuSupported: true } : {}) });
    if (how === "Platform win32") { installPlatform(h, "win32"); await h.run("window.Indicator.refresh()"); await h.settle(); }
    const html = section(h).innerHTML;
    for (const w of WINDOWS_WORDS) assert.ok(html.includes(w), how + ": " + w);
    assert.equal(gpuRows(h).length, 5, "the graphics rows and the keep-running row are marked");
    assert.ok(gpuRows(h).every((el) => !el.classList.contains("hidden")), how + ": and shown");
    assert.equal(hidden(h, "indLoginNote"), true);
    assert.equal(hidden(h, "indLast"), true);
    assert.equal(field(h, "indStatus").textContent, "The icon is shown. The model server is ready.");
    // What the page would show were it not for the platform is untouched: the words are only swapped on a Mac.
    assert.deepEqual(Object.values(words(h)).filter(Boolean), [], how + ": no word was replaced");
  }
});

test("win32 pins: the unsupported text, the login row and the graphics boxes are the Windows ones", T, async () => {
  const off = await load({ indicator: snap({ supported: false, shown: false }) });
  assert.equal(field(off, "indStatus").textContent, "The icon is for Windows.");
  assert.equal(field(off, "indGpu").disabled, true);
  // A message that only a Mac's main process sends is not shown on Windows.
  const h = await load({ indicator: snap({ loginMessage: "Approve it", lastNotice: "A: b", loginItemStatus: "requires-approval" }) });
  assert.equal(hidden(h, "indLoginNote"), true);
  assert.equal(hidden(h, "indLast"), true);
  assert.equal(field(h, "indLogin").disabled, false);
  await fire(h, "indGpu", "change", { checked: true });
  assert.deepEqual(h.log.indicatorSets, [{ gpuRouting: true }]);
});

test("on a Mac the snapshot's platform changes the words and hides the graphics rows", T, async () => {
  const h = await load({ indicator: snap({ platform: "darwin", gpuSupported: false }) });
  assert.equal(gpuRows(h).length, 5);
  assert.ok(gpuRows(h).every((el) => el.classList.contains("hidden")), "the NVIDIA rows and the keep-running row are not shown");
  // Closing the window always hides it on a Mac: the Windows choice of keeping the app in the tray has no use there,
  // and its row is the fifth marked one (the page builds the rows by innerHTML, which this fake page cannot read back).
  assert.deepEqual(words(h), {
    title: "Status icon in the menu bar",
    tray: "Show the status icon in the menu bar",
    login: "Open at login (installed app only)",
    notices: "Show desktop notices (model loaded, server stopped)",
    legend: words(h).legend,
  });
  assert.match(words(h).legend, /a ring = stopped.*half-filled ring = loading.*green disc = ready.*white dot.*red triangle/);
  assert.match(words(h).legend, /signed app/);
  assert.doesNotMatch(Object.values(words(h)).join(" "), /GPU|NVIDIA|system tray|Windows|memory warning/);
  assert.equal(field(h, "indStatus").textContent, "The icon is shown. The model server is ready.");
  // The boxes still carry what the main process reports.
  assert.equal(field(h, "indTray").checked, true);
  assert.equal(field(h, "indLogin").disabled, false);
});

test("on a Mac named by window.Platform after the page has run, the next refresh follows", T, async () => {
  const h = await load({ indicator: snap() });
  assert.ok(gpuRows(h).every((el) => !el.classList.contains("hidden")));
  installPlatform(h, "darwin");
  await h.run("window.Indicator.refresh()");
  await h.settle();
  assert.ok(gpuRows(h).every((el) => el.classList.contains("hidden")));
  assert.equal(words(h).title, "Status icon in the menu bar");
  installPlatform(h, "darwin");
  await h.run("window.Indicator.refresh()");
  assert.equal(words(h).tray, "Show the status icon in the menu bar", "the same again: nothing doubles");
});

test("the unsupported text on a Mac does not say Windows", T, async () => {
  const h = await load({ indicator: snap({ platform: "darwin", supported: false, shown: false }) });
  assert.equal(field(h, "indStatus").textContent, "The status icon is not available on this system.");
});

test("a Mac says when the login item waits for the user, and what the last notice was", T, async () => {
  const waiting = await load({ indicator: snap({ platform: "darwin", loginItemStatus: "requires-approval", lastNotice: "The server did not start: boom" }) });
  assert.equal(hidden(waiting, "indLoginNote"), false);
  assert.equal(field(waiting, "indLoginNote").textContent, "Approve it in System Settings > General > Login Items.");
  assert.equal(hidden(waiting, "indLast"), false);
  assert.equal(field(waiting, "indLast").textContent, "Last notice: The server did not start: boom");

  // The main process's own sentence (loginMessage) is shown in preference.
  const said = await load({ indicator: snap({ platform: "darwin", loginItemStatus: "requires-approval", loginMessage: "Move the app to Applications first." }) });
  assert.equal(field(said, "indLoginNote").textContent, "Move the app to Applications first.");

  const quiet = await load({ indicator: snap({ platform: "darwin", loginItemStatus: "enabled", lastNotice: "" }) });
  assert.equal(hidden(quiet, "indLoginNote"), true);
  assert.equal(hidden(quiet, "indLast"), true);
  assert.equal(field(quiet, "indLast").textContent, "");

  // The sentence goes away when the system no longer waits for the user.
  const state = snap({ platform: "darwin", loginItemStatus: "requires-approval" });
  const h = await load({ indicator: state });
  assert.equal(hidden(h, "indLoginNote"), false);
  state.loginItemStatus = "enabled";
  await h.run("window.Indicator.refresh()");
  await h.settle();
  assert.equal(hidden(h, "indLoginNote"), true);
  assert.equal(field(h, "indLoginNote").textContent, "");
});

test("on a Mac the options send the same changes as ever", T, async () => {
  const h = await load({ indicator: snap({ platform: "darwin" }) });
  await fire(h, "indNotices", "change", { checked: false });
  await fire(h, "indTray", "change", { checked: false });
  assert.deepEqual(h.log.indicatorSets, [{ notices: false }, { tray: false }]);
  assert.equal(field(h, "indStatus").textContent, "The icon is off.");
});

// ---------- the Models menu and Settings > Local models ----------

const running = { pid: 77, image: "/opt/homebrew/bin/llama-server", health: "ready", models: ["qwen4.gguf"], id: "qwen4", name: "Qwen4-35B-A3B", ours: true };
const status = (over) => Object.assign({
  supported: true, launchers: [{ id: "qwen4", name: "Qwen4-35B-A3B" }], port: 8080, warnings: [], error: "", phase: "idle", id: "", message: "", running,
}, over || {});
async function menu(h) {
  field(h, "loadBtn").click();
  await h.settle();
  await h.sleep(20);
  return field(h, "loadMenu").querySelectorAll(".lm-row");
}
const free = (rows) => rows.find((b) => /^Free /.test(b.textContent));
const WIN_INTRO = "The Models button in the top bar loads, switches and unloads a model by running the launcher scripts listed in launchers.json.";

test("win32 pins: the menu says Free the GPU, and Settings > Local models keeps its text", T, async () => {
  for (const how of ["no platform", "status win32", "Platform win32"]) {
    const h = await load({ launchers: { status: status(how === "status win32" ? { platform: "win32" } : {}) } });
    if (how === "Platform win32") installPlatform(h, "win32");
    const row = free(await menu(h));
    assert.ok(row, how);
    assert.equal(row.querySelector("span").textContent, "Free the GPU: unload Qwen4-35B-A3B", how);
    assert.equal(row.title, "Takes the model off the graphics card, for a game for example. It comes back from this menu with one click.", how);
    const section = field(h, "launchIntro").parentNode.innerHTML;
    assert.ok(section.includes(WIN_INTRO), how);
    assert.ok(section.includes("Frees the graphics card by itself, for a game for example."), how);
  }
});

test("on a Mac the menu says memory, in both ways of knowing it is a Mac", T, async () => {
  const bySnapshot = await load({ launchers: { status: status({ platform: "darwin" }) } });
  const a = free(await menu(bySnapshot));
  assert.equal(a.querySelector("span").textContent, "Free the memory: unload Qwen4-35B-A3B");
  assert.equal(a.title, "Takes the model out of memory, for another app for example. It comes back from this menu with one click.");

  const byPlatform = await load({ launchers: { status: status() } });
  installPlatform(byPlatform, "darwin");
  const b = free(await menu(byPlatform));
  assert.equal(b.querySelector("span").textContent, "Free the memory: unload Qwen4-35B-A3B");
});

test("on a Mac Settings > Local models names the kinds of launcher and says memory", T, async () => {
  const h = await load({ launchers: { status: status({ platform: "darwin" }) } });
  const intro = field(h, "launchIntro");
  const idle = field(h, "launchIdle");
  assert.match(intro.textContent, /\.sh, \.zsh or \.command/);
  assert.match(intro.textContent, /PowerShell 7/);
  assert.match(intro.textContent, /chmod \+x/);
  assert.match(intro.textContent, /~\/ means your home folder/);
  assert.match(intro.textContent, /^The Models button in the top bar loads, switches and unloads a model by running the launcher scripts listed in launchers\.json\./);
  assert.match(idle.textContent, /^Frees the memory by itself/);
  assert.doesNotMatch(idle.textContent, /graphics card|the tray/);
  // A page whose platform is set later is repainted by the next status.
  const later = await load({ launchers: { status: status() } });
  installPlatform(later, "darwin");
  await later.run("window.Launchers.list()");
  await later.settle();
  assert.match(field(later, "launchIntro").textContent, /\.sh, \.zsh or \.command/);
});
