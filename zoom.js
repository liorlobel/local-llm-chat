"use strict";
// Text size: Ctrl+plus, Ctrl+minus and Ctrl+0 (also in View), in steps of 10 % from 50 % to 200 %.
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

// What a key press asks for (an Electron before-input-event): 1, -1, 0, or null for any other key.
// Both = and + are "bigger" (the plus sign is Shift+= on most keyboards), and - and _ "smaller".
function direction(input) {
  if (!input || input.type !== "keyDown" || input.alt) return null;
  if (!(input.control || input.meta)) return null;
  const k = input.key;
  if (k === "+" || k === "=") return 1;
  if (k === "-" || k === "_") return -1;
  if (k === "0") return 0;
  return null;
}

module.exports = { clamp, next, direction, MIN, MAX, STEP };
