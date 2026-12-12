"use strict";
// What a person reads about remote control on a Mac: Settings > Remote control (remote-ui.js), the refusals a phone is
// given by this window (remote-bridge.js), and the phone page itself (phone.js, phone.html: "Mac" where the app runs on
// a Mac, and an iPad that says it is one). The page of the app gets platform.js, which the test page does not load by
// itself, so each test that needs it loads it and sets the platform; one that does not is the page as it was.
//
// The old words are pinned with literal text: with no state.platform and no Platform, nothing says Mac anywhere.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { load } = require("./helpers/page");
const { loadPhone } = require("./helpers/phone-page");

const T = { timeout: 20000 };
const PLATFORM_SRC = fs.readFileSync(path.join(__dirname, "..", "platform.js"), "utf8");
const TAILSCALE_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
const FIREWALL = "macOS may ask whether Local LLM Chat may accept incoming connections: choose Allow. If you chose Don't Allow before, open System Settings > Network > Firewall > Options and allow it there.";

const state = (o) => Object.assign({ enabled: true, reach: "local", port: 8731, running: true, urls: ["http://127.0.0.1:8731/"], error: "", tailnet: [], pairing: null, devices: [], clients: 0, up: true }, o);
const rc = (h, id) => h.doc.getElementById(id);
const hostWords = (h) => rc(h, "remoteSection").querySelectorAll(".rc-host").map((e) => e.textContent);
const localOption = (h) => rc(h, "remoteSection").querySelector('option[value="local"]');
const push = async (h, s) => { h.cbs.remoteState(s); await h.settle(); };
// The page with platform.js loaded and the platform given, as the page of the app has it.
async function withPlatform(name, remoteState) {
  const h = await load({ remote: { state: state(remoteState) } });
  h.run(PLATFORM_SRC);
  if (name) h.run("Platform.set(" + JSON.stringify(name) + ")");
  return h;
}
const strip = (html) => html.replace(/<[^>]*>/g, "");

// ---------------- Settings: a PC, as it always was ----------------

test("with no state.platform and no Platform the section says exactly what it always said, and the words are never rewritten", T, async () => {
  const h = await load({ remote: { state: state({ reach: "private" }) } });
  const text = strip(rc(h, "remoteSection").innerHTML);
  assert.ok(text.includes("The chats and the tools stay on this PC; the phone is a second screen for this window, so this window and the model must be running. It is off until you turn it on, and it reaches only this PC, or your private network (Tailscale) if you choose that. It is never open to the internet."), text);
  assert.ok(text.includes("This PC only (or behind tailscale serve)My private network (Tailscale)"));
  assert.ok(text.includes("and may also allow commands to run on this PC"));
  assert.equal(rc(h, "remoteNote").textContent, "No Tailscale address (100.x.x.x) was found on this PC. Install Tailscale here and on the phone and sign in to both; the address appears here when it is up. Until then only this PC can reach it.");
  assert.deepEqual(hostWords(h), ["", "", ""], "the three words in the markup were not touched");
  assert.equal(localOption(h).textContent, "", "nor the option");
});

test("a Windows or Linux state, and a Platform that says win32, are a PC too (a state without a platform is what they send)", T, async () => {
  const h = await withPlatform("win32", { reach: "private", platform: "linux" });
  assert.deepEqual(hostWords(h), ["", "", ""]);
  assert.match(rc(h, "remoteNote").textContent, /on this PC\./);
  const a = await withPlatform("darwin", { platform: "linux" });
  assert.deepEqual(hostWords(a), ["", "", ""], "the state says which computer it is about, and it says Linux");
});

test("a pairing for a device that is chat only says where tool calls are answered, with the old word", T, async () => {
  const h = await load({ remote: { state: state({ pairing: { code: "ABCD-EFGH", expires: Date.now() + 300000, tools: false, commands: false } }) } });
  assert.match(rc(h, "remotePairBox").textContent, /chat only \(tool calls are answered on this PC\)\./);
});

// ---------------- Settings: a Mac ----------------

test("a Mac's state (platform: darwin) names the Mac in the text, the option and the label", T, async () => {
  const h = await load({ remote: { state: state({ platform: "darwin", warnings: [] }) } });
  assert.deepEqual(hostWords(h), ["Mac", "Mac", "Mac"]);
  assert.equal(localOption(h).textContent, "This Mac only (or behind tailscale serve)");
});

test("platform.js saying Mac is enough when the state has no platform, and the words follow a platform that is set later", T, async () => {
  const h = await withPlatform("darwin");
  await push(h, state({ port: 8731 }));
  assert.deepEqual(hostWords(h), ["Mac", "Mac", "Mac"]);
  h.run('Platform.set("win32")');
  await push(h, state({ port: 8732 }));
  assert.deepEqual(hostWords(h), ["PC", "PC", "PC"], "and back");
  assert.equal(localOption(h).textContent, "This PC only (or behind tailscale serve)");
});

test("a Mac with no Tailscale address is told so in its own words, with the command that puts this page behind Tailscale", T, async () => {
  const h = await load({ remote: { state: state({ platform: "darwin", warnings: [], reach: "private", port: 8731 }) } });
  assert.equal(rc(h, "remoteNote").textContent,
    "No Tailscale address (100.x.x.x) was found on this Mac. Install Tailscale here and on the phone and sign in to both; the address appears here when it is up. Until then only this Mac can reach it." +
    " Or choose This Mac only above and run " + TAILSCALE_CLI + " serve --bg 8731 in Terminal.");
  // The firewall question is for when it is listening on the private network: here nothing is.
  assert.equal(rc(h, "remoteNote").textContent.includes("Don't Allow"), false);
});

test("a Mac that listens on its Tailscale address is told about the firewall question; on the local reach, and on a PC, it is not", T, async () => {
  const priv = { reach: "private", tailnet: ["100.101.102.103"], urls: ["http://127.0.0.1:8731/", "http://100.101.102.103:8731/"], clients: 2 };
  const mac = await load({ remote: { state: state(Object.assign({ platform: "darwin", warnings: [] }, priv)) } });
  assert.equal(rc(mac, "remoteNote").textContent, "2 pages are open. " + FIREWALL);
  const local = await load({ remote: { state: state({ platform: "darwin", warnings: [] }) } });
  assert.equal(rc(local, "remoteNote").textContent, "", "nothing to say on the local reach");
  const win = await load({ remote: { state: state(priv) } });
  assert.equal(rc(win, "remoteNote").textContent, "2 pages are open. ");
  const starting = await load({ remote: { state: state({ platform: "darwin", warnings: [], reach: "private", running: false, urls: [] }) } });
  assert.equal(rc(starting, "remoteNote").textContent, "Starting...");
});

test("what the main process warns about is shown after the note, and an error is shown alone", T, async () => {
  const warn = "Could not listen on 100.101.102.103:8731 (EADDRNOTAVAIL). It is tried again every 20 seconds.";
  const h = await load({ remote: { state: state({ platform: "darwin", warnings: [warn], clients: 1 }) } });
  assert.equal(rc(h, "remoteNote").textContent, "1 page is open. " + warn);
  await push(h, state({ platform: "darwin", warnings: [warn, 7, "", "Second warning."], clients: 0, up: false }));
  assert.equal(rc(h, "remoteNote").textContent, "The app window is not ready yet. " + warn + " Second warning.", "only the words, in order");
  await push(h, state({ platform: "darwin", warnings: [warn], running: false, error: "Port 8731 is in use by another program (node, pid 7). Choose another port.", urls: [] }));
  assert.equal(rc(h, "remoteNote").textContent, "Port 8731 is in use by another program (node, pid 7). Choose another port.", "no warning is added to an error");
  await push(h, state({ platform: "darwin", warnings: "not a list" }));
  assert.equal(rc(h, "remoteNote").textContent, "");
  await push(h, state({ platform: "darwin" }));
  assert.equal(rc(h, "remoteNote").textContent, "", "a state without warnings is fine");
});

test("a pairing on a Mac says where tool calls are answered with the Mac's name", T, async () => {
  const h = await load({ remote: { state: state({ platform: "darwin", warnings: [], pairing: { code: "ABCD-EFGH", expires: Date.now() + 300000, tools: false, commands: false } }) } });
  assert.match(rc(h, "remotePairBox").textContent, /chat only \(tool calls are answered on this Mac\)\./);
  const dev = { id: "d1", name: "iPad Safari", online: true, createdAt: 1, lastSeen: 2, tools: false, commands: false };
  await push(h, state({ platform: "darwin", warnings: [], pairing: null, devices: [dev] }));
  assert.match(rc(h, "remoteDevices").textContent, /chat only \(tool calls are answered on this Mac\)\./);
});

// ---------------- what the window refuses a phone ----------------

async function editBoxRefusal(h) {
  const box = h.doc.createElement("div");
  box.className = "edit-box";
  h.doc.body.appendChild(box);
  h.cbs.remoteCommand({ id: 1, cmd: "new" });
  await h.settle();
  return h.log.remoteReplies.find((r) => r.id === 1);
}

test("a refusal says PC where nothing says otherwise, and Mac when the page's platform is a Mac", T, async () => {
  const pc = await load({ remote: { state: state() } });
  const r1 = await editBoxRefusal(pc);
  assert.deepEqual(r1, { id: 1, ok: false, error: "A message is being edited on the PC. Finish or cancel that there first." });

  const win = await withPlatform("win32");
  assert.equal((await editBoxRefusal(win)).error, "A message is being edited on the PC. Finish or cancel that there first.");

  const mac = await withPlatform("darwin");
  assert.equal((await editBoxRefusal(mac)).error, "A message is being edited on the Mac. Finish or cancel that there first.");
});

test("every refusal that names the computer follows the platform when it changes (it is read when the message is made)", T, async () => {
  const h = await withPlatform("win32");
  h.doc.getElementById("settingsOverlay").classList.remove("hidden");
  const ask = async (id) => { h.cbs.remoteCommand({ id, cmd: "select", chat: 1 }); await h.settle(); return h.log.remoteReplies.find((r) => r.id === id).error; };
  assert.equal(await ask(1), "Settings or the Prompt window is open on the PC. Close it there first.");
  h.run('Platform.set("darwin")');
  assert.equal(await ask(2), "Settings or the Prompt window is open on the Mac. Close it there first.");
  h.run('Platform.set("win32")');
  assert.equal(await ask(3), "Settings or the Prompt window is open on the PC. Close it there first.");
});

test("the refusal of a card that only this computer may answer names the computer too (it is made by the tools, not by the bridge)", T, async () => {
  const ask = async (h, id) => {
    h.run("window.FileAccess.answerAsk = () => ({ ok: false, error: \"This one was asked by a device that may not allow it. Answer it on the PC.\" })");
    h.cbs.remoteCommand({ id, cmd: "answer", callId: "c1", choice: "once", kind: "read" });
    await h.settle();
    return h.log.remoteReplies.find((r) => r.id === id).error;
  };
  const was = "This one was asked by a device that may not allow it. Answer it on the PC.";
  assert.equal(await ask(await load({ remote: { state: state() } }), 1), was, "no platform.js: the old words");
  assert.equal(await ask(await withPlatform("win32"), 2), was);
  assert.equal(await ask(await withPlatform("darwin"), 3), was.replace("PC", "Mac"));
});

test("a refusal that does not name the computer is the same on a Mac", T, async () => {
  const h = await withPlatform("darwin");
  h.cbs.remoteCommand({ id: 5, cmd: "stop" });
  await h.settle();
  assert.deepEqual(h.log.remoteReplies.find((r) => r.id === 5), { id: 5, ok: false, error: "Nothing is being written." });
});

// ---------------- the phone page ----------------

const DEV = { name: "iPad Safari", tools: true, commands: false };
const session = (extra) => () => ({ status: 200, body: Object.assign({ app: "Local LLM Chat", version: "x", paired: false, up: true, device: null }, extra) });
const OK = () => ({ status: 200, body: { ok: true } });
const view = (o) => Object.assign({
  kind: "full", rev: 1,
  status: { connected: true, server: "127.0.0.1:8080", model: "m1", generating: false },
  chats: [{ id: 1, title: "Chat one", n: 2 }],
  current: 1,
  chat: { id: 1, title: "Chat one", model: "m1", first: 0, total: 1, messages: [{ i: 0, role: "assistant", model: "m1", text: "a long reply", cut: 5000 }] },
  ask: null,
}, o);
const MAC_WARNING = "macOS may ask for permission on the Mac itself: it can show a window there that this phone cannot answer.";
const ASK = { callId: "c1", kind: "read", tool: "read_file", question: "Allow the model to read this file?", rows: [["File", "/Users/me/Documents/a.txt"]], blocks: [], warnings: [MAC_WARNING, "The result goes to another computer."], args: "path: /Users/me/Documents/a.txt", askedAt: 1 };

async function openPhone(sessionExtra, helloExtra, v, userAgent) {
  const h = loadPhone({ userAgent, routes: { "GET /api/session": session(Object.assign({ paired: true, device: DEV }, sessionExtra)), "POST /api/cmd": OK } });
  await h.settle();
  const es = h.es();
  es.onopen();
  es.emit("hello", Object.assign({ up: true, version: "x", device: DEV }, helloExtra));
  if (v !== null) es.emit("view", v || view());
  await h.settle();
  return { h, es };
}

test("a phone that is told the app runs on a Mac says Mac in the pairing sentence, before it is paired", T, async () => {
  const h = loadPhone({ routes: { "GET /api/session": session({ host: "Mac" }) } });
  await h.settle();
  assert.equal(h.$("pairView").hidden, false);
  assert.equal(h.$("hostWord1").textContent, "Mac");
  assert.equal(h.$("hostWord2").textContent, "Mac");
  const plain = loadPhone({ routes: { "GET /api/session": session({}) } });
  await plain.settle();
  // (The test page has no text in these spans, as the served page has PC: what matters is that nothing was written into them.)
  assert.equal(plain.$("hostWord1").textContent, "", "a page that was never told is left as it is served, which says PC");
  assert.equal(plain.$("hostWord2").textContent, "");
});

test("the pairing page that cannot reach the app says PC until the app has said what it is (and the Mac once it has)", T, async () => {
  const h = loadPhone({ routes: {} });
  await h.settle();
  assert.equal(h.$("pairErr").textContent, "Cannot reach the app. Is the PC on, and is remote control on?");
  const mac = loadPhone({ routes: { "GET /api/session": session({ host: "Mac" }), "POST /api/pair": () => { throw new Error("offline"); } } });
  await mac.settle();
  mac.$("pairCode").value = "AAAA-AAAA";
  await mac.submit("pairForm");
  assert.equal(mac.$("pairErr").textContent, "Cannot reach the app. Is the Mac on, and is remote control on?");
});

test("a paired phone shows the Mac in the banner, and what the hello says replaces what the session said", T, async () => {
  const h = loadPhone({ routes: { "GET /api/session": session({ paired: true, device: DEV, host: "Mac" }), "POST /api/cmd": OK } });
  await h.settle();
  assert.equal(h.$("banner").textContent, "Connecting to the Mac...");
  const es = h.es();
  es.onopen();
  es.emit("hello", { up: false, version: "x", device: DEV, host: "Mac" });
  assert.equal(h.$("banner").textContent, "The app window is closed on the Mac. Open it there.");
  es.emit("hello", { up: true, version: "x", device: DEV, host: "Mac" });
  es.emit("view", view({ status: { connected: false } }));
  await h.settle();
  assert.equal(h.$("banner").textContent, "No model is connected on the Mac.");
  es.emit("hello", { up: true, version: "x", device: DEV, host: "PC" });
  assert.equal(h.$("banner").textContent, "No model is connected on the PC.", "an app that says PC is a PC");
});

test("a phone that is never told the host says PC everywhere, and a host it does not know is not used", T, async () => {
  for (const host of [undefined, "<b>Mac</b>", "mac", 5, null, {}]) {
    const { h } = await openPhone({ host }, { host }, view({ status: { connected: false } }));
    assert.equal(h.$("banner").textContent, "No model is connected on the PC.", JSON.stringify(host));
    assert.equal(h.$("hostWord1").textContent, "", "nothing was written into the sentence");
  }
});

test("the notes in a chat and on a card that name the computer say Mac, and a card's own warnings reach the phone as they were sent", T, async () => {
  const { h } = await openPhone({ host: "Mac" }, { host: "Mac" }, view({ ask: Object.assign({}, ASK, { pcOnly: true }) }));
  assert.match(h.msgs()[0].textContent, /is on the Mac\./);
  const box = h.$("ask");
  const warns = box.querySelectorAll(".warn").map((e) => e.textContent);
  assert.deepEqual(warns, [MAC_WARNING, "The result goes to another computer."], "the permission sentence is not changed, shortened or dropped");
  assert.ok(box.textContent.includes("only the Mac can answer this one."), box.textContent);
  assert.equal(box.textContent.includes("PC"), false);
});

test("a card that this device may not answer says Answer on the Mac", T, async () => {
  const { h } = await openPhone({ host: "Mac" }, { host: "Mac" }, view({ ask: Object.assign({}, ASK, { kind: "shell" }) }));
  assert.ok(h.$("ask").textContent.includes("This device may not run commands. Answer on the Mac, or pair this device again with that allowed."), h.$("ask").textContent);
});

test("a card without warnings, on a PC, is as it was (the words are PC)", T, async () => {
  const { h } = await openPhone({}, {}, view({ ask: Object.assign({}, ASK, { warnings: [], pcOnly: true }) }));
  assert.equal(h.$("ask").querySelectorAll(".warn").length, 0);
  assert.ok(h.$("ask").textContent.includes("only the PC can answer this one."));
  assert.match(h.msgs()[0].textContent, /is on the PC\./);
});

test("a command that cannot reach the app says Mac in the toast", T, async () => {
  const h = loadPhone({ routes: { "GET /api/session": session({ paired: true, device: DEV, host: "Mac" }), "POST /api/cmd": () => { throw new Error("offline"); } } });
  await h.settle();
  const es = h.es();
  es.onopen();
  es.emit("hello", { up: true, version: "x", device: DEV, host: "Mac" });
  es.emit("view", view());
  await h.settle();
  h.$("input").value = "hello";
  await h.submit("composer");
  assert.equal(h.$("toast").textContent, "There is no connection to the Mac.");
});

// ---------------- an iPad is named an iPad ----------------

const MAC_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
const pairedName = async (ua, touchPoints) => {
  const h = loadPhone({ userAgent: ua, routes: { "GET /api/session": session({}), "POST /api/pair": () => ({ status: 200, body: { ok: true, device: DEV } }) } });
  if (touchPoints !== undefined) h.sandbox.navigator.maxTouchPoints = touchPoints;
  await h.settle();
  h.$("pairCode").value = "AAAA-AAAA";
  await h.submit("pairForm");
  return h.log.fetch.find((f) => f.key === "POST /api/pair").body.name;
};

test("an iPad that says it is a Mac (it has a touch screen) is named an iPad; a Mac is not, and the other names are as before", T, async () => {
  assert.equal(await pairedName(MAC_UA, 5), "iPad Safari");
  assert.equal(await pairedName(MAC_UA, 2), "iPad Safari");
  assert.equal(await pairedName(MAC_UA, 1), "Mac Safari", "one touch point is not a tablet");
  assert.equal(await pairedName(MAC_UA, 0), "Mac Safari");
  assert.equal(await pairedName(MAC_UA, undefined), "Mac Safari", "a browser that does not say has none");
  assert.equal(await pairedName("Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1", 5), "iPhone/iPad Safari");
  assert.equal(await pairedName("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36", 5), "Android Chrome");
  assert.equal(await pairedName("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0 Safari/537.36", 10), "iPad Chrome");
});

// ---------------- the markup ----------------

test("phone.html: the two words that name the computer are in spans of their own, and the sentence reads as it did", T, () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "phone.html"), "utf8");
  assert.ok(html.includes('<span id="hostWord1">PC</span>') && html.includes('<span id="hostWord2">PC</span>'));
  const para = /<p>This is the remote control[^]*?<\/p>/.exec(html)[0];
  assert.equal(strip(para).replace(/&gt;/g, ">"), "This is the remote control of the app on your PC. On the PC, open Settings > Remote control, press Pair a device, and type the code it shows.");
});
