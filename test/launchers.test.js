"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const net = require("net");
const { spawn, spawnSync } = require("child_process");
const { createLaunchers, parseConfig, splitArgs, slug, commandFor, launchCommand, findPwsh, listenerFrom, defaultSys, loadedLauncher } = require("../launchers");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-launch-"));
const until = async (fn, ms = 4000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 5));
  }
};

// ---------- the settings file ----------

test("slug is the first word of a name, in lower case", () => {
  assert.strictEqual(slug("Qwen4-35B-A3B"), "qwen4");
  assert.strictEqual(slug("Inkling-2-Mini"), "inkling");
  assert.strictEqual(slug("  --  "), "--");
});

test("splitArgs splits on spaces and keeps quoted text together", () => {
  assert.deepStrictEqual(splitArgs('-Files -Ctx 147456'), ["-Files", "-Ctx", "147456"]);
  assert.deepStrictEqual(splitArgs('-Name "two words" x'), ["-Name", "two words", "x"]);
  assert.deepStrictEqual(splitArgs(""), []);
});

test("parseConfig fills in the defaults and resolves relative scripts against the file's folder", () => {
  const base = path.resolve("C:\\base");
  const c = parseConfig(JSON.stringify({ launchers: [
    { name: "Inkling-2-Mini", script: "start-inkling.ps1", args: ["-NoPrompt"] },
    { name: "Qwen4-35B-A3B", script: "C:\\x\\start-qwen4.ps1", args: "-Files -Ctx 1", match: "QWEN4-", log: "C:\\evil\\q.log" },
  ] }), base);
  assert.strictEqual(c.error, "");
  assert.strictEqual(c.port, 8080);
  assert.strictEqual(c.serverProcess, "llama-server");
  assert.deepStrictEqual(c.launchers.map((l) => l.id), ["inkling", "qwen4"]);
  assert.strictEqual(c.launchers[0].script, path.resolve(base, "start-inkling.ps1"));
  assert.strictEqual(c.launchers[0].match, "inkling");
  assert.strictEqual(c.launchers[0].log, "inkling-server.log");
  assert.deepStrictEqual(c.launchers[1].args, ["-Files", "-Ctx", "1"]);
  assert.strictEqual(c.launchers[1].match, "qwen4-");            // lower-cased, for a case-blind comparison
  assert.strictEqual(c.launchers[1].log, "q.log");               // only a file name: the folder is not the page's to choose
});

test("a log name is only a file name, cut at either kind of separator, and never . or ..", () => {
  const log = (v) => parseConfig(JSON.stringify({ launchers: [{ name: "M", script: "m.ps1", log: v }] }), "C:\\base").launchers[0].log;
  assert.strictEqual(log("C:\\evil\\q.log"), "q.log");
  assert.strictEqual(log("../../etc/q.log"), "q.log");
  assert.strictEqual(log(".."), "m-server.log");
  assert.strictEqual(log("dir\\"), "m-server.log");
  assert.strictEqual(log("  "), "m-server.log");
});

test("parseConfig keeps ids unique and names what it left out", () => {
  const c = parseConfig(JSON.stringify({ port: 99999, launchers: [
    { name: "Inkling A", script: "a.ps1" }, { name: "Inkling B", script: "b.ps1" }, { name: "", script: "c.ps1" }, { name: "No script" }, 5,
  ] }), "C:\\base");
  assert.deepStrictEqual(c.launchers.map((l) => l.id), ["inkling", "inkling-2"]);
  assert.strictEqual(c.port, 8080);
  assert.strictEqual(c.warnings.length, 5);
  assert.match(c.warnings.join("|"), /port must be/);
  assert.match(c.warnings.join("|"), /Inkling A, Inkling B all look for "inkling"/, "and that the two look for the same text in the model list");
});

test("a launchers.json saved with a byte order mark is read, as UTF-8 or as UTF-16", () => {
  const json = JSON.stringify({ port: 8081, launchers: [{ name: "Inkling-2-Mini", script: "C:\\x\\start-inkling.ps1" }] });
  const bom = String.fromCharCode(0xfeff);
  const c = parseConfig(bom + json, "C:\\base");
  assert.strictEqual(c.error, "");
  assert.strictEqual(c.port, 8081);
  assert.strictEqual(c.launchers.length, 1);
  const dir = tmp();
  const L = createLaunchers({ userDataDir: dir, homeDir: dir, configFile: path.join(dir, "launchers.json"), sys: { supported: true }, send() {}, isBusy: () => false });
  fs.writeFileSync(L.configFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json, "utf8")]));
  assert.deepStrictEqual([L.getConfig().error, L.getConfig().launchers.length], ["", 1], "UTF-8 with a mark");
  fs.writeFileSync(L.configFile, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(json, "utf16le")]));
  assert.deepStrictEqual([L.getConfig().error, L.getConfig().launchers.length], ["", 1], "UTF-16 with a mark");
});

test("parseConfig reports bad JSON instead of throwing", () => {
  assert.match(parseConfig("{nope", "C:\\base").error, /not valid JSON/);
  assert.match(parseConfig("[1]", "C:\\base").error, /must hold an object/);
});

test("commandFor: PowerShell for .ps1, cmd for .cmd, the file itself otherwise", () => {
  const a = commandFor("C:\\x\\s.ps1", ["-A", "b c"]);
  assert.match(a.file, /(pwsh|powershell)\.exe$/i);
  // The policy is set for this process only: a stock Windows (Restricted) would refuse the script under 5.1.
  assert.deepStrictEqual(a.args.slice(0, 5), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"]);
  assert.deepStrictEqual(a.args.slice(5), ["C:\\x\\s.ps1", "-A", "b c"]);
  const b = commandFor("C:\\x\\s.cmd", ["1"]);
  assert.deepStrictEqual(b.args, ["/d", "/c", "call", "C:\\x\\s.cmd", "1"]);
  assert.deepStrictEqual(commandFor("C:\\x\\s.exe", ["1"]), { file: "C:\\x\\s.exe", args: ["1"] });
});

test("launchCommand: a PowerShell launcher goes through cmd start, quoted by hand; others are started directly", () => {
  const a = launchCommand("C:\\x y\\s.ps1", ["-A", "b c", "a&b", "", "D:\\dir with space\\"]);
  assert.strictEqual(a.detached, false, "a detached PowerShell ends at once without running the script");
  assert.strictEqual(a.verbatim, true, "cmd does not read quotes the way Node writes them");
  assert.match(a.file, /cmd\.exe$/i);
  assert.deepStrictEqual(a.args.slice(0, 4), ["/d", "/v:off", "/s", "/c"]);
  assert.strictEqual(a.args.length, 5);
  const line = a.args[4];
  assert.ok(line.startsWith('"start "" /b /wait "') && line.endsWith('"'), line);
  assert.ok(line.includes('"-NoProfile" "-NonInteractive" "-ExecutionPolicy" "Bypass" "-File" "C:\\x y\\s.ps1" "-A" "b c" "a&b" "" '), line);
  assert.ok(line.endsWith('"D:\\dir with space\\\\""'), "a backslash before the closing quote is doubled: " + line);
  const b = launchCommand("C:\\x\\s.exe", ["1"]);
  assert.deepStrictEqual([b.file, b.args, b.detached, b.verbatim], ["C:\\x\\s.exe", ["1"], true, false]);
  const c = launchCommand("C:\\x\\s.cmd", ["1"]);
  assert.deepStrictEqual([c.args, c.detached, c.verbatim], [["/d", "/c", "call", "C:\\x\\s.cmd", "1"], true, false]);
  // What cmd would expand or end the quote with is refused, and the message names the part.
  for (const bad of ['a"b', "100%", "x\ny", "x\0y"]) {
    assert.throws(() => launchCommand("C:\\x\\s.ps1", [bad]), /cannot pass on safely/, JSON.stringify(bad));
  }
  assert.throws(() => launchCommand("C:\\100%\\s.ps1", []), /cannot pass on safely/);
});

test("PowerShell 7 is also found on PATH (a Store, scoop or portable install), before falling back to 5.1", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "pwsh.exe"), "");
  const saved = { PATH: process.env.PATH, ProgramFiles: process.env.ProgramFiles, x86: process.env["ProgramFiles(x86)"] };
  process.env.ProgramFiles = path.join(dir, "no-program-files");
  process.env["ProgramFiles(x86)"] = path.join(dir, "no-program-files-x86");
  try {
    // A relative entry would mean the current folder: it does not count.
    process.env.PATH = ["relative-folder", path.join(dir, "nothing-here"), dir].join(path.delimiter);
    assert.strictEqual(findPwsh(), path.join(dir, "pwsh.exe"));
    assert.strictEqual(commandFor("C:\\x\\s.ps1", []).file, path.join(dir, "pwsh.exe"));
    process.env.PATH = "relative-folder";
    assert.strictEqual(findPwsh(), "powershell.exe");
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.ProgramFiles === undefined) delete process.env.ProgramFiles; else process.env.ProgramFiles = saved.ProgramFiles;
    if (saved.x86 === undefined) delete process.env["ProgramFiles(x86)"]; else process.env["ProgramFiles(x86)"] = saved.x86;
  }
});

// The pwsh.exe of a Microsoft Store (MSIX) install is an app-execution alias in WindowsApps: a
// link that fs.existsSync (which follows it) answers false for, though it runs. Here existsSync
// says false for any pwsh.exe, as it does for that link, while the file itself is present.
test("PowerShell 7 is found as a link that existsSync cannot follow (a Store alias), on PATH and in Program Files", () => {
  const dir = tmp();
  const programFiles = path.join(dir, "pf");
  fs.mkdirSync(path.join(programFiles, "PowerShell", "7"), { recursive: true });
  fs.writeFileSync(path.join(programFiles, "PowerShell", "7", "pwsh.exe"), "");
  fs.writeFileSync(path.join(dir, "pwsh.exe"), "");
  const saved = { PATH: process.env.PATH, ProgramFiles: process.env.ProgramFiles, x86: process.env["ProgramFiles(x86)"] };
  const realExists = fs.existsSync;
  fs.existsSync = (p) => (/pwsh\.exe$/i.test(String(p)) ? false : realExists(p));
  try {
    process.env.ProgramFiles = path.join(dir, "no-program-files");
    process.env["ProgramFiles(x86)"] = path.join(dir, "no-program-files-x86");
    process.env.PATH = dir;
    assert.strictEqual(findPwsh(), path.join(dir, "pwsh.exe"), "on PATH");
    process.env.ProgramFiles = programFiles;
    assert.strictEqual(findPwsh(), path.join(programFiles, "PowerShell", "7", "pwsh.exe"), "in Program Files");
    // Nothing there at all: Windows PowerShell.
    process.env.ProgramFiles = path.join(dir, "no-program-files");
    process.env.PATH = path.join(dir, "empty");
    assert.strictEqual(findPwsh(), "powershell.exe");
  } finally {
    fs.existsSync = realExists;
    process.env.PATH = saved.PATH;
    if (saved.ProgramFiles === undefined) delete process.env.ProgramFiles; else process.env.ProgramFiles = saved.ProgramFiles;
    if (saved.x86 === undefined) delete process.env["ProgramFiles(x86)"]; else process.env["ProgramFiles(x86)"] = saved.x86;
  }
});

// What netstat -ano prints, in two display languages.
const NETSTAT_EN = [
  "Active Connections", "", "  Proto  Local Address          Foreign Address        State           PID",
  "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1004",
  "  TCP    127.0.0.1:8080         0.0.0.0:0              LISTENING       4321",
  "  TCP    127.0.0.1:8080         127.0.0.1:50000        ESTABLISHED     4321",
  "  TCP    [::]:9000              [::]:0                 LISTENING       777",
].join("\r\n");
const NETSTAT_DE = NETSTAT_EN.replace(/LISTENING/g, "ABH" + String.fromCharCode(0xd6) + "REN");

test("listenerFrom finds the listener in any display language, and says null when netstat did not answer", () => {
  assert.strictEqual(listenerFrom({ err: null, stdout: NETSTAT_EN }, 8080), 4321);
  assert.strictEqual(listenerFrom({ err: null, stdout: NETSTAT_DE }, 8080), 4321, "German state word");
  assert.strictEqual(listenerFrom({ err: null, stdout: NETSTAT_DE }, 9000), 777, "IPv6");
  assert.strictEqual(listenerFrom({ err: null, stdout: NETSTAT_DE }, 50000), 0, "a connection is not a listener");
  assert.strictEqual(listenerFrom({ err: null, stdout: NETSTAT_EN }, 8081), 0, "nothing there");
  assert.strictEqual(listenerFrom({ err: null, stdout: NETSTAT_EN.replace("LISTENING", "BOUND") }, 135), 0, "bound, not listening yet");
  // It did not run, or did not finish: that is not "nobody is listening".
  assert.strictEqual(listenerFrom({ err: new Error("timed out"), stdout: "" }, 8080), null);
  assert.strictEqual(listenerFrom({ err: new Error("timed out"), stdout: NETSTAT_EN.slice(0, 120) }, 8080), null);
  assert.strictEqual(listenerFrom({ err: new Error("killed"), stdout: NETSTAT_EN }, 8080), 4321, "a listener that was seen is still seen");
});

test("real netstat: a listening socket is found by its pid", { skip: process.platform !== "win32" }, async () => {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    assert.strictEqual(await defaultSys.listenerPid(port), process.pid);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.strictEqual(await defaultSys.listenerPid(port), 0, "closed again: nobody listens");
});

// ---------- the manager, with a fake system ----------

function setup(opts = {}) {
  const dir = tmp();
  const home = path.join(dir, "home");
  const llm = path.join(home, "llm");
  fs.mkdirSync(llm, { recursive: true });
  if (!opts.noScripts) for (const f of ["start-qwen4.ps1", "start-inkling.ps1"]) fs.writeFileSync(path.join(llm, f), "# fake\n");
  const events = [];
  const answers = { confirm: opts.confirm !== false, busy: false };
  const asked = [];
  const s = {
    supported: true, server: opts.server || null, spawned: [], killed: [], exitEarly: opts.exitEarly || false, loadPolls: opts.loadPolls === undefined ? 2 : opts.loadPolls,
    now: () => Date.now(), sleep: () => new Promise((r) => setTimeout(r, 1)),
    async listenerPid() { return s.server ? s.server.pid : 0; },
    async imageName(pid) { return s.server && s.server.pid === pid ? s.server.image : ""; },
    async kill(pid, tree) { s.killed.push({ pid, tree }); if (s.server && s.server.pid === pid) s.server = null; },
    async health() { if (!s.server) return "down"; if (s.server.loading > 0) { s.server.loading--; return "loading"; } return "ready"; },
    async models() { return s.server ? s.server.models : null; },
    spawnLauncher(o) {
      const h = { pid: 900 + s.spawned.length, exited: false, code: null };
      s.spawned.push(o);
      if (opts.hang) {
        // alive, but it never makes a server (hung on a prompt, a slow disk)
      } else if (s.exitEarly) {
        fs.writeFileSync(o.outPath, "Not started: only 1234 MiB VRAM free, this profile needs ~15550 MiB.\n  Close GPU-heavy apps.\n");
        fs.writeFileSync(o.errPath, "");
        h.exited = true; h.code = 1;
      } else {
        const model = /inkling/i.test(o.script) ? "Inkling-2-Mini-UD-Q3_K_XL.gguf" : "Qwen4-35B-A3B-UD-Q3_K_XL.gguf";
        s.server = { pid: 5000 + s.spawned.length, image: "llama-server.exe", models: [model], loading: s.loadPolls };
      }
      return h;
    },
  };
  const L = createLaunchers({
    userDataDir: path.join(dir, "data"), homeDir: home, sys: s, pollMs: 1, stopWaitMs: 200, timeoutMs: opts.timeoutMs,
    getWindow: () => null, send: (e) => events.push(e), isBusy: () => answers.busy,
    // answers.hold: a promise the question waits for, to keep it open
    dialog: { showMessageBox: async (_w, o) => { asked.push(o); if (answers.hold) await answers.hold; return { response: answers.confirm ? 0 : 1 }; } },
    shell: { openPath: async () => "" },
  });
  return { dir, home, llm, L, s, events, answers, asked };
}

test("with no launchers.json the usual scripts are found and written down; with none there, nothing is offered", async () => {
  const a = setup();
  const st = await a.L.status();
  assert.deepStrictEqual(st.launchers.map((l) => l.id), ["qwen4", "inkling"]);
  const written = JSON.parse(fs.readFileSync(a.L.configFile, "utf8"));
  assert.deepStrictEqual(written.launchers.map((l) => l.name), ["Qwen4-35B-A3B", "Inkling-2-Mini"]);
  assert.deepStrictEqual(written.launchers[1].args, ["-NoPrompt"]);
  const b = setup({ noScripts: true });
  assert.deepStrictEqual((await b.L.status()).launchers, []);
  assert.strictEqual(fs.existsSync(b.L.configFile), false);
});

test("status says what is loaded, by the server's own model list", async () => {
  const a = setup({ server: { pid: 77, image: "llama-server.exe", models: ["Inkling-2-Mini-UD-Q3_K_XL.gguf"], loading: 0 } });
  const st = await a.L.status();
  assert.strictEqual(st.running.id, "inkling");
  assert.strictEqual(st.running.name, "Inkling-2-Mini");
  assert.strictEqual(st.running.ours, true);
});

test("load from nothing: starting, loading, ready; the launcher gets its arguments and its log", async () => {
  const a = setup();
  const r = await a.L.start("inkling");
  assert.deepStrictEqual(r, { ok: true });
  await until(() => a.events.some((e) => e.phase === "ready"));
  assert.deepStrictEqual(a.events.map((e) => e.phase), ["starting", "starting", "loading", "ready"]);
  assert.strictEqual(a.asked.length, 0, "nothing was loaded, so nothing to confirm");
  const sp = a.s.spawned[0];
  assert.strictEqual(sp.script, path.join(a.llm, "start-inkling.ps1"));
  assert.deepStrictEqual(sp.args, ["-NoPrompt"]);
  assert.strictEqual(sp.env.LLAMA_ARG_LOG_FILE, path.join(a.dir, "data", "logs", "inkling-server.log"));   // no logs folder beside the script: the app's own
  assert.strictEqual((await a.L.status()).running.id, "inkling");
  assert.strictEqual((await a.L.status()).phase, "idle");
});

test("load while another model runs: asks, unloads the first, then starts the second", async () => {
  const a = setup({ server: { pid: 77, image: "llama-server.exe", models: ["Qwen4-35B-A3B-UD-Q3_K_XL.gguf"], loading: 0 } });
  assert.deepStrictEqual(await a.L.start("inkling"), { ok: true });
  assert.strictEqual(a.asked.length, 1);
  assert.match(a.asked[0].message, /Unload Qwen4-35B-A3B and load Inkling-2-Mini/);
  await until(() => a.events.some((e) => e.phase === "ready"));
  assert.deepStrictEqual(a.s.killed, [{ pid: 77, tree: false }]);
  assert.strictEqual(a.events[0].phase, "stopping");
  assert.strictEqual((await a.L.status()).running.id, "inkling");
});

test("saying Cancel leaves the loaded model alone", async () => {
  const a = setup({ confirm: false, server: { pid: 77, image: "llama-server.exe", models: ["Qwen4-35B-A3B-UD-Q3_K_XL.gguf"], loading: 0 } });
  const r = await a.L.start("inkling");
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.cancelled, true);
  assert.deepStrictEqual(a.s.killed, []);
  assert.strictEqual(a.events.length, 0);
});

test("the model that is loaded is not loaded again", async () => {
  const a = setup({ server: { pid: 77, image: "llama-server.exe", models: ["Inkling-2-Mini-UD-Q3_K_XL.gguf"], loading: 0 } });
  assert.deepStrictEqual(await a.L.start("inkling"), { ok: true, already: true });
  assert.strictEqual(a.s.spawned.length, 0);
});

test("a program that is not llama-server on the port is never touched", async () => {
  const a = setup({ server: { pid: 88, image: "chrome.exe", models: [], loading: 0 } });
  const r = await a.L.start("inkling");
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /Port 8080 is used by chrome\.exe/);
  assert.deepStrictEqual(a.s.killed, []);
  assert.strictEqual((await a.L.stop()).ok, false);
});

test("nothing is loaded or unloaded while a reply is being written", async () => {
  const a = setup({ server: { pid: 77, image: "llama-server.exe", models: ["Qwen4-35B-A3B-UD-Q3_K_XL.gguf"], loading: 0 } });
  a.answers.busy = true;
  assert.match((await a.L.start("inkling")).error, /reply is still being written/);
  assert.match((await a.L.stop()).error, /reply is still being written/);
  assert.deepStrictEqual(a.s.killed, []);
});

test("an id that is not in the file, and a script that is gone, are refused with the reason", async () => {
  const a = setup();
  assert.match((await a.L.start("nope")).error, /not in launchers\.json/);
  fs.unlinkSync(path.join(a.llm, "start-inkling.ps1"));
  assert.match((await a.L.start("inkling")).error, /launcher for Inkling-2-Mini was not found/);
});

test("a launcher that refuses shows its own message", async () => {
  const a = setup({ exitEarly: true });
  await a.L.start("inkling");
  await until(() => a.events.some((e) => e.phase === "failed"));
  const f = a.events.find((e) => e.phase === "failed");
  assert.match(f.message, /Not started: only 1234 MiB VRAM free/);
  assert.strictEqual((await a.L.status()).phase, "idle", "and the next try is allowed");
  assert.deepStrictEqual(a.s.killed, [], "a launcher that has ended has nothing left to end");
});

test("a second load while one is under way is refused", async () => {
  const a = setup({ loadPolls: 50 });
  assert.strictEqual((await a.L.start("inkling")).ok, true);
  const r = await a.L.start("qwen4");
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /already being loaded/);
  await until(() => a.events.some((e) => e.phase === "ready"));
});

test("unload: asks, ends the server, says so", async () => {
  const a = setup({ server: { pid: 77, image: "llama-server.exe", models: ["Inkling-2-Mini-UD-Q3_K_XL.gguf"], loading: 0 } });
  assert.deepStrictEqual(await a.L.stop(), { ok: true });
  assert.match(a.asked[0].message, /Unload Inkling-2-Mini\?/);
  await until(() => a.events.some((e) => e.phase === "unloaded"));
  assert.deepStrictEqual(a.s.killed, [{ pid: 77, tree: false }]);
  assert.strictEqual((await a.L.status()).running, null);
});

test("an automatic unload (idle) asks nothing, but is refused while a reply is being written or for a program that is not llama-server", async () => {
  const a = setup({ server: { pid: 77, image: "llama-server.exe", models: ["Inkling-2-Mini-UD-Q3_K_XL.gguf"], loading: 0 } });
  a.answers.busy = true;
  assert.match((await a.L.stop({ auto: true })).error, /reply is still being written/);
  assert.deepStrictEqual(a.s.killed, []);
  a.answers.busy = false;
  assert.deepStrictEqual(await a.L.stop({ auto: true }), { ok: true });
  assert.deepStrictEqual(a.asked, [], "no question for an automatic unload");
  await until(() => a.events.some((e) => e.phase === "unloaded"));
  assert.match(a.events.find((e) => e.phase === "unloaded").message, /was unloaded because nobody was chatting/);
  assert.deepStrictEqual(a.s.killed, [{ pid: 77, tree: false }]);

  const other = setup({ server: { pid: 88, image: "python.exe", models: ["x"], loading: 0 } });
  assert.match((await other.L.stop({ auto: true })).error, /not llama-server\. It was not touched/);
  assert.deepStrictEqual(other.s.killed, []);
  const none = setup();
  assert.deepStrictEqual(await none.L.stop({ auto: true }), { ok: true, already: true });
});

test("a manual unload still asks, also when called with no options", async () => {
  const a = setup({ server: { pid: 77, image: "llama-server.exe", models: ["Qwen4-35B-A3B-UD-Q3_K_XL.gguf"], loading: 0 } });
  a.answers.confirm = false;
  assert.deepStrictEqual(await a.L.stop({ auto: false }), { ok: false, cancelled: true });
  assert.strictEqual(a.asked.length, 1);
  assert.deepStrictEqual(a.s.killed, []);
});

// What the tray indicator (indicator.js) needs from the manager.
test("loadedLauncher picks the launcher whose whole name is in the model id, then the longer match text", () => {
  const cfg = parseConfig(JSON.stringify({ launchers: [
    { name: "Qwen4-35B-A3B", script: "a.ps1" },
    { name: "Qwen4-14B", script: "b.ps1" },
  ] }), "C:\\base");
  assert.strictEqual(loadedLauncher(cfg, ["Qwen4-14B-Q4_K_M.gguf"]).name, "Qwen4-14B");
  assert.strictEqual(loadedLauncher(cfg, ["qwen4-35b-a3b-ud-q3.gguf"]).name, "Qwen4-35B-A3B");
  assert.strictEqual(loadedLauncher(cfg, ["something-else.gguf"]), null);
  assert.strictEqual(loadedLauncher(cfg, []), null);
});

test("logPaths says where the logs are without making the folder", () => {
  const a = setup();
  const l = { script: path.join(a.llm, "start-inkling.ps1"), log: "inkling-server.log" };
  const p = a.L.logPaths({ logDir: "", launchers: [l] }, l);
  assert.strictEqual(p.dir, path.join(a.dir, "data", "logs"));
  assert.strictEqual(p.server, path.join(a.dir, "data", "logs", "inkling-server.log"));
  assert.strictEqual(p.start, path.join(p.dir, "chat-start.log"));
  assert.strictEqual(p.startErr, path.join(p.dir, "chat-start.err.log"));
  assert.strictEqual(fs.existsSync(p.dir), false, "asking makes nothing");
  fs.mkdirSync(path.join(a.llm, "logs"));
  assert.strictEqual(a.L.logPaths({ logDir: "", launchers: [l] }, l).dir, path.join(a.llm, "logs"), "a logs folder beside the script is used");
  assert.strictEqual(a.L.logPaths({ logDir: path.join(a.dir, "mine"), launchers: [l] }, l).dir, path.join(a.dir, "mine"), "and launchers.json can say");
});

test("an unload carries the caller's warning on its question", async () => {
  const a = setup({ server: { pid: 77, image: "llama-server.exe", models: ["Inkling-2-Mini-UD-Q3_K_XL.gguf"], loading: 0 } });
  a.answers.confirm = false;
  await a.L.stop({ warn: "The model is in the middle of an answer." });
  assert.strictEqual(a.asked[0].detail.startsWith("The model is in the middle of an answer.\n\n"), true);
  assert.match(a.asked[0].detail, /removed from the graphics card/);
  await a.L.stop({ warn: 5 });
  await a.L.stop({ warn: "  " });
  await a.L.stop({});
  for (const q of a.asked.slice(1)) assert.strictEqual(q.detail.startsWith("It is removed"), true, "a warning that is not text adds nothing");
});

test("openFile writes a first launchers.json and opens it", async () => {
  const a = setup({ noScripts: true });
  const r = await a.L.openFile();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(JSON.parse(fs.readFileSync(a.L.configFile, "utf8")).launchers.length, 1);
});

test("a launcher that never makes a server is ended when the load gives up, so that nothing keeps the card", async () => {
  const a = setup({ hang: true, timeoutMs: 80 });
  assert.deepStrictEqual(await a.L.start("inkling"), { ok: true });
  await until(() => a.events.some((e) => e.phase === "failed"));
  assert.match(a.events.find((e) => e.phase === "failed").message, /did not become ready/);
  assert.deepStrictEqual(a.s.killed, [{ pid: 900, tree: true }], "the launcher, with what it started");
  assert.strictEqual((await a.L.status()).phase, "idle", "and the next try is allowed");
});

test("two entries that start with the same word are told apart by their whole name", async () => {
  const a = setup({ confirm: false, server: { pid: 77, image: "llama-server.exe", models: ["Qwen4-14B-Q4_K_M.gguf"], loading: 0 } });
  fs.mkdirSync(path.dirname(a.L.configFile), { recursive: true });
  fs.writeFileSync(a.L.configFile, JSON.stringify({ launchers: [
    { name: "Qwen4-35B-A3B", script: path.join(a.llm, "start-qwen4.ps1") },
    { name: "Qwen4-14B", script: path.join(a.llm, "start-inkling.ps1") },
  ] }));
  const st = await a.L.status();
  assert.deepStrictEqual([st.running.id, st.running.name], ["qwen4-2", "Qwen4-14B"], "not the first entry that shares the word");
  assert.match(st.warnings.join("|"), /Qwen4-35B-A3B, Qwen4-14B all look for "qwen4"/);
  assert.deepStrictEqual(await a.L.start("qwen4-2"), { ok: true, already: true });
  const r = await a.L.start("qwen4");                     // switching to the other one asks, and does not claim it is loaded
  assert.deepStrictEqual(r, { ok: false, cancelled: true });
  assert.match(a.asked[0].message, /Unload Qwen4-14B and load Qwen4-35B-A3B/);
});

test("when netstat does not answer, nothing is loaded, unloaded or called unloaded on a guess", async () => {
  const a = setup({ server: { pid: 77, image: "llama-server.exe", models: ["Qwen4-35B-A3B-UD-Q3_K_XL.gguf"], loading: 0 } });
  a.s.listenerPid = async () => null;
  const st = await a.L.status();
  assert.deepStrictEqual([st.running, st.unknown], [null, true]);
  assert.match(st.error, /Could not tell what is using port 8080/);
  for (const r of [await a.L.start("inkling"), await a.L.stop({ auto: true }), await a.L.stop()]) {
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /Could not tell what is using port 8080/);
  }
  assert.deepStrictEqual([a.s.spawned.length, a.s.killed, a.asked, a.events], [0, [], [], []]);
});

test("an unload waits until the port is free, also when netstat fails once in between", async () => {
  const a = setup({ server: { pid: 77, image: "llama-server.exe", models: ["Qwen4-35B-A3B-UD-Q3_K_XL.gguf"], loading: 0 } });
  let dying = 0;
  a.s.kill = async (pid, tree) => { a.s.killed.push({ pid, tree }); dying = 3; };   // the process lingers for three polls
  a.s.listenerPid = async () => {
    if (dying > 0) {
      dying--;
      if (dying === 2) return null;                 // the first poll after the kill: netstat fails
      if (dying === 0) a.s.server = null;
    }
    return a.s.server ? a.s.server.pid : 0;
  };
  assert.deepStrictEqual(await a.L.stop({ auto: true }), { ok: true });
  await until(() => a.events.some((e) => e.phase === "unloaded" || e.phase === "failed"));
  assert.strictEqual(a.events[a.events.length - 1].phase, "unloaded");
  assert.strictEqual(a.s.server, null, "it was gone when the unload said so");
});

test("an Unload question left open does not unload twice", async () => {
  const a = setup({ server: { pid: 77, image: "llama-server.exe", models: ["Qwen4-35B-A3B-UD-Q3_K_XL.gguf"], loading: 0 } });
  let release;
  a.answers.hold = new Promise((r) => { release = r; });
  const manual = a.L.stop();                                    // the question is open
  await until(() => a.asked.length === 1);
  assert.deepStrictEqual(await a.L.stop({ auto: true }), { ok: true }, "the idle timer unloads it meanwhile");
  await until(() => a.events.some((e) => e.phase === "unloaded"));
  release();
  assert.deepStrictEqual(await manual, { ok: true, already: true }, "the answer finds nothing left to unload");
  assert.deepStrictEqual(a.events.map((e) => e.phase), ["stopping", "unloaded"]);
  assert.deepStrictEqual(a.s.killed, [{ pid: 77, tree: false }]);
});

test("an Unload question left open does not end a model that took the port in the meantime", async () => {
  const a = setup({ server: { pid: 77, image: "llama-server.exe", models: ["Qwen4-35B-A3B-UD-Q3_K_XL.gguf"], loading: 0 } });
  let release;
  a.answers.hold = new Promise((r) => { release = r; });
  const manual = a.L.stop();
  await until(() => a.asked.length === 1);
  a.s.server = { pid: 88, image: "llama-server.exe", models: ["Inkling-2-Mini-UD-Q3_K_XL.gguf"], loading: 0 };   // another program loaded another model
  release();
  const r = await manual;
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /changed while the question was open/);
  assert.deepStrictEqual([a.s.killed, a.events], [[], []]);
});

test("a launchers.json that cannot be read just now is left alone, never replaced by the usual list", async () => {
  const a = setup();                                            // the usual scripts exist: a default list could be written
  const custom = JSON.stringify({ port: 9191, launchers: [{ name: "My custom", script: path.join(a.llm, "start-qwen4.ps1") }] });
  fs.mkdirSync(path.dirname(a.L.configFile), { recursive: true });
  fs.writeFileSync(a.L.configFile, custom);
  assert.strictEqual((await a.L.status()).port, 9191);
  const real = fs.readFileSync;
  fs.readFileSync = function (p, ...rest) {
    if (String(p) === a.L.configFile) { const e = new Error("EBUSY: resource busy or locked"); e.code = "EBUSY"; throw e; }
    return real.call(this, p, ...rest);
  };
  try {
    const st = await a.L.status();
    assert.deepStrictEqual(st.launchers.map((l) => l.name), ["My custom"], "the settings read before are used");
    assert.match(st.warnings.join("|"), /could not be read \(EBUSY\)/);
    const fresh = createLaunchers({ userDataDir: a.dir, homeDir: a.home, configFile: a.L.configFile, sys: a.s, send() {}, isBusy: () => false });
    const cfg = fresh.getConfig();                              // nothing was read before: it says so
    assert.match(cfg.error, /could not be read \(EBUSY\)/);
    assert.deepStrictEqual(cfg.launchers, []);
  } finally {
    fs.readFileSync = real;
  }
  assert.strictEqual(fs.readFileSync(a.L.configFile, "utf8"), custom, "the file was not touched");
});

test("spawnLauncher closes the first log file when the second cannot be opened", () => {
  const dir = tmp();
  const opened = [];
  const closed = [];
  const realOpen = fs.openSync;
  const realClose = fs.closeSync;
  fs.openSync = function (...args) { const fd = realOpen.apply(this, args); opened.push(fd); return fd; };
  fs.closeSync = function (fd) { closed.push(fd); return realClose.call(this, fd); };
  try {
    assert.throws(() => defaultSys.spawnLauncher({
      script: path.join(dir, "x.cmd"), args: [], cwd: dir, env: {},
      outPath: path.join(dir, "out.log"), errPath: path.join(dir, "no-such-folder", "err.log"),
    }), /ENOENT/);
  } finally {
    fs.openSync = realOpen;
    fs.closeSync = realClose;
  }
  assert.strictEqual(opened.length, 1, "only the first file was opened");
  assert.deepStrictEqual(closed, opened, "and it was closed again");
});

// ---------- the real thing, on Windows, with a fake server (never port 8080) ----------

test("real processes: a .cmd launcher starts a server, the app sees it, unloads it", { skip: process.platform !== "win32" }, async () => {
  const dir = tmp();
  // A port nothing listens on: asked of the system (bound once, then released), never a guess that
  // could land on someone else's server.
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => { const p = probe.address().port; probe.close(() => resolve(p)); });
  });
  const server = path.join(dir, "fake-server.js");
  const pidFile = path.join(dir, "server.pid");
  fs.writeFileSync(server, `const t0 = Date.now();
require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
require("http").createServer((q, r) => {
  const ok = Date.now() - t0 > 1500;
  if (q.url === "/health") { r.writeHead(ok ? 200 : 503); r.end("{}"); }
  else if (q.url === "/v1/models") { r.writeHead(200, { "content-type": "application/json" }); r.end(JSON.stringify({ data: [{ id: "Inkling-2-Mini-test.gguf" }] })); }
  else { r.writeHead(404); r.end(); }
}).listen(${port}, "127.0.0.1");
`);
  const script = path.join(dir, "start fake model.cmd");               // a space in the path, as on a real machine
  fs.writeFileSync(script, `@echo off\r\necho started with %* \r\n"${process.execPath}" "${server}"\r\n`);
  fs.writeFileSync(path.join(dir, "launchers.json"), JSON.stringify({ port, serverProcess: "node", logDir: path.join(dir, "logs"),
    launchers: [{ name: "Inkling-2-Mini", script, args: ["-NoPrompt"] }] }));
  const events = [];
  const L = createLaunchers({
    userDataDir: dir, homeDir: dir, configFile: path.join(dir, "launchers.json"), getWindow: () => null, send: (e) => events.push(e),
    isBusy: () => false, dialog: { showMessageBox: async () => ({ response: 0 }) }, shell: { openPath: async () => "" }, pollMs: 200,
  });
  try {
    assert.strictEqual((await L.status()).running, null);
    assert.deepStrictEqual(await L.start("inkling"), { ok: true });
    await until(() => events.some((e) => e.phase === "ready" || e.phase === "failed"), 30000);
    assert.strictEqual(events[events.length - 1].phase, "ready", JSON.stringify(events));
    const st = await L.status();
    assert.strictEqual(st.running.id, "inkling");
    assert.strictEqual(st.running.ours, true);
    assert.match(fs.readFileSync(path.join(dir, "logs", "chat-start.log"), "utf8"), /started with -NoPrompt/);
    assert.deepStrictEqual(await L.stop(), { ok: true });
    await until(() => events.some((e) => e.phase === "unloaded"), 30000);
    assert.strictEqual(await defaultSys.listenerPid(port), 0, "the port is free again");
  } finally {
    // Only the server this test started (it wrote its own pid down), never whatever listens on the port.
    let mine = 0;
    try { mine = Number(fs.readFileSync(pidFile, "utf8")); } catch (e) { /* it never started */ }
    if (mine > 0) spawnSync("taskkill.exe", ["/PID", String(mine), "/F", "/T"]);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  }
});

// The same, with a PowerShell launcher, which is what Qwen4 and Inkling use. This is the test that was
// missing: a PowerShell started "detached" ends at once, with exit code 0, without running the script
// and without writing a line to its logs, so the model never loaded and nothing said why.
test("real processes: a .ps1 launcher runs, writes its log, starts a server, the app sees it, unloads it", { skip: process.platform !== "win32" }, async () => {
  const dir = tmp();
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => { const p = probe.address().port; probe.close(() => resolve(p)); });
  });
  const server = path.join(dir, "fake-server.js");
  const pidFile = path.join(dir, "server.pid");
  fs.writeFileSync(server, `const t0 = Date.now();
require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
require("http").createServer((q, r) => {
  const ok = Date.now() - t0 > 1500;
  if (q.url === "/health") { r.writeHead(ok ? 200 : 503); r.end("{}"); }
  else if (q.url === "/v1/models") { r.writeHead(200, { "content-type": "application/json" }); r.end(JSON.stringify({ data: [{ id: "Inkling-2-Mini-test.gguf" }] })); }
  else { r.writeHead(404); r.end(); }
}).listen(${port}, "127.0.0.1");
`);
  const script = path.join(dir, "start fake model.ps1");               // a space in the path, as on a real machine
  fs.writeFileSync(script, `Write-Host ('started with ' + ($args -join ' '))\r\n& '${process.execPath}' '${server}'\r\n`);
  fs.writeFileSync(path.join(dir, "launchers.json"), JSON.stringify({ port, serverProcess: "node", logDir: path.join(dir, "logs"),
    launchers: [{ name: "Inkling-2-Mini", script, args: ["-NoPrompt", "two words"] }] }));
  const events = [];
  const L = createLaunchers({
    userDataDir: dir, homeDir: dir, configFile: path.join(dir, "launchers.json"), getWindow: () => null, send: (e) => events.push(e),
    isBusy: () => false, dialog: { showMessageBox: async () => ({ response: 0 }) }, shell: { openPath: async () => "" }, pollMs: 200,
  });
  try {
    assert.deepStrictEqual(await L.start("inkling"), { ok: true });
    await until(() => events.some((e) => e.phase === "ready" || e.phase === "failed"), 30000);
    assert.strictEqual(events[events.length - 1].phase, "ready", JSON.stringify(events));
    assert.match(fs.readFileSync(path.join(dir, "logs", "chat-start.log"), "utf8"), /started with -NoPrompt two words/);
    assert.deepStrictEqual(await L.stop(), { ok: true });
    await until(() => events.some((e) => e.phase === "unloaded"), 30000);
    assert.strictEqual(await defaultSys.listenerPid(port), 0, "the port is free again");
  } finally {
    let mine = 0;
    try { mine = Number(fs.readFileSync(pidFile, "utf8")); } catch (e) { /* it never started */ }
    if (mine > 0) spawnSync("taskkill.exe", ["/PID", String(mine), "/F", "/T"]);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  }
});

// The launcher must also go on when the app that started it ends (the app quits, or is killed). What is
// watched is the launcher SCRIPT, not a server it started: a server one level down outlives the app anyway
// (libuv's job object does not reach grandchildren), so a test that only looks at the server passes for a
// launcher that dies with the app.
test("real processes: a .ps1 launcher keeps running after the app that started it ends", { skip: process.platform !== "win32" }, async () => {
  const dir = tmp();
  const beat = path.join(dir, "beat.txt");
  const pidFile = path.join(dir, "script.pid");
  const read = (f) => { try { return fs.readFileSync(f, "utf8").trim(); } catch (e) { return ""; } };
  const script = path.join(dir, "start fake model.ps1");
  fs.writeFileSync(script, `Write-Host 'launcher up'\r\nSet-Content -LiteralPath '${pidFile}' -Value $PID\r\n` +
    `while ($true) { Set-Content -LiteralPath '${beat}' -Value ([string][DateTime]::UtcNow.Ticks); Start-Sleep -Milliseconds 100 }\r\n`);
  // The "app": a process that starts the launcher the way the chat app does, then idles until it is ended.
  const appFile = path.join(dir, "app.js");
  fs.writeFileSync(appFile, `const { defaultSys } = require(${JSON.stringify(path.join(__dirname, "..", "launchers.js"))});
defaultSys.spawnLauncher({ script: ${JSON.stringify(script)}, args: [], cwd: ${JSON.stringify(dir)}, env: process.env,
  outPath: ${JSON.stringify(path.join(dir, "out.log"))}, errPath: ${JSON.stringify(path.join(dir, "err.log"))} });
setInterval(() => {}, 1000);
`);
  const app = spawn(process.execPath, [appFile], { stdio: "ignore", windowsHide: true });
  const appGone = new Promise((resolve) => app.once("exit", resolve));
  try {
    await until(() => read(beat) !== "", 30000);
    assert.match(read(path.join(dir, "out.log")), /launcher up/, "its output reaches the log");
    app.kill();                                   // the app quits: only it is ended, not its children
    await appGone;
    await new Promise((r) => setTimeout(r, 1000)); // a closing job ends its members within milliseconds
    const before = read(beat);
    await until(() => read(beat) !== before, 5000).catch(() => assert.fail("the launcher ended with the app: its heartbeat stopped"));
  } finally {
    if (app.exitCode === null) spawnSync("taskkill.exe", ["/PID", String(app.pid), "/F", "/T"]);
    const mine = Number(read(pidFile));
    if (mine > 0) spawnSync("taskkill.exe", ["/PID", String(mine), "/F", "/T"]);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });   // the script's folder is its working folder: it may still be closing
  }
});

// A launcher that would be refused (a quote or a % in its arguments) is found before the model that is
// loaded is unloaded, not after: refusing it later would leave nothing loaded at all.
test("a launcher that cannot be started is refused before the loaded model is unloaded", async () => {
  const a = setup({ server: { pid: 77, image: "llama-server.exe", models: ["Qwen4-35B-A3B-UD-Q3_K_XL.gguf"], loading: 0 } });
  await a.L.status();                                     // writes the usual launchers.json
  const cfg = JSON.parse(fs.readFileSync(a.L.configFile, "utf8"));
  cfg.launchers[1].args = ["-Note", "50%"];
  fs.writeFileSync(a.L.configFile, JSON.stringify(cfg));
  const r = await a.L.start("inkling");
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /Inkling-2-Mini.*cannot pass on safely/);
  assert.strictEqual(a.asked.length, 0, "no question about unloading was asked");
  assert.deepStrictEqual(a.s.killed, [], "nothing was ended");
  assert.ok(a.s.server, "the loaded model is still loaded");
  assert.deepStrictEqual(a.s.spawned, []);
});
