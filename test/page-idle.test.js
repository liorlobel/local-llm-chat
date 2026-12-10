"use strict";
// Models button, idle unload and "Free the GPU" (launchers-ui.js): after the minutes set in
// Settings without chatting, the loaded model is unloaded by itself; either kind of unload is
// remembered, and the menu offers that model first, to load it again with one click.

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers/page");

const T = { timeout: 15000 };

const running = (extra) => Object.assign({ pid: 77, image: "llama-server.exe", health: "ready", models: ["qwen4.gguf"], id: "qwen4", name: "Qwen4-35B-A3B", ours: true }, extra);
const status = (over) => Object.assign({
  supported: true, launchers: [{ id: "qwen4", name: "Qwen4-35B-A3B" }, { id: "inkling", name: "Inkling-2-Mini" }],
  port: 8080, warnings: [], error: "", phase: "idle", id: "", message: "", running: running(),
}, over);

const settingsOf = (h) => JSON.parse(h.run("JSON.stringify(settings)"));
const rows = (h) => h.doc.getElementById("loadMenu").querySelectorAll(".lm-row").map((b) => b.querySelector("span").textContent);
async function openMenu(h) {
  h.doc.getElementById("loadBtn").click();
  await h.settle();
  await h.sleep(20);
}

test("idle unload: nothing happens with the setting at 0, or before the minutes are up", T, async () => {
  const h = await load({ launchers: { status: status() } });
  await h.settle();
  assert.equal(await h.run("idleCheck(Date.now() + 3 * 3600 * 1000)"), false, "0 = never");
  h.run("settings.idleUnloadMin = 10");
  assert.equal(await h.run("idleCheck(Date.now() + 9 * 60000)"), false, "not yet");
  assert.deepEqual(h.log.launcherStops, []);
});

test("idle unload: after the minutes, an automatic unload is asked for, and the model is remembered", T, async () => {
  const h = await load({ launchers: { status: status() } });
  await h.settle();
  h.run("settings.idleUnloadMin = 10");
  assert.equal(await h.run("idleCheck(Date.now() + 11 * 60000)"), true);
  assert.deepEqual(h.log.launcherStops, [{ auto: true }]);
  assert.deepEqual(settingsOf(h).lastUnloaded, { id: "qwen4", name: "Qwen4-35B-A3B" });
});

test("a chat restarts the clock: the last reply counts as activity", T, async () => {
  const h = await load({ launchers: { status: status() } });
  await h.settle();
  h.run("settings.idleUnloadMin = 10");
  await h.send("hello");
  await h.done();
  const at = h.run("window.chatActivityAt");
  assert.ok(at > 0);
  assert.equal(await h.run("idleCheck(" + (at + 5 * 60000) + ")"), false, "5 minutes after the reply");
  assert.equal(await h.run("idleCheck(" + (at + 11 * 60000) + ")"), true);
});

test("no unload while a reply is being written, when nothing is loaded, for a server that is not ours, or during a load", T, async () => {
  let h = await load({ launchers: { status: status() } });
  await h.settle();
  h.run("settings.idleUnloadMin = 1");
  await h.send("write a lot");
  assert.equal(await h.run("idleCheck(Date.now() + 99 * 60000)"), false, "generating");
  assert.deepEqual(h.log.launcherStops, []);

  for (const over of [{ running: null }, { running: running({ ours: false }) }, { phase: "starting", message: "Starting..." }]) {
    h = await load({ launchers: { status: status(over) } });
    await h.settle();
    h.run("settings.idleUnloadMin = 1");
    assert.equal(await h.run("idleCheck(Date.now() + 99 * 60000)"), false, JSON.stringify(over).slice(0, 40));
    assert.deepEqual(h.log.launcherStops, []);
  }
});

test("a refused or failed automatic unload remembers nothing", T, async () => {
  const h = await load({ launchers: { status: status(), stopResult: { ok: false, error: "A reply is still being written." } } });
  await h.settle();
  h.run("settings.idleUnloadMin = 1");
  assert.equal(await h.run("idleCheck(Date.now() + 5 * 60000)"), false);
  assert.equal(settingsOf(h).lastUnloaded, undefined);
});

test("the setting is a box in Settings > Local models, kept as a whole number of minutes", T, async () => {
  const h = await load({ launchers: { status: status() } });
  const box = h.doc.getElementById("idleMin");
  assert.equal(box.value, "0");
  box.value = "25.7";
  (box.listeners && box.listeners.change || []).forEach((fn) => fn({ target: box }));
  if (typeof box.dispatchEvent === "function") box.dispatchEvent({ type: "change", target: box });
  assert.equal(settingsOf(h).idleUnloadMin, 25);
  assert.equal(box.value, "25");
  box.value = "-3";
  if (typeof box.dispatchEvent === "function") box.dispatchEvent({ type: "change", target: box });
  assert.equal(settingsOf(h).idleUnloadMin, 0);
  // The text under the box says what counts as activity: a chat here, a load here, and a model that appears from outside.
  const text = box.parentNode.innerHTML;
  assert.match(text, /from another program does not count as activity/);
  assert.match(text, /a model started outside this app \(by the tray or a script\) counts from the moment it appears/);
});

test("the menu says 'Free the GPU' for the loaded model, and after unloading offers it back first", T, async () => {
  const h = await load({ launchers: { status: status() } });
  await h.settle();
  await openMenu(h);
  assert.ok(rows(h).includes("Free the GPU: unload Qwen4-35B-A3B"), rows(h).join(" | "));
  assert.ok(!rows(h).some((r) => /again/.test(r)));
  const free = h.doc.getElementById("loadMenu").querySelectorAll(".lm-row").find((b) => /Free the GPU/.test(b.textContent));
  free.click();
  await h.settle();
  await h.sleep(20);
  assert.deepEqual(h.log.launcherStops, [null], "a manual unload sends no options, so the main process asks first");
  assert.deepEqual(settingsOf(h).lastUnloaded, { id: "qwen4", name: "Qwen4-35B-A3B" });
});

test("with nothing loaded, the menu offers the model that was unloaded last, and loading it clears nothing but starts it", T, async () => {
  const h = await load({ launchers: { status: status({ running: null }) } });
  h.run("settings.lastUnloaded = { id: 'inkling', name: 'Inkling-2-Mini' }");
  await h.settle();
  await openMenu(h);
  assert.equal(rows(h)[0], "Load Inkling-2-Mini again");
  h.doc.getElementById("loadMenu").querySelectorAll(".lm-row")[0].click();
  await h.settle();
  assert.deepEqual(h.log.launcherStarts, ["inkling"]);
});

test("a remembered model that is no longer in launchers.json is not offered, nor while something is loaded", T, async () => {
  let h = await load({ launchers: { status: status({ running: null }) } });
  h.run("settings.lastUnloaded = { id: 'gone', name: 'Gone' }");
  await openMenu(h);
  assert.ok(!rows(h).some((r) => /again/.test(r)));
  h = await load({ launchers: { status: status() } });
  h.run("settings.lastUnloaded = { id: 'inkling', name: 'Inkling-2-Mini' }");
  await openMenu(h);
  assert.ok(!rows(h).some((r) => /again/.test(r)), "something is loaded");
});
