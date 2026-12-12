"use strict";
// launchers.js on macOS, checked on any system: the platform is an argument ("darwin"), and what
// touches the system (files, lsof, ps, signals, sockets, the clock) is replaced by fakes. The same
// code against a real shell, real lsof and a real server is test/mac-launchers-posix.test.js.
// The "win32 pins" say that the Windows behaviour is exactly what it was.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const L = require("../launchers");

const { createLaunchers, parseConfig, defaultLaunchers, commandFor, launchCommand, findPwsh, listenerFromLsof, imageMatches, LauncherError, makeSys, defaultSys } = L;
const T = { timeout: 20000 };

const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "mac-launchers-")); made.push(d); return d; };
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

// ---------- which program runs a launcher ----------

// A Mac as the file checks see it: which files exist, which may be run, and the PATH.
const MAC = (over) => Object.assign({
  platform: "darwin", exists: () => false, access: () => { throw new Error("not executable"); }, pathVar: "/usr/bin:/bin",
}, over || {});
const there = (...files) => (p) => files.includes(p);

test("a Mac runs a launcher by the kind of file", T, () => {
  const o = MAC();
  assert.deepEqual(commandFor("/m/start.sh", ["-a", "b c"], o), { file: "/bin/bash", args: ["/m/start.sh", "-a", "b c"] });
  assert.deepEqual(commandFor("/m/start.zsh", [], o), { file: "/bin/zsh", args: ["/m/start.zsh"] });
  assert.deepEqual(commandFor("/m/Start Qwen.command", ["1"], o), { file: "/bin/zsh", args: ["/m/Start Qwen.command", "1"] });
  assert.deepEqual(commandFor("/m/START.SH", [], o), { file: "/bin/bash", args: ["/m/START.SH"] }, "the extension is read in any case");
  // launchCommand adds what spawn needs: its own group, and no shell quoting of any kind.
  assert.deepEqual(launchCommand("/m/start.sh", ["x"], o), { file: "/bin/bash", args: ["/m/start.sh", "x"], detached: true, verbatim: false });
  // Whatever is in an argument goes through untouched: it is an argument of bash, not a line of a shell.
  assert.deepEqual(launchCommand("/m/start.sh", ['a"b', "100%", "x y"], o).args.slice(1), ['a"b', "100%", "x y"]);
});

test("a PowerShell launcher needs pwsh (found in its usual places, then on PATH) and no execution policy is touched", T, () => {
  for (const home of ["/opt/homebrew/bin/pwsh", "/usr/local/bin/pwsh", "/usr/local/microsoft/powershell/7/pwsh"]) {
    const c = commandFor("/m/start.ps1", ["-Ctx", "4096"], MAC({ exists: there(home) }));
    assert.equal(c.file, home);
    assert.deepEqual(c.args, ["-NoProfile", "-NonInteractive", "-File", "/m/start.ps1", "-Ctx", "4096"]);
    assert.ok(!c.args.includes("-ExecutionPolicy"), "-ExecutionPolicy is not a PowerShell-on-Mac option the app needs");
  }
  const first = commandFor("/m/s.ps1", [], MAC({ exists: there("/opt/homebrew/bin/pwsh", "/usr/local/bin/pwsh") }));
  assert.equal(first.file, "/opt/homebrew/bin/pwsh", "the first usual place wins");
  assert.equal(commandFor("/m/s.ps1", [], MAC({ exists: there("/Users/me/bin/pwsh"), pathVar: "relative:/Users/me/bin" })).file, "/Users/me/bin/pwsh", "on PATH");
  assert.equal(findPwsh(MAC({ exists: there("relative/pwsh"), pathVar: "relative" })), "", "a relative PATH entry would mean the current folder: it does not count");
  assert.throws(() => commandFor("/m/s.ps1", [], MAC()), (e) => e instanceof LauncherError && /PowerShell 7 \(pwsh\)/.test(e.message) && /s\.ps1/.test(e.message));
  assert.throws(() => launchCommand("/m/s.ps1", [], MAC()), LauncherError, "the refusal comes from launchCommand too");
});

test("a Python launcher needs python3, and the stub of /usr/bin only counts when the developer tools are there", T, () => {
  const py = (files, pathVar) => commandFor("/m/serve.py", ["--x"], MAC({ exists: there(...files), pathVar: pathVar || "/usr/bin:/opt/homebrew/bin" }));
  assert.deepEqual(py(["/opt/homebrew/bin/python3"]), { file: "/opt/homebrew/bin/python3", args: ["/m/serve.py", "--x"] });
  assert.throws(() => py([]), (e) => e instanceof LauncherError && /python3/.test(e.message));
  assert.throws(() => py(["/usr/bin/python3"]), LauncherError, "the stub opens an install dialog: not a python");
  assert.equal(py(["/usr/bin/python3", "/Library/Developer/CommandLineTools/usr/bin/python3"]).file, "/usr/bin/python3");
  assert.equal(py(["/usr/bin/python3", "/Applications/Xcode.app/Contents/Developer/usr/bin/python3"]).file, "/usr/bin/python3");
  // /usr/bin comes first on PATH but is only the stub: the next folder with a python3 is used.
  assert.equal(py(["/usr/bin/python3", "/opt/homebrew/bin/python3"]).file, "/opt/homebrew/bin/python3");
});

test("any other file is run by itself and must be executable; Windows files are refused", T, () => {
  const run = MAC({ access: () => {} });
  assert.deepEqual(commandFor("/m/start-qwen", ["1"], run), { file: "/m/start-qwen", args: ["1"] });
  assert.deepEqual(commandFor("/m/llama-server.bin", [], run), { file: "/m/llama-server.bin", args: [] });
  assert.throws(() => commandFor("/m/start qwen", [], MAC()), (e) => e instanceof LauncherError && /chmod \+x '\/m\/start qwen'/.test(e.message), "the command to type is quoted for a shell");
  assert.throws(() => commandFor("/m/start-qwen", [], MAC()), (e) => /chmod \+x \/m\/start-qwen/.test(e.message));
  for (const f of ["/m/s.cmd", "/m/s.bat", "/m/s.exe", "/m/S.MSI"]) {
    assert.throws(() => commandFor(f, [], run), (e) => e instanceof LauncherError && /Windows file/.test(e.message), f);
  }
});

// ---------- win32 pins: nothing changes for Windows ----------

test("win32 pins: without a Mac the commands are the ones they were, and naming Windows changes nothing", T, () => {
  for (const [script, args] of [["C:\\x\\s.ps1", ["-A", "b c"]], ["C:\\x\\s.cmd", ["1"]], ["C:\\x\\s.exe", ["1"]]]) {
    assert.deepEqual(commandFor(script, args, { platform: "win32" }), commandFor(script, args), script);
    assert.deepEqual(launchCommand(script, args, { platform: "win32" }), launchCommand(script, args), script);
  }
  const a = commandFor("C:\\x\\s.ps1", ["-A"]);
  assert.deepEqual(a.args.slice(0, 5), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"]);
  assert.equal(launchCommand("C:\\x\\s.ps1", []).detached, false);
  assert.throws(() => launchCommand("C:\\x\\s.ps1", ['a"b']), (e) => !(e instanceof LauncherError) && /cannot pass on safely/.test(e.message));
  assert.equal(launchCommand("C:\\x\\s.ps1", [], { platform: "linux" }).verbatim, true, "only darwin takes the other road");
});

test("win32 pins: the default launchers, and what parseConfig does without a Mac", T, () => {
  const win = defaultLaunchers("C:\\Users\\me");
  assert.deepEqual(win.map((l) => l.name), ["Qwen4-35B-A3B", "Inkling-2-Mini"]);
  assert.deepEqual(defaultLaunchers("C:\\Users\\me", "win32"), win);
  assert.deepEqual(defaultLaunchers("/Users/me", "darwin"), [], "a Mac has no scripts of its own to start with");
  const c = parseConfig(JSON.stringify({ path: ["/x"], launchers: [{ name: "A", script: "~/a.sh", env: { A: "1" } }] }), "C:\\cfg");
  assert.equal(c.path, undefined, "the path list is a Mac setting");
  assert.equal(c.launchers[0].env, undefined);
  assert.equal(c.launchers[0].foreign, undefined);
  assert.match(c.launchers[0].script, /~/, "~ is not expanded off a Mac");
});

test("win32 pins: the system layer has the methods it had, in one object that a test may change", T, () => {
  assert.deepEqual(Object.keys(makeSys("win32")).sort(), ["health", "imageName", "kill", "listenerPid", "models", "now", "platform", "sleep", "spawnLauncher", "supported"]);
  assert.equal(makeSys("win32").supported, true);
  assert.equal(makeSys("linux").supported, false, "Linux stays unsupported");
  assert.equal(makeSys("darwin").supported, true);
  assert.equal(L.defaultSys, defaultSys);
  assert.equal(defaultSys.platform, process.platform);
  assert.equal(require("../launchers").defaultSys, defaultSys, "one object, so that tray-window.test.js can assign to it");
  // The Windows methods still take what they took: kill(pid, tree).
  assert.equal(makeSys("win32").kill.length, 2);
});

// ---------- the configuration ----------

const posix = path.posix;
const cfgOf = (j, over) => parseConfig(JSON.stringify(j), "/cfg", Object.assign({ platform: "darwin", home: "/Users/me", pathApi: posix }, over));

test("on a Mac ~ and $HOME are the home folder, and a relative path starts in the folder of launchers.json", T, () => {
  const c = cfgOf({ logDir: "~/logs", path: ["~/bin", "$HOME/tools", "/opt/x"], launchers: [
    { name: "A", script: "~/models/a.sh" }, { name: "B", script: "$HOME/b.sh" }, { name: "C", script: "${HOME}/c.sh" },
    { name: "D", script: "rel/d.sh" }, { name: "E", script: "/abs/e.sh" }, { name: "F", script: "~" },
  ] });
  assert.deepEqual(c.launchers.map((l) => l.script), ["/Users/me/models/a.sh", "/Users/me/b.sh", "/Users/me/c.sh", "/cfg/rel/d.sh", "/abs/e.sh", "/Users/me"]);
  assert.equal(c.logDir, "/Users/me/logs");
  assert.deepEqual(c.path, ["/Users/me/bin", "/Users/me/tools", "/opt/x"]);
  assert.deepEqual(c.warnings, []);
});

test("a launchers.json from Windows is listed but cannot be started, and says so in a warning", T, () => {
  const c = cfgOf({ logDir: "D:\\logs", path: ["C:\\tools"], launchers: [
    { name: "Qwen", script: "C:\\Users\\me\\llm\\start-qwen4.ps1" }, { name: "Share", script: "\\\\server\\share\\s.sh" }, { name: "Ok", script: "/ok.sh" },
  ] });
  assert.equal(c.launchers.length, 3, "listed");
  assert.match(c.launchers[0].foreign, /Windows/);
  assert.match(c.launchers[1].foreign, /Windows/);
  assert.equal(c.launchers[2].foreign, undefined);
  assert.equal(c.launchers[0].script, "C:\\Users\\me\\llm\\start-qwen4.ps1", "the text is kept, not mangled by a path join");
  assert.equal(c.logDir, "", "a Windows logDir is not used");
  assert.deepEqual(c.path, []);
  assert.ok(c.warnings.some((w) => /^Qwen:.*Windows/.test(w)), c.warnings.join("\n"));
  assert.ok(c.warnings.some((w) => /logDir/.test(w)));
  assert.ok(c.warnings.some((w) => /path "C:\\\\tools"/.test(w)));
});

test("an entry's env keeps its valid names and text values and names the rest in warnings", T, () => {
  const c = cfgOf({ launchers: [
    { name: "A", script: "/a.sh", env: { GOOD: "1", "bad-name": "x", NUM: 3, EMPTY: "" } },
    { name: "B", script: "/b.sh", env: ["x"] }, { name: "C", script: "/c.sh" },
  ] });
  assert.deepEqual(c.launchers[0].env, { GOOD: "1", EMPTY: "" });
  assert.equal(c.launchers[1].env, undefined);
  assert.equal(c.launchers[2].env, undefined);
  assert.equal(c.warnings.filter((w) => /env/.test(w)).length, 3);
});

// ---------- lsof and ps ----------

test("lsof's answer: the pids, none, or not known", T, () => {
  const err = (code, more) => Object.assign(new Error("lsof"), { code }, more || {});
  assert.deepEqual(listenerFromLsof({ err: null, stdout: "p4321\n" }), [4321]);
  assert.deepEqual(listenerFromLsof({ err: null, stdout: "p4321\r\np99\np4321\n" }), [4321, 99], "several, once each");
  assert.deepEqual(listenerFromLsof({ err: null, stdout: "p12\nf5\nn*:8080\n" }), [12], "other fields are ignored");
  assert.deepEqual(listenerFromLsof({ err: err(1), stdout: "" }), [], "exit 1 with nothing printed is a free port");
  assert.deepEqual(listenerFromLsof({ err: err(1), stdout: "p7\n" }), [7], "a pid that was seen is seen");
  assert.equal(listenerFromLsof({ err: err("ENOENT"), stdout: "" }), null, "no lsof");
  assert.equal(listenerFromLsof({ err: err(2), stdout: "" }), null, "any other failure");
  assert.equal(listenerFromLsof({ err: err(1, { killed: true, signal: "SIGTERM" }), stdout: "" }), null, "timed out");
  assert.equal(listenerFromLsof({ err: err(null, { signal: "SIGKILL" }), stdout: "" }), null, "killed");
});

test("the server's image is told by its name without the folder, the case and .exe", T, () => {
  assert.ok(imageMatches("llama-server", "/opt/homebrew/bin/llama-server"));
  assert.ok(imageMatches("llama-server", "/Users/me/My Models/bin/llama-server"), "a space in the folder");
  assert.ok(imageMatches("llama-server", "llama-server.exe"));
  assert.ok(imageMatches("Llama-Server.exe", "LLAMA-SERVER"));
  assert.ok(!imageMatches("llama-server", "/usr/bin/python3"));
  assert.ok(!imageMatches("llama-server", "/opt/llama-server/bin/other"), "a folder named like the server is not the server");
  assert.ok(!imageMatches("llama-server", ""));
});

// ---------- makeSys("darwin") with fakes ----------

// A clock that moves when the code waits.
function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms) => { t += ms; } };
}
const errno = (code, more) => Object.assign(new Error(String(code)), { code }, more || {});

test("the port: two quick connections first, and lsof only when something answers", T, async () => {
  const calls = [];
  const mk = (a, b, lsof) => makeSys("darwin", Object.assign(clock(), {
    connect: async (port, host) => { calls.push("connect " + host); return host === "::1" ? b : a; },
    run: async (file, args) => { calls.push(file + " " + args.join(" ")); return lsof; },
  }));
  let s = mk("closed", "closed", { err: null, stdout: "p1\n" });
  assert.deepEqual(await s.listenerPids(8080), [], "refused on both: nobody listens");
  assert.ok(!calls.some((c) => c.includes("lsof")), "lsof was not even started");
  assert.equal(await s.listenerPid(8080), 0);

  calls.length = 0;
  s = mk("open", "closed", { err: null, stdout: "p4321\n" });
  assert.deepEqual(await s.listenerPids(8080), [4321]);
  assert.equal(await s.listenerPid(8080), 4321);
  assert.ok(calls.includes("/usr/sbin/lsof -nP -iTCP:8080 -sTCP:LISTEN -Fp"), calls.join("\n"));

  s = mk("open", "open", { err: null, stdout: "p10\np11\n" });
  assert.deepEqual(await s.listenerPids(8080), [10, 11], "several programs");
  assert.equal(await s.listenerPid(8080), 10);

  s = mk("open", "closed", { err: errno(1), stdout: "" });
  assert.equal(await s.listenerPids(8080), null, "it answers but lsof cannot show who: not 'nobody'");
  assert.equal(await s.listenerPid(8080), null);

  s = mk("unknown", "closed", { err: errno(1), stdout: "" });
  assert.deepEqual(await s.listenerPids(8080), [], "no answer in time and lsof sees nobody");

  s = mk("open", "closed", { err: errno("ENOENT"), stdout: "" });
  assert.equal(await s.listenerPids(8080), null, "no lsof: not known");
  s = mk("unknown", "unknown", { err: errno(1, { killed: true }), stdout: "" });
  assert.equal(await s.listenerPids(8080), null, "lsof timed out");
});

test("the real socket check says closed for a port nobody uses", T, async () => {
  const net = require("net");
  const port = await new Promise((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const s = makeSys("darwin", { run: async () => { throw new Error("lsof must not run for a closed port"); } });
  assert.deepEqual(await s.listenerPids(port), []);
});

test("ps names the program by its path", T, async () => {
  const seen = [];
  const s = makeSys("darwin", { run: async (file, args) => { seen.push([file, args]); return { err: null, stdout: "/opt/homebrew/bin/llama-server\n", stderr: "" }; } });
  assert.equal(await s.imageName(321), "/opt/homebrew/bin/llama-server");
  assert.deepEqual(seen[0], ["/bin/ps", ["-p", "321", "-o", "comm="]]);
  const gone = makeSys("darwin", { run: async () => ({ err: errno(1), stdout: "", stderr: "" }) });
  assert.equal(await gone.imageName(321), "", "a process that is gone has no name");
});

// A process table for the signals: pid -> { ignores: it does not end on SIGTERM, owner }.
function procs(table) {
  const sent = [];
  const alive = new Set(Object.keys(table).map(Number));
  return {
    sent, alive,
    signal(pid, sig) {
      sent.push([pid, sig]);
      const target = Math.abs(pid);
      if (!alive.has(target)) throw errno("ESRCH");
      if (table[target] && table[target].other) throw errno("EPERM");
      if (sig === 0) return;
      if (sig === "SIGKILL" || !(table[target] && table[target].ignores)) alive.delete(target);
    },
  };
}

test("stopping: SIGTERM, then SIGKILL after the grace, and gone already is a success", T, async () => {
  const p = procs({ 100: {}, 200: { ignores: true }, 300: { other: true } });
  const s = makeSys("darwin", Object.assign(clock(), { signal: p.signal }));
  await s.kill(100, false);
  assert.deepEqual(p.sent.filter(([, sig]) => sig !== 0), [[100, "SIGTERM"]], "it ended on SIGTERM: no SIGKILL");

  p.sent.length = 0;
  await s.kill(200, false);
  const real = p.sent.filter(([, sig]) => sig !== 0);
  assert.deepEqual(real, [[200, "SIGTERM"], [200, "SIGKILL"]]);
  assert.ok(!p.alive.has(200));

  p.sent.length = 0;
  await s.kill(999, false);
  assert.deepEqual(p.sent, [[999, "SIGTERM"]], "not there: that is what was wanted");

  await assert.rejects(() => s.kill(300, false), /^Error: Not allowed to stop process 300 \(it belongs to another user\)$/);
});

test("the SIGKILL comes after three seconds, not before", T, async () => {
  const p = procs({ 200: { ignores: true } });
  const c = clock();
  let atKill = -1;
  const signal = (pid, sig) => { if (sig === "SIGKILL") atKill = c.now(); return p.signal(pid, sig); };
  await makeSys("darwin", Object.assign(c, { signal })).kill(200, false);
  assert.ok(atKill >= 3000 && atKill < 3300, "at " + atKill);
});

test("waitGone waits for the process to be gone, for five seconds at most", T, async () => {
  const p = procs({ 5: { ignores: true } });
  const c = clock();
  const s = makeSys("darwin", Object.assign(c, { signal: p.signal }));
  assert.equal(await s.waitGone(6), true, "not there");
  assert.equal(await s.waitGone(5), false, "still there after the time");
  assert.ok(c.now() >= 5000 && c.now() < 5300, "waited " + c.now());
  const q = procs({ 8: {} });
  const d = clock();
  const gone = makeSys("darwin", Object.assign(d, { signal: (pid, sig) => { if (d.now() >= 700) q.alive.delete(8); return q.signal(pid, sig); } }));
  assert.equal(await gone.waitGone(8), true);
  assert.ok(d.now() >= 700 && d.now() < 1000);
});

// A child process as spawn gives it.
function fakeChild(pid) {
  const c = new EventEmitter();
  c.pid = pid;
  c.unrefs = 0;
  c.unref = () => { c.unrefs++; };
  return c;
}

test("a launcher is started detached, with its output in the log files, and its group is the only one signalled", T, async () => {
  const dir = tmp();
  const spawns = [];
  const child = fakeChild(4242);
  const p = procs({ 4242: {}, 77: {} });
  const s = makeSys("darwin", Object.assign(clock(), {
    signal: p.signal, launch: { exists: () => true, access: () => {} },
    spawn: (file, args, o) => { spawns.push({ file, args, o }); return child; },
  }));
  const h = s.spawnLauncher({ script: "/m/start.sh", args: ["-a"], cwd: "/m", env: { A: "1" }, outPath: path.join(dir, "out.log"), errPath: path.join(dir, "err.log") });
  assert.equal(h.pid, 4242);
  assert.equal(spawns[0].file, "/bin/bash");
  assert.deepEqual(spawns[0].args, ["/m/start.sh", "-a"]);
  assert.equal(spawns[0].o.detached, true);
  assert.equal(spawns[0].o.cwd, "/m");
  assert.deepEqual(spawns[0].o.env, { A: "1" });
  assert.equal(spawns[0].o.stdio[0], "ignore");
  assert.ok(Number.isInteger(spawns[0].o.stdio[1]) && Number.isInteger(spawns[0].o.stdio[2]), "files, not pipes");
  assert.equal(child.unrefs, 1, "the app can quit while it runs");
  assert.ok(fs.existsSync(path.join(dir, "out.log")) && fs.existsSync(path.join(dir, "err.log")));

  // A hung launcher this app started: the whole group. Any other pid: only itself.
  await s.kill(4242, true);
  assert.deepEqual(p.sent.filter(([, sig]) => sig === "SIGTERM"), [[-4242, "SIGTERM"]]);
  p.sent.length = 0;
  await s.kill(77, true);
  assert.deepEqual(p.sent.filter(([, sig]) => sig === "SIGTERM"), [[77, "SIGTERM"]], "a pid that lsof found is not a group");

  child.emit("exit", null, "SIGKILL");
  assert.deepEqual([h.exited, h.code, h.signal], [true, null, "SIGKILL"]);
  p.sent.length = 0;
  p.alive.add(4242);
  await s.kill(4242, true);
  assert.deepEqual(p.sent.filter(([, sig]) => sig === "SIGTERM"), [[4242, "SIGTERM"]], "once it has ended its number may be anyone's");
});

test("a launcher that cannot be started leaves no file open and says which file", T, async () => {
  const dir = tmp();
  const s = makeSys("darwin", Object.assign(clock(), { launch: { exists: () => false, access: () => { throw new Error("no"); } }, spawn: () => { throw new Error("must not start"); } }));
  assert.throws(() => s.spawnLauncher({ script: "/m/s.cmd", args: [], cwd: "/m", env: {}, outPath: path.join(dir, "nope", "a.log"), errPath: path.join(dir, "b.log") }), /ENOENT/, "the log folder first, as on Windows");
  assert.throws(() => s.spawnLauncher({ script: "/m/s.cmd", args: [], cwd: "/m", env: {}, outPath: path.join(dir, "a.log"), errPath: path.join(dir, "b.log") }), LauncherError);
  fs.unlinkSync(path.join(dir, "a.log"));   // would fail on Windows if the descriptor were still open
  fs.unlinkSync(path.join(dir, "b.log"));
  const failing = makeSys("darwin", Object.assign(clock(), { launch: { access: () => {} }, spawn: () => { const c = fakeChild(0); c.pid = undefined; setImmediate(() => c.emit("error", new Error("spawn /m/x EACCES"))); return c; } }));
  const h = failing.spawnLauncher({ script: "/m/x", args: [], cwd: "/m", env: {}, outPath: path.join(dir, "c.log"), errPath: path.join(dir, "d.log") });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([h.exited, h.error], [true, "spawn /m/x EACCES"]);
});

// ---------- the manager on a Mac ----------

const SCRIPT = "/opt/models/start-qwen.sh";
const SCRIPT2 = "/opt/models/start-inkling.sh";
const PS1 = "/opt/models/start-powershell.ps1";
const PY = "/opt/models/serve.py";
const SERVER = "/opt/homebrew/bin/llama-server";
const realExists = fs.existsSync;
test.before(() => { fs.existsSync = (p) => [SCRIPT, SCRIPT2, PS1, PY].includes(String(p)) || realExists(p); });
test.after(() => { fs.existsSync = realExists; });

function rig(opts = {}) {
  const dir = tmp();
  const configFile = path.join(dir, "launchers.json");
  fs.writeFileSync(configFile, JSON.stringify(opts.config || { port: 18080, launchers: [{ name: "Qwen", script: SCRIPT, args: ["-x"] }, { name: "Inkling", script: SCRIPT2 }] }));
  const events = [];
  const asked = [];
  const s = {
    platform: "darwin", supported: true, pids: opts.pids === undefined ? [] : opts.pids, images: Object.assign({}, opts.images), killed: [], waited: [], spawned: [], loading: 0, stuck: opts.stuck || [],
    launchOpts: { platform: "darwin", exists: () => true, access: () => {}, pathVar: "/usr/bin" },
    now: () => Date.now(), sleep: () => new Promise((r) => setTimeout(r, 1)),
    async listenerPids() { return s.pids === null ? null : s.pids.slice(); },
    async imageName(pid) { return s.images[pid] || ""; },
    async kill(pid, tree) { s.killed.push({ pid, tree }); if (!s.keep) s.pids = s.pids.filter((x) => x !== pid); },
    async waitGone(pid) { s.waited.push(pid); return !s.stuck.includes(pid); },
    async health() { if (!s.pids || !s.pids.length) return "down"; if (s.loading > 0) { s.loading--; return "loading"; } return "ready"; },
    async models() { return s.pids && s.pids.length ? [s.model || "Qwen-35B.gguf"] : null; },
    spawnLauncher(o) {
      const h = { pid: 900 + s.spawned.length, exited: false, code: null, signal: null };
      s.spawned.push(o);
      if (opts.exit) {
        fs.writeFileSync(o.outPath, opts.exit.out || "");
        fs.writeFileSync(o.errPath, opts.exit.err || "");
        Object.assign(h, { exited: true, code: opts.exit.code === undefined ? null : opts.exit.code, signal: opts.exit.signal || null });
      } else {
        s.pids = [5001]; s.images[5001] = SERVER; s.loading = 1; s.model = /inkling/i.test(o.script) ? "Inkling-2-Mini.gguf" : "Qwen-35B.gguf";
      }
      return h;
    },
  };
  const primed = [];
  const shellenv = opts.shellenv || { prime: async () => { primed.push(1); }, envFor: (b) => Object.assign({}, b, { FROM_SHELLENV: "1", PATH: "/shell/bin:/usr/bin" }) };
  const win = opts.window;
  const m = createLaunchers({
    userDataDir: path.join(dir, "data"), homeDir: "/Users/test", configFile, sys: s, shellenv, pollMs: 1, stopWaitMs: 200, timeoutMs: 5000,
    getWindow: () => win || null, send: (e) => events.push(e), isBusy: () => false,
    dialog: { showMessageBox: async (w, o) => { asked.push({ win: w, o }); return { response: opts.cancel ? 1 : 0 }; } },
    shell: { openPath: async () => "" },
  });
  return { dir, configFile, L: m, s, events, asked, primed };
}
const until = async (f) => { for (let i = 0; i < 2000 && !f(); i++) await new Promise((r) => setTimeout(r, 2)); assert.ok(f(), "waited long enough"); };
const phases = (r) => r.events.map((e) => e.phase);

test("a Mac is the platform of a sys that says so, and its status names it", T, async () => {
  const r = rig();
  const st = await r.L.status();
  assert.equal(st.platform, "darwin");
  assert.equal(st.supported, true);
  assert.deepEqual(st.launchers.map((l) => l.id), ["qwen", "inkling"]);
  assert.equal(st.running, null);
});

test("another system is told that loading works on Windows and macOS only; Linux is not supported", T, async () => {
  const dir = tmp();
  const L2 = createLaunchers({ userDataDir: dir, homeDir: dir, sys: makeSys("linux"), getWindow: () => null, send() {}, isBusy: () => false, dialog: {}, shell: {} });
  assert.equal((await L2.status()).supported, false);
  assert.equal((await L2.status()).platform, "linux");
  const r = await L2.start("x");
  assert.equal(r.ok, false);
  assert.equal(r.error, "Loading models from the app works on Windows and macOS only.");
  assert.equal((await L2.stop()).error, "Loading models from the app works on Windows and macOS only.");
});

test("a Mac has no scripts of its own: nothing is written, and the first launchers.json is an example for the Mac", T, async () => {
  const dir = tmp();
  const opened = [];
  const L2 = createLaunchers({
    userDataDir: dir, homeDir: dir, sys: rig().s, getWindow: () => null, send() {}, isBusy: () => false, dialog: {},
    shell: { openPath: async (p) => { opened.push(p); return ""; } },
  });
  assert.deepEqual((await L2.status()).launchers, []);
  assert.ok(!fs.existsSync(L2.configFile), "no file was made by looking");
  const r = await L2.openFile();
  assert.equal(r.ok, true);
  const written = JSON.parse(fs.readFileSync(L2.configFile, "utf8"));
  assert.deepEqual(written.launchers, [{ name: "My model", script: "~/models/start-my-model.sh", args: [] }]);
  assert.deepEqual(opened, [L2.configFile]);
});

test("a launcher from a Windows launchers.json is refused with the reason, and nothing is unloaded for it", T, async () => {
  const r = rig({ pids: [5001], images: { 5001: SERVER }, config: { port: 18080, launchers: [{ name: "Qwen", script: "C:\\llm\\start-qwen4.ps1" }, { name: "Ok", script: SCRIPT2 }] } });
  const out = await r.L.start("qwen");
  assert.equal(out.ok, false);
  assert.match(out.error, /Qwen: the script path C:\\llm\\start-qwen4\.ps1 is for Windows/);
  assert.deepEqual(r.s.killed, []);
  assert.deepEqual(r.asked, []);
  assert.ok((await r.L.status()).warnings.some((w) => /Windows/.test(w)));
});

test("a launcher that cannot run is refused before the loaded model is unloaded", T, async () => {
  const r = rig({ pids: [5001], images: { 5001: SERVER }, config: { port: 18080, launchers: [{ name: "Powered", script: PS1 }] } });
  r.s.launchOpts = { platform: "darwin", exists: () => false, access: () => { throw new Error("no"); }, pathVar: "/usr/bin" };
  const out = await r.L.start("powered");
  assert.equal(out.ok, false);
  assert.match(out.error, /^Powered: .*PowerShell 7 \(pwsh\)/);
  assert.deepEqual(r.s.killed, [], "the model that was loaded is still loaded");
  assert.deepEqual(r.asked, []);
  assert.deepEqual(r.s.spawned, []);
});

// The interpreter of a .py or .ps1 launcher is looked for where the launcher's own PATH has its folders
// first: the top-level "path" list and the entry's env.PATH, not only the usual folders.
const CONDA = "/Users/me/miniforge3/envs/llm/bin";
const only = (...files) => ({ platform: "darwin", exists: (p) => files.includes(p), access: () => {}, pathVar: "/usr/bin:/bin" });

test("python3 or pwsh in a folder of \"path\" (or of the entry's own PATH) is found before the launcher is refused", T, async () => {
  let r = rig({ config: { port: 18080, path: [CONDA], launchers: [{ name: "Py", script: PY }] } });
  r.s.launchOpts = only(CONDA + "/python3");
  assert.deepEqual(await r.L.start("py"), { ok: true });
  await until(() => phases(r).includes("ready"));
  assert.equal(r.s.spawned.length, 1);

  r = rig({ config: { port: 18080, path: [CONDA], launchers: [{ name: "Powered", script: PS1 }] } });
  r.s.launchOpts = only(CONDA + "/pwsh");
  assert.deepEqual(await r.L.start("powered"), { ok: true });
  await until(() => phases(r).includes("ready"));

  r = rig({ config: { port: 18080, launchers: [{ name: "Py", script: PY, env: { PATH: CONDA + ":/usr/bin" } }] } });
  r.s.launchOpts = only(CONDA + "/python3");
  assert.deepEqual(await r.L.start("py"), { ok: true });
  await until(() => phases(r).includes("ready"));

  // Not in any of them: refused, and the message says where to put it.
  r = rig({ config: { port: 18080, path: ["/Users/me/other/bin"], launchers: [{ name: "Py", script: PY }, { name: "Powered", script: PS1 }] } });
  r.s.launchOpts = only(CONDA + "/python3", CONDA + "/pwsh");
  const py = await r.L.start("py");
  assert.equal(py.ok, false);
  assert.match(py.error, /^Py: serve\.py needs python3, which was not found\..*"path" in launchers\.json/);
  const ps = await r.L.start("powered");
  assert.equal(ps.ok, false);
  assert.match(ps.error, /PowerShell 7 \(pwsh\).*"path" in launchers\.json/);
  assert.deepEqual(r.s.spawned, []);
});

test("spawnLauncher looks for python3 and pwsh in the PATH of the environment it is given, then in the usual folders", T, () => {
  const dir = tmp();
  const spawns = [];
  const s = makeSys("darwin", Object.assign(clock(), {
    launch: Object.assign(only(CONDA + "/python3", CONDA + "/pwsh", "/opt/homebrew/bin/python3"), { pathVar: "/usr/bin:/opt/homebrew/bin" }),
    spawn: (file, args) => { spawns.push({ file, args }); return fakeChild(7000 + spawns.length); },
  }));
  const go = (script, env, n) => s.spawnLauncher({ script, args: [], cwd: "/m", env, outPath: path.join(dir, n + "-out.log"), errPath: path.join(dir, n + "-err.log") });
  go("/m/serve.py", { PATH: CONDA + ":/usr/bin" }, "a");
  assert.equal(spawns[0].file, CONDA + "/python3", "the folder the launcher has first on its PATH");
  go("/m/s.ps1", { PATH: "/usr/bin:" + CONDA }, "b");
  assert.equal(spawns[1].file, CONDA + "/pwsh");
  go("/m/serve.py", { PATH: "/Users/me/tools:/usr/bin" }, "c");
  assert.equal(spawns[2].file, "/opt/homebrew/bin/python3", "the usual folders are searched after the launcher's own PATH");
  go("/m/serve.py", { PATH: "relative/bin" }, "d");
  assert.equal(spawns[3].file, "/opt/homebrew/bin/python3", "a relative PATH entry never counts");
  go("/m/serve.py", {}, "e");
  assert.equal(spawns[4].file, "/opt/homebrew/bin/python3", "an environment without PATH changes nothing");
  assert.throws(() => makeSys("darwin", Object.assign(clock(), { launch: only(), spawn: () => { throw new Error("must not start"); } }))
    .spawnLauncher({ script: "/m/serve.py", args: [], cwd: "/m", env: { PATH: CONDA }, outPath: path.join(dir, "f-out.log"), errPath: path.join(dir, "f-err.log") }), LauncherError);
});

test("what the check before loading accepts, the start accepts too: the same folders are searched at both", T, async () => {
  for (const [name, config, files] of [
    ["path list", { port: 18080, path: [CONDA], launchers: [{ name: "Py", script: PY }] }, [CONDA + "/python3"]],
    ["path list and env.PATH", { port: 18080, path: [CONDA], launchers: [{ name: "Py", script: PY, env: { PATH: "/Users/me/tools:/usr/bin" } }] }, [CONDA + "/python3"]],
    ["env.PATH replaces the shell's PATH, the usual folders still count", { port: 18080, launchers: [{ name: "Py", script: PY, env: { PATH: "/Users/me/tools" } }] }, ["/opt/homebrew/bin/python3"]],
  ]) {
    const dir = tmp();
    const configFile = path.join(dir, "launchers.json");
    fs.writeFileSync(configFile, JSON.stringify(config));
    const spawns = [];
    const sys = makeSys("darwin", Object.assign(clock(), {
      launch: Object.assign(only(...files), { pathVar: "/opt/homebrew/bin:/usr/bin" }),
      connect: async () => "closed",
      spawn: (file, args) => { spawns.push({ file, args }); return fakeChild(8000); },
    }));
    sys.health = async () => (spawns.length ? "ready" : "down");
    const events = [];
    const m = createLaunchers({
      userDataDir: path.join(dir, "data"), homeDir: "/Users/test", configFile, sys, pollMs: 1, stopWaitMs: 200, timeoutMs: 5000,
      shellenv: { prime: async () => {}, envFor: (b) => Object.assign({}, b, { PATH: "/shell/bin:/usr/bin" }) },
      getWindow: () => null, send: (e) => events.push(e), isBusy: () => false, dialog: {}, shell: {},
    });
    assert.deepEqual(await m.start("py"), { ok: true }, name);
    await until(() => events.some((e) => e.phase === "ready" || e.phase === "failed"));
    assert.equal(events[events.length - 1].phase, "ready", name + ": " + JSON.stringify(events[events.length - 1]));
    assert.equal(spawns[0].file, files[0], name);
  }
});

test("loading starts with what Terminal would have: the shell's environment, the entry's env, the path list, and the app's own log file", T, async () => {
  const r = rig({ config: { port: 18080, path: ["/opt/llama/bin"], launchers: [{ name: "Qwen", script: SCRIPT, args: ["-x"], env: { MODEL_DIR: "/opt/models", LLAMA_ARG_LOG_FILE: "/evil.log", PATH: "/mine:/usr/bin" } }] } });
  assert.deepEqual(await r.L.start("qwen"), { ok: true });
  await until(() => phases(r).includes("ready"));
  assert.equal(r.primed.length, 1, "the shell's PATH was asked for first");
  const o = r.s.spawned[0];
  assert.equal(o.script, SCRIPT);
  assert.deepEqual(o.args, ["-x"]);
  assert.equal(o.cwd, "/opt/models");
  assert.equal(o.env.FROM_SHELLENV, "1");
  assert.equal(o.env.MODEL_DIR, "/opt/models");
  assert.equal(o.env.PATH, "/opt/llama/bin:/mine:/usr/bin", "the path list goes first, on the entry's own PATH");
  const log = r.L.logPaths(r.L.getConfig(), r.L.getConfig().launchers[0]).server;
  assert.equal(o.env.LLAMA_ARG_LOG_FILE, log, "the app's log file wins over the entry's");
  assert.equal(o.outPath, path.join(path.dirname(log), "chat-start.log"));
  assert.deepEqual(phases(r), ["starting", "starting", "loading", "ready"]);
});

test("loading works when shellenv offers nothing (the process environment is used)", T, async () => {
  const r = rig({ shellenv: {} });
  await r.L.start("qwen");
  await until(() => phases(r).includes("ready"));
  assert.equal(r.s.spawned[0].env.HOME, process.env.HOME);
  assert.equal(r.s.spawned[0].env.FROM_SHELLENV, undefined);
});

test("switching: the question says memory, the old server is ended and waited for, and only then the new launcher starts", T, async () => {
  const r = rig({ pids: [5001], images: { 5001: SERVER } });
  r.s.model = "Qwen-35B.gguf";
  const order = [];
  const kill = r.s.kill;
  r.s.kill = async (pid, tree) => { order.push("kill"); return kill(pid, tree); };
  const wait = r.s.waitGone;
  r.s.waitGone = async (pid) => { order.push("gone"); return wait(pid); };
  const spawn = r.s.spawnLauncher;
  r.s.spawnLauncher = (o) => { order.push("spawn"); return spawn(o); };
  assert.deepEqual(await r.L.start("inkling"), { ok: true });
  await until(() => phases(r).includes("ready"));
  assert.deepEqual(order, ["kill", "gone", "spawn"]);
  assert.equal(r.asked.length, 1);
  assert.match(r.asked[0].o.message, /^Unload Qwen and load Inkling\?/);
  assert.equal(r.asked[0].o.detail, "Only one model fits in memory at a time. Anything Qwen is answering now is cut off.");
  assert.deepEqual(r.s.killed, [{ pid: 5001, tree: false }], "the model on the port is ended by its own pid, not as a group");
});

test("an unload says memory, ends every server on the port, and is done when the process is gone", T, async () => {
  const r = rig({ pids: [5001, 5002], images: { 5001: SERVER, 5002: SERVER } });
  assert.equal((await r.L.status()).running.count, 2, "two servers on one port are said");
  assert.deepEqual(await r.L.stop(), { ok: true });
  await until(() => phases(r).includes("unloaded"));
  assert.match(r.asked[0].o.detail, /^It is removed from memory\. Load it again from the same menu\.$/);
  assert.deepEqual(r.s.killed.map((k) => k.pid), [5001, 5002]);
  assert.deepEqual(r.s.waited, [5001, 5002]);
  assert.equal((await r.L.status()).running, null);
  assert.equal(r.asked.length, 1);
});

test("an unload that cannot end the process says so, and does not report it unloaded", T, async () => {
  const r = rig({ pids: [5001], images: { 5001: SERVER }, stuck: [5001] });
  await r.L.stop({ auto: true });
  await until(() => phases(r).includes("failed"));
  assert.ok(!phases(r).includes("unloaded"));
  assert.match(r.events.find((e) => e.phase === "failed").message, /The server \(pid 5001\) is still running/);
});

test("a kill that is refused (another user's process) is the failure's message", T, async () => {
  const r = rig({ pids: [5001], images: { 5001: SERVER } });
  r.s.kill = async (pid) => { throw new Error("Not allowed to stop process " + pid + " (it belongs to another user)"); };
  await r.L.stop({ auto: true });
  await until(() => phases(r).includes("failed"));
  assert.match(r.events.find((e) => e.phase === "failed").message, /^Not allowed to stop process 5001 \(it belongs to another user\)$/);
});

test("when the port is shared with another program nothing is touched, and the program is named", T, async () => {
  const r = rig({ pids: [5001, 6000], images: { 5001: SERVER, 6000: "/usr/bin/python3" } });
  const st = await r.L.status();
  assert.equal(st.running.ours, false);
  assert.equal(st.running.image, "/usr/bin/python3");
  const out = await r.L.stop({ auto: true });
  assert.equal(out.ok, false);
  assert.match(out.error, /Port 18080 is used by \/usr\/bin\/python3, not llama-server\. It was not touched\./);
  const start = await r.L.start("qwen");
  assert.equal(start.ok, false);
  assert.deepEqual(r.s.killed, []);
});

test("what the port holds that lsof cannot name is 'could not tell', in words that fit a Mac", T, async () => {
  const r = rig({ pids: null });
  const st = await r.L.status();
  assert.equal(st.unknown, true);
  assert.match(st.error, /^Could not tell what is using port 18080 \(lsof did not answer, or the program that uses it belongs to another user\)\. Nothing was changed; try again in a moment\.$/);
  assert.doesNotMatch(st.error, /netstat/);
  assert.equal((await r.L.stop()).ok, false);
  assert.equal((await r.L.start("qwen")).ok, false);
  assert.deepEqual(r.s.spawned, []);
});

test("the question is attached to the window only when the window can be seen", T, async () => {
  const seen = { isVisible: () => true, isMinimized: () => false };
  const cases = [[seen, true], [{ isVisible: () => false, isMinimized: () => false }, false], [{ isVisible: () => true, isMinimized: () => true }, false], [{}, true], [null, false]];
  for (const [win, attached] of cases) {
    const r = rig({ pids: [5001], images: { 5001: SERVER }, window: win });
    await r.L.stop({ auto: false });
    await until(() => r.asked.length === 1);
    assert.equal(r.asked[0].win, attached ? win : undefined);
    await until(() => phases(r).includes("unloaded"));
  }
});

test("a launcher that ends without a server is explained by the way it ended", T, async () => {
  const note = async (exit) => {
    const r = rig({ exit });
    await r.L.start("qwen");
    await until(() => phases(r).includes("failed"));
    return r.events.find((e) => e.phase === "failed").message;
  };
  const m137 = await note({ code: 137 });
  assert.match(m137, /killed \(SIGKILL\)/);
  assert.match(m137, /xattr -d com\.apple\.quarantine/);
  assert.match(await note({ code: null, signal: "SIGKILL" }), /killed \(SIGKILL\)/);
  assert.match(await note({ code: 126 }), /chmod \+x/);
  assert.match(await note({ code: 127, err: "start.sh: line 3: llama-server: command not found\n" }), /command not found\n.*exit code 127.*"path" in launchers\.json/s);
  assert.match(await note({ code: 1, err: "cat: /Users/x/Documents/m.gguf: Operation not permitted\n" }), /Operation not permitted\n.*Privacy & Security/s);
  assert.match(await note({ code: 3, out: "boom\n" }), /^boom\nThe launcher ended with exit code 3\.$/);
  assert.match(await note({ code: null, signal: "SIGSEGV" }), /ended by SIGSEGV/);
  assert.match(await note({ code: 0 }), /has to stay running.*exec/s);
});

test("win32 pins: the order of a switch, the words, and the status keys are the Windows ones", T, async () => {
  const dir = tmp();
  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(home, "llm"), { recursive: true });
  for (const f of ["start-qwen4.ps1", "start-inkling.ps1"]) fs.writeFileSync(path.join(home, "llm", f), "# fake\n");
  const calls = [];
  const asked = [];
  const events = [];
  const s = {
    supported: true, server: { pid: 77, image: "llama-server.exe", models: ["Qwen4-35B-A3B-UD-Q3_K_XL.gguf"] },
    now: () => Date.now(), sleep: () => new Promise((r) => setTimeout(r, 1)),
    async listenerPid() { calls.push("listenerPid"); return s.server ? s.server.pid : 0; },
    async imageName() { calls.push("imageName"); return s.server ? s.server.image : ""; },
    async kill(pid, tree) { calls.push("kill " + pid + " " + tree); s.server = null; },
    async health() { return s.server ? "ready" : "down"; },
    async models() { return s.server ? s.server.models : null; },
    spawnLauncher() { calls.push("spawn"); s.server = { pid: 88, image: "llama-server.exe", models: ["Inkling-2-Mini.gguf"] }; return { pid: 900, exited: false, code: null }; },
  };
  const W = createLaunchers({
    userDataDir: path.join(dir, "data"), homeDir: home, sys: s, pollMs: 1, stopWaitMs: 200, getWindow: () => null, send: (e) => events.push(e), isBusy: () => false,
    dialog: { showMessageBox: async (_w, o) => { asked.push(o); return { response: 0 }; } }, shell: { openPath: async () => "" },
  });
  const st = await W.status();
  assert.deepEqual(Object.keys(st).sort(), ["error", "id", "launchers", "message", "phase", "platform", "port", "running", "supported", "warnings"]);
  assert.equal(st.platform, "win32", "a sys that names no platform is the Windows one");
  assert.deepEqual(Object.keys(st.running).sort(), ["health", "id", "image", "models", "name", "ours", "pid"], "no count for one program");
  calls.length = 0;
  assert.deepEqual(await W.start("inkling"), { ok: true });
  await until(() => events.some((e) => e.phase === "ready"));
  assert.deepEqual(calls.filter((c) => c !== "listenerPid" && c !== "imageName"), ["kill 77 false", "spawn"]);
  assert.equal(calls[0], "listenerPid", "the port is looked at first");
  assert.equal(asked[0].detail, "Only one model fits on the graphics card. Anything Qwen4-35B-A3B is answering now is cut off.");
  assert.deepEqual(await W.stop({ auto: false }), { ok: true });
  assert.equal(asked[1].detail, "It is removed from the graphics card. Load it again from the same menu.");
  await until(() => events.some((e) => e.phase === "unloaded"));
  const down = createLaunchers({ userDataDir: path.join(dir, "d2"), homeDir: home, sys: Object.assign({}, s, { async listenerPid() { return null; } }), getWindow: () => null, send() {}, isBusy: () => false, dialog: {}, shell: {} });
  assert.match((await down.status()).error, /^Could not tell what is using port 8080 \(the netstat program did not answer\)\. Nothing was changed; try again in a moment\.$/);
});
