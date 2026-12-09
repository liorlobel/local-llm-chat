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
// What comes from the page is only a launcher's id; the script and its arguments always come from
// the file, which is edited by hand (Settings opens it), so a page cannot make this run anything.
//
// Everything that touches the system (netstat, taskkill, starting the script, asking the server) is
// in `sys`, so the logic can be tested with fakes; defaultSys is the Windows implementation.

const fs = require("fs");
const path = require("path");
const { spawn, execFile } = require("child_process");

const BUSY = new Set(["stopping", "starting", "loading"]);
const POLL_MS = 1000;
const READY_TIMEOUT_MS = 15 * 60 * 1000;
const STOP_WAIT_MS = 20000;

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

function defaultLaunchers(home) {
  const llm = path.join(home, "llm");
  return [
    { name: "Qwen4-35B-A3B", script: path.join(llm, "start-qwen4.ps1"), args: ["-Files", "-Ctx", "147456"] },
    // -NoPrompt: where the script would ask "Continue anyway?" about VRAM, refuse and say why.
    { name: "Inkling-2-Mini", script: path.join(llm, "start-inkling.ps1"), args: ["-NoPrompt"] },
  ];
}

// The file's text to the settings in use. Entries that cannot work are left out and named in warnings.
function parseConfig(text, baseDir) {
  const cfg = { port: 8080, serverProcess: "llama-server", logDir: "", launchers: [], warnings: [], error: "" };
  let j;
  try { j = JSON.parse(text); } catch (e) { cfg.error = "launchers.json is not valid JSON: " + e.message; return cfg; }
  if (!j || typeof j !== "object" || Array.isArray(j)) { cfg.error = "launchers.json must hold an object with a \"launchers\" list."; return cfg; }
  if (j.port !== undefined) {
    if (Number.isInteger(j.port) && j.port >= 1 && j.port <= 65535) cfg.port = j.port;
    else cfg.warnings.push("port must be a whole number from 1 to 65535; using 8080");
  }
  if (typeof j.serverProcess === "string" && j.serverProcess.trim()) cfg.serverProcess = j.serverProcess.trim();
  if (typeof j.logDir === "string" && j.logDir.trim()) cfg.logDir = path.resolve(baseDir, j.logDir.trim());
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
    cfg.launchers.push({
      id, name,
      script: path.isAbsolute(script) ? script : path.resolve(baseDir, script),
      args,
      match: (typeof e.match === "string" && e.match.trim() ? e.match.trim() : slug(name)).toLowerCase(),
      log: logName && logName !== "." && logName !== ".." ? logName : slug(name) + "-server.log",
    });
  });
  return cfg;
}

// ---------- the Windows implementation of what touches the system ----------

function run(file, args, timeout) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: timeout || 8000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ err, stdout: String(stdout || ""), stderr: String(stderr || "") }));
  });
}

function findPwsh() {
  for (const p of [
    path.join(process.env.ProgramFiles || "C:\\Program Files", "PowerShell", "7", "pwsh.exe"),
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "PowerShell", "7", "pwsh.exe"),
  ]) if (fs.existsSync(p)) return p;
  return "powershell.exe";            // Windows PowerShell 5.1 ships with Windows
}

// The command that runs a launcher: PowerShell for .ps1, cmd for .cmd/.bat, anything else directly.
function commandFor(script, args) {
  const ext = path.extname(script).toLowerCase();
  if (ext === ".ps1") return { file: findPwsh(), args: ["-NoProfile", "-NonInteractive", "-File", script, ...args] };
  if (ext === ".cmd" || ext === ".bat") return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/c", "call", script, ...args] };
  return { file: script, args };
}

const defaultSys = {
  supported: process.platform === "win32",
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),

  // The process id that listens on a TCP port, or 0.
  async listenerPid(port) {
    const r = await run("netstat.exe", ["-ano"]);
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = /^\s*TCP\s+\S*:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/.exec(line);
      if (m && Number(m[1]) === port) return Number(m[2]);
    }
    return 0;
  },
  async imageName(pid) {
    const r = await run("tasklist.exe", ["/FI", "PID eq " + pid, "/FO", "CSV", "/NH"]);
    const m = /^"([^"]+)"/.exec(r.stdout.trim());
    return m ? m[1] : "";
  },
  async kill(pid, tree) {
    await run("taskkill.exe", ["/PID", String(pid), "/F"].concat(tree ? ["/T"] : []), 10000);
  },
  // ready | loading (the server answers 503 while it loads) | other | down
  async health(port) {
    try {
      const res = await fetch("http://127.0.0.1:" + port + "/health", { signal: AbortSignal.timeout(2000) });
      return res.status === 200 ? "ready" : res.status === 503 ? "loading" : "other";
    } catch (e) { return "down"; }
  },
  async models(port) {
    try {
      const res = await fetch("http://127.0.0.1:" + port + "/v1/models", { signal: AbortSignal.timeout(2000) });
      if (!res.ok) return null;
      const j = await res.json();
      return Array.isArray(j.data) ? j.data.map((m) => m && m.id).filter((x) => typeof x === "string") : null;
    } catch (e) { return null; }
  },
  // Starts the launcher detached, so it goes on if the app closes. Returns { pid, exited, code }.
  spawnLauncher({ script, args, cwd, env, outPath, errPath }) {
    const cmd = commandFor(script, args);
    const out = fs.openSync(outPath, "w");
    const err = fs.openSync(errPath, "w");
    const handle = { pid: 0, exited: false, code: null };
    try {
      const child = spawn(cmd.file, cmd.args, { cwd, env, detached: true, windowsHide: true, stdio: ["ignore", out, err] });
      handle.pid = child.pid;
      child.on("exit", (code) => { handle.exited = true; handle.code = code; });
      child.on("error", (e) => { handle.exited = true; handle.error = e.message; });
      child.unref();
    } finally {
      fs.closeSync(out);
      fs.closeSync(err);
    }
    return handle;
  },
};

// ---------- the launcher manager ----------

function tailLines(file, n) {
  try {
    const text = fs.readFileSync(file, "utf8").replace(/\x1b\[[0-9;]*m/g, "");
    return text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(-n);
  } catch (e) { return []; }
}

function createLaunchers(deps) {
  const { userDataDir, homeDir, getWindow, dialog, shell, send, isBusy } = deps;
  const sys = deps.sys || defaultSys;
  const configFile = deps.configFile || path.join(userDataDir, "launchers.json");
  const timeoutMs = deps.timeoutMs || READY_TIMEOUT_MS;
  const pollMs = deps.pollMs || POLL_MS;
  const stopWaitMs = deps.stopWaitMs || STOP_WAIT_MS;

  let state = { phase: "idle", id: "", message: "" };
  let child = null;                 // the launcher this app started, while it lives

  // The file is read each time, so an edit takes effect without restarting. With no file, the usual
  // scripts are used if they exist, and written down so that they can be edited.
  function getConfig() {
    let text;
    try { text = fs.readFileSync(configFile, "utf8"); }
    catch (e) {
      const found = defaultLaunchers(homeDir).filter((l) => fs.existsSync(l.script));
      if (!found.length) return parseConfig('{"launchers":[]}', path.dirname(configFile));
      text = JSON.stringify({ port: 8080, launchers: found }, null, 2) + "\n";
      try { fs.mkdirSync(path.dirname(configFile), { recursive: true }); fs.writeFileSync(configFile, text); } catch (e2) { /* used from memory */ }
    }
    return parseConfig(text, path.dirname(configFile));
  }

  const isServerImage = (cfg, image) =>
    String(image).toLowerCase().replace(/\.exe$/, "") === cfg.serverProcess.toLowerCase().replace(/\.exe$/, "");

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
      supported: !!sys.supported, launchers: cfg.launchers.map((l) => ({ id: l.id, name: l.name })), port: cfg.port,
      warnings: cfg.warnings, error: cfg.error, phase: state.phase, id: state.id, message: state.message, running: null,
    };
    if (!sys.supported || !cfg.launchers.length) return out;
    const pid = await sys.listenerPid(cfg.port);
    if (!pid) return out;
    const image = await sys.imageName(pid);
    const health = await sys.health(cfg.port);
    const ids = health === "ready" ? (await sys.models(cfg.port)) || [] : [];
    let l = cfg.launchers.find((x) => ids.some((m) => m.toLowerCase().includes(x.match)));
    if (!l && health !== "ready" && state.id) l = cfg.launchers.find((x) => x.id === state.id);
    out.running = { pid, image, health, models: ids, id: l ? l.id : "", name: l ? l.name : "", ours: isServerImage(cfg, image) };
    return out;
  }

  async function confirm(message, detail, yes) {
    const win = getWindow && getWindow();
    const r = await dialog.showMessageBox(win || undefined, {
      type: "question", buttons: [yes, "Cancel"], defaultId: 1, cancelId: 1, noLink: true, message, detail,
    });
    return r.response === 0;
  }

  // Ends the server on the port, and the launcher this app started around it.
  async function stopServer(cfg) {
    const pid = await sys.listenerPid(cfg.port);
    if (!pid) return;
    const image = await sys.imageName(pid);
    if (!isServerImage(cfg, image)) throw new Error("Port " + cfg.port + " is used by " + (image || "another program") + ", not " + cfg.serverProcess + ". It was not touched.");
    if (child && !child.exited) await sys.kill(child.pid, true);
    await sys.kill(pid, false);
    const t0 = sys.now();
    while (sys.now() - t0 < stopWaitMs) {
      if (!(await sys.listenerPid(cfg.port))) return;
      await sys.sleep(Math.min(500, pollMs));
    }
    throw new Error("The server (pid " + pid + ") did not end within " + Math.round(stopWaitMs / 1000) + " seconds.");
  }

  function logFiles(cfg, l) {
    const beside = path.join(path.dirname(l.script), "logs");
    const dir = cfg.logDir || (fs.existsSync(beside) ? beside : path.join(userDataDir, "logs"));
    fs.mkdirSync(dir, { recursive: true });
    return { dir, server: path.join(dir, l.log), start: path.join(dir, "chat-start.log"), startErr: path.join(dir, "chat-start.err.log") };
  }

  async function launch(cfg, l, replace) {
    try {
      if (replace) await stopServer(cfg);
      setPhase("starting", l, "Starting " + l.name + "...", cfg);
      const logs = logFiles(cfg, l);
      try {                                          // keep the previous server log beside the new one
        if (fs.existsSync(logs.server)) fs.renameSync(logs.server, logs.server.replace(/\.log$/, "") + ".previous.log");
      } catch (e) { /* the server overwrites it */ }
      const mine = sys.spawnLauncher({
        script: l.script, args: l.args, cwd: path.dirname(l.script),
        env: Object.assign({}, process.env, { LLAMA_ARG_LOG_FILE: logs.server }),
        outPath: logs.start, errPath: logs.startErr,
      });
      child = mine;
      const t0 = sys.now();
      for (;;) {
        await sys.sleep(pollMs);
        const h = await sys.health(cfg.port);
        if (h === "ready") break;
        if (h === "loading" || h === "other") { if (state.phase !== "loading") setPhase("loading", l, "Loading " + l.name + "...", cfg); }
        else if (mine.exited) {
          const why = tailLines(logs.startErr, 3).concat(tailLines(logs.start, 4)).join("\n");
          throw new Error(why || (mine.error ? mine.error : "The launcher ended without starting a server. See " + logs.start));
        }
        if (sys.now() - t0 > timeoutMs) throw new Error(l.name + " did not become ready within " + Math.round(timeoutMs / 60000) + " minutes.");
      }
      finish("ready", l, l.name + " is ready.", cfg);
    } catch (e) {
      finish("failed", l, String(e && e.message ? e.message : e), cfg);
    } finally {
      child = null;
    }
  }

  const fail = (error) => ({ ok: false, error });

  async function start(id) {
    if (!sys.supported) return fail("Loading models from the app works on Windows only.");
    if (BUSY.has(state.phase)) return fail("A model is already being loaded or unloaded.");
    const cfg = getConfig();
    const l = cfg.launchers.find((x) => x.id === id);
    if (!l) return fail("That model is not in launchers.json.");
    if (!fs.existsSync(l.script)) return fail("The launcher for " + l.name + " was not found: " + l.script);
    if (isBusy()) return fail("A reply is still being written. Wait for it, or press Stop, then load the model.");
    const st = await status();
    let replace = false;
    if (st.running) {
      if (!st.running.ours) return fail("Port " + cfg.port + " is used by " + (st.running.image || "another program") + ", not " + cfg.serverProcess + ". It was not touched.");
      if (st.running.id === l.id) return { ok: true, already: true };
      const now = st.running.name || "the loaded model";
      const yes = await confirm("Unload " + now + " and load " + l.name + "?",
        "Only one model fits on the graphics card. Anything " + now + " is answering now is cut off.", "Unload and load");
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
    if (!sys.supported) return fail("Loading models from the app works on Windows only.");
    if (BUSY.has(state.phase)) return fail("A model is already being loaded or unloaded.");
    const cfg = getConfig();
    const st = await status();
    if (!st.running) return { ok: true, already: true };
    if (!st.running.ours) return fail("Port " + cfg.port + " is used by " + (st.running.image || "another program") + ", not " + cfg.serverProcess + ". It was not touched.");
    if (isBusy()) return fail("A reply is still being written. Wait for it, or press Stop, then unload the model.");
    const now = st.running.name || "the model";
    if (!auto && !(await confirm("Unload " + now + "?", "It is removed from the graphics card. Load it again from the same menu.", "Unload"))) return { ok: false, cancelled: true };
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
      const found = defaultLaunchers(homeDir).filter((l) => fs.existsSync(l.script));
      const list = found.length ? found : [{ name: "My model", script: "C:\\path\\to\\start-my-model.ps1", args: [] }];
      fs.mkdirSync(path.dirname(configFile), { recursive: true });
      fs.writeFileSync(configFile, JSON.stringify({ port: 8080, launchers: list }, null, 2) + "\n");
    }
    const err = await shell.openPath(configFile);
    return err ? fail(err) : { ok: true, path: configFile };
  }

  return { status, start, stop, openFile, getConfig, configFile };
}

module.exports = { createLaunchers, parseConfig, splitArgs, slug, defaultLaunchers, commandFor, defaultSys };
