"use strict";
// The phone page (phone.html, phone.js): pairing, the live view, the approval card, what it sends.
// The server (remote.js) is played by the test: fetch answers come from the routes a test gives, and
// the events of /api/events are fired by hand (helpers/phone-page.js).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { loadPhone, makeEvent } = require("./helpers/phone-page");

const T = { timeout: 15000 };
const DEV = { name: "Pixel Chrome", tools: true, commands: false };
const OK = () => ({ status: 200, body: { ok: true } });
const session = (paired, dev, up) => () => ({ status: 200, body: { app: "Local LLM Chat", version: "x", paired, up: up !== false, device: paired ? dev || DEV : null } });
const MSGS = [{ i: 0, role: "user", text: "hi" }, { i: 1, role: "assistant", text: "**bold** reply", model: "m1" }];
const view = (o) => Object.assign({
  kind: "full", rev: 1,
  status: { connected: true, server: "127.0.0.1:8080", model: "m1", generating: false },
  chats: [{ id: 1, title: "Chat one", n: 2 }, { id: 2, title: "שאלות על מיקרוביום", n: 0 }],
  current: 1,
  chat: { id: 1, title: "Chat one", model: "m1", first: 0, total: 2, messages: MSGS },
  ask: null,
}, o);
const ASK = { callId: "c1", kind: "read", tool: "read_file", question: "Allow the model to read this file?", rows: [["File", "C:\\notes\\a.txt"]], blocks: [{ cap: "Text:", text: "some text" }], warnings: ["The result goes to another computer."], args: "path: C:\\notes\\a.txt", askedAt: 1 };
const patch = (rev, o) => Object.assign({ kind: "patch", rev }, o);

// A paired phone with its page open and the first view shown.
async function open(opts = {}) {
  const h = loadPhone({ routes: Object.assign({ "GET /api/session": session(true, opts.device, opts.up), "POST /api/cmd": OK, "POST /api/forget": OK }, opts.routes) });
  await h.settle();
  const es = h.es();
  es.onopen();
  es.emit("hello", { up: opts.up !== false, version: "x", device: opts.device || DEV });
  if (opts.view !== null) es.emit("view", opts.view || view());
  await h.settle();
  return { h, es };
}
const text = (el) => el.textContent;

// ---------------- pairing ----------------

test("an unpaired browser sees the pairing form, and no chat and no live connection", T, async () => {
  const h = loadPhone({ routes: { "GET /api/session": session(false) } });
  await h.settle();
  assert.equal(h.$("pairView").hidden, false);
  assert.equal(h.$("chatView").hidden, true);
  assert.equal(h.$("pairErr").textContent, "");
  assert.equal(h.EventSource.instances.length, 0);
  assert.equal(h.log.fetch[0].key, "GET /api/session");
});

test("a PC that cannot be reached is said, not shown as an empty chat", T, async () => {
  const h = loadPhone({ routes: {} }); // every request fails
  await h.settle();
  assert.equal(h.$("pairView").hidden, false);
  assert.match(h.$("pairErr").textContent, /cannot reach the app/i);
});

test("pairing sends the code with this device's name and the CSRF header, and opens the chat", T, async () => {
  const h = loadPhone({ routes: { "GET /api/session": session(false), "POST /api/pair": () => ({ status: 200, body: { ok: true, device: DEV } }) } });
  await h.settle();
  h.$("pairCode").value = "  abcd efgh ";
  await h.submit("pairForm");
  const p = h.log.fetch.find((f) => f.key === "POST /api/pair");
  assert.deepEqual(p.body, { code: "abcd efgh", name: "Android Chrome" }, "the server reads the code in any case; the name is made from the browser");
  assert.equal(p.headers["X-LLMChat"], "1");
  assert.equal(h.$("pairView").hidden, true);
  assert.equal(h.$("chatView").hidden, false);
  assert.equal(h.$("deviceName").textContent, "Pixel Chrome");
  assert.equal(h.$("pairCode").value, "", "the code is not left in the box");
  assert.equal(h.EventSource.instances.length, 1);
  assert.equal(h.es().url, "/api/events");
  assert.equal(h.$("pairBtn").disabled, false);
});

test("a wrong code shows the server's words and keeps the form; an empty code sends nothing", T, async () => {
  const h = loadPhone({ routes: { "GET /api/session": session(false), "POST /api/pair": () => ({ status: 403, body: { ok: false, error: "That code is not right." } }) } });
  await h.settle();
  h.$("pairCode").value = "   ";
  await h.submit("pairForm");
  assert.equal(h.log.fetch.filter((f) => f.key === "POST /api/pair").length, 0);
  h.$("pairCode").value = "AAAA-AAAA";
  await h.submit("pairForm");
  assert.equal(h.$("pairErr").textContent, "That code is not right.");
  assert.equal(h.$("chatView").hidden, true);
  assert.equal(h.$("pairBtn").disabled, false, "it can be tried again");
  assert.equal(h.EventSource.instances.length, 0);
});

test("pairing with the PC gone says so", T, async () => {
  const h = loadPhone({ routes: { "GET /api/session": session(false), "POST /api/pair": () => { throw new Error("offline"); } } });
  await h.settle();
  h.$("pairCode").value = "AAAA-AAAA";
  await h.submit("pairForm");
  assert.match(h.$("pairErr").textContent, /cannot reach the app/i);
  assert.equal(h.$("pairBtn").disabled, false);
});

test("the device is named after its browser and system", T, async () => {
  for (const [ua, name] of [
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1", "iPhone/iPad Safari"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 CriOS/126.0 Mobile/15E148 Safari/604.1", "iPhone/iPad Chrome"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36 Edg/126.0", "Windows Edge"],
    ["Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0", "Linux Firefox"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.5 Safari/605.1.15", "Mac Safari"],
    ["something else", "Device browser"],
  ]) {
    const h = loadPhone({ userAgent: ua, routes: { "GET /api/session": session(false), "POST /api/pair": () => ({ status: 200, body: { ok: true, device: DEV } }) } });
    await h.settle();
    h.$("pairCode").value = "AAAA-AAAA";
    await h.submit("pairForm");
    assert.equal(h.log.fetch.find((f) => f.key === "POST /api/pair").body.name, name, ua);
  }
});

test("a paired browser goes straight to its chats", T, async () => {
  const { h } = await open();
  assert.equal(h.$("pairView").hidden, true);
  assert.equal(h.$("chatView").hidden, false);
  assert.equal(h.EventSource.instances.length, 1);
});

// ---------------- what is shown ----------------

test("the first view: title, model line, chat list with the open chat marked, and the messages", T, async () => {
  const { h } = await open();
  assert.equal(h.$("title").textContent, "Chat one");
  assert.equal(h.$("sub").textContent, "m1 - 127.0.0.1:8080");
  assert.equal(h.$("banner").hidden, true);
  const rows = h.$("chats").children;
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /Chat one/);
  assert.match(rows[0].textContent, /2 messages/);
  assert.match(rows[1].textContent, /0 messages/);
  assert.equal(rows[0].classList.contains("on"), true);
  assert.equal(rows[1].classList.contains("on"), false);
  assert.equal(rows[1].dir, "auto", "a Hebrew title reads right to left");
  const msgs = h.msgs();
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].classList.contains("user"), true);
  assert.equal(msgs[0].textContent, "hi");
  assert.equal(msgs[1].classList.contains("assistant"), true);
  assert.match(msgs[1].textContent, /m1/);
  assert.match(msgs[1].querySelector(".md").innerHTML, /<strong>bold<\/strong> reply/);
  assert.equal(h.$("sendBtn").disabled, false);
  assert.equal(h.$("stopBtn").hidden, true);
});

test("text direction follows the text, so Hebrew and English messages each read the right way", T, async () => {
  const { h } = await open({ view: view({ chat: { id: 1, title: "t", first: 0, total: 2, messages: [{ i: 0, role: "user", text: "מה שלומך?" }, { i: 1, role: "assistant", text: "בסדר **גמור**", model: "m" }] } }) });
  const [u, a] = h.msgs();
  assert.equal(u.querySelector(".bubble").dir, "auto");
  assert.equal(a.querySelector(".md").dir, "auto");
});

test("what a model wrote cannot run on the phone: HTML, scripts, javascript: links and event handlers stay text", T, async () => {
  const evil = '<img src=x onerror=alert(1)> <script>alert(2)</script> [click](javascript:alert(3)) <a href="javascript:alert(4)" onclick="alert(5)">x</a> [ok](https://example.com/a?b=c) ![pic](https://evil.example/p.png)';
  const { h } = await open({ view: view({ chat: { id: 1, title: "t", first: 0, total: 2, messages: [{ i: 0, role: "user", text: "<b onclick=alert(6)>mine</b><script>alert(7)</script>" }, { i: 1, role: "assistant", text: evil, model: "m" }] } }) });
  const [u, a] = h.msgs();
  assert.equal(u.querySelectorAll("b").length + u.querySelectorAll("script").length, 0, "a user message is text, never markup");
  assert.equal(u.textContent, "<b onclick=alert(6)>mine</b><script>alert(7)</script>");
  const md = a.querySelector(".md");
  for (const tag of ["img", "script", "iframe", "svg", "style"]) assert.equal(md.querySelectorAll(tag).length, 0, tag);
  assert.match(md.innerHTML, /&lt;script&gt;/, "the markup is written out as text");
  for (const el of md.children) for (const k of Object.keys(el.attributes)) assert.equal(/^on/i.test(k), false, "no element has an event handler: " + el.tagName + " " + k);
  const links = md.querySelectorAll("a");
  // a picture is only ever a link to tap: the page never fetches an address a model wrote
  assert.deepEqual(links.map((l) => l.getAttribute("href")), ["https://example.com/a?b=c", "https://evil.example/p.png"]);
  for (const l of links) {
    assert.equal(l.getAttribute("rel"), "noopener noreferrer");
    assert.equal(l.getAttribute("target"), "_blank");
  }
});

test("thinking, steps, notes, attachments and a cut message are shown; a live reply is marked", T, async () => {
  const msgs = [
    { i: 0, role: "user", text: "look", images: 2, files: ["a.pdf", "b.docx"] },
    { i: 1, role: "assistant", model: "m", text: "Reading.", thinking: "I should read it", steps: [{ id: "c1", desc: "Read C:\\a.txt", state: "ok", note: "Read 2 lines" }, { id: "c2", desc: "Read C:\\b.txt", state: "err", note: "Failed" }], cut: 5000, error: "Boom", incomplete: "length" },
    { i: 2, role: "assistant", model: "m", text: "", thinking: "hmm", live: true, alt: true },
    { i: 3, role: "summary", text: "earlier things" },
  ];
  const { h } = await open({ view: view({ chat: { id: 1, title: "t", first: 0, total: 4, messages: msgs } }) });
  const [u, a, live, sum] = h.msgs();
  assert.match(u.querySelector(".attach").textContent, /2 images \(not shown here\); a\.pdf, b\.docx/);
  assert.equal(a.querySelector(".think summary").textContent, "Thinking");
  assert.equal(a.querySelector(".think pre").textContent, "I should read it");
  assert.deepEqual(a.querySelectorAll(".step").map((s) => s.className), ["step ok", "step err"]);
  assert.match(a.querySelectorAll(".step")[0].textContent, /Read C:\\a\.txt/);
  assert.match(a.querySelectorAll(".step")[0].textContent, /Read 2 lines/);
  assert.match(text(a), /5,000 characters/);
  assert.equal(a.querySelector(".note.err").textContent, "Boom");
  assert.match(text(a), /cut off at the model's length limit/);
  assert.equal(live.classList.contains("live"), true);
  assert.equal(live.classList.contains("alt"), true);
  assert.equal(live.querySelector(".think").open, true, "the thinking of a reply that has no text yet is open");
  assert.match(sum.querySelector("summary").textContent, /summarized/);
});

test("an empty chat and no chat say what to do; a chat with no title is called New chat", T, async () => {
  const { h } = await open({ view: view({ current: null, chat: null }) });
  assert.match(h.$("msgs").textContent, /Start a new chat/);
  assert.equal(h.$("title").textContent, "New chat");
});

// ---------------- updates ----------------

test("a patch replaces the messages from the first that changed, and leaves the earlier ones as they are", T, async () => {
  const { h, es } = await open();
  const first = h.msgs()[0];
  es.emit("view", patch(2, { chat: { id: 1, title: "Chat one", total: 3, from: 1, messages: [{ i: 1, role: "assistant", text: "changed reply", model: "m1" }, { i: 2, role: "user", text: "and more" }] } }));
  await h.settle();
  const msgs = h.msgs();
  assert.equal(msgs.length, 3);
  assert.equal(msgs[0], first, "the first message is the same element: it was not drawn again");
  assert.match(msgs[1].querySelector(".md").innerHTML, /changed reply/);
  assert.equal(msgs[2].textContent, "and more");
  es.emit("view", patch(3, { status: { connected: true, server: "s", model: "m1", generating: true } }));
  await h.settle();
  assert.equal(h.msgs().length, 3, "a patch with no messages changes none");
  assert.equal(h.$("stopBtn").hidden, false);
  assert.equal(h.$("sendBtn").hidden, true);
});

test("a patch that does not follow the last view is not applied; the whole view is asked for, once", T, async () => {
  const { h, es } = await open();
  es.emit("view", patch(5, { chat: { id: 1, title: "x", total: 2, from: 0, messages: [{ i: 0, role: "user", text: "SKIPPED" }] } }));
  es.emit("view", patch(6, { chat: { id: 1, title: "x", total: 2, from: 0, messages: [{ i: 0, role: "user", text: "SKIPPED" }] } }));
  await h.settle();
  assert.equal(h.msgs()[0].textContent, "hi", "nothing was applied");
  assert.equal(h.posts("snapshot").length, 1, "asked once, not for each patch that follows");
  es.emit("view", view({ rev: 7 }));
  await h.settle();
  es.emit("view", patch(9, {}));
  await h.settle();
  assert.equal(h.posts("snapshot").length, 1, "still within the pause");
  await h.sleep(1100);
  es.emit("view", patch(11, {}));
  await h.settle();
  assert.equal(h.posts("snapshot").length, 2, "and again later, when it is needed");
});

test("a patch for another chat, or one before any view, asks for the whole view", T, async () => {
  const { h, es } = await open();
  es.emit("view", patch(2, { chat: { id: 99, title: "other", total: 1, from: 0, messages: [{ i: 0, role: "user", text: "WRONG CHAT" }] } }));
  await h.settle();
  assert.equal(h.posts("snapshot").length, 1);
  assert.equal(h.msgs()[0].textContent, "hi");
  const fresh = loadPhone({ routes: { "GET /api/session": session(true), "POST /api/cmd": OK } });
  await fresh.settle();
  fresh.es().emit("view", patch(1, { status: {} }));
  await fresh.settle();
  assert.equal(fresh.posts("snapshot").length, 1);
});

test("a new full view for another chat clears the old messages and shows the new ones", T, async () => {
  const { h, es } = await open();
  es.emit("view", view({ rev: 2, current: 2, chat: { id: 2, title: "Second", first: 0, total: 1, messages: [{ i: 0, role: "user", text: "second chat" }] } }));
  await h.settle();
  assert.equal(h.msgs().length, 1);
  assert.equal(h.msgs()[0].textContent, "second chat");
  assert.equal(h.$("title").textContent, "Second");
  assert.equal(h.$("chats").children[1].classList.contains("on"), true);
});

test("a message that is too large for the phone is said, and the view goes on", T, async () => {
  const { h, es } = await open();
  es.emit("view", { kind: "error", error: "This chat is too large to show here." });
  await h.settle();
  assert.equal(h.$("toast").hidden, false);
  assert.match(h.$("toast").textContent, /too large/);
  assert.equal(h.msgs().length, 2, "what was shown stays");
});

test("the title and the chat list follow a patch", T, async () => {
  const { h, es } = await open();
  es.emit("view", patch(2, { chats: [{ id: 1, title: "Renamed", n: 2 }], chat: { id: 1, title: "Renamed", total: 2 } }));
  await h.settle();
  assert.equal(h.$("title").textContent, "Renamed");
  assert.match(h.$("chats").children[0].textContent, /Renamed/);
  assert.equal(h.$("chats").children.length, 1);
});

// ---------------- banners and the connection ----------------

test("the banner says what is wrong: connecting, the PC's window closed, no model", T, async () => {
  const h = loadPhone({ routes: { "GET /api/session": session(true), "POST /api/cmd": OK } });
  await h.settle();
  assert.equal(h.$("banner").hidden, false);
  assert.match(h.$("banner").textContent, /Connecting/);
  const es = h.es();
  es.onopen();
  es.emit("hello", { up: false, version: "x", device: DEV });
  await h.settle();
  assert.match(h.$("banner").textContent, /window is closed on the PC/);
  assert.equal(h.$("sendBtn").disabled, true);
  es.emit("app", { up: true });
  es.emit("view", view({ status: { connected: false, server: "", model: "", generating: false } }));
  await h.settle();
  assert.match(h.$("banner").textContent, /No model is connected/);
  assert.equal(h.$("sendBtn").disabled, true, "nothing can be sent to no model");
  es.emit("view", patch(2, { status: { connected: true, server: "s", model: "m", generating: false } }));
  await h.settle();
  assert.equal(h.$("banner").hidden, true);
  assert.equal(h.$("sendBtn").disabled, false);
});

test("a broken connection is retried after a few seconds while the device is still paired", { timeout: 15000 }, async () => {
  const { h, es } = await open();
  es.onerror();
  await h.settle();
  assert.equal(es.closed, true);
  assert.match(h.$("banner").textContent, /Connecting/);
  assert.equal(h.$("sendBtn").disabled, true);
  assert.equal(h.EventSource.instances.length, 1);
  await h.sleep(3200);
  assert.equal(h.EventSource.instances.length, 2, "a new connection");
  assert.equal(h.$("chatView").hidden, false);
});

test("a connection that breaks because the device was removed goes to the pairing form, not to a retry loop", { timeout: 15000 }, async () => {
  let paired = true;
  const { h, es } = await open({ routes: { "GET /api/session": () => ({ status: 200, body: { paired, up: true, device: paired ? DEV : null } }) } });
  paired = false;
  es.onerror();
  await h.sleep(3300);
  assert.equal(h.$("pairView").hidden, false);
  assert.equal(h.$("chatView").hidden, true);
  assert.match(h.$("pairErr").textContent, /no longer paired/i);
  assert.equal(h.EventSource.instances.length, 1, "no new connection is tried");
  await h.sleep(3300);
  assert.equal(h.log.fetch.filter((f) => f.key === "GET /api/session").length, 2, "and no more asking");
});

test("Sign out removes the device on the PC and goes to the pairing form", T, async () => {
  const { h, es } = await open();
  await h.click(h.$("forgetBtn"));
  assert.ok(h.log.fetch.some((f) => f.key === "POST /api/forget"));
  assert.equal(es.closed, true);
  assert.equal(h.$("pairView").hidden, false);
  assert.equal(h.$("chatView").hidden, true);
});

test("a 401 on any command (the device was removed on the PC) goes to the pairing form", T, async () => {
  const { h } = await open({ routes: { "POST /api/cmd": () => ({ status: 401, body: { ok: false, error: "This device is not paired." } }) } });
  h.$("input").value = "hello";
  await h.submit("composer");
  assert.equal(h.$("pairView").hidden, false);
  assert.match(h.$("pairErr").textContent, /no longer paired/i);
});

// ---------------- what is sent ----------------

test("Send posts the text with the CSRF header, clears the box and goes to the bottom; a failure puts the text back", T, async () => {
  const { h } = await open();
  h.$("input").value = "  what is 2+2?  ";
  await h.submit("composer");
  const s = h.posts("send")[0];
  assert.deepEqual(s.body, { cmd: "send", text: "what is 2+2?", chat: 1 }, "with the chat it was written for");
  assert.equal(s.headers["X-LLMChat"], "1");
  assert.equal(h.$("input").value, "");

  h.routes["POST /api/cmd"] = () => ({ status: 409, body: { ok: false, error: "A reply is already being written." } });
  h.$("input").value = "second";
  await h.submit("composer");
  assert.equal(h.$("input").value, "second", "the text is not lost");
  assert.match(h.$("toast").textContent, /already being written/);
  assert.equal(h.$("toast").hidden, false);

  h.$("input").value = "   ";
  const n = h.posts("send").length;
  await h.submit("composer");
  assert.equal(h.posts("send").length, n, "an empty message is not sent");
  h.routes["POST /api/cmd"] = () => { throw new Error("offline"); };
  h.$("input").value = "third";
  await h.submit("composer");
  assert.equal(h.$("input").value, "third");
  assert.match(h.$("toast").textContent, /no connection/i);
});

test("Ctrl+Enter sends, a plain Enter makes a new line (a phone keyboard); Send is off when it cannot be used", T, async () => {
  const { h } = await open();
  h.$("input").value = "typed";
  const plain = makeEvent("keydown", { key: "Enter" });
  h.$("input").dispatchEvent(plain);
  await h.settle();
  assert.equal(h.posts("send").length, 0);
  assert.equal(plain.defaultPrevented, false, "Enter is left to make its new line");
  h.$("input").dispatchEvent(makeEvent("keydown", { key: "Enter", ctrlKey: true }));
  await h.settle();
  assert.equal(h.posts("send").length, 1);
  const { h: off } = await open({ up: false });
  off.$("input").value = "typed";
  off.$("input").dispatchEvent(makeEvent("keydown", { key: "Enter", ctrlKey: true }));
  await off.settle();
  assert.equal(off.posts("send").length, 0, "no sending to a window that is not there");
});

test("Stop is shown while a reply is written and sends stop; New chat and a chat row send their commands", T, async () => {
  const { h, es } = await open();
  es.emit("view", patch(2, { status: { connected: true, server: "s", model: "m", generating: true } }));
  await h.settle();
  await h.click(h.$("stopBtn"));
  assert.equal(h.posts("stop").length, 1);
  es.emit("view", patch(3, { status: { connected: true, server: "s", model: "m", generating: false } }));
  await h.settle();
  assert.equal(h.$("stopBtn").hidden, true);
  await h.click(h.$("newBtn"));
  assert.deepEqual(h.posts("new")[0].body, { cmd: "new" });
  await h.click(h.$("chats").children[1]);
  assert.deepEqual(h.posts("select")[0].body, { cmd: "select", id: 2 });
});

test("while a reply is written, chats cannot be opened or made from the phone, and the phone says why", T, async () => {
  const { h } = await open({ view: view({ status: { connected: true, server: "s", model: "m", generating: true } }) });
  await h.click(h.$("chats").children[1]);
  await h.click(h.$("newBtn"));
  assert.equal(h.posts("select").length, 0);
  assert.equal(h.posts("new").length, 0);
  assert.match(h.$("toast").textContent, /reply is being written/i);
});

test("the search box narrows the chat list; a search with no match says so", T, async () => {
  const { h } = await open();
  h.$("filter").value = "chat";
  h.$("filter").dispatchEvent(makeEvent("input"));
  await h.settle();
  assert.equal(h.$("chats").children.length, 1);
  assert.match(h.$("chats").children[0].textContent, /Chat one/);
  h.$("filter").value = "CHAT ONE";
  h.$("filter").dispatchEvent(makeEvent("input"));
  assert.equal(h.$("chats").children.length, 1, "case does not matter");
  h.$("filter").value = "zzz";
  h.$("filter").dispatchEvent(makeEvent("input"));
  assert.match(h.$("chats").textContent, /No chats match/);
  h.$("filter").value = "";
  h.$("filter").dispatchEvent(makeEvent("input"));
  assert.equal(h.$("chats").children.length, 2);
});

test("the chat list opens and closes as a drawer", T, async () => {
  const { h } = await open();
  assert.equal(h.$("chatView").classList.contains("drawer"), false);
  await h.click(h.$("menuBtn"));
  assert.equal(h.$("chatView").classList.contains("drawer"), true);
  await h.click(h.$("scrim"));
  assert.equal(h.$("chatView").classList.contains("drawer"), false);
  await h.click(h.$("menuBtn"));
  await h.click(h.$("chats").children[0]);
  assert.equal(h.$("chatView").classList.contains("drawer"), false, "choosing a chat closes it");
});

test("Copy on a code block copies its code", T, async () => {
  const { h } = await open();
  const block = h.doc.createElement("div");
  block.className = "codeblock";
  const btn = h.doc.createElement("button");
  btn.className = "copybtn";
  btn.textContent = "Copy";
  const pre = h.doc.createElement("pre");
  pre.textContent = "print('hi')";
  block.append(btn, pre);
  h.$("msgs").appendChild(block);
  btn.dispatchEvent(makeEvent("click"));
  await h.settle();
  assert.deepEqual(h.log.copies, [{ name: "copy", text: "print('hi')" }]);
  assert.equal(btn.textContent, "Copied");
});

// ---------------- the approval card ----------------

test("an approval card shows the question, the details and the warnings; its buttons wait a moment", { timeout: 15000 }, async () => {
  const { h, es } = await open();
  es.emit("view", patch(2, { ask: ASK }));
  await h.settle();
  const box = h.$("ask");
  assert.equal(box.hidden, false);
  assert.equal(box.querySelector("h2").textContent, "Allow the model to read this file?");
  assert.match(box.textContent, /File/);
  assert.match(box.textContent, /C:\\notes\\a\.txt/);
  assert.match(box.textContent, /some text/);
  assert.match(box.textContent, /The result goes to another computer/);
  assert.match(box.textContent, /Arguments as sent/);
  const [allow, deny] = box.querySelectorAll(".btns button");
  assert.equal(allow.textContent, "Allow");
  assert.equal(deny.textContent, "Deny");
  assert.equal(allow.disabled, true, "a tap that was meant for the page behind it cannot hit Allow");
  assert.equal(deny.disabled, true);
  allow.click();
  await h.settle();
  assert.equal(h.posts("answer").length, 0, "a disabled button does nothing");
  await h.sleep(350);
  assert.equal(allow.disabled, true, "still waiting well after the card came up");
  await h.sleep(450);
  assert.equal(allow.disabled, false);
  assert.equal(deny.disabled, false);
  await h.click(allow);
  assert.deepEqual(h.posts("answer")[0].body, { cmd: "answer", callId: "c1", choice: "once" });
  assert.equal(allow.disabled, true, "answered once, not twice");
  assert.equal(deny.disabled, true);
});

test("Deny sends deny; a card the window has already closed ends the card; a failed answer re-enables the buttons", { timeout: 15000 }, async () => {
  const { h, es } = await open();
  es.emit("view", patch(2, { ask: ASK }));
  await h.settle();
  await h.sleep(800);
  const [allow, deny] = h.$("ask").querySelectorAll(".btns button");
  h.routes["POST /api/cmd"] = () => ({ status: 409, body: { ok: false, error: "That question is no longer open." } });
  await h.click(deny);
  assert.deepEqual(h.posts("answer")[0].body, { cmd: "answer", callId: "c1", choice: "deny" });
  assert.match(h.$("toast").textContent, /no longer open/);
  assert.equal(allow.disabled, false, "the phone can try again until the window says the card is gone");
  es.emit("view", patch(3, { ask: null }));
  await h.settle();
  assert.equal(h.$("ask").hidden, true);
  assert.equal(h.$("ask").textContent, "");
});

test("a new card replaces the old one and its buttons wait again; the same card is not drawn again", { timeout: 15000 }, async () => {
  const { h, es } = await open();
  es.emit("view", patch(2, { ask: ASK }));
  await h.settle();
  const first = h.$("ask").querySelector("h2");
  await h.sleep(800);
  es.emit("view", patch(3, { status: { connected: true, server: "s", model: "m", generating: true } }));
  await h.settle();
  assert.equal(h.$("ask").querySelector("h2"), first, "same card: not drawn again");
  assert.equal(h.$("ask").querySelectorAll(".btns button")[0].disabled, false, "and its buttons stay ready");
  es.emit("view", patch(4, { ask: Object.assign({}, ASK, { callId: "c2", question: "Allow the model to fetch this page?", kind: "web" }) }));
  await h.settle();
  assert.equal(h.$("ask").querySelector("h2").textContent, "Allow the model to fetch this page?");
  assert.equal(h.$("ask").querySelectorAll(".btns button")[0].disabled, true, "waiting again");
});

test("a device paired without the permission cannot answer a card, and is told to answer on the PC", { timeout: 15000 }, async () => {
  const chatOnly = { name: "Tablet", tools: false, commands: false };
  const { h, es } = await open({ device: chatOnly });
  es.emit("view", patch(2, { ask: ASK }));
  await h.settle();
  await h.sleep(800);
  for (const b of h.$("ask").querySelectorAll(".btns button")) assert.equal(b.disabled, true);
  assert.match(h.$("ask").textContent, /Answer on the PC/);

  const toolsOnly = { name: "Phone", tools: true, commands: false };
  const t = await open({ device: toolsOnly });
  t.es.emit("view", patch(2, { ask: Object.assign({}, ASK, { callId: "s1", kind: "shell", question: "Run this command?" }) }));
  await t.h.settle();
  await t.h.sleep(800);
  const [run] = t.h.$("ask").querySelectorAll(".btns button");
  assert.equal(run.textContent, "Run");
  assert.equal(run.disabled, true, "a command needs the stronger permission");
  assert.match(t.h.$("ask").textContent, /may not run commands/);

  const full = await open({ device: { name: "Phone", tools: true, commands: true } });
  full.es.emit("view", patch(2, { ask: Object.assign({}, ASK, { callId: "s1", kind: "shell", question: "Run this command?" }) }));
  await full.h.settle();
  await full.h.sleep(800);
  assert.equal(full.h.$("ask").querySelectorAll(".btns button")[0].disabled, false);
});

test("what the card shows is text: a command or a file name with markup in it stays text", { timeout: 15000 }, async () => {
  const { h, es } = await open();
  es.emit("view", patch(2, { ask: { callId: "c9", kind: "shell", tool: "run_command", question: "Run <img src=x onerror=alert(1)>?", rows: [["Command", "<script>alert(1)</script>"]], blocks: [{ cap: "<b>x</b>", text: "<img src=y onerror=alert(2)>" }], warnings: ["<i>w</i>"], args: "<b>a</b>", askedAt: 1 } }));
  await h.settle();
  const box = h.$("ask");
  for (const tag of ["img", "script", "i"]) assert.equal(box.querySelectorAll(tag).length, 0, tag);
  assert.deepEqual(box.querySelectorAll("b").map((b) => b.textContent), ["Command"], "the only <b> is the row's own label");
  assert.match(box.textContent, /<script>alert\(1\)<\/script>/);
  assert.match(box.textContent, /<b>x<\/b>/);
  assert.match(box.textContent, /<img src=y onerror=alert\(2\)>/);
});

test("the page has no way to run anything: no eval, no innerHTML except the markdown renderer's, no document.write", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "phone.js"), "utf8");
  assert.equal(/\beval\s*\(|new Function|document\.write|insertAdjacentHTML|outerHTML|\.srcdoc/.test(src), false);
  const html = src.split("\n").filter((l) => /innerHTML/.test(l) && !/^\s*\/\//.test(l));
  assert.equal(html.length, 1, "one use of innerHTML: " + html.join(" | "));
  assert.match(html[0], /renderMarkdown\(text\)/);
});

// ---------------- what was found in review ----------------

const click = (b) => { b.dispatchEvent(makeEvent("click")); };

test("Send with no chat open says so (chat: null); text typed while a failed send was on its way is kept after the text that did not go", T, async () => {
  const { h } = await open({ view: view({ current: null, chat: null }) });
  let release;
  h.routes["POST /api/cmd"] = () => new Promise((resolve) => { release = () => resolve({ status: 409, body: { ok: false, error: "The chat open on the PC is not the one you are looking at." } }); });
  h.$("input").value = "first";
  const sending = h.submit("composer");
  await h.settle();
  assert.deepEqual(h.posts("send")[0].body, { cmd: "send", text: "first", chat: null });
  assert.equal(h.$("input").value, "", "cleared while it goes");
  h.$("input").value = "typed meanwhile";
  release();
  await sending;
  await h.settle();
  assert.equal(h.$("input").value, "first\ntyped meanwhile");
});

test("a card that was answered stays shut when the view is drawn again, and opens again if the answer did not work", T, async () => {
  const { h, es } = await open({ view: view({ ask: ASK }) });
  await h.sleep(760);
  const [allow, deny] = h.$("ask").querySelectorAll(".btns button");
  assert.equal(allow.disabled, false);
  let release;
  h.routes["POST /api/cmd"] = () => new Promise((resolve) => { release = () => resolve({ status: 409, body: { ok: false, error: "That question is no longer open." } }); });
  click(allow);
  await h.settle();
  assert.equal(allow.disabled, true);
  es.emit("view", patch(2, { status: { connected: true, server: "s", model: "m1", generating: true } })); // a redraw while the answer is on its way
  await h.settle();
  const again = h.$("ask").querySelectorAll(".btns button");
  assert.equal(again[0].disabled, true, "still shut");
  assert.equal(again[1].disabled, true);
  release();
  await h.settle();
  assert.equal(h.$("ask").querySelectorAll(".btns button")[0].disabled, false, "the answer did not work: ready again");
  assert.equal(h.posts("answer").length, 1, "and only one answer was sent");
});

test("a card's kind decides which permission the buttons need, the same for the note as for the buttons", T, async () => {
  for (const [kind, device, ready] of [["read", { tools: true, commands: false }, true], ["library", { tools: true, commands: false }, true], ["web", { tools: true, commands: false }, true],
    ["write", { tools: false, commands: true }, false], ["shell", { tools: true, commands: false }, false], ["shell", { tools: false, commands: true }, true],
    ["something-new", { tools: true, commands: false }, false], ["something-new", { tools: false, commands: true }, true]]) {
    const { h } = await open({ device: Object.assign({ name: "d" }, device), view: view({ ask: Object.assign({}, ASK, { kind }) }) });
    await h.sleep(760);
    const [allow] = h.$("ask").querySelectorAll(".btns button");
    assert.equal(allow.disabled, !ready, kind + " " + JSON.stringify(device));
    assert.equal(!!h.$("ask").querySelector(".why"), !ready, kind + " says why");
  }
});

test("a caption with no text under it (nothing changes) is shown without an empty box", T, async () => {
  const { h } = await open({ view: view({ ask: Object.assign({}, ASK, { blocks: [{ cap: "The file is not changed.", text: "" }], args: "" }) }) });
  assert.equal(h.$("ask").querySelectorAll(".cap").length, 1);
  assert.equal(h.$("ask").querySelectorAll(".cap")[0].textContent, "The file is not changed.");
  assert.equal(h.$("ask").querySelectorAll("pre").length, 0, "no empty text box");
});

test("a chat too large to show is said where it stays, and the whole view is not asked for again at once", T, async () => {
  const { h, es } = await open();
  es.emit("view", { kind: "error", error: "This chat is too large to show here." });
  await h.settle();
  assert.match(h.$("banner").textContent, /too large to show here/);
  assert.equal(h.$("banner").hidden, false);
  assert.match(h.$("toast").textContent, /too large/);
  const n = h.posts("snapshot").length;
  es.emit("view", patch(5, { status: { connected: true, server: "s", model: "m1", generating: true } })); // a gap: it would ask for everything
  es.emit("view", patch(6, { status: { connected: true, server: "s", model: "m1", generating: true } }));
  await h.settle();
  assert.equal(h.posts("snapshot").length, n, "not asked for again during the pause");
  es.emit("view", view({ rev: 9 }));
  await h.settle();
  assert.equal(h.$("banner").hidden, true, "a view that does come clears it");
});

test("a connection that goes quiet without an error is found out: the pings keep it, 60 seconds without anything end it", T, async () => {
  const { h, es } = await open();
  assert.equal(h.intervals.length, 1, "one watch, not one per connection");
  h.clock.skew += 50 * 1000;
  es.emit("ping", {});
  h.clock.skew += 50 * 1000;
  await h.tickIntervals();
  assert.equal(h.$("banner").hidden, true, "a ping 50 s ago is alive");
  h.clock.skew += 20 * 1000;
  await h.tickIntervals();
  assert.equal(es.closed, true, "70 s with nothing: closed");
  assert.match(h.$("banner").textContent, /Connecting to the PC/);
  assert.equal(h.$("sendBtn").disabled, true);
});

test("a page that comes back to the front checks the connection: down is made again, and quiet for too long is not trusted", T, async () => {
  const { h, es } = await open();
  h.clock.skew += 61 * 1000;
  h.doc.hidden = false;
  h.doc.dispatchEvent(makeEvent("visibilitychange"));
  await h.settle();
  assert.equal(es.closed, true);
  assert.match(h.$("banner").textContent, /Connecting to the PC/);
  const fresh = await open();
  fresh.h.clock.skew += 5 * 1000;
  fresh.h.doc.dispatchEvent(makeEvent("visibilitychange"));
  await fresh.h.settle();
  assert.equal(fresh.es.closed, false, "a recent ping is fine");
});

test("copy uses the clipboard where the page may, falls back to the old way, and says when neither works", T, async () => {
  const { h } = await open();
  const block = h.doc.createElement("div");
  block.className = "codeblock";
  const btn = h.doc.createElement("button");
  btn.className = "copybtn";
  btn.textContent = "Copy";
  const pre = h.doc.createElement("pre");
  pre.textContent = "ls -la";
  block.append(btn, pre);
  h.$("msgs").appendChild(block);
  const written = [];
  h.sandbox.navigator.clipboard = { writeText: async (t) => { written.push(t); } };
  btn.dispatchEvent(makeEvent("click"));
  await h.settle();
  assert.deepEqual(written, ["ls -la"]);
  assert.equal(h.log.copies.length, 0, "the old way was not needed");
  assert.equal(btn.textContent, "Copied");
  btn.textContent = "Copy";
  h.sandbox.navigator.clipboard = { writeText: async () => { throw new Error("not allowed"); } };
  btn.dispatchEvent(makeEvent("click"));
  await h.settle();
  assert.equal(h.log.copies.length, 1, "refused: the old way");
  assert.equal(btn.textContent, "Copied");
  btn.textContent = "Copy";
  h.doc.execCommand = () => false;
  btn.dispatchEvent(makeEvent("click"));
  await h.settle();
  assert.equal(btn.textContent, "Copy");
  assert.match(h.$("toast").textContent, /Could not copy/);
});

test("the chat list is out of reach while it is shut, Escape closes it, and the message list does not read itself out", T, async () => {
  const { h } = await open();
  assert.equal(h.$("side").inert, true);
  assert.equal(h.$("side").attributes["aria-hidden"], "true");
  await h.click(h.$("menuBtn"));
  assert.equal(h.$("side").inert, false);
  assert.equal(h.$("side").attributes["aria-hidden"], "false");
  h.doc.dispatchEvent(makeEvent("keydown", { key: "Escape" }));
  assert.equal(h.$("chatView").classList.contains("drawer"), false);
  assert.equal(h.$("side").inert, true);
  const html = fs.readFileSync(path.join(__dirname, "..", "phone.html"), "utf8");
  assert.doesNotMatch(html, /id="msgs"[^>]*aria-live/);
});

test("the page keeps clear of the notch at the sides, lets taps through the toast, and a long step note wraps", T, async () => {
  const css = fs.readFileSync(path.join(__dirname, "..", "phone.css"), "utf8");
  assert.match(css, /--safe-l: env\(safe-area-inset-left/);
  assert.match(css, /--safe-r: env\(safe-area-inset-right/);
  for (const sel of ["header", "#msgs", "#composer", "#ask", "#banner"]) {
    const rule = css.split("\n").find((l) => l.startsWith(sel + " {"));
    assert.ok(rule && /var\(--safe-l\)/.test(rule) && /var\(--safe-r\)/.test(rule), sel + " pads for both sides");
  }
  assert.match(css, /#toast \{[^}]*pointer-events: none/);
  assert.match(css, /\.step \{[^}]*flex-wrap: wrap/);
  assert.match(css, /\.step em \{[^}]*max-width: 50%/);
});

const sessionGets = (h) => h.log.fetch.filter((f) => f.key === "GET /api/session").length;
const visible = async (h) => { h.doc.hidden = false; h.doc.dispatchEvent(makeEvent("visibilitychange")); await h.settle(); };

test("a card forced by a limited phone's turn is for the PC alone: every device sees it, none can answer, and it says why", T, async () => {
  const { h } = await open({ device: { name: "d", tools: true, commands: true }, view: view({ ask: Object.assign({}, ASK, { pcOnly: true }) }) });
  await h.sleep(760);
  for (const b of h.$("ask").querySelectorAll(".btns button")) assert.equal(b.disabled, true);
  assert.match(h.$("ask").querySelector(".why").textContent, /only the PC can answer/);
});

test("checking the connection is one check at a time: pages coming to the front again and again do not start more", T, async () => {
  const { h, es } = await open();
  es.onerror();
  h.routes["GET /api/session"] = () => new Promise(() => {}); // the network is gone: it never answers
  const before = sessionGets(h);
  await visible(h);
  await visible(h);
  await visible(h);
  assert.equal(sessionGets(h) - before, 1, "one check is on its way, the others wait for it");
});

test("a down connection is made again when the page comes back, with one watch and one live connection", T, async () => {
  const { h, es } = await open();
  es.onerror();
  assert.equal(es.closed, true);
  const before = sessionGets(h);
  await visible(h);
  assert.equal(sessionGets(h) - before, 1, "it asks whether it is still paired");
  assert.equal(h.EventSource.instances.length, 2, "and connects again");
  assert.equal(h.EventSource.instances[1].closed, false);
  assert.equal(h.intervals.length, 1, "the watch is not started twice");
});

test("a page that is not in front is left alone: no check, and a quiet connection is not cut", T, async () => {
  const { h, es } = await open();
  h.clock.skew += 120 * 1000;
  h.doc.hidden = true;
  const before = sessionGets(h);
  h.doc.dispatchEvent(makeEvent("visibilitychange"));
  await h.settle();
  assert.equal(es.closed, false);
  assert.equal(sessionGets(h), before);
});

test("a request has a time limit, so that an answer that never comes back does not hold the card shut for good; a new connection opens it again", T, async () => {
  const { h, es } = await open({ view: view({ ask: ASK }) });
  let signal = null;
  h.sandbox.AbortController = class { constructor() { this.signal = { aborted: false }; } abort() { this.signal.aborted = true; } };
  await h.sleep(760);
  h.routes["POST /api/cmd"] = (body, init) => { signal = init.signal; return new Promise(() => {}); };
  const [allow, deny] = h.$("ask").querySelectorAll(".btns button");
  click(allow);
  await h.settle();
  assert.ok(signal && typeof signal.aborted === "boolean", "the request carries a signal that the page can end it with");
  assert.equal(allow.disabled, true);
  es.onerror();
  h.es().onopen && es.onopen(); // the connection is made again (the same object stands in for it)
  await h.settle();
  const now = h.$("ask").querySelectorAll(".btns button");
  assert.equal(now[0].disabled, false, "opened again");
  assert.equal(now[1].disabled, false);
  void deny;
});

test("the chat list keeps clear of the notch on the left", T, async () => {
  const css = fs.readFileSync(path.join(__dirname, "..", "phone.css"), "utf8");
  const rule = css.split("\n").find((l) => l.startsWith("#side {"));
  assert.ok(rule && /padding-left: var\(--safe-l\)/.test(rule));
});
