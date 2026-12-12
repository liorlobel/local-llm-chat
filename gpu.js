"use strict";
// The graphics card, for the tray indicator (indicator.js): where new apps may run (NVIDIA's
// global "Preferred graphics processor", changed through gpu.ps1), how full the card is
// (nvidia-smi), and which programs hold its memory. Everything that starts a program goes through
// `run`, so the logic is tested with fakes and nothing here touches the real driver in a test.
//
// The routing is the LLM Tray indicator's: while the model runs, new apps are sent to the Intel
// GPU so that the card's memory is the model's; when it is stopped they may use the NVIDIA GPU
// again. CUDA (llama-server) is not affected. Only programs started after a change are.
//
// None of it exists on a Mac (no NVIDIA driver, and the model lives in unified memory): there every
// function here says so and starts nothing. The platform is process.platform, read when a function
// is called; opts.platform replaces it for a test, as opts.spawn and deps.execFile replace the programs.

const fs = require("fs");
const path = require("path");
const { spawn, execFile } = require("child_process");
const { findPwsh } = require("./launchers");

const MODES = ["Integrated", "Auto", "Nvidia"];
const TIMEOUT_MS = 30000;
// What gpu.ps1 reads back after it sets each mode: both NVIDIA values equal this.
const EXPECT = { Integrated: "00000000", Auto: "00000010", Nvidia: "00000001" };
// LLMCHAT_NO_GPU=1 makes everything in this file refuse to touch the graphics card (no driver setting,
// no nvidia-smi). The tests of the app as a whole set it, so that no test can ever reach the card.
const off = () => !!process.env.LLMCHAT_NO_GPU;

// Runs gpu.ps1 in PowerShell as an -EncodedCommand (no file for the shell to find, so it also works
// from inside the packaged app) with the kind of call in the environment. The script is NOT sent on
// the shell's standard input: there, a block that spans lines (try { ... }) is silently dropped and
// the shell exits 0 having done nothing, which would read as a success. A command line is limited
// to 32,767 characters; the script is a third of that (a test keeps it so).
// Resolves { code, stdout, stderr }; never rejects.
const MAX_ENCODED = 30000;
const NOT_ON_MAC = "Graphics routing is for Windows with an NVIDIA card; on a Mac the model uses the unified memory.";
function runScript(mode, opts) {
  const o = opts || {};
  return new Promise((resolve) => {
    if (off()) { resolve({ code: -1, stdout: "", stderr: "Graphics access is switched off (LLMCHAT_NO_GPU)." }); return; }
    let script;
    try { script = fs.readFileSync(o.scriptPath || path.join(__dirname, "gpu.ps1"), "utf8"); }
    catch (e) { resolve({ code: -1, stdout: "", stderr: "gpu.ps1 could not be read: " + e.message }); return; }
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    if (encoded.length > MAX_ENCODED) { resolve({ code: -1, stdout: "", stderr: "gpu.ps1 is too long to pass to PowerShell." }); return; }
    if ((o.platform || process.platform) === "darwin") { resolve({ code: -1, stdout: "", stderr: NOT_ON_MAC }); return; }
    let out = "";
    let err = "";
    let done = false;
    let child;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    };
    const timer = setTimeout(() => {
      err += "Timed out after " + Math.round((o.timeoutMs || TIMEOUT_MS) / 1000) + " seconds.";
      try { child.kill(); } catch (e) { /* gone */ }
      finish(-1);
    }, o.timeoutMs || TIMEOUT_MS);
    try {
      child = (o.spawn || spawn)(o.pwsh || findPwsh(), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
        windowsHide: true,
        env: Object.assign({}, process.env, { LLMCHAT_GPU_MODE: mode }),
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) { err = e.message; finish(-1); return; }
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => { err += e.message; finish(-1); });
    child.on("close", (code) => finish(code === null ? -1 : code));
  });
}

// Windows PowerShell 5.1 wraps what a script writes to stderr in CLIXML (a "#< CLIXML" line and a trailing <Objs> block): that is not a message.
const lastLine = (s) => String(s || "").split(/\r?\n/).map((x) => x.trim()).filter((x) => x && !/^#<\s*CLIXML/i.test(x) && !/^<Objs[\s>]/i.test(x)).pop() || "";

// The routing, as the indicator uses it: apply(mode) resolves to what the script said and throws
// when it failed; show() reads the setting without changing it.
function createRouter(deps) {
  const run = (deps && deps.run) || runScript;
  async function call(mode) {
    const r = await run(mode);
    if (r.code !== 0) throw new Error(lastLine(r.stderr) || lastLine(r.stdout) || "The graphics routing script failed (exit " + r.code + ").");
    // The script always says what the setting is now. Silence is not success: it means it did not run.
    const said = lastLine(r.stdout);
    if (!said) throw new Error("The graphics routing script ran but said nothing, so the setting was not confirmed.");
    return said;
  }
  return {
    async apply(mode) {
      if (!MODES.includes(mode)) throw new Error("Unknown graphics mode: " + mode);
      const said = await call(mode);
      // The script reads the setting back after writing it: only that read-back counts as done.
      const m = /0x10F9DC80=0x([0-9A-F]{8})\s+0x10F9DC81=0x([0-9A-F]{8})/i.exec(said);
      if (!m || m[1].toUpperCase() !== EXPECT[mode] || m[2].toUpperCase() !== EXPECT[mode]) {
        throw new Error("The driver did not confirm " + mode + " (it says: " + said + ").");
      }
      return said;
    },
    show: () => call("Show"),
  };
}

// ---------- nvidia-smi ----------

function smi(query, timeoutMs, deps) {
  const d = deps || {};
  return new Promise((resolve) => {
    if (off() || (d.platform || process.platform) === "darwin") { resolve(null); return; }
    (d.execFile || execFile)("nvidia-smi", ["--query-gpu=" + query, "--format=csv,noheader,nounits"], { windowsHide: true, timeout: timeoutMs || 4000 }, (err, stdout) => {
      if (err) { resolve(null); return; }
      resolve(String(stdout).split(/\r?\n/)[0].trim() || null);
    });
  });
}

// Used memory in MiB, or -1 when it cannot be read (no NVIDIA card, no nvidia-smi, a Mac).
async function usedMiB(deps) {
  const v = await smi("memory.used", undefined, deps);
  const n = v === null ? NaN : parseInt(v, 10);
  return Number.isFinite(n) ? n : -1;
}

// "GPU memory 14.2 of 16.0 GB used", or "".
async function memoryText(deps) {
  const v = await smi("memory.used,memory.total", undefined, deps);
  if (!v) return "";
  const p = v.split(",").map((x) => parseFloat(x));
  return p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]) && p[1] > 0
    ? "GPU memory " + (p[0] / 1024).toFixed(1) + " of " + (p[1] / 1024).toFixed(1) + " GB used" : "";
}

// ---------- who holds the card's memory ----------

// rows: [{ name, luid, mb }] as gpu.ps1 prints them. The programs holding the most memory on the
// busiest card, without the model server and the desktop, at least minMB each, the top few.
function pickHolders(rows, o) {
  const opt = o || {};
  const list = Array.isArray(rows) ? rows.filter((r) => r && typeof r.name === "string" && Number.isFinite(Number(r.mb))) : [];
  if (!list.length) return [];
  const perCard = new Map();
  for (const r of list) perCard.set(r.luid, (perCard.get(r.luid) || 0) + Number(r.mb));
  let card = null;
  for (const [luid, mb] of perCard) if (card === null || mb > perCard.get(card)) card = luid;
  const skip = new Set(["dwm", "system", "idle", String(opt.serverProcess || "llama-server").toLowerCase().replace(/\.exe$/, "")]);
  const byName = new Map();
  for (const r of list) {
    if (r.luid !== card) continue;
    const key = r.name.toLowerCase();
    if (skip.has(key)) continue;
    byName.set(r.name, (byName.get(r.name) || 0) + Number(r.mb));
  }
  return [...byName.entries()].filter(([, mb]) => mb >= (opt.minMB === undefined ? 100 : opt.minMB))
    .sort((a, b) => b[1] - a[1]).slice(0, opt.top || 3).map(([name, mb]) => ({ name, mb }));
}

const formatHolders = (holders) => holders.map((h) => h.name + " (" + (h.mb / 1024).toFixed(1) + " GB)").join(", ");

async function holders(o, deps) {
  const run = (deps && deps.run) || runScript;
  try {
    const r = await run("Holders");
    if (r.code !== 0) return [];
    return pickHolders(JSON.parse(lastLine(r.stdout) || "[]"), o);
  } catch (e) { return []; }
}

module.exports = { MODES, createRouter, runScript, usedMiB, memoryText, pickHolders, formatHolders, holders, lastLine };
