"use strict";
// What a Mac changes in three small modules, and what it must not change anywhere else: the global key
// combination (hotkey.js: Command and Option, the combinations macOS keeps for itself, a hotkey.json that was
// set on another system), the text size keys (zoom.js) and the slow-reply advice (speed.js). The platform is
// passed to each, or set for the call, so these run the same on a Windows, a Linux or a Mac host.

const test = require("node:test");
const assert = require("node:assert/strict");
const hotkey = require("../hotkey");
const zoom = require("../zoom");
const Speed = require("../speed");

const { cleanAccelerator, createHotkey } = hotkey;

// Makes the process another system for one callback, and puts the real one back.
function asPlatform(name, fn) {
  const real = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: name, configurable: true });
  try { return fn(); } finally { Object.defineProperty(process, "platform", real); }
}

// ---------- hotkey: the combination ----------

test("macOS: combinations that are taken, written the way Electron wants them", () => {
  const good = [
    ["Command+Shift+K", "Shift+Super+K"],
    ["cmd+option+k", "Alt+Super+K"],
    ["ctrl+shift+a", "Ctrl+Shift+A"],
    ["Ctrl+Alt+Space", "Ctrl+Alt+Space"],
    ["Super+Shift+F5", "Shift+Super+F5"],
    ["control+command+j", "Ctrl+Super+J"],
    ["  Cmd + Shift + L  ", "Shift+Super+L"],
    ["Ctrl+Shift+;", "Ctrl+Shift+;"],
    ["Cmd+Ctrl+Left", "Ctrl+Super+Left"],
    ["Command+Alt+PageUp", "Alt+Super+PageUp"],
  ];
  for (const [raw, clean] of good) assert.equal(cleanAccelerator(raw, "darwin"), clean, raw);
});

test("macOS: none, and what is not a combination that can be held", () => {
  assert.equal(cleanAccelerator("", "darwin"), "");
  assert.equal(cleanAccelerator("   ", "darwin"), "");
  const bad = [
    "Command+K", "Cmd+L", "Ctrl+K", "Super+F5",     // one modifier takes a key such as Command+C from every other program
    "Alt+K", "Shift+K", "Option+Shift+K",           // Option and Shift alone are not passed to an app by macOS 15
    "Alt+Shift+Space", "Alt+Shift+F5",
    "K", "F5", "Command+Shift", "Ctrl+Alt", "Shift+Super",
    "Ctrl+Ctrl+K", "Cmd+Command+K", "Ctrl+Foo+K", "Ctrl+Shift+Esc", "Command+Option+Esc",
    "+K", "Ctrl++", "Ctrl+Shift+", "Ctrl+Shift+KK",
  ];
  for (const raw of bad) assert.equal(cleanAccelerator(raw, "darwin"), null, raw);
  for (const raw of [5, null, undefined, {}, ["Ctrl+Shift+K"]]) assert.equal(cleanAccelerator(raw, "darwin"), null, String(raw));
});

test("macOS: the combinations the system keeps for itself are refused, each with a sentence of its own", () => {
  const reserved = [
    ["Command+Space", "Super+Space"], ["Cmd+space", "Super+Space"], ["Ctrl+Space", "Ctrl+Space"],
    ["Command+Tab", "Super+Tab"], ["Cmd+Q", "Super+Q"], ["cmd+h", "Super+H"], ["Command+W", "Super+W"],
    ["Cmd+M", "Super+M"], ["Control+Command+Q", "Ctrl+Super+Q"], ["Cmd+Ctrl+q", "Ctrl+Super+Q"],
  ];
  for (const [raw, key] of reserved) {
    assert.equal(cleanAccelerator(raw, "darwin"), null, raw);
    assert.ok(hotkey.RESERVED_MAC[key], key + " has its sentence");
  }
  const sentences = Object.values(hotkey.RESERVED_MAC);
  assert.equal(new Set(sentences).size, sentences.length, "each says what that combination does");
  assert.ok(Object.isFrozen(hotkey.RESERVED_MAC));
  assert.match(hotkey.RESERVED_MAC["Super+Space"], /Spotlight/);
});

test("macOS: a combination that is not reserved but looks like one is not refused", () => {
  assert.equal(cleanAccelerator("Cmd+Shift+Space", "darwin"), "Shift+Super+Space");
  assert.equal(cleanAccelerator("Ctrl+Alt+Space", "darwin"), "Ctrl+Alt+Space");
  assert.equal(cleanAccelerator("Cmd+Shift+Q", "darwin"), "Shift+Super+Q");
  assert.equal(cleanAccelerator("Cmd+Alt+W", "darwin"), "Alt+Super+W");
});

// The 20 rows that Windows has always had, and that must not move.
const WINDOWS_ROWS = [
  ["ctrl+alt+space", "Ctrl+Alt+Space"],
  ["Ctrl+Shift+K", "Ctrl+Shift+K"],
  ["Win+K", "Super+K"],
  ["Super+Space", "Super+Space"],
  ["alt+shift+f5", "Alt+Shift+F5"],
  ["Ctrl+Alt+Plus", "Ctrl+Alt+Plus"],
  ["Ctrl + Alt + space", "Ctrl+Alt+Space"],
  ["windows+shift+a", "Shift+Super+A"],
  ["Ctrl+Alt+Del", "Ctrl+Alt+Delete"],
  ["Ctrl+Shift+PgUp", "Ctrl+Shift+PageUp"],
  ["Alt+Ctrl+Return", "Ctrl+Alt+Enter"],
  ["Ctrl+Shift+;", "Ctrl+Shift+;"],
  ["Alt+Shift+K", "Alt+Shift+K"],
  ["Super+Q", "Super+Q"],
  ["Command+Shift+K", "Shift+Super+K"],
  ["", ""],
  ["ctrl+k", null],
  ["alt+k", null],
  ["k", null],
  ["ctrl+alt", null],
  ["ctrl+ctrl+k", null],
  ["ctrl+foo+k", null],
  ["ctrl+alt+esc", null],
  [7, null],
];

test("pins win32: what Windows takes, and refuses, has not moved (no macOS rule reaches it)", () => {
  assert.ok(WINDOWS_ROWS.length >= 20);
  for (const [raw, clean] of WINDOWS_ROWS) assert.equal(cleanAccelerator(raw, "win32"), clean, String(raw));
});

test("pins linux: as Windows", () => {
  for (const [raw, clean] of WINDOWS_ROWS) assert.equal(cleanAccelerator(raw, "linux"), clean, String(raw));
});

test("the platform is the process's when none is given, read when it is asked", () => {
  asPlatform("win32", () => {
    for (const [raw, clean] of WINDOWS_ROWS) assert.equal(cleanAccelerator(raw), clean, String(raw));
  });
  asPlatform("darwin", () => {
    assert.equal(cleanAccelerator("Alt+Shift+K"), null);
    assert.equal(cleanAccelerator("Cmd+Shift+K"), "Shift+Super+K");
  });
});

test("pins win32: the words of the refusals are the ones that were always there", () => {
  assert.equal(hotkey.NOT_ONE, "That is not a key combination that can be used: hold two of Ctrl, Alt and Shift (or the Windows key), and press one key (for example Ctrl+Alt+Space). A single Ctrl or Alt would stop keys such as Ctrl+C from working in other programs.");
  assert.equal(hotkey.TAKEN, "Another program already uses that combination, or Windows does not allow it. Try another one.");
});

test("macOS: the words of the refusals say Command, Control and Option, not the Windows key", () => {
  assert.match(hotkey.NOT_ONE_MAC, /Command/);
  assert.match(hotkey.NOT_ONE_MAC, /Option/);
  assert.doesNotMatch(hotkey.NOT_ONE_MAC, /Windows/);
  assert.match(hotkey.TAKEN_MAC, /macOS/);
  assert.doesNotMatch(hotkey.TAKEN_MAC, /Windows/);
  for (const s of Object.values(hotkey.RESERVED_MAC)) assert.doesNotMatch(s, /Windows/);
});

// ---------- hotkey: the keeper ----------

// A global shortcut that records what is held, and a file in memory.
function rig(platform, opts) {
  const o = opts || {};
  const files = {};
  const writes = [];
  const held = new Map();
  const presses = [];
  const h = createHotkey({
    platform,
    file: "hotkey.json",
    onPress: () => presses.push(1),
    fs: {
      readFileSync: (f) => { if (!(f in files)) throw new Error("ENOENT"); return files[f]; },
      writeFileSync: (f, text) => { files[f] = text; writes.push(text); },
    },
    globalShortcut: {
      register: (acc, fn) => { if ((o.taken || []).includes(acc)) return false; held.set(acc, fn); return true; },
      unregister: (acc) => { held.delete(acc); },
    },
  });
  if (o.file) files["hotkey.json"] = typeof o.file === "string" ? o.file : JSON.stringify(o.file);
  return { h, files, writes, held, presses };
}

test("macOS: a combination is held, and kept in hotkey.json with the system that set it", () => {
  const r = rig("darwin");
  const s = r.h.set("cmd+shift+k");
  assert.equal(s.ok, true);
  assert.deepEqual([s.accelerator, s.registered, s.error], ["Shift+Super+K", true, ""]);
  assert.equal("elsewhere" in s, false);
  assert.deepEqual(JSON.parse(r.files["hotkey.json"]), { accelerator: "Shift+Super+K", platform: "darwin" });
  assert.ok(r.held.has("Shift+Super+K"));
  r.held.get("Shift+Super+K")();
  assert.equal(r.presses.length, 1);
});

test("macOS: a refused combination says why, and leaves the one before as it was", () => {
  const r = rig("darwin");
  r.h.set("cmd+shift+k");
  const writes = r.writes.length;
  const none = r.h.set("Alt+Shift+K");
  assert.deepEqual([none.ok, none.error, none.accelerator, none.registered], [false, hotkey.NOT_ONE_MAC, "Shift+Super+K", true]);
  const spot = r.h.set("Cmd+Space");
  assert.equal(spot.ok, false);
  assert.equal(spot.error, hotkey.RESERVED_MAC["Super+Space"]);
  assert.equal(r.writes.length, writes, "nothing was written");
  assert.ok(r.held.has("Shift+Super+K"));
});

test("macOS: a combination that another program holds is refused with the Mac's words, and the earlier one comes back", () => {
  const r = rig("darwin", { taken: ["Ctrl+Shift+J"] });
  r.h.set("cmd+shift+k");
  const s = r.h.set("ctrl+shift+j");
  assert.deepEqual([s.ok, s.error, s.accelerator, s.registered], [false, hotkey.TAKEN_MAC, "Shift+Super+K", true]);
  assert.ok(r.held.has("Shift+Super+K"));
});

test("macOS: a saved combination is held at start; one that is taken stays saved and says so", () => {
  const ok = rig("darwin", { file: { accelerator: "Shift+Super+K", platform: "darwin" } });
  assert.deepEqual(ok.h.start(), { accelerator: "Shift+Super+K", registered: true, error: "" });
  const taken = rig("darwin", { file: { accelerator: "Shift+Super+K", platform: "darwin" }, taken: ["Shift+Super+K"] });
  const s = taken.h.start();
  assert.deepEqual([s.accelerator, s.registered, s.error], ["Shift+Super+K", false, hotkey.TAKEN_MAC]);
  assert.equal(taken.writes.length, 0, "the file is not touched");
});

test("macOS: a file written before there was a Mac field is read as it always was", () => {
  const r = rig("darwin", { file: { accelerator: "Ctrl+Alt+K" } });
  assert.deepEqual(r.h.start(), { accelerator: "Ctrl+Alt+K", registered: true, error: "" });
  const bad = rig("darwin", { file: { accelerator: "Alt+Shift+K" } });
  assert.deepEqual(bad.h.start(), { accelerator: "", registered: false, error: "" }, "a Windows-only combination is no combination here");
});

test("a combination that was set on another system is shown, not held, and not rewritten", () => {
  const r = rig("darwin", { file: { accelerator: "Ctrl+Alt+K", platform: "win32" } });
  const s = r.h.start();
  assert.equal(s.accelerator, "Ctrl+Alt+K");
  assert.equal(s.registered, false);
  assert.equal(s.elsewhere, "win32");
  assert.match(s.error, /Windows/);
  assert.equal(r.held.size, 0);
  assert.equal(r.writes.length, 0);
  assert.deepEqual(JSON.parse(r.files["hotkey.json"]), { accelerator: "Ctrl+Alt+K", platform: "win32" });

  const back = rig("win32", { file: { accelerator: "Shift+Super+K", platform: "darwin" } });
  const b = back.h.start();
  assert.deepEqual([b.accelerator, b.registered, b.elsewhere], ["Shift+Super+K", false, "darwin"]);
  assert.match(b.error, /a Mac/);
  assert.equal(back.held.size, 0);
  assert.equal(back.writes.length, 0);
});

test("setting a new combination replaces one that was set elsewhere", () => {
  const r = rig("darwin", { file: { accelerator: "Ctrl+Alt+K", platform: "win32" } });
  r.h.start();
  const s = r.h.set("cmd+shift+j");
  assert.equal(s.ok, true);
  assert.deepEqual([s.accelerator, s.registered, s.error], ["Shift+Super+J", true, ""]);
  assert.equal("elsewhere" in s, false);
  assert.deepEqual(JSON.parse(r.files["hotkey.json"]), { accelerator: "Shift+Super+J", platform: "darwin" });
  const gone = rig("darwin", { file: { accelerator: "Ctrl+Alt+K", platform: "win32" } });
  gone.h.start();
  const off = gone.h.set("");
  assert.deepEqual([off.ok, off.accelerator, "elsewhere" in off], [true, "", false]);
});

test("a taken combination does not bring back one that was set elsewhere (it was never held)", () => {
  const r = rig("darwin", { file: { accelerator: "Ctrl+Alt+K", platform: "win32" }, taken: ["Shift+Super+J"] });
  r.h.start();
  const s = r.h.set("cmd+shift+j");
  assert.equal(s.ok, false);
  assert.equal(r.held.size, 0);
});

test("pins win32: set, written and read as always (no platform in the file, state has three fields)", () => {
  const r = rig("win32");
  const s = r.h.set("ctrl+alt+space");
  assert.deepEqual(s, { ok: true, accelerator: "Ctrl+Alt+Space", registered: true, error: "" });
  assert.equal(r.files["hotkey.json"], JSON.stringify({ accelerator: "Ctrl+Alt+Space" }));
  assert.deepEqual(Object.keys(r.h.state()), ["accelerator", "registered", "error"]);
  const bad = r.h.set("ctrl+k");
  assert.deepEqual([bad.ok, bad.error], [false, hotkey.NOT_ONE]);
  const off = r.h.set("");
  assert.equal(r.files["hotkey.json"], JSON.stringify({ accelerator: "" }));
  assert.deepEqual([off.ok, off.accelerator], [true, ""]);
});

test("pins win32: a taken combination says what it always said", () => {
  const r = rig("win32", { taken: ["Ctrl+Alt+K"], file: { accelerator: "Ctrl+Alt+K" } });
  const s = r.h.start();
  assert.deepEqual(s, { accelerator: "Ctrl+Alt+K", registered: false, error: hotkey.TAKEN });
  assert.equal(r.writes.length, 0);
  const t = r.h.set("ctrl+alt+k");
  assert.deepEqual([t.ok, t.error], [false, hotkey.TAKEN]);
});

test("pins win32: a file from before is read as before, and a Mac's field in it is the only thing that changes that", () => {
  const r = rig("win32", { file: { accelerator: "Alt+Shift+K" } });
  assert.deepEqual(r.h.start(), { accelerator: "Alt+Shift+K", registered: true, error: "" });
  const damaged = rig("win32", { file: "{not json" });
  assert.deepEqual(damaged.h.start(), { accelerator: "", registered: false, error: "" });
  const same = rig("win32", { file: { accelerator: "Ctrl+Alt+K", platform: "win32" } });
  assert.equal(same.h.start().registered, true, "a file that names this system is this system's");
});

test("the keeper asks for the platform when it needs it, not when it is made", () => {
  const files = {};
  const held = new Map();
  const h = createHotkey({
    file: "f",
    onPress() {},
    fs: { readFileSync: (f) => { if (!(f in files)) throw new Error("ENOENT"); return files[f]; }, writeFileSync: (f, t) => { files[f] = t; } },
    globalShortcut: { register: (a, fn) => { held.set(a, fn); return true; }, unregister: (a) => held.delete(a) },
  });
  asPlatform("darwin", () => {
    assert.equal(h.set("alt+shift+k").ok, false);
    assert.equal(h.set("cmd+shift+k").ok, true);
  });
  asPlatform("win32", () => {
    assert.equal(h.set("alt+shift+k").ok, true);
  });
  assert.equal(JSON.parse(files.f).platform, undefined, "the last write was Windows's");
});

// ---------- zoom ----------

const key = (extra) => Object.assign({ type: "keyDown" }, extra);
// Characters that a US keyboard does not have, built so that the source stays ASCII.
const AGRAVE = String.fromCharCode(0xe0);
const UUML = String.fromCharCode(0xfc);

test("macOS: Command with = + - 0 changes the text size, by the place of the key", () => {
  const table = [
    [{ meta: true, code: "Equal", key: "=" }, 1],
    [{ meta: true, shift: true, code: "Equal", key: "+" }, 1],
    [{ meta: true, code: "NumpadAdd", key: "+" }, 1],
    [{ meta: true, code: "Minus", key: "-" }, -1],
    [{ meta: true, code: "NumpadSubtract", key: "-" }, -1],
    [{ meta: true, code: "Digit0", key: "0" }, 0],
    [{ meta: true, code: "Numpad0", key: "0" }, 0],
    [{ meta: true, code: "Digit0", key: AGRAVE }, 0],      // a French keyboard: 0 is Shift+0, the key says another letter
    [{ meta: true, code: "Equal", key: UUML }, 1],        // a layout that has another character at that place
  ];
  for (const [input, expected] of table) assert.equal(zoom.direction(key(input), "darwin"), expected, JSON.stringify(input));
});

test("macOS: Control is not Command, and other keys are no zoom", () => {
  const none = [
    { control: true, code: "Equal", key: "=" }, { control: true, code: "Minus", key: "-" }, { control: true, code: "Digit0", key: "0" },
    { control: true, meta: true, code: "Equal", key: "=" },
    { meta: true, alt: true, code: "Equal", key: "=" },
    { meta: true, shift: true, code: "Minus", key: "_" }, { meta: true, shift: true, code: "Digit0", key: ")" },
    { meta: true, code: "KeyA", key: "a" }, { meta: true, code: "Digit1", key: "1" },
    { code: "Equal", key: "=" }, { shift: true, code: "Equal", key: "+" },
    { meta: true, key: "x" },
  ];
  for (const input of none) assert.equal(zoom.direction(key(input), "darwin"), null, JSON.stringify(input));
  assert.equal(zoom.direction({ type: "keyUp", meta: true, code: "Equal", key: "=" }, "darwin"), null);
  assert.equal(zoom.direction(null, "darwin"), null);
  assert.equal(zoom.direction(undefined, "darwin"), null);
});

test("macOS: a key press that has no place (no code) is read by its character", () => {
  assert.equal(zoom.direction(key({ meta: true, key: "=" }), "darwin"), 1);
  assert.equal(zoom.direction(key({ meta: true, key: "+", shift: true }), "darwin"), 1);
  assert.equal(zoom.direction(key({ meta: true, key: "-" }), "darwin"), -1);
  assert.equal(zoom.direction(key({ meta: true, key: "0" }), "darwin"), 0);
  assert.equal(zoom.direction(key({ meta: true, code: "", key: "=" }), "darwin"), 1);
  assert.equal(zoom.direction(key({ meta: true, key: "-", shift: true }), "darwin"), null);
});

test("pins win32 and linux: Ctrl (or the Windows key) with = + - _ 0, read by the character", () => {
  const table = [
    [{ control: true, key: "=" }, 1], [{ control: true, key: "+" }, 1], [{ control: true, shift: true, key: "+" }, 1],
    [{ control: true, key: "-" }, -1], [{ control: true, key: "_" }, -1], [{ control: true, key: "0" }, 0],
    [{ meta: true, key: "=" }, 1], [{ meta: true, key: "0" }, 0],
    [{ control: true, key: "a" }, null], [{ key: "=" }, null], [{ control: true, alt: true, key: "=" }, null],
    [{ control: true, code: "KeyA", key: "=" }, 1],       // the character, not the place
    [{ control: true, code: "Equal", key: "x" }, null],
  ];
  for (const platform of ["win32", "linux"]) {
    for (const [input, expected] of table) assert.equal(zoom.direction(key(input), platform), expected, platform + " " + JSON.stringify(input));
    assert.equal(zoom.direction({ type: "keyUp", control: true, key: "=" }, platform), null);
    assert.equal(zoom.direction(null, platform), null);
  }
});

test("the platform is the process's when none is given, read when it is asked", () => {
  asPlatform("win32", () => {
    assert.equal(zoom.direction(key({ control: true, key: "=" })), 1);
    assert.equal(zoom.direction(key({ meta: true, code: "Equal", key: "=" })), 1);
  });
  asPlatform("darwin", () => {
    assert.equal(zoom.direction(key({ control: true, key: "=" })), null);
    assert.equal(zoom.direction(key({ meta: true, code: "Equal", key: "=" })), 1);
  });
});

test("the sizes themselves are the same on every system", () => {
  assert.equal(zoom.next(1, 1), zoom.clamp(1.1));
  assert.equal(zoom.next(1.5, 0), 1);
  assert.equal(zoom.MIN, 0.5);
  assert.equal(zoom.MAX, 2);
});

// ---------- speed ----------

// Two earlier replies at 40 tok/s, then one at 10.
function slow() {
  const sp = (decode) => ({ speed: { decode, n: 100, model: "m" } });
  const a = sp(40);
  const b = sp(41);
  const c = sp(10);
  return { messages: [a, b, c], msg: c };
}

test("pins win32: the advice about a slow reply is the text it always was, with or without the platform", () => {
  const { messages, msg } = slow();
  const golden = "Decoding slowed to 10 tok/s (usually about 41). If the model runs on the GPU, its memory may be full and spilling into system RAM: close other programs that use the GPU, or use a smaller context.";
  assert.equal(Speed.slowdown(messages, msg).text, golden);
  assert.equal(Speed.slowdown(messages, msg, "win32").text, golden);
  assert.equal(Speed.slowdown(messages, msg, "linux").text, golden);
  assert.equal(Speed.slowdown(messages, msg, undefined).text, golden);
});

test("macOS: the advice is about memory and swapping, and says nothing of a graphics card", () => {
  const { messages, msg } = slow();
  const r = Speed.slowdown(messages, msg, "darwin");
  assert.equal(r.decode, 10);
  assert.equal(r.usual, 41);
  assert.match(r.text, /^Decoding slowed to 10 tok\/s \(usually about 41\)\. /);
  assert.match(r.text, /swapping/);
  assert.match(r.text, /smaller context or a smaller model/);
  assert.doesNotMatch(r.text, /GPU/);
});

test("a reply that is not slow is no slowdown, on every system", () => {
  const sp = (decode) => ({ speed: { decode, n: 100, model: "m" } });
  const a = sp(40);
  const b = sp(41);
  const c = sp(30);
  for (const p of [undefined, "win32", "darwin"]) assert.equal(Speed.slowdown([a, b, c], c, p), null);
});

// ---------- the Settings box: a combination that was set on another system ----------

// The Settings page of a window whose main process answers hotkey:get with state, as the page is on Windows or (with
// platformName "darwin") on a Mac. Answers the sentence under the box and what the box shows.
async function settingsBox(state, platformName) {
  const fs = require("fs");
  const path = require("path");
  const { load } = require("./helpers/page");
  const h = await load({ hotkey: { accelerator: "", registered: false } });
  if (platformName) {
    h.run(fs.readFileSync(path.join(__dirname, "..", "platform.js"), "utf8"));
    h.run("window.Platform.set(" + JSON.stringify(platformName) + ")");
  }
  h.run("window.api.hotkey.get = async () => (" + JSON.stringify(state) + ")");
  h.doc.getElementById("settingsBtn").click();
  await h.settle();
  return { note: h.doc.getElementById("hotkeyNote").textContent, box: h.doc.getElementById("hotkeyInput").value };
}

test("the Settings box: a combination that was set on another system says what to do, and not that it is tried again at each start", { timeout: 30000 }, async () => {
  const fromMac = rig("win32", { file: { accelerator: "Ctrl+Super+K", platform: "darwin" } }).h.start();
  const fromPc = rig("darwin", { file: { accelerator: "Ctrl+Alt+K", platform: "win32" } }).h.start();
  assert.equal(fromMac.elsewhere, "darwin");
  assert.equal(fromPc.elsewhere, "win32");

  const onPc = await settingsBox(fromMac);
  assert.equal(onPc.note, fromMac.error);
  assert.doesNotMatch(onPc.note, /tried again|not working/);
  assert.equal(onPc.box, "Ctrl+Super+K");

  const onMac = await settingsBox(fromPc, "darwin");
  assert.equal(onMac.note, fromPc.error);
  assert.doesNotMatch(onMac.note, /tried again|not working/);
  assert.equal(onMac.box, "Control+Option+K", "shown in a Mac's names");
});

test("the Settings box: a combination that another program holds is still said to be tried again at each start", { timeout: 30000 }, async () => {
  const taken = { accelerator: "Ctrl+Alt+K", registered: false, error: "Another program already uses that combination." };
  assert.equal((await settingsBox(taken)).note, "Ctrl+Alt+K is not working: Another program already uses that combination. It is tried again each time the app starts.");
  assert.equal((await settingsBox(taken, "darwin")).note, "Control+Option+K is not working: Another program already uses that combination. It is tried again each time the app starts.");
  assert.equal((await settingsBox({ accelerator: "Ctrl+Alt+K", registered: true })).note, "Press Ctrl+Alt+K in any program to bring this window up.");
});
