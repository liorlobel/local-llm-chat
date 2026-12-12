"use strict";
// The page side of the macOS port: shortcuts that name Command, the keys the application menu owns, the
// commands the Mac menu sends, the theme that follows the system, the shortcut box, Find Next, the fonts and
// scroll bars of styles.css, and the sentence the main process says about the computer.
//
// Every row that a Mac changes has its Windows twin here, written as the literal text or key result of the old
// page, so that the Windows and Linux pages are pinned too. platform.js is loaded into the page the way the
// page loads it (before every other script, with api.platform set); "no platform.js" is the page of every
// other test file.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { load } = require("./helpers/page");
const { makeEvent } = require("./helpers/fakedom");

const T = { timeout: 15000 };
const ROOT = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const PLATFORM_SRC = read("platform.js");
const CMD = String.fromCharCode(0x2318); // the Command key's symbol

// The page with platform.js loaded as index.html does: first, and with api.platform set before it runs.
// platform undefined = no platform.js at all (what every other test file loads). tweak(sandbox) runs before
// the first script, to change what the page is given (matchMedia, api.setTheme, an element with data-shortcut).
async function loadAs(platform, opts, tweak) {
  const real = vm.runInContext;
  let primed = false;
  vm.runInContext = function (code, sandbox, options) {
    if (!primed && sandbox && sandbox.api) {
      primed = true;
      if (tweak) tweak(sandbox);
      if (platform !== undefined) {
        sandbox.api.platform = platform;
        if (!(options && options.filename === "platform.js")) real.call(vm, PLATFORM_SRC, sandbox, { filename: "platform.js" });
      }
    }
    return real.call(vm, code, sandbox, options);
  };
  try { return await load(opts); } finally { vm.runInContext = real; }
}
// platform.js into a page that is already there, and the platform set afterwards: what the lazy reads must follow.
function installPlatform(h, name) {
  h.run(PLATFORM_SRC);
  h.run("window.Platform.set(" + JSON.stringify(name) + ")");
}

const chat = (id, extra) => Object.assign({ id, title: "Chat " + id, createdAt: id, model: "m1", messages: [{ role: "user", content: "hello " + id }, { role: "assistant", content: "hi there" }] }, extra);
const disk = (chats, more) => Object.assign({ disk: { conversations: JSON.stringify(chats), presets: "[]" } }, more);
const rows = (h) => h.doc.querySelectorAll(".conv-item");
const key = (target, k, extra) => { const ev = makeEvent("keydown", Object.assign({ key: k }, extra)); target.dispatchEvent(ev); return ev; };
async function openFirst(h) {
  rows(h)[0].click();
  await h.settle();
}
const searchbox = (h) => h.doc.querySelector(".searchbox");
const VARIANTS = [["no platform.js", undefined], ["win32", "win32"], ["linux", "linux"]];

/* ---------------- index.html ---------------- */

test("index.html loads platform.js first, and the scripts after it are the old ones in the old order", () => {
  const html = read("index.html");
  const srcs = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);
  assert.equal(srcs[0], "platform.js", "before everything that asks it");
  assert.equal(srcs.filter((s) => s === "platform.js").length, 1);
  const before = ["mathml.js", "diagram.js", "markdown.js", "dataio.js", "speed.js", "highlight.js", "renderer.js", "fileaccess.js", "remote-bridge.js", "contextmeter.js", "updates-ui.js",
    "launchers-ui.js", "indicator-ui.js", "hotkey-ui.js", "remote-ui.js", "data-ui.js", "sampling-ui.js", "projects-ui.js", "compare-ui.js", "findbar.js", "htmlexport.js", "settings-nav.js"];
  assert.deepEqual(srcs.filter((s) => before.includes(s)), before);
  for (const s of srcs) assert.ok(fs.existsSync(path.join(ROOT, s)), s + " is a file of the app");
});

/* ---------------- Windows and Linux: the keys and words are the old ones ---------------- */

for (const [label, platform] of VARIANTS) {
  test("Ctrl, and the Windows key, do what they did: search, new chat, export, and the hints that name them (" + label + ")", T, async () => {
    const h = await loadAs(platform, disk([chat(1)]));
    assert.equal(searchbox(h).placeholder, "Search chats (Ctrl+K)");
    assert.equal(h.doc.getElementById("attachBtn").title, "Attach images, Office files or PDFs - or press Ctrl+V, or drop files here");
    await openFirst(h);
    for (const mod of [{ ctrlKey: true }, { metaKey: true }]) {
      h.doc.getElementById("input").focus();
      assert.equal(key(h.doc, "k", mod).defaultPrevented, true);
      assert.equal(h.doc.activeElement, searchbox(h), "the search box has the cursor");
      const exported = h.log.exports.length;
      assert.equal(key(h.doc, "e", mod).defaultPrevented, true);
      await h.settle();
      assert.equal(h.log.exports.length, exported + 1, "the chat is offered for export");
      assert.equal(key(h.doc, "n", mod).defaultPrevented, true);
      await h.settle();
      assert.equal(h.conv(), null, "a new chat is open");
      await openFirst(h);
    }
    assert.equal(h.doc.documentElement.getAttribute("data-platform"), platform === undefined ? null : platform);
  });

  test("Ctrl+Enter, and the Windows key with Enter, save an edit; they only did so as keys of the page (" + label + ")", T, async () => {
    for (const mod of [{ ctrlKey: true }, { metaKey: true }]) {
      const h = await loadAs(platform, disk([chat(1)]));
      await openFirst(h);
      h.doc.querySelectorAll(".msg-actions")[0].querySelectorAll("button").find((b) => b.textContent === "Edit").click();
      await h.settle();
      const ta = h.doc.querySelectorAll(".edit-box textarea")[0];
      ta.value = "hello again";
      ta.dispatchEvent(makeEvent("keydown", Object.assign({ key: "Enter" }, mod)));
      await h.settle();
      assert.equal(h.log.startChat.length, 1, "the edited message was sent: " + JSON.stringify(mod));
    }
  });

  test("the menu's commands still run, once each, with nothing dropped as a repeat (" + label + ")", T, async () => {
    const h = await loadAs(platform, disk([chat(1)]));
    await openFirst(h);
    h.run("window.__finds = 0; window.FindBar.open = () => { window.__finds++; }");
    h.cbs.ui({ cmd: "find" });
    h.cbs.ui({ cmd: "find" });
    assert.equal(h.run("window.__finds"), 2, "two presses are two commands where the page, not the menu, has the keys");
    h.cbs.ui({ cmd: "search" });
    assert.equal(h.doc.activeElement, searchbox(h));
    h.cbs.ui({ cmd: "newChat" });
    assert.equal(h.conv(), null);
    h.cbs.ui({ cmd: "settings" });
    assert.equal(h.doc.getElementById("settingsOverlay").classList.contains("hidden"), false, "Settings is a command of every menu");
  });
}

/* ---------------- a Mac: Command is the key, and the menu has the page's four keys ---------------- */

test("a Mac names the keys it has: Command in the hints", T, async () => {
  const h = await loadAs("darwin", disk([chat(1)]));
  assert.equal(searchbox(h).placeholder, "Search chats (" + CMD + "K)");
  assert.equal(h.doc.getElementById("attachBtn").title, "Attach images, Office files or PDFs - or press " + CMD + "V, or drop files here");
  assert.equal(h.doc.documentElement.getAttribute("data-platform"), "darwin");
});

test("a label with data-shortcut is rewritten for a Mac by the page's start, and left alone elsewhere", T, async () => {
  const labelled = (sandbox) => {
    const span = sandbox.document.createElement("span");
    span.setAttribute("data-shortcut", "Ctrl+K");
    span.id = "hint";
    span.title = "Search (Ctrl+K)";
    span.appendChild(sandbox.document.createTextNode("Ctrl+K"));
    sandbox.document.body.appendChild(span);
  };
  const mac = await loadAs("darwin", {}, labelled);
  assert.equal(mac.doc.getElementById("hint").title, "Search (" + CMD + "K)");
  assert.equal(mac.doc.getElementById("hint").childNodes[0].data, CMD + "K");
  const win = await loadAs("win32", {}, labelled);
  assert.equal(win.doc.getElementById("hint").title, "Search (Ctrl+K)");
  assert.equal(win.doc.getElementById("hint").childNodes[0].data, "Ctrl+K");
});

test("on a Mac the page does not act on Cmd+K, Cmd+N and Cmd+E (the menu has them), nor on the Control keys", T, async () => {
  const h = await loadAs("darwin", disk([chat(1)]));
  await openFirst(h);
  const input = h.doc.getElementById("input");
  for (const mod of [{ metaKey: true }, { ctrlKey: true }]) {
    input.focus();
    for (const k of ["k", "n", "e"]) assert.equal(key(h.doc, k, mod).defaultPrevented, false, k + " " + JSON.stringify(mod) + " is left to the menu");
    await h.settle();
    assert.equal(h.doc.activeElement, input, "the search box did not take the cursor");
    assert.equal(h.log.exports.length, 0, "nothing was exported");
    assert.equal(h.conv().id, 1, "the chat is still open");
  }
});

test("on a Mac the menu's commands do what the keys do, and Cmd+Enter (not Control+Enter) saves an edit", T, async () => {
  const h = await loadAs("darwin", disk([chat(1)]));
  await openFirst(h);
  h.doc.getElementById("input").focus();
  h.cbs.ui({ cmd: "search" });
  assert.equal(h.doc.activeElement, searchbox(h));
  h.cbs.ui({ cmd: "export" });
  await h.settle();
  assert.equal(h.log.exports.length, 1);
  h.cbs.ui({ cmd: "prompt" });
  assert.equal(h.doc.activeElement, h.doc.getElementById("input"), "the Mac's name for focusing the message box");
  h.cbs.ui({ cmd: "newChat" });
  assert.equal(h.conv(), null);

  const g = await loadAs("darwin", disk([chat(1)]));
  await openFirst(g);
  g.doc.querySelectorAll(".msg-actions")[0].querySelectorAll("button").find((b) => b.textContent === "Edit").click();
  await g.settle();
  const ta = g.doc.querySelectorAll(".edit-box textarea")[0];
  ta.value = "hello again";
  ta.dispatchEvent(makeEvent("keydown", { key: "Enter", ctrlKey: true }));
  await g.settle();
  assert.equal(g.log.startChat.length, 0, "Control+Enter is not the key");
  assert.equal(g.doc.querySelectorAll(".edit-box").length, 1);
  ta.dispatchEvent(makeEvent("keydown", { key: "Enter", metaKey: true }));
  await g.settle();
  assert.equal(g.log.startChat.length, 1, "Command+Enter is");
});

test("on a Mac a command that comes twice within 300 ms (the menu and the page both heard the key) runs once; another command, or the same one later, runs", T, async () => {
  const h = await loadAs("darwin", disk([chat(1)]));
  await openFirst(h);
  h.run("window.__finds = 0; window.FindBar.open = () => { window.__finds++; }; var __t = 1000000000000; Date.now = () => __t;");
  h.cbs.ui({ cmd: "find" });
  h.run("__t += 100");
  h.cbs.ui({ cmd: "find" });
  assert.equal(h.run("window.__finds"), 1, "the repeat is dropped");
  h.cbs.ui({ cmd: "search" });
  assert.equal(h.doc.activeElement, searchbox(h), "a different command is not a repeat");
  h.cbs.ui({ cmd: "find" });
  assert.equal(h.run("window.__finds"), 2, "and the find after it is not a repeat of the find before the search");
  h.run("__t += 100");
  h.cbs.ui({ cmd: "find" });
  assert.equal(h.run("window.__finds"), 2, "100 ms after the last find: the same press");
  h.run("__t += 400");
  h.cbs.ui({ cmd: "find" });
  assert.equal(h.run("window.__finds"), 3, "400 ms later it is a new press");
});

test("the page follows the platform as it is when a key is pressed, not as it was when the page loaded", T, async () => {
  const h = await load(disk([chat(1)]));
  await openFirst(h);
  h.doc.getElementById("input").focus();
  assert.equal(key(h.doc, "k", { ctrlKey: true }).defaultPrevented, true, "no platform.js: the old page");
  installPlatform(h, "win32");
  h.doc.getElementById("input").focus();
  assert.equal(key(h.doc, "k", { ctrlKey: true }).defaultPrevented, true);
  installPlatform(h, "darwin");
  h.doc.getElementById("input").focus();
  assert.equal(key(h.doc, "k", { metaKey: true }).defaultPrevented, false, "now a Mac");
  assert.equal(h.doc.activeElement, h.doc.getElementById("input"));
  installPlatform(h, "linux");
  assert.equal(key(h.doc, "k", { metaKey: true }).defaultPrevented, true, "and a PC again");
});

/* ---------------- the commands only a Mac's menu sends ---------------- */

for (const [label, platform] of [["a Mac", "darwin"], ["no platform.js", undefined]]) {
  test("the commands Settings and Check for Updates open Settings; the second starts a check and shows the Updates section (" + label + ")", T, async () => {
    const h = await loadAs(platform, {});
    const overlay = h.doc.getElementById("settingsOverlay");
    h.run("var __t = 1000000000000; Date.now = () => __t;"); // on a Mac the same command twice within 300 ms is one press
    h.cbs.ui({ cmd: "settings" });
    assert.equal(overlay.classList.contains("hidden"), false);
    overlay.classList.add("hidden");
    h.run("__t += 1000");
    // updates-ui.js is not in this page: a section that looks like its one, and the call it offers
    h.run(
      "window.__shown = 0; window.__checks = 0;" +
      "const sec = document.createElement('div'); sec.className = 'upd-section';" +
      "const title = document.createElement('div'); title.className = 'upd-title'; title.textContent = 'Updates';" +
      "sec.appendChild(title); sec.scrollIntoView = () => { window.__shown++; };" +
      "document.getElementById('settingsCard').appendChild(sec);");
    h.cbs.ui({ cmd: "checkUpdates" });
    assert.equal(overlay.classList.contains("hidden"), false, "Settings is open");
    assert.equal(h.run("window.__shown"), 1, "scrolled to the Updates section");
    assert.equal(h.run("window.__checks"), 0, "no check where the page has no way to start one");
    overlay.classList.add("hidden");
    h.run("window.checkUpdatesNow = () => { window.__checks++; }; __t += 1000;");
    h.cbs.ui({ cmd: "checkUpdates" });
    assert.equal(h.run("window.__checks"), 1, "the check is started");
    assert.equal(h.run("window.__shown"), 2);
  });

  test("the command Models opens the Models menu once, and does nothing without one or with it open (" + label + ")", T, async () => {
    const without = await loadAs(platform, {});
    assert.doesNotThrow(() => without.cbs.ui({ cmd: "models" }), "no Models button on this page");
    const running = { pid: 77, image: "llama-server", health: "ready", models: ["qwen4.gguf"], id: "qwen4", name: "Qwen4-35B-A3B", ours: true };
    const status = { supported: true, launchers: [{ id: "qwen4", name: "Qwen4-35B-A3B" }], port: 8080, warnings: [], error: "", phase: "idle", id: "", message: "", running };
    const h = await loadAs(platform, { launchers: { status } });
    await h.settle();
    await h.sleep(20);
    const menu = h.doc.getElementById("loadMenu");
    assert.equal(menu.classList.contains("hidden"), true);
    h.cbs.ui({ cmd: "models" });
    await h.settle();
    await h.sleep(20);
    assert.equal(menu.classList.contains("hidden"), false, "the menu is open");
    h.run("var __t = 2000000000000; Date.now = () => __t;");
    h.run("__t += 1000");
    h.cbs.ui({ cmd: "models" });
    await h.settle();
    await h.sleep(20);
    assert.equal(menu.classList.contains("hidden"), false, "the command is not a toggle: it stays open");
  });
}

/* ---------------- the theme ---------------- */

// A page whose system appearance can be changed after it loaded, and whose api.setTheme is recorded.
function themeRig() {
  const rig = { light: false, listeners: [], told: [], reject: false };
  rig.tweak = (sandbox) => {
    sandbox.matchMedia = () => ({
      get matches() { return rig.light; },
      addEventListener: (type, fn) => { if (type === "change") rig.listeners.push(fn); },
    });
    sandbox.api.setTheme = (mode) => { rig.told.push(mode); return rig.reject ? Promise.reject(new Error("no")) : Promise.resolve({ ok: true }); };
  };
  rig.flip = (light) => { rig.light = light; rig.listeners.forEach((fn) => fn({ matches: light })); };
  return rig;
}
const theme = (h) => h.doc.documentElement.getAttribute("data-theme");
const stored = (h) => h.run('localStorage.getItem("llmchat.theme")');

test("a Mac with no choice made takes the system's theme, tells the main process 'system', remembers nothing, and follows the system when it changes", T, async () => {
  const rig = themeRig();
  const h = await loadAs("darwin", {}, rig.tweak);
  assert.equal(theme(h), "dark");
  assert.deepEqual(rig.told, ["system"]);
  assert.equal(stored(h), null, "no choice is stored for an automatic theme");
  rig.flip(true);
  assert.equal(theme(h), "light", "the system turned light");
  assert.equal(h.doc.getElementById("themeBtn").textContent, "Light");
  rig.flip(false);
  assert.equal(theme(h), "dark");
  assert.deepEqual(rig.told, ["system", "system", "system"]);
  assert.equal(stored(h), null);
});

test("a Mac that starts in a light system is light", T, async () => {
  const rig = themeRig();
  rig.light = true;
  const h = await loadAs("darwin", {}, rig.tweak);
  assert.equal(theme(h), "light");
  assert.deepEqual(rig.told, ["system"]);
});

test("the button on a Mac is a choice: it is stored, the main process is told that theme, and the system no longer changes the page", T, async () => {
  const rig = themeRig();
  const h = await loadAs("darwin", {}, rig.tweak);
  h.doc.getElementById("themeBtn").click();
  assert.equal(theme(h), "light", "dark to light");
  assert.equal(stored(h), "light");
  assert.deepEqual(rig.told, ["system", "light"]);
  rig.flip(false);
  assert.equal(theme(h), "light", "the system going dark does not undo a choice");
  h.doc.getElementById("themeBtn").click();
  assert.equal(theme(h), "dark");
  assert.deepEqual(rig.told, ["system", "light", "dark"]);
});

test("a Mac with a stored choice starts in it and tells the main process so", T, async () => {
  const rig = themeRig();
  rig.light = true;
  const h = await loadAs("darwin", { storage: { "llmchat.theme": "dark" } }, rig.tweak);
  assert.equal(theme(h), "dark", "the system is light, the choice was dark");
  assert.deepEqual(rig.told, ["dark"]);
  rig.flip(true);
  assert.equal(theme(h), "dark");
});

test("a main process that is too old to set the theme, or refuses, does not break the page", T, async () => {
  const rig = themeRig();
  rig.reject = true;
  const h = await loadAs("darwin", {}, rig.tweak);
  await h.settle();
  assert.equal(theme(h), "dark");
  const old = await loadAs("darwin", {});
  assert.equal(theme(old), "dark", "no api.setTheme");
  old.doc.getElementById("themeBtn").click();
  assert.equal(theme(old), "light");
});

for (const [label, platform] of VARIANTS) {
  test("Windows and Linux keep the theme as it was: stored at first start, never told to the main process, not following the system (" + label + ")", T, async () => {
    const rig = themeRig();
    rig.light = true;
    const h = await loadAs(platform, {}, rig.tweak);
    assert.equal(theme(h), "light");
    assert.equal(stored(h), "light", "the first start stores what the system said, as it always did");
    rig.flip(false);
    assert.equal(theme(h), "light", "and the system changing is nothing");
    h.doc.getElementById("themeBtn").click();
    assert.equal(theme(h), "dark");
    assert.equal(stored(h), "dark");
    assert.deepEqual(rig.told, [], "api.setTheme is a Mac's");
  });
}

/* ---------------- the sentence about the computer, from the main process ---------------- */

const toolsState = (extra) => Object.assign({ enabled: true, ask: true, roots: [{ path: "C:\\notes", exists: true, writable: false }] }, extra);
const systemOf = (h) => {
  const m = h.lastStart().messages.find((x) => x.role === "system");
  return m ? m.content : "";
};

test("the sentence the main process gives (tools:get systemNote) goes last in the system message, inside the tool note", T, async () => {
  const sentence = "This computer is a Mac (macOS 15). The home folder is /Users/me.";
  const h = await loadAs("darwin", { tools: toolsState({ systemNote: sentence }) });
  await h.send("hello");
  const sys = systemOf(h);
  const note = h.run("window.FileAccess.systemNote()");
  assert.ok(sys.endsWith(note + "\n" + sentence), "right behind the tool note, in its paragraph");
  const tail = sys.slice(sys.lastIndexOf("\n\n[Tools]\n") + 2);
  assert.equal(tail, note + "\n" + sentence, "so that the main process, which cuts the note off at that line, takes it too");
  assert.equal(sys.split(sentence).length, 2, "once");
});

test("without that sentence, or with something else in its place, the system message is the tool note alone, as before", T, async () => {
  for (const extra of [{}, { systemNote: "" }, { systemNote: 7 }, { systemNote: null }, { systemNote: "   " }]) {
    const h = await loadAs("darwin", { tools: toolsState(extra) });
    await h.send("hello");
    assert.equal(systemOf(h), "You are a helpful assistant.\n\n" + h.run("window.FileAccess.systemNote()"), JSON.stringify(extra));
  }
});

test("a tool note that already has the sentence is not given it twice", T, async () => {
  const sentence = "The home folder is /Users/me.";
  const h = await loadAs("darwin", { tools: toolsState({ systemNote: sentence }) });
  h.run("const real = window.FileAccess.systemNote; window.FileAccess.systemNote = () => real() + String.fromCharCode(10) + " + JSON.stringify(sentence));
  await h.send("hello");
  assert.equal(systemOf(h).split(sentence).length, 2);
});

test("a main process that cannot answer tools:get leaves the note as it is", T, async () => {
  const h = await loadAs("darwin", {});
  h.run("window.api.getFileAccess = () => Promise.reject(new Error('gone'))");
  await h.send("hello");
  assert.equal(systemOf(h), "You are a helpful assistant.\n\n" + h.run("window.FileAccess.systemNote()"));
});

/* ---------------- the speed warning is told the platform ---------------- */

for (const [label, platform, expected] of [["no platform.js", undefined, "none"], ["win32", "win32", "win32"], ["a Mac", "darwin", "darwin"]]) {
  test("Speed.slowdown gets the platform's name as its third argument (" + label + ")", T, async () => {
    const speed = (decode) => ({ decode, prefill: 900, n: 100, promptN: 2000, est: false, model: "m" });
    const messages = [
      { role: "user", content: "a" }, { role: "assistant", content: "x", speed: speed(50) },
      { role: "user", content: "b" }, { role: "assistant", content: "y", speed: speed(52) },
      { role: "user", content: "c" }, { role: "assistant", content: "z", speed: speed(10) },
    ];
    const h = await loadAs(platform, disk([chat(1, { messages })]));
    h.run("window.__args = []; const real = window.Speed.slowdown; window.Speed.slowdown = (a, b, c) => { window.__args.push(c === undefined ? 'none' : c); return real(a, b, c); };");
    await openFirst(h);
    const args = JSON.parse(h.run("JSON.stringify(window.__args)"));
    assert.ok(args.length >= 1 && args.every((a) => a === expected), JSON.stringify(args));
    assert.equal(h.doc.querySelectorAll(".speed-warn").length, 1, "the warning is drawn, whatever the platform");
  });
}

/* ---------------- the boxes that hold code ask a Mac not to correct them ---------------- */

test("on a Mac the message box, the system prompt boxes and the edit box turn autocorrect and autocapitalize off; elsewhere they are left as they were", T, async () => {
  const mac = await loadAs("darwin", disk([chat(1)]));
  const boxesOf = async (h) => {
    await openFirst(h);
    h.doc.querySelectorAll(".msg-actions")[0].querySelectorAll("button").find((b) => b.textContent === "Edit").click();
    await h.settle();
    h.doc.getElementById("promptBtn").click();
    await h.settle();
    return [h.doc.getElementById("input"), h.doc.getElementById("setSystem"), h.doc.getElementById("promptText"), h.doc.querySelectorAll(".edit-box textarea")[0]];
  };
  const onMac = await boxesOf(mac);
  assert.equal(onMac.length, 4);
  for (const box of onMac) {
    assert.ok(box, "the box is there");
    assert.equal(box.getAttribute("autocorrect"), "off");
    assert.equal(box.getAttribute("autocapitalize"), "off");
  }
  for (const [label, platform] of VARIANTS) {
    const h = await loadAs(platform, disk([chat(1)]));
    for (const box of await boxesOf(h)) {
      assert.ok(box, label);
      assert.equal(box.getAttribute("autocorrect"), null, label);
      assert.equal(box.getAttribute("autocapitalize"), null, label);
    }
  }
});

/* ---------------- Settings > Open the window from anywhere ---------------- */

const hk = (h, id) => h.doc.getElementById(id);
const hkNote = (h) => hk(h, "hotkeyNote").textContent;
// The fake DOM keeps the markup of innerHTML as a string and no text nodes of it: the first paragraph is read from the string.
const helpText = (h) => /<p class="upd-text">([^<]*)<\/p>/.exec(hk(h, "hotkeySection").innerHTML)[1];
const combo = (h, e) => { const ev = makeEvent("keydown", e); hk(h, "hotkeyInput").dispatchEvent(ev); return ev; };
const WIN_HELP = "A key combination that brings this window to the front from any program, also when it is hidden in the tray, and puts the cursor in the message box. It is off until you set one. Hold two of Ctrl, Alt and Shift (or the Windows key) and press one key. Ctrl+Alt is the AltGr key on many keyboards, so a combination with it takes away what AltGr types on that key (such as @, { or [) in every program; Ctrl+Alt+Space, or Ctrl+Shift with a key, does not.";

for (const [label, platform] of VARIANTS) {
  test("the shortcut box on Windows and Linux says what it said, shows Ctrl/Alt/Super, and takes the Windows key with one other key (" + label + ")", T, async () => {
    const h = await loadAs(platform, { hotkey: { accelerator: "Ctrl+Alt+K", registered: true } });
    assert.equal(helpText(h), WIN_HELP);
    assert.equal(hk(h, "hotkeyInput").value, "Ctrl+Alt+K");
    assert.match(hkNote(h), /^Press Ctrl\+Alt\+K in any program/);
    combo(h, { key: "7", code: "Digit7", metaKey: true });
    await h.settle();
    assert.deepEqual(h.log.hotkeySets, ["Super+7"]);
    assert.equal(hk(h, "hotkeyInput").value, "Super+7");
    combo(h, { key: "k", code: "KeyK" });
    assert.match(hkNote(h), /^Hold two of Ctrl, Alt and Shift \(or the Windows key\) as well/);
  });
}

test("on a Mac the shortcut box is worded and shown with Control, Option, Shift and Command, and stores what it always stored", T, async () => {
  const h = await loadAs("darwin", { hotkey: { accelerator: "Ctrl+Alt+K", registered: true } });
  const help = helpText(h);
  assert.match(help, /Control, Option, Shift and Command/);
  assert.match(help, /Command\+Space, Control\+Space, Command\+Tab, Command\+Q, Command\+H, Command\+W and Command\+M belong to macOS/);
  assert.doesNotMatch(help, /Windows|AltGr|tray|\bAlt\b|\bCtrl\b/);
  assert.equal(hk(h, "hotkeyInput").value, "Control+Option+K", "shown in a Mac's names");
  assert.match(hkNote(h), /^Press Control\+Option\+K in any program/);

  combo(h, { key: "k", code: "KeyK", ctrlKey: true, shiftKey: true });
  await h.settle();
  combo(h, { key: "l", code: "KeyL", metaKey: true, shiftKey: true });
  await h.settle();
  combo(h, { key: "j", code: "KeyJ", metaKey: true, altKey: true });
  await h.settle();
  combo(h, { key: "u", code: "KeyU", ctrlKey: true, altKey: true, shiftKey: true, metaKey: true });
  await h.settle();
  assert.deepEqual(h.log.hotkeySets, ["Ctrl+Shift+K", "Shift+Super+L", "Alt+Super+J", "Ctrl+Alt+Shift+Super+U"], "what is stored and sent is the form the main process takes");
  assert.equal(hk(h, "hotkeyInput").value, "Control+Option+Shift+Command+U");
  assert.match(hkNote(h), /^Press Control\+Option\+Shift\+Command\+U/);
});

test("on a Mac Command alone, Option alone, Shift with Option, and a single modifier are refused with a Mac's words; nothing is set", T, async () => {
  const h = await loadAs("darwin", { hotkey: { accelerator: "", registered: false } });
  const refused = [
    { key: "c", code: "KeyC", metaKey: true }, // Command+C would be taken from every program
    { key: "q", code: "KeyQ", metaKey: true },
    { key: "k", code: "KeyK", altKey: true }, // Option+K types a symbol
    { key: "k", code: "KeyK", altKey: true, shiftKey: true }, // two modifiers, neither Control nor Command
    { key: "k", code: "KeyK", ctrlKey: true },
    { key: "K", code: "KeyK", shiftKey: true },
    { key: "k", code: "KeyK" },
  ];
  for (const e of refused) {
    const ev = combo(h, e);
    await h.settle();
    assert.equal(ev.defaultPrevented, true, "the key is not typed or run anywhere");
    assert.match(hkNote(h), /^Hold two of Control, Option, Shift and Command as well, one of them Control or Command/, JSON.stringify(e));
  }
  assert.deepEqual(h.log.hotkeySets, [], "nothing was set");
  assert.equal(combo(h, { key: "Tab", code: "Tab" }).defaultPrevented, false, "Tab and Esc still leave the box");
  assert.equal(combo(h, { key: "Escape", code: "Escape" }).defaultPrevented, false);
  const lone = combo(h, { key: "Meta", code: "MetaLeft", metaKey: true });
  assert.equal(lone.defaultPrevented, true, "a modifier on its own waits");
  assert.deepEqual(h.log.hotkeySets, []);
});

test("on a Mac a refusal of the main process is shown with the shortcut in a Mac's names", T, async () => {
  const h = await loadAs("darwin", { hotkey: { accelerator: "Ctrl+Alt+K", registered: false, error: "Another program already uses that combination." } });
  assert.match(hkNote(h), /^Control\+Option\+K is not working: Another program already uses/);
});

/* ---------------- Find in chat ---------------- */

const bar = (h) => h.doc.getElementById("findBar");
const count = (h) => h.doc.getElementById("findCount").textContent;
async function finder(platform) {
  const h = await loadAs(platform, disk([chat(1, { messages: [
    { role: "user", content: "the cat sat" },
    { role: "user", content: "a dog barked" },
    { role: "user", content: "Cat two, and a CAT" },
    { role: "user", content: "no match here" },
  ] })]));
  await openFirst(h);
  return h;
}
async function typeIn(h, text) {
  const input = h.doc.getElementById("findInput");
  input.value = text;
  (input.listeners.input || []).forEach((fn) => fn({ target: input }));
  await h.settle();
}

test("on a Mac Cmd+F is the menu's: the page does not open the bar on it; the menu's find command does", T, async () => {
  const h = await finder("darwin");
  const ev = key(h.doc, "f", { metaKey: true });
  assert.equal(bar(h).classList.contains("hidden"), true);
  assert.equal(ev.defaultPrevented, false);
  key(h.doc, "f", { ctrlKey: true });
  assert.equal(bar(h).classList.contains("hidden"), true, "Control+F is not Find on a Mac");
  h.cbs.ui({ cmd: "find" });
  assert.equal(bar(h).classList.contains("hidden"), false);
  assert.equal(h.doc.activeElement, h.doc.getElementById("findInput"));
  const inBox = key(h.doc.getElementById("findInput"), "f", { metaKey: true });
  assert.equal(inBox.defaultPrevented, false, "in the box too the key is the menu's");
});

test("on a Mac Cmd+G is the next match, Shift+Cmd+G the one before, in the box and outside it; with the bar shut Cmd+G opens it", T, async () => {
  const h = await finder("darwin");
  const open = key(h.doc, "g", { metaKey: true });
  assert.equal(open.defaultPrevented, true);
  assert.equal(bar(h).classList.contains("hidden"), false, "Cmd+G with the bar shut opens it");
  await typeIn(h, "cat");
  assert.equal(count(h), "1 of 3");
  key(h.doc.getElementById("findInput"), "g", { metaKey: true });
  assert.equal(count(h), "2 of 3", "in the box, once");
  h.doc.getElementById("input").focus();
  key(h.doc, "g", { metaKey: true });
  assert.equal(count(h), "3 of 3", "outside it");
  key(h.doc, "G", { metaKey: true, shiftKey: true });
  assert.equal(count(h), "2 of 3", "Shift+Cmd+G goes back");
  key(h.doc.getElementById("findInput"), "g", { metaKey: true, shiftKey: true });
  assert.equal(count(h), "1 of 3");
  key(h.doc, "g", { ctrlKey: true });
  key(h.doc, "g", { metaKey: true, altKey: true });
  assert.equal(count(h), "1 of 3", "Control+G and Option+Cmd+G are not it");
});

test("on a Mac Cmd+G is left alone while Settings is open", T, async () => {
  const h = await finder("darwin");
  h.doc.getElementById("settingsBtn").click();
  await h.settle();
  const ev = key(h.doc, "g", { metaKey: true });
  assert.equal(ev.defaultPrevented, false);
  assert.equal(bar(h).classList.contains("hidden"), true);
});

for (const [label, platform] of VARIANTS) {
  test("off a Mac Ctrl+F and the Windows key with F still open the bar, Ctrl+F in the box selects it, and Cmd+G is nothing (" + label + ")", T, async () => {
    const h = await finder(platform);
    key(h.doc, "g", { metaKey: true });
    key(h.doc, "g", { ctrlKey: true });
    assert.equal(bar(h).classList.contains("hidden"), true, "G is not a key of the page's find");
    assert.equal(key(h.doc, "f", { ctrlKey: true }).defaultPrevented, true);
    assert.equal(bar(h).classList.contains("hidden"), false);
    await typeIn(h, "cat");
    const again = key(h.doc.getElementById("findInput"), "f", { metaKey: true });
    assert.equal(again.defaultPrevented, true, "in the box the key selects its text");
    assert.equal(count(h), "1 of 3");
    key(h.doc.getElementById("findInput"), "g", { metaKey: true });
    assert.equal(count(h), "1 of 3", "Cmd+G does not step");
    key(h.doc.getElementById("findInput"), "Escape");
    key(h.doc, "f", { metaKey: true });
    assert.equal(bar(h).classList.contains("hidden"), false, "the Windows key with F opened it again");
  });
}

/* ---------------- the chips of Settings ---------------- */

// settings-nav.js on stand-ins for the few elements it uses (as page-ui-modules.test.js does): sections is [[title, class]].
function chipsFor(sections) {
  function El(cls) {
    let text = "";
    const el = {
      className: cls || "", children: [], on: {}, top: 0, offsetHeight: 0,
      classList: {
        contains: (c) => el.className.split(/\s+/).includes(c),
        toggle: (c, on) => { const s = new Set(el.className.split(/\s+/).filter(Boolean)); if (on) s.add(c); else s.delete(c); el.className = [...s].join(" "); },
      },
      addEventListener(t, fn) { (el.on[t] = el.on[t] || []).push(fn); },
      setAttribute() {},
      appendChild(c) { el.children.push(c); return c; },
      getBoundingClientRect: () => ({ top: el.top }),
      scrollIntoView() {},
    };
    Object.defineProperty(el, "textContent", { get: () => text, set: (v) => { text = String(v); if (v === "") el.children = []; } });
    return el;
  }
  const card = El("");
  const head = El("set-head");
  card.querySelector = (sel) => (sel === ".set-head" ? head : null);
  const overlay = El("hidden");
  const byId = { settingsCard: card, settingsOverlay: overlay };
  for (const [title, cls] of sections) {
    const s = El(cls || "upd-section");
    const t = El("upd-title");
    t.textContent = title;
    s.querySelector = () => t;
    card.children.push(s);
  }
  let observed = null;
  class MO { constructor(cb) { observed = this; this.cb = cb; } observe() {} }
  vm.runInNewContext(read("settings-nav.js"), { document: { getElementById: (id) => byId[id] || null, createElement: () => El("") }, MutationObserver: MO });
  overlay.className = "";
  observed.cb();
  return head.children[0].children.map((c) => c.textContent);
}

test("settings-nav gives the Mac's name of the status icon section the same short chip as the Windows one, and no chip to a hidden section", () => {
  const mac = [["General"], ["Status icon in the menu bar"], ["Open the window from anywhere"], ["Model settings"], ["Remote control"], ["Updates"]];
  assert.deepEqual(chipsFor(mac), ["General", "Status icon", "Shortcut", "This model", "Remote", "Updates"]);
  const win = [["General"], ["Status icon in the system tray"], ["Open the window from anywhere"], ["Model settings"], ["Remote control"]];
  assert.deepEqual(chipsFor(win), ["General", "Status icon", "Shortcut", "This model", "Remote"]);
  assert.deepEqual(chipsFor([["General"], ["Start with Windows", "upd-section hidden"], ["Tools", "fa-section"]]), ["General", "Tools"], "a section that is hidden is not offered");
});

/* ---------------- styles.css ---------------- */

test("styles.css: two font stacks that keep Windows' fonts first and add a Mac's after them, used everywhere", () => {
  const css = read("styles.css");
  assert.match(css, /--mono: Consolas, "Cascadia Code", Menlo, SFMono-Regular, Monaco, monospace;/);
  assert.match(css, /--sans: "Segoe UI", -apple-system, BlinkMacSystemFont, system-ui, sans-serif;/);
  assert.match(css, /body \{ font-family: var\(--sans\);/);
  assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--mono:[^\n]*/, ""), /Consolas/, "no other stack names a Windows font");
  assert.ok((css.match(/font-family: var\(--mono\)/g) || []).length >= 6, "every code font is the one stack");
});

test("styles.css: the custom scroll bars are for every platform but a Mac, which keeps its own", () => {
  const css = read("styles.css").split(/\r?\n/);
  const lines = css.filter((l) => l.includes("::-webkit-scrollbar"));
  assert.equal(lines.length, 4, "thumb, track, bar and the thumb on hover");
  for (const l of lines) assert.ok(l.startsWith(':root:not([data-platform="darwin"]) ::-webkit-scrollbar'), l);
  assert.ok(lines.some((l) => l.includes("width: 10px") && l.includes("height: 10px")));
  assert.ok(lines.some((l) => l.includes("::-webkit-scrollbar-thumb:hover") && l.includes("var(--text-muted)")));
});

test("styles.css: a Mac gives the buttons it does not style the look of the others, and nothing else changes", () => {
  const css = read("styles.css");
  const at = css.indexOf(':root[data-platform="darwin"] .hk-row button');
  assert.ok(at > 0, "the block is there");
  const block = css.slice(at);
  assert.match(block, /-webkit-appearance: none; appearance: none;/);
  for (const where of [".hk-row button", ".rc-url button", ".rc-box button", ".rc-devices button"]) assert.ok(block.includes(':root[data-platform="darwin"] ' + where), where);
  // every rule from there on is under data-platform="darwin": the rest of the sheet is the same on every platform
  const rules = block.replace(/\/\*[\s\S]*?\*\//g, "").split("}").map((s) => s.trim()).filter(Boolean);
  for (const rule of rules) assert.ok(rule.split("{")[0].split(",").every((sel) => sel.trim().startsWith(':root[data-platform="darwin"]')), rule.slice(0, 80));
});

/* ---------------- review fixes: Settings already open, one tools:get off a Mac, Cmd+F in the find box ---------------- */

// The menu's Settings (Cmd+,) and Check for Updates are reachable over the open dialog on a Mac: they must not put the
// stored values back into the boxes the person has typed in (the fields are stored only when the dialog closes).
test("on a Mac the menu's Settings and Check for Updates keep what is typed in an open Settings dialog; shut, they open it", T, async () => {
  const h = await loadAs("darwin", {});
  const el = (id) => h.doc.getElementById(id);
  const overlay = el("settingsOverlay");
  h.run("window.__checks = 0; window.checkUpdatesNow = () => { window.__checks++; }; var __t = 1000000000000; Date.now = () => __t;");
  // shut: the command opens the dialog with the stored values
  assert.equal(overlay.classList.contains("hidden"), true);
  h.cbs.ui({ cmd: "settings" });
  assert.equal(overlay.classList.contains("hidden"), false, "Settings opened");
  assert.equal(el("setSystem").value, "You are a helpful assistant.");
  // open: what is typed stays
  el("setSystem").value = "My new system prompt, typed but not yet saved";
  el("setServerUrl").value = "http://127.0.0.1:9999";
  el("setTemp").value = "0.3";
  h.run("__t += 1000");
  h.cbs.ui({ cmd: "settings" });
  assert.equal(overlay.classList.contains("hidden"), false);
  assert.equal(el("setSystem").value, "My new system prompt, typed but not yet saved");
  assert.equal(el("setServerUrl").value, "http://127.0.0.1:9999");
  assert.equal(el("setTemp").value, "0.3");
  el("setSystem").value = "typed again";
  h.run("__t += 1000");
  h.cbs.ui({ cmd: "checkUpdates" });
  assert.equal(el("setSystem").value, "typed again", "Check for Updates over the open dialog");
  assert.equal(el("setServerUrl").value, "http://127.0.0.1:9999");
  assert.equal(h.run("window.__checks"), 1, "and it still starts the check");
  // shut again: Check for Updates opens it and starts the check
  el("settingsDone").click();
  assert.equal(overlay.classList.contains("hidden"), true);
  h.run("__t += 1000");
  h.cbs.ui({ cmd: "checkUpdates" });
  assert.equal(overlay.classList.contains("hidden"), false, "Check for Updates opens Settings");
  assert.equal(el("setSystem").value, "typed again", "what was stored when it closed");
  assert.equal(h.run("window.__checks"), 2);
});

// Off a Mac the page has no Settings or Check for Updates command, and the page is asked for the sentence about the
// computer by fileaccess.js alone, as it always was (renderer.js asks too on a Mac, where there is a sentence to say).
for (const [label, platform] of VARIANTS) {
  test("off a Mac the page makes one tools:get call at load, as it always did (" + label + ")", T, async () => {
    let calls = 0;
    const h = await loadAs(platform, {}, (sandbox) => {
      const real = sandbox.api.getFileAccess;
      sandbox.api.getFileAccess = (...a) => { calls++; return real(...a); };
    });
    await h.settle();
    assert.equal(calls, 1, "fileaccess.js asks once, and nothing else does");
  });
}

test("on a Mac Cmd+F in the find box (the menu's find command) selects the box again and leaves the current match where it is", T, async () => {
  const h = await finder("darwin");
  h.run("var __t = 1000000000000; Date.now = () => __t;"); // a clock the test moves: the same command within 300 ms is one press
  h.cbs.ui({ cmd: "find" });
  await typeIn(h, "cat");
  const input = h.doc.getElementById("findInput");
  input.dispatchEvent(makeEvent("keydown", { key: "Enter" }));
  input.dispatchEvent(makeEvent("keydown", { key: "Enter" }));
  assert.equal(count(h), "3 of 3");
  h.doc.getElementById("input").focus();
  h.run("__t += 1000");
  h.cbs.ui({ cmd: "find" });
  assert.equal(h.doc.activeElement, input, "the cursor is in the box again");
  assert.equal(count(h), "3 of 3", "the current match did not move");
  assert.equal(bar(h).classList.contains("hidden"), false);
  // a changed query (text selected in a message) is searched
  h.run("window.getSelection = () => 'dog'; __t += 1000");
  h.cbs.ui({ cmd: "find" });
  assert.equal(h.doc.getElementById("findInput").value, "dog");
  assert.equal(count(h), "1 of 1", "a new query is searched for");
});

test("on a Mac the find command in another chat than the one searched searches again", T, async () => {
  const h = await loadAs("darwin", disk([
    chat(1, { messages: [{ role: "user", content: "cat one" }, { role: "user", content: "cat two" }, { role: "user", content: "cat three" }] }),
    chat(2, { messages: [{ role: "user", content: "a cat" }, { role: "user", content: "another cat" }] }),
  ]));
  await openFirst(h);
  const first = h.conv().id;
  h.run("var __t = 1000000000000; Date.now = () => __t;");
  h.cbs.ui({ cmd: "find" });
  await typeIn(h, "cat");
  h.doc.getElementById("findInput").dispatchEvent(makeEvent("keydown", { key: "Enter" }));
  h.doc.getElementById("findInput").dispatchEvent(makeEvent("keydown", { key: "Enter" }));
  assert.equal(count(h), "3 of 3");
  rows(h)[1].click();
  await h.settle();
  assert.notEqual(h.conv().id, first, "another chat is open");
  h.run("__t += 1000");
  h.cbs.ui({ cmd: "find" });
  assert.equal(count(h), "1 of 2", "the matches of this chat, from the first");
});

test("off a Mac Ctrl+F outside the find box with the bar open still searches again from the start, as it always did", T, async () => {
  for (const [label, platform] of VARIANTS) {
    const h = await finder(platform);
    key(h.doc, "f", { ctrlKey: true });
    await typeIn(h, "cat");
    key(h.doc.getElementById("findInput"), "Enter");
    key(h.doc.getElementById("findInput"), "Enter");
    assert.equal(count(h), "3 of 3", label);
    h.doc.getElementById("input").focus();
    key(h.doc, "f", { ctrlKey: true });
    assert.equal(count(h), "1 of 3", label + ": the same key as ever");
  }
});
