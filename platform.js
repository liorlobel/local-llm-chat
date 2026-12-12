"use strict";
// PLATFORM: what the page knows about the computer it runs on (window.Platform in the page,
// module.exports under Node, so that test/platform.test.js can require it).
//
// preload.js hands the page process.platform as api.platform. Here it becomes the few answers the
// page needs: which modifier key a shortcut uses, how a shortcut is written, the noun that names the
// computer, the handful of words that differ, and a data-platform attribute on <html> that CSS can
// use. Only "darwin" changes anything: every other name, and a missing api.platform, gives the
// behaviour and the text this app always had (Windows), so the Windows build, and every test that
// never loads this file, stay exactly as they were.
//
// Rules for every file that uses it:
//  - window.Platform is OPTIONAL. Write const P = window.Platform || null and keep the old text for
//    the case that it is null: index.html loads this file first, but a test page may not.
//  - Read it LAZILY, where the answer is needed, never into a constant at load. A test sets the
//    platform after the page has loaded (Platform.set("darwin")); a copy taken earlier would not follow.
//  - "Ctrl" in a label means the primary key, as CmdOrCtrl does in the menus: a Mac shows it as
//    Command. The control key itself is written "Control".
(function () {
  const DEFAULT = "win32";
  const MAC = "darwin";

  // The key symbols of a Mac, built from code points so that this file stays ASCII.
  const SYMBOL = {
    control: String.fromCharCode(0x2303),
    option: String.fromCharCode(0x2325),
    shift: String.fromCharCode(0x21e7),
    command: String.fromCharCode(0x2318),
  };
  // The order a Mac writes them in (Apple's menus): control, option, shift, command, then the key.
  const ORDER = ["control", "option", "shift", "command"];
  // What a modifier word in a label means. Ctrl is the primary key (Command), see the header.
  const MODIFIER = new Map([
    ["ctrl", "command"], ["cmdorctrl", "command"], ["commandorcontrol", "command"], ["cmd", "command"],
    ["command", "command"], ["meta", "command"], ["super", "command"],
    ["control", "control"], ["alt", "option"], ["option", "option"], ["shift", "shift"],
  ]);
  const MODIFIER_WORD = { command: "Command", control: "Control", option: "Option", shift: "Shift" };

  // [Windows wording, Mac wording]. The Windows column is the text the page already has. A word that
  // reads the same on both is listed too, so that nobody has to guess (the app says Settings
  // everywhere, never Preferences). "folder" is the program that shows a folder.
  const WORDS = new Map([
    ["settings", ["Settings", "Settings"]],
    ["quit", ["Quit", "Quit"]],
    ["startup", ["Start with Windows", "Open at login"]],
    ["tray", ["tray", "menu bar"]],
    ["systemTray", ["system tray", "menu bar"]],
    ["folder", ["File Explorer", "Finder"]],
  ]);

  // A name is a non-empty string; anything else (no api, no platform) is the default.
  const nameOf = (n) => (typeof n === "string" && n ? n : DEFAULT);

  let current = nameOf(typeof window === "object" && window && window.api ? window.api.platform : undefined);

  // The attribute is what dataset.platform writes; setAttribute also works in the fake DOM of the tests.
  function mark() {
    const root = typeof document === "object" && document ? document.documentElement : null;
    if (root && root.setAttribute) root.setAttribute("data-platform", current);
  }

  function set(name) {
    current = nameOf(name);
    mark();
  }

  // Is this key press the primary shortcut key? Off a Mac it is the test the handlers always had
  // (Ctrl or Meta, so a Windows key combination counts too). On a Mac it is Command alone: Control
  // with Command is the system's (Ctrl+Cmd+Space is the emoji picker), and plain Control is not a shortcut.
  function primary(e) {
    if (!e) return false;
    if (current === MAC) return !!(e.metaKey && !e.ctrlKey);
    return !!(e.ctrlKey || e.metaKey);
  }

  // "Ctrl+Shift+K" -> the Mac way to write it. Only a shortcut is changed: a text with anything else in
  // it (a sentence, an empty part) comes back as it was, so a wrong call never garbles a label.
  function macShortcut(text) {
    const parts = text.split("+");
    // "Ctrl++" splits into Ctrl, nothing, nothing: the key is the plus sign itself.
    if (parts.length > 1 && parts[parts.length - 1] === "" && parts[parts.length - 2] === "") {
      parts.pop();
      parts[parts.length - 1] = "+";
    }
    const words = parts.map((p) => p.trim());
    if (words.some((w) => !w)) return text;
    const kinds = words.map((w) => MODIFIER.get(w.toLowerCase()));
    if (words.length === 1) {
      // Alone, "Ctrl" is the control key, not the primary one (nothing is combined with it).
      if (words[0].toLowerCase() === "ctrl") return MODIFIER_WORD.control;
      return kinds[0] ? MODIFIER_WORD[kinds[0]] : text;
    }
    const last = words.length - 1;
    if (kinds.slice(0, last).some((k) => !k)) return text;
    const held = new Set(kinds.filter(Boolean));
    const key = kinds[last] ? "" : words[last].length === 1 ? words[last].toUpperCase() : words[last];
    return ORDER.filter((m) => held.has(m)).map((m) => SYMBOL[m]).join("") + key;
  }

  function shortcut(text) {
    const s = text == null ? "" : String(text);
    return current === MAC ? macShortcut(s) : s;
  }

  const host = () => (current === MAC ? "Mac" : "PC");

  // A word that differs; one that is not in the table comes back as it was asked for.
  function word(key) {
    const row = WORDS.get(key);
    if (!row) return String(key);
    return current === MAC ? row[1] : row[0];
  }

  // An element with data-shortcut="Ctrl+K" has that text in its title and in its own text; on a Mac the
  // text becomes the Mac form. Child elements are not touched (only the text nodes of the element).
  function relabel(el) {
    const from = el.getAttribute("data-shortcut");
    if (!from) return;
    const to = macShortcut(from);
    if (to === from) return;
    const swap = (s) => s.split(from).join(to);
    if (el.title) el.title = swap(el.title);
    for (const n of el.childNodes) if (n.nodeType === 3 && n.data.includes(from)) n.data = swap(n.data);
  }

  // The page calls this once at start, for the labels that index.html holds as static text. It marks
  // <html> with data-platform and, on a Mac only, relabels the elements that carry data-shortcut.
  function apply(scope) {
    mark();
    if (current !== MAC) return;
    const where = scope || (typeof document === "object" ? document : null);
    if (!where || !where.querySelectorAll) return;
    for (const el of where.querySelectorAll("[data-shortcut]")) relabel(el);
  }

  const Platform = {
    // Getters, so that the object always agrees with set() even when someone kept a reference to it.
    get name() { return current; },
    get isMac() { return current === MAC; },
    set,
    primary,
    shortcut,
    host,
    word,
    apply,
  };

  mark();
  if (typeof window === "object" && window) window.Platform = Platform;
  if (typeof module === "object" && module.exports) module.exports = Platform;
})();
