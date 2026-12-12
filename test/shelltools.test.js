"use strict";
// run_command (shelltools.js) under plain Node: what checkCommand refuses, that neither it nor
// a run blocks the process on a slow folder, and what real runs return in the platform's shell
// (PowerShell on Windows, bash or sh elsewhere): output and exit codes, UTF-8, folders, the
// cleaning and cutting of output, time limits, Stop, and the killing of whole process trees.
// Each test gives its commands for both kinds of shell; the few that can only apply to one are
// skipped on the other, with the reason. Background processes the tests leave on purpose are
// killed in test.after.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { pathToFileURL } = require("url");

const st = require("../shelltools");

const { SHELL_LIMITS } = st;
const WIN = process.platform === "win32";
const winOnly = { skip: WIN ? false : "commands run in PowerShell only on Windows" };
const posixOnly = { skip: WIN ? "only Linux and macOS end processes with signals" : false };
const PS51 = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const ps51Only = {
  skip: !WIN ? "Windows PowerShell 5.1 exists only on Windows" : fs.existsSync(PS51) ? false : "Windows PowerShell 5.1 is not installed",
};

// The same step for each kind of shell: sh(PowerShell, POSIX shell).
const sh = (win, posix) => (WIN ? win : posix);
const psq = (s) => "'" + s.replace(/'/g, "''") + "'";      // a PowerShell string taken literally
const shq = (s) => "'" + s.replace(/'/g, "'\\''") + "'";   // a POSIX shell string taken literally

const S = "h\u00e9llo \u2713 \u05e9\u05dc\u05d5\u05dd \ud83d\ude00";
const fmt = (n) => n.toLocaleString("en-US");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- the folders ----------

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-sh-")));
const sub = path.join(base, "sub dir \u00fc");
fs.mkdirSync(sub);
const aFile = path.join(base, "file.txt");
fs.writeFileSync(aFile, "x\n");

// ---------- leftovers ----------

const pidFiles = [];  // files the commands write their background PIDs to (POSIX)
const pingAddrs = []; // Windows: each background ping gets its own loopback address to be found by

function pidFile(name) {
  const file = path.join(base, name);
  pidFiles.push(file);
  return file;
}

function pingAddress() {
  const n = () => 1 + Math.floor(Math.random() * 254);
  const addr = "127." + n() + "." + n() + "." + n();
  pingAddrs.push(addr);
  return addr;
}

function readPid(file) {
  try {
    const n = parseInt(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").trim(), 10);
    return n > 0 ? n : 0;
  } catch (e) {
    return 0;
  }
}

// kill(pid, 0) succeeds for a zombie too (dead, but not yet reaped by its new parent), so on
// Linux and macOS the process state decides (macOS has no /proc: ps tells).
function isAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return e.code === "EPERM";
  }
  if (process.platform === "darwin") {
    try {
      const state = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
      return state !== "" && state[0] !== "Z";
    } catch (e) {
      return false; // ps exits 1 when there is no such process
    }
  }
  if (process.platform !== "linux") return true;
  try {
    const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
    return stat[stat.lastIndexOf(")") + 2] !== "Z";
  } catch (e) {
    return false;
  }
}

// What a process runs: its command line on Linux (/proc), its executable through ps on macOS (no
// /proc there). "" when that cannot be told, and the caller then leaves the process alone: a
// PID may have been reused by something that is not ours to kill.
function commOf(pid) {
  try {
    if (process.platform === "linux") return fs.readFileSync("/proc/" + pid + "/cmdline", "utf8");
    return execFileSync("ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8" }).trim();
  } catch (e) {
    return "";
  }
}

async function waitFor(cond, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(50);
  }
  return cond();
}

// On macOS the first run that has no environment of its own waits for the PATH of the login shell
// (shellenv.js, up to 5 s): asked here, so that none of the timed tests pays for it. Elsewhere it
// does nothing.
test.before(() => require("../shellenv").prime());

test.after(async () => {
  if (WIN && pingAddrs.length) {
    // start /b gives no PID, so the pings are found by the address at the end of their command line.
    const match = pingAddrs.map((a) => "$_.CommandLine -like " + psq("* " + a)).join(" -or ");
    await st.runCommand({
      command: "Get-CimInstance Win32_Process -Filter \"Name='PING.EXE'\" | Where-Object { " + match + " } | " +
        "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
      timeout_seconds: 30,
    }, { defaultCwd: os.tmpdir() }).promise;
  }
  if (!WIN) {
    for (const file of pidFiles) {
      const pid = readPid(file);
      if (!pid || !isAlive(pid)) continue;
      // Only a sleep the tests started: a PID can be reused.
      if (!path.basename(commOf(pid)).startsWith("sleep")) continue;
      try { process.kill(pid, "SIGKILL"); } catch (e) { /* already gone */ }
    }
  }
  // A process that has just been killed can hold its folder for a moment on Windows.
  try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (e) { /* left in the temp folder */ }
});

// ---------- running ----------

const KEYS = ["ok", "text", "summary", "exitCode", "stopped", "timedOut"];

// Every result has the same shape, whatever happened.
function shape(r) {
  assert.equal(typeof r.ok, "boolean");
  assert.equal(typeof r.text, "string");
  assert.equal(typeof r.summary, "string");
  assert.ok(r.summary.length <= 100, r.summary);
  assert.ok(r.text.isWellFormed() && r.summary.isWellFormed());
  for (const k of Object.keys(r)) assert.ok(KEYS.includes(k), "unexpected key " + k);
  if ("exitCode" in r) assert.equal(typeof r.exitCode, "number");
  if ("stopped" in r) assert.equal(r.stopped, true);
  if ("timedOut" in r) assert.equal(r.timedOut, true);
  return r;
}

const run = async (args, extra) => shape(await st.runCommand(args, Object.assign({ defaultCwd: base }, extra)).promise);

async function timed(args, extra) {
  const t0 = Date.now();
  const r = await run(args, extra);
  return { r, ms: Date.now() - t0 };
}

// The output of a run that ended by itself: after "Exit code N after X s" and a blank line.
function body(r) {
  const i = r.text.indexOf("\n\n");
  return i === -1 ? r.text : r.text.slice(i + 2);
}

const sameDir = (a, b) => (WIN ? a.toLowerCase() === b.toLowerCase() : a === b);

// Long output: { head, count, tail } around the "[... N characters cut ...]" line.
function splitCut(text) {
  const m = /\n\[\.\.\. ([\d,]+) characters cut \.\.\.\]\n/.exec(text);
  if (!m) return null;
  return { head: text.slice(0, m.index), count: Number(m[1].replace(/,/g, "")), tail: text.slice(m.index + m[0].length) };
}

// A command that starts a long-running child, writes its PID to a file and waits for it.
function treeCommand(file) {
  return sh(
    "$p = Start-Process -PassThru -WindowStyle Hidden ping -ArgumentList '-n','60'," + psq(pingAddress()) + "; " +
      "Set-Content -LiteralPath " + psq(file) + " -Value $p.Id; Write-Output started; Wait-Process -Id $p.Id",
    "sleep 60 & echo $! > " + shq(file) + "; echo started; wait");
}

// ---------- the definition ----------

test("the tool definition is a short function in OpenAI format", () => {
  assert.deepEqual(st.SHELL_TOOL_NAMES, ["run_command"]);
  assert.equal(st.SHELL_TOOL_DEFS.length, 1);
  const def = st.SHELL_TOOL_DEFS[0];
  assert.equal(def.type, "function");
  assert.equal(def.function.name, "run_command");
  const params = def.function.parameters;
  assert.equal(params.type, "object");
  assert.deepEqual(params.required, ["command"]);
  assert.deepEqual(Object.keys(params.properties), ["command", "cwd", "timeout_seconds"]);
  assert.equal(params.properties.command.type, "string");
  assert.equal(params.properties.cwd.type, "string");
  assert.equal(params.properties.timeout_seconds.type, "integer");
  for (const p of Object.values(params.properties)) assert.ok(p.description.length > 10);
  assert.match(def.function.description, WIN ? /PowerShell/ : /\b(bash|sh)\b/);
  assert.match(def.function.description, /must not wait for input/);
  assert.ok(def.function.description.length < 600, def.function.description.length + " characters");
  assert.deepEqual(JSON.parse(JSON.stringify(st.SHELL_TOOL_DEFS)), st.SHELL_TOOL_DEFS);
  // The text for a Mac, which says more about the shell, is as short.
  assert.ok(st.toolDescription("darwin").length < 600, st.toolDescription("darwin").length + " characters");
  assert.equal(def.function.description, st.toolDescription());
});

test("SHELL_LIMITS", () => {
  assert.ok(Object.isFrozen(SHELL_LIMITS));
  assert.equal(SHELL_LIMITS.commandChars, 30000);
  assert.equal(SHELL_LIMITS.resultChars, 20000);
  assert.equal(SHELL_LIMITS.headChars + SHELL_LIMITS.tailChars, SHELL_LIMITS.resultChars);
  assert.equal(SHELL_LIMITS.keepChars, 40000);
  assert.equal(SHELL_LIMITS.defaultTimeoutSec, 60);
  assert.equal(SHELL_LIMITS.maxTimeoutSec, 600);
});

test("shellInfo finds the platform's shell once", () => {
  const info = st.shellInfo();
  assert.equal(st.shellInfo(), info);
  assert.ok(Object.isFrozen(info));
  if (WIN) {
    assert.ok(info.kind === "pwsh" || info.kind === "powershell", info.kind);
    assert.match(path.basename(info.exe).toLowerCase(), info.kind === "pwsh" ? /^pwsh\.exe$/ : /^powershell\.exe$/);
  } else {
    assert.ok(info.kind === "bash" || info.kind === "sh", info.kind);
    assert.equal(info.exe, "/bin/" + info.kind);
  }
  // lstat, not existsSync: the pwsh.exe of a Store install is a link that existsSync cannot follow
  assert.doesNotThrow(() => fs.lstatSync(info.exe), info.exe);
});

// The pwsh.exe of a Microsoft Store install is an app-execution alias (a reparse point in
// WindowsApps) that fs.existsSync, which follows it, answers false for though it runs. The
// launchers found it already; the shell tool must pick the same PowerShell, or a launcher script
// runs under 7 and a command under 5.1 on a machine that has only the Store one.
test("PowerShell 7 is found as a link that existsSync cannot follow (a Store alias), on PATH and in Program Files, and the launchers find the same one", winOnly, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-pwsh-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  const programFiles = path.join(dir, "pf");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(programFiles, "PowerShell", "7"), { recursive: true });
  fs.writeFileSync(path.join(bin, "pwsh.exe"), "");
  fs.writeFileSync(path.join(programFiles, "PowerShell", "7", "pwsh.exe"), "");

  const saved = { PATH: process.env.PATH, ProgramFiles: process.env.ProgramFiles, x86: process.env["ProgramFiles(x86)"] };
  const realExists = fs.existsSync;
  const cacheKey = require.resolve("../shelltools");
  const loaded = require.cache[cacheKey];
  t.after(() => {
    fs.existsSync = realExists;
    require.cache[cacheKey] = loaded;
    process.env.PATH = saved.PATH;
    if (saved.ProgramFiles === undefined) delete process.env.ProgramFiles; else process.env.ProgramFiles = saved.ProgramFiles;
    if (saved.x86 === undefined) delete process.env["ProgramFiles(x86)"]; else process.env["ProgramFiles(x86)"] = saved.x86;
  });
  // existsSync says false for any pwsh.exe, as it does for that link, while the entry is there.
  fs.existsSync = (p) => (/pwsh\.exe$/i.test(String(p)) ? false : realExists(p));
  const launchers = require("../launchers");
  const fresh = () => { delete require.cache[cacheKey]; return require("../shelltools").shellInfo(); }; // the shell is looked up once per load

  process.env.ProgramFiles = path.join(dir, "no-program-files");
  process.env["ProgramFiles(x86)"] = path.join(dir, "no-program-files-x86");
  process.env.PATH = bin;
  assert.deepEqual({ ...fresh() }, { kind: "pwsh", exe: path.join(bin, "pwsh.exe") }, "on PATH");
  assert.equal(launchers.findPwsh(), path.join(bin, "pwsh.exe"));

  process.env.PATH = path.join(dir, "empty");
  process.env.ProgramFiles = programFiles;
  assert.deepEqual({ ...fresh() }, { kind: "pwsh", exe: path.join(programFiles, "PowerShell", "7", "pwsh.exe") }, "in Program Files");
  assert.equal(launchers.findPwsh(), path.join(programFiles, "PowerShell", "7", "pwsh.exe"));

  // Nothing there at all: Windows PowerShell 5.1.
  process.env.ProgramFiles = path.join(dir, "no-program-files");
  assert.equal(fresh().kind, "powershell");
});

// ---------- checkCommand ----------

const check = (args, extra) => st.checkCommand(args, Object.assign({ defaultCwd: base }, extra));

test("checkCommand returns a promise of the command, folder, time limit and shell", async () => {
  const pending = check({ command: "echo hi" });
  assert.ok(pending instanceof Promise);
  const c = await pending;
  assert.deepEqual(Object.keys(c).sort(), ["command", "cwd", "shell", "timeoutSec"]);
  assert.equal(c.command, "echo hi");
  assert.equal(c.cwd, base);
  assert.equal(c.timeoutSec, 60);
  assert.equal(c.shell, st.shellInfo());
  const custom = await check({ command: "x" }, { shell: { exe: "/bin/true" } });
  assert.deepEqual(custom.shell, { kind: "custom", exe: "/bin/true" });
  // Bad input rejects; nothing is thrown at the caller.
  await assert.rejects(check({ command: "x" }, { shell: {} }), { message: "opts.shell needs an exe." });
  const noFolder = { message: "No default folder is set for commands.", summary: "No default folder" };
  await assert.rejects(st.checkCommand({ command: "x" }, {}), noFolder);
  await assert.rejects(st.checkCommand({ command: "x" }), noFolder);
  await assert.rejects(st.checkCommand({ command: "x" }, { defaultCwd: "" }), noFolder);
});

test("checkCommand refuses missing, empty, NUL and over-long commands", async () => {
  const limit = SHELL_LIMITS.commandChars;
  const none = { message: "No command was given. Put the command to run in \"command\".", summary: "No command given" };
  await assert.rejects(check({}), none);
  await assert.rejects(check(null), none);
  await assert.rejects(check({ command: null }), none);
  await assert.rejects(check({ command: "" }), { message: "The command is empty.", summary: "Empty command" });
  await assert.rejects(check({ command: " \n\t " }), { message: "The command is empty.", summary: "Empty command" });
  await assert.rejects(check({ command: { run: "x" } }), { message: "The command must be text.", summary: "Command is not text" });
  await assert.rejects(check({ command: "echo a\0b" }),
    { message: "The command contains a NUL character, which cannot be passed to the shell.", summary: "NUL in command" });
  await assert.rejects(check({ command: "x".repeat(limit + 1) }), {
    message: "The command is too long (" + fmt(limit + 1) + " characters, limit " + fmt(limit) + "). Put it in a script file and run that.",
    summary: "Command too long",
  });
  assert.equal((await check({ command: "x".repeat(limit) })).command.length, limit);
  // A lone surrogate half is replaced here, so the approval card shows exactly what runs.
  assert.equal((await check({ command: "echo \ud800" })).command, "echo \ufffd");
});

test("checkCommand accepts the argument names small models use", async () => {
  for (const k of ["command", "cmd", "script", "code", "powershell"]) assert.equal((await check({ [k]: "echo " + k })).command, "echo " + k);
  for (const k of ["cwd", "working_directory", "workdir", "directory", "dir", "folder", "path"]) {
    assert.equal((await check({ command: "x", [k]: sub })).cwd, sub, k);
  }
  for (const k of ["timeout_seconds", "timeout", "seconds"]) assert.equal((await check({ command: "x", [k]: 7 })).timeoutSec, 7, k);
  assert.equal((await check({ command: undefined, cmd: "second" })).command, "second");
  assert.equal((await check({ command: ["git", "status", "--short"] })).command, "git status --short");
  assert.equal((await check({ command: 42 })).command, "42");
  assert.equal((await check({ command: "x", cwd: "" })).cwd, base);
  assert.equal((await check({ command: "x", timeout_seconds: "" })).timeoutSec, 60);
});

test("checkCommand: the time limit has a default, is rounded and stays within bounds", async () => {
  const t = async (v, extra) => (await check({ command: "x", timeout_seconds: v }, extra)).timeoutSec;
  assert.equal(await t(undefined), 60);
  assert.equal(await t(0), 1);
  assert.equal(await t(-5), 1);
  assert.equal(await t(1.4), 1);
  assert.equal(await t(2.6), 3);
  assert.equal(await t("7"), 7);
  assert.equal(await t("90s"), 90);
  assert.equal(await t(100000), 600);
  assert.equal(await t("soon"), 60);
  assert.equal(await t(NaN), 60);
  const own = { defaultTimeoutSec: 5, maxTimeoutSec: 20 };
  assert.equal(await t(undefined, own), 5);
  assert.equal(await t(100, own), 20);
  assert.equal(await t(undefined, { defaultTimeoutSec: 50, maxTimeoutSec: 20 }), 20);
});

test("checkCommand: a time limit given with a unit means that unit", async () => {
  // parseFloat alone read "1m" as one second, so the approved command was killed at once.
  const t = async (v) => (await check({ command: "x", timeout_seconds: v })).timeoutSec;
  assert.equal(await t("1m"), 60);
  assert.equal(await t("2 minutes"), 120);
  assert.equal(await t("1.5 min"), 90);
  assert.equal(await t("1h"), 600);
  assert.equal(await t("500ms"), 1);
  assert.equal(await t("45 sec"), 45);
  assert.equal(await t("30 seconds"), 30);
  assert.equal(await t("20 secondes"), 20); // an unknown word after the number: seconds, as before
});

test("checkCommand: a maximum past what a timer can hold is cut to it", { timeout: 20000 }, async () => {
  // setTimeout fires at once for more than 2^31-1 ms, which made every run time out at once.
  const huge = { maxTimeoutSec: 1e9, defaultTimeoutSec: 1e9 };
  const limit = Math.floor(0x7fffffff / 1000);
  assert.equal((await check({ command: "x" }, huge)).timeoutSec, limit);
  assert.equal((await check({ command: "x", timeout_seconds: 1e8 }, huge)).timeoutSec, limit);
  const r = await run({ command: sh("Start-Sleep -Milliseconds 300; Write-Output done", "sleep 0.3; echo done") }, huge);
  assert.equal(r.timedOut, undefined, r.text);
  assert.equal(r.exitCode, 0, r.text);
  assert.equal(body(r), "done");
});

test("checkCommand: folders may be relative, quoted, file: URLs or under the home folder", async () => {
  const cwd = async (p) => (await check({ command: "x", cwd: p })).cwd;
  const home = path.resolve(os.homedir());
  assert.equal(await cwd(sub), sub);
  assert.equal(await cwd("sub dir \u00fc"), sub);
  assert.equal(await cwd(" \"" + sub + "\" "), sub);
  assert.equal(await cwd("'" + sub + "'"), sub);
  assert.equal(await cwd(pathToFileURL(sub).href), sub);
  assert.equal(await cwd("."), base);
  assert.equal(await cwd(".."), path.dirname(base));
  assert.equal(await cwd("~"), home);
  const missing = "llmchat-missing-" + process.pid + "-" + Date.now();
  const gone = { message: "The folder " + path.join(home, missing) + " does not exist.", summary: "Folder not found" };
  await assert.rejects(cwd("~/" + missing), gone);
  if (WIN) {
    await assert.rejects(cwd("~\\" + missing), gone);
    assert.equal(await cwd("%USERPROFILE%"), home);
    assert.equal(await cwd("%userprofile%\\"), home);
  }
});

test("checkCommand: \\\\?\\C:\\ and \\\\.\\C:\\ folders are plain local folders", { ...winOnly, timeout: 20000 }, async () => {
  // cmd.exe takes \\?\C:\x for a network path ("UNC paths are not supported") and runs in C:\Windows.
  const cwd = async (p) => (await check({ command: "x", cwd: p })).cwd;
  assert.equal(await cwd("\\\\?\\" + sub), sub);
  assert.equal(await cwd("\\\\.\\" + sub), sub);
  assert.equal(await cwd("//?/" + sub.replace(/\\/g, "/")), sub);
  assert.equal(await cwd("\\\\?\\" + sub.slice(0, 2)), sub.slice(0, 2) + "\\");
  const r = await run({ command: "cmd /c cd", cwd: "\\\\?\\" + sub });
  assert.equal(r.exitCode, 0, r.text);
  assert.ok(sameDir(body(r), sub), r.text);
});

test("checkCommand: a folder too long for Windows to start a program in is refused up front", { ...winOnly, timeout: 20000 }, async (t) => {
  // CreateProcess takes a working folder of at most 258 characters, long paths enabled or not;
  // past that the run failed with "the shell ... could not be started (spawn ... ENOENT)".
  if (base.length > 200) return t.skip("the temporary folder's path is already too long");
  const make = (n) => {
    let p = base;
    while (n - p.length > 45) p = path.join(p, "e".repeat(40));
    p = path.join(p, "f".repeat(n - p.length - 1));
    fs.mkdirSync(p, { recursive: true });
    assert.equal(p.length, n);
    return p;
  };
  const longest = make(258);
  const tooLong = make(259);
  assert.equal((await check({ command: "x", cwd: longest })).cwd, longest);
  await assert.rejects(check({ command: "x", cwd: tooLong }), {
    message: "The folder " + tooLong + " is too long for Windows to run a command in (259 characters, limit 258). " +
      "Use a shorter path, or change to this folder inside the command.",
    summary: "Folder path too long",
  });
  const ok = await run({ command: "(Get-Location).Path", cwd: longest });
  assert.equal(ok.exitCode, 0, ok.text);
  assert.ok(sameDir(body(ok), longest), ok.text);
  const refused = await run({ command: "(Get-Location).Path", cwd: tooLong });
  assert.equal(refused.summary, "Folder path too long");
  assert.match(refused.text, /^Error: The folder .* is too long for Windows/);
});

test("checkCommand does not look at a network folder; the run does, once approved, without blocking", { ...winOnly, timeout: 90000 }, async () => {
  // checkCommand runs BEFORE the user is asked (for the approval card). Looking at \\host\share
  // there made Windows contact the host the model named (DNS, SMB with the user's NTLM
  // credentials, WebDAV over HTTP) and stalled the main process: 2-4 s even for 127.0.0.1, and
  // half a minute for a host that does not answer. A server on 127.0.0.1 logs what the WebDAV
  // client (the WebClient service, when it runs) sends for \\127.0.0.1@port\...
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.method + " " + req.url);
    res.statusCode = 404;
    res.end();
  });
  // A second one that never answers: the folder check is still waiting when Stop is pressed.
  const asked = [];
  const silent = http.createServer((req) => asked.push(req.method + " " + req.url));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
  try {
    const share = "llmchat-no-such-share-" + process.pid;
    const smb = "\\\\127.0.0.1\\" + share + "\\";
    const dav = "\\\\127.0.0.1@" + server.address().port + "\\" + share + "\\";
    const cases = [
      [smb, smb],
      [dav, dav],
      ["//127.0.0.1/" + share + "/x", smb + "x"],
      ["\\\\?\\UNC\\127.0.0.1\\" + share, "\\\\?\\UNC\\127.0.0.1\\" + share],
      ["file://127.0.0.1/" + share + "/x", smb + "x"],
      ["\\\\.\\pipe\\" + share, "\\\\.\\pipe\\" + share],
    ];
    for (const [given, resolved] of cases) {
      const t0 = Date.now();
      assert.equal((await check({ command: "x", cwd: given })).cwd, resolved);
      assert.ok(Date.now() - t0 < 200, given + ": " + (Date.now() - t0) + " ms");
    }
    await sleep(300);
    assert.deepEqual(seen, [], "checkCommand contacted the server");

    // Approved: now the folder is looked at, asynchronously (this process's server can answer
    // the WebDAV client meanwhile), and a missing one is an error before anything runs.
    for (const cwd of [smb, dav]) {
      const r = await run({ command: "Write-Output hi", cwd });
      assert.equal(r.ok, false);
      assert.equal(r.exitCode, undefined);
      assert.ok(r.text.startsWith("Error: The folder " + cwd + " "), r.text);
      assert.match(r.text, / (does not exist|cannot be opened \(\w+\))\.$/);
      assert.match(r.summary, /^Folder (not found|cannot be opened)$/);
    }

    // Stop while the folder is still being looked at (when the WebDAV client is there to ask).
    if (seen.length) {
      const h = st.runCommand({ command: "Write-Output hi", cwd: "\\\\127.0.0.1@" + silent.address().port + "\\" + share },
        { defaultCwd: base });
      assert.ok(await waitFor(() => asked.length > 0, 15000), "the WebDAV client never asked");
      const t0 = Date.now();
      h.cancel();
      const r = shape(await h.promise);
      assert.ok(Date.now() - t0 < 1000, (Date.now() - t0) + " ms");
      assert.equal(r.stopped, true);
      assert.equal(r.text, "Stopped by the user. Output so far:\n(no output)");
    }
  } finally {
    // Dropping the silent server's connection also ends the folder check still waiting on it.
    for (const s of [server, silent]) {
      s.closeAllConnections();
      s.close();
    }
  }
});

test("a folder that does not exist, or is a file, is refused", { timeout: 20000 }, async () => {
  const missing = path.join(base, "nope");
  await assert.rejects(check({ command: "x", cwd: missing }), { message: "The folder " + missing + " does not exist.", summary: "Folder not found" });
  await assert.rejects(check({ command: "x", cwd: aFile }),
    { message: "The folder " + aFile + " does not exist: that is a file.", summary: "Folder not found" });
  const r = await run({ command: sh("Write-Output hi", "echo hi"), cwd: missing });
  assert.equal(r.ok, false);
  assert.equal(r.text, "Error: The folder " + missing + " does not exist.");
  assert.equal(r.summary, "Folder not found");
  assert.equal(r.exitCode, undefined);
  const r2 = await run({ command: sh("Write-Output hi", "echo hi"), cwd: aFile });
  assert.equal(r2.text, "Error: The folder " + aFile + " does not exist: that is a file.");
  assert.equal(r2.summary, "Folder not found");
});

// ---------- a slow folder ----------

// A stand-in for a folder that looks local but is slow to answer: a mapped network drive, a
// junction to a share, a USB disk waking up. slowDisk(t) returns slow(folder, ms): from then
// until the test ends, every synchronous fs call on that folder blocks the process for
// SYNC_BLOCK_MS first, as a real one would, and fs.promises.stat answers for it after ms, or,
// with ms null, not until the test ends (a folder that does not answer). slow() returns what
// it saw on that folder: sync (the names of the synchronous calls) and looks (how many
// stats), and held (the stats still waiting, which the test may release early).
const SYNC_BLOCK_MS = 1000;

function slowDisk(t) {
  const folders = new Map();
  const slowOf = (p) => (typeof p === "string" ? folders.get(p.replace(/[\\/]+$/, "")) || null : null);
  const realSync = {};
  for (const name of Object.keys(fs)) {
    if (!name.endsWith("Sync") || typeof fs[name] !== "function") continue;
    const real = fs[name];
    realSync[name] = real;
    fs[name] = Object.assign(function (p, ...rest) {
      const info = slowOf(p);
      if (info) {
        info.sync.push(name);
        const end = Date.now() + SYNC_BLOCK_MS;
        while (Date.now() < end) { /* the disk keeps the caller waiting */ }
      }
      return real.call(this, p, ...rest);
    }, real); // keeps fs.realpathSync.native
  }
  const realStat = fs.promises.stat;
  fs.promises.stat = function (p, ...rest) {
    const info = slowOf(p);
    if (!info) return realStat.call(this, p, ...rest);
    info.looks++;
    const answer = () => realStat.call(this, p, ...rest);
    if (info.ms === null) return new Promise((resolve) => info.held.push(() => resolve(answer())));
    return sleep(info.ms).then(answer);
  };
  t.after(() => {
    Object.assign(fs, realSync);
    fs.promises.stat = realStat;
    for (const info of folders.values()) for (const release of info.held.splice(0)) release();
  });
  return (folder, ms) => {
    const info = { ms, sync: [], looks: 0, held: [] };
    folders.set(folder, info);
    return info;
  };
}

// The longest the event loop went without running a timer while fn's promise was pending:
// how long the app's main process would have been frozen.
async function worstGap(fn) {
  let last = Date.now();
  let worst = 0;
  const tick = setInterval(() => {
    const now = Date.now();
    worst = Math.max(worst, now - last);
    last = now;
  }, 10);
  try {
    const r = await fn();
    await sleep(50); // a block that has just ended shows at the next tick
    return { r, worst };
  } finally {
    clearInterval(tick);
  }
}

const newFolder = (name) => {
  const p = path.join(base, name);
  fs.mkdirSync(p);
  return p;
};

test("checkCommand looks at the start folder without blocking, and takes one slow to answer as it is", { timeout: 20000 }, async (t) => {
  // It looked with a blocking stat, on the app's main process: a folder slow to answer froze
  // the whole app, once for each approval card and twice for each run.
  const slow = slowDisk(t);
  const answers = newFolder("slow-check");   // answers after 600 ms, within the wait
  const silent = newFolder("silent-check");  // does not answer
  const gone = path.join(base, "gone-check"); // missing, which it says only after 800 ms
  const a = slow(answers, 600);
  const s = slow(silent, null);
  const g = slow(gone, 800);
  const timedCheck = async (cwd, extra) => {
    const t0 = Date.now();
    let returned = 0;
    let value = null;
    let error = null;
    try {
      const pending = check({ command: "x", cwd }, extra);
      returned = Date.now() - t0;
      value = await pending;
    } catch (e) {
      error = e;
    }
    return { value, error, returned, ms: Date.now() - t0 };
  };
  const { r, worst } = await worstGap(() => Promise.all([
    timedCheck(answers),
    timedCheck(silent, { folderWaitMs: 300 }),
    timedCheck(silent),                     // the default wait, 2 s
    timedCheck(silent, { folderWaitMs: -1 }), // not a wait: the default
    timedCheck(silent, { folderWaitMs: 0 }),  // no wait
    timedCheck(gone, { folderWaitMs: 300 }),
    timedCheck(gone, { folderWaitMs: 1500 }),
  ]));
  const [answered, shortWait, defaultWait, badWait, noWait, goneLate, goneInTime] = r;
  assert.deepEqual([a.sync, s.sync, g.sync], [[], [], []], "synchronous calls on the folders");
  assert.ok(worst < SYNC_BLOCK_MS / 2, "the process was blocked for " + worst + " ms");
  for (const x of r) assert.ok(x.returned < 100, "checkCommand returned after " + x.returned + " ms");

  // The folder answered within the wait: the answer counts.
  assert.equal(answered.error, null);
  assert.equal(answered.value.cwd, answers);
  assert.ok(answered.ms >= 550 && answered.ms < 1500, answered.ms + " ms");
  // It did not answer within the wait: taken as it is, for the card; the run looks again.
  assert.equal(shortWait.value.cwd, silent);
  assert.ok(shortWait.ms >= 280 && shortWait.ms < 1000, shortWait.ms + " ms");
  assert.equal(SHELL_LIMITS.folderWaitMs, 2000);
  for (const x of [defaultWait, badWait]) {
    assert.equal(x.value.cwd, silent);
    assert.ok(x.ms >= 1950 && x.ms < 3500, x.ms + " ms");
  }
  assert.equal(noWait.value.cwd, silent);
  assert.ok(noWait.ms < 250, noWait.ms + " ms");
  assert.equal(goneLate.value.cwd, gone);
  // A missing folder that says so within the wait is refused, as before.
  assert.equal(goneInTime.value, null);
  assert.deepEqual([goneInTime.error.message, goneInTime.error.summary], ["The folder " + gone + " does not exist.", "Folder not found"]);
  assert.ok(goneInTime.ms >= 750, goneInTime.ms + " ms");
  // Checks of a folder whose look is under way join it: one look each, however often asked.
  assert.deepEqual([a.looks, s.looks, g.looks], [1, 1, 1]);
});

test("a run looks at its folder once, without blocking; the time limit and Stop end the wait", { timeout: 30000 }, async (t) => {
  const slow = slowDisk(t);
  const answers = newFolder("slow-run");
  const silent = newFolder("silent-run");
  const silent2 = newFolder("silent-run-2");
  const a = slow(answers, 600);
  const s = slow(silent, null);
  const s2 = slow(silent2, null);
  // Node as the shell: it starts fast, so a command started late, after its run had ended,
  // would leave its file within the wait at the end.
  const node = { shell: { exe: process.execPath, args: (code) => ["-e", code], kind: "node" } };
  const mark = "require('fs').writeFileSync('ran.txt', 'x'); process.stdout.write(process.cwd())";

  // A folder slow to answer: the command runs there once it has. runCommand returned at once
  // and the process was never blocked.
  const t0 = Date.now();
  const { r: ran, worst } = await worstGap(() => {
    const h = st.runCommand({ command: mark }, { defaultCwd: answers, ...node });
    assert.ok(Date.now() - t0 < 100, "runCommand returned after " + (Date.now() - t0) + " ms");
    return h.promise;
  });
  shape(ran);
  assert.equal(ran.exitCode, 0, ran.text);
  assert.ok(sameDir(body(ran), answers), ran.text);
  assert.ok(fs.existsSync(path.join(answers, "ran.txt")), "the command leaves its file where it runs");
  assert.ok(Date.now() - t0 >= 550);
  assert.ok(worst < SYNC_BLOCK_MS / 2, "the process was blocked for " + worst + " ms");
  assert.deepEqual([a.sync, a.looks], [[], 1]);

  // A folder that does not answer: the card took it as it was, and the run joins the same
  // look. The time limit ends the wait, and nothing runs.
  assert.equal((await check({ command: mark, cwd: silent }, { folderWaitMs: 100, ...node })).cwd, silent);
  const { r: late, ms } = await timed({ command: mark, cwd: silent, timeout_seconds: 1 }, node);
  assert.equal(late.ok, false);
  assert.equal(late.timedOut, true);
  assert.equal(late.text, "Error: The folder " + silent + " did not answer within 1 second (the time limit), so nothing was run.");
  assert.equal(late.summary, "Folder did not answer");
  assert.ok(ms >= 900 && ms < 3000, ms + " ms");
  assert.deepEqual([s.sync, s.looks], [[], 1]);

  // Stop while the folder is being looked at: the run ends at once, as stopped.
  const h = st.runCommand({ command: mark }, { defaultCwd: silent2, ...node });
  await sleep(300);
  const t1 = Date.now();
  h.cancel();
  const stopped = shape(await h.promise);
  assert.ok(Date.now() - t1 < 200, (Date.now() - t1) + " ms");
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.text, "Stopped by the user. Output so far:\n(no output)");
  assert.equal(stopped.summary, "Stopped");

  // The folders answer after all: neither run starts its command then.
  for (const info of [s, s2]) for (const release of info.held.splice(0)) release();
  await sleep(500);
  assert.ok(!fs.existsSync(path.join(silent, "ran.txt")) && !fs.existsSync(path.join(silent2, "ran.txt")), "a command ran after its run ended");
  assert.deepEqual(s2.sync, []);
});

test("runCommand never rejects, whatever it is given", { timeout: 20000 }, async () => {
  const cases = [
    [null, null, "Error: No default folder is set for commands."],
    ["echo hi", { defaultCwd: base }, "Error: No command was given. Put the command to run in \"command\"."],
    [{ command: "" }, { defaultCwd: base }, "Error: The command is empty."],
    [{ command: "x" }, { defaultCwd: base, shell: { exe: "" } }, "Error: opts.shell needs an exe."],
  ];
  for (const [args, opts, text] of cases) {
    const h = st.runCommand(args, opts);
    assert.equal(typeof h.cancel, "function");
    const r = shape(await h.promise);
    assert.equal(r.ok, false);
    assert.equal(r.text, text);
    h.cancel();
    h.cancel();
  }
});

// ---------- runs ----------

test("a command's output and exit code 0", { timeout: 20000 }, async () => {
  const r = await run({ command: sh("Write-Output hello", "echo hello") });
  assert.equal(r.ok, true);
  assert.equal(r.exitCode, 0);
  assert.match(r.text, /^Exit code 0 after \d+\.\d s\n\nhello$/);
  assert.match(r.summary, /^Exit code 0 \(\d+\.\d s\)$/);
  assert.equal(r.stopped, undefined);
  assert.equal(r.timedOut, undefined);
  const quiet = await run({ command: sh("$null = 1", "true") });
  assert.equal(quiet.text.split("\n\n")[1], "(no output)");
});

test("stderr is captured with stdout", { timeout: 20000 }, async () => {
  const r = await run({ command: sh("Write-Output out; [Console]::Error.WriteLine('err')", "echo out; echo err >&2") });
  assert.equal(r.exitCode, 0);
  assert.deepEqual(body(r).split("\n").sort(), ["err", "out"]);
});

test("the command's own exit code", { timeout: 20000 }, async () => {
  const r = await run({ command: "exit 3" });
  assert.equal(r.ok, false);
  assert.equal(r.exitCode, 3);
  assert.match(r.text, /^Exit code 3 after \d+\.\d s\n\n\(no output\)$/);
  assert.match(r.summary, /^Exit code 3 \(\d+\.\d s\)$/);
});

test("a failing native program sets the exit code", { timeout: 20000 }, async () => {
  const r = await run({ command: sh("cmd /c exit 5", "sh -c 'exit 5'") });
  assert.equal(r.ok, false);
  assert.equal(r.exitCode, 5);
});

test("PowerShell: exit codes, errors, table output and syntax errors", { ...winOnly, timeout: 60000 }, async () => {
  const missing = psq(path.join(base, "missing.txt"));
  const cases = [
    // The last statement failed.
    ["Get-Item " + missing, 1, (b) => /Cannot find path/.test(b)],
    // A failure before the last statement does not count.
    ["Get-Item " + missing + "; Write-Output ok", 0, (b) => b.endsWith("\nok")],
    // A native program's code stands even when output follows.
    ["cmd /c exit 5; Write-Output after", 5, (b) => b === "after"],
    ["throw 'boom'", 1, (b) => b.includes("boom")],
    // An error that ends a script ends the command, with exit code 1 even after a program's own
    // code, as in PowerShell itself. A table the formatter still holds when it happens (here the
    // one-object Drive table) is lost, as it is in PowerShell itself: keeping it took a try { }
    // around the command, which made every error below that should end only its statement end
    // the whole command instead.
    ["Get-Location | Select-Object Drive; throw 'boom'", 1, (b) => b.includes("boom")],
    ["cmd /c exit 5; throw 'boom'", 1, (b) => b.includes("boom")],
    ["$ErrorActionPreference = 'Stop'; Get-Item " + missing + "; Write-Output notreached", 1,
      (b) => /Cannot find path/.test(b) && !b.includes("notreached")],
    // An error that ends only its own statement (a command that does not exist, a bad parameter,
    // a .NET method's exception, a division by zero) is reported and the command goes on, as in
    // PowerShell itself: a try { } around the command made each of them end the whole command.
    ["llmchat-no-such-command; Write-Output carried-on", 0, (b) => /llmchat-no-such-command/.test(b) && /^carried-on$/m.test(b)],
    ["Get-ChildItem -NoSuchParameter; Write-Output carried-on", 0, (b) => /NoSuchParameter/.test(b) && /^carried-on$/m.test(b)],
    ["[int]::Parse('x'); Write-Output carried-on", 0, (b) => /^carried-on$/m.test(b)],
    ["$z = 0; 1 / $z; Write-Output carried-on", 0, (b) => /divide by zero/.test(b) && /^carried-on$/m.test(b)],
    ["Write-Output one\nllmchat-no-such-command\nWrite-Output three", 0, (b) => /^one$/m.test(b) && /^three$/m.test(b)],
    ["function f { llmchat-no-such-command; 'in-f' }; f; 'carried-on'", 0, (b) => /^in-f$/m.test(b) && /^carried-on$/m.test(b)],
    ["Write-Output one; llmchat-no-such-command", 1, (b) => /^one$/m.test(b) && /llmchat-no-such-command/.test(b)],
    // PowerShell 7 shows a Write-Error as it would in a script of its own, not with a quote of
    // the line of the wrapper that ran the command.
    ["Write-Error oops", 1, (b) => (st.shellInfo().kind === "pwsh" ? b === "Write-Error: oops" : b.includes("oops"))],
    ["Set-StrictMode -Version Latest; Write-Output ok", 0, (b) => b === "ok"],
    ["Write-Output one; return; Write-Output two", 0, (b) => b === "one"],
    ["Get-Location", 0, (b) => b.toLowerCase().includes(base.toLowerCase())],
    ["1..3 | ForEach-Object { [pscustomobject]@{ n = $_; sq = $_ * $_ } }", 0, (b) => /^n +sq *\n[- ]+\n1 +1 *\n2 +4 *\n3 +9$/.test(b)],
    ["Write-Output \"unclosed", 1, (b) => b.startsWith("PowerShell could not parse the command:\nAt line 1 char 14: ")],
    ["Write-Output 'a'\nGet-Item (\nWrite-Output 'b'", 1, (b) => b.startsWith("PowerShell could not parse the command:\nAt line ")],
    // break or continue outside a loop (a common slip inside ForEach-Object) ends the command,
    // and skipped both the exit-code rules and the table output still being formatted.
    ["cmd /c exit 5; 1..5 | ForEach-Object { if ($_ -eq 3) { break } }", 5, (b) => b === "(no output)"],
    ["[pscustomobject]@{ a = 1; b = 2 }; 1..5 | ForEach-Object { if ($_ -eq 3) { continue } }", 0, (b) => /^a +b *\n[- ]+\n1 +2$/.test(b)],
    // Exit codes as cmd's %ERRORLEVEL% and PowerShell's $LASTEXITCODE show them, not 4294967295.
    ["cmd /c exit -1", -1, (b) => b === "(no output)"],
    ["exit -1", -1, (b) => b === "(no output)"],
    ["cmd /c exit 300", 300, (b) => b === "(no output)"],
    // Text piped to a program arrives as UTF-8 with no byte order mark in front ([Text.Encoding]::UTF8
    // as $OutputEncoding sent EF BB BF first, which breaks JSON parsers, git apply, answers to prompts).
    ["'héllo' | findstr llo", 0, (b) => b === "héllo"],
  ];
  const results = await Promise.all(cases.map(([command]) => run({ command })));
  results.forEach((r, i) => {
    const [command, code, good] = cases[i];
    assert.equal(r.exitCode, code, command + "\n" + r.text);
    assert.ok(good(body(r)), command + "\n" + r.text);
    assert.ok(!r.text.includes("CLIXML"), r.text);
  });
});

test("UTF-8 text survives the trip in and out", { timeout: 30000 }, async () => {
  const runs = [
    run({ command: sh("Write-Output " + psq(S), "printf '%s\\n' " + shq(S)) }),
    run({ command: sh("[Console]::Error.WriteLine(" + psq(S) + ")", "printf '%s\\n' " + shq(S) + " >&2") }),
  ];
  if (WIN) runs.push(run({ command: "cmd /c echo " + S })); // a native program's output too
  for (const r of await Promise.all(runs)) assert.equal(body(r), S, r.text);
});

test("multi-line commands and special characters arrive exactly", { timeout: 30000 }, async () => {
  const special = "a \"b\" 'c' $d `e \\f %PATH% !g & | < > ^ ; #h";
  const runs = [
    run({ command: sh("Write-Output " + psq(special), "printf '%s\\n' " + shq(special)) }),
    run({ command: sh("$a = 2\n$b = 3\nWrite-Output ($a * $b)", "a=2\nb=3\necho $((a * b))") }),
  ];
  if (WIN) runs.push(run({ command: "$a = 2\r\n$b = 3\r\nWrite-Output ($a * $b)" }));
  const [literal, ...lines] = await Promise.all(runs);
  assert.equal(body(literal), special);
  for (const r of lines) assert.equal(body(r), "6", r.text);
});

// bash -c took a command that starts with - or + for more of its own options: it ran nothing
// and printed its usage. On Windows the same option parsing is checked with Git's bash.
test("bash and sh: a command that starts with - or + is run as a command", { timeout: 20000 }, async (t) => {
  let extra;
  if (WIN) {
    const gitBash = path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe");
    if (!fs.existsSync(gitBash)) return t.skip("on Windows this needs Git for Windows' bash");
    extra = { shell: { exe: gitBash, kind: "bash" } };
  }
  for (const command of ["-x", "+x", "--version", "-n; echo hi"]) {
    const r = await run({ command }, extra);
    assert.ok(!/invalid option|option requires an argument/.test(r.text), command + "\n" + r.text);
    assert.match(body(r), /not found/, command + "\n" + r.text);
  }
});

test("commands run in the given folder, the default folder, a relative folder or ~", { timeout: 30000 }, async () => {
  const pwd = sh("(Get-Location).Path", "pwd");
  const [given, byDefault, relative, home] = await Promise.all([
    run({ command: pwd, cwd: sub }),
    run({ command: pwd }),
    run({ script: pwd, folder: "sub dir \u00fc", timeout: 30 }),
    run({ command: pwd, cwd: "~" }),
  ]);
  assert.ok(sameDir(body(given), sub), given.text);
  assert.ok(sameDir(body(byDefault), base), byDefault.text);
  assert.ok(sameDir(body(relative), sub), relative.text);
  const homes = [path.resolve(os.homedir()), fs.realpathSync.native(os.homedir())];
  assert.ok(homes.some((h) => sameDir(body(home), h)), home.text);
});

test("a command of exactly the length limit runs", { timeout: 30000 }, async () => {
  const prefix = sh("Write-Output ok #", "echo ok #");
  const command = prefix + "x".repeat(SHELL_LIMITS.commandChars - prefix.length);
  const r = await run({ command });
  assert.equal(r.exitCode, 0, r.text.slice(0, 500));
  assert.equal(body(r), "ok");
  const over = await run({ command: command + "x" });
  assert.equal(over.ok, false);
  assert.match(over.text, /^Error: The command is too long \(30,001 characters, limit 30,000\)\./);
  assert.equal(over.summary, "Command too long");
});

test("a command that waits for input fails at once instead of hanging", { timeout: 30000 }, async () => {
  const { r, ms } = await timed({ command: sh("Read-Host 'name?'", "read -r answer || echo no-input") });
  if (WIN) {
    assert.equal(r.exitCode, 1);
    assert.match(body(r), /NonInteractive/);
  } else {
    assert.equal(body(r), "no-input");
  }
  assert.ok(ms < 15000, ms + " ms");
});

test("terminal escape sequences and control characters are removed", { timeout: 20000 }, async () => {
  const r = await run({ command: sh(
    "$e = [char]27; Write-Output \"$e[31mred$e[0m and $e]0;title$([char]7)plain$([char]8)!\"",
    "printf '\\033[31mred\\033[0m and \\033]0;title\\007plain\\010!\\n'") });
  assert.equal(body(r), "red and plain!");
});

test("carriage-return progress lines become separate lines", { timeout: 20000 }, async () => {
  const r = await run({ command: sh(
    "[Console]::Out.Write(\"10%`r20%`r100%`r`n\"); Write-Output done",
    "printf '10%%\\r20%%\\r100%%\\r\\ndone\\n'") });
  assert.equal(body(r), "10%\n20%\n100%\ndone");
});

test("long output keeps its head and tail and says exactly how much was cut", { timeout: 60000 }, async () => {
  const y = "y".repeat(90);
  const r = await run({ command: sh(
    "1..3000 | ForEach-Object { 'line {0:d5} {1}' -f $_, ('y' * 90) }",
    "y=$(printf '%090d' 0 | tr 0 y); i=1; while [ \"$i\" -le 3000 ]; do printf 'line %05d %s\\n' \"$i\" \"$y\"; i=$((i+1)); done") });
  assert.equal(r.exitCode, 0);
  const out = body(r);
  const parts = splitCut(out);
  assert.ok(parts, "no cut marker in " + out.slice(0, 200));
  assert.ok(parts.head.startsWith("line 00001 " + y + "\nline 00002 "));
  assert.ok(parts.tail.endsWith("\nline 03000 " + y));
  // 3,000 lines of 101 characters and a line end, less the last line end.
  assert.equal(parts.head.length + parts.count + parts.tail.length, 3000 * 102 - 1);
  assert.ok(parts.head.length <= SHELL_LIMITS.headChars && parts.tail.length <= SHELL_LIMITS.tailChars);
  assert.ok(out.length <= SHELL_LIMITS.resultChars + 50, out.length + " characters");
  // Cut on line ends, since lines are short.
  assert.match(parts.head, /\nline \d{5} y{90}$/);
  assert.match(parts.tail, /^line \d{5} y{90}\n/);
});

// ---------- the output buffer on its own ----------

// Feeds text to a stream writer in chunks of n bytes, so that characters are split.
function feed(w, text, n) {
  const buf = Buffer.from(text, "utf8");
  for (let i = 0; i < buf.length; i += n) w.write(buf.subarray(i, i + n));
}

test("output buffer: memory stays bounded and the count of what was cut is exact", () => {
  const keep = 1000;
  const out = new st.ShellOutput(keep);
  const w = out.stream();
  const lines = [];
  for (let i = 1; i <= 5000; i++) lines.push("line " + String(i).padStart(5, "0") + " " + "z".repeat(40));
  const all = lines.join("\n") + "\n";
  const buf = Buffer.from(all);
  for (let i = 0; i < buf.length; i += 4096) {
    w.write(buf.subarray(i, i + 4096));
    assert.ok(out.head.length <= keep, "head " + out.head.length);
    assert.ok(out.tail.length <= 2 * keep, "tail " + out.tail.length);
  }
  w.end();
  assert.equal(out.render(),
    all.slice(0, keep) + "\n[... " + fmt(all.length - 2 * keep) + " characters cut ...]\n" + all.slice(all.length - keep, -1));
});

test("output buffer: the model's share is cut on line ends", () => {
  const out = new st.ShellOutput(SHELL_LIMITS.keepChars);
  const lines = [];
  for (let i = 0; i < 100; i++) lines.push("L" + String(i).padStart(3, "0") + " " + "q".repeat(295));
  const all = lines.join("\n");
  feed(out.stream(), all + "\n", 65536);
  const text = out.render();
  const parts = splitCut(text);
  assert.ok(parts);
  assert.ok(parts.head.length <= SHELL_LIMITS.headChars && parts.head.length >= SHELL_LIMITS.headChars * 0.9, "head " + parts.head.length);
  assert.ok(parts.tail.length <= SHELL_LIMITS.tailChars && parts.tail.length >= SHELL_LIMITS.tailChars * 0.9, "tail " + parts.tail.length);
  assert.ok(all.startsWith(parts.head + "\n"));
  assert.ok(all.endsWith("\n" + parts.tail));
  assert.equal(parts.head.length + parts.count + parts.tail.length, all.length);
  // Short output is left alone, apart from blank lines at the start and space at the end.
  const small = new st.ShellOutput(SHELL_LIMITS.keepChars);
  feed(small.stream(), "\n\nfirst\n\nsecond  \n\n", 3);
  assert.equal(small.render(), "first\n\nsecond");
  assert.equal(new st.ShellOutput(10).render(), "(no output)");
});

test("output buffer: chunk boundaries split no character, line end or escape sequence", () => {
  const out = new st.ShellOutput(SHELL_LIMITS.keepChars);
  const w = out.stream();
  feed(w, "h\u00e9llo \ud83d\ude00\r\nnext\x1b[31mred\x1b[0m\x1b[?25l\x1b]0;title\x07 end \x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\\r", 1);
  w.end();
  assert.equal(out.render(), "h\u00e9llo \ud83d\ude00\nnextred end link");
  // Two streams in turn: each keeps its own half characters and its own \r\n.
  const two = new st.ShellOutput(SHELL_LIMITS.keepChars);
  const a = two.stream();
  const b = two.stream();
  const e = Buffer.from("\u00e9");
  a.write(Buffer.from("A"));
  a.write(e.subarray(0, 1));
  b.write(Buffer.from("B\r"));
  a.write(Buffer.concat([e.subarray(1), Buffer.from("\n")]));
  b.write(Buffer.from("\nC\n"));
  a.end();
  b.end();
  assert.equal(two.render(), "AB\u00e9\n\nC");
  // Control characters go, tabs and line ends stay; runs of \r make one line end.
  const ctl = new st.ShellOutput(SHELL_LIMITS.keepChars);
  feed(ctl.stream(), "a\x00b\x07c\x08d\x0be\x0cf\x7fg\u0085h\ti\r\r\nj\rk", 5);
  assert.equal(ctl.render(), "abcdefgh\ti\nj\nk");
});

test("output buffer: a flood of carriage returns is not held back whole", { timeout: 30000 }, () => {
  // A trailing run of \r is held back in case a \n follows. The whole run was held, so output
  // of nothing but \r grew without bound and was copied again on every chunk: 64 MB of it
  // stalled the main process for 46 s and took 340 MB.
  const out = new st.ShellOutput(1000);
  const w = out.stream();
  const chunk = Buffer.alloc(65536, 13);
  const t0 = Date.now();
  for (let i = 0; i < 512; i++) { // 32 MiB
    w.write(chunk);
    if (i === 1) assert.ok(out.head.length > 0, "128 KiB of \\r are all still held back");
  }
  w.write(Buffer.from("end\n"));
  w.end();
  assert.equal(out.render(), "end");
  assert.ok(Date.now() - t0 < 5000, (Date.now() - t0) + " ms for 32 MiB");
  // Runs that fit in what is held back still make one line end, however they are split.
  const lines = new st.ShellOutput(SHELL_LIMITS.keepChars);
  const lw = lines.stream();
  feed(lw, "a" + "\r".repeat(3000) + "\nb", 1024);
  lw.end();
  assert.equal(lines.render(), "a\nb");
});

test("output buffer: cuts never split a surrogate pair", { timeout: 20000 }, async () => {
  for (const prefix of ["", "a"]) {
    const out = new st.ShellOutput(SHELL_LIMITS.keepChars);
    feed(out.stream(), prefix + "\ud83d\ude00".repeat(50000), 4096);
    const text = out.render();
    assert.ok(text.isWellFormed(), "prefix " + JSON.stringify(prefix));
    const parts = splitCut(text);
    assert.ok(parts);
    assert.equal(parts.head.length + parts.count + parts.tail.length, prefix.length + 100000);
  }
  // Where the kept head and tail end.
  const small = new st.ShellOutput(5);
  const w = small.stream();
  w.write(Buffer.from("ab" + "\ud83d\ude00".repeat(6)));
  w.end();
  assert.equal(small.render(), "ab\ud83d\ude00\n[... 6 characters cut ...]\n\ud83d\ude00\ud83d\ude00");
  // And through a real run, in a shell that writes emoji only.
  const node = { exe: process.execPath, args: (code) => ["-e", code], kind: "node" };
  const r = await run({ command: "process.stdout.write('x' + '\\u{1F600}'.repeat(50000))" }, { shell: node });
  assert.equal(r.exitCode, 0, r.text.slice(0, 300));
  const parts = splitCut(body(r));
  assert.ok(parts);
  assert.ok(parts.head.startsWith("x\ud83d\ude00\ud83d\ude00"));
  assert.ok(parts.tail.endsWith("\ud83d\ude00"));
  assert.equal(parts.head.length + parts.count + parts.tail.length, 100001);
});

// ---------- environment, time limits and Stop ----------

test("the command does not get NODE_OPTIONS, ELECTRON_RUN_AS_NODE or the variable that carried it", { timeout: 20000 }, async () => {
  const env = Object.assign({}, process.env, {
    NODE_OPTIONS: "--no-warnings", ELECTRON_RUN_AS_NODE: "1", LLMCHAT_TEST: "yes", LOCAL_LLM_CHAT_COMMAND: "stray",
  });
  const r = await run({ command: sh(
    "Write-Output ('[' + $env:NODE_OPTIONS + '][' + $env:ELECTRON_RUN_AS_NODE + '][' + $env:LLMCHAT_TEST + '][' + " +
      "$env:LOCAL_LLM_CHAT_COMMAND + ']'); cmd /c \"echo [%LOCAL_LLM_CHAT_COMMAND%]\"",
    "echo \"[$NODE_OPTIONS][$ELECTRON_RUN_AS_NODE][$LLMCHAT_TEST][$LOCAL_LLM_CHAT_COMMAND]\"") }, { env });
  // cmd leaves an undefined %variable% as it is, so programs the command starts do not see it either.
  assert.equal(body(r), sh("[][][yes][]\n[%LOCAL_LLM_CHAT_COMMAND%]", "[][][yes][]"));
});

// A command that writes the PID of its shell to a file, then sleeps: whether the shell is gone,
// and how soon, tells a kill from a run that merely stopped waiting (which would end only after
// the limit and killWaitMs).
const sleepingShell = (file) => sh(
  "Set-Content -LiteralPath " + psq(file) + " -Value $PID; Write-Output before; Start-Sleep -Seconds 30",
  "echo $$ > " + shq(file) + "; echo before; sleep 30");

test("a time limit stops a command that runs too long", { timeout: 30000 }, async () => {
  const file = pidFile("limit-shell.pid");
  const { r, ms } = await timed({ command: sleepingShell(file), timeout_seconds: 3 });
  assert.equal(r.ok, false);
  assert.equal(r.timedOut, true);
  assert.equal(r.stopped, undefined);
  assert.equal(r.exitCode, undefined);
  // A slow start can leave no output before the limit.
  assert.match(r.text, /^Stopped after 3 seconds \(the time limit\)\. Output so far:\n(before|\(no output\))$/);
  assert.equal(r.summary, "Timed out after 3 s");
  // The shell was killed, and at once: not left to run while the result waited for killWaitMs.
  assert.ok(ms >= 2900 && ms < 3000 + SHELL_LIMITS.killWaitMs - 1500, ms + " ms");
  const pid = readPid(file);
  assert.ok(pid > 0, "the command did not write its shell's PID");
  assert.ok(await waitFor(() => !isAlive(pid), 5000), "process " + pid + " is still running");
});

test("the time limit kills the whole process tree", { timeout: 40000 }, async () => {
  const file = pidFile("tree-timeout.pid");
  const { r, ms } = await timed({ command: treeCommand(file), timeout_seconds: 3 });
  const pid = readPid(file);
  assert.equal(r.timedOut, true, r.text);
  assert.equal(r.text, "Stopped after 3 seconds (the time limit). Output so far:\nstarted");
  assert.equal(r.summary, "Timed out after 3 s");
  assert.ok(ms < 3000 + 7000, ms + " ms");
  assert.ok(pid > 0, "the command did not write its child's PID");
  assert.ok(await waitFor(() => !isAlive(pid), 5000), "process " + pid + " is still running");
});

test("cancel kills the whole process tree", { timeout: 40000 }, async () => {
  const file = pidFile("tree-cancel.pid");
  const h = st.runCommand({ command: treeCommand(file) }, { defaultCwd: base });
  const started = await waitFor(() => readPid(file) > 0, 15000);
  const pid = readPid(file);
  const t0 = Date.now();
  h.cancel();
  const r = shape(await h.promise);
  const ms = Date.now() - t0;
  assert.ok(started, "the command did not write its child's PID");
  assert.equal(r.ok, false);
  assert.equal(r.stopped, true, r.text);
  assert.equal(r.timedOut, undefined);
  assert.equal(r.exitCode, undefined);
  assert.match(r.text, /^Stopped by the user\. Output so far:\n/);
  assert.equal(r.summary, "Stopped");
  assert.ok(ms < 7000, ms + " ms");
  assert.ok(await waitFor(() => !isAlive(pid), 5000), "process " + pid + " is still running");
});

test("cancel: during a sleep, at once, twice, and after the end", { timeout: 40000 }, async () => {
  const file = pidFile("cancel-sleep.pid");
  const h = st.runCommand({ command: sleepingShell(file) }, { defaultCwd: base });
  assert.ok(await waitFor(() => readPid(file) > 0, 15000), "the command did not start");
  const pid = readPid(file);
  let t0 = Date.now();
  h.cancel();
  h.cancel();
  const r = shape(await h.promise);
  assert.equal(r.stopped, true);
  assert.match(r.text, /^Stopped by the user\. Output so far:\n/);
  assert.equal(r.summary, "Stopped");
  // The shell was killed, and at once: not left to run while the result waited for killWaitMs.
  assert.ok(Date.now() - t0 < SHELL_LIMITS.killWaitMs - 1500, (Date.now() - t0) + " ms");
  assert.ok(await waitFor(() => !isAlive(pid), 5000), "process " + pid + " is still running");
  h.cancel(); // after the end: nothing happens

  // At once, before the shell has had a chance to start: no shell is started at all, not even
  // later, when the folder has been looked at.
  const never = pidFile("cancel-at-once.pid");
  const h2 = st.runCommand({ command: sleepingShell(never) }, { defaultCwd: base });
  h2.cancel();
  t0 = Date.now();
  const r2 = shape(await h2.promise);
  assert.equal(r2.stopped, true);
  assert.match(r2.text, /^Stopped by the user\. Output so far:\n/);
  assert.ok(Date.now() - t0 < SHELL_LIMITS.killWaitMs - 1500, (Date.now() - t0) + " ms");
  await sleep(3000); // long enough for a shell started late to have written its PID
  const late = readPid(never);
  if (late > 0) { try { process.kill(late, "SIGKILL"); } catch (e) { /* gone */ } }
  assert.equal(late, 0, "a shell was started after the run had been stopped (PID " + late + ")");

  // After a run that ended by itself, cancel changes nothing.
  const h3 = st.runCommand({ command: sh("Write-Output done", "echo done") }, { defaultCwd: base });
  const r3 = shape(await h3.promise);
  h3.cancel();
  h3.cancel();
  assert.equal(r3.exitCode, 0);
  assert.equal(body(r3), "done");
});

test("a background process that keeps the output open does not hold up the run", { timeout: 30000 }, async () => {
  const file = pidFile("background.pid");
  const { r, ms } = await timed({ command: sh(
    "cmd /c \"start /b ping -n 30 " + pingAddress() + "\"; Write-Output done",
    "(sleep 30 & echo $! > " + shq(file) + ") ; echo done") });
  assert.equal(r.exitCode, 0, r.text);
  assert.match(body(r), /done$/);
  // The shell exited at once; the run waited the drain time for the pipes, and no longer.
  assert.ok(ms >= SHELL_LIMITS.drainMs - 50 && ms < 5000, ms + " ms");
});

test("a shell that cannot be started is reported", { timeout: 20000 }, async () => {
  const exe = path.join(base, WIN ? "no-such-shell.exe" : "no-such-shell");
  const r = await run({ command: "echo hi" }, { shell: { exe } });
  assert.equal(r.ok, false);
  assert.ok(r.text.startsWith("Error: the shell " + exe + " could not be started ("), r.text);
  assert.equal(r.summary, "The shell did not start");
  assert.equal(r.exitCode, undefined);
});

test("a shell ended by a signal says so", { ...posixOnly, timeout: 20000 }, async () => {
  const r = await run({ command: "echo bye; kill -TERM $$" });
  assert.equal(r.ok, false);
  assert.equal(r.exitCode, undefined);
  assert.match(r.text, /^Ended by signal SIGTERM after \d+\.\d s\n\nbye$/);
  assert.match(r.summary, /^Ended by SIGTERM \(\d+\.\d s\)$/);
});

test("Windows PowerShell 5.1 follows the same rules", { ...ps51Only, timeout: 60000 }, async () => {
  const shell = { exe: PS51, kind: "powershell" };
  const missing = psq(path.join(base, "missing.txt"));
  const cases = [
    ["Write-Output " + psq(S), 0, (b) => b === S],
    ["Get-Item " + missing, 1, (b) => /Cannot find path/.test(b)],
    ["exit 3", 3, (b) => b === "(no output)"],
    ["cmd /c exit 5; Write-Output after", 5, (b) => b === "after"],
    ["Get-Location | Select-Object Drive; throw 'boom'", 1, (b) => b.includes("boom")],
    ["Get-Location", 0, (b) => b.toLowerCase().includes(base.toLowerCase())],
    ["Write-Output \"unclosed", 1, (b) => b.startsWith("PowerShell could not parse the command:\nAt line 1 char 14: ")],
    // && is PowerShell 7 only, as the tool description warns.
    ["Write-Output a && Write-Output b", 1, (b) => b.startsWith("PowerShell could not parse the command:")],
    ["cmd /c exit 5; 1..5 | ForEach-Object { if ($_ -eq 3) { break } }", 5, (b) => b === "(no output)"],
    ["[pscustomobject]@{ a = 1; b = 2 }; break", 0, (b) => /^a +b *\n[- ]+\n1 +2$/.test(b)],
    ["cmd /c exit -1", -1, (b) => b === "(no output)"],
    ["'héllo' | findstr llo", 0, (b) => b === "héllo"],
    ["llmchat-no-such-command; Write-Output carried-on", 0, (b) => /llmchat-no-such-command/.test(b) && /^carried-on$/m.test(b)],
    ["[int]::Parse('x'); Write-Output carried-on", 0, (b) => /^carried-on$/m.test(b)],
    ["Write-Output one\nllmchat-no-such-command\nWrite-Output three", 0, (b) => /^one$/m.test(b) && /^three$/m.test(b)],
    ["Write-Output one; llmchat-no-such-command", 1, (b) => /^one$/m.test(b) && /llmchat-no-such-command/.test(b)],
  ];
  const results = await Promise.all(cases.map(([command]) => run({ command }, { shell })));
  results.forEach((r, i) => {
    const [command, code, good] = cases[i];
    assert.equal(r.exitCode, code, command + "\n" + r.text);
    assert.ok(good(body(r)), command + "\n" + r.text);
    // Errors come as text, not as CLIXML.
    assert.ok(!r.text.includes("CLIXML"), r.text);
  });
});

// ---------- audit fixes: Windows PowerShell 5.1's own habits, and programs that do not speak UTF-8 ----------

// Hebrew, an accented letter and an em dash, built here so that no editor can change them.
const E_ACUTE = String.fromCharCode(0xe9);
const SHALOM = String.fromCharCode(0x5e9, 0x5dc, 0x5d5, 0x5dd);
const HEB = SHALOM + " caf" + E_ACUTE + " " + String.fromCharCode(0x2014) + " x";
const FFFD = String.fromCharCode(0xfffd);

// A program's stderr merged by 2>&1 is a failure to Windows PowerShell 5.1 even when the program
// exited 0, and each line of it prints as six lines of error record. Both shells must give the
// program's own exit code and its plain text.
const STDERR_CASES = sh(
  [
    ["cmd /c \"echo done & echo a warning 1>&2\" 2>&1", 0, "done\na warning"],
    ["cmd /c \"echo only stderr 1>&2\" 2>&1", 0, "only stderr"],
    ["cmd /c \"echo bad 1>&2 & exit 3\" 2>&1", 3, "bad"],
    ["cmd /c \"echo w 1>&2\" 2>&1; Get-Item " + psq(path.join(base, "missing-1.txt")), 1, null],
    ["Get-Item " + psq(path.join(base, "missing-2.txt")) + "; cmd /c \"echo w 1>&2\" 2>&1", 0, null],
    // Two or more lines on stderr: Windows PowerShell 5.1 then names the latest error record
    // NativeCommandErrorMessage, not NativeCommandError (git push, pip, npm and docker do this).
    ["cmd /c \"echo a 1>&2 & echo b 1>&2\" 2>&1", 0, "a\nb"],
    ["cmd /c \"echo a 1>&2 & echo b 1>&2 & echo c 1>&2\" 2>&1", 0, "a\nb\nc"],
    ["cmd /c \"echo out & echo a 1>&2 & echo b 1>&2 & echo c 1>&2\" 2>&1", 0, "out\na\nb\nc"],
    ["cmd /c \"echo a 1>&2 & echo b 1>&2 & exit 3\" 2>&1", 3, "a\nb"],
    ["cmd /c \"echo a 1>&2 & echo b 1>&2\" 2>&1; Get-Item " + psq(path.join(base, "missing-3.txt")), 1, null],
  ],
  [
    ["sh -c 'echo done; echo a warning 1>&2' 2>&1", 0, "done\na warning"],
    ["sh -c 'echo bad 1>&2; exit 3' 2>&1", 3, "bad"],
    ["sh -c 'echo a 1>&2; echo b 1>&2; echo c 1>&2' 2>&1", 0, "a\nb\nc"],
  ]);

function checkStderrCase(r, [command, code, text]) {
  assert.equal(r.exitCode, code, command + "\n" + r.text);
  assert.equal(r.ok, code === 0, command);
  if (text === null) return;
  // cmd's echo leaves a space at the end of each line.
  assert.equal(body(r).replace(/ +$/gm, ""), text, command);
  assert.ok(!/NativeCommandError|CategoryInfo|At line:/.test(r.text), command + "\n" + r.text);
}

test("a program that writes to stderr under 2>&1 keeps its own exit code and a plain text", { timeout: 60000 }, async () => {
  const results = await Promise.all(STDERR_CASES.map(([command]) => run({ command })));
  results.forEach((r, i) => checkStderrCase(r, STDERR_CASES[i]));
});

test("Windows PowerShell 5.1: stderr under 2>&1 is no failure, and prints as plain text", { ...ps51Only, timeout: 60000 }, async () => {
  const shell = { exe: PS51, kind: "powershell" };
  const results = await Promise.all(STDERR_CASES.map(([command]) => run({ command }, { shell })));
  results.forEach((r, i) => checkStderrCase(r, STDERR_CASES[i]));
  // The failure that is real still is one: a cmdlet that fails after the program.
  assert.match(results[3].text, /Cannot find path/);
});

test("Windows PowerShell 5.1: a Write-Error does not quote the whole command, or the line this app adds", { ...ps51Only, timeout: 60000 }, async () => {
  const shell = { exe: PS51, kind: "powershell" };
  const command = ["$items = 1..3", "foreach ($i in $items) {", "  Write-Error \"bad $i\"", "}", "Write-Output finished"].join("\n");
  const r = await run({ command }, { shell });
  assert.equal(r.exitCode, 0, r.text);
  for (const k of [1, 2, 3]) assert.ok(r.text.includes("bad " + k), "bad " + k + "\n" + r.text);
  assert.ok(r.text.includes("finished"), r.text);
  assert.ok(!r.text.includes("foreach ($i in $items)"), "the command is not repeated:\n" + r.text);
  assert.ok(!r.text.includes("__llmchat_ok"), "nothing of this app's own lines:\n" + r.text);
  // What an error costs does not grow with the length of the command (it did: the whole
  // command came back with each of them).
  const padded = await run({ command: "# " + "x".repeat(3000) + "\n" + command }, { shell });
  assert.equal(padded.exitCode, 0, padded.text);
  assert.ok(Math.abs(padded.text.length - r.text.length) < 60, r.text.length + " characters, and " + padded.text.length + " with a longer command");
  // The command's own exit still ends the run with its code and its output.
  const exit = await run({ command: "Write-Output a; exit 4" }, { shell });
  assert.equal(exit.exitCode, 4);
  assert.equal(body(exit), "a");
});

test("Windows PowerShell 5.1: files are read and written as UTF-8, and curl needs no -UseBasicParsing", { ...ps51Only, timeout: 60000 }, async (t) => {
  const shell = { exe: PS51, kind: "powershell" };
  const dir = path.join(base, "enc51");
  fs.mkdirSync(dir);
  // A UTF-8 file with no byte order mark, as write_file makes one.
  fs.writeFileSync(path.join(dir, "u8.txt"), HEB, "utf8");
  // Get-Content shows what is in the file, not mojibake.
  let r = await run({ command: "Get-Content -LiteralPath u8.txt", cwd: dir }, { shell });
  assert.equal(r.exitCode, 0, r.text);
  assert.equal(body(r), HEB);
  // Set-Content, Add-Content, Out-File, > and Export-Csv keep every letter, as UTF-8.
  r = await run({
    command: ["$t = Get-Content -LiteralPath u8.txt", "Set-Content -LiteralPath a.txt -Value $t", "Add-Content -LiteralPath a.txt -Value $t",
      "$t | Out-File -LiteralPath b.txt", "$t > c.txt", "[pscustomobject]@{ name = $t } | Export-Csv -LiteralPath d.csv -NoTypeInformation"].join("\n"),
    cwd: dir,
  }, { shell });
  assert.equal(r.exitCode, 0, r.text);
  for (const f of ["a.txt", "b.txt", "c.txt", "d.csv"]) {
    const bytes = fs.readFileSync(path.join(dir, f));
    assert.ok(bytes.slice(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), f + " starts with " + bytes.slice(0, 3).toString("hex"));
    assert.ok(bytes.toString("utf8").includes(HEB), f + " holds " + JSON.stringify(bytes.toString("utf8")));
  }
  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8").replace(/^\uFEFF/, ""), HEB + "\r\n" + HEB + "\r\n");
  // An explicit -Encoding still wins over the default.
  r = await run({ command: "Set-Content -LiteralPath e.txt -Value 'abc' -Encoding Ascii", cwd: dir }, { shell });
  assert.equal(r.exitCode, 0, r.text);
  assert.deepEqual([...fs.readFileSync(path.join(dir, "e.txt"))], [0x61, 0x62, 0x63, 0x0d, 0x0a]);
  // What the tool text offers for a script or JSON file that another program reads: no byte order mark.
  r = await run({ command: "[IO.File]::WriteAllText((Join-Path (Get-Location) 'f.json'), '{}')", cwd: dir }, { shell });
  assert.equal(r.exitCode, 0, r.text);
  assert.deepEqual([...fs.readFileSync(path.join(dir, "f.json"))], [0x7b, 0x7d]);

  // Invoke-WebRequest, and curl and wget (its aliases), run without the first-run prompt that
  // -NonInteractive refuses.
  const server = http.createServer((req, res) => { res.setHeader("Content-Type", "text/plain"); res.end("pong"); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const url = "http://127.0.0.1:" + server.address().port + "/";
  for (const word of ["Invoke-WebRequest", "curl", "wget"]) {
    r = await run({ command: "(" + word + " " + url + ").Content" }, { shell });
    assert.equal(r.exitCode, 0, word + "\n" + r.text);
    assert.equal(body(r), "pong", word);
  }
});

test("Windows PowerShell 5.1: an ANSI file reads as U+FFFD with a note that says how to read it, and -Encoding Default does", { ...ps51Only, timeout: 60000 }, async () => {
  const shell = { exe: PS51, kind: "powershell" };
  const dir = path.join(base, "ansi51");
  fs.mkdirSync(dir);
  // No byte order mark, and a byte that is not UTF-8 (e with an acute accent in code page 1252).
  fs.writeFileSync(path.join(dir, "ansi.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0d, 0x0a]));
  let r = await run({ command: "Get-Content -LiteralPath ansi.txt", cwd: dir }, { shell });
  assert.equal(r.exitCode, 0, r.text);
  assert.ok(r.text.includes("caf" + FFFD), JSON.stringify(r.text));
  // The note blames the program, or this file: it names the way to read the file as it is.
  assert.match(r.text, /Get-Content -Encoding Default/);
  r = await run({ command: "Get-Content -LiteralPath ansi.txt -Encoding Default", cwd: dir }, { shell });
  assert.equal(r.exitCode, 0, r.text);
  assert.match(body(r), new RegExp("^caf[^" + FFFD + "]$"));
  assert.ok(!r.text.includes("not valid UTF-8"), r.text);
});

test("the tool text for Windows PowerShell 5.1 says its files carry a byte order mark, and the way around it", () => {
  const d = st.shellSentence("powershell");
  assert.match(d, /Windows PowerShell 5\.1/);
  assert.match(d, /byte order mark/);
  assert.match(d, /-Encoding Default/);
  assert.match(d, /-Encoding ASCII/);
  assert.match(d, /WriteAllText/);
  // PowerShell 7 reads and writes UTF-8 without one; its text says nothing of it.
  assert.doesNotMatch(st.shellSentence("pwsh"), /byte order mark/);
  assert.equal(st.shellSentence(), st.shellSentence(st.shellInfo().kind));
});

test("Windows PowerShell 5.1 runs script files (npm, a venv's Activate.ps1) under the stock Restricted policy", { ...ps51Only, timeout: 60000 }, async () => {
  const shell = { exe: PS51, kind: "powershell" };
  fs.writeFileSync(path.join(base, "hello.ps1"), "Write-Output 'hello from a script'\r\n");
  // A process-scope policy from the environment stands in for the stock one.
  const env = Object.assign({}, process.env, { PSExecutionPolicyPreference: "Restricted" });
  const r = await run({ command: ".\\hello.ps1" }, { shell, env });
  assert.equal(r.exitCode, 0, r.text);
  assert.equal(body(r), "hello from a script");
});

test("the command's environment has Python's UTF-8 mode on, unless the user's own says otherwise", { timeout: 30000 }, async () => {
  const show = sh("Write-Output \"[$env:PYTHONUTF8]\"", "echo \"[$PYTHONUTF8]\"");
  const keep = Object.assign({}, process.env);
  delete keep.PYTHONUTF8;
  delete keep.pythonutf8;
  let r = await run({ command: show }, { env: keep });
  assert.equal(body(r), "[1]", r.text);
  r = await run({ command: show }, { env: Object.assign({}, keep, { PYTHONUTF8: "0" }) });
  assert.equal(body(r), "[0]", "the user's own setting stays");
  if (WIN) {
    r = await run({ command: show }, { env: Object.assign({}, keep, { pythonutf8: "0" }) });
    assert.equal(body(r), "[0]", "a variable is the same one whatever its case on Windows");
  }
});

test("Python prints non-ASCII text through a pipe as UTF-8", { timeout: 60000 }, async (t) => {
  const { spawnSync } = require("child_process");
  const py = WIN ? "python" : "python3";
  // On a Mac without the command line tools, python3 is a stub that opens an install window: not asked.
  if (process.platform === "darwin" && spawnSync("xcode-select", ["-p"]).status !== 0) {
    t.skip("the Xcode command line tools are not installed");
    return;
  }
  const probe = spawnSync(py, ["-c", "print(1)"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) { t.skip("no Python on PATH"); return; }
  const r = await run({ command: py + " -c \"print('caf' + chr(0xe9) + ' ' + chr(0x5e9) + chr(0x5dc))\"" });
  assert.equal(r.exitCode, 0, r.text);
  assert.equal(body(r), "caf" + E_ACUTE + " " + String.fromCharCode(0x5e9, 0x5dc));
});

test("a program that does not write UTF-8 gets a note: the replaced bytes show as U+FFFD, and the model is told", () => {
  const out = new st.ShellOutput(SHELL_LIMITS.keepChars);
  const w = out.stream();
  w.write(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])); // "caf" and the cp1252 byte for e with an acute accent
  w.end();
  const text = out.render();
  assert.ok(text.startsWith("caf" + FFFD + "\n"), JSON.stringify(text));
  assert.match(text, /\n\[Some output was not valid UTF-8 and shows as U\+FFFD/);
  assert.match(text, /system's code page/);
  // A file read can be in that code page too, and the note says how to read it.
  if (WIN) assert.match(text, /Get-Content -Encoding Default/);
  // Clean text, even with other non-ASCII characters in it, gets none.
  const fine = new st.ShellOutput(SHELL_LIMITS.keepChars);
  const w2 = fine.stream();
  w2.write(Buffer.from("caf" + E_ACUTE + " " + SHALOM + "\n", "utf8"));
  w2.end();
  assert.equal(fine.render(), "caf" + E_ACUTE + " " + SHALOM);
});

test("the tool description tells the model about console tools that write names in the system's code page", { ...winOnly }, () => {
  const d = st.SHELL_TOOL_DEFS[0].function.description;
  assert.match(d, /tree, attrib, robocopy, findstr/);
  // Still short (the model reads it with every request); Windows PowerShell 5.1 has more to say.
  assert.ok(d.length < (st.shellInfo().kind === "powershell" ? 800 : 600), d.length + " characters");
});
