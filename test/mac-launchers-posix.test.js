"use strict";
// launchers.js against the real thing on macOS: a real shell script that starts a real server, the
// real lsof and ps, and real signals. It runs on a Mac and on Linux, and is skipped on Windows. A
// test is skipped only for the programs it uses itself (see T below), so that the signals, the
// process groups and the launcher itself are exercised on Linux even where lsof is not installed.
// What the code decides with fakes in place of these is test/mac-launchers.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const http = require("http");
const { spawn, execFile } = require("child_process");
const { createLaunchers, makeSys } = require("../launchers");

// launchers.js asks for lsof and ps by their path on a Mac (/usr/sbin/lsof, /bin/ps). Debian and
// Ubuntu keep lsof in /usr/bin, so where it is elsewhere the tests give makeSys a `run` that starts
// the program from where it is; on a Mac nothing is replaced and the real `run` is used.
const firstOf = (list) => list.find((p) => fs.existsSync(p)) || "";
const LSOF = firstOf(["/usr/sbin/lsof", "/usr/bin/lsof", "/usr/local/bin/lsof", "/opt/homebrew/bin/lsof"]);
const PS = firstOf(["/bin/ps", "/usr/bin/ps"]);
const WHERE = { "/usr/sbin/lsof": LSOF, "/bin/ps": PS };
const runWhere = (file, args, timeout) => new Promise((resolve) => {
  execFile(WHERE[file] || file, args, { timeout: timeout || 8000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) =>
    resolve({ err, stdout: String(stdout || ""), stderr: String(stderr || "") }));
});
const sysFor = () => makeSys("darwin", LSOF === "/usr/sbin/lsof" && PS === "/bin/ps" ? {} : { run: runWhere });

// What a test needs of the machine, by name; the options of a test that is skipped when one is missing.
const HAVE = { bash: fs.existsSync("/bin/bash"), sh: fs.existsSync("/bin/sh"), sleep: fs.existsSync("/bin/sleep"), lsof: !!LSOF, ps: !!PS };
const T = (...need) => {
  const lacking = need.filter((n) => !HAVE[n]);
  return { timeout: 90000, skip: process.platform === "win32" ? "POSIX only" : lacking.length ? "needs " + lacking.join(", ") : false };
};

const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "mac-posix-")); made.push(d); return d; };
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const until = async (f, ms) => {
  const end = Date.now() + (ms || 30000);
  while (Date.now() < end && !(await f())) await new Promise((r) => setTimeout(r, 25));
  assert.ok(await f(), "waited long enough");
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

// A server that answers the two questions the app asks (/health and /v1/models).
const SERVER_JS = [
  'const http = require("http");',
  "http.createServer((req, res) => {",
  '  if (req.url === "/health") { res.end("{}"); return; }',
  '  if (req.url === "/v1/models") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: [{ id: "posix-model.gguf" }] })); return; }',
  "  res.statusCode = 404; res.end();",
  '}).listen(Number(process.argv[2]), "127.0.0.1");',
  "",
].join("\n");

// The folder of a launcher: a script that starts the server by exec (so that the script's own
// process is the server, as a launcher should be written), and one that fails.
function folder(port) {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "server.js"), SERVER_JS);
  fs.writeFileSync(path.join(dir, "start.sh"), '#!/bin/sh\nexec "$NODE_FOR_TEST" "$(dirname "$0")/server.js" "$FAKE_PORT"\n');
  fs.writeFileSync(path.join(dir, "fail.sh"), '#!/bin/sh\necho "boom: the model is missing" >&2\nexit 3\n');
  const env = { NODE_FOR_TEST: process.execPath, FAKE_PORT: String(port) };
  fs.writeFileSync(path.join(dir, "launchers.json"), JSON.stringify({
    port, serverProcess: path.basename(process.execPath),
    launchers: [{ name: "Posix model", script: path.join(dir, "start.sh"), match: "posix", env }, { name: "Failing", script: path.join(dir, "fail.sh") }],
  }));
  return dir;
}

function manager(dir, events) {
  return createLaunchers({
    userDataDir: path.join(dir, "data"), homeDir: dir, configFile: path.join(dir, "launchers.json"), platform: "darwin",
    sys: sysFor(), shellenv: { envFor: (b) => Object.assign({}, b) }, pollMs: 50, stopWaitMs: 15000, timeoutMs: 40000,
    getWindow: () => null, send: (e) => events.push(e), isBusy: () => false,
    dialog: { showMessageBox: async () => ({ response: 0 }) }, shell: { openPath: async () => "" },
  });
}

test("a shell launcher starts a real server, the app finds it with lsof and ps, and Stop ends it and waits until it is gone", T("bash", "lsof", "ps"), async () => {
  const port = await freePort();
  const dir = folder(port);
  const events = [];
  const L = manager(dir, events);
  const sys = sysFor();
  let pid = 0;
  try {
    assert.equal((await L.status()).running, null, "nothing on the port yet");
    assert.deepEqual(await L.start("posix"), { ok: true });
    await until(() => events.some((e) => e.phase === "ready"));
    const st = await L.status();
    assert.ok(st.running, "the server is seen");
    pid = st.running.pid;
    assert.equal(st.running.ours, true, "ps names it as the server process: " + st.running.image);
    assert.equal(st.running.id, "posix");
    assert.equal(st.running.health, "ready");
    assert.deepEqual(st.running.models, ["posix-model.gguf"]);
    assert.ok(alive(pid));
    assert.ok(fs.existsSync(path.join(dir, "data", "logs", "chat-start.log")), "its output goes to the logs folder");

    assert.deepEqual(await L.stop({ auto: true }), { ok: true });
    await until(() => events.some((e) => e.phase === "unloaded"));
    assert.equal(alive(pid), false, "it is gone when the app says unloaded");
    assert.deepEqual(await sys.listenerPids(port), [], "and the port is free");
    assert.equal((await L.status()).running, null);
  } finally {
    if (pid && alive(pid)) process.kill(pid, "SIGKILL");
  }
});

test("a launcher that fails says what it printed and how it ended", T("bash"), async () => {
  const port = await freePort();
  const dir = folder(port);
  const events = [];
  const L = manager(dir, events);
  assert.deepEqual(await L.start("failing"), { ok: true });
  await until(() => events.some((e) => e.phase === "failed"));
  const m = events.find((e) => e.phase === "failed").message;
  assert.match(m, /boom: the model is missing/);
  assert.match(m, /exit code 3/);
});

test("a launcher that cannot be run is refused with the reason, before anything is stopped", T(), async () => {
  const port = await freePort();
  const dir = folder(port);
  fs.writeFileSync(path.join(dir, "plain"), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
  fs.writeFileSync(path.join(dir, "launchers.json"), JSON.stringify({ port, launchers: [{ name: "Plain", script: path.join(dir, "plain") }, { name: "Windows", script: "C:\\llm\\start.ps1" }] }));
  const L = manager(dir, []);
  const plain = await L.start("plain");
  assert.equal(plain.ok, false);
  assert.match(plain.error, /not marked as executable.*chmod \+x/);
  const win = await L.start("windows");
  assert.equal(win.ok, false);
  assert.match(win.error, /is for Windows/);
});

test("lsof finds a listening socket of this process, ps names it, and an unused port has no listener", T("lsof", "ps"), async () => {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const sys = sysFor();
  try {
    assert.deepEqual(await sys.listenerPids(port), [process.pid]);
    assert.equal(await sys.listenerPid(port), process.pid);
    const image = await sys.imageName(process.pid);
    assert.equal(path.basename(image), path.basename(process.execPath).slice(0, 15), "ps prints the program's name: " + image);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.deepEqual(await sys.listenerPids(port), [], "closed again: nobody listens");
  assert.equal(await sys.imageName(2147483646), "", "no such process");
});

test("SIGTERM ends a process and waitGone sees it gone; a program that ignores SIGTERM is killed after the grace time", T("sleep", "sh"), async () => {
  const sys = makeSys("darwin");
  const polite = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
  await until(() => alive(polite.pid));
  await sys.kill(polite.pid, false);
  assert.equal(await sys.waitGone(polite.pid), true);

  const stubborn = spawn("/bin/sh", ["-c", "trap '' TERM; echo up; while true; do sleep 1; done"], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((resolve) => stubborn.stdout.once("data", resolve));   // the trap is set once it printed
  const t0 = Date.now();
  await sys.kill(stubborn.pid, false);
  const took = Date.now() - t0;
  assert.ok(took >= 2800, "it was given the grace time first: " + took + " ms");
  assert.equal(await sys.waitGone(stubborn.pid), true);
  assert.equal(await sys.kill(2147483646, false), undefined, "a process that is not there is a success");
});

test("a launcher this app started is ended with what it started (its group)", T("bash", "sleep"), async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "group.sh"), '#!/bin/sh\nsleep 300 &\necho $! > "$(dirname "$0")/child.pid"\nwait\n');
  const sys = makeSys("darwin");
  const h = sys.spawnLauncher({ script: path.join(dir, "group.sh"), args: [], cwd: dir, env: Object.assign({}, process.env), outPath: path.join(dir, "out.log"), errPath: path.join(dir, "err.log") });
  assert.ok(h.pid > 0);
  await until(() => fs.existsSync(path.join(dir, "child.pid")) && fs.readFileSync(path.join(dir, "child.pid"), "utf8").trim() !== "");
  const child = Number(fs.readFileSync(path.join(dir, "child.pid"), "utf8").trim());
  assert.ok(alive(child) && alive(h.pid));
  try {
    await sys.kill(h.pid, true);
    assert.equal(await sys.waitGone(h.pid), true, "the launcher");
    assert.equal(await sys.waitGone(child), true, "and what it started");
    assert.equal(h.exited, true);
  } finally {
    if (alive(child)) process.kill(child, "SIGKILL");
  }
});
