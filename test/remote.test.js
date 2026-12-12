"use strict";
// Remote control, the main process's end (remote.js): a small web server that a paired phone uses to
// watch and drive the app's window. These tests run the real server on a free loopback port, with a
// stand-in for the window (the bridge) and a clock the test moves, and ask what a phone, a stranger
// and a page of another site can and cannot do.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const net = require("net");
const crypto = require("crypto");
const { EventEmitter } = require("events");
const { createRemote, cleanConfig, isTailnetV4, normalizeCode, cleanName, LIMITS, COOKIE, CODE_ALPHABET, TOOL_KINDS, PAGE_CSP, STATIC } = require("../remote");

const APP = path.join(__dirname, "..");
const DAY = 24 * 3600 * 1000;
const made = [];
process.once("exit", () => { for (const d of made) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* the OS cleans temp */ } } });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-remote-")); made.push(d); return d; };
const { sleep, until, freePort, call, stream } = require("./helpers/remote-http");

// A running remote on a free port, a stand-in window and a clock. opts: { reach, enable: false (do not turn it on),
// stateDir, port, up: false (the window is not there), opts: extra createRemote options }.
async function make(t, o = {}) {
  const dir = o.stateDir || tmp();
  const file = path.join(dir, "remote.json");
  const clock = { t: 1.8e12 };
  const bridge = {
    sent: [], clientLog: [], replies: [],
    handler: async () => ({ ok: true }),
    send(msg, ms) { this.sent.push(msg); return this.handler(msg, ms); },
    clients(n) { this.clientLog.push(n); },
  };
  const changes = [];
  // These tests are the Windows reference (what state(), the session and the messages say, to the letter), so the platform is
  // pinned and the answers are the same on every machine the tests run on; what a Mac says is in mac-remote.test.js.
  const remote = createRemote(Object.assign({ file, dir: APP, version: "1.2.3", bridge, onChange: (s) => changes.push(s), now: () => clock.t, platform: "win32" }, o.opts));
  const port = o.port || (await freePort());
  t.after(() => remote.dispose());
  await remote.start();
  if (o.enable !== false) await remote.set({ enabled: true, port, reach: o.reach || "local" });
  if (o.up !== false && o.enable !== false) remote.rendererUp(true);
  return { remote, bridge, clock, file, dir, port, changes };
}

// Pairs one device the way the Settings page and the phone do; returns the cookie to send.
async function pairDevice(ctx, o = {}) {
  const p = ctx.remote.startPairing({ tools: o.tools !== false, commands: o.commands !== false });
  assert.equal(p.ok, true, JSON.stringify(p));
  const r = await call(ctx.port, "POST", "/api/pair", { body: { code: o.code || p.pairing.code, name: o.name || "Test phone" } });
  assert.equal(r.status, 200, r.text);
  const cookie = r.cookie[0].split(";")[0];
  return { cookie, device: r.json.device, setCookie: r.cookie[0], token: cookie.slice(COOKIE.length + 1) };
}
const cmd = (ctx, cookie, body, o) => call(ctx.port, "POST", "/api/cmd", Object.assign({ cookie, body }, o));

// ---------------- plain functions ----------------

test("the Tailscale range is 100.64.0.0/10 and nothing else", () => {
  for (const ok of ["100.64.0.0", "100.100.50.2", "100.127.255.255"]) assert.equal(isTailnetV4(ok), true, ok);
  for (const no of ["100.63.255.255", "100.128.0.0", "10.0.0.1", "192.168.1.5", "127.0.0.1", "0.0.0.0", "100.64.0", "100.64.0.1.2", "1000.64.0.1", "100.64.0.256", "", "100.64.0.1 ", "fd7a:115c:a1e0::1", null, undefined, 100, {}]) {
    assert.equal(isTailnetV4(no), false, String(no));
  }
});

test("a pairing code is typed in any case, with spaces or a dash; a device name is one clean line", () => {
  assert.equal(normalizeCode("k7qm 4txp"), "K7QM4TXP");
  assert.equal(normalizeCode(" k7qm-4txp\n"), "K7QM4TXP");
  assert.equal(normalizeCode(12345678), "");
  assert.equal(normalizeCode(null), "");
  assert.equal(cleanName("  My\u0000 <b>phone</b>\n "), "My b phone /b");
  assert.equal(cleanName(""), "Phone");
  assert.equal(cleanName(42), "Phone");
  assert.equal(cleanName("x".repeat(500)).length, LIMITS.nameMax);
  assert.equal(CODE_ALPHABET.length, 32);
  assert.equal(/[IO01]/.test(CODE_ALPHABET), false, "no letters that look like digits");
});

test("remote.json is checked field by field: anything else is off, on the default port, with no devices", () => {
  const hex = (c, n) => c.repeat(n);
  assert.deepEqual(cleanConfig(null), { enabled: false, reach: "local", port: 8731, devices: [] });
  assert.deepEqual(cleanConfig("junk"), { enabled: false, reach: "local", port: 8731, devices: [] });
  assert.deepEqual(cleanConfig([1, 2]), { enabled: false, reach: "local", port: 8731, devices: [] });
  const c = cleanConfig({ enabled: "true", reach: "everywhere", port: 80 });
  assert.equal(c.enabled, false, "only the boolean true turns it on");
  assert.equal(c.reach, "local", "only 'private' widens it");
  assert.equal(c.port, 8731, "a port below 1024 is not taken");
  assert.equal(cleanConfig({ port: 70000 }).port, 8731);
  assert.equal(cleanConfig({ port: 9000.5 }).port, 8731);
  assert.equal(cleanConfig({ port: "9000" }).port, 8731);
  assert.equal(cleanConfig({ port: 9000, enabled: true, reach: "private" }).port, 9000);
  const good = { id: hex("a", 16), hash: hex("b", 64), name: "P", tools: true, commands: true, createdAt: 5, lastSeen: 6 };
  const devs = cleanConfig({ devices: [
    good,
    Object.assign({}, good, { id: hex("c", 15) }),                   // id too short
    Object.assign({}, good, { id: hex("d", 16), hash: "xyz" }),      // hash is not a sha256
    Object.assign({}, good),                                         // the same id twice
    Object.assign({}, good, { id: hex("e", 16), hash: hex("b", 64) }), // the same hash twice
    null, 7, "x",
    Object.assign({}, good, { id: hex("f", 16), hash: hex("1", 64), tools: false, commands: true, name: "<script>" }),
  ] }).devices;
  assert.equal(devs.length, 2);
  assert.deepEqual(devs[0], { id: hex("a", 16), hash: hex("b", 64), name: "P", createdAt: 5, lastSeen: 6, tools: true, commands: true });
  assert.equal(devs[1].commands, false, "running commands needs the tools permission as well");
  assert.equal(devs[1].name, "script", "a name carries no angle brackets");
  const many = [];
  for (let i = 0; i < 30; i++) many.push({ id: i.toString(16).padStart(16, "0"), hash: i.toString(16).padStart(64, "0") });
  assert.equal(cleanConfig({ devices: many }).devices.length, LIMITS.devices);
});

// ---------------- off by default, and where it listens ----------------

test("it is off until it is turned on: nothing listens, and no pairing can be started", async (t) => {
  const ctx = await make(t, { enable: false });
  const s = ctx.remote.state();
  assert.equal(s.enabled, false);
  assert.equal(s.running, false);
  assert.deepEqual(s.urls, []);
  const p = ctx.remote.startPairing({ tools: true });
  assert.equal(p.ok, false);
  assert.match(p.error, /turn remote control on/i);
  await assert.rejects(call(ctx.port, "GET", "/api/session"), "nothing answers on the port it would use");
});

test("it listens on 127.0.0.1; with the private network chosen also on this PC's Tailscale address; never on 0.0.0.0, a LAN address or a public one", async (t) => {
  const bound = [];
  const closed = [];
  const fakeHttp = {
    createServer() {
      const srv = new EventEmitter();
      srv.listen = (port, addr, cb) => { bound.push(addr); cb(); };
      srv.close = (cb) => { closed.push(1); if (cb) cb(); };
      return srv;
    },
  };
  const nets = {
    lo: [{ family: "IPv4", address: "127.0.0.1", internal: true }],
    eth: [{ family: "IPv4", address: "192.168.1.20", internal: false }, { family: "IPv6", address: "fe80::1", internal: false }, { family: "IPv4", address: "203.0.113.9", internal: false }],
    vm: [{ family: "IPv4", address: "100.70.0.5", internal: true }],              // inside the range, but not a real interface
    "Wi-Fi": [{ family: "IPv4", address: "100.72.31.9", internal: false }],       // inside the range on a carrier's network, not Tailscale's interface
    Tailscale: [{ family: "IPv4", address: "100.101.102.103", internal: false }, { family: "IPv6", address: "fd7a:115c:a1e0::1", internal: false }],
  };
  const ctx = await make(t, { enable: false, opts: { http: fakeHttp, os: { networkInterfaces: () => nets } } });
  await ctx.remote.set({ enabled: true, port: 18999 });
  assert.deepEqual(bound, ["127.0.0.1"], "local: the loopback address only");
  assert.deepEqual(ctx.remote.state().urls, ["http://127.0.0.1:18999/"]);
  assert.deepEqual(ctx.remote.state().tailnet, ["100.101.102.103"], "what the Settings page can say about the private network");
  await ctx.remote.set({ reach: "private" });
  assert.deepEqual(bound, ["127.0.0.1", "100.101.102.103"], "private: the Tailscale address is added, nothing else");
  assert.deepEqual(ctx.remote.state().urls, ["http://127.0.0.1:18999/", "http://100.101.102.103:18999/"]);
  await ctx.remote.set({ reach: "local" });
  assert.deepEqual(ctx.remote.state().urls, ["http://127.0.0.1:18999/"], "back to local: the private address is closed");
  assert.ok(closed.length >= 1);
  assert.equal(bound.includes("0.0.0.0") || bound.includes("::") || bound.includes("192.168.1.20") || bound.includes("203.0.113.9") || bound.includes("100.72.31.9"), false, "no other address, also not one in the range on another interface");
});

test("a port that another program holds is said in plain words, and nothing is left half started", async (t) => {
  const port = await freePort();
  const squatter = net.createServer();
  await new Promise((r) => squatter.listen(port, "127.0.0.1", r));
  t.after(() => squatter.close());
  const ctx = await make(t, { port });
  const s = ctx.remote.state();
  assert.equal(s.running, false);
  assert.match(s.error, new RegExp("Port " + port + " is in use"));
  const p = ctx.remote.startPairing({ tools: true });
  assert.equal(p.ok, false);
  assert.match(p.error, /in use/);
  const other = await freePort();
  const after = await ctx.remote.set({ port: other });
  assert.equal(after.running, true, "another port works");
  assert.equal(after.error, "");
  assert.equal((await call(other, "GET", "/api/session")).status, 200);
});

test("set() takes only valid values; turning it off closes the server, ends the pages and drops a pairing in progress", async (t) => {
  const ctx = await make(t);
  const dev = await pairDevice(ctx);
  const live = await stream(ctx.port, dev.cookie);
  assert.equal(live.status, 200);
  ctx.remote.startPairing({ tools: true });
  for (const bad of [{ port: 80 }, { port: "9000" }, { port: 1e9 }, { port: 8000.5 }, { enabled: "yes" }, { reach: "all" }, null, "x", 5]) await ctx.remote.set(bad);
  const s = ctx.remote.state();
  assert.equal(s.port, ctx.port);
  assert.equal(s.enabled, true);
  assert.equal(s.reach, "local");
  await ctx.remote.set({ enabled: false });
  assert.equal(ctx.remote.state().running, false);
  assert.equal(ctx.remote.state().pairing, null);
  await until(() => live.ended);
  await assert.rejects(call(ctx.port, "GET", "/api/session"), "the port is closed");
  assert.equal(JSON.parse(fs.readFileSync(ctx.file, "utf8")).devices.length, 1, "the paired device stays for the next time it is turned on");
  await ctx.remote.set({ enabled: true });
  assert.equal((await call(ctx.port, "GET", "/api/session", { cookie: dev.cookie })).json.paired, true);
});

// ---------------- what is served ----------------

test("only the four page files are served, with security headers; no other path reaches a file", async (t) => {
  const ctx = await make(t);
  const page = await call(ctx.port, "GET", "/");
  assert.equal(page.status, 200);
  assert.equal(page.text, fs.readFileSync(path.join(APP, "phone.html"), "utf8"));
  assert.match(page.headers["content-type"], /text\/html/);
  const csp = Object.fromEntries(page.headers["content-security-policy"].split(";").map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));
  assert.deepEqual(csp["script-src"], ["'self'"], "scripts only from the app's own files: no inline script, no eval");
  assert.deepEqual(csp["default-src"], ["'none'"]);
  assert.deepEqual(csp["connect-src"], ["'self'"]);
  assert.deepEqual(csp["frame-ancestors"], ["'none'"]);
  assert.deepEqual(csp["base-uri"], ["'none'"]);
  assert.deepEqual(csp["form-action"], ["'none'"]);
  assert.equal(page.headers["content-security-policy"], PAGE_CSP);
  assert.deepEqual(Object.keys(STATIC).sort(), ["/", "/markdown.js", "/phone.css", "/phone.js"], "exactly these four are served");
  for (const [p, type] of [["/phone.css", /text\/css/], ["/phone.js", /text\/javascript/], ["/markdown.js", /text\/javascript/]]) {
    const r = await call(ctx.port, "GET", p);
    assert.equal(r.status, 200, p);
    assert.match(r.headers["content-type"], type);
    assert.equal(r.text, fs.readFileSync(path.join(APP, p.slice(1)), "utf8"), p);
  }
  for (const h of [page.headers, (await call(ctx.port, "GET", "/api/session")).headers]) {
    assert.equal(h["x-content-type-options"], "nosniff");
    assert.equal(h["x-frame-options"], "DENY");
    assert.equal(h["cache-control"], "no-store");
    assert.equal(h["referrer-policy"], "no-referrer");
    assert.equal(h["cross-origin-resource-policy"], "same-origin");
  }
  for (const p of ["/phone.html", "/remote.js", "/main.js", "/package.json", "/preload.js", "/renderer.js", "/../package.json", "/%2e%2e/package.json", "/..%2fpackage.json", "/phone.js/", "/PHONE.JS", "/api", "/api/", "/api/nothing", "/node_modules/electron/package.json", "//etc/passwd", "/\\..\\package.json"]) {
    const r = await call(ctx.port, "GET", p);
    assert.ok(r.status === 404 || r.status === 400, p + " -> " + r.status);
    assert.equal(/"name"\s*:\s*"local-llm-chat"/.test(r.text) || /createRemote/.test(r.text), false, p + " leaked a file");
  }
  assert.equal((await call(ctx.port, "GET", "/phone.js?x=1")).status, 200, "a query string does not change the file");
  for (const m of ["PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"]) {
    const r = await call(ctx.port, m, "/");
    assert.equal(r.status, 405, m);
  }
});

test("the page is CSP-safe: no inline script and no inline handlers, only its own files", () => {
  const html = fs.readFileSync(path.join(APP, "phone.html"), "utf8");
  assert.equal(/<script(?![^>]*\ssrc=)/i.test(html), false, "every script has a src");
  assert.equal(/\son[a-z]+\s*=/i.test(html), false, "no onclick and the like");
  assert.equal(/javascript:/i.test(html), false);
  const srcs = [...html.matchAll(/\s(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(srcs.sort(), ["markdown.js", "phone.css", "phone.js"]);
  assert.equal(/https?:\/\//i.test(html), false, "nothing is loaded from another site");
});

// ---------------- who may talk to it ----------------

test("the Host header must name this computer; another name (DNS rebinding) is refused on every route", async (t) => {
  const ctx = await make(t);
  const dev = await pairDevice(ctx);
  for (const host of ["evil.example", "evil.example:" + ctx.port, "127.0.0.1.evil.example", "localhost.evil.example", "192.168.1.5:" + ctx.port, "100.101.102.103:" + ctx.port, "foo.ts.net", "0.0.0.0:" + ctx.port, "[::2]:" + ctx.port, "[::1", "x".repeat(300)]) {
    for (const [m, p] of [["GET", "/"], ["GET", "/api/session"], ["GET", "/api/events"], ["POST", "/api/cmd"], ["POST", "/api/pair"]]) {
      const r = await call(ctx.port, m, p, { headers: { Host: host }, cookie: dev.cookie, body: m === "POST" ? {} : undefined });
      assert.equal(r.status, 421, m + " " + p + " Host=" + JSON.stringify(host) + " -> " + r.status);
    }
  }
  for (const host of ["127.0.0.1:" + ctx.port, "127.0.0.1", "localhost:" + ctx.port, "LOCALHOST:" + ctx.port, "[::1]:" + ctx.port]) {
    assert.equal((await call(ctx.port, "GET", "/api/session", { headers: { Host: host } })).status, 200, host);
  }
});

test("with the private network chosen, a Tailscale address or a .ts.net name is a good Host; a name that only ends like one is not", async (t) => {
  const ctx = await make(t, { reach: "private", opts: { os: { networkInterfaces: () => ({}) } } }); // (this PC's own network cards are not looked at)
  for (const host of ["100.101.102.103:" + ctx.port, "100.64.0.1", "my-pc.tail1234.ts.net", "my-pc.tail1234.ts.net:443", "MY-PC.TAIL1234.TS.NET"]) {
    assert.equal((await call(ctx.port, "GET", "/api/session", { headers: { Host: host } })).status, 200, host);
  }
  for (const host of ["ts.net", "evil.ts.net.example.com", "100.64.0.1.evil.com", "100.200.0.1", "10.0.0.1", "my pc.ts.net", "-.ts.net.evil", "x.ts.net@evil.com"]) {
    assert.equal((await call(ctx.port, "GET", "/api/session", { headers: { Host: host } })).status, 421, host);
  }
  await ctx.remote.set({ reach: "local" });
  assert.equal((await call(ctx.port, "GET", "/api/session", { headers: { Host: "100.101.102.103:" + ctx.port } })).status, 421, "back to local: the private names are refused again");
});

test("a POST needs the X-LLMChat header and a same-origin Origin, or it is refused before anything is read", async (t) => {
  const ctx = await make(t);
  const dev = await pairDevice(ctx);
  const same = "http://127.0.0.1:" + ctx.port;
  const ok = await cmd(ctx, dev.cookie, { cmd: "snapshot" }, { headers: { Origin: same } });
  assert.equal(ok.status, 200, "the phone page's own request");
  assert.equal((await cmd(ctx, dev.cookie, { cmd: "snapshot" })).status, 200, "no Origin (a plain client) is fine with the header");
  const n = ctx.bridge.sent.length;
  const refused = [
    await cmd(ctx, dev.cookie, { cmd: "snapshot" }, { csrf: false }),
    await cmd(ctx, dev.cookie, { cmd: "snapshot" }, { headers: { "X-LLMChat": "0" } }),
    await cmd(ctx, dev.cookie, { cmd: "snapshot" }, { headers: { "X-LLMChat": "true" } }),
    await cmd(ctx, dev.cookie, { cmd: "snapshot" }, { headers: { Origin: "http://evil.example" } }),
    await cmd(ctx, dev.cookie, { cmd: "snapshot" }, { headers: { Origin: "http://127.0.0.1:1" } }),
    await cmd(ctx, dev.cookie, { cmd: "snapshot" }, { headers: { Origin: "null" } }),
    await cmd(ctx, dev.cookie, { cmd: "snapshot" }, { headers: { Origin: "garbage" } }),
    await call(ctx.port, "POST", "/api/pair", { body: { code: "AAAA-AAAA" }, csrf: false }),
    await call(ctx.port, "POST", "/api/forget", { csrf: false, cookie: dev.cookie }),
  ];
  for (const r of refused) assert.equal(r.status, 403, r.text);
  assert.equal(ctx.bridge.sent.length, n, "none of them reached the window");
  assert.equal(ctx.remote.state().devices.length, 1, "and the forget request removed nothing");
});

// ---------------- pairing ----------------

test("pairing: a code made on the PC gives a device a cookie; the cookie is HttpOnly and Strict, and only its hash is stored", async (t) => {
  const ctx = await make(t);
  const p = ctx.remote.startPairing({ tools: true, commands: false });
  assert.match(p.pairing.code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  assert.equal(p.pairing.expires, ctx.clock.t + LIMITS.pairMs);
  const typed = p.pairing.code.toLowerCase().replace("-", " ");
  const r = await call(ctx.port, "POST", "/api/pair", { body: { code: typed, name: "Lior's <b>phone</b>\n" } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, device: { name: "Lior's b phone /b", tools: true, commands: false } });
  const sc = r.cookie[0];
  assert.match(sc, new RegExp("^" + COOKIE + "=[A-Za-z0-9_-]{40,}; "));
  assert.match(sc, /; HttpOnly/);
  assert.match(sc, /; SameSite=Strict/);
  assert.match(sc, /; Path=\//);
  assert.equal(/Secure/.test(sc), false, "plain http on the loopback: no Secure flag");
  const token = sc.split(";")[0].slice(COOKIE.length + 1);
  const stored = fs.readFileSync(ctx.file, "utf8");
  assert.equal(stored.includes(token), false, "the token itself is not on disk");
  const dev = JSON.parse(stored).devices[0];
  assert.equal(dev.hash, crypto.createHash("sha256").update(token).digest("hex"));
  assert.equal(ctx.remote.state().pairing, null, "the code is used up");
  assert.equal(JSON.stringify(ctx.remote.state()).includes(dev.hash), false, "the hash never goes to the Settings page");
  assert.equal(JSON.stringify(ctx.remote.state()).includes(token), false);
  const again = await call(ctx.port, "POST", "/api/pair", { body: { code: p.pairing.code } });
  assert.equal(again.status, 403, "one code, one device");
  const s = await call(ctx.port, "GET", "/api/session", { cookie: sc.split(";")[0] });
  assert.deepEqual(s.json, { app: "Local LLM Chat", version: "1.2.3", paired: true, up: true, device: { name: "Lior's b phone /b", tools: true, commands: false } });
});

test("behind `tailscale serve` (https forwarded from the loopback address) the cookie is also Secure; without that header it is not", async (t) => {
  const ctx = await make(t);
  const p = ctx.remote.startPairing({ tools: true });
  const r = await call(ctx.port, "POST", "/api/pair", { body: { code: p.pairing.code }, headers: { "X-Forwarded-Proto": "https" } });
  assert.match(r.cookie[0], /; Secure/);
  const plain = await call(ctx.port, "GET", "/api/session", { cookie: "llmchat_device=junk", headers: { "X-Forwarded-Proto": "https" } });
  assert.match(plain.cookie[0], /Max-Age=0; Secure/);
  const q = ctx.remote.startPairing({ tools: true });
  const r2 = await call(ctx.port, "POST", "/api/pair", { body: { code: q.pairing.code } });
  assert.equal(/Secure/.test(r2.cookie[0]), false);
});

test("the pairing flags are chosen on the PC: commands need tools, and no flag means chat only", async (t) => {
  const ctx = await make(t);
  const chat = await pairDevice(ctx, { tools: false, commands: true, name: "chat only" });
  assert.deepEqual(chat.device, { name: "chat only", tools: false, commands: false });
  const tools = await pairDevice(ctx, { tools: true, commands: false, name: "tools" });
  assert.deepEqual(tools.device, { name: "tools", tools: true, commands: false });
  const both = await pairDevice(ctx, { tools: true, commands: true, name: "both" });
  assert.deepEqual(both.device, { name: "both", tools: true, commands: true });
  assert.deepEqual(ctx.remote.state().devices.map((d) => [d.name, d.tools, d.commands]), [["chat only", false, false], ["tools", true, false], ["both", true, true]]);
});

test("a wrong code: five tries and the code is gone, even for the right one", async (t) => {
  const ctx = await make(t);
  const p = ctx.remote.startPairing({ tools: true });
  const wrong = (code) => call(ctx.port, "POST", "/api/pair", { body: { code } });
  for (let i = 0; i < LIMITS.pairTries - 1; i++) {
    const r = await wrong("AAAA-AAAA");
    assert.equal(r.status, 403);
    assert.match(r.json.error, /not right/);
  }
  assert.notEqual(ctx.remote.state().pairing, null, "still open after four");
  const last = await wrong("ZZZZ-ZZZZ");
  assert.equal(last.status, 403);
  assert.match(last.json.error, /too many wrong codes/i);
  assert.equal(ctx.remote.state().pairing, null);
  const late = await wrong(p.pairing.code);
  assert.equal(late.status, 403, "the right code, too late");
  assert.match(late.json.error, /no pairing is open/i);
  assert.equal(ctx.remote.state().devices.length, 0);
});

test("a code and a wrong shape: short, long, missing, a number, an object, an array, not JSON", async (t) => {
  const ctx = await make(t);
  const p = ctx.remote.startPairing({ tools: true });
  const real = p.pairing.code.replace("-", "");
  for (const body of [{ code: real.slice(0, 7) }, { code: real + "A" }, { code: "" }, {}, { code: 12345678 }, { code: { a: 1 } }, { code: [real] }, { code: null }]) {
    const r = await call(ctx.port, "POST", "/api/pair", { body });
    assert.equal(r.status, 403, JSON.stringify(body));
    if (ctx.remote.state().pairing === null) ctx.remote.startPairing({ tools: true });
  }
  assert.equal((await call(ctx.port, "POST", "/api/pair", { body: "[1]" })).status, 400);
  assert.equal((await call(ctx.port, "POST", "/api/pair", { body: "{not json" })).status, 400);
  assert.equal((await call(ctx.port, "POST", "/api/pair", { body: "null" })).status, 400);
  assert.equal(ctx.remote.state().devices.length, 0);
});

test("a code lives five minutes; a new one replaces the old; Cancel closes it", async (t) => {
  const ctx = await make(t);
  const a = ctx.remote.startPairing({ tools: true });
  ctx.clock.t += LIMITS.pairMs + 1;
  const late = await call(ctx.port, "POST", "/api/pair", { body: { code: a.pairing.code } });
  assert.equal(late.status, 403);
  assert.match(late.json.error, /no pairing is open/i);
  const b = ctx.remote.startPairing({ tools: true });
  const c = ctx.remote.startPairing({ tools: true });
  assert.notEqual(b.pairing.code, c.pairing.code);
  assert.equal((await call(ctx.port, "POST", "/api/pair", { body: { code: b.pairing.code } })).status, 403, "the replaced code is dead");
  const d = ctx.remote.startPairing({ tools: true });
  ctx.remote.cancelPairing();
  assert.equal(ctx.remote.state().pairing, null);
  assert.equal((await call(ctx.port, "POST", "/api/pair", { body: { code: d.pairing.code } })).status, 403, "a cancelled code is dead");
});

test("ten wrong codes in a minute lock pairing for a minute; a removed phone asking again and again, and a stranger with no code open, do not", async (t) => {
  const ctx = await make(t);
  const wrong = () => call(ctx.port, "POST", "/api/pair", { body: { code: "AAAA-AAAA" } });
  for (let i = 0; i < 30; i++) assert.equal((await wrong()).status, 403, "no pairing is open: there is nothing to guess, and nothing counts");
  for (let round = 0; round < 2; round++) {
    ctx.remote.startPairing({ tools: true }); // five wrong tries use a code up
    for (let i = 0; i < 5; i++) assert.equal((await wrong()).status, 403, "round " + round + " try " + i);
  }
  const locked = await wrong();
  assert.equal(locked.status, 429);
  assert.equal(locked.headers["retry-after"], "60");
  const p = ctx.remote.startPairing({ tools: true });
  assert.equal((await call(ctx.port, "POST", "/api/pair", { body: { code: p.pairing.code } })).status, 429, "even the right code waits");
  ctx.clock.t += LIMITS.lockMs + 1;
  const ok = await call(ctx.port, "POST", "/api/pair", { body: { code: p.pairing.code } });
  assert.equal(ok.status, 200, "a minute later it works");

  const ctx2 = await make(t);
  for (let i = 0; i < 40; i++) {
    const r = await call(ctx2.port, "POST", "/api/cmd", { cookie: COOKIE + "=" + crypto.randomBytes(32).toString("base64url"), body: { cmd: "snapshot" } });
    assert.equal(r.status, 401);
    assert.equal((await call(ctx2.port, "GET", "/api/events", { cookie: COOKIE + "=stale" })).status, 401);
  }
  const p2 = ctx2.remote.startPairing({ tools: true });
  assert.equal((await call(ctx2.port, "POST", "/api/pair", { body: { code: p2.pairing.code } })).status, 200, "stale cookies are not failed pairings");
});

test("there is room for ten devices; the eleventh needs one removed", async (t) => {
  const ctx = await make(t);
  for (let i = 0; i < LIMITS.devices; i++) await pairDevice(ctx, { name: "d" + i });
  const p = ctx.remote.startPairing({ tools: true });
  assert.equal(p.ok, false);
  assert.match(p.error, /10 paired devices/);
  await ctx.remote.revoke(ctx.remote.state().devices[3].id);
  assert.equal(ctx.remote.startPairing({ tools: true }).ok, true);
});

// ---------------- the session, forgetting, revoking, expiry ----------------

test("/api/session says whether this browser is paired; a cookie that matches no device is cleared", async (t) => {
  const ctx = await make(t);
  const none = await call(ctx.port, "GET", "/api/session");
  assert.deepEqual(none.json, { app: "Local LLM Chat", version: "1.2.3", paired: false, up: true, device: null });
  assert.deepEqual(none.cookie, [], "no cookie, nothing to clear");
  const stale = await call(ctx.port, "GET", "/api/session", { cookie: COOKIE + "=" + crypto.randomBytes(32).toString("base64url") });
  assert.equal(stale.json.paired, false);
  assert.match(stale.cookie[0], new RegExp("^" + COOKIE + "=; .*Max-Age=0"));
  for (const odd of [COOKIE + "=", COOKIE + "=a b", COOKIE + "=" + "x".repeat(500), COOKIE + "=%00", "garbage", ";;;"]) {
    const r = await call(ctx.port, "GET", "/api/session", { cookie: odd });
    assert.equal(r.status, 200, odd);
    assert.equal(r.json.paired, false, odd);
  }
});

test("Sign out on the phone removes that device, and its cookie stops working", async (t) => {
  const ctx = await make(t);
  const a = await pairDevice(ctx, { name: "a" });
  const b = await pairDevice(ctx, { name: "b" });
  const r = await call(ctx.port, "POST", "/api/forget", { cookie: a.cookie });
  assert.equal(r.status, 200);
  assert.match(r.cookie[0], /Max-Age=0/);
  assert.deepEqual(ctx.remote.state().devices.map((d) => d.name), ["b"]);
  assert.equal((await cmd(ctx, a.cookie, { cmd: "snapshot" })).status, 401);
  assert.equal((await cmd(ctx, b.cookie, { cmd: "snapshot" })).status, 200);
  assert.equal(JSON.parse(fs.readFileSync(ctx.file, "utf8")).devices.length, 1);
  assert.equal((await call(ctx.port, "POST", "/api/forget", { cookie: a.cookie })).status, 200, "again, with nothing to remove, is harmless");
  assert.equal(ctx.remote.state().devices.length, 1, "and removes nobody else");
  assert.equal((await call(ctx.port, "POST", "/api/forget")).status, 200, "so is a request with no cookie");
  assert.equal(ctx.remote.state().devices.length, 1);
});

test("revoking one device ends its open pages and nobody else's; Remove all ends every page", async (t) => {
  const ctx = await make(t);
  const a = await pairDevice(ctx, { name: "a" });
  const b = await pairDevice(ctx, { name: "b" });
  const sa = await stream(ctx.port, a.cookie);
  const sb = await stream(ctx.port, b.cookie);
  await until(() => ctx.remote.state().devices.every((d) => d.online));
  await ctx.remote.revoke(ctx.remote.state().devices.find((d) => d.name === "a").id);
  await until(() => sa.ended);
  assert.equal(sb.ended, false);
  assert.equal((await call(ctx.port, "GET", "/api/events", { cookie: a.cookie })).status, 401);
  assert.deepEqual(ctx.remote.state().devices.map((d) => [d.name, d.online]), [["b", true]]);
  await ctx.remote.revoke("not-a-device");
  await ctx.remote.revoke(undefined);
  assert.equal(ctx.remote.state().devices.length, 1);
  await ctx.remote.revokeAll();
  await until(() => sb.ended);
  assert.equal(ctx.remote.state().devices.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(ctx.file, "utf8")).devices.length, 0);
});

test("a device not used for 30 days is dropped; using it keeps it, and 'last seen' is written at most once a minute", async (t) => {
  const ctx = await make(t);
  const dev = await pairDevice(ctx);
  const t0 = ctx.clock.t;
  ctx.clock.t += 10 * 1000;
  await call(ctx.port, "GET", "/api/session", { cookie: dev.cookie });
  assert.equal(ctx.remote.state().devices[0].lastSeen, t0, "ten seconds later: not written again");
  ctx.clock.t += 2 * 60 * 1000;
  await call(ctx.port, "GET", "/api/session", { cookie: dev.cookie });
  assert.equal(ctx.remote.state().devices[0].lastSeen, ctx.clock.t, "two minutes later: written");
  ctx.clock.t += 29 * DAY;
  assert.equal((await call(ctx.port, "GET", "/api/session", { cookie: dev.cookie })).json.paired, true, "29 days: still there");
  ctx.clock.t += 31 * DAY;
  const gone = await call(ctx.port, "GET", "/api/session", { cookie: dev.cookie });
  assert.equal(gone.json.paired, false, "31 days idle: gone");
  assert.equal(ctx.remote.state().devices.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(ctx.file, "utf8")).devices.length, 0, "and gone from the file");
});

test("what was paired is still paired after a restart, and the server comes back on by itself", async (t) => {
  const first = await make(t);
  const dev = await pairDevice(first, { tools: true, commands: false, name: "kept" });
  await first.remote.dispose();
  const second = await make(t, { stateDir: first.dir, enable: false, port: first.port });
  assert.equal(second.remote.state().running, true, "turned on in remote.json, so it runs");
  assert.equal(second.remote.state().port, first.port);
  const s = await call(first.port, "GET", "/api/session", { cookie: dev.cookie });
  assert.deepEqual(s.json.device, { name: "kept", tools: true, commands: false });
  assert.equal(s.json.paired, true);
  assert.equal(s.json.up, false, "the window has not said it is there yet");
});

// ---------------- commands ----------------

test("a command needs a paired device; what it sends on is only what the window understands", async (t) => {
  const FULL = { tools: true, commands: true }; // what the device was paired with: the window gets it with send and regenerate
  const ctx = await make(t);
  const dev = await pairDevice(ctx);
  assert.equal((await call(ctx.port, "POST", "/api/cmd", { body: { cmd: "snapshot" } })).status, 401);
  assert.equal((await call(ctx.port, "POST", "/api/cmd", { cookie: COOKIE + "=nope", body: { cmd: "snapshot" } })).status, 401);
  assert.equal(ctx.bridge.sent.length, 0);

  const good = [
    [{ cmd: "snapshot" }, { cmd: "snapshot" }],
    [{ cmd: "new", junk: 1 }, { cmd: "new" }],
    [{ cmd: "stop" }, { cmd: "stop" }],
    [{ cmd: "regenerate" }, { cmd: "regenerate", perm: FULL }],
    [{ cmd: "regenerate", chat: "abc" }, { cmd: "regenerate", chat: "abc", perm: FULL }],
    [{ cmd: "select", id: 17, extra: "x" }, { cmd: "select", chat: 17 }],
    [{ cmd: "select", id: "abc", chat: "other" }, { cmd: "select", chat: "abc" }],
    [{ cmd: "send", text: "x", id: 99 }, { cmd: "send", text: "x", perm: FULL }],
    [{ cmd: "send", text: "x", chat: 7 }, { cmd: "send", text: "x", chat: 7, perm: FULL }],
    [{ cmd: "send", text: "x", chat: null }, { cmd: "send", text: "x", chat: null, perm: FULL }],
    [{ cmd: "send", text: "  hello  ", tools: true, path: "C:\\x", perm: { tools: false } }, { cmd: "send", text: "hello", perm: FULL }],
  ];
  for (const [input, sent] of good) {
    const r = await cmd(ctx, dev.cookie, input);
    assert.equal(r.status, 200, JSON.stringify(input));
    assert.deepEqual(r.json, { ok: true });
    assert.deepEqual(ctx.bridge.sent[ctx.bridge.sent.length - 1], sent);
  }
  ctx.clock.t += LIMITS.cmdWindowMs + 1; // a new rate window for the many that follow
  const n = ctx.bridge.sent.length;
  const bad = [
    {}, { cmd: "run_command" }, { cmd: "tools:run" }, { cmd: "constructor" }, { cmd: "__proto__" }, { cmd: 5 }, { cmd: ["send"] },
    { cmd: "select" }, { cmd: "select", id: {} }, { cmd: "select", id: [1] }, { cmd: "select", id: "" }, { cmd: "select", id: "x".repeat(101) }, { cmd: "select", id: null }, { cmd: "select", id: Infinity },
    { cmd: "send", text: "x", chat: {} }, { cmd: "send", text: "x", chat: "" }, { cmd: "regenerate", chat: [1] }, { cmd: "regenerate", chat: "x".repeat(101) },
    { cmd: "send" }, { cmd: "send", text: "" }, { cmd: "send", text: "   \n " }, { cmd: "send", text: 5 }, { cmd: "send", text: ["a"] }, { cmd: "send", text: "x".repeat(LIMITS.text + 1) },
    { cmd: "answer", callId: "c1" }, { cmd: "answer", callId: "c1", choice: "chat" }, { cmd: "answer", callId: "c1", choice: "stop" }, { cmd: "answer", callId: "c1", choice: "Allow" }, { cmd: "answer", choice: "once" }, { cmd: "answer", callId: 5, choice: "once" }, { cmd: "answer", callId: "", choice: "once" },
  ];
  for (const b of bad) {
    const r = await cmd(ctx, dev.cookie, b);
    assert.equal(r.status, 400, JSON.stringify(b).slice(0, 80));
  }
  assert.equal((await cmd(ctx, dev.cookie, "[1]")).status, 400);
  assert.equal((await cmd(ctx, dev.cookie, "null")).status, 400);
  assert.equal((await cmd(ctx, dev.cookie, "{oops")).status, 400);
  assert.equal(ctx.bridge.sent.length, n, "none of those reached the window");
  assert.equal((await cmd(ctx, dev.cookie, { cmd: "send", text: "x".repeat(LIMITS.text) })).status, 200, "the longest allowed text goes");
});

test("a command that is too large is refused with a 413 and never read, and the server goes on", async (t) => {
  const ctx = await make(t);
  const dev = await pairDevice(ctx);
  for (let i = 0; i < 3; i++) {
    const r = await cmd(ctx, dev.cookie, JSON.stringify({ cmd: "send", text: "a".repeat(LIMITS.body + 10) }));
    assert.equal(r.status, 413);
  }
  const p = await call(ctx.port, "POST", "/api/pair", { body: JSON.stringify({ code: "a".repeat(LIMITS.body * 2) }) });
  assert.equal(p.status, 413, "pairing is open to anyone, so it is cut too");
  assert.equal(ctx.bridge.sent.length, 0);
  assert.equal((await cmd(ctx, dev.cookie, { cmd: "snapshot" })).status, 200);
});

test("what the window answers is what the phone is told: its error text, a timeout, no window", async (t) => {
  const ctx = await make(t);
  const dev = await pairDevice(ctx);
  ctx.bridge.handler = async () => ({ ok: false, error: "A reply is being written." });
  const busy = await cmd(ctx, dev.cookie, { cmd: "new" });
  assert.equal(busy.status, 409);
  assert.equal(busy.json.error, "A reply is being written.");
  ctx.bridge.handler = async () => ({ ok: false, error: "e".repeat(1000) });
  assert.equal((await cmd(ctx, dev.cookie, { cmd: "new" })).json.error.length, 300, "a long error is cut");
  ctx.bridge.handler = async () => ({ ok: false });
  assert.equal((await cmd(ctx, dev.cookie, { cmd: "new" })).json.error, "That did not work.");
  ctx.bridge.handler = async () => ({ ok: "true" });
  assert.equal((await cmd(ctx, dev.cookie, { cmd: "new" })).status, 409, "only a true ok is a yes");
  ctx.bridge.handler = async () => undefined;
  assert.equal((await cmd(ctx, dev.cookie, { cmd: "new" })).status, 409);
  ctx.bridge.handler = async () => { throw new Error("timeout"); };
  const late = await cmd(ctx, dev.cookie, { cmd: "new" });
  assert.equal(late.status, 504);
  ctx.bridge.handler = () => { throw new Error("sync"); };
  assert.equal((await cmd(ctx, dev.cookie, { cmd: "new" })).status, 504, "a bridge that throws is a timeout too");
  ctx.remote.rendererUp(false);
  ctx.bridge.handler = async () => ({ ok: true });
  const n = ctx.bridge.sent.length;
  const none = await cmd(ctx, dev.cookie, { cmd: "new" });
  assert.equal(none.status, 503);
  assert.match(none.json.error, /window is not open/i);
  assert.equal(ctx.bridge.sent.length, n, "nothing is sent to a window that is not there");
});

test("one device may send 40 commands in 10 seconds; the next waits, and so does only that device", async (t) => {
  const ctx = await make(t);
  const a = await pairDevice(ctx, { name: "a" });
  const b = await pairDevice(ctx, { name: "b" });
  for (let i = 0; i < LIMITS.cmdMax; i++) assert.equal((await cmd(ctx, a.cookie, { cmd: "snapshot" })).status, 200, "command " + i);
  assert.equal((await cmd(ctx, a.cookie, { cmd: "snapshot" })).status, 429);
  assert.equal((await cmd(ctx, b.cookie, { cmd: "snapshot" })).status, 200, "another device is not held up");
  ctx.clock.t += LIMITS.cmdWindowMs + 1;
  assert.equal((await cmd(ctx, a.cookie, { cmd: "snapshot" })).status, 200, "ten seconds later it goes again");
});

// ---------------- approvals ----------------

const ASK_READ = { callId: "c1", kind: "read", tool: "read_file", question: "Allow?", rows: [], blocks: [], warnings: [], args: "", askedAt: 0 };
const ASK_SHELL = { callId: "c2", kind: "shell", tool: "run_command", question: "Run?", rows: [], blocks: [], warnings: [], args: "", askedAt: 0 };
const withAsk = (ask) => ({ kind: "full", rev: 1, status: {}, chats: [], current: null, chat: null, ask });
const answer = (ctx, cookie, callId, choice) => cmd(ctx, cookie, { cmd: "answer", callId, choice });

test("an answer is passed on only for the card that is open now, and only by a device allowed that kind of card", async (t) => {
  const ctx = await make(t);
  const chat = await pairDevice(ctx, { tools: false, name: "chat" });
  const tools = await pairDevice(ctx, { tools: true, commands: false, name: "tools" });
  const full = await pairDevice(ctx, { tools: true, commands: true, name: "full" });

  assert.equal((await answer(ctx, full.cookie, "c1", "once")).status, 409, "no card is open");
  assert.equal(ctx.bridge.sent.length, 0);

  ctx.remote.publish(withAsk(ASK_READ));
  assert.equal((await answer(ctx, chat.cookie, "c1", "once")).status, 403, "a chat-only device cannot allow a file read");
  assert.equal((await answer(ctx, chat.cookie, "c1", "deny")).status, 403, "nor deny: the card is for the PC");
  assert.equal((await answer(ctx, tools.cookie, "other", "once")).status, 409, "a card that is not the open one");
  assert.equal(ctx.bridge.sent.length, 0);
  assert.equal((await answer(ctx, tools.cookie, "c1", "once")).status, 200);
  assert.deepEqual(ctx.bridge.sent, [{ cmd: "answer", callId: "c1", choice: "once", kind: "read" }]);
  assert.equal((await answer(ctx, full.cookie, "c1", "deny")).status, 200);

  ctx.remote.publish(withAsk(ASK_SHELL));
  const tr = await answer(ctx, tools.cookie, "c2", "once");
  assert.equal(tr.status, 403, "tools without commands cannot run a command");
  assert.match(tr.json.error, /may not run commands/);
  assert.equal((await answer(ctx, tools.cookie, "c1", "once")).status, 409, "the old card is closed");
  assert.equal((await answer(ctx, full.cookie, "c2", "once")).status, 200);
  assert.equal(ctx.bridge.sent.length, 3);
});

test("the open card is known from the window's views: a patch that closes it, a full view without it, and the window going away all close it", async (t) => {
  const ctx = await make(t);
  const dev = await pairDevice(ctx);
  ctx.remote.publish(withAsk(ASK_READ));
  assert.equal((await answer(ctx, dev.cookie, "c1", "deny")).status, 200);
  ctx.remote.publish({ kind: "patch", rev: 2, chats: [] });
  assert.equal((await answer(ctx, dev.cookie, "c1", "deny")).status, 200, "a patch that says nothing about the card leaves it open");
  ctx.remote.publish({ kind: "patch", rev: 3, ask: null });
  assert.equal((await answer(ctx, dev.cookie, "c1", "deny")).status, 409, "ask: null closes it");
  ctx.remote.publish({ kind: "patch", rev: 4, ask: ASK_SHELL });
  assert.equal((await answer(ctx, dev.cookie, "c2", "once")).status, 200);
  ctx.remote.publish(withAsk(null));
  assert.equal((await answer(ctx, dev.cookie, "c2", "once")).status, 409, "a full view without a card closes it");
  ctx.remote.publish(withAsk(ASK_READ));
  ctx.remote.rendererUp(false);
  ctx.remote.rendererUp(true);
  assert.equal((await answer(ctx, dev.cookie, "c1", "once")).status, 409, "the window was reloaded: its card is gone");
  for (const junk of [{ callId: 5, kind: "read" }, "x", [], { kind: "read" }]) {
    ctx.remote.publish(withAsk(ASK_READ));
    ctx.remote.publish({ kind: "patch", rev: 9, ask: junk });
    assert.equal((await answer(ctx, dev.cookie, "c1", "once")).status, 409, JSON.stringify(junk));
  }
});

test("read, write, web and library cards need the tools permission; shell, and any kind this code does not know, need the commands permission", async (t) => {
  const ctx = await make(t);
  const tools = await pairDevice(ctx, { tools: true, commands: false, name: "tools" });
  const full = await pairDevice(ctx, { tools: true, commands: true, name: "full" });
  for (const kind of ["read", "write", "web", "library"]) {
    ctx.remote.publish(withAsk(Object.assign({}, ASK_READ, { kind, callId: "k" })));
    assert.equal((await answer(ctx, tools.cookie, "k", "once")).status, 200, "kind " + kind);
  }
  for (const kind of ["shell", "", "SHELL", "shell ", "exec", undefined, 5, null]) {
    ctx.remote.publish(withAsk(Object.assign({}, ASK_READ, { kind, callId: "k" })));
    assert.equal((await answer(ctx, tools.cookie, "k", "once")).status, 403, "kind " + JSON.stringify(kind) + " is not for a tools-only device");
    assert.equal((await answer(ctx, full.cookie, "k", "once")).status, 200, "kind " + JSON.stringify(kind) + " is for a device with commands");
  }
});

// ---------------- the live stream ----------------

test("the live stream: a device that is not paired is refused; a paired one gets hello, then the window's views", async (t) => {
  const ctx = await make(t);
  const refused = await stream(ctx.port, COOKIE + "=nope");
  assert.equal(refused.status, 401);
  assert.equal((await call(ctx.port, "GET", "/api/events")).status, 401);
  assert.equal(ctx.bridge.clientLog.filter((n) => n > 0).length, 0, "a refused page is not a watcher");

  const dev = await pairDevice(ctx, { tools: true, commands: false, name: "watcher" });
  const s = await stream(ctx.port, dev.cookie);
  assert.equal(s.status, 200);
  assert.match(s.headers["content-type"], /text\/event-stream/);
  assert.equal(s.headers["cache-control"], "no-store");
  await until(() => s.named("hello").length === 1);
  assert.deepEqual(s.named("hello")[0], { up: true, version: "1.2.3", device: { name: "watcher", tools: true, commands: false } });
  assert.equal(ctx.bridge.clientLog[ctx.bridge.clientLog.length - 1], 1, "the window is told one phone is watching");
  assert.equal(ctx.remote.state().clients, 1);
  assert.equal(ctx.remote.state().devices[0].online, true);

  const view = { kind: "full", rev: 5, status: { connected: true }, chats: [{ id: 1, title: "Zażółć 日本語", n: 2 }], current: 1, chat: null, ask: null };
  assert.equal(ctx.remote.publish(view), true);
  await until(() => s.named("view").length === 1);
  assert.deepEqual(s.named("view")[0], view);

  ctx.remote.rendererUp(false);
  await until(() => s.named("app").length === 1);
  assert.deepEqual(s.named("app")[0], { up: false });
  assert.equal(ctx.remote.publish({ kind: "patch", rev: 6 }), true);
  await until(() => s.named("app").length === 2);
  assert.deepEqual(s.named("app")[1], { up: true }, "a view from the window means it is there");

  s.close();
  await until(() => ctx.bridge.clientLog[ctx.bridge.clientLog.length - 1] === 0);
  assert.equal(ctx.remote.state().clients, 0);
  assert.equal(ctx.remote.state().devices[0].online, false);
});

test("a device may keep four pages open, the PC twelve in all; a closed page makes room", async (t) => {
  const ctx = await make(t);
  const a = await pairDevice(ctx, { name: "a" });
  const open = [];
  for (let i = 0; i < 4; i++) { const s = await stream(ctx.port, a.cookie); assert.equal(s.status, 200); open.push(s); }
  const fifth = await stream(ctx.port, a.cookie);
  assert.equal(fifth.status, 429);
  open[0].close();
  await until(() => ctx.remote.state().clients === 3);
  const room = await stream(ctx.port, a.cookie);
  assert.equal(room.status, 200);
  open.push(room);
  for (const s of open) s.close();
  await until(() => ctx.remote.state().clients === 0);
  const devs = [];
  for (let i = 0; i < 4; i++) devs.push(await pairDevice(ctx, { name: "x" + i }));
  const all = [];
  for (let i = 0; i < 3; i++) for (const d of devs) { const s = await stream(ctx.port, d.cookie); if (all.length < LIMITS.streamsTotal) assert.equal(s.status, 200, "page " + all.length); all.push(s); }
  await until(() => ctx.remote.state().clients >= LIMITS.streamsTotal);
  const over = await stream(ctx.port, devs[0].cookie);
  assert.equal(over.status, 429, "the 13th page, whoever opens it");
  for (const s of all) s.close();
});

test("a view is passed to every open page; a view that is not one, or is too large, is not", async (t) => {
  const ctx = await make(t);
  const a = await pairDevice(ctx, { name: "a" });
  const b = await pairDevice(ctx, { name: "b" });
  const sa = await stream(ctx.port, a.cookie);
  const sb = await stream(ctx.port, b.cookie);
  await until(() => ctx.remote.state().clients === 2);
  for (const bad of [null, undefined, "x", 5, [], { kind: "other" }, { kind: "snapshot" }, {}]) assert.equal(ctx.remote.publish(bad), false, JSON.stringify(bad));
  const circular = { kind: "full" }; circular.self = circular;
  assert.equal(ctx.remote.publish(circular), false, "a view that cannot be written as JSON");
  assert.equal(ctx.remote.publish({ kind: "full", rev: 1, chats: [] }), true);
  await until(() => sa.named("view").length === 1 && sb.named("view").length === 1);
  const big = { kind: "full", rev: 2, filler: "x".repeat(LIMITS.view + 10) };
  assert.equal(ctx.remote.publish(big), false);
  await until(() => sa.named("view").length === 2);
  assert.deepEqual(sa.named("view")[1], { kind: "error", error: "This chat is too large to show here." }, "the phones are told, not left on a stale chat");
  assert.equal(sa.named("view").length, 2);
  assert.equal(sb.named("view").length, 2);
});

test("a window that is not there is said on the session and on the page; a reply is never sent to it", async (t) => {
  const ctx = await make(t, { up: false });
  const dev = await pairDevice(ctx);
  assert.equal((await call(ctx.port, "GET", "/api/session", { cookie: dev.cookie })).json.up, false);
  const s = await stream(ctx.port, dev.cookie);
  await until(() => s.named("hello").length === 1);
  assert.equal(s.named("hello")[0].up, false);
  assert.equal((await cmd(ctx, dev.cookie, { cmd: "snapshot" })).status, 503);
  ctx.remote.rendererUp(true);
  await until(() => s.named("app").length === 1);
  assert.equal(ctx.bridge.clientLog[ctx.bridge.clientLog.length - 1], 1, "when the window comes up it is told how many are watching");
  assert.equal((await cmd(ctx, dev.cookie, { cmd: "snapshot" })).status, 200);
});

test("the Settings page is told of every change, and what it is told never holds a token or a hash", async (t) => {
  const ctx = await make(t);
  const before = ctx.changes.length;
  const dev = await pairDevice(ctx, { name: "shown" });
  assert.ok(ctx.changes.length > before);
  const last = ctx.changes[ctx.changes.length - 1];
  assert.deepEqual(Object.keys(last).sort(), ["clients", "devices", "enabled", "error", "pairing", "port", "reach", "running", "tailnet", "up", "urls"]);
  assert.deepEqual(Object.keys(last.devices[0]).sort(), ["commands", "createdAt", "id", "lastSeen", "name", "online", "tools"]);
  for (const s of ctx.changes) {
    const text = JSON.stringify(s);
    assert.equal(text.includes(dev.token), false);
    assert.equal(/"hash"/.test(text), false);
  }
  const p = ctx.remote.startPairing({ tools: true });
  assert.equal(ctx.remote.state().pairing.code, p.pairing.code);
  assert.equal(ctx.remote.state().pairing.commands, false);
});

test("a throwing onChange or bridge never takes the server down", async (t) => {
  const ctx = await make(t, { opts: { onChange: () => { throw new Error("settings page is gone"); } } });
  ctx.bridge.clients = () => { throw new Error("window is gone"); };
  const dev = await pairDevice(ctx);
  const s = await stream(ctx.port, dev.cookie);
  await until(() => s.named("hello").length === 1);
  ctx.remote.rendererUp(false);
  ctx.remote.rendererUp(true);
  s.close();
  await sleep(50);
  assert.equal((await call(ctx.port, "GET", "/api/session")).status, 200);
});

// ---------------- what was found in review ----------------

test("a turn a phone starts carries what that device may do, from the server and never from the phone", async (t) => {
  const ctx = await make(t);
  const chat = await pairDevice(ctx, { tools: false, name: "chat" });
  const tools = await pairDevice(ctx, { tools: true, commands: false, name: "tools" });
  for (const [dev, perm] of [[chat, { tools: false, commands: false }], [tools, { tools: true, commands: false }]]) {
    ctx.bridge.sent.length = 0;
    assert.equal((await cmd(ctx, dev.cookie, { cmd: "send", text: "hi", perm: { tools: true, commands: true } })).status, 200);
    assert.equal((await cmd(ctx, dev.cookie, { cmd: "regenerate", perm: { tools: true, commands: true }, tools: true })).status, 200);
    assert.deepEqual(ctx.bridge.sent.map((m) => m.perm), [perm, perm], "send and regenerate: " + JSON.stringify(perm));
  }
  ctx.bridge.sent.length = 0;
  await cmd(ctx, chat.cookie, { cmd: "stop" });
  await cmd(ctx, chat.cookie, { cmd: "new", perm: { tools: true } });
  assert.deepEqual(ctx.bridge.sent, [{ cmd: "stop" }, { cmd: "new" }], "the other commands carry nothing of the kind");
});

test("an answer is sent on with the kind of card it was checked against, so that the window can check it too", async (t) => {
  const ctx = await make(t);
  const full = await pairDevice(ctx);
  ctx.remote.publish(withAsk(ASK_SHELL));
  assert.equal((await answer(ctx, full.cookie, "c2", "deny")).status, 200);
  assert.deepEqual(ctx.bridge.sent, [{ cmd: "answer", callId: "c2", choice: "deny", kind: "shell" }]);
});

test("a card the window showed is forgotten when the last page closes: nobody is watching it, so it cannot be known to be open still", async (t) => {
  const ctx = await make(t);
  const dev = await pairDevice(ctx);
  const s = await stream(ctx.port, dev.cookie);
  await until(() => s.named("hello").length === 1);
  ctx.remote.publish(withAsk(ASK_READ));
  s.close();
  await until(() => ctx.remote.state().clients === 0);
  assert.equal((await answer(ctx, dev.cookie, "c1", "once")).status, 409, "no open card is known any more");
  assert.equal(ctx.bridge.sent.length, 0);
  const s2 = await stream(ctx.port, dev.cookie);
  ctx.remote.publish(withAsk(ASK_READ)); // the window publishes again when a page connects
  assert.equal((await answer(ctx, dev.cookie, "c1", "once")).status, 200);
  s2.close();
});

test("a device removed while its request was still arriving does not get that command run", async (t) => {
  const ctx = await make(t);
  const dev = await pairDevice(ctx);
  const body = JSON.stringify({ cmd: "send", text: "do it" });
  const sock = net.connect(ctx.port, "127.0.0.1");
  const answered = new Promise((resolve) => { let buf = ""; sock.on("data", (c) => { buf += c; if (/\r\n\r\n/.test(buf)) resolve(buf); }); sock.on("close", () => resolve("")); });
  sock.write("POST /api/cmd HTTP/1.1\r\nHost: 127.0.0.1:" + ctx.port + "\r\nX-LLMChat: 1\r\nContent-Type: application/json\r\nCookie: " + dev.cookie + "\r\nContent-Length: " + body.length + "\r\nConnection: close\r\n\r\n" + body.slice(0, 5));
  await sleep(100);
  await ctx.remote.revoke(ctx.remote.state().devices[0].id);
  sock.write(body.slice(5));
  const reply = await answered;
  assert.match(reply, /^HTTP\/1\.1 401/);
  assert.equal(ctx.bridge.sent.length, 0, "nothing reached the window");
  sock.destroy();
});

test("behind tailscale serve (https forwarded from the loopback address) a .ts.net name is a good Host also with 'This PC only'; without that it is not", async (t) => {
  const ctx = await make(t); // reach: local
  const serve = { Host: "my-pc.tail1234.ts.net", "X-Forwarded-Proto": "https" };
  const s = await call(ctx.port, "GET", "/api/session", { headers: serve });
  assert.equal(s.status, 200);
  assert.equal((await call(ctx.port, "GET", "/", { headers: serve })).status, 200);
  const p = ctx.remote.startPairing({ tools: true });
  const r = await call(ctx.port, "POST", "/api/pair", { headers: Object.assign({ Origin: "https://my-pc.tail1234.ts.net" }, serve), body: { code: p.pairing.code, name: "via serve" } });
  assert.equal(r.status, 200, r.text);
  assert.match(r.cookie[0], /; Secure/, "and the cookie is Secure");
  for (const host of ["my-pc.tail1234.ts.net", "evil.example", "ts.net", "x.ts.net.evil.com"]) {
    const h = host === "my-pc.tail1234.ts.net" ? { Host: host } : { Host: host, "X-Forwarded-Proto": "https" };
    assert.equal((await call(ctx.port, "GET", "/api/session", { headers: h })).status, 421, JSON.stringify(h) + ": a .ts.net name is trusted only with the forwarded https, and only that name");
  }
});

test("a device may open 12 live pages in 10 seconds (each makes the window build a view); then it waits, and only that device", async (t) => {
  const ctx = await make(t);
  const a = await pairDevice(ctx, { name: "a" });
  const b = await pairDevice(ctx, { name: "b" });
  for (let i = 0; i < LIMITS.opensMax; i++) {
    const s = await stream(ctx.port, a.cookie);
    assert.equal(s.status, 200, "open " + i);
    s.close();
    await until(() => ctx.remote.state().clients === 0);
  }
  const over = await stream(ctx.port, a.cookie); // (a page that is let in stays open: only its status is read)
  assert.equal(over.status, 429);
  over.close();
  const other = await stream(ctx.port, b.cookie);
  assert.equal(other.status, 200, "another device is not held up");
  other.close();
  ctx.clock.t += LIMITS.opensWindowMs + 1;
  const again = await stream(ctx.port, a.cookie);
  assert.equal(again.status, 200, "ten seconds later it opens again");
  again.close();
});

test("with the same cookie name twice, the one that matches a device is the one that counts, and a good device is not logged out", async (t) => {
  const ctx = await make(t);
  const dev = await pairDevice(ctx);
  for (const cookie of [COOKIE + "=junk; " + dev.cookie, dev.cookie + "; " + COOKIE + "=junk", COOKIE + "=a; " + COOKIE + "=b; " + dev.cookie]) {
    const r = await call(ctx.port, "GET", "/api/session", { cookie });
    assert.equal(r.json.paired, true, cookie.slice(0, 60));
    assert.equal(r.cookie.length, 0, "no clearing cookie for a good device");
  }
  const none = await call(ctx.port, "GET", "/api/session", { cookie: COOKIE + "=junk; " + COOKIE + "=also" });
  assert.equal(none.json.paired, false);
  assert.match(none.cookie[0], /Max-Age=0/, "when none matches it is cleared");
});

test("a device with a page open is in use, and one idle for 30 days with none is dropped, so that it does not fill the ten places", async (t) => {
  const ctx = await make(t);
  const live = await pairDevice(ctx, { name: "live" });
  for (let i = 0; i < LIMITS.devices - 1; i++) await pairDevice(ctx, { name: "idle" + i });
  assert.equal(ctx.remote.state().devices.length, LIMITS.devices);
  const s = await stream(ctx.port, live.cookie);
  await until(() => s.named("hello").length === 1);
  ctx.clock.t += 31 * DAY;
  ctx.remote.heartbeat();
  const names = ctx.remote.state().devices.map((d) => d.name);
  assert.deepEqual(names, ["live"], "the device with a page open stays; the idle ones go");
  const still = await call(ctx.port, "GET", "/api/session", { cookie: live.cookie });
  assert.equal(still.json.paired, true);
  s.close();

  const ctx2 = await make(t);
  for (let i = 0; i < LIMITS.devices; i++) await pairDevice(ctx2, { name: "d" + i });
  assert.equal(ctx2.remote.startPairing({ tools: true }).ok, false, "full");
  ctx2.clock.t += 31 * DAY;
  assert.equal(ctx2.remote.startPairing({ tools: true }).ok, true, "devices idle for 30 days do not count against the limit");
});

test("a failed write of remote.json is said in Settings and tried again; a removed device is not silently kept in the file", async (t) => {
  const real = fs;
  let failing = false;
  const flaky = Object.assign({}, real, {
    renameSync: (...a) => { if (failing) { const e = new Error("locked"); e.code = "EPERM"; throw e; } return real.renameSync(...a); },
  });
  const ctx = await make(t, { opts: { fs: flaky } });
  const dev = await pairDevice(ctx);
  assert.equal(JSON.parse(fs.readFileSync(ctx.file, "utf8")).devices.length, 1);
  failing = true;
  await ctx.remote.revoke(ctx.remote.state().devices[0].id);
  assert.equal(ctx.remote.state().devices.length, 0);
  assert.equal((await call(ctx.port, "GET", "/api/session", { cookie: dev.cookie })).json.paired, false, "gone at once");
  assert.match(ctx.remote.state().error, /Could not save remote\.json \(EPERM\)/);
  assert.equal(JSON.parse(fs.readFileSync(ctx.file, "utf8")).devices.length, 1, "the file still has it");
  failing = false;
  ctx.remote.heartbeat();
  assert.equal(ctx.remote.state().error, "", "the next heartbeat writes it, and the message goes");
  assert.equal(JSON.parse(fs.readFileSync(ctx.file, "utf8")).devices.length, 0);
});

test("the limits are the ones the README and Settings say (a change to one is a decision, not an accident)", () => {
  const MIN = 60 * 1000;
  assert.equal(LIMITS.pairMs, 5 * MIN, "a code lives 5 minutes");
  assert.equal(LIMITS.pairTries, 5, "and 5 wrong tries");
  assert.equal(LIMITS.failMax, 10, "10 wrong codes in ...");
  assert.equal(LIMITS.failWindowMs, MIN, "... a minute lock pairing ...");
  assert.equal(LIMITS.lockMs, MIN, "... for a minute");
  assert.equal(LIMITS.idleMs, 30 * 24 * 60 * MIN, "a device idle for 30 days is dropped");
  assert.equal(LIMITS.devices, 10);
  assert.equal(LIMITS.cmdMax, 40);
  assert.equal(LIMITS.cmdWindowMs, 10 * 1000);
  assert.equal(LIMITS.streamsPerDevice, 4);
  assert.equal(LIMITS.streamsTotal, 12);
  assert.equal(LIMITS.replyMs, 15 * 1000, "the window has 15 s to answer");
  assert.equal(LIMITS.heartbeatMs, 20 * 1000);
  assert.equal(LIMITS.text, 100000);
  assert.equal(LIMITS.body, 256 * 1024);
});

test("a pairing started with nothing said (or only commands) is chat-only: tools are never on by default, and commands need tools", async (t) => {
  const ctx = await make(t);
  for (const o of [undefined, {}, { commands: true }, { tools: false, commands: true }, { tools: 1 }, { tools: "yes" }]) {
    const p = ctx.remote.startPairing(o);
    assert.equal(p.ok, true);
    assert.deepEqual([p.pairing.tools, p.pairing.commands], [false, false], JSON.stringify(o));
  }
  assert.deepEqual([ctx.remote.startPairing({ tools: true }).pairing.tools, ctx.remote.startPairing({ tools: true }).pairing.commands], [true, false]);
  assert.deepEqual([ctx.remote.startPairing({ tools: true, commands: true }).pairing.tools, ctx.remote.startPairing({ tools: true, commands: true }).pairing.commands], [true, true]);
});

test("the kinds of tool call that the 'tools' permission covers are the same here and in the page, and every other kind needs 'commands'", () => {
  const fa = require("../fileaccess.js");
  assert.deepEqual([...TOOL_KINDS].sort(), [...fa.KIND_TOOLS].sort());
  const kinds = new Set(Object.values(fa.KIND));
  assert.deepEqual([...kinds].sort(), [...fa.KINDS].sort(), "every kind a tool can have is a known kind");
  assert.deepEqual([...kinds].filter((k) => !TOOL_KINDS.has(k)), ["shell"], "and the only one that needs 'commands' is the command");
});

test("a remote.json that could not be written is written again when the app quits, so a removed device does not come back", async (t) => {
  const real = fs;
  let failing = false;
  const flaky = Object.assign({}, real, {
    renameSync: (...a) => { if (failing) { const e = new Error("locked"); e.code = "EPERM"; throw e; } return real.renameSync(...a); },
  });
  const ctx = await make(t, { opts: { fs: flaky } });
  await pairDevice(ctx);
  assert.equal(JSON.parse(fs.readFileSync(ctx.file, "utf8")).devices.length, 1);
  failing = true;
  await ctx.remote.revoke(ctx.remote.state().devices[0].id);
  assert.match(ctx.remote.state().error, /Could not save/);
  failing = false;
  await ctx.remote.dispose(); // no heartbeat came in between
  assert.equal(JSON.parse(fs.readFileSync(ctx.file, "utf8")).devices.length, 0);
});
