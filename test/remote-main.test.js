"use strict";
// Remote control inside the real main.js (with a stand-in for electron): who may use its IPC, how a
// command from a phone gets to the window and its answer back, what happens when the page reloads or
// closes while a phone waits, and that quitting stops the server.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { loadMain } = require("./helpers/electron-stub");
const { until, sleep, freePort, call, stream } = require("./helpers/remote-http");
const { COOKIE } = require("../remote");

async function start(opts) {
  delete require.cache[require.resolve("../main.js")];
  const main = loadMain(opts);
  await main.ready;
  return main;
}
const sentOn = (main, channel) => main.sent.filter((s) => s.channel === channel).map((s) => s.data);

// A running app with remote control on and one paired phone that has its page open.
async function paired(t, o = {}) {
  const port = await freePort();
  const main = await start({ remoteJson: { enabled: true, port, reach: "local", devices: [] } });
  t.after(() => main.quit());
  await until(async () => (await call(port, "GET", "/api/session").catch(() => null)) !== null);
  const p = await main.invoke("remote:pair", { tools: o.tools !== false, commands: o.commands === true });
  assert.equal(p.ok, true, JSON.stringify(p));
  const r = await call(port, "POST", "/api/pair", { body: { code: p.pairing.code, name: "Phone" } });
  assert.equal(r.status, 200, r.text);
  const cookie = r.cookie[0].split(";")[0];
  if (o.ready !== false) main.emitIpc("remote:ready");
  return { main, port, cookie, token: cookie.slice(COOKIE.length + 1) };
}
const cmd = (c, body) => call(c.port, "POST", "/api/cmd", { cookie: c.cookie, body });
const main_state = async (c) => (await call(c.port, "GET", "/api/session", { cookie: c.cookie })).json;

test("remote control is off in a fresh app, and its IPC answers only the app's own window", async (t) => {
  const main = await start();
  t.after(() => main.quit());
  const s = await main.invoke("remote:get");
  assert.equal(s.enabled, false);
  assert.equal(s.running, false);
  assert.equal(s.port, 8731);
  const stranger = { id: 99, isStranger: true };
  assert.equal(await main.invokeFrom(stranger, "remote:get"), null);
  assert.equal(await main.invokeFrom(stranger, "remote:set", { enabled: true, port: await freePort() }), null);
  assert.deepEqual(await main.invokeFrom(stranger, "remote:pair", { tools: true, commands: true }), { ok: false });
  assert.equal(await main.invokeFrom(stranger, "remote:cancel-pair"), null);
  assert.equal(await main.invokeFrom(stranger, "remote:revoke", "x"), null);
  assert.equal(await main.invokeFrom(stranger, "remote:revoke-all"), null);
  main.emitIpcFrom(stranger, "remote:ready");
  main.emitIpcFrom(stranger, "remote:publish", { kind: "full", rev: 1 });
  main.emitIpcFrom(stranger, "remote:reply", { id: 1, ok: true });
  const after = await main.invoke("remote:get");
  assert.equal(after.enabled, false, "a stranger turned nothing on");
  assert.equal(after.up, false, "and did not say the window is there");
});

test("Settings turns it on and off; the page is told each change; nothing listens while it is off", async (t) => {
  const main = await start();
  t.after(() => main.quit());
  const port = await freePort();
  const on = await main.invoke("remote:set", { enabled: true, port });
  assert.equal(on.running, true);
  assert.deepEqual(on.urls, ["http://127.0.0.1:" + port + "/"]);
  assert.equal((await call(port, "GET", "/api/session")).status, 200);
  assert.ok(sentOn(main, "remote:state").some((s) => s.running === true && s.port === port), "the window was told");
  const off = await main.invoke("remote:set", { enabled: false });
  assert.equal(off.running, false);
  await assert.rejects(call(port, "GET", "/api/session"));
  const saved = JSON.parse(fs.readFileSync(path.join(main.paths.userData, "remote.json"), "utf8"));
  assert.equal(saved.enabled, false);
  assert.equal(saved.port, port);
});

test("a phone's command goes to the window as remote:cmd and the window's reply comes back to the phone", async (t) => {
  const c = await paired(t);
  const waiting = cmd(c, { cmd: "send", text: "hello from the phone" });
  const sent = await until(() => sentOn(c.main, "remote:cmd")[0]);
  assert.deepEqual(Object.keys(sent).sort(), ["by", "cmd", "id", "perm", "text"]);
  assert.deepEqual(sent.perm, { tools: true, commands: false }, "what the device may do goes with a turn it starts");
  assert.equal(sent.cmd, "send");
  assert.equal(sent.text, "hello from the phone");
  assert.equal(Number.isInteger(sent.id), true);

  // another sender's reply, a reply to nothing and a reply that is not an object change nothing
  let done = false;
  waiting.then(() => { done = true; });
  c.main.emitIpcFrom({ other: true }, "remote:reply", { id: sent.id, ok: true });
  c.main.emitIpc("remote:reply", { id: sent.id + 1000, ok: true });
  c.main.emitIpc("remote:reply", null);
  c.main.emitIpc("remote:reply", "ok");
  await sleep(100);
  assert.equal(done, false, "still waiting for the window");

  c.main.emitIpc("remote:reply", { id: sent.id, ok: true, error: "" });
  const r = await waiting;
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true });
  c.main.emitIpc("remote:reply", { id: sent.id, ok: false, error: "late" }); // a second answer to the same command is ignored

  const second = cmd(c, { cmd: "new" });
  const s2 = await until(() => sentOn(c.main, "remote:cmd")[1]);
  assert.notEqual(s2.id, sent.id, "each command has its own id");
  c.main.emitIpc("remote:reply", { id: s2.id, ok: false, error: "A reply is being written." });
  const r2 = await second;
  assert.equal(r2.status, 409);
  assert.equal(r2.json.error, "A reply is being written.");

  // a chat's id travels in its own field: it must not take the place of the command's id, which the answer is matched by
  const pick = cmd(c, { cmd: "select", id: 4242 });
  const sp = await until(() => sentOn(c.main, "remote:cmd")[2]);
  assert.equal(sp.cmd, "select");
  assert.equal(sp.chat, 4242);
  assert.notEqual(sp.id, 4242);
  c.main.emitIpc("remote:reply", { id: sp.id, ok: true });
  assert.equal((await pick).status, 200);

  const third = cmd(c, { cmd: "stop" });
  const s3 = await until(() => sentOn(c.main, "remote:cmd")[3]);
  c.main.emitIpc("remote:reply", { id: s3.id, ok: "yes", error: 5 });
  const r3 = await third;
  assert.equal(r3.status, 409, "only a true ok is a yes");
  assert.equal(r3.json.error, "That did not work.");
});

test("the window publishes only for the phones that watch: it is told how many, and is not throttled while one does", async (t) => {
  const c = await paired(t);
  assert.deepEqual(sentOn(c.main, "remote:clients").slice(-1), [{ n: 0 }], "no phone yet");
  const s = await stream(c.port, c.cookie);
  assert.equal(s.status, 200);
  await until(() => sentOn(c.main, "remote:clients").slice(-1)[0].n === 1);
  assert.equal(c.main.throttles[c.main.throttles.length - 1], false, "a window hidden in the tray keeps running while a phone watches");
  const view = { kind: "full", rev: 1, status: { connected: true, server: "h", model: "m", generating: false }, chats: [], current: null, chat: null, ask: null };
  c.main.emitIpc("remote:publish", view);
  await until(() => s.named("view").length === 1);
  assert.deepEqual(s.named("view")[0], view);
  s.close();
  await until(() => sentOn(c.main, "remote:clients").slice(-1)[0].n === 0);
  assert.equal(c.main.throttles[c.main.throttles.length - 1], true, "and it may be slowed again when none does");
});

test("an approval is checked in the main process: the card the window published, and the permission chosen when the phone was paired", async (t) => {
  const c = await paired(t, { tools: true, commands: false });
  const card = (kind, callId) => ({ kind: "full", rev: 1, status: {}, chats: [], current: null, chat: null, ask: { callId, kind, tool: "t", question: "q", rows: [], blocks: [], warnings: [], args: "", askedAt: 0 } });
  c.main.emitIpc("remote:publish", card("shell", "run-1"));
  const refused = await cmd(c, { cmd: "answer", callId: "run-1", choice: "once" });
  assert.equal(refused.status, 403, "a command card is not for a phone paired without commands");
  assert.equal(sentOn(c.main, "remote:cmd").length, 0, "and it never reached the window");
  c.main.emitIpc("remote:publish", card("read", "read-1"));
  const waiting = cmd(c, { cmd: "answer", callId: "run-1", choice: "once" });
  assert.equal((await waiting).status, 409, "the shell card is no longer the open one");
  const ok = cmd(c, { cmd: "answer", callId: "read-1", choice: "once" });
  const sent = await until(() => sentOn(c.main, "remote:cmd")[0]);
  assert.deepEqual({ cmd: sent.cmd, callId: sent.callId, choice: sent.choice }, { cmd: "answer", callId: "read-1", choice: "once" });
  c.main.emitIpc("remote:reply", { id: sent.id, ok: true });
  assert.equal((await ok).status, 200);
  const chat = await cmd(c, { cmd: "answer", callId: "read-1", choice: "chat" });
  assert.equal(chat.status, 400, "'allow for this chat' is never offered to a phone");
});

test("a page that reloads, crashes or closes leaves no phone waiting, and the phones are told the window is gone", async (t) => {
  const c = await paired(t);
  const s = await stream(c.port, c.cookie);
  await until(() => s.named("hello").length === 1);
  assert.equal((await main_state(c)).up, true);

  // a navigation inside the page (a hash change, a pushed state) is not a reload
  c.main.emitWebContents("did-start-navigation", { isMainFrame: true, isSameDocument: true });
  c.main.emitWebContents("did-start-navigation", { isMainFrame: false, isSameDocument: false });
  assert.equal((await main_state(c)).up, true);

  const waiting = cmd(c, { cmd: "new" });
  await until(() => sentOn(c.main, "remote:cmd").length === 1);
  c.main.emitWebContents("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  const r = await waiting;
  assert.equal(r.status, 504, "the phone is answered, not left waiting for a page that is gone");
  assert.equal((await main_state(c)).up, false);
  await until(() => s.named("app").some((a) => a.up === false));
  assert.equal((await cmd(c, { cmd: "new" })).status, 503);

  c.main.emitIpc("remote:ready"); // the new page is up
  assert.equal((await main_state(c)).up, true);
  await until(() => s.named("app").filter((a) => a.up === true).length >= 1);
  const again = cmd(c, { cmd: "new" });
  await until(() => sentOn(c.main, "remote:cmd").length === 2);
  c.main.emitWebContents("render-process-gone", {}, { reason: "clean-exit" }); // (no dialog, no reload: this is a test)
  assert.equal((await again).status, 504);
  assert.equal((await main_state(c)).up, false);

  c.main.emitIpc("remote:ready");
  assert.equal((await main_state(c)).up, true);
  c.main.emitWindow("closed");
  assert.equal((await main_state(c).catch(() => ({ up: false }))).up, false);
});
test("the server starts by itself when remote.json says it is on, and quitting stops it", async (t) => {
  const port = await freePort();
  const main = await start({ remoteJson: { enabled: true, port, reach: "local", devices: [] } });
  let quit = false;
  const stop = () => { if (!quit) { quit = true; main.quit(); } };
  t.after(stop); // the server is stopped also when an assertion below fails
  await until(async () => (await call(port, "GET", "/api/session").catch(() => null)) !== null);
  const p = await main.invoke("remote:pair", { tools: true });
  const r = await call(port, "POST", "/api/pair", { body: { code: p.pairing.code } });
  const cookie = r.cookie[0].split(";")[0];
  const s = await stream(port, cookie);
  assert.equal(s.status, 200);
  stop();
  assert.deepEqual(main.quitLog, ["quit"]);
  await until(() => s.ended);
  await assert.rejects(call(port, "GET", "/api/session"), "nothing listens after the quit");
  const saved = fs.readFileSync(path.join(main.paths.userData, "remote.json"), "utf8");
  assert.equal(saved.includes(cookie.slice(COOKIE.length + 1)), false, "the token itself is not on disk");
  assert.equal(JSON.parse(saved).devices.length, 1);
});

test("a remote.json that is not what the app wrote is taken as off", async (t) => {
  for (const junk of ["not json", "[]", "null", JSON.stringify({ enabled: "yes", port: 22, devices: "x" })]) {
    delete require.cache[require.resolve("../main.js")];
    const main = loadMain({ remoteText: junk });
    try {
      await main.ready;
      const s = await main.invoke("remote:get");
      assert.equal(s.running, false, junk);
      assert.equal(s.enabled, false, junk);
    } finally {
      main.quit();
    }
  }
  void t;
});

test("a command goes to the window with the time the phone stops waiting, so a late one is not carried out", async (t) => {
  const c = await paired(t);
  const before = Date.now();
  const waiting = cmd(c, { cmd: "snapshot" });
  await until(() => sentOn(c.main, "remote:cmd").length === 1);
  const m = sentOn(c.main, "remote:cmd")[0];
  assert.ok(m.by >= before + 14000 && m.by <= Date.now() + 15500, "about 15 s from now: " + (m.by - before));
  assert.equal(m.id > 0, true);
  c.main.emitIpc("remote:reply", { id: m.id, ok: true });
  assert.equal((await waiting).status, 200);
});

test("a page that loads while a phone is connected is told so when it says it is ready (it is still 'loading' then)", async (t) => {
  const c = await paired(t, { ready: false });
  const s = await stream(c.port, c.cookie);
  await until(() => s.named("hello").length === 1);
  c.main.setLoading(true); // the page is parsing its scripts: sends made by main are dropped by the guard, as in Electron
  c.main.sent.length = 0;
  c.main.emitIpc("remote:ready");
  const told = sentOn(c.main, "remote:clients");
  assert.deepEqual(told, [{ n: 1 }], "the count reaches the page that is loading, once it has said it listens");
  s.close();
});
