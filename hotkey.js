"use strict";
// A key combination that brings the window to the front from any program, also when it is hidden in
// the tray. Off until one is set. The combination is kept in hotkey.json (not in the chats, so that
// an imported chat file cannot change it). Windows lets one program hold a combination at a time: when
// another program has it, nothing is registered and the Settings box says so, and the combination
// stays saved so that it is tried again at the next start. On a Mac the rules and the words differ (Command
// and Option, and the combinations the system keeps for itself): see the macOS part below.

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
function cleanAccelerator(raw, platform = process.platform) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text) return "";
  if (platform === "darwin") return cleanMac(text);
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

// ---------- macOS ----------
// Command is Super (as above) and Option is Alt. A combination needs two modifiers, and one of them Control or
// Command: Option and Shift alone are not passed to an app by macOS 15, Option with a letter types a character,
// and a single Command or Control would take Command+C and its like away from every other program. The ones the
// system keeps for itself are refused with a sentence of their own. (Command+Option+Esc is one of them too; Esc
// is not a key this app takes on any system, so that one is already refused as not a combination.)
const NOT_ONE_MAC = "That is not a key combination that can be used: hold Control or Command together with one more of Control, Option, Shift and Command, and press one key (for example Command+Shift+K). Option and Shift alone are not passed to programs by macOS, and a single Command or Control would stop keys such as Command+C from working in other programs.";
const TAKEN_MAC = "Another program already uses that combination, or macOS keeps it for itself. Try another one.";
const RESERVED_MAC = Object.freeze({
  "Super+Space": "Command+Space opens Spotlight, so it cannot be used here. Try another combination.",
  "Ctrl+Space": "Control+Space changes the keyboard layout, so it cannot be used here. Try another combination.",
  "Super+Tab": "Command+Tab switches between programs, so it cannot be used here. Try another combination.",
  "Super+Q": "Command+Q quits programs, so it cannot be used here. Try another combination.",
  "Super+H": "Command+H hides programs, so it cannot be used here. Try another combination.",
  "Super+W": "Command+W closes windows, so it cannot be used here. Try another combination.",
  "Super+M": "Command+M minimizes windows, so it cannot be used here. Try another combination.",
  "Ctrl+Super+Q": "Control+Command+Q locks the screen, so it cannot be used here. Try another combination.",
});
const isReservedMac = (text) => Object.prototype.hasOwnProperty.call(RESERVED_MAC, text);

// A combination as Electron writes it, with its modifiers; null when it is not made of known parts. (cleanAccelerator
// above does this for Windows and Linux in its own lines, which are left as they were.)
function parseCombo(text) {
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
  return { mods, text: ORDER.filter((m) => mods.has(m)).concat(key).join("+") };
}

function cleanMac(text) {
  const c = parseCombo(text);
  if (!c || isReservedMac(c.text) || c.mods.size < 2 || !(c.mods.has("Ctrl") || c.mods.has("Super"))) return null;
  return c.text;
}

// The sentence for a combination that was refused.
function refusalFor(raw, platform) {
  if (platform !== "darwin") return NOT_ONE;
  const c = typeof raw === "string" ? parseCombo(raw.trim()) : null;
  return c && isReservedMac(c.text) ? RESERVED_MAC[c.text] : NOT_ONE_MAC;
}
// Where a saved combination was set, in words, when that was not here.
const SYSTEM_NAMES = { darwin: "a Mac", win32: "Windows", linux: "Linux" };
const elsewhereText = (from) =>
  "This combination was set on " + (SYSTEM_NAMES[from] || from) + ", so it is not used here. Press the keys you want to use here.";

// opts: { globalShortcut (Electron's), file, onPress, fs, platform } (platform: a test's; the real one is read when it is needed)
function createHotkey(opts) {
  const { globalShortcut, file, onPress } = opts;
  const io = opts.fs || fs;
  const here = () => opts.platform || process.platform;
  let accelerator = "";
  let registered = false;
  let error = "";
  // The system that set the saved combination when it was not this one: it is shown, and not held.
  let elsewhere = "";

  const state = () => Object.assign({ accelerator, registered, error }, elsewhere ? { elsewhere } : {});
  const taken = () => (here() === "darwin" ? TAKEN_MAC : TAKEN);

  // What the file holds: the combination, and the system it was set on when that is not this one. Only a Mac writes
  // its system into the file; a file without one is taken as written here, as it always was.
  function read() {
    try {
      const j = JSON.parse(io.readFileSync(file, "utf8"));
      const c = cleanAccelerator(j && j.accelerator, here());
      const from = j && typeof j.platform === "string" && j.platform !== here() ? j.platform : "";
      return { accelerator: c === null ? "" : c, from };
    } catch (e) { return { accelerator: "", from: "" }; }
  }
  function write(a) {
    const content = here() === "darwin" ? { accelerator: a, platform: "darwin" } : { accelerator: a };
    try { io.writeFileSync(file, JSON.stringify(content)); return true; } catch (e) { return false; }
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
    const saved = read();
    accelerator = saved.accelerator;
    elsewhere = accelerator ? saved.from : "";
    registered = false;
    error = "";
    if (elsewhere) {
      error = elsewhereText(elsewhere);
    } else if (accelerator) {
      registered = hold(accelerator);
      if (!registered) error = taken();
    }
    return state();
  }

  // The combination from the Settings box: "" takes it away. One that cannot be held leaves the
  // earlier one as it was.
  function set(raw) {
    const clean = cleanAccelerator(raw, here());
    if (clean === null) return Object.assign({ ok: false }, state(), { error: refusalFor(raw, here()) });
    const before = accelerator;
    if (clean === before && registered) return Object.assign({ ok: true }, state());
    release();
    if (!clean) {
      accelerator = "";
      elsewhere = "";
      error = "";
      write("");
      return Object.assign({ ok: true }, state());
    }
    if (!hold(clean)) {
      if (before && !elsewhere) registered = hold(before);
      return Object.assign({ ok: false }, state(), { error: taken() });
    }
    accelerator = clean;
    elsewhere = "";
    registered = true;
    error = "";
    write(clean);
    return Object.assign({ ok: true }, state());
  }

  function dispose() { release(); }

  return { start, set, state, dispose };
}

module.exports = { createHotkey, cleanAccelerator, NOT_ONE, TAKEN, NOT_ONE_MAC, TAKEN_MAC, RESERVED_MAC };
