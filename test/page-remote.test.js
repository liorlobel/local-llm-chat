"use strict";
// Remote control in the page: remote-bridge.js (what is published to a phone, and what a phone may
// ask the window to do), the tool steps and approval card as plain data (fileaccess.js), and the
// Settings section (remote-ui.js). The main process is played by the test: it connects phones
// (api.remote.onClients) and passes on their commands (onCommand); the window's replies and views are
// what the test reads (log.remoteReplies, log.remotePublished).

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers/page");
const { makeEvent } = require("./helpers/fakedom");

const T = { timeout: 20000 };
const call = (id, name, args) => ({ id, name, arguments: JSON.stringify(args) });
const chat = (id, extra) => Object.assign({ id, title: "Chat " + id, createdAt: id, model: "m1", messages: [{ role: "user", content: "hello " + id }, { role: "assistant", content: "hi there", model: "m1" }] }, extra);
const ON = () => ({ state: { enabled: true, reach: "local", port: 8731, running: true, urls: ["http://127.0.0.1:8731/"], error: "", tailnet: [], pairing: null, devices: [], clients: 0, up: true } });
const seeded = (chats, opts) => load(Object.assign({ remote: ON(), disk: { conversations: JSON.stringify(chats), presets: "[]" } }, opts));
const pubs = (h) => h.log.remotePublished;
const last = (h) => pubs(h)[pubs(h).length - 1];
const flush = (h) => h.sleep(260); // the page sends an update at most every 150 ms
// A phone that connects is given the whole view after the same short wait as any update (a burst of connections is one view).
const connect = async (h, n = 1) => { h.cbs.remoteClients({ n }); await h.settle(); if (n > 0) await flush(h); };
// What the main process does with a phone's command: the window's answer is its reply.
const command = async (h, cmd, extra) => {
  const id = 1000 + h.log.remoteReplies.length;
  h.cbs.remoteCommand(Object.assign({ id, cmd }, extra));
  await h.settle();
  const r = h.log.remoteReplies.find((x) => x.id === id);
  assert.ok(r, "the window answered command " + cmd);
  return r;
};
const ALL = { enabled: true, ask: true, roots: [{ path: "C:\\notes", exists: true, writable: true }], askWrite: true, web: true, askWeb: true, shell: true, askShell: true, shellName: "PowerShell 7", shellCwd: "C:\\notes", backupDir: "C:\\backups" };

// ---------------- the window's end ----------------

test("without a main process that supports it, nothing is added to the page", T, async () => {
  const h = await load();
  assert.equal(h.run("typeof window.Remote"), "undefined");
  assert.equal(h.doc.getElementById("remoteSection"), null);
  assert.deepEqual(h.log.errors, []);
});

test("the window says it is ready, and publishes nothing until a phone is connected", T, async () => {
  const h = await seeded([chat(1)]);
  assert.equal(h.log.remoteReady, 1);
  await h.send("hello");
  await flush(h);
  assert.equal(pubs(h).length, 0, "nobody is watching");
  await connect(h, 0);
  await h.send("again");
  await flush(h);
  assert.equal(pubs(h).length, 0, "zero phones is nobody");
  await connect(h, 1);
  assert.equal(pubs(h).length, 1, "a phone that connects gets the whole view at once");
  assert.equal(last(h).kind, "full");
});

test("what a phone is shown at first: the status, the chat list and the open chat", T, async () => {
  const h = await seeded([chat(1), chat(2)]);
  await connect(h);
  const v = last(h);
  assert.deepEqual(Object.keys(v).sort(), ["ask", "chat", "chats", "current", "kind", "rev", "status"]);
  assert.equal(v.rev, 1);
  assert.deepEqual(v.status, { connected: true, server: "127.0.0.1:8080", model: "m1", generating: false });
  assert.deepEqual(v.chats, [{ id: 1, title: "Chat 1", n: 2, at: 1 }, { id: 2, title: "Chat 2", n: 2, at: 2 }]);
  assert.equal(v.current, null, "no chat is open yet");
  assert.equal(v.chat, null);
  assert.equal(v.ask, null);
  const r = await command(h, "select", { chat: 2 });
  assert.deepEqual(r, { id: r.id, ok: true, error: "" });
  await flush(h);
  const w = last(h);
  assert.equal(w.kind, "full", "another chat is a whole new view");
  assert.equal(w.rev, 2);
  assert.equal(w.current, 2);
  assert.deepEqual(w.chat, { id: 2, title: "Chat 2", model: "m1", first: 0, total: 2, messages: [{ i: 0, role: "user", text: "hello 2" }, { i: 1, role: "assistant", text: "hi there", model: "m1" }] });
});

test("a message is shown with its thinking, error, marks, attachments and tool steps; a tool's own message is not a message", T, async () => {
  const long = "x".repeat(200000 + 1234);
  const msgs = [
    { role: "user", content: "look at these", images: [{ url: "data:image/png;base64,AAAA" }, { url: "data:image/png;base64,BBBB" }], files: [{ name: "a.pdf", path: "C:\\docs\\a.pdf" }, { path: "C:\\docs\\b.docx" }] },
    { role: "assistant", content: "Reading.", reasoning: "I should read it", model: "m1", toolCalls: [call("c1", "read_file", { path: "C:\\notes\\a.txt" }), call("c2", "read_file", { path: "C:\\notes\\b.txt" }), call("c3", "read_file", { path: "C:\\notes\\c.txt" })] },
    { role: "tool", toolCallId: "c1", name: "read_file", content: "SECRET FILE TEXT", ok: true, summary: "Read 2 lines" },
    { role: "tool", toolCallId: "c2", name: "read_file", content: "Error: no", ok: false, summary: "Failed" },
    { role: "tool", toolCallId: "c3", name: "read_file", content: "The user declined", ok: false, summary: "Declined" },
    { role: "assistant", content: long, model: "m1", alt: true, incomplete: "length", error: "Boom", ms: 4200 },
    { role: "user", content: "short" },
  ];
  const h = await seeded([chat(1, { messages: msgs })]);
  await connect(h);
  await command(h, "select", { chat: 1 });
  await flush(h);
  const v = last(h).chat;
  assert.equal(v.total, 7, "the count is of stored messages, tool results included");
  assert.deepEqual(v.messages.map((m) => m.i), [0, 1, 5, 6], "indexes are the stored ones, so the three tool results leave gaps");
  const [u, a, b, c] = v.messages;
  assert.deepEqual(u, { i: 0, role: "user", text: "look at these", images: 2, files: ["a.pdf", "b.docx"] });
  assert.equal(a.thinking, "I should read it");
  assert.deepEqual(a.steps.map((s) => [s.id, s.state, s.note]), [["c1", "ok", "Read 2 lines"], ["c2", "err", "Failed"], ["c3", "off", "Declined"]]);
  assert.equal(a.steps[0].desc, "Read C:\\notes\\a.txt");
  assert.equal(JSON.stringify(last(h)).includes("SECRET FILE TEXT"), false, "what a tool returned is never sent");
  assert.equal(b.text.length, 200000);
  assert.equal(b.cut, 1234);
  assert.equal(b.alt, true);
  assert.equal(b.incomplete, "length");
  assert.equal(b.error, "Boom");
  assert.equal(b.ms, 4200);
  assert.deepEqual(c, { i: 6, role: "user", text: "short" });
});

test("a very long chat sends the newest messages and says where it starts; the chat list stops at 300", T, async () => {
  const msgs = [];
  for (let i = 0; i < 20; i++) msgs.push({ role: i % 2 ? "assistant" : "user", content: String(i % 10).repeat(200000) });
  const many = [];
  for (let i = 1; i <= 350; i++) many.push(i === 1 ? chat(i, { messages: msgs }) : chat(i));
  const h = await seeded(many);
  await connect(h);
  assert.equal(last(h).chats.length, 300);
  await command(h, "select", { chat: 1 });
  await flush(h);
  const v = last(h).chat;
  assert.equal(v.total, 20);
  assert.equal(v.first, 5, "3,000,000 characters of the newest 15 messages");
  assert.equal(v.messages.length, 15);
  assert.equal(v.messages[0].i, 5);
  assert.equal(v.messages[14].i, 19);
});

test("while a reply is written, only what changed is sent: the messages from the first that differs, and the status", T, async () => {
  const h = await seeded([chat(1)]);
  await connect(h);
  await command(h, "select", { chat: 1 });
  await flush(h);
  const before = pubs(h).length;
  await h.send("what is 2+2?");
  await flush(h);
  const a = last(h);
  assert.equal(pubs(h).length, before + 1);
  assert.equal(a.kind, "patch");
  assert.deepEqual(Object.keys(a).sort(), ["chat", "chats", "kind", "rev", "status"]);
  assert.equal(a.status.generating, true);
  assert.equal(a.chats[0].n, 4, "the list shows the new count");
  assert.equal(a.chat.from, 2, "the first new message");
  assert.equal(a.chat.total, 4);
  assert.deepEqual(a.chat.messages.map((m) => [m.i, m.role, m.text, !!m.live]), [[2, "user", "what is 2+2?", false], [3, "assistant", "", true]]);

  h.token("Four");
  await flush(h);
  const b = last(h);
  assert.equal(b.rev, a.rev + 1, "one revision after another");
  assert.deepEqual(Object.keys(b).sort(), ["chat", "kind", "rev"], "no status or list when they did not change");
  assert.equal(b.chat.from, 3, "only the reply changed");
  assert.deepEqual(b.chat.messages.map((m) => [m.i, m.text, !!m.live]), [[3, "Four", true]]);

  h.token(".");
  await h.done();
  await flush(h);
  const c = last(h);
  assert.equal(c.status.generating, false);
  assert.deepEqual(c.chat.messages.map((m) => [m.i, m.text, !!m.live]), [[3, "Four.", false]]);
  const n = pubs(h).length;
  await flush(h);
  assert.equal(pubs(h).length, n, "nothing changed, nothing is sent");
});

test("many changes within a moment are one update; an update with nothing new is not sent", T, async () => {
  const h = await seeded([chat(1)]);
  await connect(h);
  const n = pubs(h).length;
  for (let i = 0; i < 50; i++) h.run("window.Remote.changed()");
  await flush(h);
  assert.equal(pubs(h).length, n, "changed() with no real change publishes nothing");
  await command(h, "select", { chat: 1 });
  for (let i = 0; i < 50; i++) h.run("window.Remote.changed()");
  await flush(h);
  assert.equal(pubs(h).length, n + 1, "the select is one full view, however often changed() was called");
});

test("regenerating shortens the chat: the phone is sent the new reply from where the old one began", T, async () => {
  const h = await seeded([chat(1)]);
  await connect(h);
  await command(h, "select", { chat: 1 });
  await flush(h);
  const r = await command(h, "regenerate");
  assert.equal(r.ok, true);
  await flush(h);
  const p = last(h);
  assert.equal(p.kind, "patch");
  assert.equal(p.chat.from, 1);
  assert.equal(p.chat.total, 2);
  assert.deepEqual(p.chat.messages.map((m) => [m.i, m.role, !!m.live]), [[1, "assistant", true]]);
  assert.equal(h.log.startChat.length, 1);
});

test("a title change and a new chat reach the phone; going to no chat is a full view", T, async () => {
  const h = await seeded([chat(1)]);
  await connect(h);
  await command(h, "select", { chat: 1 });
  await flush(h);
  h.run("conversations[0].title = 'Renamed'; renderConvList()");
  await flush(h);
  const t = last(h);
  assert.equal(t.kind, "patch");
  assert.equal(t.chat.title, "Renamed");
  assert.equal("from" in t.chat, false, "no message changed");
  assert.equal(t.chats[0].title, "Renamed");
  const r = await command(h, "new");
  assert.equal(r.ok, true);
  await flush(h);
  const n = last(h);
  assert.equal(n.kind, "full");
  assert.equal(n.current, null);
  assert.equal(n.chat, null);
});

test("a phone that connects later is given the whole view again, and a phone count of zero stops it", T, async () => {
  const h = await seeded([chat(1)]);
  await connect(h);
  await command(h, "select", { chat: 1 });
  await flush(h);
  const full = pubs(h).length;
  await connect(h, 2);
  assert.equal(pubs(h).length, full + 1);
  assert.equal(last(h).kind, "full", "a second phone needs everything, and so do the first");
  assert.equal(last(h).chat.id, 1);
  await connect(h, 0);
  await h.send("quiet");
  await flush(h);
  assert.equal(pubs(h).length, full + 1, "no phone, no work");
  await connect(h, 1);
  assert.equal(last(h).kind, "full");
  assert.equal(last(h).chat.total, 4);
  const snap = await command(h, "snapshot");
  assert.equal(snap.ok, true);
  assert.equal(last(h).kind, "full", "a phone that missed an update asks for the whole view");
  assert.equal(last(h).rev, pubs(h).length, "revisions only go up");
});

// ---------------- what a phone may ask for ----------------

test("select: refused while a reply is written, and for a chat that is not there; otherwise the chat opens in the window too", T, async () => {
  const h = await seeded([chat(1), chat(2)]);
  await connect(h);
  assert.deepEqual(await command(h, "select", { chat: 99 }), { id: 1000, ok: false, error: "That chat is not there any more." });
  assert.equal((await command(h, "select", { chat: 2 })).ok, true);
  assert.equal(h.conv().id, 2, "the window shows it, as the phone does");
  assert.equal((await command(h, "select", { chat: "2" })).ok, true, "an id written as text is the same chat");
  assert.equal((await command(h, "select")).ok, false, "no chat named");
  await h.send("go");
  assert.equal(h.generating(), true);
  const busy = await command(h, "select", { chat: 1 });
  assert.equal(busy.ok, false);
  assert.match(busy.error, /reply is being written/);
  assert.equal(h.conv().id, 2, "and the window stayed where it was");
});

test("send: the same path as the Send button; refused while busy, with no model, or with nothing to send", T, async () => {
  const h = await seeded([chat(1)]);
  await connect(h);
  await command(h, "select", { chat: 1 });
  assert.equal((await command(h, "send", { text: "   \n  " })).ok, false);
  assert.match((await command(h, "send", { text: "" })).error, /nothing to send/i);
  assert.equal(h.log.startChat.length, 0);
  const ok = await command(h, "send", { text: "  hello from the phone  " });
  assert.equal(ok.ok, true);
  assert.equal(h.log.startChat.length, 1, "the model is asked");
  const msgs = h.conv().messages;
  assert.deepEqual(msgs[msgs.length - 2], { role: "user", content: "hello from the phone" }, "the text is trimmed, and it is one user message");
  assert.equal(msgs[msgs.length - 1].role, "assistant", "and the reply is started");
  assert.equal(h.doc.getElementById("input").value, "", "the window's own message box is not touched");
  const busy = await command(h, "send", { text: "again" });
  assert.equal(busy.ok, false);
  assert.match(busy.error, /already being written/);
  assert.equal(h.log.startChat.length, 1);
  await flush(h);
  assert.equal(last(h).status.generating, true);
});

test("send with no chat open makes one, named from the text, and the phone is shown it", T, async () => {
  const h = await seeded([]);
  await connect(h);
  assert.equal((await command(h, "send", { text: "Design primers for TP53\nwith a Tm of 60" })).ok, true);
  assert.equal(h.conv().title, "Design primers for TP53");
  await flush(h);
  assert.equal(last(h).current, h.conv().id);
  assert.equal(last(h).chat.messages[0].text, "Design primers for TP53\nwith a Tm of 60");
});

test("send needs a model: with none connected the phone is told, and the window's Settings do not open", T, async () => {
  const h = await seeded([chat(1)], { server: { baseUrl: "", backend: "", models: [] } });
  await connect(h);
  const r = await command(h, "send", { text: "hello" });
  assert.equal(r.ok, false);
  assert.match(r.error, /no model/i);
  assert.equal(h.log.startChat.length, 0);
  await command(h, "select", { chat: 1 });
  const again = await command(h, "regenerate");
  assert.equal(again.ok, false);
  assert.match(again.error, /no model/i);
  assert.equal(h.doc.getElementById("settingsOverlay").classList.contains("hidden"), true, "no dialog opens on the PC for a command from the phone");
  assert.equal(last(h).status.connected, false, "a server with no model cannot be written to");
  assert.equal(last(h).status.model, "");
});

test("stop ends the reply that is written, and says so when there is none; regenerate needs a reply to write again", T, async () => {
  const h = await seeded([chat(1)]);
  await connect(h);
  await command(h, "select", { chat: 1 });
  const idle = await command(h, "stop");
  assert.equal(idle.ok, false);
  assert.match(idle.error, /nothing is being written/i);
  await h.send("write something long");
  h.token("part");
  const r = await command(h, "stop");
  assert.equal(r.ok, true);
  assert.equal(h.log.stopChat.length, 1, "the same Stop the button makes");
  const none = await seeded([]);
  await connect(none);
  assert.match((await command(none, "regenerate")).error, /no reply to write again/i);
  const busy = await seeded([chat(1)]);
  await connect(busy);
  await command(busy, "select", { chat: 1 });
  await busy.send("x");
  assert.match((await command(busy, "regenerate")).error, /being written/);
  assert.match((await command(busy, "new")).error, /being written/);
});

test("a command the window does not know, or one that fails, is answered with an error and never thrown", T, async () => {
  const h = await seeded([chat(1)]);
  await connect(h);
  for (const cmd of ["tools:run", "run_command", "constructor", "__proto__", "hasOwnProperty", "toString", "", undefined, 5]) {
    const r = await command(h, cmd);
    assert.equal(r.ok, false, String(cmd));
    assert.match(r.error, /not known/, String(cmd));
  }
  h.run("renderConvList = function () { throw new Error('page broke'); }");
  const r = await command(h, "select", { chat: 1 });
  assert.equal(r.ok, false);
  assert.match(r.error, /page broke/);
  h.cbs.remoteCommand(null);
  h.cbs.remoteCommand("x");
  h.cbs.remoteCommand(undefined);
  await h.settle();
  assert.equal(h.log.remoteReplies.length, 10, "garbage is dropped without an answer or a crash");
});

// ---------------- tool steps and the approval card ----------------

async function asking(opts) {
  const h = await seeded([], Object.assign({ tools: ALL }, opts));
  await connect(h);
  await h.send("read the notes");
  await h.done([call("c1", "read_file", { path: "C:\\notes\\a.txt" })]);
  await flush(h);
  return h;
}

test("the card that waits is shown to the phone as data: what it asks, its rows, its warnings", T, async () => {
  const h = await asking();
  const ask = last(h).ask;
  assert.equal(ask.callId, "c1");
  assert.equal(ask.kind, "read");
  assert.equal(ask.tool, "read_file");
  assert.equal(ask.question, "Allow the model to read this file?");
  assert.deepEqual(ask.rows, [["File", "C:\\notes\\a.txt"]]);
  assert.deepEqual(ask.blocks, []);
  assert.deepEqual(ask.warnings, []);
  assert.equal(ask.args, "path: C:\\notes\\a.txt");
  assert.equal(typeof ask.askedAt, "number");
  const step = last(h).chat.messages.slice(-1)[0].steps;
  assert.deepEqual(step, [{ id: "c1", desc: "Read C:\\notes\\a.txt", state: "ask", note: "waiting for you" }]);
  assert.equal(h.cards().length, 1, "the same card is open on the PC");
  assert.equal(h.generating(), true);
});

test("a write card carries its warnings and text for the phone to read, and a command card its command", T, async () => {
  const h = await seeded([], { tools: ALL });
  await connect(h);
  await h.send("save it");
  await h.done([call("w1", "write_file", { path: "C:\\notes\\new.txt", content: "line one\nline two", overwrite: true })]);
  await flush(h);
  const w = last(h).ask;
  assert.equal(w.kind, "write");
  assert.match(w.question, /replace this file/i);
  assert.deepEqual(w.rows.map((r) => r[0]), ["File", "Now", "New"]);
  assert.deepEqual(w.blocks.map((b) => b.cap), ["What changes in the file:"]);
  assert.match(w.blocks[0].text, /\+ line one/, "what would be written");
  await h.choose("Deny");
  await h.done([call("s1", "run_command", { command: "Get-ChildItem C:\\notes" })]);
  await flush(h);
  const s = last(h).ask;
  assert.equal(s.kind, "shell");
  assert.equal(s.callId, "s1");
  assert.ok(s.blocks.some((b) => /Get-ChildItem/.test(b.text)) || s.rows.some((r) => /Get-ChildItem/.test(r[1])), "the command is shown");
  assert.ok(s.warnings.some((x) => /runs with your permissions/.test(x)), "and the warning that goes with a command");
});

test("Allow from the phone: refused at once (the card's own wait), then runs the call as the Allow button does", T, async () => {
  const h = await asking();
  const early = await command(h, "answer", { callId: "c1", choice: "once" });
  assert.equal(early.ok, false);
  assert.match(early.error, /only just come up/i);
  assert.equal(h.log.runTool.length, 0);
  await h.sleep(700);
  const ok = await command(h, "answer", { callId: "c1", choice: "once" });
  assert.equal(ok.ok, true);
  assert.equal(h.log.runTool.length, 1);
  assert.equal(h.log.runTool[0].name, "read_file");
  assert.equal(h.cards().length, 0, "the card closed on the PC too");
  await h.finishRun({ ok: true, text: "alpha\nbeta", summary: "Read 2 lines" });
  await flush(h);
  assert.equal(last(h).ask, null);
  const withSteps = last(h).chat.messages.find((m) => m.steps);
  assert.deepEqual(withSteps.steps.map((s) => [s.state, s.note]), [["ok", "Read 2 lines"]]);
});

test("Deny from the phone declines the call; 'for this chat' and 'stop' are never taken from a phone", T, async () => {
  const h = await asking();
  await h.sleep(700);
  for (const choice of ["chat", "stop", "Allow", "deny ", "", undefined, 1, null]) {
    const r = await command(h, "answer", { callId: "c1", choice });
    assert.equal(r.ok, false, String(choice));
    assert.match(r.error, /not offered/, String(choice));
  }
  assert.equal(h.cards().length, 1, "the card is still open");
  assert.equal(h.log.runTool.length, 0);
  const no = await command(h, "answer", { callId: "c1", choice: "deny" });
  assert.equal(no.ok, true);
  assert.equal(h.log.runTool.length, 0);
  const t = h.conv().messages.filter((m) => m.role === "tool");
  assert.equal(t.length, 1);
  assert.match(t[0].content, /declined/i);
  assert.equal(h.log.startChat.length, 2, "the model is asked again with the refusal");
});

test("an answer for a card that is not open is refused: another call, a closed card, a card answered on the PC", T, async () => {
  const h = await asking();
  await h.sleep(700);
  for (const callId of ["c2", "", undefined, 5, "C1", "c1 ", {}]) {
    const r = await command(h, "answer", { callId, choice: "once" });
    assert.equal(r.ok, false, JSON.stringify(callId));
  }
  assert.equal(h.log.runTool.length, 0, "no wrong card was answered");
  await h.choose("Deny"); // on the PC
  await flush(h);
  assert.equal(last(h).ask, null, "the phone is told the card is gone");
  const late = await command(h, "answer", { callId: "c1", choice: "once" });
  assert.equal(late.ok, false);
  assert.match(late.error, /no longer open|no question/i);
  assert.equal(h.log.runTool.length, 0);
  const none = await seeded([]);
  await connect(none);
  assert.match((await command(none, "answer", { callId: "c1", choice: "once" })).error, /no question open/i);
});

test("with tools off the window does not even have the answer command", T, async () => {
  const h = await seeded([chat(1)], { tools: { enabled: false, ask: true, roots: [] } });
  await connect(h);
  assert.equal(last(h).ask, null);
  const r = await command(h, "answer", { callId: "c1", choice: "once" });
  assert.equal(r.ok, false);
  assert.equal(h.log.runTool.length, 0);
});

test("a tool run is never started by a phone's command, whatever it is called", T, async () => {
  const h = await seeded([chat(1)], { tools: ALL });
  await connect(h);
  for (const cmd of ["runTool", "run_tool", "tools:run", "tools:check", "checkTool", "run_command", "read_file", "write_file", "fetch_url"]) {
    const r = await command(h, cmd, { name: "run_command", args: { command: "calc" }, path: "C:\\x", callId: "c1", choice: "once" });
    assert.equal(r.ok, false, cmd);
  }
  assert.equal(h.log.runTool.length, 0);
  assert.equal(h.log.checkTool.length, 0);
});

// ---------------- Settings > Remote control ----------------

const rc = (h, id) => h.doc.getElementById(id);
const change = async (h, id) => { rc(h, id).dispatchEvent(makeEvent("change")); await h.settle(); };
const click = async (h, id) => { rc(h, id).click(); await h.settle(); };
const sectionButtons = (h, boxId) => rc(h, boxId).querySelectorAll("button").map((b) => b.textContent);

test("the Settings section is there, before the Done row, and off until it is turned on", T, async () => {
  const h = await load({ remote: { state: { enabled: false, reach: "local", port: 8731, running: false, urls: [], error: "", tailnet: [], pairing: null, devices: [], clients: 0, up: true } } });
  assert.ok(rc(h, "remoteSection"));
  const card = rc(h, "settingsCard");
  const ids = card.children.map((c) => c.id || c.className);
  assert.ok(ids.indexOf("remoteSection") < ids.indexOf("btnrow end"), "before the Done row: " + ids.join());
  assert.equal(rc(h, "remoteOn").checked, false);
  assert.equal(rc(h, "remoteBody").classList.contains("hidden"), true);
  assert.equal(rc(h, "remotePair").disabled, true);
  rc(h, "remoteOn").checked = true;
  await change(h, "remoteOn");
  assert.deepEqual(h.log.remoteSets, [{ enabled: true }]);
  assert.equal(rc(h, "remoteBody").classList.contains("hidden"), false);
  assert.match(rc(h, "remoteNote").textContent, /Starting/);
  assert.equal(rc(h, "remotePair").disabled, true, "not until the server runs");
  h.cbs.remoteState({ enabled: true, reach: "local", port: 8731, running: true, urls: ["http://127.0.0.1:8731/"], error: "", tailnet: [], pairing: null, devices: [], clients: 0, up: false });
  await h.settle();
  assert.equal(rc(h, "remotePair").disabled, false);
  assert.match(rc(h, "remoteNote").textContent, /window is not ready/);
  assert.deepEqual(rc(h, "remoteUrls").querySelectorAll("code").map((c) => c.textContent), ["http://127.0.0.1:8731/"]);
});

test("pairing: the choices are passed on, the code is shown with what the device may do, and Cancel closes it", T, async () => {
  const h = await load({ remote: ON() });
  // the fake page does not read a checkbox's "checked" attribute, so the markup is checked here and the boxes set by hand
  assert.match(rc(h, "remoteSection").innerHTML, /id="remoteTools" type="checkbox" checked/, "both permissions are on by default");
  assert.match(rc(h, "remoteSection").innerHTML, /id="remoteCommands" type="checkbox" checked/);
  rc(h, "remoteTools").checked = true;
  rc(h, "remoteCommands").checked = true;
  await click(h, "remotePair");
  assert.deepEqual(h.log.remotePairs, [{ tools: true, commands: true }]);
  assert.equal(rc(h, "remotePairBox").classList.contains("hidden"), false);
  assert.equal(rc(h, "remotePairBox").querySelector(".rc-code").textContent, "ABCD-EFGH");
  assert.match(rc(h, "remotePairBox").textContent, /allow commands/);
  assert.match(rc(h, "remotePairBox").textContent, /five tries/);
  await click(h, "remotePair"); // another code replaces it
  assert.equal(h.log.remotePairs.length, 2);
  assert.deepEqual(sectionButtons(h, "remotePairBox"), ["Cancel"]);
  rc(h, "remotePairBox").querySelector("button").click();
  await h.settle();
  assert.equal(h.log.remoteCancels, 1);
  assert.equal(rc(h, "remotePairBox").classList.contains("hidden"), true);

  rc(h, "remoteCommands").checked = false;
  await click(h, "remotePair");
  assert.deepEqual(h.log.remotePairs[2], { tools: true, commands: false });
  assert.match(rc(h, "remotePairBox").textContent, /not commands/);
  rc(h, "remoteTools").checked = false;
  await change(h, "remoteTools");
  assert.equal(rc(h, "remoteCommands").disabled, true, "commands need tools");
  rc(h, "remoteCommands").checked = true; // left checked, but tools are off
  await click(h, "remotePair");
  assert.deepEqual(h.log.remotePairs[3], { tools: false, commands: false });
  assert.match(rc(h, "remotePairBox").textContent, /chat only/);
});

test("a pairing that cannot start says why", T, async () => {
  const remote = ON();
  remote.pairResult = { ok: false, error: "Port 8731 is in use by another program." };
  const h = await load({ remote });
  await click(h, "remotePair");
  assert.equal(rc(h, "remoteNote").textContent, "Port 8731 is in use by another program.");
  assert.equal(rc(h, "remotePairBox").classList.contains("hidden"), true);
});

test("the pairing address shown to type is the private one when there is one", T, async () => {
  const remote = ON();
  remote.state.urls = ["http://127.0.0.1:8731/", "http://100.101.102.103:8731/"];
  remote.state.reach = "private";
  remote.state.tailnet = ["100.101.102.103"];
  const h = await load({ remote });
  await click(h, "remotePair");
  const text = rc(h, "remotePairBox").textContent;
  assert.match(text, /http:\/\/100\.101\.102\.103:8731\//);
  assert.equal(/open http:\/\/127\.0\.0\.1/.test(text), false, "the loopback address is no use on a phone");
});

test("the devices are listed with what each may do; Remove and Remove all go through the main process", T, async () => {
  const remote = ON();
  remote.state.devices = [
    { id: "a1", name: "Lior's phone", createdAt: 1700000000000, lastSeen: 1700000500000, tools: true, commands: true, online: true },
    { id: "b2", name: "Tablet", createdAt: 1700000000000, lastSeen: 0, tools: false, commands: false, online: false },
  ];
  const h = await load({ remote });
  const text = rc(h, "remoteDevices").textContent;
  assert.match(text, /Lior's phone  \(connected\)/);
  assert.match(text, /Tablet/);
  assert.match(text, /allow commands/);
  assert.match(text, /chat only/);
  assert.match(text, /last seen never/);
  assert.deepEqual(sectionButtons(h, "remoteDevices"), ["Remove", "Remove", "Remove all"]);
  rc(h, "remoteDevices").querySelectorAll("button")[1].click();
  await h.settle();
  assert.deepEqual(h.log.remoteRevokes, ["b2"]);
  assert.equal(/Tablet/.test(rc(h, "remoteDevices").textContent), false);
  assert.deepEqual(sectionButtons(h, "remoteDevices"), ["Remove"], "one device: no Remove all");
  rc(h, "remoteDevices").querySelectorAll("button")[0].click();
  await h.settle();
  assert.match(rc(h, "remoteDevices").textContent, /No device is paired/);
});

test("the port and the reach are changed only to values the server accepts; a bad port goes back", T, async () => {
  const h = await load({ remote: ON() });
  rc(h, "remotePort").value = "80";
  await change(h, "remotePort");
  rc(h, "remotePort").value = "70000";
  await change(h, "remotePort");
  rc(h, "remotePort").value = "9000.5";
  await change(h, "remotePort");
  rc(h, "remotePort").value = "abc";
  await change(h, "remotePort");
  assert.deepEqual(h.log.remoteSets, [], "none of those was sent");
  assert.equal(rc(h, "remotePort").value, "8731", "the box shows the port in use again");
  rc(h, "remotePort").value = "9000";
  await change(h, "remotePort");
  assert.deepEqual(h.log.remoteSets, [{ port: 9000 }]);
  rc(h, "remoteReach").value = "private";
  await change(h, "remoteReach");
  assert.deepEqual(h.log.remoteSets[1], { reach: "private" });
  assert.match(rc(h, "remoteNote").textContent, /Install Tailscale/, "with no Tailscale address the note says what to do");
  h.cbs.remoteState({ enabled: true, reach: "private", port: 9000, running: true, urls: ["http://127.0.0.1:9000/", "http://100.64.0.9:9000/"], error: "", tailnet: ["100.64.0.9"], pairing: null, devices: [], clients: 2, up: true });
  await h.settle();
  assert.match(rc(h, "remoteNote").textContent, /2 pages are open/);
  assert.equal(rc(h, "remoteUrls").querySelectorAll("code").length, 2);
});

test("an error from the server is shown where the note is, and a URL can be copied", T, async () => {
  const h = await load({ remote: ON() });
  h.cbs.remoteState({ enabled: true, reach: "local", port: 8731, running: false, urls: [], error: "Port 8731 is in use by another program. Choose another port.", tailnet: [], pairing: null, devices: [], clients: 0, up: true });
  await h.settle();
  assert.match(rc(h, "remoteNote").textContent, /in use by another program/);
  assert.equal(rc(h, "remotePair").disabled, true);
  h.cbs.remoteState({ enabled: true, reach: "local", port: 8731, running: true, urls: ["http://127.0.0.1:8731/"], error: "", tailnet: [], pairing: null, devices: [], clients: 1, up: true });
  await h.settle();
  const copy = rc(h, "remoteUrls").querySelector("button");
  copy.click();
  assert.equal(copy.textContent, "Copied");
  h.cbs.remoteState(null);
  h.cbs.remoteState("junk");
  await h.settle();
  assert.deepEqual(h.log.errors, []);
});

// ---------------- what was found in review ----------------

const FULL = { tools: true, commands: true };
const CHATONLY = { tools: false, commands: false };

test("a turn a chat-only phone starts asks on the PC for every tool call, also when the PC is set to run them without asking", T, async () => {
  const noAsk = Object.assign({}, ALL, { ask: false, askWrite: false, askWeb: false, askShell: false, auto: true });
  const h = await seeded([chat(1)], { tools: noAsk });
  await connect(h);
  await command(h, "select", { chat: 1 });
  // the same call, typed on the PC: it runs without a card
  await h.send("read it");
  await h.done([call("p1", "read_file", { path: "C:\\notes\\a.txt" })]);
  assert.equal(h.cards().length, 0, "set to run without asking: no card");
  assert.equal(h.log.runTool.length, 1);
  await h.finishRun({ ok: true, text: "x", summary: "Read" });
  await h.done(null, { text: "done" });
  assert.equal(h.generating(), false);

  // from a phone that may only chat
  assert.equal((await command(h, "send", { text: "read it again", perm: CHATONLY })).ok, true);
  await h.done([call("p2", "read_file", { path: "C:\\notes\\a.txt" })]);
  await flush(h);
  assert.equal(h.cards().length, 1, "a card is up on the PC");
  assert.equal(h.log.runTool.length, 1, "and nothing ran");
  assert.equal(last(h).ask.callId, "p2", "the phone sees it, and cannot answer it");
});

test("a phone that may use tools but not commands: files and the library run as set, a command asks on the PC", T, async () => {
  const noAsk = Object.assign({}, ALL, { ask: false, askWrite: false, askWeb: false, askShell: false, auto: true });
  const h = await seeded([chat(1)], { tools: noAsk });
  await connect(h);
  await command(h, "select", { chat: 1 });
  assert.equal((await command(h, "send", { text: "go", perm: { tools: true, commands: false } })).ok, true);
  await h.done([call("q1", "read_file", { path: "C:\\notes\\a.txt" })]);
  assert.equal(h.cards().length, 0, "a read runs: the device may use tools");
  await h.finishRun({ ok: true, text: "x", summary: "Read" });
  await h.done([call("q2", "run_command", { command: "dir" })]);
  await flush(h);
  assert.equal(h.cards().length, 1, "a command asks, as this device may not run commands");
  assert.equal(last(h).ask.kind, "shell");
});

test("a command with no word of what the device may do is run as a chat-only device's", T, async () => {
  const noAsk = Object.assign({}, ALL, { ask: false, auto: true });
  const h = await seeded([chat(1)], { tools: noAsk });
  await connect(h);
  await command(h, "select", { chat: 1 });
  assert.equal((await command(h, "send", { text: "go" })).ok, true);
  await h.done([call("r1", "read_file", { path: "C:\\notes\\a.txt" })]);
  await flush(h);
  assert.equal(h.cards().length, 1, "no perm: asked");
});

test("the limit ends with the turn: the next turn, typed on the PC, is the PC's own", T, async () => {
  const noAsk = Object.assign({}, ALL, { ask: false, auto: true });
  const h = await seeded([chat(1)], { tools: noAsk });
  await connect(h);
  await command(h, "select", { chat: 1 });
  assert.equal((await command(h, "send", { text: "hello", perm: CHATONLY })).ok, true);
  await h.done(null, { text: "hi" });
  assert.equal(h.generating(), false);
  await h.send("read it");
  await h.done([call("s1", "read_file", { path: "C:\\notes\\a.txt" })]);
  assert.equal(h.cards().length, 0, "the PC's own turn runs without a card");
  assert.equal(h.log.runTool.length, 1);
});

test("a send that does not start leaves no limit behind", T, async () => {
  const noAsk = Object.assign({}, ALL, { ask: false, auto: true });
  const h = await seeded([chat(1)], { tools: noAsk, server: { baseUrl: "", backend: "", models: [] } });
  await connect(h);
  await command(h, "select", { chat: 1 });
  assert.equal((await command(h, "send", { text: "hello", perm: CHATONLY })).ok, false);
  assert.equal(h.run("(function(){ try { return typeof window.FileAccess.limitTurn; } catch (e) { return 'x'; } })()"), "function");
  assert.equal(h.cards().length, 0);
});

test("a command meant for the chat the phone was looking at is not run on another one", T, async () => {
  const h = await seeded([chat(1), chat(2)]);
  await connect(h);
  await command(h, "select", { chat: 1 });
  const wrong = await command(h, "send", { text: "for chat 2", chat: 2, perm: FULL });
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /not the one you are looking at/);
  assert.equal(h.log.startChat.length, 0);
  const wrongR = await command(h, "regenerate", { chat: 2, perm: FULL });
  assert.equal(wrongR.ok, false);
  assert.equal(h.log.startChat.length, 0);
  const right = await command(h, "send", { text: "for chat 1", chat: 1, perm: FULL });
  assert.equal(right.ok, true, right.error);
  assert.equal(h.log.startChat.length, 1);
  assert.equal(h.conv().id, 1);
});

test("a phone does not pull the ground from under what is being done on the PC: an edit, a rename, the Prompt window, Settings", T, async () => {
  const h = await seeded([chat(1), chat(2)]);
  await connect(h);
  await command(h, "select", { chat: 1 });
  // a message being edited
  const box = h.doc.createElement("div");
  box.className = "edit-box";
  h.doc.body.appendChild(box);
  for (const c of [["send", { text: "x", perm: FULL }], ["select", { chat: 2 }], ["new", {}], ["regenerate", { perm: FULL }]]) {
    const r = await command(h, c[0], c[1]);
    assert.equal(r.ok, false, c[0]);
    assert.match(r.error, /edited on the PC/, c[0]);
  }
  assert.equal(h.log.startChat.length, 0);
  assert.equal(h.conv().id, 1);
  box.remove();
  // a chat being renamed: it may be sent to, but the open chat does not change
  h.run("renamingId = 1");
  assert.equal((await command(h, "select", { chat: 2 })).ok, false);
  assert.equal((await command(h, "new")).ok, false);
  h.run("renamingId = null");
  // the Settings window
  h.doc.getElementById("settingsOverlay").classList.remove("hidden");
  const s = await command(h, "select", { chat: 2 });
  assert.equal(s.ok, false);
  assert.match(s.error, /Settings or the Prompt window/);
  h.doc.getElementById("settingsOverlay").classList.add("hidden");
  assert.equal((await command(h, "select", { chat: 2 })).ok, true, "and with all closed it works");
});

test("a command that arrives after the time the phone stopped waiting is not carried out", T, async () => {
  const h = await seeded([chat(1)]);
  await connect(h);
  await command(h, "select", { chat: 1 });
  const late = await command(h, "send", { text: "too late", by: Date.now() - 1, perm: FULL });
  assert.equal(late.ok, false);
  assert.match(late.error, /too late/);
  assert.equal(h.log.startChat.length, 0);
  const inTime = await command(h, "send", { text: "in time", by: Date.now() + 15000, perm: FULL });
  assert.equal(inTime.ok, true);
  assert.equal(h.log.startChat.length, 1);
});

test("an answer is run only for the kind of card it was checked against", T, async () => {
  const h = await asking();
  await h.sleep(700);
  const wrong = await command(h, "answer", { callId: "c1", choice: "once", kind: "shell" });
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /no longer open/);
  assert.equal(h.log.runTool.length, 0);
  assert.equal(h.cards().length, 1, "the card is still open");
  const right = await command(h, "answer", { callId: "c1", choice: "once", kind: "read" });
  assert.equal(right.ok, true);
  assert.equal(h.log.runTool.length, 1);
});

test("a view counts what a message really adds: its thinking and its tool steps, and a title is cut", T, async () => {
  const msgs = [];
  for (let i = 0; i < 30; i++) msgs.push({ role: i % 2 ? "assistant" : "user", content: "y".repeat(100000), reasoning: i % 2 ? "t".repeat(50000) : "" });
  const h = await seeded([chat(1, { messages: msgs, title: "T".repeat(500) })]);
  await connect(h);
  await command(h, "select", { chat: 1 });
  await flush(h);
  const v = last(h).chat;
  assert.equal(v.title.length, 120, "the title is cut");
  assert.equal(v.total, 30);
  assert.equal(v.first, 6, "250,000 characters a pair, with the thinking: 12 pairs fit (without it all 30 messages would)");
  assert.equal(last(h).chats[0].title.length <= 121, true);
});

test("phones that connect in a burst are given one view, not one each", T, async () => {
  const h = await seeded([chat(1)]);
  h.cbs.remoteClients({ n: 1 });
  h.cbs.remoteClients({ n: 2 });
  h.cbs.remoteClients({ n: 3 });
  await h.settle();
  assert.equal(pubs(h).length, 0, "nothing is built until the short wait is over");
  await flush(h);
  assert.equal(pubs(h).length, 1);
  assert.equal(last(h).kind, "full");
  h.cbs.remoteClients({ n: 2 });
  await flush(h);
  assert.equal(pubs(h).length, 1, "a phone leaving does not build a view");
});

test("a site allowed for this chat on the PC is still asked about when a chat-only phone's turn fetches it", T, async () => {
  const web = Object.assign({}, ALL, { web: true, askWeb: true });
  const h = await seeded([chat(1)], { tools: web, autoRun: () => ({ ok: true, text: "URL: x\n\npage", summary: "Fetched" }) });
  await connect(h);
  await command(h, "select", { chat: 1 });
  await h.send("look it up");
  await h.done([call("w1", "fetch_url", { url: "https://example.com/a" })]);
  await h.choose("Allow example.com for this chat");
  await h.settle();
  await h.done(null, { text: "ok" });
  assert.equal(h.generating(), false);
  await h.send("again");
  await h.done([call("w2", "fetch_url", { url: "https://example.com/b" })]);
  assert.equal(h.cards().length, 0, "the PC's own turn: the site is allowed, no card");
  await h.done(null, { text: "ok" });
  assert.equal(h.generating(), false);
  assert.equal((await command(h, "send", { text: "from the phone", perm: CHATONLY })).ok, true);
  await h.done([call("w3", "fetch_url", { url: "https://example.com/c" })]);
  await flush(h);
  assert.equal(h.cards().length, 1, "the phone's turn: asked on the PC, as the phone may not allow it");
  assert.equal(last(h).ask.kind, "web");
});

test("a write again (regenerate) from a chat-only phone is held to the same limit", T, async () => {
  const noAsk = Object.assign({}, ALL, { ask: false, auto: true });
  const h = await seeded([chat(1)], { tools: noAsk });
  await connect(h);
  await command(h, "select", { chat: 1 });
  assert.equal((await command(h, "regenerate", { perm: CHATONLY })).ok, true);
  await h.done([call("g1", "read_file", { path: "C:\\notes\\a.txt" })]);
  await flush(h);
  assert.equal(h.cards().length, 1, "asked on the PC");
  assert.equal(h.log.runTool.length, 0);
});

test("a card forced by a chat-only phone's turn is for the PC alone: it says so, and no phone can answer it, one that holds the permission included", T, async () => {
  const noAsk = Object.assign({}, ALL, { ask: false, auto: true });
  const h = await seeded([chat(1)], { tools: noAsk });
  await connect(h);
  await command(h, "select", { chat: 1 });
  assert.equal((await command(h, "send", { text: "go", perm: CHATONLY })).ok, true);
  await h.done([call("f1", "read_file", { path: "C:\\notes\\a.txt" })]);
  await flush(h);
  assert.equal(last(h).ask.pcOnly, true, "the phones are told");
  await h.sleep(700);
  const late = await command(h, "answer", { callId: "f1", choice: "once", kind: "read" });
  assert.equal(late.ok, false);
  assert.match(late.error, /Answer it on the PC/);
  assert.equal(h.log.runTool.length, 0);
  assert.equal(h.cards().length, 1, "the card is still open");
  await h.choose("Allow");
  assert.equal(h.log.runTool.length, 1, "the PC's own button works");
});

test("a card from a turn typed on the PC (or by a phone that may) is not marked for the PC alone", T, async () => {
  const h = await asking();
  assert.equal(last(h).ask.pcOnly, false);
  const h2 = await seeded([chat(1)], { tools: Object.assign({}, ALL, { ask: false, auto: true }) });
  await connect(h2);
  await command(h2, "select", { chat: 1 });
  assert.equal((await command(h2, "send", { text: "go", perm: FULL })).ok, true);
  await h2.done([call("f2", "run_command", { command: "dir" })]);
  await flush(h2);
  assert.equal(h2.cards().length, 0, "a phone with the permissions: the PC's settings decide (Auto: runs)");
});

for (const via of ["send", "regenerate"]) {
  test("a turn that fails right after it started leaves no limit on the next turn typed on the PC (" + via + ")", T, async () => {
    const noAsk = Object.assign({}, ALL, { ask: false, auto: true });
    const h = await seeded([chat(1)], { tools: noAsk });
    await connect(h);
    await command(h, "select", { chat: 1 });
    h.run("(function(){ var o = window.ContextMeter.requestSent; window.ContextMeter.requestSent = function(){ window.ContextMeter.requestSent = o; throw new Error('boom'); }; })()");
    await command(h, via, { text: "hello", perm: CHATONLY });
    await h.settle();
    await flush(h);
    assert.equal(h.generating(), false, "the failed turn ended");
    await h.send("read it");
    await h.done([call("s1", "read_file", { path: "C:\\notes\\a.txt" })]);
    assert.equal(h.cards().length, 0, "the PC's own turn runs as the PC is set");
    assert.equal(h.log.runTool.length, 1);
  });
}
