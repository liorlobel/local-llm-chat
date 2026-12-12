"use strict";
// A smoke test of the real window: `npm run smoke`.
//
// The unit tests run the page's code on a fake page (test/helpers/fakedom.js), so nothing in them
// ever lays out, paints or scrolls. This starts the real app (Electron, from source) on a throwaway
// profile folder, points it at a small fake model server of its own (a made-up reply, no real model
// and no GPU), drives it through the Chrome DevTools protocol (Node's built-in WebSocket, nothing
// to install) and checks what only a real window can show: that the page loads without errors, a
// reply is drawn, the buttons and bars are there and can be used, nothing is wider than the window
// at any size, and the keys work. It leaves screenshots to look at.
//
//   npm run smoke                 screenshots go to a folder under the system temp folder
//   npm run smoke -- --out DIR    ... or to DIR
//   npm run smoke -- --keep       leave the throwaway profile folder in place
//   npm run smoke -- --app PATH   start a built app (the program inside the .app, or the .app itself) and not the
//                                 source; the environment variable SMOKE_APP does the same
//   SMOKE_START_MS=90000          how long the window may take to open (default 30000; a slow runner needs more)
//
// On a Mac the page's shortcuts use Command, and a Mac's menu bar keeps Cmd+F, so the find bar is opened with
// Cmd+G (the page's own key); the app is stopped with a SIGTERM to its whole process group, and a SIGKILL after
// 3 seconds. On Windows and Linux nothing of this changes.
//
// It does not touch the installed app or its chats: its profile is its own (LLMCHAT_USER_DATA), and
// the only process it stops is the one it started. Chat requests go to its own fake server only. (As
// on any first start, the app looks for a model server on the usual ports, 11434, 1234, 8080 and
// 1337, with read-only GET requests for the model list, before the page is pointed at the fake one;
// a model server that is running there sees those, and nothing else.) A window that stops answering
// does not hang it: every request has a time limit, and the whole run is stopped after four minutes.
// Exit code 0 when every check passed, 1 when one failed.

const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");

const root = path.join(__dirname, "..");
const args = process.argv.slice(2);
const argValue = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : ""; };
const keep = args.includes("--keep");
let outDir = ""; // the screenshots' folder, made in main()
let profile = ""; // the throwaway profile folder, made in main() and removed there when it ends
let filesDir = ""; // a folder with one text file, which the model is allowed to read (file-access.json of the profile)
let toolCalls = 0;

// ---------- what differs by system (pure: test/mac-smoke.test.js tests each of these) ----------

// The bit of a key event's modifiers that the page's "Ctrl" is: Control (2) everywhere but on a Mac, where the
// page's shortcuts are Command (4, Meta).
function primaryModifier(platform) { return platform === "darwin" ? 4 : 2; }
function keyModifiers(opt, platform) { return opt && opt.ctrl ? primaryModifier(platform) : 0; }

// The key that opens the find bar. A Mac's menu bar owns Cmd+F, and a key event sent through the DevTools
// protocol does not pass through the menu, so the page's own Cmd+G (which opens it when it is shut) is the one tested there.
function findKey(platform) {
  return platform === "darwin"
    ? { key: "g", label: "Cmd+G", checkName: "Cmd+G opens the find bar" }
    : { key: "f", label: "Ctrl+F", checkName: "Ctrl+F opens the find bar" };
}

// How long the window may take to open: SMOKE_START_MS, 1 second to 10 minutes, else 30 seconds.
function startTimeoutMs(env) {
  const n = Number(env && env.SMOKE_START_MS);
  return Number.isFinite(n) && n >= 1000 && n <= 600000 ? Math.floor(n) : 30000;
}
// The run's own time limit: four minutes, and as much more as the window may take to open.
function watchdogMs(startMs) { return 240000 + Math.max(0, startMs - 30000); }

// The program of a built app: a path to the program itself stays as it is; a path to the .app is resolved to the program
// in Contents/MacOS (the one named like the .app, else the first).
function resolveApp(given, fsApi) {
  if (!given) return "";
  const full = path.resolve(given);
  if (!/\.app$/i.test(full)) return full;
  const dir = path.join(full, "Contents", "MacOS");
  let names = [];
  try { names = (fsApi || fs).readdirSync(dir); } catch (e) { return full; }
  const base = path.basename(full).replace(/\.app$/i, "");
  return names.length ? path.join(dir, names.includes(base) ? base : names[0]) : full;
}

// How the app is started: the electron program with the source folder, or a built app's program with nothing else.
// On a Mac it gets its own process group (so that it can be ended with everything it started), and the flags that keep a
// window of a session nobody looks at painting.
function launchPlan(o) {
  const mac = o.platform === "darwin";
  const flags = ["--remote-debugging-port=" + o.debugPort];
  if (mac) flags.push("--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows");
  const built = !!o.appPath;
  return {
    command: built ? o.appPath : o.electron,
    args: built ? flags : [o.root, ...flags],
    options: Object.assign({ env: o.env, stdio: ["ignore", "ignore", "pipe"], windowsHide: false }, mac ? { detached: true } : {}),
  };
}

// How the app that this run started is ended, in order: Windows ends the program and what it started; a Mac asks the
// whole process group to end (SIGTERM, negative id), waits 3 seconds, then kills it; Linux kills the program, as before.
// hard = no asking: the run's own time limit has been reached.
function killSteps(platform, pid, hard) {
  if (platform === "win32") return [{ op: "taskkill", pid }];
  if (platform === "darwin") {
    const kill = { op: "kill", pid: -pid, signal: "SIGKILL" };
    return hard ? [kill] : [{ op: "kill", pid: -pid, signal: "SIGTERM", waitMs: 3000 }, kill];
  }
  return [{ op: "kill", pid, signal: "SIGKILL" }];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok });
  console.log((ok ? "  ok    " : "  FAIL  ") + name + (!ok && detail !== undefined ? "  -> " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""));
};
const info = (msg) => console.log("        " + msg);

// A port nobody is using.
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
});

// ---------- a phone, played over real HTTP (remote control) ----------

// One request to the app's remote server; a failed connection is answered as { status: 0, error }.
function rq(port, method, urlPath, o) {
  const opt = o || {};
  const body = opt.body === undefined ? null : JSON.stringify(opt.body);
  const headers = Object.assign({}, opt.headers);
  if (opt.host) headers.Host = opt.host;
  if (body !== null) headers["Content-Length"] = Buffer.byteLength(body);
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers, timeout: 10000 }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { text += c; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", (e) => resolve({ status: 0, error: e.code || String(e.message), headers: {}, text: "" }));
    if (body !== null) req.write(body);
    req.end();
  });
}

// The live stream of a paired phone: every event is kept, and waitFor looks for one.
function sseOpen(port, cookie) {
  const events = [];
  let closed = false;
  const req = http.request({ host: "127.0.0.1", port, path: "/api/events", headers: { Cookie: cookie, Accept: "text/event-stream" } }, (res) => {
    let buf = "";
    res.setEncoding("utf8");
    res.on("data", (chunk) => {
      buf += chunk;
      for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        let name = "message";
        let data = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) name = line.slice(6).trim();
          else if (line.startsWith("data:")) data += line.slice(5).trim();
        }
        let parsed = data;
        try { parsed = JSON.parse(data); } catch (e) { /* plain text */ }
        events.push({ name, data: parsed });
      }
    });
    res.on("end", () => { closed = true; });
    res.on("error", () => { closed = true; });
  });
  req.on("error", () => { closed = true; });
  req.end();
  return {
    events,
    get closed() { return closed; },
    status: () => events.length,
    // The first event from index "from" on that the test accepts, or null after ms.
    async waitFor(pred, ms, from) {
      const end = Date.now() + (ms || 10000);
      for (;;) {
        for (let i = from || 0; i < events.length; i++) if (pred(events[i])) return events[i];
        if (Date.now() > end) return null;
        await sleep(50);
      }
    },
    close: () => { try { req.destroy(); } catch (e) { /* closing */ } },
  };
}

// ---------- the fake model server (OpenAI-style) ----------

const REPLY = [
  "Here is a **short answer** for the smoke test.\n\n",
  "- first point, with `inline code`\n",
  "- second point, with a very long word: " + "x".repeat(140) + "\n\n",
  "```js\nconst answer = 42; // " + "a long line of code ".repeat(14) + "\n```\n\n",
  "| a | b |\n|---|---|\n| 1 | 2 |\n\n",
  "The end of the reply.",
];
let chatRequests = 0;
function fakeServer(port) {
  const srv = http.createServer((req, res) => {
    const json = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.method === "GET" && /^\/v1\/models\/?$/.test(req.url)) return json(200, { object: "list", data: [{ id: "smoke-model", object: "model" }] });
    if (req.method === "POST" && /^\/v1\/chat\/completions/.test(req.url)) {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", async () => {
        chatRequests++;
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (e) { /* answered below */ }
        const lastMsg = (parsed.messages || []).slice(-1)[0] || {};
        const last = lastMsg.content;
        const text = typeof last === "string" ? last : JSON.stringify(last);
        const cut = /cut ?off/i.test(text);
        const long = /longpara/i.test(text); // one very tall paragraph, with a word at its very end
        const phone = /from the phone/i.test(text) && lastMsg.role === "user"; // a message sent from the paired phone
        const askTool = lastMsg.role === "user" && /toolcall/i.test(text); // answered with a call of read_file
        const afterTool = lastMsg.role === "tool"; // the result of that call is in
        if (parsed.stream === false) return json(200, { choices: [{ message: { role: "assistant", content: "A title" }, finish_reason: "stop" }] });
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const send = (o) => res.write("data: " + JSON.stringify(o) + "\n\n");
        if (askTool) {
          const args = JSON.stringify({ path: path.join(filesDir, "note.txt") });
          send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_smoke_" + (++toolCalls), type: "function", function: { name: "read_file", arguments: args } }] } }] });
          send({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        for (const piece of afterTool ? ["The note was handled: smoke-note-seen."] : phone ? ["The phone message arrived, ", "and this is the reply for it."] : cut ? ["This reply stops in the mid"] : long ? ["Start. " + "lorem ipsum dolor sit amet ".repeat(400) + "needle-at-the-bottom of one paragraph."] : REPLY) { send({ choices: [{ index: 0, delta: { content: piece } }] }); await sleep(15); }
        send({ choices: [{ index: 0, delta: {}, finish_reason: cut ? "length" : "stop" }], usage: { prompt_tokens: 12, completion_tokens: 40, total_tokens: 52 } });
        res.write("data: [DONE]\n\n");
        res.end();
      });
      return;
    }
    json(404, { error: "not found" });
  });
  return new Promise((resolve) => srv.listen(port, "127.0.0.1", () => resolve(srv)));
}

// ---------- the DevTools protocol ----------

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let nextId = 0;
  const pending = new Map();
  const problems = [];
  // The window going away (or the socket failing) must not leave a request waiting for ever.
  const failAll = (why) => { for (const [id, p] of pending) { pending.delete(id); p.reject(new Error(why)); } };
  ws.addEventListener("close", () => failAll("the window's DevTools connection closed"));
  ws.addEventListener("error", () => failAll("the window's DevTools connection failed"));
  ws.addEventListener("message", (m) => {
    const msg = JSON.parse(typeof m.data === "string" ? m.data : Buffer.from(m.data).toString("utf8"));
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result);
    } else if (msg.method === "Runtime.exceptionThrown") {
      const d = msg.params.exceptionDetails || {};
      problems.push("exception: " + ((d.exception && d.exception.description) || d.text));
    } else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
      problems.push("console.error: " + msg.params.args.map((a) => a.value || a.description || "").join(" "));
    }
  });
  const ready = new Promise((resolve, reject) => { ws.addEventListener("open", resolve); ws.addEventListener("error", () => reject(new Error("the DevTools socket failed"))); });
  const send = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("the window did not answer " + method + " in 20 s")); }, 20000);
    pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
    try { ws.send(JSON.stringify({ id, method, params: params || {} })); } catch (e) { clearTimeout(timer); pending.delete(id); reject(e); }
  });
  const ev = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error("evaluate failed: " + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text) + "\n" + expression.slice(0, 200));
    return r.result.value;
  };
  const waitFor = async (expression, what, ms) => {
    const end = Date.now() + (ms || 15000);
    for (;;) {
      let v;
      try { v = await ev(expression); } catch (e) { v = false; }
      if (v) return v;
      if (Date.now() > end) throw new Error("timed out waiting for " + what);
      await sleep(100);
    }
  };
  const key = async (k, o) => {
    const opt = o || {};
    const code = opt.code || (k.length === 1 ? "Key" + k.toUpperCase() : k);
    const base = { key: k, code, modifiers: keyModifiers(opt, process.platform), windowsVirtualKeyCode: opt.vk || (k.length === 1 ? k.toUpperCase().charCodeAt(0) : 0) };
    await send("Input.dispatchKeyEvent", Object.assign({ type: "rawKeyDown" }, base));
    await send("Input.dispatchKeyEvent", Object.assign({ type: "keyUp" }, base));
  };
  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png" });
    const file = path.join(outDir, name + ".png");
    fs.writeFileSync(file, Buffer.from(r.data, "base64"));
    return file;
  };
  return { ready, send, ev, waitFor, key, shot, problems, close: () => { try { ws.close(); } catch (e) { /* closing */ } } };
}

// What is wider than the window: the page itself, or an element that sticks out of it. Things that
// scroll on purpose (code blocks, tables, the message list) are not counted when they only
// overflow inside themselves.
const OVERFLOW = `(() => {
  const w = document.documentElement.clientWidth;
  const bad = [];
  const scrolls = (e) => { for (let p = e; p && p !== document.body; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if ((o === "auto" || o === "scroll" || o === "hidden") && p !== e) return true; } return false; };
  for (const e of document.querySelectorAll("body *")) {
    const r = e.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    if (getComputedStyle(e).position === "fixed" && getComputedStyle(e).display === "none") continue;
    if (r.right > w + 1 && !scrolls(e)) bad.push((e.id ? "#" + e.id : e.tagName.toLowerCase() + (e.className && e.className.baseVal === undefined ? "." + String(e.className).trim().split(/\\s+/).join(".") : "")) + " right=" + Math.round(r.right));
  }
  return { page: document.documentElement.scrollWidth - w, bad: bad.slice(0, 6) };
})()`;

// ---------- the run ----------

function removeProfile() {
  if (!keep) for (const dir of [profile, filesDir]) if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* the system cleans its temp folder */ } }
}

async function main() {
  outDir = path.resolve(argValue("--out") || fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-smoke-shots-")));
  fs.mkdirSync(outDir, { recursive: true });
  const appPath = resolveApp(argValue("--app") || process.env.SMOKE_APP || "");
  const electron = appPath ? "" : require("electron"); // the path of the binary, when required from Node
  profile = fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-smoke-profile-"));
  // A Mac's temp folder is behind a link (/var -> /private/var), and the app compares real paths (the file tools keep out of
  // the profile folder), so the app is given the real one. Elsewhere it is the folder as it was made.
  if (process.platform === "darwin") profile = fs.realpathSync.native(profile);
  // The model may read this one folder (asking each time), so that a tool card can be answered from the phone.
  filesDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-smoke-files-")));
  fs.writeFileSync(path.join(filesDir, "note.txt"), "hello from the smoke file\n");
  fs.writeFileSync(path.join(profile, "file-access.json"), JSON.stringify({ enabled: true, ask: true, roots: [filesDir] }));
  const debugPort = await freePort();
  const modelPort = await freePort();
  const remotePort = await freePort();
  const model = await fakeServer(modelPort);
  const env = Object.assign({}, process.env, { LLMCHAT_USER_DATA: profile, LLMCHAT_NO_GPU: "1" });
  delete env.ELECTRON_RUN_AS_NODE;
  const plan = launchPlan({ platform: process.platform, electron, appPath, root, debugPort, env });
  const app = spawn(plan.command, plan.args, plan.options);
  let stderr = "";
  app.stderr.on("data", (c) => { stderr += c; });
  let exited = false;
  app.on("exit", () => { exited = true; });
  // Only the process this run started (and what it started), by its id.
  const doStep = (step) => {
    if (step.op === "taskkill") spawnSync("taskkill", ["/PID", String(step.pid), "/T", "/F"], { stdio: "ignore" });
    else { try { process.kill(step.pid, step.signal); } catch (e) { /* already gone */ } }
  };
  // The normal end waits for the program to say it is gone between a Mac's steps; the time limit cannot wait.
  const stop = async () => {
    if (exited || !app.pid) return;
    for (const step of killSteps(process.platform, app.pid)) {
      doStep(step);
      if (step.waitMs) {
        const end = Date.now() + step.waitMs;
        while (!exited && Date.now() < end) await sleep(50);
        if (exited) return;
      }
    }
  };
  const stopNow = () => { if (!exited && app.pid) for (const step of killSteps(process.platform, app.pid, true)) doStep(step); };
  let c = null;
  const startMs = startTimeoutMs(process.env);
  // A run that is stuck for good (a window that never answers) is ended, with the app it started.
  const limit = watchdogMs(startMs);
  const watchdog = setTimeout(() => { console.log("\nThe smoke test took longer than " + (limit === 240000 ? "four" : String(Math.round(limit / 60000))) + " minutes and was stopped. Screenshots so far: " + outDir); stopNow(); removeProfile(); process.exit(1); }, limit);
  try {
    // The window's page, once DevTools lists it.
    let target = null;
    for (const deadline = Date.now() + startMs; !target && Date.now() < deadline;) {
      await sleep(200);
      if (exited) throw new Error("the app ended before its window opened:\n" + stderr.slice(-800));
      try {
        const list = await (await fetch("http://127.0.0.1:" + debugPort + "/json")).json();
        target = list.find((t) => t.type === "page" && /index\.html/.test(t.url)) || null;
      } catch (e) { /* not up yet */ }
    }
    if (!target) throw new Error("the window did not open in " + Math.round(startMs / 1000) + " s");
    c = connect(target.webSocketDebuggerUrl);
    await c.ready;
    await c.send("Runtime.enable");
    await c.send("Page.enable");

    // First start: point the app at the fake server, then load the page again so it starts as a user's would.
    await c.ev("localStorage.setItem('llmchat.settings.v1', JSON.stringify({ serverUrl: 'http://127.0.0.1:" + modelPort + "', system: 'You are a helpful assistant.', temperature: 0.7, contextLength: 0, autoSummary: false }))");
    await c.send("Page.reload");
    // (Until the label names the fake server, the page is still the one that loaded before the settings were set.)
    await c.waitFor("document.getElementById('statusDot') && document.getElementById('statusDot').className.indexOf('ok') >= 0 && document.getElementById('serverLabel').textContent.indexOf('127.0.0.1:" + modelPort + "') >= 0", "the app to connect to the fake server");
    check("the page loads and connects to the (fake) server", true);
    check("the model list has the fake model", await c.ev("[...document.getElementById('modelSelect').options].some((o) => o.value === 'smoke-model')"));
    check("no script errors at start", c.problems.length === 0, c.problems);

    // The scripts are all there. (The connection can be made while the last scripts of the page are still being read: on a slow disk,
    // as on a CI Mac, the label names the server before the last three have run.)
    await c.waitFor("document.readyState === 'complete'", "the page to finish loading");
    const missing = await c.ev("['FindBar','HtmlExport','Compare','HotkeyUI','Remote'].filter((n) => typeof window[n] === 'undefined')");
    check("the page modules are loaded", missing.length === 0, missing);
    await c.shot("01-start");

    // A reply, in the real layout.
    await c.ev("(() => { const i = document.getElementById('input'); i.value = 'Please write the smoke-test reply.'; i.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('sendBtn').click(); })()");
    await c.waitFor("document.querySelectorAll('.msg.assistant').length === 1 && !document.querySelector('.msg.streaming') && !document.getElementById('stopBtn').offsetParent", "the reply to finish");
    check("a reply is drawn (markdown, code and table)", await c.ev("(() => { const m = document.querySelector('.msg.assistant'); return !!(m.querySelector('strong') && m.querySelector('pre') && m.querySelector('table') && m.querySelector('li')); })()"));
    check("the reply has Regenerate, Another answer and Compare", await c.ev("(() => { const t = [...document.querySelectorAll('.msg.assistant button')].map((b) => b.textContent.trim()); return t.some((x) => /Regenerate/i.test(x)) && t.some((x) => /Another answer/i.test(x)) && t.some((x) => /Compare/i.test(x)); })()"), await c.ev("[...document.querySelectorAll('.msg.assistant button')].map((b) => b.textContent.trim())"));
    await c.shot("02-reply");

    // Nothing wider than the window, at three widths (the window cannot be made narrower than 720).
    for (const width of [1280, 900, 720]) {
      await c.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
      await sleep(250);
      const o = await c.ev(OVERFLOW);
      check("nothing sticks out of the window at " + width + " px", o.page <= 1 && o.bad.length === 0, o);
      if (width === 720) await c.shot("03-reply-" + width);
    }
    await c.send("Emulation.clearDeviceMetricsOverride");
    await sleep(250);

    // Find in chat.
    await c.ev("document.getElementById('input').focus()");
    const FIND = findKey(process.platform);
    await c.key(FIND.key, { ctrl: true });
    await c.waitFor("document.getElementById('findBar') && !document.getElementById('findBar').classList.contains('hidden')", "the find bar");
    check(FIND.checkName, true);
    await c.ev("(() => { const i = document.getElementById('findInput'); i.value = 'point'; i.dispatchEvent(new Event('input', { bubbles: true })); })()");
    await sleep(500);
    const marks = await c.ev("FindBar.state().count");
    check("the find bar finds the matches in the reply", marks >= 2, marks);
    check("the matches are painted (CSS highlights)", await c.ev("typeof CSS !== 'undefined' && !!CSS.highlights && CSS.highlights.has('find-hit')"));
    check("the find bar says how many", /\d/.test(await c.ev("document.getElementById('findCount').textContent")), await c.ev("document.getElementById('findCount').textContent"));
    await c.shot("04-find");
    await c.ev("document.getElementById('findInput').focus()");
    await c.key("Escape");
    await sleep(200);
    check("Esc closes the find bar and clears the marks", await c.ev("document.getElementById('findBar').classList.contains('hidden') && !CSS.highlights.has('find-hit') && !CSS.highlights.has('find-now')"));

    // A match deep inside one tall paragraph is scrolled to, not just its paragraph (which would be
    // centred, with the match far below the window).
    await c.ev("(() => { const i = document.getElementById('input'); i.value = 'Please write a longpara reply.'; i.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('sendBtn').click(); })()");
    await c.waitFor("document.querySelectorAll('.msg.assistant').length === 2 && !document.querySelector('.msg.streaming') && !document.getElementById('stopBtn').offsetParent", "the long reply to finish");
    await c.send("Emulation.setDeviceMetricsOverride", { width: 900, height: 360, deviceScaleFactor: 1, mobile: false });
    await sleep(250);
    await c.ev("document.getElementById('messages').scrollTop = 0");
    await c.ev("document.getElementById('input').focus()");
    await c.key(FIND.key, { ctrl: true });
    await c.waitFor("!document.getElementById('findBar').classList.contains('hidden')", "the find bar again");
    await c.ev("(() => { const i = document.getElementById('findInput'); i.value = 'needle-at-the-bottom'; i.dispatchEvent(new Event('input', { bubbles: true })); })()");
    await sleep(500);
    const seen = await c.ev("(() => { const hl = CSS.highlights.get('find-now'); const r = hl && [...hl][0]; if (!r) return null; const b = r.getBoundingClientRect(); const l = document.getElementById('messages').getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom), listTop: Math.round(l.top), listBottom: Math.round(l.bottom), scrolled: Math.round(document.getElementById('messages').scrollTop) }; })()");
    check("a match at the bottom of one tall paragraph is scrolled into view", !!seen && seen.bottom - seen.top < 60 && seen.scrolled > 0 && seen.top >= seen.listTop && seen.bottom <= seen.listBottom, seen);
    await c.shot("04b-find-scrolled");
    await c.ev("document.getElementById('findInput').focus()");
    await c.key("Escape");
    await c.send("Emulation.clearDeviceMetricsOverride");
    await sleep(250);

    // A reply that is cut off, and the Continue button.
    await c.ev("(() => { const i = document.getElementById('input'); i.value = 'Please cutoff here'; i.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('sendBtn').click(); })()");
    await c.waitFor("document.querySelector('.cutoff-continue')", "the Continue button");
    check("a cut-off reply has a Continue button", true);
    await c.shot("05-cutoff");
    const before = chatRequests;
    await c.ev("document.querySelector('.cutoff-continue').click()");
    await c.waitFor("document.querySelectorAll('.msg.assistant').length === 4 && !document.querySelector('.msg.streaming') && !document.getElementById('stopBtn').offsetParent", "the continued reply");
    check("Continue sends a request and gets a reply", chatRequests === before + 1);

    // Delete a chat, and take it back.
    await c.ev("document.getElementById('newChatBtn').click()");
    await sleep(300);
    const convs = await c.ev("document.querySelectorAll('.conv-item').length");
    const firstTitle = await c.ev("[...document.querySelectorAll('.conv-item .conv-title')].map((x) => x.textContent)");
    await c.ev("(() => { const items = [...document.querySelectorAll('.conv-item')]; const item = items.find((x) => /smoke-test reply/i.test(x.textContent)) || items[items.length - 1]; item.querySelector('.conv-del').click(); })()");
    await c.waitFor("document.querySelector('.undo-toast.show')", "the undo toast");
    check("deleting a chat shows an Undo toast", true);
    await c.shot("06-undo");
    const during = await c.ev("document.querySelectorAll('.conv-item').length");
    await c.ev("[...document.querySelectorAll('.undo-toast button')].find((b) => /undo/i.test(b.textContent)).click()");
    await sleep(400);
    const after = await c.ev("document.querySelectorAll('.conv-item').length");
    check("Undo brings the chat back", during === convs - 1 && after === convs, { convs, during, after, firstTitle });

    // Settings: the shortcut and the connection.
    await c.ev("document.getElementById('settingsBtn').click()");
    await c.waitFor("!document.getElementById('settingsOverlay').classList.contains('hidden')", "Settings");
    await sleep(300);
    check("Settings has the shortcut section", await c.ev("!!document.getElementById('hotkeyInput') && !!document.getElementById('hotkeyClear')"));
    check("Settings has the Remote control section, off", await c.ev("!!document.getElementById('remoteOn') && document.getElementById('remoteOn').checked === false && !!document.getElementById('remotePair')"));
    await c.shot("07-settings");
    for (const width of [900, 720]) {
      await c.send("Emulation.setDeviceMetricsOverride", { width, height: 700, deviceScaleFactor: 1, mobile: false });
      await sleep(250);
      const o = await c.ev(OVERFLOW);
      check("Settings fits at " + width + " px", o.page <= 1 && o.bad.length === 0, o);
    }
    await c.send("Emulation.clearDeviceMetricsOverride");
    await c.ev("document.getElementById('settingsDone').click()");
    await sleep(200);

    // The export of the chat as a web page, built in the real page.
    const html = await c.ev("(() => { const conv = currentConv(); return HtmlExport.build(conv); })()").catch(() => null);
    check("the chat can be built as a web page", typeof html === "string" && /^<!doctype html>/i.test(html) && /Content-Security-Policy/.test(html), typeof html === "string" ? html.slice(0, 80) : html);

    // A PDF can be attached: the main process copies it and the page gets its path (IPC in the real app).
    const pdf = path.join(profile, "tiny.pdf");
    fs.writeFileSync(pdf, "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n");
    const imp = await c.ev("window.api.importFile({ path: " + JSON.stringify(pdf) + ", name: 'tiny.pdf' })");
    check("a PDF can be attached (the real main process copies it)", imp && imp.ok === true && /tiny\.pdf$/.test(imp.path || ""), imp);
    const bad = path.join(profile, "fake.pdf");
    fs.writeFileSync(bad, "MZ not a pdf");
    const imp2 = await c.ev("window.api.importFile({ path: " + JSON.stringify(bad) + ", name: 'fake.pdf' })");
    check("a file that is not a PDF is refused", imp2 && imp2.ok === false, imp2);

    // Text size: the keys are read in the main process; the page shows the effect.
    const z0 = await c.ev("window.devicePixelRatio");
    await c.ev("document.getElementById('input').focus()");
    await c.key("=", { ctrl: true, code: "Equal", vk: 187 });
    await sleep(400);
    const z1 = await c.ev("window.devicePixelRatio");
    if (z1 > z0) {
      check("Ctrl+plus makes the text larger", true);
      await c.key("0", { ctrl: true, code: "Digit0", vk: 48 });
      await sleep(400);
      check("Ctrl+0 puts the size back", (await c.ev("window.devicePixelRatio")) === z0);
    } else {
      info("(text size keys: not tested here - the protocol's key events do not pass through the main process's key hook; see test/main-extras.test.js)");
    }

    // Remote control: a phone, paired and driven over real HTTP against the real window. The tool card
    // is the one the window shows, and it is answered from the phone.
    const rp = remotePort;
    const off = await c.ev("window.api.remote.get()");
    const closedBefore = await rq(rp, "GET", "/");
    check("remote control is off until it is turned on, and nothing listens", off && off.enabled === false && closedBefore.status === 0 && closedBefore.error === "ECONNREFUSED", { off, closedBefore: closedBefore.error });
    const on = await c.ev("window.api.remote.set({ enabled: true, port: " + rp + " })");
    check("turning it on starts the server on this PC's loopback address only", !!on && on.enabled === true && on.running === true && !on.error && JSON.stringify(on.urls) === JSON.stringify(["http://127.0.0.1:" + rp + "/"]), on);
    const page = await rq(rp, "GET", "/");
    check("the phone page is served, with a strict content policy", page.status === 200 && /id="pairForm"/.test(page.text) && /default-src 'none'/.test(page.headers["content-security-policy"] || "") && page.headers["cache-control"] === "no-store", { status: page.status, csp: page.headers["content-security-policy"] });
    check("an unpaired browser is told it is not paired", /"paired":\s*false/.test((await rq(rp, "GET", "/api/session")).text));
    check("a request under another host name is refused (DNS rebinding)", (await rq(rp, "GET", "/", { host: "evil.example" })).status === 421);
    check("the live stream needs a key", (await rq(rp, "GET", "/api/events")).status === 401);
    const H = { "X-LLMChat": "1", Origin: "http://127.0.0.1:" + rp, "Content-Type": "application/json" };
    check("a post without the page's own header is refused", (await rq(rp, "POST", "/api/pair", { headers: { "Content-Type": "application/json" }, body: { code: "AAAAAAAA", name: "x" } })).status === 403);
    check("a post from another web site is refused", (await rq(rp, "POST", "/api/pair", { headers: Object.assign({}, H, { Origin: "http://evil.example" }), body: { code: "AAAAAAAA", name: "x" } })).status === 403);

    // Pair the first phone: it may allow tools, not commands.
    const pr = await c.ev("window.api.remote.pair({ tools: true, commands: false })");
    const code = pr && pr.pairing && pr.pairing.code;
    check("Pair a device makes a code", typeof code === "string" && code.replace(/[^A-Za-z0-9]/g, "").length === 8, pr);
    const paired = await rq(rp, "POST", "/api/pair", { headers: H, body: { code: String(code).toLowerCase(), name: "Smoke phone" } });
    const setCookie = (paired.headers["set-cookie"] || [])[0] || "";
    check("the code pairs the phone; its key is an HttpOnly, SameSite=Strict cookie", paired.status === 200 && /HttpOnly/i.test(setCookie) && /SameSite=Strict/i.test(setCookie), { status: paired.status, setCookie });
    const ck = setCookie.split(";")[0];
    check("the same code does not work a second time", (await rq(rp, "POST", "/api/pair", { headers: H, body: { code, name: "Again" } })).status === 403);
    const asPhone = (cookie) => (body) => rq(rp, "POST", "/api/cmd", { headers: Object.assign({ Cookie: cookie }, H), body });
    const cmd = asPhone(ck);

    const live = sseOpen(rp, ck);
    const first = await live.waitFor((e) => e.name === "view" && e.data && e.data.kind === "full", 10000);
    check("the phone's stream starts with the chats and the model", !!first && Array.isArray(first.data.chats) && first.data.chats.length >= 1 && first.data.status && first.data.status.model === "smoke-model" && first.data.status.connected === true, first && first.data && first.data.status);
    const hello = live.events.find((e) => e.name === "hello");
    check("and says what this device may do", !!hello && hello.data.device && hello.data.device.tools === true && hello.data.device.commands === false, hello && hello.data);

    // A message from the phone is written by the window, and both see the reply.
    const from = live.events.length;
    const sent = await cmd({ cmd: "send", text: "Please answer this message from the phone." });
    check("a message sent from the phone is accepted", sent.status === 200 && /"ok":\s*true/.test(sent.text), sent.text);
    await c.waitFor("[...document.querySelectorAll('.msg.user')].some((m) => /from the phone/.test(m.textContent)) && [...document.querySelectorAll('.msg.assistant')].some((m) => /reply for it/.test(m.textContent)) && !document.querySelector('.msg.streaming') && !document.getElementById('stopBtn').offsetParent", "the phone's message to be answered in the window");
    check("the window shows the phone's message and its reply", true);
    const reply = await live.waitFor((e) => e.name === "view" && JSON.stringify(e.data).includes("reply for it"), 10000, from);
    check("the phone sees the reply too", !!reply);
    const finished = await live.waitFor((e) => e.name === "view" && e.data && e.data.status && e.data.status.generating === false, 10000, live.events.indexOf(reply));
    check("and that the model has finished", !!finished);

    // A tool the model calls: the card is in the window and on the phone; Allow from the phone runs it.
    const fromTool = live.events.length;
    await cmd({ cmd: "send", text: "Please do a toolcall for the note." });
    const askEv = await live.waitFor((e) => e.name === "view" && e.data && e.data.ask && e.data.ask.callId, 15000, fromTool);
    const ask = askEv && askEv.data.ask;
    check("a tool the model calls shows up on the phone as a card", !!ask && ask.kind === "read" && /note\.txt/.test(JSON.stringify(ask)), ask);
    check("and is the card the window shows", await c.ev("!!document.querySelector('.fa-card-read')"));
    await sleep(900); // the window's own wait before a card can be answered
    const wrong = await cmd({ cmd: "answer", callId: "not-this-one", choice: "once" });
    check("an answer for a card that is not open is refused", wrong.status === 409, wrong.text);
    const allowed = await cmd({ cmd: "answer", callId: ask && ask.callId, choice: "once" });
    check("Allow from the phone is accepted", allowed.status === 200 && /"ok":\s*true/.test(allowed.text), allowed.text);
    const handled = await live.waitFor((e) => e.name === "view" && JSON.stringify(e.data).includes("smoke-note-seen"), 15000, fromTool);
    check("the tool ran and the model's answer reaches the phone", !!handled);
    await c.waitFor("!document.querySelector('.msg.streaming') && !document.querySelector('.fa-card') && !document.getElementById('stopBtn').offsetParent", "the tool turn to end");
    check("the card is gone from the window", true);
    check("the phone is told the card is closed", live.events.slice(fromTool).some((e) => e.name === "view" && e.data && e.data.ask === null));

    // A second phone, paired without the tools permission, cannot allow anything; the PC can.
    const pr2 = await c.ev("window.api.remote.pair({ tools: false, commands: false })");
    const paired2 = await rq(rp, "POST", "/api/pair", { headers: H, body: { code: pr2.pairing.code, name: "Chat-only phone" } });
    const ck2 = ((paired2.headers["set-cookie"] || [])[0] || "").split(";")[0];
    const cmd2 = asPhone(ck2);
    const live2 = sseOpen(rp, ck2);
    await live2.waitFor((e) => e.name === "view" && e.data && e.data.kind === "full", 10000);
    const from2 = live2.events.length;
    await cmd2({ cmd: "send", text: "Please do a toolcall again." });
    const ask2 = await live2.waitFor((e) => e.name === "view" && e.data && e.data.ask && e.data.ask.callId, 15000, from2);
    await sleep(900);
    const refused = await cmd2({ cmd: "answer", callId: ask2 && ask2.data.ask.callId, choice: "once" });
    check("a phone paired without the tools permission cannot allow a tool", refused.status === 403, refused.text);
    check("and the card is still open for the PC", await c.ev("!!document.querySelector('.fa-card-read')"));
    await c.ev("[...document.querySelectorAll('.fa-card-btns button')].find((b) => b.textContent.trim() === 'Deny').click()");
    await c.waitFor("!document.querySelector('.msg.streaming') && !document.querySelector('.fa-card') && !document.getElementById('stopBtn').offsetParent", "the denied tool turn to end");
    check("Deny on the PC closes it", true);

    // The devices are listed in Settings, and fit at the narrowest window.
    await c.ev("document.getElementById('settingsBtn').click()");
    await c.waitFor("!document.getElementById('settingsOverlay').classList.contains('hidden') && document.querySelectorAll('#remoteDevices .rc-device').length === 2", "the paired devices in Settings");
    check("Settings lists both paired phones", true);
    await c.ev("document.getElementById('remoteSection').scrollIntoView({ block: 'start' })");
    await sleep(200);
    await c.shot("08-remote-settings");
    await c.send("Emulation.setDeviceMetricsOverride", { width: 720, height: 700, deviceScaleFactor: 1, mobile: false });
    await sleep(250);
    const ro = await c.ev(OVERFLOW);
    check("Settings with remote control on fits at 720 px", ro.page <= 1 && ro.bad.length === 0, ro);
    await c.send("Emulation.clearDeviceMetricsOverride");
    await c.ev("document.getElementById('settingsDone').click()");
    await sleep(200);

    // Removing the devices ends their access at once; turning it off closes the port.
    await c.ev("window.api.remote.revokeAll()");
    const gone = await rq(rp, "GET", "/api/events", { headers: { Cookie: ck } });
    check("removing the devices ends their keys at once", gone.status === 401, gone.status);
    await sleep(500);
    check("and cuts their live streams", live.closed && live2.closed);
    live.close();
    live2.close();
    await c.ev("window.api.remote.set({ enabled: false })");
    const shut = await rq(rp, "GET", "/");
    check("turning it off closes the port", shut.status === 0 && shut.error === "ECONNREFUSED", shut.error);

    check("no script errors during the run", c.problems.length === 0, c.problems);
  } finally {
    if (c) c.close();
    await stop();
    await sleep(500);
    model.close();
    clearTimeout(watchdog);
    removeProfile();
  }
}

// Run directly (npm run smoke); a test that requires this file gets the helpers and nothing starts.
if (require.main === module) {
  main().then(() => {
    const failed = results.filter((r) => !r.ok);
    console.log("\n" + (results.length - failed.length) + " of " + results.length + " checks passed. Screenshots: " + outDir);
    process.exit(failed.length ? 1 : 0);
  }, (e) => {
    removeProfile();
    console.log("\nThe smoke test stopped: " + (e && e.stack || e));
    console.log("Screenshots so far: " + outDir);
    process.exit(1);
  });
}

module.exports = { primaryModifier, keyModifiers, findKey, startTimeoutMs, watchdogMs, resolveApp, launchPlan, killSteps };
