"use strict";
// Sampling settings and speed figures for a reply (main process; main.js uses it).
//  - cleanSampling: the settings the page sent, as numbers within each setting's range; a
//    setting left out, or not a number, is not sent to the server at all.
//  - thinkingOf: "on" / "off" as true / false; anything else (the default, "auto") is undefined,
//    which leaves the choice to the model's template.
//  - speedFromTimings / speedFromOllama: what the server measured for a reply (tokens per
//    second of prefill and of decoding). speedFromClock is the fallback for a server that
//    measures nothing: tokens decoded over the time from the first piece to the end.

const RANGES = {
  top_p: [0, 1],
  top_k: [0, 1000],
  min_p: [0, 1],
  presence_penalty: [-2, 2],
};

function cleanSampling(s) {
  const out = {};
  if (!s || typeof s !== "object") return out;
  for (const key of Object.keys(RANGES)) {
    const v = s[key];
    if (v === null || v === undefined || v === "" || typeof v === "boolean") continue;
    const n = Number(v);
    if (!Number.isFinite(n)) continue;
    const [lo, hi] = RANGES[key];
    out[key] = Math.min(hi, Math.max(lo, key === "top_k" ? Math.round(n) : n));
  }
  return out;
}

function thinkingOf(v) {
  if (v === "on" || v === true) return true;
  if (v === "off" || v === false) return false;
  return undefined;
}

const pos = (x) => (Number.isFinite(Number(x)) && Number(x) > 0 ? Number(x) : 0);
const round1 = (x) => Math.round(x * 10) / 10;

// llama-server: `timings` in the last chunk of a stream.
function speedFromTimings(t) {
  if (!t || typeof t !== "object") return null;
  const decode = pos(t.predicted_per_second);
  const n = pos(t.predicted_n);
  const prefill = pos(t.prompt_per_second);
  const promptN = pos(t.prompt_n);
  if (!decode && !prefill) return null;
  return { decode: round1(decode), prefill: round1(prefill), n, promptN, est: false };
}

// Ollama: the last message has durations in nanoseconds.
function speedFromOllama(o) {
  if (!o || typeof o !== "object") return null;
  const n = pos(o.eval_count);
  const evalNs = pos(o.eval_duration);
  const promptN = pos(o.prompt_eval_count);
  const promptNs = pos(o.prompt_eval_duration);
  const decode = n && evalNs ? n / (evalNs / 1e9) : 0;
  const prefill = promptN && promptNs ? promptN / (promptNs / 1e9) : 0;
  if (!decode && !prefill) return null;
  return { decode: round1(decode), prefill: round1(prefill), n, promptN, est: false };
}

// A figure made from the clock: needs enough tokens and time to mean anything.
function speedFromClock(completionTokens, firstMs, endMs) {
  const n = pos(completionTokens);
  const secs = (endMs - firstMs) / 1000;
  if (n < 30 || !(secs > 0.5)) return null;
  return { decode: round1(n / secs), prefill: 0, n, promptN: 0, est: true };
}

module.exports = { RANGES, cleanSampling, thinkingOf, speedFromTimings, speedFromOllama, speedFromClock };
