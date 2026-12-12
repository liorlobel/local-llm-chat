"use strict";
// Text size: Ctrl+plus, Ctrl+minus and Ctrl+0 (Command on a Mac; also in View), in steps of 10 % from 50 % to 200 %.
// main.js applies it to the page and keeps it in window-state.json. This file only works out the
// numbers and reads the keys, so that both can be tested without a window.

const MIN = 0.5;
const MAX = 2;
const STEP = 0.1;

// A factor the page can be given: a number from 50 % to 200 %, in tenths. Anything else is 100 %.
function clamp(f) {
  // null, true, an empty string and the like are not sizes (Number() would make them 0 or 1).
  const n = typeof f === "number" ? f : typeof f === "string" && f.trim() ? Number(f) : NaN;
  if (!Number.isFinite(n)) return 1;
  return Math.min(MAX, Math.max(MIN, Math.round(n * 10) / 10));
}

// dir: 1 bigger, -1 smaller, 0 back to 100 %.
function next(current, dir) {
  if (dir === 0) return 1;
  return clamp(clamp(current) + (dir > 0 ? STEP : -STEP));
}

// macOS: only Command asks (Control with these keys is not a text size on a Mac), and the key is the one
// at the place of the key on the keyboard (input.code), so that a layout where 0 needs Shift (French) or
// where the plus is somewhere else still works. Shift is allowed for the plus only. A key press that has
// no code is read by the character, as on Windows. main.js asks it on a Mac for the one key that the View menu's
// accelerator does not take, Command+= with no Shift (the menu's is Command+Shift+=); the menu has the rest.
const CODE_STEP = { Equal: 1, NumpadAdd: 1, Minus: -1, NumpadSubtract: -1, Digit0: 0, Numpad0: 0 };
function macDirection(input) {
  if (!input.meta || input.control) return null;
  if (typeof input.code === "string" && input.code) {
    const step = Object.prototype.hasOwnProperty.call(CODE_STEP, input.code) ? CODE_STEP[input.code] : null;
    if (step === null || (input.shift && step !== 1)) return null;
    return step;
  }
  const k = input.key;
  if (k === "+" || k === "=") return 1;
  if (input.shift) return null;
  if (k === "-") return -1;
  if (k === "0") return 0;
  return null;
}

// What a key press asks for (an Electron before-input-event): 1, -1, 0, or null for any other key.
// Both = and + are "bigger" (the plus sign is Shift+= on most keyboards), and - and _ "smaller".
function direction(input, platform = process.platform) {
  if (!input || input.type !== "keyDown" || input.alt) return null;
  if (platform === "darwin") return macDirection(input);
  if (!(input.control || input.meta)) return null;
  const k = input.key;
  if (k === "+" || k === "=") return 1;
  if (k === "-" || k === "_") return -1;
  if (k === "0") return 0;
  return null;
}

module.exports = { clamp, next, direction, MIN, MAX, STEP };
