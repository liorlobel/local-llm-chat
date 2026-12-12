"use strict";
// Keeps a Mac awake while the app has work that must not stall: a reply being written, a tool run, or
// a phone connected to remote control. A Mac that goes to sleep stops all three, and an app whose
// window is hidden or covered is slowed by App Nap (timers coalesced, I/O throttled), which stretches a
// reply and a phone's connection. Electron's 'prevent-app-suspension' blocker keeps the system awake
// and the app out of App Nap, but lets the display sleep. The blocker is released a minute after the
// last activity (a turn has pauses between its tool rounds, so it must not flap), and at quit.
//
// It is level-triggered: what counts is what is true now (chat, tool, remote), not a count of starts
// and ends, so an end that is missed cannot leave the Mac awake for ever. main.js gives sample(), which
// reads the app's own state, and this asks it every few seconds. On every platform but macOS each call
// does nothing, so Windows and Linux are untouched.
//
// deps: powerSaveBlocker (Electron's), sample() -> { chat, tool, remote } (booleans), and for the
// tests setTimeout, clearTimeout, setInterval, clearInterval and platform (a string; the real one is
// read at each call).

const HOLD_MS = 60 * 1000;
const POLL_MS = 5000;
const KINDS = ["chat", "tool", "remote"];

function createKeepAwake(deps) {
  const d = deps || {};
  const platform = () => d.platform || process.platform;
  const after = (fn, ms) => (d.setTimeout || setTimeout)(fn, ms);
  const cancel = (t) => (d.clearTimeout || clearTimeout)(t);
  const every = (fn, ms) => (d.setInterval || setInterval)(fn, ms);
  const unref = (t) => { if (t && typeof t.unref === "function") t.unref(); return t; };
  // Only a Mac with a blocker to ask: anywhere else, or without one, nothing is done.
  const usable = () => platform() === "darwin" && !!d.powerSaveBlocker &&
    typeof d.powerSaveBlocker.start === "function" && typeof d.powerSaveBlocker.stop === "function";

  const on = { chat: false, tool: false, remote: false };
  let id = null;       // the blocker that is held, or null
  let release = null;  // the timer that lets it go
  let ticker = null;   // the timer that asks sample()

  function hold() {
    if (id !== null) return;
    try { id = d.powerSaveBlocker.start("prevent-app-suspension"); } catch (e) { id = null; /* a Mac that sleeps is no worse than before */ }
  }
  function free() {
    if (release !== null) { cancel(release); release = null; }
    if (id === null) return;
    const was = id;
    id = null;
    try { d.powerSaveBlocker.stop(was); } catch (e) { /* gone with the process */ }
  }

  function apply() {
    if (!usable()) return;
    if (KINDS.some((k) => on[k])) {
      if (release !== null) { cancel(release); release = null; }
      hold();
    } else if (id !== null && release === null) {
      release = unref(after(() => { release = null; free(); }, HOLD_MS));
    }
  }

  // Sets one kind of work on or off. Saying the same thing twice changes nothing.
  function activity(kind, active) {
    if (!KINDS.includes(kind)) return;
    on[kind] = !!active;
    apply();
  }

  // Looks at the app's state now. A sample that throws leaves things as they were.
  function poll() {
    if (!usable() || typeof d.sample !== "function") return;
    let s;
    try { s = d.sample(); } catch (e) { return; }
    for (const k of KINDS) on[k] = !!(s && s[k]);
    apply();
  }

  // Starts looking every few seconds (not on a timer that keeps the process alive).
  function start() {
    if (!usable() || ticker !== null) return;
    ticker = unref(every(poll, POLL_MS));
  }

  function stop() {
    if (ticker !== null) { (d.clearInterval || clearInterval)(ticker); ticker = null; }
    for (const k of KINDS) on[k] = false;
    free();
  }

  return { activity, poll, start, stop };
}

module.exports = { createKeepAwake, HOLD_MS, POLL_MS };
