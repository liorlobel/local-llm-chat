"use strict";
// What shelltools.js does differently on macOS, and that it does nothing differently anywhere else.
// The platform is injected (an option, or an argument), so most of this runs on Windows and Linux
// too, where it can only touch the parts that are plain logic: the shell chosen, the arguments, the
// environment, the kill, the hints, the text for the model. Runs that start real programs use node
// itself as the "shell" where they can (that works on every system), and a real POSIX shell where
// they must, and those skip on Windows.
//
// The first half pins Windows and Linux: each answer is compared with the one the code gave before
// macOS was added (a reference copy of the old function, or the old text written out).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const st = require("../shelltools");

const { SHELL_LIMITS } = st;
const WIN = process.platform === "win32";
const posixOnly = { skip: WIN ? "only Linux and macOS end processes with signals" : false };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await sleep(40);
  }
  return !!check();
}

// ---------- folders and leftovers ----------

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-mac-")));
const pidFiles = [];

function pidFile(name) {
  const file = path.join(base, name);
  pidFiles.push(file);
  return file;
}

function readPid(file) {
  try {
    const n = parseInt(fs.readFileSync(file, "utf8").trim(), 10);
    return n > 0 ? n : 0;
  } catch (e) {
    return 0;
  }
}

// Alive and not a zombie. kill(pid, 0) says yes for a zombie, so the state decides (Linux has
// /proc, macOS has ps).
function isAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return e.code === "EPERM";
  }
  try {
    if (process.platform === "linux") {
      const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
      return stat[stat.lastIndexOf(")") + 2] !== "Z";
    }
    if (process.platform === "darwin") {
      const state = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
      return state !== "" && state[0] !== "Z";
    }
  } catch (e) {
    return false;
  }
  return true;
}

// What a process runs, to see that a PID is still one of the tests' own sleeps. "" when unknown.
function commOf(pid) {
  try {
    if (process.platform === "linux") return fs.readFileSync("/proc/" + pid + "/cmdline", "utf8");
    return execFileSync("ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8" }).trim();
  } catch (e) {
    return "";
  }
}

test.after(() => {
  if (!WIN) {
    for (const file of pidFiles) {
      const pid = readPid(file);
      if (!pid || !isAlive(pid)) continue;
      if (!path.basename(commOf(pid)).startsWith("sleep")) continue;
      try { process.kill(pid, "SIGKILL"); } catch (e) { /* already gone */ }
    }
  }
  try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (e) { /* left in the temp folder */ }
});

// ---------- a "shell" that works everywhere: node itself ----------

const nodeShell = { kind: "custom", exe: process.execPath, args: (command) => ["-e", command] };

// A stand-in for shellenv.js that records what the run asked of it.
function fakeShellenv(opts) {
  const o = opts || {};
  const f = { userPaths: 0, envFors: 0, notes: 0 };
  f.userPath = () => {
    f.userPaths++;
    if (o.userPathFails) return Promise.reject(new Error("no login shell"));
    return o.gate || Promise.resolve("/fake/bin");
  };
  f.envFor = (src) => {
    f.envFors++;
    if (o.envForThrows) throw new Error("broken");
    const env = {};
    for (const [k, v] of Object.entries(src)) {
      if (["PATH", "LANG", "LC_ALL", "TERM"].includes(k.toUpperCase())) continue;
      env[k] = v;
    }
    env.PATH = "/fake/bin" + path.delimiter + String(src.PATH || src.Path || "");
    env.HOMEBREW_PREFIX = "/opt/fake";
    return env;
  };
  f.note127 = () => { f.notes++; };
  return f;
}

const runNode = (code, extra) => st.runCommand({ command: code }, Object.assign({ defaultCwd: base, shell: nodeShell }, extra));

// ===================================================================
// Windows and Linux: nothing changes
// ===================================================================

// The function as it was before macOS was added (shelltools.js at the parent commit).
function oldCleanEnv(src, isWin) {
  const env = {};
  for (const [k, v] of Object.entries(src || {})) {
    if (v === undefined || v === null) continue;
    const name = isWin ? k.toUpperCase() : k;
    if (name === "ELECTRON_RUN_AS_NODE" || name === "NODE_OPTIONS" || name === "LOCAL_LLM_CHAT_COMMAND") continue;
    env[k] = String(v);
  }
  if (!Object.keys(env).some((k) => (isWin ? k.toUpperCase() : k) === "PYTHONUTF8")) env.PYTHONUTF8 = "1";
  return env;
}

const ENVS = [
  {},
  undefined,
  null,
  { PATH: "/usr/bin:/bin", HOME: "/home/me" },
  { Path: "C:\\Windows", SystemRoot: "C:\\Windows", TEMP: "C:\\Temp" },
  { PYTHONUTF8: "0", PATH: "/x" },
  { pythonutf8: "0", Path: "C:\\x" },
  { ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: "--x", LOCAL_LLM_CHAT_COMMAND: "secret", KEEP: "yes" },
  { electron_run_as_node: "1", node_options: "--x", local_llm_chat_command: "secret", KEEP: "yes" },
  { A: undefined, B: null, C: 3, D: false, E: "" },
  { LANG: "he_IL.UTF-8", TERM: "xterm", LC_ALL: "C" },
  { TERM: "" },
];

for (const platform of ["win32", "linux"]) {
  test("cleanEnv on " + platform + " is what it was before macOS: no LANG, no TERM, the same variables", () => {
    for (const env of ENVS) {
      const got = st.cleanEnv(env, platform);
      assert.deepEqual(got, oldCleanEnv(env, platform === "win32"), JSON.stringify(env));
      assert.ok(!("TERM" in got) || (env && env.TERM !== undefined), "no TERM was added");
      assert.ok(!("LANG" in got) || (env && env.LANG !== undefined), "no LANG was added");
    }
  });
}

test("cleanEnv with no platform is this computer's own, read when it runs", () => {
  for (const env of ENVS) assert.deepEqual(st.cleanEnv(env), st.cleanEnv(env, process.platform), JSON.stringify(env));
  const own = process.platform === "darwin" ? { a: "1", PYTHONUTF8: "1", LANG: "en_US.UTF-8", TERM: "dumb" } : oldCleanEnv({ a: "1" }, WIN);
  assert.deepEqual(st.cleanEnv({ a: "1" }), own);
});

test("shellInfo on Linux is /bin/bash, else /bin/sh; this computer's own answer is one frozen object", () => {
  assert.deepEqual(st.shellInfo({ platform: "linux", exists: () => true }), { kind: "bash", exe: "/bin/bash" });
  assert.deepEqual(st.shellInfo({ platform: "linux", exists: (p) => p !== "/bin/bash" }), { kind: "sh", exe: "/bin/sh" });
  assert.deepEqual(st.shellInfo({ platform: "linux", exists: () => false }), { kind: "sh", exe: "/bin/sh" });
  assert.equal(st.shellInfo(), st.shellInfo());
  assert.ok(Object.isFrozen(st.shellInfo()));
  assert.ok(Object.isFrozen(st.shellInfo({ platform: "linux", exists: () => true })));
});

test("a shell asked about for another platform is not kept: this computer's answer does not change", () => {
  const before = st.shellInfo();
  st.shellInfo({ platform: "darwin", exists: () => false });
  st.shellInfo({ platform: "darwin" });
  st.shellInfo({ platform: "linux" });
  assert.equal(st.shellInfo(), before);
  assert.equal(st.shellInfo({ platform: process.platform }), before);
});

test("argsFor: PowerShell as before, bash and sh with --, a custom shell as given", () => {
  assert.deepEqual(st.argsFor({ kind: "bash", exe: "/bin/bash" }, "ls -la"), ["-c", "--", "ls -la"]);
  assert.deepEqual(st.argsFor({ kind: "sh", exe: "/bin/sh" }, "-x"), ["-c", "--", "-x"]);
  assert.deepEqual(st.argsFor({ kind: "zsh", exe: "/bin/zsh" }, "ls"), ["-c", "--", "ls"]);
  assert.deepEqual(st.argsFor({ kind: "fish", exe: "/usr/bin/fish" }, "ls"), ["-c", "ls"], "another program would take -- for the command");
  assert.deepEqual(st.argsFor({ kind: "custom", exe: "x", args: (c) => ["-e", c, 3] }, "go"), ["-e", "go", "3"]);
  const pwsh = st.argsFor({ kind: "pwsh", exe: "pwsh.exe" }, "ls");
  assert.deepEqual(pwsh.slice(0, 4), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
  assert.equal(pwsh.length, 5);
  const ps51 = st.argsFor({ kind: "powershell", exe: "powershell.exe" }, "ls");
  assert.deepEqual(ps51.slice(0, 6), ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-Command"]);
  assert.equal(ps51.length, 7);
  assert.equal(ps51[6], pwsh[4], "the same script");
});

test("killTree on Windows runs taskkill /T /F on the PID, then kills the shell itself, once", () => {
  const calls = [];
  const events = [];
  const child = { pid: 4242, kill: (signal) => events.push(["child.kill", signal]) };
  let finish;
  const execFile = (exe, args, options, callback) => { calls.push({ exe, args, options }); finish = callback; };
  let done = 0;
  st.killTree(child, () => { done++; events.push(["done"]); }, { platform: "win32", execFile });
  assert.equal(calls.length, 1);
  assert.match(calls[0].exe, /System32[\\/]taskkill\.exe$/i);
  assert.deepEqual(calls[0].args, ["/PID", "4242", "/T", "/F"]);
  assert.deepEqual(calls[0].options, { windowsHide: true, timeout: 4000 });
  assert.deepEqual(events, [], "nothing before taskkill has finished");
  finish();
  finish(); // a second call of the callback changes nothing
  assert.deepEqual(events, [["child.kill", undefined], ["done"]]);
  assert.equal(done, 1);
});

test("killTree on Windows: taskkill that cannot be started still ends with the shell killed and done called", () => {
  const events = [];
  const child = { pid: 1, kill: () => events.push("kill") };
  st.killTree(child, () => events.push("done"), { platform: "win32", execFile: () => { throw new Error("no taskkill"); } });
  assert.deepEqual(events, ["kill", "done"]);
  // and a shell that is already gone
  const gone = { pid: 1, kill: () => { throw new Error("gone"); } };
  let done = 0;
  st.killTree(gone, () => done++, { platform: "win32", execFile: (a, b, c, cb) => cb() });
  assert.equal(done, 1);
});

test("killTree on Linux: SIGKILL to the group and the shell, then done, at once", () => {
  const sent = [];
  const events = [];
  const child = { pid: 99, kill: (signal) => events.push(["child.kill", signal]) };
  let timers = 0;
  st.killTree(child, () => events.push(["done"]), {
    platform: "linux",
    kill: (pid, signal) => sent.push([pid, signal]),
    setTimeout: () => { timers++; },
  });
  assert.deepEqual(sent, [[-99, "SIGKILL"]]);
  assert.deepEqual(events, [["child.kill", "SIGKILL"], ["done"]]);
  assert.equal(timers, 0, "no waiting, no SIGTERM first");
  // a group that is gone
  let done = 0;
  st.killTree({ pid: 5, kill: () => { throw new Error("gone"); } }, () => done++, {
    platform: "linux", kill: () => { throw Object.assign(new Error("no such process"), { code: "ESRCH" }); },
  });
  assert.equal(done, 1);
});

test("the text for the model on Windows and Linux is what it was", () => {
  const head = "Run a command on the user's computer and get its output (stdout and stderr together) and exit code. ";
  const tail = " The user must approve each command before it runs. Nothing can be typed into a running command, so it must not wait for input: use flags such as ";
  const linux = head + "It runs in bash on Linux." + tail + "-y or --yes. Long output is cut in the middle.";
  const pwsh = head + "It runs in PowerShell 7 on Windows, so use PowerShell syntax." + tail + "-Force, -Confirm:$false or a program's -y. " +
    "Long output is cut in the middle. Old console tools (tree, attrib, robocopy, findstr) garble non-ASCII names: use Get-ChildItem.";
  if (process.platform !== "linux" || fs.existsSync("/bin/bash")) assert.equal(st.toolDescription("linux"), linux);
  if (process.platform !== "win32" || st.shellInfo().kind === "pwsh") assert.equal(st.toolDescription("win32"), pwsh);
  if (WIN) assert.equal(st.toolDescription("win32"), st.SHELL_TOOL_DEFS[0].function.description);
  if (process.platform === "linux") assert.equal(st.SHELL_TOOL_DEFS[0].function.description, linux);
  // the sentences themselves
  assert.equal(st.shellSentence("pwsh"), "It runs in PowerShell 7 on Windows, so use PowerShell syntax.");
  assert.match(st.shellSentence("powershell"), /^It runs in Windows PowerShell 5\.1, so use PowerShell syntax; && and \|\| do not work there, use ; instead\./);
  assert.equal(st.shellSentence("bash", "linux"), "It runs in bash on Linux.");
  assert.equal(st.shellSentence("sh", "linux"), "It runs in sh (a POSIX shell).");
  assert.equal(st.shellSentence("bash", "win32"), "It runs in bash on Linux.", "as before, whatever the platform");
});

test("shellName: the names Settings and the approval card used, off macOS", () => {
  for (const platform of ["win32", "linux"]) {
    assert.equal(st.shellName({ kind: "pwsh" }, platform), "PowerShell 7");
    assert.equal(st.shellName({ kind: "powershell" }, platform), "Windows PowerShell");
    assert.equal(st.shellName({ kind: "bash" }, platform), "bash");
    assert.equal(st.shellName({ kind: "sh" }, platform), "sh");
    assert.equal(st.shellName({ kind: "zsh" }, platform), "zsh");
    assert.equal(st.shellName({ kind: "custom" }, platform), "custom");
  }
  assert.equal(st.shellName(), st.shellName(st.shellInfo(), process.platform));
});

test("the cwd length limit of macOS is not applied on Windows or Linux", async () => {
  for (const platform of ["win32", "linux"]) {
    await assert.rejects(
      () => st.checkCommand({ command: "x", cwd: "/" + "a".repeat(1100) }, { defaultCwd: base, platform }),
      (e) => !/for macOS/.test(e.message),
      platform,
    );
  }
});

// ===================================================================
// macOS
// ===================================================================

test("shellInfo on macOS: /bin/bash first, then /bin/zsh, then /bin/sh", () => {
  const exists = (...there) => (p) => there.includes(p);
  assert.deepEqual(st.shellInfo({ platform: "darwin", exists: exists("/bin/bash", "/bin/zsh", "/bin/sh") }), { kind: "bash", exe: "/bin/bash" });
  assert.deepEqual(st.shellInfo({ platform: "darwin", exists: exists("/bin/zsh", "/bin/sh") }), { kind: "zsh", exe: "/bin/zsh" });
  assert.deepEqual(st.shellInfo({ platform: "darwin", exists: exists("/bin/sh") }), { kind: "sh", exe: "/bin/sh" });
  assert.deepEqual(st.shellInfo({ platform: "darwin", exists: exists() }), { kind: "sh", exe: "/bin/sh" });
  assert.ok(Object.isFrozen(st.shellInfo({ platform: "darwin", exists: exists("/bin/bash") })));
});

test("argsFor on macOS: zsh gets -c -- as bash does", () => {
  assert.deepEqual(st.argsFor({ kind: "zsh", exe: "/bin/zsh" }, "-x"), ["-c", "--", "-x"]);
  assert.deepEqual(st.argsFor({ kind: "bash", exe: "/bin/bash" }, "-x"), ["-c", "--", "-x"]);
});

test("the text for the model on macOS names bash 3.2 and BSD tools, and stays short", () => {
  const text = st.toolDescription("darwin");
  assert.ok(text.length < 600, text.length + " characters");
  assert.match(text, /^Run a command on the user's computer and get its output/);
  assert.ok(text.includes("It runs in bash 3.2 on macOS ("));
  assert.ok(text.includes("no declare -A, no mapfile"));
  assert.ok(text.includes("BSD tools"));
  assert.ok(text.includes("Homebrew tools are on PATH when installed."));
  assert.ok(text.includes("use flags such as -y or --yes."));
  assert.ok(text.endsWith("Long output is cut in the middle."));
  assert.ok(!/PowerShell|Get-ChildItem|-Force/.test(text));
  assert.ok(/^[\x20-\x7e]+$/.test(text), "ASCII only");
  // the sentence on its own
  const bash = st.shellSentence("bash", "darwin");
  assert.ok(bash.length <= 260, bash.length + " characters");
  const zsh = st.shellSentence("zsh", "darwin");
  assert.ok(zsh.startsWith("It runs in zsh on macOS (") && zsh.length <= 260);
  assert.equal(st.shellSentence("sh", "darwin"), "It runs in sh (a POSIX shell).");
  // a platform asked about is the one answered, not this computer's
  assert.notEqual(st.toolDescription("darwin"), st.toolDescription("linux"));
  assert.notEqual(st.toolDescription("darwin"), st.toolDescription("win32"));
});

test("shellName on macOS says what the shell is, down to the bash version", () => {
  assert.equal(st.shellName({ kind: "bash", exe: "/bin/bash" }, "darwin"), "bash 3.2 on macOS");
  assert.equal(st.shellName({ kind: "zsh", exe: "/bin/zsh" }, "darwin"), "zsh on macOS");
  assert.equal(st.shellName({ kind: "sh", exe: "/bin/sh" }, "darwin"), "sh on macOS");
  assert.equal(st.shellName({ kind: "custom" }, "darwin"), "custom");
  assert.equal(st.shellName({ kind: "pwsh" }, "darwin"), "PowerShell 7");
});

test("cleanEnv on macOS gives LANG and TERM when there are none, and leaves the user's own", () => {
  const plain = st.cleanEnv({ PATH: "/usr/bin" }, "darwin");
  assert.deepEqual(plain, { PATH: "/usr/bin", PYTHONUTF8: "1", LANG: "en_US.UTF-8", TERM: "dumb" });
  assert.deepEqual(st.cleanEnv({ LANG: "he_IL.UTF-8", TERM: "xterm-256color" }, "darwin"), { LANG: "he_IL.UTF-8", TERM: "xterm-256color", PYTHONUTF8: "1" });
  assert.equal(st.cleanEnv({ LC_ALL: "C" }, "darwin").LANG, undefined, "LC_ALL decides: a LANG beside it would mean nothing");
  assert.equal(st.cleanEnv({ LC_ALL: "C" }, "darwin").TERM, "dumb");
  // empty counts as none; the variables meant for the app are still dropped
  const cleaned = st.cleanEnv({ LANG: "", TERM: "", NODE_OPTIONS: "--x", ELECTRON_RUN_AS_NODE: "1", LOCAL_LLM_CHAT_COMMAND: "x", HOMEBREW_PREFIX: "/opt/homebrew" }, "darwin");
  assert.deepEqual(cleaned, { LANG: "en_US.UTF-8", TERM: "dumb", HOMEBREW_PREFIX: "/opt/homebrew", PYTHONUTF8: "1" });
  assert.deepEqual(st.cleanEnv(undefined, "darwin"), { PYTHONUTF8: "1", LANG: "en_US.UTF-8", TERM: "dumb" });
  // a user's PYTHONUTF8 stays, as everywhere
  assert.equal(st.cleanEnv({ PYTHONUTF8: "0" }, "darwin").PYTHONUTF8, "0");
});

// ---------- killTree on macOS ----------

// A fake clock and a fake process group: kill(-pid, 0) says whether it is still there.
function fakeGroup(opts) {
  const o = opts || {};
  const g = { sent: [], timers: [], childKills: [], doneCalls: 0, alive: o.aliveFor === undefined ? Infinity : o.aliveFor };
  g.kill = (pid, signal) => {
    g.sent.push([pid, signal]);
    if (signal === 0) {
      if (o.eperm) throw Object.assign(new Error("not permitted"), { code: "EPERM" });
      if (g.alive <= 0) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
      g.alive--;
      return true;
    }
    if (signal === "SIGTERM" && o.termThrows) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    if (signal === "SIGTERM" && o.diesOnTerm) g.alive = 0;
    if (signal === "SIGKILL") g.alive = 0;
    return true;
  };
  g.setTimeout = (f, ms) => { g.timers.push({ f, ms }); return g.timers.length; };
  g.child = { pid: 321, kill: (signal) => g.childKills.push(signal) };
  g.run = () => st.killTree(g.child, () => { g.doneCalls++; }, { platform: "darwin", kill: g.kill, setTimeout: g.setTimeout });
  // runs the timers that are waiting, one at a time, until none is left
  g.tick = (max) => {
    let n = 0;
    while (g.timers.length && n < (max || 1000)) { g.timers.shift().f(); n++; }
    return n;
  };
  return g;
}

test("killTree on macOS: SIGTERM to the group first, and nothing more when the group is gone", () => {
  const g = fakeGroup({ diesOnTerm: true });
  g.run();
  assert.deepEqual(g.sent, [[-321, "SIGTERM"], [-321, 0]]);
  assert.equal(g.doneCalls, 1, "at once: the group was gone at the first look");
  assert.equal(g.timers.length, 0);
  assert.deepEqual(g.childKills, [], "no SIGKILL");
});

test("killTree on macOS: a group that takes a few polls is waited for, then done, with no SIGKILL", () => {
  const g = fakeGroup({ aliveFor: 4 });
  g.run();
  assert.equal(g.doneCalls, 0);
  assert.equal(g.timers.length, 1);
  assert.equal(g.timers[0].ms, 100, "it looks every 100 ms");
  g.tick();
  assert.equal(g.doneCalls, 1);
  assert.ok(!g.sent.some(([, s]) => s === "SIGKILL"));
  assert.deepEqual(g.childKills, []);
  assert.equal(g.sent[0][1], "SIGTERM");
});

test("killTree on macOS: a group that ignores SIGTERM gets SIGKILL after termGraceMs, and not before", () => {
  const g = fakeGroup();
  g.run();
  const polls = SHELL_LIMITS.termGraceMs / 100;
  assert.equal(polls, 25);
  g.tick(polls - 1);
  assert.equal(g.doneCalls, 0);
  assert.ok(!g.sent.some(([, s]) => s === "SIGKILL"), "still waiting at " + (polls - 1) * 100 + " ms");
  g.tick();
  assert.equal(g.doneCalls, 1);
  assert.deepEqual(g.sent.filter(([, s]) => typeof s === "string"), [[-321, "SIGTERM"], [-321, "SIGKILL"]]);
  assert.deepEqual(g.childKills, ["SIGKILL"], "the shell itself too, should it have left the group");
  assert.equal(g.timers.length, 0);
});

test("killTree on macOS: somebody in the group that is not ours to signal (EPERM) counts as still there", () => {
  const g = fakeGroup({ eperm: true });
  g.run();
  g.tick();
  assert.equal(g.doneCalls, 1);
  assert.ok(g.sent.some(([, s]) => s === "SIGKILL"));
});

test("killTree on macOS: a SIGTERM that finds nobody (ESRCH) ends it without waiting", () => {
  const g = fakeGroup({ termThrows: true, aliveFor: 0 });
  g.run();
  assert.equal(g.doneCalls, 1);
  assert.equal(g.timers.length, 0);
});

test("killTree on macOS: a child that throws when killed does not stop done", () => {
  const g = fakeGroup();
  g.child.kill = () => { throw new Error("gone"); };
  g.run();
  g.tick();
  assert.equal(g.doneCalls, 1);
});

// ---------- the hints ----------

const privacyOutput = "ls: /Users/me/Documents: Operation not permitted";

test("macosHints: nothing at all off macOS", () => {
  for (const platform of ["win32", "linux", "freebsd"]) {
    assert.deepEqual(st.macosHints({ text: privacyOutput, exitCode: 127 }, platform, { cwd: "/Volumes/X", command: "ls" }), [], platform);
  }
});

test("macosHints: Operation not permitted gives the permission note", () => {
  const hints = st.macosHints({ text: "Exit code 1\n\n" + privacyOutput, exitCode: 1 }, "darwin", { cwd: base, command: "ls ~/Documents" });
  assert.equal(hints.length, 1);
  assert.match(hints[0], /Privacy & Security/);
  assert.match(hints[0], /Full Disk Access/);
  assert.match(hints[0], /do not look for another way around/);
});

test("macosHints: an Operation not permitted that names no guarded folder does not forbid anything", () => {
  const strong = /do not look for another way around/;
  const outputs = [
    "bash: kill: (1) - Operation not permitted",
    "chmod: changing permissions of '/usr/local/bin/x': Operation not permitted",
    "rm: /usr/bin/foo: Operation not permitted",
    "xattr: [Errno 1] Operation not permitted: '/System/Library/x'",
  ];
  for (const text of outputs) {
    const hints = st.macosHints({ text: "Exit code 1\n\n" + text, exitCode: 1 }, "darwin", { cwd: base, command: "x" });
    assert.equal(hints.length, 1, text);
    assert.doesNotMatch(hints[0], strong, text);
    assert.match(hints[0], /^macOS may be waiting for a permission prompt on the Mac itself/);
    assert.match(hints[0], /Privacy & Security/, "the privacy setting is still named");
    assert.match(hints[0], /system protection/, "and the other cause");
    assert.ok(hints[0].length <= 400 && /^[\x20-\x7e]+$/.test(hints[0]), hints[0].length + " characters");
  }
  // a guarded folder named by the command, the folder it ran in or the output gives the full note
  const guarded = [
    [{ cwd: base, command: "ls ~/Documents" }, "ls: x: Operation not permitted"],
    [{ cwd: base, command: "find ~ -name x" }, "find: /Users/me/Desktop: Operation not permitted"],
    [{ cwd: base, command: "ls" }, "ls: /Volumes/Backup: Operation not permitted"],
    [{ cwd: "/Volumes/Backup/x", command: "ls" }, "ls: .: Operation not permitted"],
  ];
  for (const [job, text] of guarded) {
    const hints = st.macosHints({ text, exitCode: 1 }, "darwin", job);
    assert.equal(hints.length, 1, text);
    assert.match(hints[0], strong, text);
  }
  assert.deepEqual(st.macosHints({ text: "Exit code 1\n\nrm: /usr/bin/foo: Operation not permitted", exitCode: 1 }, "win32", { cwd: base, command: "x" }), []);
});

test("macosHints: a time-out in or about a guarded folder gives the permission note, elsewhere it does not", () => {
  const timedOut = { text: "Stopped after 60 seconds (the time limit). Output so far:\n", timedOut: true };
  const ask = (job) => st.macosHints(timedOut, "darwin", job).length;
  assert.equal(ask({ cwd: "/Volumes/Backup/x", command: "ls" }), 1, "a drive");
  assert.equal(ask({ cwd: "/volumes/backup", command: "ls" }), 1, "macOS does not tell a case from another");
  assert.equal(ask({ cwd: base, command: "ls ~/Desktop" }), 1);
  assert.equal(ask({ cwd: base, command: "cat $HOME/Documents/x.txt" }), 1);
  assert.equal(ask({ cwd: base, command: "cat ${HOME}/Downloads/x" }), 1);
  assert.equal(ask({ cwd: base, command: "cat /Users/me/Library/Mobile Documents/x" }), 1);
  assert.equal(ask({ cwd: base, command: "ls /Volumes/X" }), 1);
  assert.equal(ask({ cwd: base, command: "sleep 100" }), 0);
  assert.equal(ask({ cwd: base, command: "cat ~/Documents-old/x" }), 0, "another folder with a similar name");
  assert.equal(ask({ cwd: "/Volumesx", command: "ls" }), 0);
  assert.equal(ask({ cwd: base }), 0);
  assert.equal(ask(undefined), 0);
  // an ordinary non-timed-out run in such a folder says nothing
  assert.deepEqual(st.macosHints({ text: "Exit code 0\n\nfine", exitCode: 0 }, "darwin", { cwd: "/Volumes/X", command: "ls /Volumes/X" }), []);
  // the home folder of this computer
  if (!WIN) {
    for (const name of ["Desktop", "Documents", "Downloads", "Library/Mobile Documents"]) {
      assert.equal(ask({ cwd: path.join(os.homedir(), name, "x"), command: "ls" }), 1, name);
    }
    assert.equal(ask({ cwd: os.homedir(), command: "ls" }), 0, "the home folder itself is not guarded");
  }
});

test("macosHints: missing Xcode command line tools, in the two ways macOS says it", () => {
  const a = "xcode-select: note: no developer tools were found at '/Applications/Xcode.app', requesting install. Choose an option in the dialog to download the command line developer tools.";
  const b = "xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools), missing xcrun at: /Library/Developer/CommandLineTools/usr/bin/xcrun";
  for (const text of [a, b, "Exit code 1\n\n" + a]) {
    const hints = st.macosHints({ text, exitCode: 1 }, "darwin", { cwd: base, command: "git status" });
    assert.equal(hints.length, 1, text);
    assert.match(hints[0], /xcode-select --install/);
    assert.match(hints[0], /do not retry/);
  }
  assert.deepEqual(st.macosHints({ text: "xcode-select: error: command line tools are already installed", exitCode: 1 }, "darwin", { cwd: base, command: "x" }), []);
});

test("macosHints: exit code 127 points at the PATH an app gets, and only then", () => {
  const hints = st.macosHints({ text: "Exit code 127 after 0.0 s\n\nfoo: command not found", exitCode: 127 }, "darwin", { cwd: base, command: "foo" });
  assert.equal(hints.length, 1);
  assert.match(hints[0], /\/opt\/homebrew\/bin and \/usr\/local\/bin/);
  assert.deepEqual(st.macosHints({ text: "x", exitCode: 126 }, "darwin", { cwd: base, command: "foo" }), []);
  assert.deepEqual(st.macosHints({ text: "x", exitCode: 0 }, "darwin", { cwd: base, command: "foo" }), []);
  assert.deepEqual(st.macosHints({ text: "x" }, "darwin", { cwd: base, command: "foo" }), []);
});

test("macosHints: several notes together, in a fixed order; every note is short ASCII text", () => {
  const text = "xcode-select: note: no developer tools were found, requesting install.\nOperation not permitted";
  const hints = st.macosHints({ text, exitCode: 127 }, "darwin", { cwd: base, command: "git" });
  assert.equal(hints.length, 3);
  assert.match(hints[0], /Privacy & Security/);
  assert.match(hints[1], /xcode-select --install/);
  assert.match(hints[2], /PATH/);
  for (const h of hints) {
    assert.ok(/^[\x20-\x7e]+$/.test(h), h);
    assert.ok(h.length <= 400, h.length + " characters");
  }
});

// ---------- failures to start ----------

test("macSpawnFailure: what each error code means to a person", () => {
  const job = { cwd: "/Users/me/work", shell: { kind: "bash", exe: process.execPath } };
  const code = (c) => st.macSpawnFailure({ code: c }, job);
  assert.equal(code("ENAMETOOLONG").summary, "Folder path too long");
  assert.match(code("ENAMETOOLONG").text, /^Error: the folder \/Users\/me\/work is too long/);
  assert.equal(code("EACCES").summary, "macOS refused to start it");
  assert.match(code("EACCES").text, new RegExp("start the shell " + process.execPath.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&") + " in /Users/me/work"));
  assert.match(code("EACCES").text, /Full Disk Access/);
  assert.deepEqual(code("EPERM"), code("EACCES"));
  assert.equal(code("E2BIG").summary, "Command too large");
  assert.match(code("E2BIG").text, /too large/);
  assert.equal(code("EMFILE").summary, "Too many open files");
  // the shell is there, so the folder is what went
  assert.equal(code("ENOENT").summary, "Folder not found");
  assert.match(code("ENOENT").text, /is gone/);
  // the shell is not there: the general message applies
  assert.equal(st.macSpawnFailure({ code: "ENOENT" }, { cwd: "/x", shell: { exe: "/nonexistent/shell" } }), null);
  for (const other of ["EINVAL", "ENOMEM", "", undefined]) assert.equal(code(other), null);
  assert.equal(st.macSpawnFailure(null, job), null);
  assert.equal(st.macSpawnFailure(undefined, job), null);
  for (const c of ["ENAMETOOLONG", "EACCES", "E2BIG", "EMFILE", "ENOENT"]) assert.ok(code(c).summary.length <= 100);
});

test("a command too large for macOS to start is explained, on macOS only", { skip: WIN ? "the Windows limit is of another kind" : false, timeout: 30000 }, async () => {
  const big = "x".repeat(3 * 1024 * 1024);
  const env = { PATH: process.env.PATH || "/usr/bin:/bin", BIG: big };
  const mac = await st.runCommand({ command: "echo hi" }, { defaultCwd: base, platform: "darwin", env }).promise;
  assert.equal(mac.ok, false);
  assert.equal(mac.summary, "Command too large", mac.text);
  assert.match(mac.text, /too large/);
  const other = await st.runCommand({ command: "echo hi" }, { defaultCwd: base, platform: "linux", env }).promise;
  assert.equal(other.summary, "The shell did not start", other.text);
  assert.match(other.text, /could not be started/);
});

test("a shell file that is not executable is explained on macOS (EACCES), and in the old words elsewhere", { skip: WIN ? "Windows has no execute bit" : false, timeout: 30000 }, async () => {
  const file = path.join(base, "not-a-shell");
  fs.writeFileSync(file, "#!/bin/sh\necho hi\n", { mode: 0o644 });
  const shell = { kind: "sh", exe: file };
  const mac = await st.runCommand({ command: "echo hi" }, { defaultCwd: base, platform: "darwin", shell }).promise;
  assert.equal(mac.ok, false);
  assert.equal(mac.summary, "macOS refused to start it", mac.text);
  const other = await st.runCommand({ command: "echo hi" }, { defaultCwd: base, platform: "linux", shell }).promise;
  assert.equal(other.summary, "The shell did not start", other.text);
});

// ---------- the longest folder ----------

test("a folder path of more than 1023 bytes is refused on macOS, in bytes and not in characters", async () => {
  const fail = (cwd) => st.checkCommand({ command: "x", cwd }, { defaultCwd: base, platform: "darwin" });
  // the longest that is allowed gets as far as looking at the folder
  const probe = path.resolve("/", "a");
  const prefix = Buffer.byteLength(probe) - 1; // what resolve adds in front of the name
  const edge = "/" + "a".repeat(1023 - prefix);
  assert.equal(Buffer.byteLength(path.resolve("/", edge.slice(1))), 1023);
  await assert.rejects(() => fail(edge), (e) => !/for macOS/.test(e.message), "1023 bytes is allowed");
  await assert.rejects(() => fail(edge + "a"), (e) => /too long for macOS/.test(e.message) && e.summary === "Folder path too long");
  // 600 two-byte letters are 600 characters and 1200 bytes
  await assert.rejects(() => fail("/" + "\u00e9".repeat(600)), (e) => /too long for macOS/.test(e.message));
  // the message says the size and the way out
  await assert.rejects(() => fail("/" + "a".repeat(2000)), (e) => /bytes, limit 1023\)\. Use a shorter path/.test(e.message));
  // a relative path is measured after it is made whole
  await assert.rejects(() => st.checkCommand({ command: "x", cwd: "a".repeat(1100) }, { defaultCwd: base, platform: "darwin" }), (e) => /too long for macOS/.test(e.message));
  // runCommand gives the same refusal as a result, and starts nothing
  const r = await st.runCommand({ command: "x", cwd: "/" + "a".repeat(1100) }, { defaultCwd: base, platform: "darwin" }).promise;
  assert.equal(r.ok, false);
  assert.equal(r.summary, "Folder path too long");
  assert.match(r.text, /^Error: The folder /);
});

// ---------- hydration of a run ----------

const REPORT = "process.stdout.write([process.env.PATH, process.env.HOMEBREW_PREFIX, process.env.LANG, process.env.TERM, process.env.PYTHONUTF8, process.env.NODE_OPTIONS].join('|'))";
const outputOf = (r) => r.text.split("\n\n").slice(1).join("\n\n");

test("on macOS a run with no environment of its own starts with the login shell's PATH and variables", { timeout: 30000 }, async () => {
  const fake = fakeShellenv();
  const r = await runNode(REPORT, { platform: "darwin", shellenv: fake }).promise;
  assert.equal(r.exitCode, 0, r.text);
  const [pathValue, brew, lang, term, utf8, nodeOptions] = outputOf(r).split("|");
  assert.ok(pathValue.startsWith("/fake/bin" + path.delimiter), pathValue);
  assert.equal(brew, "/opt/fake");
  assert.equal(lang, "en_US.UTF-8", "LANG added by cleanEnv, as the fake gave none");
  assert.equal(term, "dumb");
  assert.equal(utf8, "1");
  assert.equal(nodeOptions, "", "NODE_OPTIONS is the app's own, and is not passed on");
  assert.equal(fake.userPaths, 1);
  assert.equal(fake.envFors, 1);
  assert.equal(fake.notes, 0, "exit 0 asks for no new look");
});

test("an environment given by the caller is used as it is: no look at the login shell", { timeout: 30000 }, async () => {
  const fake = fakeShellenv();
  const env = Object.assign({}, process.env, { HOMEBREW_PREFIX: "/mine" });
  const r = await runNode(REPORT, { platform: "darwin", shellenv: fake, env }).promise;
  assert.equal(r.exitCode, 0, r.text);
  assert.equal(outputOf(r).split("|")[1], "/mine");
  assert.deepEqual([fake.userPaths, fake.envFors, fake.notes], [0, 0, 0]);
  // and not even the exit code 127 asks for one
  const r127 = await runNode("process.exit(127)", { platform: "darwin", shellenv: fake, env }).promise;
  assert.equal(r127.exitCode, 127);
  assert.equal(fake.notes, 0);
});

for (const platform of ["linux", "win32"]) {
  test("on " + platform + " shellenv is never asked", { timeout: 30000 }, async () => {
    const fake = fakeShellenv();
    // a result with exit code 127 is the one case that would ask, on macOS
    const r = await runNode("process.exit(127)", { platform, shellenv: fake }).promise;
    assert.equal(r.exitCode, 127, r.text);
    assert.deepEqual([fake.userPaths, fake.envFors, fake.notes], [0, 0, 0]);
    assert.ok(!/PATH an app started from Finder gives/.test(r.text), "no macOS hint");
    const report = await runNode(REPORT, { platform, shellenv: fake }).promise;
    const [, brew] = outputOf(report).split("|");
    assert.notEqual(brew, "/opt/fake");
  });
}

test("on macOS an exit code 127 asks shellenv for a new look, once, and says where to look", { timeout: 30000 }, async () => {
  const fake = fakeShellenv();
  const r = await runNode("process.stderr.write('foo: command not found\\n'); process.exit(127)", { platform: "darwin", shellenv: fake }).promise;
  assert.equal(r.exitCode, 127);
  assert.equal(r.ok, false);
  assert.equal(fake.notes, 1);
  assert.match(r.text, /foo: command not found\n+\[command not found: it may not be on the PATH that an app started from Finder gives its commands\./);
  assert.ok(r.text.endsWith("before taking it as not installed.]"), r.text.slice(-120));
  // another failure does not
  const r1 = await runNode("process.exit(1)", { platform: "darwin", shellenv: fake }).promise;
  assert.equal(r1.exitCode, 1);
  assert.equal(fake.notes, 1);
  assert.ok(!r1.text.includes("["), "no note for an ordinary failure");
});

test("a login shell that cannot be had leaves the app's own environment, and the command still runs", { timeout: 30000 }, async () => {
  for (const options of [{ userPathFails: true }, { envForThrows: true }]) {
    const fake = fakeShellenv(options);
    const r = await runNode(REPORT, { platform: "darwin", shellenv: fake }).promise;
    assert.equal(r.exitCode, 0, JSON.stringify(options) + r.text);
    const [, brew, , term] = outputOf(r).split("|");
    assert.notEqual(brew, "/opt/fake");
    assert.ok(term.length > 0, "TERM is there: the default or the app's own");
  }
});

test("Stop while the login shell is still being asked ends the run at once and starts nothing", { timeout: 30000 }, async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fake = fakeShellenv({ gate });
  const marker = path.join(base, "must-not-exist");
  const h = runNode("require('fs').writeFileSync(" + JSON.stringify(marker) + ", 'x')", { platform: "darwin", shellenv: fake });
  assert.ok(await waitFor(() => fake.userPaths === 1, 5000), "the look was asked for");
  h.cancel();
  const r = await h.promise;
  assert.equal(r.stopped, true, r.text);
  assert.match(r.text, /^Stopped by the user\. Output so far:\n/);
  release("/fake/bin");
  await sleep(400);
  assert.ok(!fs.existsSync(marker), "the command was started after Stop");
});

test("the time limit counts the wait for the login shell, and then nothing is started", { timeout: 30000 }, async () => {
  const fake = fakeShellenv({ gate: new Promise(() => {}) });
  const marker = path.join(base, "must-not-exist-either");
  const t0 = Date.now();
  const r = await runNode("require('fs').writeFileSync(" + JSON.stringify(marker) + ", 'x')", { platform: "darwin", shellenv: fake, maxTimeoutSec: 1, defaultTimeoutSec: 1 }).promise;
  assert.equal(r.timedOut, true, r.text);
  assert.ok(Date.now() - t0 < 4000, (Date.now() - t0) + " ms");
  await sleep(300);
  assert.ok(!fs.existsSync(marker));
});

test("hints are added to a real run's result on macOS, after the output, and not elsewhere", { timeout: 30000 }, async () => {
  const code = "process.stderr.write('xcode-select: note: no developer tools were found, requesting install.\\n'); process.exit(1)";
  const mac = await runNode(code, { platform: "darwin", shellenv: fakeShellenv() }).promise;
  assert.equal(mac.exitCode, 1);
  assert.match(mac.text, /requesting install\.\n+\[The Xcode command line tools are not installed: ask the user to run xcode-select --install/);
  assert.ok(mac.text.endsWith("until that is done.]"));
  assert.deepEqual(Object.keys(mac).sort(), ["exitCode", "ok", "summary", "text"]);
  const linux = await runNode(code, { platform: "linux" }).promise;
  assert.equal(linux.exitCode, 1);
  assert.ok(!linux.text.includes("["), linux.text);
  const privacy = await runNode("process.stderr.write('rm: /x: Operation not permitted\\n'); process.exit(1)", { platform: "darwin", shellenv: fakeShellenv() }).promise;
  assert.match(privacy.text, /\n+\[macOS may be waiting for a permission prompt on the Mac itself/);
});

// ---------- Stop on macOS: a real process group ----------

// The commands are bash's; node is not the shell here. On a Mac this is /bin/bash, 3.2.
const realRun = (command, extra) => st.runCommand({ command, timeout_seconds: 60 }, Object.assign({ defaultCwd: base, platform: "darwin" }, extra));

test("macOS Stop: a sleeping command and its background child are both gone within the grace time", Object.assign({ timeout: 40000 }, posixOnly), async () => {
  const file = pidFile("mac-stop-sleep.pid");
  const h = realRun("sleep 30 & echo $! > " + JSON.stringify(file) + "; wait", { env: process.env });
  assert.ok(await waitFor(() => readPid(file) > 0, 15000), "the command did not write its child's PID");
  const pid = readPid(file);
  const t0 = Date.now();
  h.cancel();
  const r = await h.promise;
  const ms = Date.now() - t0;
  assert.equal(r.stopped, true, r.text);
  assert.equal(r.ok, false);
  assert.match(r.text, /^Stopped by the user\. Output so far:\n/);
  assert.ok(ms < SHELL_LIMITS.termGraceMs + 2000, ms + " ms");
  assert.ok(await waitFor(() => !isAlive(pid), 5000), "process " + pid + " is still running");
});

test("macOS Stop: SIGTERM comes first, so a command can clean up", Object.assign({ timeout: 40000 }, posixOnly), async () => {
  const ready = path.join(base, "mac-ready");
  const cleaned = path.join(base, "mac-cleaned");
  const file = pidFile("mac-stop-clean.pid");
  const command = "trap 'echo cleaned > " + JSON.stringify(cleaned) + "; exit 0' TERM; sleep 30 & echo $! > " + JSON.stringify(file) +
    "; echo ready > " + JSON.stringify(ready) + "; wait";
  const h = realRun(command, { env: process.env });
  assert.ok(await waitFor(() => fs.existsSync(ready), 15000), "the command did not get as far as its trap");
  const pid = readPid(file);
  h.cancel();
  const r = await h.promise;
  assert.equal(r.stopped, true, r.text);
  assert.ok(fs.existsSync(cleaned), "the trap on SIGTERM did not run: a SIGKILL came first");
  assert.equal(fs.readFileSync(cleaned, "utf8").trim(), "cleaned");
  assert.ok(await waitFor(() => !isAlive(pid), 5000));
});

test("macOS Stop: a command that ignores SIGTERM is killed after the grace time", Object.assign({ timeout: 40000 }, posixOnly), async () => {
  const file = pidFile("mac-stop-ignore.pid");
  const ready = path.join(base, "mac-ignore-ready");
  const command = "trap '' TERM; echo $$ > " + JSON.stringify(file) + "; echo ready > " + JSON.stringify(ready) + "; while :; do sleep 0.2; done";
  const h = realRun(command, { env: process.env });
  assert.ok(await waitFor(() => fs.existsSync(ready), 15000), "the command did not get as far as its trap");
  const pid = readPid(file);
  assert.ok(pid > 0);
  const t0 = Date.now();
  h.cancel();
  const r = await h.promise;
  const ms = Date.now() - t0;
  assert.equal(r.stopped, true, r.text);
  assert.ok(ms >= SHELL_LIMITS.termGraceMs - 150, "killed after only " + ms + " ms: SIGTERM was not given its time");
  assert.ok(ms < SHELL_LIMITS.killWaitMs + 3000, ms + " ms");
  assert.ok(await waitFor(() => !isAlive(pid), 5000), "process " + pid + " is still running");
});

test("macOS time limit: the same ending, reported as a time-out", Object.assign({ timeout: 40000 }, posixOnly), async () => {
  const h = st.runCommand({ command: "sleep 30 & wait", timeout_seconds: 1 }, { defaultCwd: base, platform: "darwin", env: process.env });
  const t0 = Date.now();
  const r = await h.promise;
  assert.equal(r.timedOut, true, r.text);
  assert.match(r.text, /^Stopped after 1 second \(the time limit\)\. Output so far:\n/);
  assert.ok(Date.now() - t0 < 1000 + SHELL_LIMITS.termGraceMs + 2000, (Date.now() - t0) + " ms");
});

test("macOS: a command that ends by itself is not touched by any of this", Object.assign({ timeout: 40000 }, posixOnly), async () => {
  const r = await realRun("echo hello; exit 3", { env: process.env }).promise;
  assert.equal(r.exitCode, 3);
  assert.equal(r.text, "Exit code 3 after " + /after ([0-9.]+) s/.exec(r.text)[1] + " s\n\nhello");
});

// ---------- the exports ----------

test("the parts a platform decides are exported next to the old ones", () => {
  for (const name of ["SHELL_TOOL_DEFS", "SHELL_TOOL_NAMES", "SHELL_LIMITS", "runCommand", "shellInfo", "checkCommand", "shellSentence", "ShellOutput",
    "toolDescription", "shellName", "argsFor", "cleanEnv", "killTree", "macosHints", "macSpawnFailure"]) {
    assert.ok(name in st, name);
  }
  for (const name of ["runCommand", "shellInfo", "checkCommand", "shellSentence", "toolDescription", "shellName", "argsFor", "cleanEnv", "killTree", "macosHints", "macSpawnFailure"]) {
    assert.equal(typeof st[name], "function", name);
  }
  assert.equal(SHELL_LIMITS.termGraceMs, 2500);
  assert.ok(SHELL_LIMITS.termGraceMs + 500 < SHELL_LIMITS.killWaitMs, "the grace and a drain fit inside the backstop");
});
