"use strict";
// fetch_url on a Mac (webtools.js). The platform is an option of fetchUrl and checkUrl (process.platform at the time of
// the call when none is given), so all of this runs on Windows and Linux too, and nothing here reaches the internet: the
// name lookups are stand-ins and the servers are on 127.0.0.1.
//
// The first half pins win32 and linux with literal answers (they are what the tests of the other platforms have always
// said); the second is darwin: file paths, names only a local network answers, the VPN "fake IP" range, the system
// Keychain's roots (and NODE_EXTRA_CA_CERTS's), the request's User-Agent, and that "no route" says the same everywhere.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const https = require("https");
const { execFile } = require("child_process");
const w = require("../webtools");

const T = { timeout: 20000 };
const WIN_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) LocalLLMChat/1.0";
const MAC_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) LocalLLMChat/1.0";
const ACCEPT = "text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.9,*/*;q=0.5";

// The same self-signed certificate as in webtools.test.js: localhost and 127.0.0.1, an EC P-256 key made for the tests, good until 2126.
const TEST_KEY = [
  "-----BEGIN PRIVATE KEY-----",
  "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg9NFjVuqiRoSlITPX",
  "nGYVwgUaaq9QJLrdhWkvljIFfaKhRANCAAT/m07Vn7SsPg0mV5pRrDqI9umIFF3p",
  "AQLEBzSItG+pghYKr4dYRfPLo6Xi2Foe/1I5swNxRyVKb+kTlCDPo+4+",
  "-----END PRIVATE KEY-----",
  "",
].join("\n");
const TEST_CERT = [
  "-----BEGIN CERTIFICATE-----",
  "MIIBmjCCAUGgAwIBAgIUf1K975gymztGgdzYMpfUrU7JZ2IwCgYIKoZIzj0EAwIw",
  "FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIxMjE0MDI0NFoYDzIxMjYxMTE4",
  "MTQwMjQ0WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO",
  "PQMBBwNCAAT/m07Vn7SsPg0mV5pRrDqI9umIFF3pAQLEBzSItG+pghYKr4dYRfPL",
  "o6Xi2Foe/1I5swNxRyVKb+kTlCDPo+4+o28wbTAdBgNVHQ4EFgQUj5aGstULth1p",
  "HupdfUNLBWUE0sEwHwYDVR0jBBgwFoAUj5aGstULth1pHupdfUNLBWUE0sEwDwYD",
  "VR0TAQH/BAUwAwEB/zAaBgNVHREEEzARgglsb2NhbGhvc3SHBH8AAAEwCgYIKoZI",
  "zj0EAwIDRwAwRAIgb8xh9U4k/tX6Qc5kzCCEnJQoBmg3x/6t4mm2otsl5vQCIGab",
  "paGOpYyf0Wzbbf2/FdXPR2ZXItQGotroPRnineg/",
  "-----END CERTIFICATE-----",
  "",
].join("\n");

const closeServer = (s) => { s.closeAllConnections(); return new Promise((resolve) => s.close(resolve)); };

// A dns.lookup stand-in that answers from a table and records every call.
function stubLookup(table) {
  const calls = [];
  const lookup = (host, options, cb) => {
    calls.push(host);
    const answer = table[host];
    if (!answer) {
      const e = new Error("getaddrinfo ENOTFOUND " + host);
      e.code = "ENOTFOUND";
      process.nextTick(cb, e);
      return;
    }
    process.nextTick(cb, null, answer.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
  };
  lookup.calls = calls;
  return lookup;
}

// A web server on 127.0.0.1 that keeps the headers of every request it gets.
async function webServer(t, handler) {
  const seen = [];
  const s = http.createServer((req, res) => {
    seen.push(req.headers);
    if (handler) { handler(req, res); return; }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("hello from the test server");
  });
  await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
  t.after(() => closeServer(s));
  return { port: s.address().port, seen };
}
async function tlsServer(t, handler) {
  const seen = [];
  const s = https.createServer({ key: TEST_KEY, cert: TEST_CERT }, (req, res) => {
    seen.push(req.url);
    if (handler) { handler(req, res); return; }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("secret page");
  });
  await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
  t.after(() => closeServer(s));
  return { port: s.address().port, seen };
}

// ---------------- win32 and linux: as before ----------------

for (const platform of ["win32", "linux", undefined]) {
  test((platform || "no platform") + ": the request headers say Windows, in the order they always did", T, () => {
    const h = w.requestHeaders(platform);
    assert.deepEqual(h, { "User-Agent": WIN_UA, Accept: ACCEPT, "Accept-Language": "en-US,en;q=0.8", "Accept-Encoding": "gzip, deflate, br" });
    assert.deepEqual(Object.keys(h), ["User-Agent", "Accept", "Accept-Language", "Accept-Encoding"]);
  });
}

for (const platform of ["win32", "linux"]) {
  test(platform + ": a path or a local network's name is checked as it always was (no file-path refusal, no name refusal)", T, () => {
    assert.equal(w.checkUrl("/Users/me/a.txt", { platform }).url.href, "https://users/me/a.txt");
    assert.equal(w.checkUrl("~/a.txt", { platform }).url.href, "https://~/a.txt");
    assert.equal(w.checkUrl("~", { platform }).url.href, "https://~/");
    assert.equal(w.checkUrl("//example.com/x", { platform }).url.href, "https://example.com/x");
    for (const u of ["http://printer.local/", "http://nas.lan/x", "http://a.home.arpa/", "http://db.internal/", "http://x.corp:8080/", "http://intranet/", "http://localdomain/"]) {
      assert.equal(w.checkUrl(u, { platform }).url.href, u, u);
    }
    assert.throws(() => w.checkUrl("http://localhost/", { platform }), /Refused: localhost is on this computer/);
  });

  test(platform + ": a name answered in 198.18.0.0/15 is refused with the old sentence and nothing more, and a .local name is looked up", T, async () => {
    const lookup = stubLookup({ "fake.example.com": ["198.18.0.7"], "printer.local": ["10.0.0.9"] });
    const r = await w.fetchUrl({ url: "http://fake.example.com/" }, { platform, lookup });
    assert.deepEqual(r, { ok: false, text: "Error: Refused: fake.example.com is on this computer or a private network; fetch_url only reaches public web sites.", summary: "Refused fake.example.com (private address)" });
    const p = await w.fetchUrl({ url: "http://printer.local/" }, { platform, lookup });
    assert.equal(p.text, "Error: Refused: printer.local is on this computer or a private network; fetch_url only reaches public web sites.");
    assert.deepEqual(lookup.calls, ["fake.example.com", "printer.local"], "the .local name was looked up (and refused by its answer)");
  });

  test(platform + ": an unreachable host is said as before", T, () => {
    assert.deepEqual(w.failure({ code: "EHOSTUNREACH" }, "", { host: "nas.example", platform }),
      { ok: false, text: "Error: nas.example cannot be reached from this computer (no network route); it may be offline.", summary: "Unreachable: nas.example" });
  });

  test(platform + ": the request that is sent says Windows, and the system roots are not asked for", T, async (t) => {
    const srv = await webServer(t);
    const asked = [];
    const r = await w.fetchUrl({ url: "http://127.0.0.1:" + srv.port + "/" }, { platform, allowPrivate: true, timeoutMs: 5000, tls: { getCACertificates: (k) => { asked.push(k); return []; } } });
    assert.equal(r.ok, true, r.text);
    assert.equal(srv.seen[0]["user-agent"], WIN_UA);
    assert.deepEqual(asked, []);
  });

  test(platform + ": a certificate that only the system roots would vouch for is refused (Node's own list is used)", T, async (t) => {
    const srv = await tlsServer(t);
    const asked = [];
    const r = await w.fetchUrl({ url: "https://127.0.0.1:" + srv.port + "/" }, { platform, allowPrivate: true, timeoutMs: 5000, tls: { getCACertificates: (k) => { asked.push(k); return k === "system" ? [TEST_CERT] : []; } } });
    assert.equal(r.ok, false);
    assert.match(r.text, /security certificate is not valid/);
    assert.deepEqual(asked, []);
    assert.equal(srv.seen.length, 0);
  });
}

// ---------------- darwin ----------------

test("darwin: the request says Macintosh, and only the one token of the headers is different", T, async (t) => {
  assert.deepEqual(w.requestHeaders("darwin"), { "User-Agent": MAC_UA, Accept: ACCEPT, "Accept-Language": "en-US,en;q=0.8", "Accept-Encoding": "gzip, deflate, br" });
  const srv = await webServer(t);
  const r = await w.fetchUrl({ url: "http://127.0.0.1:" + srv.port + "/" }, { platform: "darwin", allowPrivate: true, timeoutMs: 5000 });
  assert.equal(r.ok, true, r.text);
  assert.equal(srv.seen[0]["user-agent"], MAC_UA);
  assert.equal(srv.seen[0].accept, ACCEPT);
  assert.equal(srv.seen[0]["accept-encoding"], "gzip, deflate, br");
});

test("darwin: a file path is not a web address (it says to use read_file), and //host/x still is one", T, () => {
  for (const p of ["/Users/me/a.txt", "/etc/hosts", "~/Documents/a.txt", "~"]) {
    assert.throws(() => w.checkUrl(p, { platform: "darwin" }), (e) => e.message === "That is a file path, not a web address; use read_file." && e.summary === "Not a web address", p);
  }
  assert.equal(w.checkUrl("//example.com/x", { platform: "darwin" }).url.href, "https://example.com/x");
  // The words around an address that the model sometimes adds (spaces, angle brackets, quotes) do not hide a path.
  for (const p of ["  /Users/me/a.txt  ", "</Users/me/a.txt>", "\"~/a.txt\""]) assert.throws(() => w.checkUrl(p, { platform: "darwin" }), /file path/, p);
});

test("darwin: names that only a local network answers are refused before any lookup, as private addresses are", T, async () => {
  const lookup = stubLookup({});
  for (const name of ["printer.local", "NAS.LAN", "router.home.arpa", "db.internal", "x.corp", "intranet", "host.localdomain", "a.b.local", "printer.local."]) {
    const r = await w.fetchUrl({ url: "http://" + name + "/x" }, { platform: "darwin", lookup, timeoutMs: 2000 });
    assert.equal(r.ok, false, name);
    assert.match(r.text, /^Error: Refused: .* is on this computer or a private network; fetch_url only reaches public web sites\.$/, name);
    assert.equal(r.summary.startsWith("Refused "), true, name);
  }
  assert.deepEqual(lookup.calls, [], "no name was looked up");
  // Names that merely end the same way, and the web, are not touched.
  for (const ok of ["http://notlocal.example/", "http://example.com/", "http://locally.example/", "http://my-corp.com/", "http://internal.example.com/"]) {
    assert.equal(w.checkUrl(ok, { platform: "darwin" }).url.href, ok, ok);
  }
});

test("darwin: the test switch (allowPrivate) still opens the local names, as it does localhost", T, () => {
  assert.equal(w.checkUrl("http://printer.local/", { platform: "darwin", allowPrivate: true }).url.href, "http://printer.local/");
});

test("darwin: a name answered in 198.18.0.0/15 is refused with the reason (a VPN or proxy in fake-IP mode)", T, async () => {
  const lookup = stubLookup({ "fake.example.com": ["198.19.255.1"], "private.example.com": ["10.1.2.3"] });
  const r = await w.fetchUrl({ url: "http://fake.example.com/" }, { platform: "darwin", lookup });
  assert.equal(r.ok, false);
  assert.ok(r.text.startsWith("Error: Refused: fake.example.com is on this computer or a private network; fetch_url only reaches public web sites. "), r.text);
  assert.match(r.text, /fake\.example\.com was answered with 198\.19\.255\.1, an address that a VPN or proxy in fake-IP mode/);
  assert.equal(r.summary, "Refused fake.example.com (private address)");
  const p = await w.fetchUrl({ url: "http://private.example.com/" }, { platform: "darwin", lookup });
  assert.equal(p.text, "Error: Refused: private.example.com is on this computer or a private network; fetch_url only reaches public web sites.", "an ordinary private address has no such sentence");
});

test("darwin: the roots of the system are trusted as well (a certificate they vouch for is read), and asked for once for the whole fetch", T, async (t) => {
  const srv = await tlsServer(t, (req, res) => {
    if (req.url === "/start") { res.writeHead(302, { Location: "/next" }); res.end(); return; }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("secret page");
  });
  const asked = [];
  const tlsStub = { getCACertificates: (kind) => { asked.push(kind); return kind === "system" ? [TEST_CERT] : []; } };
  const r = await w.fetchUrl({ url: "https://127.0.0.1:" + srv.port + "/start" }, { platform: "darwin", allowPrivate: true, timeoutMs: 5000, tls: tlsStub });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /secret page/);
  assert.deepEqual(srv.seen, ["/start", "/next"], "one redirect was followed");
  assert.deepEqual(asked, ["default", "system"], "the lists are read once, not once for each address");
});

test("darwin: Node's default list is the base of the roots, whether or not the system's list holds the same ones", T, async (t) => {
  const srv = await tlsServer(t);
  const url = "https://127.0.0.1:" + srv.port + "/";
  // (A root in the default list only, as NODE_EXTRA_CA_CERTS puts it there; and the same root in both lists, as a Node started with the system store has it.)
  for (const lists of [{ default: [TEST_CERT], system: [] }, { default: [TEST_CERT], system: [TEST_CERT] }]) {
    const r = await w.fetchUrl({ url }, { platform: "darwin", allowPrivate: true, timeoutMs: 5000, tls: { getCACertificates: (k) => lists[k] || [] } });
    assert.equal(r.ok, true, r.text);
    assert.match(r.text, /secret page/);
  }
});

// A list given to https.request replaces Node's own, so the roots that NODE_EXTRA_CA_CERTS names (they live only in Node's default
// list) have to be in it: a Mac behind a company proxy that is started with that variable must go on trusting it. The variable is
// read when Node starts, so this runs in a child Node, against a server here whose certificate is trusted by nothing but the variable.
function fetchInChild(platform, url, extraCerts) {
  const env = Object.assign({}, process.env);
  for (const k of ["NODE_USE_SYSTEM_CA", "NODE_EXTRA_CA_CERTS", "NODE_TEST_CONTEXT"]) delete env[k];
  if (extraCerts) env.NODE_EXTRA_CA_CERTS = extraCerts;
  const code = "require(process.argv[1]).fetchUrl({ url: process.argv[2] }, { platform: process.argv[3], allowPrivate: true, timeoutMs: 10000 })" +
    ".then((r) => process.stdout.write(JSON.stringify(r)));";
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ["-e", code, require.resolve("../webtools"), url, platform], { env, timeout: 30000, windowsHide: true }, (err, out, errOut) => {
      if (err) reject(new Error(String(errOut || err.message)));
      else resolve(JSON.parse(out));
    });
  });
}

test("darwin: a root named by NODE_EXTRA_CA_CERTS is trusted as well, as it is on every other platform", T, async (t) => {
  const srv = await tlsServer(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-extraca-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pem = path.join(dir, "extra.pem");
  fs.writeFileSync(pem, TEST_CERT);
  const url = "https://127.0.0.1:" + srv.port + "/";
  for (const platform of ["win32", "darwin"]) {
    const ok = await fetchInChild(platform, url, pem);
    assert.equal(ok.ok, true, platform + ": " + ok.text);
    assert.match(ok.text, /secret page/, platform);
    const refused = await fetchInChild(platform, url, "");
    assert.equal(refused.ok, false, platform + " without the variable: the same certificate is refused");
    assert.match(refused.text, /DEPTH_ZERO_SELF_SIGNED_CERT/, platform);
  }
});

test("darwin: with no roots from the system the same certificate is refused, and a Node without the function or a failing one changes nothing", T, async (t) => {
  const srv = await tlsServer(t);
  const url = "https://127.0.0.1:" + srv.port + "/";
  const stubs = [
    { getCACertificates: () => [] },
    {},
    { getCACertificates: () => { throw new Error("no keychain"); } },
    { getCACertificates: "not a function" },
  ];
  for (const tlsStub of stubs) {
    const r = await w.fetchUrl({ url }, { platform: "darwin", allowPrivate: true, timeoutMs: 5000, tls: tlsStub });
    assert.equal(r.ok, false, JSON.stringify(Object.keys(tlsStub)));
    assert.equal(r.text, "Error: The site's security certificate is not valid (DEPTH_ZERO_SELF_SIGNED_CERT), so it was not read.");
  }
  assert.equal(srv.seen.length, 0, "no request got through");
});

test("darwin: the real tls of this Node does not break a plain http fetch, nor refuse a bad certificate", T, async (t) => {
  await w.warmSystemRoots(); // as the app does when it starts: a slow Keychain is not what is tested here
  const web = await webServer(t);
  const ok = await w.fetchUrl({ url: "http://127.0.0.1:" + web.port + "/" }, { platform: "darwin", allowPrivate: true, timeoutMs: 5000 });
  assert.equal(ok.ok, true, ok.text);
  const srv = await tlsServer(t);
  const bad = await w.fetchUrl({ url: "https://127.0.0.1:" + srv.port + "/" }, { platform: "darwin", allowPrivate: true, timeoutMs: 5000 });
  assert.equal(bad.ok, false);
  assert.match(bad.text, /security certificate is not valid/);
});

test("darwin: the system roots are read once, in a worker, without stopping this thread; elsewhere nothing is read", { timeout: 60000 }, async () => {
  assert.deepEqual(await w.warmSystemRoots("win32"), [], "not a Mac: nothing is read");
  if (process.platform !== "darwin" || typeof require("tls").getCACertificates !== "function") return;
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 5);
  const started = Date.now();
  const first = w.warmSystemRoots();
  const list = await first;
  clearInterval(timer);
  assert.ok(Array.isArray(list) && list.every((pem) => typeof pem === "string"), "a list of PEM texts");
  // The read happens off this thread: while it lasted, this thread's timers kept running.
  if (Date.now() - started > 200) assert.ok(ticks > 0, "the thread was free while the Keychain was read");
  assert.equal(w.warmSystemRoots(), first, "read once per process: a later call gets the same answer");
});

test("darwin: 'no route to host' is said as everywhere (fetch_url only connects to public addresses, which the Local Network permission does not cover)", T, () => {
  const ctx = { host: "nas.example", platform: "darwin" };
  for (const code of ["EHOSTUNREACH", "ENETUNREACH", "ENETDOWN"]) {
    assert.deepEqual(w.failure({ code }, "", ctx),
      { ok: false, text: "Error: nas.example cannot be reached from this computer (no network route); it may be offline.", summary: "Unreachable: nas.example" }, code);
    assert.deepEqual(w.failure({ code }, "", ctx), w.failure({ code }, "", { host: "nas.example", platform: "win32" }), code);
  }
  assert.equal(w.failure({ code: "ECONNREFUSED" }, "", ctx).text, "Error: nas.example refused the connection.");
});

// ---------------- the platform is read when the call is made ----------------

test("with no platform given, process.platform at the time of the call decides (not the one at load)", T, () => {
  const real = Object.getOwnPropertyDescriptor(process, "platform");
  const set = (p) => Object.defineProperty(process, "platform", { value: p, configurable: true });
  try {
    set("darwin");
    assert.throws(() => w.checkUrl("~/a.txt"), /file path/);
    assert.throws(() => w.checkUrl("http://printer.local/"), /Refused: printer\.local/);
    set("win32");
    assert.equal(w.checkUrl("~/a.txt").url.href, "https://~/a.txt");
    assert.equal(w.checkUrl("http://printer.local/").url.href, "http://printer.local/");
    set("linux");
    assert.equal(w.checkUrl("http://printer.local/").url.href, "http://printer.local/");
  } finally {
    Object.defineProperty(process, "platform", real);
  }
});

test("a platform that is not a string, or is empty, is the real one", T, () => {
  const real = Object.getOwnPropertyDescriptor(process, "platform");
  const set = (p) => Object.defineProperty(process, "platform", { value: p, configurable: true });
  try {
    for (const junk of [undefined, null, "", 5, {}]) {
      set("win32");
      assert.equal(w.checkUrl("http://printer.local/", { platform: junk }).url.href, "http://printer.local/");
      set("darwin");
      assert.throws(() => w.checkUrl("http://printer.local/", { platform: junk }), /Refused: printer\.local/);
    }
  } finally {
    Object.defineProperty(process, "platform", real);
  }
});
