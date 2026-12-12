"use strict";
// Loading models from the chat: starts, switches and stops the local llama-server by running the
// launcher scripts the user already has (for example start-inkling.ps1), the way the LLM Tray
// indicator does. The list of launchers is launchers.json in the app's data folder:
//
//   { "port": 8080,
//     "launchers": [ { "name": "Inkling-2-Mini", "script": "C:\\Users\\me\\llm\\start-inkling.ps1", "args": ["-NoPrompt"] } ] }
//
// Per launcher: name, script (absolute, or relative to launchers.json), args (a list, or one string),
// and optionally id, match (text that tells this model's file name from the others in the server's
// model list; the first word of the name by default) and log (the server's log file name).
// Top level, optionally: port (8080), serverProcess ("llama-server"), logDir.
//
// On a Mac a launcher is a shell script (.sh, .zsh, .command), a PowerShell script (.ps1, needs
// pwsh), a Python script (.py) or any file that can be run (chmod +x); "~/" and "$HOME/" mean the
// home folder. An entry may also have "env" (names and values added to what the script starts
// with) and the top level a "path" list (folders put first in its PATH).
//
// What comes from the page is only a launcher's id; the script and its arguments always come from
// the file, which is edited by hand (Settings opens it), so a page cannot make this run anything.
//
// Everything that touches the system (netstat, taskkill, starting the script, asking the server) is
// in `sys`, so the logic can be tested with fakes; defaultSys is the Windows implementation on
// Windows and the macOS one (lsof, ps, signals) on a Mac, made by makeSys.

const fs = require("fs");
const path = require("path");
const net = require("net");
const { spawn, execFile } = require("child_process");

const BUSY = new Set(["stopping", "starting", "loading"]);
const POLL_MS = 1000;
const READY_TIMEOUT_MS = 15 * 60 * 1000;
const STOP_WAIT_MS = 20000;
// macOS: how long a server may take to end after SIGTERM before it is killed, how long to wait for
// the process to be really gone (a Mac gives the model's memory back only then), and how often to look.
const MAC_GRACE_MS = 3000;
const MAC_GONE_MS = 5000;
const MAC_LOOK_MS = 100;
const MAC_PROBE_MS = 300;

// "Qwen4-35B-A3B" -> "qwen4"
function slug(name) {
  const m = /[A-Za-z0-9]+/.exec(String(name));
  return (m ? m[0] : String(name).trim()).toLowerCase();
}

// A command line to a list: spaces separate, double quotes group.
function splitArgs(s) {
  const out = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(String(s)))) out.push(m[1] !== undefined ? m[1] : m[2]);
  return out;
}

// A launcher that cannot be started on this system, with the reason in words (launchCommand throws it).
class LauncherError extends Error {
  constructor(message) { super(message); this.name = "LauncherError"; }
}

// "~", "~/x", "$HOME/x" and "${HOME}/x" mean the home folder in a launchers.json written for a Mac.
function expandHome(p, home, P) {
  const m = /^(?:~|\$HOME|\$\{HOME\})(\/.*)?$/.exec(p);
  return m && home ? P.join(home, m[1] || "") : p;
}

// A path written for Windows: a drive letter, or backslashes.
const isWindowsPath = (s) => /^[A-Za-z]:[\\/]/.test(s) || s.indexOf("\\") !== -1;

// An entry's own environment: names that are valid and values that are text; the rest is named in warnings.
function ownEnv(raw, where, warnings) {
  if (raw === undefined) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) { warnings.push(where + ": env must be an object of names and text values"); return null; }
  const env = {};
  for (const k of Object.keys(raw)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof raw[k] === "string") env[k] = raw[k];
    else warnings.push(where + ": env " + k + " is left out (a name of letters, digits and _, and a text value)");
  }
  return env;
}

// On a Mac the list starts empty: the Windows defaults name one user's own scripts, and a first
// launchers.json is written by openFile with an example.
function defaultLaunchers(home, platform) {
  if (platform === "darwin") return [];
  const llm = path.join(home, "llm");
  return [
    { name: "Qwen4-35B-A3B", script: path.join(llm, "start-qwen4.ps1"), args: ["-Files", "-Ctx", "147456"] },
    // -NoPrompt: where the script would ask "Continue anyway?" about VRAM, refuse and say why.
    { name: "Inkling-2-Mini", script: path.join(llm, "start-inkling.ps1"), args: ["-NoPrompt"] },
  ];
}

// A file saved with a byte order mark (Windows PowerShell 5.1's -Encoding UTF8, older editors)
// starts with this character, which JSON.parse refuses.
const BOM = String.fromCharCode(0xfeff);

// The file's text to the settings in use. Entries that cannot work are left out and named in warnings.
// opts is for a Mac ({ platform: "darwin", home }): ~ and $HOME are the home folder, a path written
// for Windows is named in a warning (its launcher is listed but not started), and an entry may bring
// its own "env" and the file a "path" list. Without opts nothing differs from Windows. opts.pathApi
// is the path module of that system (a test on another system passes path.posix).
function parseConfig(text, baseDir, opts) {
  const mac = !!opts && opts.platform === "darwin";
  const P = (opts && opts.pathApi) || path;
  const here = (s) => (mac ? expandHome(s, opts.home, P) : s);
  const cfg = { port: 8080, serverProcess: "llama-server", logDir: "", launchers: [], warnings: [], error: "" };
  if (mac) cfg.path = [];
  let j;
  const body = String(text).charAt(0) === BOM ? String(text).slice(1) : text;
  try { j = JSON.parse(body); } catch (e) { cfg.error = "launchers.json is not valid JSON: " + e.message; return cfg; }
  if (!j || typeof j !== "object" || Array.isArray(j)) { cfg.error = "launchers.json must hold an object with a \"launchers\" list."; return cfg; }
  if (j.port !== undefined) {
    if (Number.isInteger(j.port) && j.port >= 1 && j.port <= 65535) cfg.port = j.port;
    else cfg.warnings.push("port must be a whole number from 1 to 65535; using 8080");
  }
  if (typeof j.serverProcess === "string" && j.serverProcess.trim()) cfg.serverProcess = j.serverProcess.trim();
  if (typeof j.logDir === "string" && j.logDir.trim()) {
    const dir = j.logDir.trim();
    if (mac && isWindowsPath(dir)) cfg.warnings.push("logDir " + dir + " is a Windows path and cannot be used on this Mac; the usual logs folder is used");
    else cfg.logDir = P.resolve(baseDir, here(dir));
  }
  if (mac && Array.isArray(j.path)) {
    for (const d of j.path) {
      const dir = typeof d === "string" ? here(d.trim()) : "";
      if (dir && P.isAbsolute(dir) && !isWindowsPath(dir)) cfg.path.push(dir);
      else cfg.warnings.push("path " + JSON.stringify(d) + " is not the full path of a folder; it is left out");
    }
  }
  const list = Array.isArray(j.launchers) ? j.launchers : [];
  const seen = new Set();
  list.forEach((e, i) => {
    const where = "launcher " + (i + 1);
    if (!e || typeof e !== "object") { cfg.warnings.push(where + " is not an object"); return; }
    const name = typeof e.name === "string" ? e.name.trim() : "";
    const script = typeof e.script === "string" ? e.script.trim() : "";
    if (!name || !script) { cfg.warnings.push(where + " needs a name and a script"); return; }
    let id = slug(typeof e.id === "string" && e.id.trim() ? e.id : name);
    for (let n = 2; seen.has(id); n++) id = slug(typeof e.id === "string" && e.id.trim() ? e.id : name) + "-" + n;
    seen.add(id);
    let args = [];
    if (Array.isArray(e.args)) args = e.args.map(String);
    else if (typeof e.args === "string") args = splitArgs(e.args);
    // Only a file name: the folder is the app's to choose. Cut at either separator, whatever system parses it.
    const logName = typeof e.log === "string" ? e.log.trim().split(/[\\/]/).pop() : "";
    const full = here(script);
    const entry = {
      id, name,
      script: P.isAbsolute(full) ? full : P.resolve(baseDir, full),
      args,
      match: (typeof e.match === "string" && e.match.trim() ? e.match.trim() : slug(name)).toLowerCase(),
      log: logName && logName !== "." && logName !== ".." ? logName : slug(name) + "-server.log",
    };
    if (mac) {
      // A launchers.json copied from a Windows machine: listed, so that it is seen, but never started.
      if (isWindowsPath(script)) {
        entry.script = script;
        entry.foreign = "the script path " + script + " is for Windows and cannot run on this Mac. Change it in launchers.json.";
        cfg.warnings.push(name + ": " + entry.foreign);
      }
      const env = ownEnv(e.env, where, cfg.warnings);
      if (env) entry.env = env;
    }
    cfg.launchers.push(entry);
  });
  // The loaded model is found by looking for each entry's match in the server's model list (the
  // first word of the name unless it says otherwise), so entries that share one are hard to tell
  // apart (status prefers the one whose whole name is in the file name, but not every file is
  // named like its entry).
  const byMatch = new Map();
  for (const l of cfg.launchers) byMatch.set(l.match, (byMatch.get(l.match) || []).concat(l.name));
  for (const [m, names] of byMatch) {
    if (names.length > 1) cfg.warnings.push(names.join(", ") + " all look for \"" + m + "\" in the server's model list; give each a longer \"match\" (a part of its model file name) so that the loaded one is recognised");
  }
  return cfg;
}

// ---------- the Windows implementation of what touches the system ----------

function run(file, args, timeout) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: timeout || 8000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ err, stdout: String(stdout || ""), stderr: String(stderr || "") }));
  });
}

// PowerShell 7 (pwsh.exe): in its usual folders, then in the first folder of PATH that has it
// (a Store, scoop or portable install, the way the shell tool finds it; only absolute local
// folders count, so that a relative entry cannot mean the current folder and an unreachable
// share cannot stall this). Else Windows PowerShell 5.1, which ships with Windows.
function findPwsh(opts) {
  if (opts && opts.platform === "darwin") return findPwshMac(opts);
  for (const p of [
    path.join(process.env.ProgramFiles || "C:\\Program Files", "PowerShell", "7", "pwsh.exe"),
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "PowerShell", "7", "pwsh.exe"),
  ]) if (isThere(p)) return p;
  for (const raw of String(process.env.PATH || "").split(path.delimiter)) {
    const dir = raw.trim().replace(/^"(.*)"$/, "$1");
    if (!dir || !path.isAbsolute(dir) || /^[\\/]{2}/.test(dir)) continue;
    const exe = path.join(dir, "pwsh.exe");
    if (isThere(exe)) return exe;
  }
  return "powershell.exe";
}

// PowerShell 7 on a Mac (Homebrew, the .pkg, a tarball), then PATH; "" when it is not there: Windows
// PowerShell does not exist here, so there is no fallback.
const MAC_PWSH = ["/opt/homebrew/bin/pwsh", "/usr/local/bin/pwsh", "/usr/local/microsoft/powershell/7/pwsh"];
function findPwshMac(opts) {
  const exists = opts.exists || fs.existsSync;
  for (const p of MAC_PWSH) if (exists(p)) return p;
  return findOnPath("pwsh", opts, exists);
}

// The first folder of PATH (opts.pathVar, else what shellenv.js knows: an app started from the Dock
// has a short one) that holds `name`, after the folders of opts.pathFirst (what a launcher has
// first on its own PATH: the "path" list and the entry's env.PATH). Only absolute folders count: a
// relative one would mean the current folder.
function findOnPath(name, opts, exists) {
  let dirs = opts.pathVar;
  if (typeof dirs !== "string") {
    try { dirs = require("./shellenv").pathNow(); } catch (e) { dirs = process.env.PATH; }
  }
  if (typeof opts.pathFirst === "string" && opts.pathFirst) dirs = opts.pathFirst + ":" + String(dirs || "");
  for (const dir of String(dirs || "").split(":")) {
    if (!dir.startsWith("/")) continue;
    const exe = path.posix.join(dir, name);
    if (exists(exe)) return exe;
  }
  return "";
}

// python3 for a .py launcher. /usr/bin/python3 on a Mac without the developer tools is only a stub
// that opens an install dialog, so it counts only when the tools are there.
function findPython(opts) {
  const exists = opts.exists || fs.existsSync;
  const tools = () => exists("/Library/Developer/CommandLineTools/usr/bin/python3") || exists("/Applications/Xcode.app/Contents/Developer/usr/bin/python3");
  return findOnPath("python3", opts, (p) => exists(p) && (p !== "/usr/bin/python3" || tools()));
}

// Whether the entry is there, without following it: the pwsh.exe of a Microsoft Store install is
// an app-execution alias (a link in WindowsApps) that cannot be opened to be looked at, so
// fs.existsSync says false for it, though it runs. The shell tool (shelltools.js findPwsh) asks
// the same question through this function, so that both find the same pwsh.exe.
function isThere(p) {
  try { fs.lstatSync(p); return true; } catch (e) { return false; }
}

// The command that runs a launcher: PowerShell for .ps1, cmd for .cmd/.bat, anything else directly.
// A .ps1 is the user's own script, listed in launchers.json: it runs with the execution policy
// set to Bypass for this process only, because a stock Windows (policy Restricted) would refuse
// it under Windows PowerShell 5.1 and the model would never load.
function commandFor(script, args, opts) {
  if (opts && opts.platform === "darwin") return macCommand(script, args, opts);
  const ext = path.extname(script).toLowerCase();
  if (ext === ".ps1") return { file: findPwsh(), args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, ...args] };
  if (ext === ".cmd" || ext === ".bat") return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/c", "call", script, ...args] };
  return { file: script, args };
}

// How a launcher is started so that it keeps running when this app quits and still writes its logs.
// A process started "detached" has no console, and PowerShell (7 and 5.1 alike) then ends at once
// with exit code 0 without running the script and without a word in the logs: the model never
// loaded and nothing said why. Started the other way (not detached) the launcher would be in the
// job object that Node puts every child in, and it would end with this app. So a PowerShell
// launcher is started by cmd's `start /b /wait`: cmd belongs to the job, but what cmd starts
// does not (the job lets its children break away), so PowerShell gets a console, its output goes
// to the log files, and it goes on when the app closes. Its exit code does not come back (start
// /wait reports 0), so a launcher that fails is told by its logs, not by handle.code. The folder it
// starts in is the script's folder, except on a network share (\\server\share): cmd cannot start
// there, falls back to C:\Windows and says so in the error log, so such a script uses $PSScriptRoot.
// The line is built here, not left to Node's quoting, because cmd does not read quotes the way
// Node writes them. A quote or a % in any part cannot be passed on safely (cmd expands % even
// inside quotes), so such a launcher is refused with a message that says which.
function launchCommand(script, args, opts) {
  if (opts && opts.platform === "darwin") {
    const c = macCommand(script, args, opts);
    return { file: c.file, args: c.args, detached: true, verbatim: false };
  }
  const cmd = commandFor(script, args);
  if (path.extname(script).toLowerCase() !== ".ps1") return { file: cmd.file, args: cmd.args, detached: true, verbatim: false };
  const parts = [cmd.file].concat(cmd.args);
  for (const p of parts) {
    if (/["%\r\n\0]/.test(p)) throw new Error("A launcher path or argument contains a quote, a % or a line break (" + JSON.stringify(p).slice(0, 80) + "), which Windows cannot pass on safely. Remove it from launchers.json.");
  }
  // Backslashes before the closing quote are doubled, or PowerShell would read them as an escaped quote.
  const quoted = parts.map((p) => '"' + p.replace(/(\\+)$/, "$1$1") + '"').join(" ");
  return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/v:off", "/s", "/c", '"start "" /b /wait ' + quoted + '"'], detached: false, verbatim: true };
}

// What runs a launcher on a Mac, by the kind of file. A refusal is a LauncherError with the reason,
// thrown before anything is unloaded: a shell script is run by the system's shells (/bin/bash is bash
// 3.2; the shebang is not used), PowerShell and Python scripts by their programs (only when found),
// any other file by itself, which needs the executable bit. Files for Windows are refused.
// opts: platform, exists (is the file there), access (throws when the file cannot be run), pathVar,
// pathFirst (folders searched before PATH for pwsh and python3).
const WINDOWS_FILES = new Set([".cmd", ".bat", ".exe", ".msi"]);
function macCommand(script, args, opts) {
  const P = path.posix;
  const ext = P.extname(script).toLowerCase();
  const name = P.basename(script);
  if (WINDOWS_FILES.has(ext)) {
    throw new LauncherError(name + " is a Windows file (" + ext + "). On a Mac a launcher is a shell script (.sh, .zsh, .command), a PowerShell script (.ps1, needs pwsh), a Python script (.py) or an executable file.");
  }
  if (ext === ".ps1") {
    const pwsh = findPwsh(opts);
    if (!pwsh) throw new LauncherError(name + " needs PowerShell 7 (pwsh), which was not found. Install it (brew install powershell), add its folder to \"path\" in launchers.json, or use a .sh script.");
    return { file: pwsh, args: ["-NoProfile", "-NonInteractive", "-File", script, ...args] };
  }
  if (ext === ".sh") return { file: "/bin/bash", args: [script, ...args] };
  if (ext === ".zsh" || ext === ".command") return { file: "/bin/zsh", args: [script, ...args] };
  if (ext === ".py") {
    const python = findPython(opts);
    if (!python) throw new LauncherError(name + " needs python3, which was not found. Install it (brew install python) or add its folder to \"path\" in launchers.json.");
    return { file: python, args: [script, ...args] };
  }
  const access = opts.access || ((p) => fs.accessSync(p, fs.constants.X_OK));
  try { access(script); } catch (e) {
    throw new LauncherError(name + " cannot be run: it is not marked as executable. In Terminal: chmod +x " + shellQuote(script));
  }
  return { file: script, args };
}

// A path as one word for a shell, for a command the user is told to type.
const shellQuote = (s) => (/^[A-Za-z0-9_.\/~@%+=:,-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'");

// The process id that listens on `port`, from what `netstat -ano` printed: the pid; 0 when it ran
// and nothing listens there; null when it did not run or did not finish (timeout, blocked,
// killed), so that "could not tell" is never taken for "nobody there". A listening socket is the
// one whose remote address ends in :0, whatever language Windows prints the state in (German
// has ABHOEREN with an umlaut, Spanish ESCUCHANDO); BOUND, a socket that does not listen yet,
// has the same remote address.
function listenerFrom(r, port) {
  for (const line of String(r.stdout).split(/\r?\n/)) {
    const m = /^\s*TCP\s+\S*:(\d+)\s+\S*:0\s+(\S.*?)\s+(\d+)\s*$/.exec(line);
    if (m && Number(m[1]) === port && !/^BOUND$/i.test(m[2])) return Number(m[3]);
  }
  return r.err ? null : 0;
}

// macOS: the process ids that lsof printed for a port (-Fp prints one "p<pid>" line per process).
// [] when nothing listens (lsof exits with 1 and prints nothing), null when it could not say
// (missing, timed out, killed), so that "could not tell" is never taken for "nobody there".
function listenerFromLsof(r) {
  const pids = [];
  for (const line of String(r.stdout).split(/\r?\n/)) {
    const m = /^p(\d+)$/.exec(line.trim());
    if (m && !pids.includes(Number(m[1]))) pids.push(Number(m[1]));
  }
  if (pids.length || !r.err) return pids;
  return r.err.code === 1 && !r.err.killed && !r.err.signal ? [] : null;
}

// Whether the process image is the server: the names are compared without the folder (ps prints
// the full path on a Mac), without .exe and without regard to case. One function for the manager
// and the status icon, so that both say the same.
function imageMatches(serverProcess, image) {
  const name = (s) => String(s).toLowerCase().replace(/\.exe$/, "");
  const img = String(image);
  return name(img.slice(img.lastIndexOf("/") + 1)) === name(serverProcess);
}

// Whether something accepts a connection on host:port, for the cases lsof cannot settle: "open",
// "closed" (refused, or the address is not on this Mac, as ::1 with IPv6 off) or "unknown" (no
// answer in time, or any other error).
function probe(port, host, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const s = net.connect({ port, host });
    const end = (r) => { if (done) return; done = true; clearTimeout(timer); s.destroy(); resolve(r); };
    const timer = setTimeout(() => end("unknown"), timeoutMs || MAC_PROBE_MS);
    s.once("connect", () => end("open"));
    s.once("error", (e) => end(e && /^(ECONNREFUSED|EADDRNOTAVAIL|EAFNOSUPPORT|ENETUNREACH)$/.test(e.code) ? "closed" : "unknown"));
  });
}

// ready | loading (the server answers 503 while it loads) | other | down
async function serverHealth(port) {
  try {
    const res = await fetch("http://127.0.0.1:" + port + "/health", { signal: AbortSignal.timeout(2000) });
    return res.status === 200 ? "ready" : res.status === 503 ? "loading" : "other";
  } catch (e) { return "down"; }
}
async function serverModels(port) {
  try {
    const res = await fetch("http://127.0.0.1:" + port + "/v1/models", { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    const j = await res.json();
    return Array.isArray(j.data) ? j.data.map((m) => m && m.id).filter((x) => typeof x === "string") : null;
  } catch (e) { return null; }
}

// What touches the system on macOS: lsof for the port, ps for the program, signals to end it. d
// holds replacements for tests (run, connect, signal, spawn, launch for the file checks, and the
// clock). sys is the whole object, so that a test that swaps its sleep or now is obeyed here too.
function macMethods(sys, d) {
  const exec = d.run || run;
  const connect = d.connect || probe;
  const sendSignal = d.signal || ((pid, sig) => process.kill(pid, sig));
  const spawnChild = d.spawn || spawn;
  const spawned = new Set();                         // the launchers this app started and still runs
  const alive = (pid) => {
    try { sendSignal(pid, 0); return true; } catch (e) { return !!e && e.code === "EPERM"; }
  };
  const m = {
    launchOpts: Object.assign({ platform: "darwin" }, d.launch),

    // The process ids that listen on a TCP port: [] for none, null when that could not be told. Two
    // quick connections come first, as the idle poll asks every few seconds and lsof is slow: when
    // both refuse, nobody listens. lsof lists only the user's own programs, so an empty answer
    // while the port does answer is a program it cannot show, which is "could not tell".
    async listenerPids(port) {
      const [v4, v6] = await Promise.all([connect(port, "127.0.0.1"), connect(port, "::1")]);
      if (v4 === "closed" && v6 === "closed") return [];
      const pids = listenerFromLsof(await exec("/usr/sbin/lsof", ["-nP", "-iTCP:" + port, "-sTCP:LISTEN", "-Fp"], 5000));
      if (pids === null) return null;
      return pids.length || (v4 !== "open" && v6 !== "open") ? pids : null;
    },
    async listenerPid(port) {
      const pids = await m.listenerPids(port);
      return pids === null ? null : pids[0] || 0;
    },
    // ps prints the full path of the program.
    async imageName(pid) {
      const r = await exec("/bin/ps", ["-p", String(pid), "-o", "comm="], 5000);
      return r.stdout.trim().split(/\r?\n/)[0] || "";
    },
    // SIGTERM, then SIGKILL when it has not ended within the grace time. The whole group (-pid) only
    // for a launcher this app started (it leads a group of its own): a pid that lsof found is never
    // taken for a group, so nothing else is signalled by a guess. Gone already is a success.
    async kill(pid, tree) {
      const target = tree && spawned.has(pid) ? -pid : pid;
      const send = (sig) => {
        try { sendSignal(target, sig); return true; } catch (e) {
          if (e && e.code === "ESRCH") return false;
          if (e && e.code === "EPERM") throw new Error("Not allowed to stop process " + pid + " (it belongs to another user)");
          throw e;
        }
      };
      if (!send("SIGTERM")) return;
      const t0 = sys.now();
      while (alive(pid) && sys.now() - t0 < MAC_GRACE_MS) await sys.sleep(MAC_LOOK_MS);
      if (alive(pid)) send("SIGKILL");
    },
    // The memory of a model is given back when its process is gone, not when the signal is sent.
    async waitGone(pid) {
      const t0 = sys.now();
      while (alive(pid)) {
        if (sys.now() - t0 >= MAC_GONE_MS) return false;
        await sys.sleep(MAC_LOOK_MS);
      }
      return true;
    },
    // Detached (a group of its own, no terminal), its output in the log files, and unref'd, so that
    // it goes on when the app quits. Returns { pid, exited, code, signal } as it goes.
    spawnLauncher({ script, args, cwd, env, outPath, errPath }) {
      const handle = { pid: 0, exited: false, code: null, signal: null };
      let out = -1;
      let err = -1;
      try {
        out = fs.openSync(outPath, "w");
        err = fs.openSync(errPath, "w");
        // After the log files, as on Windows: a launcher that cannot run and a missing log folder
        // are then reported in the same order on every system.
        // The interpreter is looked for where the launcher's PATH has its folders first, so that what
        // start() accepted (see macPathFirst) is found here too.
        const own = env && typeof env.PATH === "string" && env.PATH ? Object.assign({}, m.launchOpts, { pathFirst: env.PATH }) : m.launchOpts;
        const cmd = launchCommand(script, args, own);
        const child = spawnChild(cmd.file, cmd.args, { cwd, env, detached: true, stdio: ["ignore", out, err] });
        handle.pid = child.pid;
        if (child.pid) spawned.add(child.pid);
        child.on("exit", (code, sig) => { handle.exited = true; handle.code = code; handle.signal = sig; spawned.delete(child.pid); });
        child.on("error", (e) => { handle.exited = true; handle.error = e.message; spawned.delete(child.pid); });
        child.unref();
      } finally {
        if (out >= 0) fs.closeSync(out);
        if (err >= 0) fs.closeSync(err);
      }
      return handle;
    },
  };
  return m;
}

// The Windows implementation, and the one that Linux gets without using it (a Linux system is not
// supported: its methods are never called).
const winMethods = {
  // The process id that listens on a TCP port, 0 for none, null when that could not be told.
  async listenerPid(port) {
    return listenerFrom(await run("netstat.exe", ["-ano"]), port);
  },
  async imageName(pid) {
    const r = await run("tasklist.exe", ["/FI", "PID eq " + pid, "/FO", "CSV", "/NH"]);
    const m = /^"([^"]+)"/.exec(r.stdout.trim());
    return m ? m[1] : "";
  },
  async kill(pid, tree) {
    await run("taskkill.exe", ["/PID", String(pid), "/F"].concat(tree ? ["/T"] : []), 10000);
  },
  // Starts the launcher so that it goes on if the app closes (see launchCommand). Returns { pid, exited, code } (the code is 0 for a PowerShell launcher, whatever it ended with);
  // the pid is the one of the process to end (with its children) to end the launcher.
  spawnLauncher({ script, args, cwd, env, outPath, errPath }) {
    const cmd = launchCommand(script, args);
    const handle = { pid: 0, exited: false, code: null };
    let out = -1;
    let err = -1;
    try {
      // Both are opened inside the try: when the second cannot be (locked, no permission), the
      // first is still closed.
      out = fs.openSync(outPath, "w");
      err = fs.openSync(errPath, "w");
      const child = spawn(cmd.file, cmd.args, { cwd, env, detached: cmd.detached, windowsHide: true, windowsVerbatimArguments: cmd.verbatim, stdio: ["ignore", out, err] });
      handle.pid = child.pid;
      child.on("exit", (code) => { handle.exited = true; handle.code = code; });
      child.on("error", (e) => { handle.exited = true; handle.error = e.message; });
      child.unref();
    } finally {
      if (out >= 0) fs.closeSync(out);
      if (err >= 0) fs.closeSync(err);
    }
    return handle;
  },
};

// The system layer of a platform: the clock, asking the server, and the methods of that system.
// Only win32 and darwin are supported; d (darwin only) replaces the parts a test must not run.
function makeSys(platform, d) {
  const opts = d || {};
  const sys = {
    platform,
    supported: platform === "win32" || platform === "darwin",
    now: opts.now || (() => Date.now()),
    sleep: opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms))),
    health: serverHealth,
    models: serverModels,
  };
  return Object.assign(sys, platform === "darwin" ? macMethods(sys, opts) : winMethods);
}

// One object for the system the app runs on. It is mutable on purpose: a test replaces its parts.
const defaultSys = makeSys(process.platform);

// ---------- the launcher manager ----------

// A text file as the user's editor may have saved it: UTF-8 (with or without a byte order
// mark, which parseConfig takes off) or UTF-16 with its mark (Windows PowerShell 5.1's default).
function readText(file) {
  const b = fs.readFileSync(file);
  return b.length >= 2 && b[0] === 0xff && b[1] === 0xfe ? b.toString("utf16le") : b.toString("utf8");
}

function tailLines(file, n) {
  try {
    const text = fs.readFileSync(file, "utf8").replace(/\x1b\[[0-9;]*m/g, "");
    return text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(-n);
  } catch (e) { return []; }
}

// The launcher whose model the server lists. An entry matches when its match text is in a model
// id. Where several do (they share a first word), the one whose whole name is in the id wins
// (Qwen4-14B in Qwen4-14B-Q4_K_M.gguf, not Qwen4-35B-A3B), then the longer match text; a tie
// goes to the one listed first.
function loadedLauncher(cfg, ids) {
  const flat = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
  const served = ids.map((m) => String(m).toLowerCase());
  const servedFlat = ids.map(flat);
  let best = null;
  let bestScore = -1;
  for (const x of cfg.launchers) {
    if (!served.some((m) => m.includes(x.match))) continue;
    const whole = flat(x.name);
    const score = (whole && servedFlat.some((m) => m.includes(whole)) ? 1000 + whole.length : 0) + x.match.length;
    if (score > bestScore) { best = x; bestScore = score; }
  }
  return best;
}

function createLaunchers(deps) {
  const { userDataDir, homeDir, getWindow, dialog, shell, send, isBusy } = deps;
  const sys = deps.sys || defaultSys;
  // A fake sys that names no platform is the Windows one the tests were written for.
  const platform = deps.platform || sys.platform || "win32";
  const mac = platform === "darwin";
  const parseOpts = mac ? { platform, home: homeDir } : undefined;
  const configFile = deps.configFile || path.join(userDataDir, "launchers.json");
  const timeoutMs = deps.timeoutMs || READY_TIMEOUT_MS;
  const pollMs = deps.pollMs || POLL_MS;
  const stopWaitMs = deps.stopWaitMs || STOP_WAIT_MS;

  let state = { phase: "idle", id: "", message: "" };
  let lastGood = null;              // the settings of the last launchers.json that was read and parsed

  // The file is read each time, so an edit takes effect without restarting. With no file, the usual
  // scripts are used if they exist, and written down so that they can be edited. A file that is
  // there but cannot be read just now (locked by an editor or a scanner, no permission) is left
  // alone: it is never replaced by the usual list.
  function getConfig() {
    let text;
    try { text = readText(configFile); }
    catch (e) {
      if (!e || e.code !== "ENOENT") {
        const why = "launchers.json could not be read (" + ((e && (e.code || e.message)) || "error") + ")";
        if (lastGood) return Object.assign({}, lastGood, { warnings: lastGood.warnings.concat(why + "; the settings read before are used") });
        const cfg = parseConfig('{"launchers":[]}', path.dirname(configFile), parseOpts);
        cfg.error = why + ".";
        return cfg;
      }
      const found = defaultLaunchers(homeDir, platform).filter((l) => fs.existsSync(l.script));
      if (!found.length) return parseConfig('{"launchers":[]}', path.dirname(configFile), parseOpts);
      text = JSON.stringify({ port: 8080, launchers: found }, null, 2) + "\n";
      // "wx": only if there is still no file (an editor may have saved one a moment ago).
      try { fs.mkdirSync(path.dirname(configFile), { recursive: true }); fs.writeFileSync(configFile, text, { flag: "wx" }); } catch (e2) { /* used from memory */ }
    }
    const cfg = parseConfig(text, path.dirname(configFile), parseOpts);
    if (!cfg.error) lastGood = cfg;
    return cfg;
  }

  const unknownPort = (cfg) => "Could not tell what is using port " + cfg.port + " (" +
    (mac ? "lsof did not answer, or the program that uses it belongs to another user" : "the netstat program did not answer") + "). Nothing was changed; try again in a moment.";

  const isServerImage = (cfg, image) => imageMatches(cfg.serverProcess, image);

  // The process ids that listen on the port: [] for none, null when that could not be told. A sys
  // that lists all of them (macOS) is asked for all; the Windows one names one.
  async function listeners(cfg) {
    if (sys.listenerPids) return sys.listenerPids(cfg.port);
    const pid = await sys.listenerPid(cfg.port);
    return pid === null ? null : pid ? [pid] : [];
  }

  function setPhase(phase, l, message, cfg) {
    state = { phase, id: l ? l.id : "", message };
    send({ phase, id: l ? l.id : "", name: l ? l.name : "", message, port: cfg ? cfg.port : 0 });
  }
  function finish(phase, l, message, cfg) {
    setPhase(phase, l, message, cfg);
    state = { phase: "idle", id: "", message: "" };
  }

  async function status() {
    const cfg = getConfig();
    const out = {
      supported: !!sys.supported, platform, launchers: cfg.launchers.map((l) => ({ id: l.id, name: l.name })), port: cfg.port,
      warnings: cfg.warnings, error: cfg.error, phase: state.phase, id: state.id, message: state.message, running: null,
    };
    if (!sys.supported || !cfg.launchers.length) return out;
    const pids = await listeners(cfg);
    if (pids === null) {
      // netstat did not answer: nothing is known about the port, which is not the same as nothing on it.
      out.unknown = true;
      out.error = out.error || unknownPort(cfg);
      return out;
    }
    if (!pids.length) return out;
    const pid = pids[0];
    // Several programs can listen on one port (SO_REUSEPORT): it is the server's only when all are.
    const images = [];
    for (const p of pids) images.push(await sys.imageName(p));
    const other = images.findIndex((img) => !isServerImage(cfg, img));
    const image = images[other < 0 ? 0 : other];
    const health = await sys.health(cfg.port);
    const ids = health === "ready" ? (await sys.models(cfg.port)) || [] : [];
    let l = loadedLauncher(cfg, ids);
    if (!l && health !== "ready" && state.id) l = cfg.launchers.find((x) => x.id === state.id);
    out.running = { pid, image, health, models: ids, id: l ? l.id : "", name: l ? l.name : "", ours: other < 0 };
    if (pids.length > 1) out.running.count = pids.length;
    return out;
  }

  async function confirm(message, detail, yes) {
    const win = getWindow && getWindow();
    // A question attached to a window that is hidden or minimized would never be seen on a Mac.
    const shown = !mac || !win || ((typeof win.isVisible !== "function" || win.isVisible()) && (typeof win.isMinimized !== "function" || !win.isMinimized()));
    const r = await dialog.showMessageBox(win && shown ? win : undefined, {
      type: "question", buttons: [yes, "Cancel"], defaultId: 1, cancelId: 1, noLink: true, message, detail,
    });
    return r.response === 0;
  }

  // Ends the server on the port. A launcher that has not made a server is ended by launch().
  async function stopServer(cfg) {
    const pids = await listeners(cfg);
    if (pids === null) throw new Error(unknownPort(cfg));
    if (!pids.length) return;
    const images = [];
    for (const p of pids) images.push(await sys.imageName(p));
    const other = images.findIndex((img) => !isServerImage(cfg, img));
    if (other >= 0) throw new Error("Port " + cfg.port + " is used by " + (images[other] || "another program") + ", not " + cfg.serverProcess + ". It was not touched.");
    for (const p of pids) await sys.kill(p, false);
    // A Mac gives the memory back when the process is gone: it is waited for, not assumed.
    if (sys.waitGone) {
      for (const p of pids) if (!(await sys.waitGone(p))) throw new Error("The server (pid " + p + ") is still running after it was told to end.");
    }
    const t0 = sys.now();
    while (sys.now() - t0 < stopWaitMs) {
      // [] is a free port; null is netstat failing, which says nothing, so the wait goes on.
      const now = await listeners(cfg);
      if (now !== null && !now.length) return;
      await sys.sleep(Math.min(500, pollMs));
    }
    throw new Error("The server (pid " + pids[0] + ") did not end within " + Math.round(stopWaitMs / 1000) + " seconds.");
  }

  // What a launcher on a Mac starts with: the environment a Terminal would have (an app started
  // from the Dock has a short PATH, see shellenv.js), then the entry's own env, then the folders of
  // the top-level "path" first in PATH; the log file the app asked for always wins.
  async function macEnv(cfg, l, logs) {
    let senv = deps.shellenv;
    if (!senv) { try { senv = require("./shellenv"); } catch (e) { senv = null; } }
    if (senv && typeof senv.prime === "function") { try { await senv.prime(); } catch (e) { /* the usual folders are used */ } }
    const env = senv && typeof senv.envFor === "function" ? senv.envFor(process.env) : Object.assign({}, process.env);
    Object.assign(env, l.env);
    if (cfg.path && cfg.path.length) env.PATH = cfg.path.concat(env.PATH ? [env.PATH] : []).join(":");
    env.LLAMA_ARG_LOG_FILE = logs.server;
    return env;
  }

  // The folders a launcher has first on its PATH (see macEnv): the "path" list, then the entry's own
  // PATH. pwsh and python3 are looked for there too, before a launcher is refused for lacking them.
  function macPathFirst(cfg, l) {
    return (cfg.path || []).concat(l.env && typeof l.env.PATH === "string" && l.env.PATH ? [l.env.PATH] : []).join(":");
  }

  // Said after a launcher that ended without a server, in words: what a Mac does to a program
  // is not in the exit code alone (a killed program has no code, only a signal).
  function macExitNote(h, text) {
    if (/operation not permitted/i.test(text)) return "macOS refused access (Operation not permitted). Allow Local LLM Chat the folder in System Settings > Privacy & Security > Files and Folders, or keep the model and script out of Desktop, Documents, Downloads and removable disks.";
    if (h.signal === "SIGKILL" || h.code === 137) return "The launcher was killed (SIGKILL): the Mac may have run out of memory, or blocked a downloaded program (Terminal: xattr -d com.apple.quarantine <the file>).";
    if (h.code === 126) return "The launcher could not be run (exit code 126). Terminal: chmod +x <the file>.";
    if (h.code === 127) return "A command in the launcher was not found (exit code 127). Add the folder of that program to \"path\" in launchers.json.";
    if (h.signal) return "The launcher was ended by " + h.signal + ".";
    if (h.code === 0) return "The launcher ended by itself; it has to stay running while the server runs (start the server with exec, or without &).";
    return h.code ? "The launcher ended with exit code " + h.code + "." : "";
  }

  // Where a launcher's logs are (nothing is made): beside its script in a "logs" folder when there
  // is one, else in the app's data folder, or where launchers.json says.
  function logPaths(cfg, l) {
    const beside = path.join(path.dirname(l.script), "logs");
    const dir = cfg.logDir || (fs.existsSync(beside) ? beside : path.join(userDataDir, "logs"));
    return { dir, server: path.join(dir, l.log), start: path.join(dir, "chat-start.log"), startErr: path.join(dir, "chat-start.err.log") };
  }
  function logFiles(cfg, l) {
    const files = logPaths(cfg, l);
    fs.mkdirSync(files.dir, { recursive: true });
    return files;
  }

  async function launch(cfg, l, replace) {
    let mine = null;                                 // the launcher this app started
    try {
      if (replace) await stopServer(cfg);
      setPhase("starting", l, "Starting " + l.name + "...", cfg);
      const logs = logFiles(cfg, l);
      try {                                          // keep the previous server log beside the new one
        if (fs.existsSync(logs.server)) fs.renameSync(logs.server, logs.server.replace(/\.log$/, "") + ".previous.log");
      } catch (e) { /* the server overwrites it */ }
      mine = sys.spawnLauncher({
        script: l.script, args: l.args, cwd: path.dirname(l.script),
        env: mac ? await macEnv(cfg, l, logs) : Object.assign({}, process.env, { LLAMA_ARG_LOG_FILE: logs.server }),
        outPath: logs.start, errPath: logs.startErr,
      });
      const t0 = sys.now();
      for (;;) {
        await sys.sleep(pollMs);
        const h = await sys.health(cfg.port);
        if (h === "ready") break;
        if (h === "loading" || h === "other") { if (state.phase !== "loading") setPhase("loading", l, "Loading " + l.name + "...", cfg); }
        else if (mine.exited) {
          const why = tailLines(logs.startErr, 3).concat(tailLines(logs.start, 4)).join("\n");
          const note = mac ? macExitNote(mine, why) : "";
          throw new Error((why || (mine.error ? mine.error : "The launcher ended without starting a server. See " + logs.start)) + (note ? "\n" + note : ""));
        }
        if (sys.now() - t0 > timeoutMs) throw new Error(l.name + " did not become ready within " + Math.round(timeoutMs / 60000) + " minutes.");
      }
      finish("ready", l, l.name + " is ready.", cfg);
    } catch (e) {
      let message = String(e && e.message ? e.message : e);
      // A launcher that is still running but never made a server (hung, or too slow) would keep
      // running with nothing to unload, and a new load would start a second one beside it: it is
      // ended with what it started. One that has exited has nothing left to end.
      if (mine && !mine.exited) {
        try { await sys.kill(mine.pid, true); message += " The launcher was ended."; } catch (e2) { /* already gone */ }
      }
      finish("failed", l, message, cfg);
    }
  }

  const fail = (error) => ({ ok: false, error });

  async function start(id) {
    if (!sys.supported) return fail("Loading models from the app works on Windows and macOS only.");
    if (BUSY.has(state.phase)) return fail("A model is already being loaded or unloaded.");
    const cfg = getConfig();
    const l = cfg.launchers.find((x) => x.id === id);
    if (!l) return fail("That model is not in launchers.json.");
    if (l.foreign) return fail(l.name + ": " + l.foreign);
    if (!fs.existsSync(l.script)) return fail("The launcher for " + l.name + " was not found: " + l.script);
    // Found out here, not when it is started: by then the model that is loaded would be gone already.
    try { launchCommand(l.script, l.args, mac ? Object.assign({}, sys.launchOpts || { platform }, { pathFirst: macPathFirst(cfg, l) }) : undefined); } catch (e) { return fail(l.name + ": " + e.message); }
    if (isBusy()) return fail("A reply is still being written. Wait for it, or press Stop, then load the model.");
    const st = await status();
    if (st.unknown) return fail(st.error);           // a model may be loaded: not a second one on top of it
    let replace = false;
    if (st.running) {
      if (!st.running.ours) return fail("Port " + cfg.port + " is used by " + (st.running.image || "another program") + ", not " + cfg.serverProcess + ". It was not touched.");
      if (st.running.id === l.id) return { ok: true, already: true };
      const now = st.running.name || "the loaded model";
      const yes = await confirm("Unload " + now + " and load " + l.name + "?",
        (mac ? "Only one model fits in memory at a time." : "Only one model fits on the graphics card.") + " Anything " + now + " is answering now is cut off.", "Unload and load");
      if (!yes) return { ok: false, cancelled: true };
      if (isBusy()) return fail("A reply is still being written. Wait for it, or press Stop, then load the model.");
      replace = true;
    }
    if (BUSY.has(state.phase)) return fail("A model is already being loaded or unloaded.");
    setPhase(replace ? "stopping" : "starting", l, (replace ? "Unloading " + (st.running.name || "the model") + "..." : "Starting " + l.name + "..."), cfg);
    launch(cfg, l, replace);                         // goes on in the background; progress comes as events
    return { ok: true };
  }

  // opts.auto: the app unloads an idle model by itself (the page's timer, Settings > Local
  // models): no question is asked, but everything else is checked as for a click.
  async function stop(opts) {
    const auto = !!(opts && opts.auto === true);
    if (!sys.supported) return fail("Loading models from the app works on Windows and macOS only.");
    if (BUSY.has(state.phase)) return fail("A model is already being loaded or unloaded.");
    let cfg = getConfig();
    let st = await status();
    if (st.unknown) return fail(st.error);           // netstat did not answer: not the same as nothing loaded
    if (!st.running) return { ok: true, already: true };
    if (!st.running.ours) return fail("Port " + cfg.port + " is used by " + (st.running.image || "another program") + ", not " + cfg.serverProcess + ". It was not touched.");
    if (isBusy()) return fail("A reply is still being written. Wait for it, or press Stop, then unload the model.");
    const now = st.running.name || "the model";
    if (!auto) {
      // opts.warn: a line the caller wants on the question (the tray says the model is answering now).
      const warn = opts && typeof opts.warn === "string" && opts.warn.trim() ? opts.warn.trim() + "\n\n" : "";
      if (!(await confirm("Unload " + now + "?", warn + "It is removed from " + (mac ? "memory" : "the graphics card") + ". Load it again from the same menu.", "Unload"))) return { ok: false, cancelled: true };
      // The question can stay open for as long as the user likes, and the idle timer, a load or
      // another program may act meanwhile: what was true when it was asked is checked again, so
      // that the answer ends this model and nothing else, once.
      if (BUSY.has(state.phase)) return fail("A model is already being loaded or unloaded.");
      if (isBusy()) return fail("A reply is still being written. Wait for it, or press Stop, then unload the model.");
      const asked = st.running;
      cfg = getConfig();
      st = await status();
      if (st.unknown) return fail(st.error);
      if (!st.running) return { ok: true, already: true };
      if (!st.running.ours) return fail("Port " + cfg.port + " is used by " + (st.running.image || "another program") + ", not " + cfg.serverProcess + ". It was not touched.");
      if (st.running.pid !== asked.pid || st.running.id !== asked.id) return fail("The model on port " + cfg.port + " changed while the question was open. Nothing was unloaded; open the menu and try again.");
    }
    const l = cfg.launchers.find((x) => x.id === st.running.id) || null;
    setPhase("stopping", l, "Unloading " + now + "...", cfg);
    stopServer(cfg).then(
      () => finish("unloaded", l, auto ? now + " was unloaded because nobody was chatting. Load it again from the Models menu." : now + " is unloaded.", cfg),
      (e) => finish("failed", l, String(e && e.message ? e.message : e), cfg));
    return { ok: true };
  }

  // Opens launchers.json in the user's editor, writing a first version if there is none.
  async function openFile() {
    if (!fs.existsSync(configFile)) {
      const found = defaultLaunchers(homeDir, platform).filter((l) => fs.existsSync(l.script));
      const list = found.length ? found : [{ name: "My model", script: mac ? "~/models/start-my-model.sh" : "C:\\path\\to\\start-my-model.ps1", args: [] }];
      fs.mkdirSync(path.dirname(configFile), { recursive: true });
      fs.writeFileSync(configFile, JSON.stringify({ port: 8080, launchers: list }, null, 2) + "\n");
    }
    const err = await shell.openPath(configFile);
    return err ? fail(err) : { ok: true, path: configFile };
  }

  return { status, start, stop, openFile, getConfig, configFile, logPaths };
}

module.exports = { createLaunchers, parseConfig, splitArgs, slug, defaultLaunchers, commandFor, launchCommand, findPwsh, isThere, listenerFrom, listenerFromLsof, imageMatches, LauncherError, makeSys, defaultSys, loadedLauncher };
