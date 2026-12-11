"use strict";
// A key combination that brings the window to the front from any program, also when it is hidden in
// the tray. Off until one is set. The combination is kept in hotkey.json (not in the chats, so that
// an imported chat file cannot change it). Windows lets one program hold a combination at a time: when
// another program has it, nothing is registered and the Settings box says so, and the combination
// stays saved so that it is tried again at the next start.

const fs = require("fs");

const MODIFIERS = {
  ctrl: "Ctrl", control: "Ctrl", alt: "Alt", option: "Alt", shift: "Shift",
  super: "Super", win: "Super", windows: "Super", meta: "Super", cmd: "Super", command: "Super",
};
const ORDER = ["Ctrl", "Alt", "Shift", "Super"];
const NAMED = ["Space", "Tab", "Enter", "Backspace", "Delete", "Insert", "Home", "End", "PageUp", "PageDown", "Up", "Down", "Left", "Right", "Plus"];
const PUNCT = "`-=[]\\;',./";

// The key of a combination as Electron names it, or "" when it is not one.
function keyName(part) {
  if (part.length === 1) {
    if (/^[a-z0-9]$/i.test(part)) return part.toUpperCase();
    return PUNCT.indexOf(part) !== -1 ? part : "";
  }
  const f = /^f([1-9]|1[0-9]|2[0-4])$/i.exec(part);
  if (f) return "F" + f[1];
  const low = part.toLowerCase();
  if (low === "return") return "Enter";
  if (low === "pgup") return "PageUp";
  if (low === "pgdn") return "PageDown";
  if (low === "del") return "Delete";
  if (low === "arrowup") return "Up";
  if (low === "arrowdown") return "Down";
  if (low === "arrowleft") return "Left";
  if (low === "arrowright") return "Right";
  return NAMED.find((n) => n.toLowerCase() === low) || "";
}

// "ctrl+alt+space" -> "Ctrl+Alt+Space"; "" for none; null when it is not a combination that can
// be held: exactly one key, and either the Windows key or two of Ctrl, Alt and Shift. One modifier
// is not enough: Ctrl+C or Alt+F4 held by this app would stop working in every other program, and
// Shift alone would take over the typing of that letter. (Ctrl+Alt is AltGr on many keyboards, so
// Ctrl+Alt with a letter takes over a letter there; Ctrl+Alt+Space or Ctrl+Shift+a letter do not.)
// A plus sign is written Plus.
function cleanAccelerator(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text) return "";
  const parts = text.split("+").map((p) => p.trim());
  if (parts.length < 2 || parts.some((p) => !p)) return null;
  const key = keyName(parts[parts.length - 1]);
  if (!key) return null;
  const mods = new Set();
  for (const p of parts.slice(0, -1)) {
    const m = Object.prototype.hasOwnProperty.call(MODIFIERS, p.toLowerCase()) ? MODIFIERS[p.toLowerCase()] : "";
    if (!m || mods.has(m)) return null;
    mods.add(m);
  }
  if (!mods.has("Super") && mods.size < 2) return null;
  return ORDER.filter((m) => mods.has(m)).concat(key).join("+");
}

const NOT_ONE = "That is not a key combination that can be used: hold two of Ctrl, Alt and Shift (or the Windows key), and press one key (for example Ctrl+Alt+Space). A single Ctrl or Alt would stop keys such as Ctrl+C from working in other programs.";
const TAKEN = "Another program already uses that combination, or Windows does not allow it. Try another one.";

// opts: { globalShortcut (Electron's), file, onPress, fs }
function createHotkey(opts) {
  const { globalShortcut, file, onPress } = opts;
  const io = opts.fs || fs;
  let accelerator = "";
  let registered = false;
  let error = "";

  const state = () => ({ accelerator, registered, error });

  function read() {
    try {
      const j = JSON.parse(io.readFileSync(file, "utf8"));
      const c = cleanAccelerator(j && j.accelerator);
      return c === null ? "" : c;
    } catch (e) { return ""; }
  }
  function write(a) {
    try { io.writeFileSync(file, JSON.stringify({ accelerator: a })); return true; } catch (e) { return false; }
  }
  function hold(a) {
    if (!globalShortcut || typeof globalShortcut.register !== "function") return false;
    try { return !!globalShortcut.register(a, () => { try { onPress(); } catch (e) { /* a failed press is not worth a crash */ } }); }
    catch (e) { return false; }
  }
  function release() {
    if (accelerator && registered) { try { globalShortcut.unregister(accelerator); } catch (e) { /* gone with the process */ } }
    registered = false;
  }

  function start() {
    accelerator = read();
    registered = false;
    error = "";
    if (accelerator) {
      registered = hold(accelerator);
      if (!registered) error = TAKEN;
    }
    return state();
  }

  // The combination from the Settings box: "" takes it away. One that cannot be held leaves the
  // earlier one as it was.
  function set(raw) {
    const clean = cleanAccelerator(raw);
    if (clean === null) return Object.assign({ ok: false }, state(), { error: NOT_ONE });
    const before = accelerator;
    if (clean === before && registered) return Object.assign({ ok: true }, state());
    release();
    if (!clean) {
      accelerator = "";
      error = "";
      write("");
      return Object.assign({ ok: true }, state());
    }
    if (!hold(clean)) {
      if (before) registered = hold(before);
      return Object.assign({ ok: false }, state(), { error: TAKEN });
    }
    accelerator = clean;
    registered = true;
    error = "";
    write(clean);
    return Object.assign({ ok: true }, state());
  }

  function dispose() { release(); }

  return { start, set, state, dispose };
}

module.exports = { createHotkey, cleanAccelerator, NOT_ONE, TAKEN };
