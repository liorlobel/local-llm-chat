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
const outDir = path.resolve(argValue("--out") || fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-smoke-shots-")));
fs.mkdirSync(outDir, { recursive: true });
let profile = ""; // the throwaway profile folder, made in main() and removed there when it ends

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
        const last = ((parsed.messages || []).slice(-1)[0] || {}).content;
        const text = typeof last === "string" ? last : JSON.stringify(last);
        const cut = /cut ?off/i.test(text);
        const long = /longpara/i.test(text); // one very tall paragraph, with a word at its very end
        if (parsed.stream === false) return json(200, { choices: [{ message: { role: "assistant", content: "A title" }, finish_reason: "stop" }] });
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const send = (o) => res.write("data: " + JSON.stringify(o) + "\n\n");
        for (const piece of cut ? ["This reply stops in the mid"] : long ? ["Start. " + "lorem ipsum dolor sit amet ".repeat(400) + "needle-at-the-bottom of one paragraph."] : REPLY) { send({ choices: [{ index: 0, delta: { content: piece } }] }); await sleep(15); }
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
    const base = { key: k, code, modifiers: opt.ctrl ? 2 : 0, windowsVirtualKeyCode: opt.vk || (k.length === 1 ? k.toUpperCase().charCodeAt(0) : 0) };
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
  if (!keep && profile) { try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* the system cleans its temp folder */ } }
}

async function main() {
  const electron = require("electron"); // the path of the binary, when required from Node
  profile = fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-smoke-profile-"));
  const debugPort = await freePort();
  const modelPort = await freePort();
  const model = await fakeServer(modelPort);
  const env = Object.assign({}, process.env, { LLMCHAT_USER_DATA: profile, LLMCHAT_NO_GPU: "1" });
  delete env.ELECTRON_RUN_AS_NODE;
  const app = spawn(electron, [root, "--remote-debugging-port=" + debugPort], { env, stdio: ["ignore", "ignore", "pipe"], windowsHide: false });
  let stderr = "";
  app.stderr.on("data", (c) => { stderr += c; });
  let exited = false;
  app.on("exit", () => { exited = true; });
  const stop = () => {
    if (exited || !app.pid) return;
    // Only the process this run started (and what it started), by its id.
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
    else { try { process.kill(app.pid, "SIGKILL"); } catch (e) { /* already gone */ } }
  };
  let c = null;
  // A run that is stuck for good (a window that never answers) is ended, with the app it started.
  const watchdog = setTimeout(() => { console.log("\nThe smoke test took longer than four minutes and was stopped. Screenshots so far: " + outDir); stop(); removeProfile(); process.exit(1); }, 240000);
  try {
    // The window's page, once DevTools lists it.
    let target = null;
    for (let i = 0; i < 150 && !target; i++) {
      await sleep(200);
      if (exited) throw new Error("the app ended before its window opened:\n" + stderr.slice(-800));
      try {
        const list = await (await fetch("http://127.0.0.1:" + debugPort + "/json")).json();
        target = list.find((t) => t.type === "page" && /index\.html/.test(t.url)) || null;
      } catch (e) { /* not up yet */ }
    }
    if (!target) throw new Error("the window did not open in 30 s");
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

    // The scripts are all there.
    const missing = await c.ev("['FindBar','HtmlExport','Compare','HotkeyUI'].filter((n) => typeof window[n] === 'undefined')");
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
    await c.key("f", { ctrl: true });
    await c.waitFor("document.getElementById('findBar') && !document.getElementById('findBar').classList.contains('hidden')", "the find bar");
    check("Ctrl+F opens the find bar", true);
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
    await c.key("f", { ctrl: true });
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

    check("no script errors during the run", c.problems.length === 0, c.problems);
  } finally {
    if (c) c.close();
    stop();
    await sleep(500);
    model.close();
    clearTimeout(watchdog);
    removeProfile();
  }
}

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
