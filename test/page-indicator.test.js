"use strict";
// Settings > Local models > Status icon in the system tray (indicator-ui.js).

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers/page");

const T = { timeout: 15000 };
const snap = (over) => Object.assign({
  settings: { tray: true, keepRunning: false, gpuRouting: false, gpuIdle: "Nvidia", vramWarnMiB: 400, notices: true, hintShown: false },
  supported: true, shown: true, blockedBy: "", hasLaunchers: true, state: "ready", text: "ready", loginItem: false, packaged: true,
}, over || {});

const field = (h, id) => h.doc.getElementById(id);
async function fire(h, id, type, set) {
  const f = field(h, id);
  Object.assign(f, set);
  (f.listeners[type] || []).forEach((fn) => fn({ target: f }));
  await h.settle();
}

test("without the tray indicator in the app nothing is added to Settings", T, async () => {
  const h = await load({});
  assert.equal(field(h, "indicatorSection"), null);
});

test("the options show what the main process reports", T, async () => {
  const h = await load({ indicator: snap({ settings: { tray: true, keepRunning: true, gpuRouting: true, gpuIdle: "Auto", vramWarnMiB: 650, notices: false, hintShown: true }, loginItem: true }) });
  assert.ok(field(h, "indicatorSection"));
  assert.equal(field(h, "indTray").checked, true);
  assert.equal(field(h, "indKeep").checked, true);
  assert.equal(field(h, "indNotices").checked, false);
  assert.equal(field(h, "indGpu").checked, true);
  assert.equal(field(h, "indIdle").value, "Auto");
  assert.equal(field(h, "indIdle").disabled, false);
  assert.equal(field(h, "indVram").value, "650");
  assert.equal(field(h, "indLogin").checked, true);
  assert.match(field(h, "indStatus").textContent, /The icon is shown\. The model server is ready\./);
});

test("graphics routing is off by default and its idle choice waits for it", T, async () => {
  const h = await load({ indicator: snap() });
  assert.equal(field(h, "indGpu").checked, false);
  assert.equal(field(h, "indIdle").disabled, true);
  assert.equal(field(h, "indLogin").checked, false, "start with Windows is off until the user ticks it");
});

test("each option sends just its own change", T, async () => {
  const h = await load({ indicator: snap() });
  await fire(h, "indKeep", "change", { checked: true });
  await fire(h, "indGpu", "change", { checked: true });
  await fire(h, "indIdle", "change", { value: "Auto" });
  await fire(h, "indNotices", "change", { checked: false });
  await fire(h, "indTray", "change", { checked: false });
  await fire(h, "indVram", "change", { value: "1200" });
  assert.deepEqual(h.log.indicatorSets, [
    { keepRunning: true }, { gpuRouting: true }, { gpuIdle: "Auto" }, { notices: false }, { tray: false }, { vramWarnMiB: 1200 },
  ]);
  // what the main process answered is what the boxes show now
  assert.equal(field(h, "indKeep").checked, true);
  assert.equal(field(h, "indIdle").disabled, false);
  assert.equal(field(h, "indKeep").disabled, true, "no icon: nothing to keep running in");
});

test("the warning level: junk or negative means off, huge is capped", T, async () => {
  const h = await load({ indicator: snap() });
  await fire(h, "indVram", "change", { value: "abc" });
  await fire(h, "indVram", "change", { value: "-40" });
  await fire(h, "indVram", "change", { value: "99999999" });
  assert.deepEqual(h.log.indicatorSets.map((s) => s.vramWarnMiB), [0, 0, 100000]);
});

test("Start with Windows goes through its own call, and is greyed out in a copy that is not installed", T, async () => {
  const h = await load({ indicator: snap() });
  await fire(h, "indLogin", "change", { checked: true });
  assert.deepEqual(h.log.indicatorLogins, [true]);
  assert.equal(field(h, "indLogin").checked, true);
  await fire(h, "indLogin", "change", { checked: false });
  assert.deepEqual(h.log.indicatorLogins, [true, false]);
  const src = await load({ indicator: snap({ packaged: false }) });
  assert.equal(field(src, "indLogin").disabled, true);
});

test("the status line says why there is no icon", T, async () => {
  const text = async (over) => { const h = await load({ indicator: snap(over) }); return field(h, "indStatus").textContent; };
  assert.match(await text({ supported: false, shown: false }), /for Windows/);
  assert.match(await text({ shown: false, settings: { tray: false, keepRunning: false, gpuRouting: false, gpuIdle: "Nvidia", vramWarnMiB: 400, notices: true } }), /icon is off/);
  assert.match(await text({ shown: false, blockedBy: "LLM Tray.exe" }), /separate LLM Tray program is running/);
  assert.match(await text({ shown: false, hasLaunchers: false }), /No model is listed in launchers\.json/);
  assert.match(await text({ shown: true, state: "stopped", text: "stopped" }), /server is stopped/);
});

test("the section is read again each time Settings opens", T, async () => {
  const shared = snap({ shown: false, blockedBy: "LLM Tray.exe" });
  const h = await load({ indicator: shared });
  assert.match(field(h, "indStatus").textContent, /separate LLM Tray program/);
  shared.blockedBy = "";
  shared.shown = true;
  h.doc.getElementById("settingsBtn").click();
  await h.settle();
  assert.match(field(h, "indStatus").textContent, /icon is shown/);
});
