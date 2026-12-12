"use strict";
// Remote control on a Mac (remote.js), and that nothing is said or done differently anywhere else. The
// platform is an option of createRemote, so all of this runs on Windows and Linux too: the real server
// listens on a free loopback port, the network cards and the clock are the test's, and the program that
// holds a port (lsof on a Mac) is a function the test gives.
//
// The first half pins win32 and linux: the same interfaces are used, state(), /api/session and the live
// stream say exactly what they said before macOS was added, and the messages still say PC. The second half
// is darwin: Tailscale among the utun interfaces (only the one with Tailscale's own IPv6 address is listened on), what Settings is told, a pairing code that ends by the
// clock, a port that another program holds on every address, and "Mac" in what a phone reads.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const { EventEmitter } = require("events");
const { createRemote, parseLsof, LIMITS } = require("../remote");
const { until, freePort, call, stream } = require("./helpers/remote-http");

const APP = path.join(__dirname, "..");
const made = [];
process.once("exit", () => { for (const d of made) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* the OS cleans temp */ } } });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-macremote-")); made.push(d); return d; };

const LEGACY_KEYS = ["clients", "devices", "enabled", "error", "pairing", "port", "reach", "running", "tailnet", "up", "urls"];

// A running remote for one platform, on a free port, with a stand-in window and a clock the test moves.
// o: { reach, enable: false, port, up: false, opts: extra createRemote options }.
async function make(t, platform, o = {}) {
  const dir = tmp();
  const clock = { t: 1.8e12 };
  const bridge = {
    sent: [], clientLog: [],
    handler: async () => ({ ok: true }),
    send(msg, ms) { this.sent.push(msg); return this.handler(msg, ms); },
    clients(n) { this.clientLog.push(n); },
  };
  const changes = [];
  const remote = createRemote(Object.assign({ file: path.join(dir, "remote.json"), dir: APP, version: "1.2.3", bridge, onChange: (s) => changes.push(s), now: () => clock.t, platform }, o.opts));
  const port = o.port || (await freePort());
  t.after(() => remote.dispose());
  await remote.start();
  if (o.enable !== false) await remote.set({ enabled: true, port, reach: o.reach || "local" });
  if (o.up !== false && o.enable !== false) remote.rendererUp(true);
  return { remote, bridge, clock, port, changes };
}

async function pairDevice(ctx, o = {}) {
  const p = ctx.remote.startPairing({ tools: o.tools !== false, commands: o.commands !== false });
  assert.equal(p.ok, true, JSON.stringify(p));
  const r = await call(ctx.port, "POST", "/api/pair", { body: { code: p.pairing.code, name: o.name || "Test phone" } });
  assert.equal(r.status, 200, r.text);
  return { cookie: r.cookie[0].split(";")[0] };
}
const cmd = (ctx, cookie, body) => call(ctx.port, "POST", "/api/cmd", { cookie, body });

// A stand-in for http that records the addresses it was asked to listen on. fail(addr) -> an error code makes that listen fail.
function fakeHttp(log, fail) {
  return {
    createServer() {
      const srv = new EventEmitter();
      srv.listen = (port, addr, cb) => {
        log.bound.push(addr);
        const code = fail ? fail(addr) : "";
        if (code) {
          const e = new Error("listen " + code);
          e.code = code;
          process.nextTick(() => srv.emit("error", e));
          return;
        }
        cb();
      };
      srv.close = (cb) => { log.closed.push(1); if (cb) cb(); };
      return srv;
    },
  };
}
const newLog = () => ({ bound: [], closed: [] });

const v4 = (address, internal) => ({ family: "IPv4", address, internal: !!internal });
const v6 = (address, internal) => ({ family: "IPv6", address, internal: !!internal });

// The network cards of a Windows PC as the existing remote test has them (a Tailscale adapter, and a mobile network's
// carrier-grade address on Wi-Fi that must not be taken for it).
const WIN_NETS = {
  lo: [v4("127.0.0.1", true)],
  eth: [v4("192.168.1.20"), v6("fe80::1"), v4("203.0.113.9")],
  vm: [v4("100.70.0.5", true)],
  "Wi-Fi": [v4("100.72.31.9")],
  Tailscale: [v4("100.101.102.103"), v6("fd7a:115c:a1e0::1")],
};

// The network cards of a Mac: loopback, Wi-Fi, the Apple wireless link, the four tunnels the system keeps (link-local only),
// Tailscale (utun4: 100.x and its fd7a IPv6 address), and two other VPNs that hand out addresses in the same range.
const MAC_NETS = {
  lo0: [v4("127.0.0.1", true), v6("::1", true)],
  en0: [v4("192.168.1.20"), v6("fe80::1")],
  en1: [v4("100.72.31.9")], // a mobile network's carrier-grade address on a card that is not a tunnel
  awdl0: [v6("fe80::2")],
  utun0: [v6("fe80::10")], utun1: [v6("fe80::11")], utun2: [v6("fe80::12")], utun3: [v6("fe80::13")],
  utun4: [v4("100.101.102.103"), v6("fe80::14"), v6("fd7a:115c:a1e0::1")],
  utun5: [v4("100.96.0.2")],
  utun6: [v4("100.64.7.9"), v6("fe80::16")],
  bridge100: [v4("192.168.64.1")],
};
const TAILNET = ["100.101.102.103", "100.96.0.2", "100.64.7.9"];

// ---------------- win32 and linux: as before ----------------

for (const platform of ["win32", "linux"]) {
  test(platform + ": the interfaces used are the ones before macOS, and a tunnel is judged by its name and range alone", async (t) => {
    const log = newLog();
    const ctx = await make(t, platform, { enable: false, opts: { http: fakeHttp(log), os: { networkInterfaces: () => WIN_NETS } } });
    await ctx.remote.set({ enabled: true, port: 18999 });
    assert.deepEqual(log.bound, ["127.0.0.1"]);
    assert.deepEqual(ctx.remote.state().tailnet, ["100.101.102.103"]);
    await ctx.remote.set({ reach: "private" });
    assert.deepEqual(log.bound, ["127.0.0.1", "100.101.102.103"]);
    assert.deepEqual(ctx.remote.state().urls, ["http://127.0.0.1:18999/", "http://100.101.102.103:18999/"]);
    assert.equal(log.bound.includes("100.72.31.9") || log.bound.includes("100.70.0.5") || log.bound.includes("192.168.1.20"), false);
  });

  test(platform + ": a Mac's interface list gives what it always gave (every utun with an address in 100.64.0.0/10), and no warning is made of it", async (t) => {
    const log = newLog();
    const ctx = await make(t, platform, { enable: false, opts: { http: fakeHttp(log), os: { networkInterfaces: () => MAC_NETS } } });
    await ctx.remote.set({ enabled: true, port: 18999, reach: "private" });
    assert.deepEqual(log.bound, ["127.0.0.1"].concat(TAILNET));
    assert.deepEqual(ctx.remote.state().tailnet, TAILNET);
    assert.equal("warnings" in ctx.remote.state(), false);
  });

  test(platform + ": state(), /api/session and the live stream have exactly the fields they had before macOS", async (t) => {
    const ctx = await make(t, platform);
    const dev = await pairDevice(ctx);
    assert.deepEqual(Object.keys(ctx.remote.state()).sort(), LEGACY_KEYS);
    const s = await call(ctx.port, "GET", "/api/session", { cookie: dev.cookie });
    assert.deepEqual(s.json, { app: "Local LLM Chat", version: "1.2.3", paired: true, up: true, device: { name: "Test phone", tools: true, commands: true } });
    assert.deepEqual((await call(ctx.port, "GET", "/api/session")).json, { app: "Local LLM Chat", version: "1.2.3", paired: false, up: true, device: null });
    const live = await stream(ctx.port, dev.cookie);
    await until(() => live.named("hello").length === 1);
    assert.deepEqual(live.named("hello")[0], { up: true, version: "1.2.3", device: { name: "Test phone", tools: true, commands: true } });
    live.close();
  });

  test(platform + ": the messages call this computer the PC", async (t) => {
    const ctx = await make(t, platform);
    const tools = await pairDevice(ctx, { tools: true, commands: false, name: "tools" });
    const none = await call(ctx.port, "POST", "/api/pair", { body: { code: "AAAA-AAAA" } });
    assert.equal(none.json.error, "No pairing is open. Press Pair a device in Settings on the PC, then enter the code.");
    ctx.remote.publish({ kind: "full", rev: 1, ask: { callId: "c", kind: "shell" } });
    const r = await cmd(ctx, tools.cookie, { cmd: "answer", callId: "c", choice: "once" });
    assert.equal(r.json.error, "This device may not run commands. Allow it when pairing on the PC, or answer on the PC.");
    ctx.remote.publish({ kind: "full", rev: 2, ask: { callId: "d", kind: "read" } });
    const chatOnly = await pairDevice(ctx, { tools: false, name: "chat" });
    const r2 = await cmd(ctx, chatOnly.cookie, { cmd: "answer", callId: "d", choice: "once" });
    assert.equal(r2.json.error, "This device may not allow tool calls. Allow it when pairing on the PC, or answer on the PC.");
    ctx.remote.startPairing({ tools: true });
    let last;
    for (let i = 0; i < LIMITS.pairTries; i++) last = await call(ctx.port, "POST", "/api/pair", { body: { code: "AAAA-AAAA" } });
    assert.equal(last.json.error, "Too many wrong codes. Press Pair a device on the PC for a new one.");
    ctx.remote.rendererUp(false);
    assert.equal((await cmd(ctx, tools.cookie, { cmd: "new" })).json.error, "The app window is not open on the PC.");
  });

  test(platform + ": a pairing code ends by its timer alone (state() still shows it after the clock has passed), and a port another program holds is not looked for", async (t) => {
    const log = newLog();
    const port = await freePort();
    const squatter = net.createServer();
    await new Promise((r) => squatter.listen(port, "127.0.0.1", r));
    t.after(() => squatter.close());
    const ctx = await make(t, platform, { enable: false, port, opts: { http: fakeHttp(log) } });
    await ctx.remote.set({ enabled: true, port });
    assert.equal(ctx.remote.state().running, true, "no probe: the fake listen succeeded and nothing asked the port");
    assert.equal(ctx.remote.state().error, "");
    const p = ctx.remote.startPairing({ tools: true });
    ctx.clock.t += LIMITS.pairMs + 1;
    assert.equal(ctx.remote.state().pairing.code, p.pairing.code);
  });
}

// ---------------- darwin: Tailscale among the tunnels ----------------

test("darwin: a Tailscale tunnel (utun with 100.x and its fd7a address) is used; any other utun with an address in 100.64.0.0/10 (another VPN's) is not listened on, and a Mac says so", async (t) => {
  const log = newLog();
  const ctx = await make(t, "darwin", { enable: false, opts: { http: fakeHttp(log), os: { networkInterfaces: () => MAC_NETS } } });
  await ctx.remote.set({ enabled: true, port: 18999, reach: "private" });
  assert.deepEqual(log.bound, ["127.0.0.1", "100.101.102.103"], "Cloudflare WARP's 100.96.0.2 and 100.64.7.9 are not Tailscale's: other devices of that VPN could reach them");
  const s = ctx.remote.state();
  assert.deepEqual(s.tailnet, ["100.101.102.103"]);
  assert.deepEqual(s.urls, ["http://127.0.0.1:18999/", "http://100.101.102.103:18999/"]);
  assert.equal(s.warnings.length, 2);
  assert.match(s.warnings[0], /^100\.96\.0\.2 \(utun5\) has no Tailscale IPv6 address/);
  assert.match(s.warnings[1], /^100\.64\.7\.9 \(utun6\) has no Tailscale IPv6 address/);
  assert.match(s.warnings[0], /the app does not listen on it\.$/);
  assert.equal(s.warnings.join(" ").includes("100.101.102.103"), false, "the confirmed one needs no warning");
  assert.equal(log.bound.includes("100.72.31.9"), false, "a carrier-grade address on a card that is not a tunnel is not Tailscale's");
  assert.equal(log.bound.includes("192.168.1.20") || log.bound.includes("192.168.64.1"), false, "no LAN address");
});

test("darwin: a Mac whose only 100.64.0.0/10 tunnel is another VPN's listens on 127.0.0.1 alone, and is told no Tailscale address was found", async (t) => {
  const nets = { lo0: MAC_NETS.lo0, en0: MAC_NETS.en0, utun5: MAC_NETS.utun5, utun6: MAC_NETS.utun6 };
  const log = newLog();
  const ctx = await make(t, "darwin", { enable: false, opts: { http: fakeHttp(log), os: { networkInterfaces: () => nets } } });
  await ctx.remote.set({ enabled: true, port: 18999, reach: "private" });
  assert.deepEqual(log.bound, ["127.0.0.1"]);
  const s = ctx.remote.state();
  assert.deepEqual(s.tailnet, [], "the page says no Tailscale address was found, as it does when there is none");
  assert.deepEqual(s.urls, ["http://127.0.0.1:18999/"]);
  assert.equal(s.warnings.length, 2);
  // A tunnel that gains Tailscale's IPv6 address (Tailscale came up on it) is used at the next look.
  nets.utun5 = [v4("100.96.0.2"), v6("fd7a:115c:a1e0::2")];
  await ctx.remote.set({});
  assert.deepEqual(log.bound, ["127.0.0.1", "100.96.0.2"]);
  assert.deepEqual(ctx.remote.state().tailnet, ["100.96.0.2"]);
  assert.equal(ctx.remote.state().warnings.length, 1);
  // and one that loses it is let go.
  nets.utun5 = [v4("100.96.0.2")];
  await ctx.remote.set({});
  assert.deepEqual(ctx.remote.state().urls, ["http://127.0.0.1:18999/"]);
  assert.equal(log.closed.length, 1);
});

test("darwin: with the local reach nothing but 127.0.0.1 is bound, and the unconfirmed tunnels are not talked about", async (t) => {
  const log = newLog();
  const ctx = await make(t, "darwin", { enable: false, opts: { http: fakeHttp(log), os: { networkInterfaces: () => MAC_NETS } } });
  await ctx.remote.set({ enabled: true, port: 18999 });
  assert.deepEqual(log.bound, ["127.0.0.1"]);
  assert.deepEqual(ctx.remote.state().warnings, []);
});

test("darwin: tunnels that hold only link-local addresses are not Tailscale, and a Mac with none says so", async (t) => {
  const nets = { lo0: MAC_NETS.lo0, en0: MAC_NETS.en0, awdl0: MAC_NETS.awdl0, utun0: MAC_NETS.utun0, utun1: MAC_NETS.utun1, utun2: MAC_NETS.utun2, utun3: MAC_NETS.utun3 };
  const log = newLog();
  const ctx = await make(t, "darwin", { enable: false, opts: { http: fakeHttp(log), os: { networkInterfaces: () => nets } } });
  await ctx.remote.set({ enabled: true, port: 18999, reach: "private" });
  assert.deepEqual(ctx.remote.state().tailnet, []);
  assert.deepEqual(log.bound, ["127.0.0.1"]);
  assert.deepEqual(ctx.remote.state().warnings, []);
});

test("darwin: the network is read again each time (a tunnel that comes back after sleep is seen at once, with no timer)", async (t) => {
  const nets = { lo0: MAC_NETS.lo0, en0: MAC_NETS.en0 };
  const log = newLog();
  const ctx = await make(t, "darwin", { enable: false, opts: { http: fakeHttp(log), os: { networkInterfaces: () => nets } } });
  await ctx.remote.set({ enabled: true, port: 18999, reach: "private" });
  assert.deepEqual(ctx.remote.state().tailnet, []);
  nets.utun4 = MAC_NETS.utun4;
  assert.deepEqual(ctx.remote.state().tailnet, ["100.101.102.103"]);
  await ctx.remote.set({});
  assert.deepEqual(log.bound, ["127.0.0.1", "100.101.102.103"]);
});

// ---------------- darwin: what Settings is told ----------------

test("darwin: state() adds platform and warnings (empty at first) to what it always held, and nothing else", async (t) => {
  const ctx = await make(t, "darwin");
  const s = ctx.remote.state();
  assert.deepEqual(Object.keys(s).sort(), LEGACY_KEYS.concat(["platform", "warnings"]).sort());
  assert.equal(s.platform, "darwin");
  assert.deepEqual(s.warnings, []);
  assert.deepEqual(Object.keys(ctx.changes[ctx.changes.length - 1]).sort(), LEGACY_KEYS.concat(["platform", "warnings"]).sort(), "the page is told the same");
});

test("darwin: an address that could not be listened on is a warning with its error code, until a later try works", async (t) => {
  const log = newLog();
  let failing = true;
  const ctx = await make(t, "darwin", { enable: false, opts: { http: fakeHttp(log, (addr) => (failing && addr === "100.101.102.103" ? "EADDRNOTAVAIL" : "")), os: { networkInterfaces: () => ({ lo0: MAC_NETS.lo0, utun4: MAC_NETS.utun4 }) } } });
  await ctx.remote.set({ enabled: true, port: 18999, reach: "private" });
  let s = ctx.remote.state();
  assert.deepEqual(s.urls, ["http://127.0.0.1:18999/"], "the address that failed has no URL");
  assert.deepEqual(s.tailnet, ["100.101.102.103"]);
  assert.deepEqual(s.warnings, ["Could not listen on 100.101.102.103:18999 (EADDRNOTAVAIL). It is tried again every 20 seconds."]);
  assert.equal(s.error, "", "a failure on the tailnet address is not an error of the whole server");
  assert.match(JSON.stringify(ctx.changes[ctx.changes.length - 1].warnings), /EADDRNOTAVAIL/, "Settings was told when it happened");
  failing = false;
  await ctx.remote.set({});
  s = ctx.remote.state();
  assert.deepEqual(s.urls, ["http://127.0.0.1:18999/", "http://100.101.102.103:18999/"]);
  assert.deepEqual(s.warnings, []);
});

test("darwin: a warning for an address that is no longer wanted (back to the local reach) goes with it", async (t) => {
  const log = newLog();
  const ctx = await make(t, "darwin", { enable: false, opts: { http: fakeHttp(log, (addr) => (addr === "100.101.102.103" ? "EACCES" : "")), os: { networkInterfaces: () => ({ lo0: MAC_NETS.lo0, utun4: MAC_NETS.utun4 }) } } });
  await ctx.remote.set({ enabled: true, port: 18999, reach: "private" });
  assert.equal(ctx.remote.state().warnings.length, 1);
  await ctx.remote.set({ reach: "local" });
  assert.deepEqual(ctx.remote.state().warnings, []);
  await ctx.remote.set({ reach: "private" });
  assert.equal(ctx.remote.state().warnings.length, 1);
  await ctx.remote.set({ enabled: false });
  assert.deepEqual(ctx.remote.state().warnings, []);
});

// ---------------- darwin: the pairing code and the clock ----------------

test("darwin: a code that has outlived its five minutes is gone from state() and refused, although no timer has fired (the Mac slept)", async (t) => {
  const ctx = await make(t, "darwin");
  const p = ctx.remote.startPairing({ tools: true });
  assert.equal(ctx.remote.state().pairing.code, p.pairing.code);
  ctx.clock.t += LIMITS.pairMs - 1000;
  assert.equal(ctx.remote.state().pairing.code, p.pairing.code, "not yet");
  ctx.clock.t += 2000;
  assert.equal(ctx.remote.state().pairing, null);
  const late = await call(ctx.port, "POST", "/api/pair", { body: { code: p.pairing.code } });
  assert.equal(late.status, 403);
  assert.match(late.json.error, /no pairing is open/i);
  assert.equal(ctx.remote.state().devices.length, 0);
  const again = ctx.remote.startPairing({ tools: true });
  assert.equal(again.ok, true);
  assert.notEqual(again.pairing.code, p.pairing.code);
});

test("darwin: the heartbeat tells Settings that a code ended by the clock", async (t) => {
  const ctx = await make(t, "darwin");
  ctx.remote.startPairing({ tools: true });
  assert.notEqual(ctx.changes[ctx.changes.length - 1].pairing, null);
  ctx.clock.t += LIMITS.pairMs + 1;
  ctx.remote.heartbeat();
  assert.equal(ctx.changes[ctx.changes.length - 1].pairing, null);
});

// ---------------- darwin: a port that another program holds ----------------

// A program that holds a port on 127.0.0.1 (on a Mac it would hold it on every address, which listen() on 127.0.0.1 does not refuse).
async function holder(t) {
  const port = await freePort();
  const squatter = net.createServer();
  await new Promise((r) => squatter.listen(port, "127.0.0.1", r));
  t.after(() => squatter.close());
  return port;
}

test("darwin: a program that answers on the port is noticed although listen() would succeed, and is named when lsof can say who it is", async (t) => {
  const port = await holder(t);
  const asked = [];
  const ctx = await make(t, "darwin", { enable: false, port, opts: { http: fakeHttp(newLog()), who: async (p) => { asked.push(p); return "python3, pid 4242"; } } });
  await ctx.remote.set({ enabled: true, port });
  const s = ctx.remote.state();
  assert.equal(s.running, false);
  assert.equal(s.error, "Port " + port + " is in use by another program (python3, pid 4242). Choose another port.");
  assert.deepEqual(asked, [port]);
  assert.equal(ctx.remote.startPairing({ tools: true }).ok, false);
  const other = await freePort();
  const after = await ctx.remote.set({ port: other });
  assert.equal(after.running, true, "another port works");
  assert.equal(after.error, "");
});

test("darwin: when nobody can say who holds the port (no answer, a failure, nothing found) the old sentence is used", async (t) => {
  for (const who of [async () => "", async () => undefined, async () => { throw new Error("no lsof"); }, () => { throw new Error("sync"); }]) {
    const port = await holder(t);
    const ctx = await make(t, "darwin", { enable: false, port, opts: { http: fakeHttp(newLog()), who } });
    await ctx.remote.set({ enabled: true, port });
    assert.equal(ctx.remote.state().error, "Port " + port + " is in use by another program. Choose another port.");
  }
});

test("darwin: a lookup that takes longer than a second is given up on", { timeout: 15000 }, async (t) => {
  const port = await holder(t);
  const ctx = await make(t, "darwin", { enable: false, port, opts: { http: fakeHttp(newLog()), who: () => new Promise(() => {}) } });
  const started = Date.now();
  await ctx.remote.set({ enabled: true, port });
  assert.equal(ctx.remote.state().error, "Port " + port + " is in use by another program. Choose another port.");
  assert.ok(Date.now() - started < 5000, "it did not wait for ever");
});

test("darwin: a listen that fails with EADDRINUSE names the program too, and a free port starts without any question to lsof", async (t) => {
  const port = await freePort();
  const asked = [];
  const ctx = await make(t, "darwin", { enable: false, port, opts: { http: fakeHttp(newLog(), (addr) => (addr === "127.0.0.1" ? "EADDRINUSE" : "")), who: async (p) => { asked.push(p); return "node, pid 7"; } } });
  await ctx.remote.set({ enabled: true, port });
  assert.equal(ctx.remote.state().error, "Port " + port + " is in use by another program (node, pid 7). Choose another port.");
  assert.deepEqual(asked, [port]);
  const free = await make(t, "darwin", { enable: false, opts: { who: async () => { throw new Error("lsof must not be asked about a free port"); } } });
  await free.remote.set({ enabled: true, port: await freePort() });
  assert.equal(free.remote.state().running, true);
  assert.equal(free.remote.state().error, "");
});

test("parseLsof: the first listening program of lsof -F pc, cleaned, or nothing", () => {
  assert.equal(parseLsof("p1234\ncnode\n"), "node, pid 1234");
  assert.equal(parseLsof("p1\ncfirst\np2\ncsecond\n"), "first, pid 1");
  assert.equal(parseLsof("p77\nc" + String.fromCharCode(7) + "Python" + String.fromCharCode(1) + "\n"), "Python, pid 77");
  assert.equal(parseLsof("p9\nc" + "x".repeat(100) + "\n"), "x".repeat(40) + ", pid 9");
  for (const none of ["", "\n", "p123\n", "cnode\n", "f5\n", null, undefined]) assert.equal(parseLsof(none), "", String(none));
});

// ---------------- darwin: what a phone reads ----------------

test("darwin: /api/session and the live stream say host Mac, and so do the messages", async (t) => {
  const ctx = await make(t, "darwin");
  const tools = await pairDevice(ctx, { tools: true, commands: false, name: "tools" });
  const s = await call(ctx.port, "GET", "/api/session", { cookie: tools.cookie });
  assert.deepEqual(s.json, { app: "Local LLM Chat", version: "1.2.3", paired: true, up: true, device: { name: "tools", tools: true, commands: false }, host: "Mac" });
  assert.equal((await call(ctx.port, "GET", "/api/session")).json.host, "Mac", "also for a browser that is not paired");
  const live = await stream(ctx.port, tools.cookie);
  await until(() => live.named("hello").length === 1);
  assert.deepEqual(live.named("hello")[0], { up: true, version: "1.2.3", device: { name: "tools", tools: true, commands: false }, host: "Mac" });
  live.close();

  const none = await call(ctx.port, "POST", "/api/pair", { body: { code: "AAAA-AAAA" } });
  assert.equal(none.json.error, "No pairing is open. Press Pair a device in Settings on the Mac, then enter the code.");
  ctx.remote.publish({ kind: "full", rev: 1, ask: { callId: "c", kind: "shell" } });
  const r = await cmd(ctx, tools.cookie, { cmd: "answer", callId: "c", choice: "once" });
  assert.equal(r.json.error, "This device may not run commands. Allow it when pairing on the Mac, or answer on the Mac.");
  const chatOnly = await pairDevice(ctx, { tools: false, name: "chat" });
  ctx.remote.publish({ kind: "full", rev: 2, ask: { callId: "d", kind: "read" } });
  const r2 = await cmd(ctx, chatOnly.cookie, { cmd: "answer", callId: "d", choice: "once" });
  assert.equal(r2.json.error, "This device may not allow tool calls. Allow it when pairing on the Mac, or answer on the Mac.");
  ctx.remote.startPairing({ tools: true });
  let last;
  for (let i = 0; i < LIMITS.pairTries; i++) last = await call(ctx.port, "POST", "/api/pair", { body: { code: "AAAA-AAAA" } });
  assert.equal(last.json.error, "Too many wrong codes. Press Pair a device on the Mac for a new one.");
  ctx.remote.rendererUp(false);
  assert.equal((await cmd(ctx, tools.cookie, { cmd: "new" })).json.error, "The app window is not open on the Mac.");
});

test("darwin: a card's warnings (the macOS permission sentence) reach a phone's live view unchanged, and a card without them is unchanged", async (t) => {
  const ctx = await make(t, "darwin");
  const dev = await pairDevice(ctx);
  const live = await stream(ctx.port, dev.cookie);
  await until(() => live.named("hello").length === 1);
  const warn = "macOS may ask for permission on the Mac itself: it can show a window there that this phone cannot answer.";
  const ask = (warnings) => ({ callId: "c1", kind: "read", tool: "read_file", question: "Allow reading this file?", rows: [["File", "/Users/me/Documents/a.txt"]], blocks: [], warnings, args: "{}", askedAt: 0 });
  const withWarning = { kind: "full", rev: 1, status: {}, chats: [], current: null, chat: null, ask: ask([warn]) };
  const without = { kind: "full", rev: 2, status: {}, chats: [], current: null, chat: null, ask: ask([]) };
  assert.equal(ctx.remote.publish(withWarning), true);
  assert.equal(ctx.remote.publish(without), true);
  await until(() => live.named("view").length === 2);
  assert.deepEqual(live.named("view")[0], withWarning);
  assert.deepEqual(live.named("view")[1], without);
  live.close();
});

// ---------------- the platform is read when the remote is made ----------------

test("the platform is process.platform at the time createRemote is called, not when the file was loaded", async (t) => {
  const real = Object.getOwnPropertyDescriptor(process, "platform");
  const remotes = [];
  try {
    for (const p of ["darwin", "win32", "linux"]) {
      Object.defineProperty(process, "platform", { value: p, configurable: true });
      remotes.push(createRemote({ file: path.join(tmp(), "remote.json"), dir: APP, version: "1" }));
    }
  } finally {
    Object.defineProperty(process, "platform", real);
  }
  t.after(() => Promise.all(remotes.map((r) => r.dispose())));
  const [mac, win, lin] = remotes.map((r) => r.state());
  assert.equal(mac.platform, "darwin");
  assert.equal("platform" in win, false);
  assert.equal("platform" in lin, false);
});
