"use strict";
// Settings > Open the window from anywhere: the key combination (hotkey.js, in the main process)
// that brings this window to the front from any program. Click the box and press the keys; Backspace
// or Clear takes it away. Nothing is kept here: the main process keeps it in hotkey.json.
(function () {
  const api = window.api && window.api.hotkey;
  const card = document.getElementById("settingsCard");
  const doneRow = card && card.querySelector(".btnrow.end");
  if (!api || !card || !doneRow) return;

  const sec = document.createElement("div");
  sec.className = "upd-section";
  sec.id = "hotkeySection";
  sec.innerHTML =
    '<div class="upd-title">Open the window from anywhere</div>' +
    '<p class="upd-text">A key combination that brings this window to the front from any program, also when it is hidden in the tray, and puts the cursor in the message box. It is off until you set one. Hold two of Ctrl, Alt and Shift (or the Windows key) and press one key. Ctrl+Alt is the AltGr key on many keyboards, so a combination with it takes away what AltGr types on that key (such as @, { or [) in every program; Ctrl+Alt+Space, or Ctrl+Shift with a key, does not.</p>' +
    '<div class="hk-row"><input type="text" id="hotkeyInput" readonly placeholder="Click here, then press the keys" aria-label="Shortcut to open the window" /><button type="button" id="hotkeyClear">Clear</button></div>' +
    '<p class="upd-text" id="hotkeyNote"></p>';
  card.insertBefore(sec, doneRow);

  const $ = (id) => sec.querySelector("#" + id);
  const NAMES = {
    Space: "Space", Tab: "Tab", Enter: "Enter", Backspace: "Backspace", Delete: "Delete", Insert: "Insert", Home: "Home", End: "End",
    PageUp: "PageUp", PageDown: "PageDown", ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
    Minus: "-", Equal: "=", Backquote: "`", BracketLeft: "[", BracketRight: "]", Backslash: "\\", Semicolon: ";", Quote: "'",
    Comma: ",", Period: ".", Slash: "/",
  };

  // The key of a key press, by its place on the keyboard (so that Shift or the layout does not change
  // it), or "" for a modifier on its own.
  function keyOf(e) {
    // A letter is the letter the key makes in the layout in use (Windows holds a shortcut by that
    // letter, so on a French keyboard the key in the A position of a US keyboard is Q);
    // anything else, and a letter that Ctrl+Alt turned into a symbol, by the key's place.
    const k = String(e.key || "");
    if (/^[a-zA-Z]$/.test(k)) return k.toUpperCase();
    const code = String(e.code || "");
    let m = /^Key([A-Z])$/.exec(code);
    if (m) return m[1];
    m = /^Digit([0-9])$/.exec(code);
    if (m) return m[1];
    if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
    return NAMES[code] || "";
  }
  function acceleratorOf(e) {
    const key = keyOf(e);
    if (!key) return "";
    const mods = [];
    if (e.ctrlKey) mods.push("Ctrl");
    if (e.altKey) mods.push("Alt");
    if (e.shiftKey) mods.push("Shift");
    if (e.metaKey) mods.push("Super");
    return mods.concat(key).join("+");
  }

  function show(s, said) {
    if (!s) return;
    $("hotkeyInput").value = s.accelerator || "";
    $("hotkeyClear").disabled = !s.accelerator;
    let text = said || "";
    if (!text && s.accelerator && !s.registered) text = s.accelerator + " is not working: " + (s.error || "another program uses it") + " It is tried again each time the app starts.";
    else if (!text && s.accelerator) text = "Press " + s.accelerator + " in any program to bring this window up.";
    $("hotkeyNote").textContent = text;
  }

  async function set(accelerator) {
    try {
      const r = await api.set(accelerator);
      if (r && r.ok === false) show(r, r.error || "That combination could not be used.");
      else show(r, !accelerator ? "The shortcut is off." : "");
    } catch (e) { /* the main process did not answer: the box stays as it was */ }
  }
  async function refresh() {
    try { show(await api.get()); } catch (e) { /* no main process: nothing to show */ }
  }

  $("hotkeyInput").addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    const mod = e.ctrlKey || e.altKey || e.metaKey;
    // Tab and Esc leave the box (and Esc closes Settings) as everywhere else.
    if ((e.key === "Tab" || e.key === "Escape") && !mod) return;
    e.preventDefault();
    e.stopPropagation();
    if ((e.key === "Backspace" || e.key === "Delete") && !mod && !e.shiftKey) { set(""); return; }
    const acc = acceleratorOf(e);
    if (!acc) return; // a modifier on its own: the rest of the keys is still to come
    if (!(e.metaKey || [e.ctrlKey, e.altKey, e.shiftKey].filter(Boolean).length >= 2)) { $("hotkeyNote").textContent = "Hold two of Ctrl, Alt and Shift (or the Windows key) as well, so that the key still types, and keys such as Ctrl+C still work, in other programs."; return; }
    set(acc);
  });
  $("hotkeyClear").addEventListener("click", () => set(""));

  const open = document.getElementById("settingsBtn");
  if (open) open.addEventListener("click", refresh);
  window.HotkeyUI = { refresh, acceleratorOf };
  refresh();
})();
