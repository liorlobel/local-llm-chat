"use strict";
// The PATH (and a few tool variables) for the programs this app starts on macOS: the shell tool
// (shelltools.js) and launcher scripts (launchers.js).
//
// Why: an app started from Finder, the Dock, Spotlight or at login gets launchd's environment,
// not the user's: PATH is /usr/bin:/bin:/usr/sbin:/sbin, so brew, git and python3 from Homebrew,
// node, cargo and llama-server are "command not found" there although they work in Terminal.
// Only a login shell shows what Terminal would see (~/.zprofile for brew, ~/.zshrc for nvm and
// pyenv), so prime() asks the user's own shell once:
//  - it runs `shell -ilc script`, and the script prints PATH and a short list of variables
//    between two random marker lines, so whatever the dotfiles print around it is ignored;
//  - it has 5 s: a dotfile that waits for input, or hangs, gets its whole process group killed
//    and the fallback is used (path_helper's output plus the usual Homebrew and user folders);
//  - only PATH and ALLOWED_VARS are taken over, never the whole environment: API keys exported
//    in ~/.zshrc must not reach every command, or the model through `env`.
//  - the folders of a PATH are taken as they are, whether they exist or not (a shell does the same, and
//    ~/.local/bin or ~/.cargo/bin may be created by the next install); none is looked at on disk, because
//    a folder on a network share or a sleeping disk would stall the main process. Only the few usual
//    folders that are GUESSED (fallbackDirs) are checked, and only until the login shell has answered.
// Everything here does nothing off macOS: the functions return the environment they were given.
// The first argument of the functions that take opts is for the tests: every member defaults to
// the real thing, read when the function runs, never when the file loads.

const childProcess = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PROBE_MS = 5000;       // how long the login shell may take
const HELPER_MS = 1000;      // path_helper is a small tool: a longer wait means something is wrong with it
const DRAIN_MS = 300;        // after the shell has exited, how long its output pipe may stay open
const REPROBE_MS = 300000;   // note127() asks for a new look at most this often
const OUTPUT_CAP = 256 * 1024;
const PATH_HELPER = "/usr/libexec/path_helper";

// The variables taken over from the login shell besides PATH. Paths of tools only: no secrets.
const ALLOWED_VARS = Object.freeze([
  "MANPATH", "INFOPATH", "HOMEBREW_PREFIX", "HOMEBREW_CELLAR", "HOMEBREW_REPOSITORY",
  "JAVA_HOME", "GOPATH", "GOROOT", "CARGO_HOME", "RUSTUP_HOME", "PYENV_ROOT", "NVM_DIR",
  "VOLTA_HOME", "ANDROID_HOME", "LANG", "LC_ALL",
]);

// What the first look found (result: { entries, vars, source }), whether a look is under way,
// and when note127() last asked for one. initial is the promise of the first look.
let state = { initial: null, result: null, running: false, lastReprobe: -Infinity };

function homeDir() {
  try { return os.homedir(); } catch (e) { return ""; }
}

function settings(opts) {
  const o = opts && typeof opts === "object" ? opts : {};
  return {
    platform: o.platform || process.platform,
    spawn: o.spawn || ((...args) => childProcess.spawn(...args)),
    kill: o.kill || ((pid, signal) => process.kill(pid, signal)),
    env: o.env || process.env,
    exists: o.exists || ((p) => fs.existsSync(p)),
    home: typeof o.home === "string" ? o.home : homeDir(),
    now: o.now || Date.now,
    timeoutMs: o.timeoutMs > 0 ? o.timeoutMs : PROBE_MS,
    shell: o.shell,
  };
}

// ---------- pure helpers ----------

// The absolute folders of the lists, in order, each once. A relative entry would mean "the current
// folder" and an empty one too, so both are dropped; so is a folder that is not there, but only when
// exists is given (the PATH of a shell is taken without it: see the header).
function merge(lists, exists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const raw of list) {
      if (typeof raw !== "string" || !path.posix.isAbsolute(raw)) continue;
      const dir = raw.length > 1 ? raw.replace(/\/+$/, "") || "/" : raw;
      if (seen.has(dir)) continue;
      if (exists && !exists(dir)) continue;
      seen.add(dir);
      out.push(dir);
    }
  }
  return out;
}

// first and second are PATH strings (or arrays of folders): the result keeps the order of first,
// then second, and each existing absolute folder once.
function mergePath(first, second, exists, sep = ":") {
  const split = (x) => (Array.isArray(x) ? x : String(x == null ? "" : x).split(sep));
  return merge([split(first), split(second)], exists).join(sep);
}

// The folders a Mac user usually has tools in, that exist: Homebrew (Apple silicon first, then
// Intel), pip's and pipx's, cargo, go and bun.
function fallbackDirs(home, exists) {
  const dirs = ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin"];
  if (home) for (const rel of [".local/bin", ".cargo/bin", "go/bin", ".bun/bin"]) dirs.push(path.posix.join(home, rel));
  return dirs.filter((dir) => exists(dir));
}

// The script the login shell runs: it prints its PATH and the allowed variables that are set,
// one NAME=value line each, between a start and an end line made from the random marker. printf,
// not echo: zsh's echo reads backslashes in a value. Fish has other syntax and a list for PATH.
function buildProbeScript(marker, names, kind) {
  const begin = marker + "-begin";
  const end = marker + "-end";
  if (kind === "fish") {
    return [
      "printf '%s\\n' " + begin,
      "printf 'PATH=%s\\n' (string join : $PATH)",
      ...names.map((n) => "if set -q " + n + "; printf '" + n + "=%s\\n' (string join : $" + n + "); end"),
      "printf '%s\\n' " + end,
    ].join("\n");
  }
  return [
    "printf '%s\\n' " + begin,
    "printf 'PATH=%s\\n' \"$PATH\"",
    ...names.map((n) => "[ -n \"${" + n + "-}\" ] && printf '" + n + "=%s\\n' \"$" + n + "\"; :"),
    "printf '%s\\n' " + end,
  ].join("\n");
}

// The PATH and the allowed variables out of the shell's output: { path, vars } from the last
// block between the marker lines, or null when there is none (the dotfiles ended the shell, or
// it was cut short) or it has no PATH. Lines of the block for other names are ignored.
function parseProbe(text, marker) {
  const s = String(text == null ? "" : text);
  const begin = marker + "-begin";
  const from = s.lastIndexOf(begin);
  if (from === -1) return null;
  const to = s.indexOf(marker + "-end", from);
  if (to === -1) return null;
  let found = null;
  const vars = {};
  for (const line of s.slice(from + begin.length, to).split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const name = line.slice(0, eq);
    const value = line.slice(eq + 1);
    if (!value || value.includes("\0")) continue;
    if (name === "PATH") { if (found === null) found = value; } else if (ALLOWED_VARS.includes(name)) vars[name] = value;
  }
  return found === null ? null : { path: found, vars };
}

// The folders in path_helper -s output: PATH="a:b:c"; export PATH;
function parsePathHelper(text) {
  const m = /^\s*PATH="([^"]*)"/m.exec(String(text == null ? "" : text));
  return m ? m[1].split(":") : [];
}

// ---------- looking ----------

// The environment of the login shell: the app's own, quieter. TERM=dumb stops prompt and colour
// plugins, the two others stop oh-my-zsh from asking about updates and about insecure folders;
// the variables meant for this app would change the node programs that dotfiles start.
function probeEnv(env) {
  const out = Object.assign({}, env, { TERM: "dumb", DISABLE_AUTO_UPDATE: "true", ZSH_DISABLE_COMPFIX: "true" });
  delete out.ELECTRON_RUN_AS_NODE;
  delete out.NODE_OPTIONS;
  return out;
}

// The user's own shell: the one the account says, when that is a program there, else zsh (the
// default since macOS 10.15).
function loginShell(o) {
  if (o.shell) return o.shell;
  let shell = null;
  try { shell = os.userInfo().shell; } catch (e) { /* no account entry for this user */ }
  return typeof shell === "string" && path.posix.isAbsolute(shell) && o.exists(shell) ? shell : "/bin/zsh";
}

function killChild(child, o, group) {
  try {
    if (group && child.pid) o.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch (e) { /* it is gone already */ }
}

// Runs a program and resolves with the last OUTPUT_CAP bytes of its stdout (as text) when it has
// ended or after ms, whichever comes first: a program still running then is killed, a detached one
// with its whole process group. It never rejects: a program that cannot be started gives "".
function capture(o, exe, args, spawnOptions, ms) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let child = null;
    let exited = false;
    let done = false;
    let timer = null;
    let drain = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(drain);
      if (child && !exited) killChild(child, o, spawnOptions.detached === true);
      resolve(Buffer.concat(chunks).subarray(-OUTPUT_CAP).toString("utf8"));
    };
    try {
      child = o.spawn(exe, args, spawnOptions);
    } catch (e) {
      resolve("");
      return;
    }
    timer = setTimeout(finish, ms);
    child.on("error", finish);
    // A background process that a dotfile started can hold the pipe open for hours: the shell's
    // own exit ends the wait after a short drain.
    child.on("exit", () => { exited = true; drain = setTimeout(finish, DRAIN_MS); });
    child.on("close", finish);
    child.stdout.on("data", (buf) => {
      const b = Buffer.from(buf);
      chunks.push(b);
      size += b.length;
      // The block is at the end of the output, so it is the end that is kept.
      if (size > 2 * OUTPUT_CAP) {
        const tail = Buffer.concat(chunks).subarray(-OUTPUT_CAP);
        chunks.length = 0;
        chunks.push(tail);
        size = tail.length;
      }
    });
    child.stdout.on("error", () => { /* what was read is kept */ });
    // Not read, but drained: a full pipe would stall the shell.
    if (child.stderr) {
      child.stderr.on("data", () => {});
      child.stderr.on("error", () => {});
    }
  });
}

// What the user's login shell says its PATH is: { entries, vars, source: "probe" }, or null.
async function probe(o) {
  const exe = loginShell(o);
  const kind = path.posix.basename(exe);
  // Other shells (tcsh, nu, dash...) have other ways to say it; they get the fallback.
  if (kind !== "zsh" && kind !== "bash" && kind !== "fish") return null;
  const marker = crypto.randomBytes(12).toString("hex");
  const text = await capture(o, exe, ["-ilc", buildProbeScript(marker, ALLOWED_VARS, kind)], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: probeEnv(o.env),
  }, o.timeoutMs);
  const got = parseProbe(text, marker);
  if (!got) return null;
  const entries = merge([got.path.split(":")]);
  return entries.length ? { entries, vars: got.vars, source: "probe" } : null;
}

// When the login shell could not be asked: what a login shell adds on its own (path_helper reads
// /etc/paths and /etc/paths.d), then the usual folders.
async function fallback(o) {
  let helper = [];
  if (o.exists(PATH_HELPER)) {
    helper = parsePathHelper(await capture(o, PATH_HELPER, ["-s"], { stdio: ["ignore", "pipe", "ignore"], env: o.env }, HELPER_MS));
  }
  // Homebrew's folders come before Apple's, as in a Terminal (brew shellenv puts them first) and as in
  // pathNow() before the look is over; the guessed folders are the only ones checked on disk.
  const guessed = fallbackDirs(o.home, o.exists);
  const brew = guessed.filter((dir) => dir.startsWith("/opt/homebrew/"));
  return { entries: merge([brew, helper, guessed]), vars: {}, source: "fallback" };
}

// One look, the first or a later one. Never rejects. A later look that found nothing does not
// replace what an earlier one found.
async function look(o) {
  state.running = true;
  try {
    const found = (await probe(o)) || (await fallback(o));
    if (found.source === "probe" || !state.result || state.result.source !== "probe") state.result = found;
  } catch (e) {
    /* the PATH stays as it was */
  } finally {
    state.running = false;
  }
}

// ---------- the module ----------

// Starts the first look (once) and returns its promise: it resolves when the look is over, at
// once off macOS, and never rejects.
function prime(opts) {
  const o = settings(opts);
  if (o.platform !== "darwin") return Promise.resolve();
  if (!state.initial) state.initial = look(o);
  return state.initial;
}

// The best PATH known now, without waiting: the login shell's when the look is over, else the
// usual folders, each followed by the PATH the app has itself.
function pathNow(opts) {
  const o = settings(opts);
  if (o.platform !== "darwin") return String(o.env.PATH || "");
  const known = state.result ? state.result.entries : fallbackDirs(o.home, o.exists);
  return mergePath(known, o.env.PATH);
}

// pathNow() once the first look is over (at most the probe's time limit and path_helper's).
async function userPath(opts) {
  await prime(opts);
  return pathNow(opts);
}

// base with the PATH of pathNow() and, only where base has none, the variables the login shell
// had. Off macOS a copy of base.
function envFor(base, opts) {
  const env = Object.assign({}, base);
  const o = settings(opts);
  if (o.platform !== "darwin") return env;
  const dirs = pathNow(Object.assign({}, opts, { env }));
  if (dirs) env.PATH = dirs;
  if (state.result) {
    for (const name of Object.keys(state.result.vars)) if (env[name] === undefined) env[name] = state.result.vars[name];
  }
  return env;
}

// A command ended with exit code 127 (not found): a tool may have been installed since the first
// look, so ask for another one, but at most every REPROBE_MS and never while one is under way.
function note127(opts) {
  const o = settings(opts);
  if (o.platform !== "darwin" || state.running) return;
  const t = o.now();
  if (t - state.lastReprobe < REPROBE_MS) return;
  state.lastReprobe = t;
  const again = look(o);
  if (!state.initial) state.initial = again;
}

// For the tests: forget everything.
function _reset() {
  state = { initial: null, result: null, running: false, lastReprobe: -Infinity };
}

module.exports = {
  prime, userPath, pathNow, envFor, note127,
  parseProbe, mergePath, fallbackDirs, ALLOWED_VARS,
  buildProbeScript, parsePathHelper, // for the tests
  _reset,
};
