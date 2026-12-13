"use strict";
// fetch_url (webtools.js) under plain Node: which addresses and URLs it refuses, DNS
// rebinding, redirects, compressed, cut and endless bodies, the deadline, content types,
// character sets and paging, and what htmlToText makes of normal and of hostile HTML.
// Nothing here reaches the internet: every fetch is either refused before it connects or
// goes to a server started below on 127.0.0.1, and host names are answered by stub lookups.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const https = require("https");
const net = require("net");
const zlib = require("zlib");
const os = require("os");
const { execFile } = require("child_process");

const w = require("../webtools");

// ---------- the local server ----------

const seen = []; // { method, url, headers } of every request the server got
let server;
let port;
let base; // "http://127.0.0.1:<port>"

const PAGE = "<!doctype html><html><head><title>Test &amp; Page</title>" +
  "<script>document.write('<p>hidden</p>')</script><style>p { color: red }</style></head>" +
  "<body><h1>Main heading</h1><p>First <b>para</b> with a <a href=\"sub/next.html\">relative link</a>.</p>" +
  "<ul><li>one</li><li>two</li></ul></body></html>";
const LONG = Array.from({ length: 600 }, (_, k) => "Line " + String(k + 1).padStart(5, "0") +
  ": lorem ipsum dolor sit amet, consectetur adipiscing elit.").join("\n") + "\n";
const EMOJI = "x".repeat(15999) + "\u{1F600}" + "y".repeat(100); // the pair straddles character 16,000
const JSON_SRC = `{"a":1,"big":12345678901234567890,"list":[1,2,{"x":"y\\u00e9"}],"empty":{},"arr":[]}`;
const OBJ = { name: "x", n: [1, 2.5, -3e-7], nested: { t: true, f: false, z: null }, s: "quote \" and \\ backslash" };
const ROWS = Array.from({ length: 20000 }, (_, k) => "row " + k + " " + ((k * 7919) % 10007)).join("\n");
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const bytes = (s) => Buffer.from(s, "latin1"); // one byte per character: windows-1252 test pages
let bomb = null; // 20 MB of "a", gzipped to about 20 KB

function reply(res, status, headers, body) {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(body || "");
  res.writeHead(status, Object.assign({ "Content-Length": data.length }, headers));
  res.end(data);
}
const redirect = (to) => (req, res) => reply(res, 302, { Location: typeof to === "function" ? to() : to }, "");

const routes = {
  "/page": (req, res) => reply(res, 200, { "Content-Type": "text/html; charset=utf-8" }, PAGE),
  "/plain": (req, res) => reply(res, 200, { "Content-Type": "text/plain" }, "hello\r\nworld\n"),
  "/empty": (req, res) => reply(res, 200, { "Content-Type": "text/plain" }, ""),
  "/gzip": (req, res) => reply(res, 200, { "Content-Type": "text/html", "Content-Encoding": "gzip" }, zlib.gzipSync("<p>gzip body</p>")),
  "/deflate": (req, res) => reply(res, 200, { "Content-Type": "text/html", "Content-Encoding": "deflate" }, zlib.deflateSync("<p>deflate body</p>")),
  "/rawdeflate": (req, res) => reply(res, 200, { "Content-Type": "text/html", "Content-Encoding": "deflate" }, zlib.deflateRawSync("<p>raw deflate body</p>")),
  "/br": (req, res) => reply(res, 200, { "Content-Type": "text/html", "Content-Encoding": "br" }, zlib.brotliCompressSync("<p>brotli body</p>")),
  "/badgzip": (req, res) => reply(res, 200, { "Content-Type": "text/plain", "Content-Encoding": "gzip" }, "this is not gzip at all"),
  "/compress": (req, res) => reply(res, 200, { "Content-Type": "text/plain", "Content-Encoding": "compress" }, "x"),
  "/bomb": (req, res) => reply(res, 200, { "Content-Type": "text/plain", "Content-Encoding": "gzip" }, bomb),
  "/endless": (req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    const chunk = Buffer.alloc(16384, "endless line\n");
    const pump = () => { while (!res.destroyed && res.write(chunk)) { /* until the socket is full */ } };
    res.on("drain", pump);
    res.on("close", () => res.removeListener("drain", pump));
    pump();
  },
  "/hang": () => { /* never answers */ },
  "/slowbody": (req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.write("the start of a body that never ends\n");
  },
  // The connection drops after part of the promised body, plain and gzipped.
  "/truncated": (req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": 1000 });
    res.write("partial text\n", () => setTimeout(() => res.socket.destroy(), 20));
  },
  "/truncated-gzip": (req, res) => {
    const gz = zlib.gzipSync(ROWS);
    res.writeHead(200, { "Content-Type": "text/plain", "Content-Encoding": "gzip", "Content-Length": gz.length });
    res.write(gz.subarray(0, gz.length >> 1), () => setTimeout(() => res.socket.destroy(), 20));
  },
  "/noloc": (req, res) => reply(res, 301, { "Content-Type": "text/plain" }, "moved somewhere"),
  "/missing": (req, res) => reply(res, 404, { "Content-Type": "text/html" }, "<h1>Not here</h1><p>Try the home page.</p>"),
  "/doc.pdf": (req, res) => reply(res, 200, { "Content-Type": "application/pdf" }, Buffer.concat([bytes("%PDF-1.7\n"), Buffer.alloc(1015, 32)])),
  "/img.png": (req, res) => reply(res, 200, { "Content-Type": "image/png" }, Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82])),
  "/data.json": (req, res) => reply(res, 200, { "Content-Type": "application/json; charset=utf-8" }, JSON_SRC),
  "/obj.json": (req, res) => reply(res, 200, { "Content-Type": "application/vnd.api+json" }, JSON.stringify(OBJ)),
  "/cp1252-header": (req, res) => reply(res, 200, { "Content-Type": "text/html; charset=windows-1252" }, bytes("<p>\x93quoted\x94 caf\xe9 \x80</p>")),
  "/cp1252-meta": (req, res) => reply(res, 200, { "Content-Type": "text/html" },
    bytes("<html><head><meta charset=\"windows-1252\"><title>caf\xe9</title></head><body><p>na\xefve \x96 dash</p></body></html>")),
  "/cp1252-equiv": (req, res) => reply(res, 200, { "Content-Type": "text/html" },
    bytes("<head><meta http-equiv=\"Content-Type\" content=\"text/html; charset=windows-1252\"></head><p>\xa9 2026</p>")),
  "/guess": (req, res) => reply(res, 200, { "Content-Type": "text/plain" }, bytes("caf\xe9 au lait")),
  "/bom": (req, res) => reply(res, 200, { "Content-Type": "text/plain" }, Buffer.concat([BOM, Buffer.from("h\u00e9llo")])),
  "/bom-wins": (req, res) => reply(res, 200, { "Content-Type": "text/plain; charset=windows-1252" }, Buffer.concat([BOM, Buffer.from("h\u00e9llo")])),
  "/long": (req, res) => reply(res, 200, { "Content-Type": "text/plain" }, LONG),
  "/emoji": (req, res) => reply(res, 200, { "Content-Type": "text/plain; charset=utf-8" }, EMOJI),
  "/sniff-html": (req, res) => reply(res, 200, {}, "\n  <!DOCTYPE html><title>Sniffed</title><p>yes</p>"),
  "/sniff-binary": (req, res) => reply(res, 200, {}, Buffer.from([1, 2, 3, 0, 4, 5, 6, 7, 8, 9, 10, 11])),
  "/sniff-text": (req, res) => reply(res, 200, {}, "just text"),
  "/sniff-bom-html": (req, res) => reply(res, 200, {}, Buffer.concat([BOM, Buffer.from(" <!DOCTYPE html><title>With BOM</title><p>bom</p>")])),
  "/sniff-utf16": (req, res) => reply(res, 200, {}, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("<html><p>wide</p></html>", "utf16le")])),
  "/sniff-pdf": (req, res) => reply(res, 200, {}, Buffer.concat([bytes("%PDF-1.4\n"), Buffer.from([0, 1, 2, 3])])),
  "/xhtml": (req, res) => reply(res, 200, { "Content-Type": "application/xhtml+xml" },
    "<html xmlns=\"http://www.w3.org/1999/xhtml\"><body><p>xhtml body</p></body></html>"),
  "/bigheader": (req, res) => reply(res, 200, { "Content-Type": "text/plain", "X-Big": "b".repeat(100000) }, "x"),
  "/to-file": redirect("file:///etc/passwd"),
  "/to-v6": redirect(() => "http://[::1]:" + port + "/page"),
  "/to-localhost": redirect(() => "http://localhost:" + port + "/page"),
  "/to-ten": redirect("http://10.0.0.1/page"),
  "/to-badport": redirect("http://127.0.0.1:25/"),
  "/to-creds": redirect(() => "http://user:pw@127.0.0.1:" + port + "/page"),
  "/to-name": redirect(() => "http://evil.example:" + port + "/page"),
  // The same site under its other name (www. or none), and a hop to the same site that leads on.
  "/to-www": redirect(() => "http://www.site.example:" + port + "/page"),
  "/to-apex": redirect(() => "http://site.example:" + port + "/page"),
  "/to-www-name": redirect(() => "http://www.site.example:" + port + "/to-name"),
  "/to-data": redirect("data:text/html,<p>x</p>"),
  "/to-js": redirect("javascript:alert(1)"),
  // An absolute URL with the scheme "localhost", not a host and a port. (Read as a host, it
  // is refused before any lookup: this test must not reach the network even if that breaks.)
  "/to-hostport": redirect("localhost:8080/x"),
  // A Location sent as raw UTF-8 bytes (Node writes each character of a header as one byte),
  // and one with a windows-1252 byte (é is 0xE9).
  "/to-utf8": redirect(Buffer.from("/café/שלום", "utf8").toString("latin1")),
  "/to-latin1": redirect("/caf\xe9?q=\xe9"),
  // The connection drops inside a UTF-8 character ("café ok " and the first byte of another).
  "/truncated-utf8": (req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": 100 });
    res.write(Buffer.from([0x63, 0x61, 0x66, 0xc3, 0xa9, 0x20, 0x6f, 0x6b, 0x20, 0xc3]), () => setTimeout(() => res.socket.destroy(), 20));
  },
  "/bigstatus": (req, res) => {
    res.writeHead(200, "A".repeat(30000), { "Content-Type": "text/plain", "Content-Length": 2 });
    res.end("hi");
  },
  // Three codings, undone in the reverse order of the list; four are too many.
  "/codings3": (req, res) => reply(res, 200, { "Content-Type": "text/html", "Content-Encoding": "gzip, deflate, br" },
    zlib.brotliCompressSync(zlib.deflateSync(zlib.gzipSync("<p>three codings</p>")))),
  "/codings4": (req, res) => reply(res, 200, { "Content-Type": "text/html", "Content-Encoding": "gzip, gzip, gzip, gzip" },
    zlib.gzipSync(zlib.gzipSync(zlib.gzipSync(zlib.gzipSync("<p>four</p>"))))),
  // A gzip stream of 300,000 empty deflate blocks (1.5 MB that decompress to nothing), sent
  // brotli-compressed: a step in the middle that turns a small body into a big stream.
  "/empty-gzip-under-br": (req, res) => {
    const blocks = Buffer.alloc(5 * 300000);
    for (let k = 0; k < 300000; k++) blocks.set([0x00, 0x00, 0x00, 0xff, 0xff], k * 5); // BFINAL=0 stored, LEN=0
    const gz = Buffer.concat([Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff]), blocks, Buffer.from([0x03, 0x00]), Buffer.alloc(8)]);
    reply(res, 200, { "Content-Type": "text/plain", "Content-Encoding": "gzip, br" }, zlib.brotliCompressSync(gz));
  },
  "/exact": (req, res) => reply(res, 200, { "Content-Type": "text/plain" }, "c".repeat(16000)),
  "/exact1": (req, res) => reply(res, 200, { "Content-Type": "text/plain" }, "c".repeat(16001)),
  "/unknown-charset": (req, res) => reply(res, 200, { "Content-Type": "text/plain; charset=utf-7" }, "café"),
  "/unknown-charset-meta": (req, res) => reply(res, 200, { "Content-Type": "text/html; charset=x-nonsense" },
    bytes("<meta charset=\"windows-1252\"><p>caf\xe9</p>")),
};

function handle(req, res) {
  seen.push({ method: req.method, url: req.url, headers: req.headers });
  const p = req.url.split("?")[0];
  const chain = /^\/r\/(\d+)$/.exec(p);
  if (chain) {
    const k = Number(chain[1]);
    // A relative Location: "4" from /r/5 is /r/4.
    if (k > 0) reply(res, 302, { Location: String(k - 1) }, "");
    else reply(res, 200, { "Content-Type": "text/plain" }, "arrived");
    return;
  }
  const route = routes[p];
  if (route) route(req, res);
  else reply(res, 404, { "Content-Type": "text/plain" }, "no such route");
}

test.before(async () => {
  bomb = zlib.gzipSync(Buffer.alloc(20 << 20, "a"));
  server = http.createServer(handle);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
  base = "http://127.0.0.1:" + port;
});

test.after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

// A fetch from the local server (allowPrivate: true, as only a test may). The platform is pinned to Windows because
// these tests are the reference for what a fetch says and sends there (the request's User-Agent, to the letter), so they
// give the same answers on every machine; what a Mac does differently is in mac-webtools.test.js.
const get = (p, opts, args) =>
  w.fetchUrl(Object.assign({ url: base + p }, args), Object.assign({ allowPrivate: true, timeoutMs: 5000, platform: "win32" }, opts));
// The page text in a result: between the header lines and the closing [notes].
function content(r) {
  const from = r.text.indexOf("\n\n") + 2;
  const to = r.text.lastIndexOf("\n\n[");
  return to >= from ? r.text.slice(from, to) : r.text.slice(from);
}
const fmt = (n) => n.toLocaleString("en-US");
const NET = { timeout: 15000 };

// A dns.lookup stand-in that answers from a table (or a function of the host and the call
// number) and records every call.
function stubLookup(table) {
  const calls = [];
  const lookup = (host, options, cb) => {
    calls.push({ host, options });
    const answer = typeof table === "function" ? table(host, calls.length) : table[host];
    if (!answer) {
      const e = new Error("getaddrinfo ENOTFOUND " + host);
      e.code = "ENOTFOUND";
      process.nextTick(cb, e);
      return;
    }
    const list = answer.map((address) => ({ address, family: net.isIP(address) }));
    if (options && options.all) process.nextTick(cb, null, list);
    else process.nextTick(cb, null, list[0].address, list[0].family);
  };
  lookup.calls = calls;
  return lookup;
}

const REFUSED = /^Refused: .+ is on this computer or a private network; fetch_url only reaches public web sites\.$/;

const listen = (s, host) => new Promise((resolve, reject) => { s.once("error", reject); s.listen(0, host || "127.0.0.1", resolve); });
const connections = (s) => new Promise((resolve) => s.getConnections((e, n) => resolve(e ? -1 : n)));

// A TCP server on 127.0.0.1 that answers the first bytes of each connection with
// answer(socket): raw bytes, for answers Node's own HTTP server will not send. stop()
// closes it and every connection it still has.
async function rawServer(answer) {
  const sockets = new Set();
  const s = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => {});
    sock.once("data", () => answer(sock));
  });
  await listen(s);
  s.stop = () => {
    for (const sock of sockets) sock.destroy();
    return new Promise((resolve) => s.close(resolve));
  };
  return s;
}

// ---------- addresses ----------

test("isBlockedAddress: this computer, private, special and malformed addresses are blocked", () => {
  const blocked = [
    "0.0.0.0", "0.1.2.3", "10.0.0.1", "10.255.255.255", "100.64.0.1", "100.127.255.254", "127.0.0.1",
    "127.255.255.254", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.0.0.8", "192.0.2.1",
    "192.88.99.1", "192.168.0.1", "192.168.255.255", "198.18.0.1", "198.19.255.255", "198.51.100.7",
    "203.0.113.9", "224.0.0.251", "239.255.255.250", "240.0.0.1", "255.255.255.255",
    "::", "::1", "0:0:0:0:0:0:0:1", "::127.0.0.1", "100::1", "2001::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "2001:1ff:ffff::1", "2001:db8::1", "3fff::1", "fc00::1", "fd12:3456:789a::1", "fe80::1", "fe80::1%eth0",
    "febf::1", "fec0::1", "ff02::1", "ff05::fb", "1::1", "4000::1", "[::1]",
    // IPv4-mapped IPv6 is judged by its IPv4 address
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.1.2.3", "::ffff:192.168.0.1", "::ffff:169.254.169.254",
    // NAT64, the well-known and the local-use prefix
    "64:ff9b::7f00:1", "64:ff9b::10.0.0.1", "64:ff9b::192.168.1.1", "64:ff9b:1::a00:1", "64:ff9b:1:a00:1::",
    // 6to4 of 127.0.0.1, 192.168.1.1 and 169.254.169.254
    "2002:7f00:1::1", "2002:c0a8:101::", "2002:a9fe:a9fe::1",
    // not addresses at all
    "", "localhost", "example.com", "1.2.3", "256.1.1.1", "01.2.3.4", "::g",
  ];
  for (const ip of blocked) assert.equal(w.isBlockedAddress(ip), true, ip);
  assert.equal(w.isBlockedAddress(undefined), true);
  assert.equal(w.isBlockedAddress(2130706433), true);
});

test("isBlockedAddress: public unicast addresses are allowed", () => {
  const allowed = [
    "8.8.8.8", "1.1.1.1", "9.9.9.9", "93.184.215.14", "100.63.255.255", "100.128.0.0", "126.255.255.255",
    "128.0.0.1", "169.253.255.255", "172.15.255.255", "172.32.0.0", "192.0.1.1", "192.88.98.255",
    "192.167.255.255", "192.169.0.0", "198.17.255.255", "198.20.0.0", "223.255.255.255",
    "2606:4700:4700::1111", "2001:4860:4860::8888", "2a00:1450:4001:80b::200e", "2001:200::1",
    "::ffff:8.8.8.8", "64:ff9b::8.8.8.8", "64:ff9b::808:808", "2002:808:808::1",
  ];
  for (const ip of allowed) assert.equal(w.isBlockedAddress(ip), false, ip);
});

// ---------- URLs ----------

test("checkUrl refuses what is not a public http(s) URL, with no network use", () => {
  const cases = [
    ["file:///etc/passwd", /^Only http:\/\/ and https:\/\/ web addresses can be fetched, not file: addresses\.$/],
    ["ftp://example.com/x", /not ftp: addresses/],
    ["javascript:alert(1)", /not javascript: addresses/],
    ["data:text/html,<p>x</p>", /not data: addresses/],
    ["C:\\Users\\me\\notes.txt", /looks like a file path/],
    ["https://user:secret@example.com/", /user name or password/],
    ["http://example.com:22/", /^Port 22 belongs to another kind of server/],
    ["http://example.com:6667/", /^Port 6667 /],
    ["http://localhost/", REFUSED], ["http://LOCALHOST.:3000/", REFUSED], ["http://api.localhost/", REFUSED],
    ["localhost:8080", REFUSED], ["http://127.1/", REFUSED], ["http://2130706433/", REFUSED],
    ["http://0x7f000001/", REFUSED], ["http://0x7f.1/", REFUSED], ["http://017700000001/", REFUSED],
    ["http://0/", REFUSED], ["http://[::1]/", REFUSED], ["http://[::ffff:127.0.0.1]/", REFUSED],
    ["http://[fe80::1]/", REFUSED], ["http://169.254.169.254/latest/meta-data/", REFUSED], ["http://192.168.1.1/", REFUSED],
    ["https://example.com/" + "a".repeat(4000), /^The URL is too long \(4020 characters; the limit is 4000\)\.$/],
    ["", /^A URL is needed/], ["   ", /^A URL is needed/], ["http://exa mple.com/", /^That is not a valid web address/],
  ];
  for (const [u, re] of cases) assert.throws(() => w.checkUrl(u), { message: re }, u);
  // The model sees the host as the URL parser wrote it.
  assert.throws(() => w.checkUrl("http://2130706433/"), { message: /^Refused: 127\.0\.0\.1 is on/ });
  assert.throws(() => w.checkUrl("http://[::ffff:127.0.0.1]/"), { message: /^Refused: \[::ffff:7f00:1\] is on/ });
});

test("checkUrl accepts public web addresses and fills in https://", () => {
  const accepted = [
    ["example.com/path?q=1", "https://example.com/path?q=1"],
    ["  https://Example.COM  ", "https://example.com/"],
    ["<https://example.com/a>", "https://example.com/a"],
    ["\"https://example.com/b\"", "https://example.com/b"],
    ["//example.com/x", "https://example.com/x"],
    ["example.com:8080/x", "https://example.com:8080/x"],
    ["HTTP://example.com:443/", "http://example.com:443/"],
    ["http://8.8.8.8/", "http://8.8.8.8/"],
    ["http://[2606:4700:4700::1111]/", "http://[2606:4700:4700::1111]/"],
    ["https://\u4f8b\u3048.jp/", "https://xn--r8jz45g.jp/"],
  ];
  for (const [u, href] of accepted) assert.equal(w.checkUrl(u).url.href, href, u);
  // allowPrivate is for tests: true lets this computer through, a function chooses addresses.
  assert.equal(w.checkUrl("http://127.0.0.1:8080/", { allowPrivate: true }).url.port, "8080");
  assert.equal(w.checkUrl("http://localhost/", { allowPrivate: true }).url.hostname, "localhost");
  assert.equal(w.checkUrl("http://10.1.2.3/", { allowPrivate: (ip) => ip === "10.1.2.3" }).url.hostname, "10.1.2.3");
  assert.throws(() => w.checkUrl("http://10.1.2.4/", { allowPrivate: (ip) => ip === "10.1.2.3" }), { message: REFUSED });
  assert.throws(() => w.checkUrl("http://localhost/", { allowPrivate: () => true }), { message: REFUSED });
});

test("fetchArgs reads the address and the start exactly as the run does", () => {
  // The approval card shows what fetchArgs returns, so it must agree with fetchUrl.
  assert.deepEqual(w.fetchArgs({ url: "https://example.com/a" }), { url: "https://example.com/a", start: 0 });
  assert.deepEqual(w.fetchArgs({ link: "example.com", start_char: 16000 }), { url: "example.com", start: 16000 });
  assert.deepEqual(w.fetchArgs({ url: "https://example.com/", start: "16,000" }), { url: "https://example.com/", start: 16000 });
  // The first start key that is given wins, even when it is 0.
  assert.deepEqual(w.fetchArgs({ url: "https://example.com/", start: 0, offset: 500 }), { url: "https://example.com/", start: 0 });
  assert.deepEqual(w.fetchArgs("https://example.com/doc"), { url: "https://example.com/doc", start: 0 });
  assert.deepEqual(w.fetchArgs("{\"address\":\"https://example.com/\",\"offset\":\"2_000\"}"), { url: "https://example.com/", start: 2000 });
  assert.deepEqual(w.fetchArgs({ url: "https://example.com/", start: -5 }), { url: "https://example.com/", start: 0 });
  assert.throws(() => w.fetchArgs({ url: "https://example.com/", start: "abc" }), { message: /^start must be a whole number/ });
  assert.throws(() => w.fetchArgs({}), { message: /^url is required/ });
});

test("checkUrl sees through disguised local addresses; port 0 is refused", () => {
  // The URL parser normalises these to a local host before the check: trailing dots,
  // full-width and ideographic characters, percent-encoding, backslashes, and the IPv6
  // forms that carry an IPv4 address.
  const disguised = [
    "http://localhost./", "http://LOCALHOST../", "http://foo.localhost./", "http://127.0.0.1./", "http://0177.0.0.1/",
    "http://%31%32%37.0.0.1/", "http://１２７．０．０．１/", "http://127。0。0。1/",
    "http://ｌｏｃａｌｈｏｓｔ/", "http:\\\\127.0.0.1\\x", "http:127.0.0.1/",
    "\\\\127.0.0.1\\share", "http://127.0.0.1\\@example.com/", "http://127.0.0.1#@example.com/", "http://[::]/",
    "http://0.0.0.0/", "http://[::ffff:0.0.0.0]/", "http://[::127.0.0.1]/", "http://[64:ff9b::a9fe:a9fe]/",
    "http://[2002:a9fe:a9fe::]/", "127.0.0.1:8080/x", "[::1]:8080",
  ];
  for (const u of disguised) assert.throws(() => w.checkUrl(u), { message: REFUSED }, u);
  assert.throws(() => w.checkUrl("http://example.com:0/"), { message: /^Port 0 is not a port a web site can use\.$/ });
  // A message that quotes the address is cut between characters, never inside one.
  assert.throws(() => w.checkUrl("http://exa mple.com/" + "\u{1F600}".repeat(150)), (e) => e.message.isWellFormed() && !e.message.includes("�"));
});

test("the tool definition", () => {
  assert.deepEqual(w.WEB_TOOL_NAMES, ["fetch_url"]);
  const f = w.WEB_TOOL_DEFS[0];
  assert.equal(f.type, "function");
  assert.equal(f.function.name, "fetch_url");
  assert.equal(f.function.parameters.type, "object");
  assert.deepEqual(Object.keys(f.function.parameters.properties), ["url", "start"]);
  assert.deepEqual(f.function.parameters.required, ["url"]);
  assert.equal(w.WEB_LIMITS.pageChars, 16000);
});

test("fetchUrl never rejects, and refuses private targets before connecting", NET, async () => {
  for (const args of [undefined, null, 42, [], {}, { url: 7 }, { url: "  " }, { page: 2 }]) {
    const r = await w.fetchUrl(args);
    assert.equal(r.ok, false, JSON.stringify(args));
    assert.match(r.text, /^Error: url is required/);
    assert.equal(r.summary, "No URL given");
  }
  const before = seen.length;
  for (const u of ["http://localhost:" + port + "/page", base + "/page", "http://127.1:" + port + "/page",
    "http://[::1]:" + port + "/page", "http://169.254.169.254/latest/meta-data/", "192.168.1.1/admin"]) {
    const r = await w.fetchUrl({ url: u }, { timeoutMs: 5000 });
    assert.equal(r.ok, false, u);
    assert.match(r.text, /^Error: Refused: .+ is on this computer or a private network; fetch_url only reaches public web sites\.$/, u);
    assert.match(r.summary, /^Refused .+ \(private address\)$/);
  }
  let r = await w.fetchUrl({ url: "file:///etc/passwd" });
  assert.equal(r.text, "Error: Only http:// and https:// web addresses can be fetched, not file: addresses.");
  r = await w.fetchUrl({ url: base + "/page", start: "abc" }, { allowPrivate: true });
  assert.match(r.text, /^Error: start must be a whole number/);
  assert.equal(seen.length, before, "nothing reached the server");
});

// ---------- DNS ----------

test("a host name is refused when any of its addresses is private", NET, async () => {
  const before = seen.length;
  const cases = [
    ["looks-public.example", ["127.0.0.1"]],
    ["mixed.example", ["93.184.215.14", "10.0.0.7"]],
    ["mixed6.example", ["2606:4700:4700::1111", "fd00::1"]],
    ["mapped.example", ["::ffff:192.168.0.10"]],
    ["metadata.example", ["169.254.169.254"]],
  ];
  for (const [host, answer] of cases) {
    const lookup = stubLookup({ [host]: answer });
    const r = await w.fetchUrl({ url: "http://" + host + ":" + port + "/page" }, { lookup, timeoutMs: 5000 });
    assert.equal(r.ok, false, host);
    assert.equal(r.text, "Error: Refused: " + host + " is on this computer or a private network; fetch_url only reaches public web sites.");
    assert.equal(lookup.calls.length, 1);
    assert.equal(lookup.calls[0].options.all, true);
  }
  // With allowPrivate as a function, one private answer it does not allow is enough to refuse.
  const lookup = stubLookup({ "half.example": ["127.0.0.1", "127.0.0.2"] });
  const r = await w.fetchUrl({ url: "http://half.example:" + port + "/page" }, { lookup, allowPrivate: (ip) => ip === "127.0.0.1" });
  assert.match(r.text, /^Error: Refused: half\.example/);
  assert.equal(seen.length, before, "nothing reached the server");
});

// This computer can have a public address of its own (no NAT: a university or office
// network, or IPv6 almost anywhere). Its services and the devices on its network are then
// on public addresses, which the address ranges alone would let through.
test("this computer's own public addresses, and the network they are on, are refused", NET, async (t) => {
  const own = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list) if (!a.internal && !w.isBlockedAddress(a.address)) own.push(a);
  }
  if (!own.length) {
    t.skip("no network adapter here has a public address");
    return;
  }
  const before = seen.length;
  for (const a of own) {
    const v4 = net.isIP(a.address) === 4;
    const literal = v4 ? a.address : "[" + a.address + "]";
    assert.throws(() => w.checkUrl("http://" + literal + ":" + port + "/page"), { message: REFUSED }, a.address);
    let r = await w.fetchUrl({ url: "http://" + literal + ":" + port + "/page" }, { timeoutMs: 5000 });
    assert.match(r.text, /^Error: Refused: /, a.address);
    const lookup = stubLookup({ "my-pc.example": [a.address] });
    r = await w.fetchUrl({ url: "http://my-pc.example:" + port + "/page" }, { lookup, timeoutMs: 5000 });
    assert.equal(r.text, "Error: Refused: my-pc.example is on this computer or a private network; fetch_url only reaches public web sites.");
    // Another address on the same network: a device beside this computer (with IPv6, the
    // router and every device at home have public addresses).
    const bits = Number(String(a.cidr).split("/")[1]);
    if (!v4) {
      const end = a.address.slice(-1);
      if (bits >= 48 && bits <= 124 && end !== ":") {
        const other = a.address.slice(0, -1) + (end === "1" ? "2" : "1");
        assert.throws(() => w.checkUrl("http://[" + other + "]/"), { message: REFUSED }, "neighbour " + other);
      }
      continue;
    }
    assert.throws(() => w.checkUrl("http://[::ffff:" + a.address + "]/"), { message: REFUSED }, "mapped " + a.address);
    if (bits >= 16 && bits <= 30) {
      const n = a.address.split(".").reduce((x, o) => x * 256 + Number(o), 0);
      const net0 = n - (n % 2 ** (32 - bits));
      const other = net0 + 1 === n ? net0 + 2 : net0 + 1;
      const dotted = [24, 16, 8, 0].map((s) => Math.floor(other / 2 ** s) % 256).join(".");
      assert.throws(() => w.checkUrl("http://" + dotted + "/"), { message: REFUSED }, "neighbour " + dotted);
    }
  }
  assert.equal(seen.length, before, "nothing reached the server");
});

test("DNS rebinding: the socket connects to the checked answer, with no second lookup", NET, async () => {
  const auto = net.getDefaultAutoSelectFamily();
  try {
    // Node asks a lookup for all addresses when it tries IPv6 and IPv4 in turn
    // (autoSelectFamily) and for one address otherwise: both paths are covered.
    for (const select of [true, false]) {
      net.setDefaultAutoSelectFamily(select);
      // The first answer passes the check (allowPrivate lets exactly that address through,
      // standing in for a public one). Any later answer is an address the check refuses
      // and where nothing listens, so a second lookup would make this fetch fail.
      const lookup = stubLookup((host, n) => (n === 1 ? ["127.0.0.1"] : ["127.0.0.2"]));
      const r = await w.fetchUrl({ url: "http://rebind.example:" + port + "/plain" },
        { lookup, allowPrivate: (ip) => ip === "127.0.0.1", timeoutMs: 5000 });
      assert.equal(r.ok, true, r.text);
      assert.equal(content(r), "hello\nworld");
      assert.equal(lookup.calls.length, 1, "looked up once");
      const last = seen[seen.length - 1];
      assert.equal(last.url, "/plain");
      assert.equal(last.headers.host, "rebind.example:" + port);
    }
  } finally {
    net.setDefaultAutoSelectFamily(auto);
  }
});

test("a name that does not resolve gives a plain message", NET, async () => {
  const lookup = stubLookup({});
  const r = await w.fetchUrl({ url: "http://nowhere.example/x" }, { lookup });
  assert.equal(r.ok, false);
  assert.equal(r.text, "Error: Could not find the site nowhere.example. Check the address.");
  assert.equal(r.summary, "Could not find nowhere.example");
});

// ---------- fetching from the local server ----------

test("an HTML page end to end: the result layout, Markdown text and the request sent", NET, async () => {
  const r = await get("/page");
  const text = "# Main heading\n\nFirst para with a [relative link](" + base + "/sub/next.html).\n\n- one\n- two";
  assert.equal(r.ok, true);
  assert.equal(r.text, "URL: " + base + "/page\nStatus: 200 OK\nContent-Type: text/html; charset=utf-8\n" +
    "Title: Test & Page\n\n" + text + "\n\n[The whole page, " + text.length + " characters.]");
  assert.equal(r.summary, "Fetched 127.0.0.1: " + text.length + " characters");
  assert.equal(r.finalUrl, base + "/page");
  const req = seen.filter((s) => s.url === "/page").pop();
  assert.equal(req.method, "GET");
  assert.equal(req.headers["user-agent"], "Mozilla/5.0 (Windows NT 10.0; Win64; x64) LocalLLMChat/1.0");
  assert.equal(req.headers.accept, "text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.9,*/*;q=0.5");
  assert.equal(req.headers["accept-language"], "en-US,en;q=0.8");
  assert.equal(req.headers["accept-encoding"], "gzip, deflate, br");
  assert.equal(req.headers.host, "127.0.0.1:" + port);
  for (const h of ["cookie", "referer", "authorization", "proxy-authorization"]) assert.equal(req.headers[h], undefined, h);
});

test("gzip, deflate, raw deflate and brotli bodies are decompressed", NET, async () => {
  for (const [p, expected] of [["/gzip", "gzip body"], ["/deflate", "deflate body"], ["/rawdeflate", "raw deflate body"], ["/br", "brotli body"]]) {
    const r = await get(p);
    assert.equal(r.ok, true, p + ": " + r.text);
    assert.equal(content(r), expected, p);
  }
  let r = await get("/badgzip");
  assert.equal(r.text, "Error: the page could not be decompressed (Z_DATA_ERROR).");
  r = await get("/compress");
  assert.equal(r.text, "Error: the page is compressed as \"compress\", which fetch_url cannot read.");
});

test("the body limit counts decompressed bytes: a zip bomb and an endless page are cut", NET, async () => {
  let r = await get("/bomb", { maxBytes: 1 << 20 });
  assert.equal(r.ok, true);
  assert.ok(r.text.endsWith("\n\n[Characters 0-16000 of 1048576. More follows: call fetch_url again with the same url and start=16000.]\n" +
    "[The page was cut at 1 MB.]"), r.text.slice(-300));
  r = await get("/endless", { maxBytes: 200000 });
  assert.equal(r.ok, true);
  assert.ok(r.text.endsWith("\n[The page was cut at 195 KB.]"), r.text.slice(-300));
  assert.match(content(r), /^endless line\nendless line\n/);
});

test("up to three codings are undone, in order; more are refused; a middle step is capped too", NET, async () => {
  let r = await get("/codings3");
  assert.equal(r.ok, true, r.text);
  assert.equal(content(r), "three codings");
  // 15,000 "br" layers in 60 KB of headers once kept a fetch busy for the whole deadline.
  r = await get("/codings4");
  assert.equal(r.text, "Error: the page is compressed 4 times over (Content-Encoding), which fetch_url does not read.");
  assert.equal(r.summary, "Compressed 4 times over");
  // The brotli layer expands to 1.5 MB of gzip that holds nothing: the middle step may pass
  // on maxBytes, as the network may, and the fetch stops there.
  r = await get("/empty-gzip-under-br", { maxBytes: 100 << 10 });
  assert.equal(r.ok, true, r.text);
  assert.equal(content(r), "(The page has no text.)");
  assert.ok(r.text.endsWith("\n\n[The page was cut at 100 KB.]"), r.text);
});

// A whole answer whose body is sent in chunks of one byte each (chunked transfer encoding):
// six bytes on the wire per byte of body.
function oneByteChunks(headers, body) {
  const frames = Buffer.alloc(body.length * 6);
  for (let k = 0; k < body.length; k++) {
    frames.write("1\r\n", k * 6, "latin1");
    frames[k * 6 + 3] = body[k];
    frames.write("\r\n", k * 6 + 4, "latin1");
  }
  return Buffer.concat([Buffer.from("HTTP/1.1 200 OK\r\n" + headers + "Transfer-Encoding: chunked\r\n\r\n", "latin1"),
    frames, Buffer.from("0\r\n\r\n", "latin1")]);
}

// Each byte was kept as its own buffer (a slice that also kept the socket's 64 KB read
// buffer alive): 3 MB sent so grew the heap by 580 MB and the process by 1.2 GB, near the
// app worker's 1 GB heap limit.
test("a body that arrives one byte at a time is not kept one byte at a time", NET, async () => {
  const body = Buffer.alloc(1500000);
  for (let k = 0; k < body.length; k++) body[k] = k % 64 === 63 ? 10 : 97 + (k % 26);
  const s = await rawServer((sock) => sock.end(oneByteChunks("Content-Type: text/plain\r\n", body)));
  try {
    // Measured as soon as the fetch ends, before the kept pieces could be collected (a
    // timer that samples the heap does not run while a burst of socket reads is handled).
    const before = process.memoryUsage().heapUsed;
    const r = await w.fetchUrl({ url: "http://127.0.0.1:" + s.address().port + "/" }, { allowPrivate: true, timeoutMs: 10000 });
    const grew = process.memoryUsage().heapUsed - before;
    assert.equal(r.ok, true, r.text.slice(0, 300));
    assert.match(r.text, /\[Characters 0-\d+ of 1500000\. More follows/);
    assert.ok(grew < 100 << 20, "the heap grew by " + Math.round(grew / 1048576) + " MB");
  } finally {
    await s.stop();
  }
});

// Each byte of a compressed body was also handed to zlib on its own: one thread-pool round
// trip per byte. 1.5 MB of gzip sent so took more than 20 s.
test("a compressed body that arrives one byte at a time is read quickly", NET, async () => {
  let text = "";
  for (let x = 7; text.length < 600000;) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    text += (x % 1000003).toString(36) + (x % 7 ? " " : "\n");
  }
  const gz = zlib.gzipSync(text, { level: 1 });
  const s = await rawServer((sock) => sock.end(oneByteChunks("Content-Type: text/plain\r\nContent-Encoding: gzip\r\n", gz)));
  try {
    const t0 = Date.now();
    const r = await w.fetchUrl({ url: "http://127.0.0.1:" + s.address().port + "/" }, { allowPrivate: true, timeoutMs: 10000 });
    const took = Date.now() - t0;
    assert.equal(r.ok, true, r.text.slice(0, 300));
    assert.ok(gz.length > 300000, "the test sends " + gz.length + " one-byte chunks");
    assert.equal(content(r), text.slice(0, /start=(\d+)/.exec(r.text)[1]).trimEnd());
    assert.ok(took < 3000, "took " + took + " ms");
  } finally {
    await s.stop();
  }
});

test("one deadline covers waiting for the answer and for the body", NET, async () => {
  for (const p of ["/hang", "/slowbody"]) {
    const t0 = Date.now();
    const r = await get(p, { timeoutMs: 300 });
    const took = Date.now() - t0;
    assert.equal(r.ok, false);
    assert.equal(r.text, "Error: the request to 127.0.0.1 timed out after 0.3 seconds.", p);
    assert.equal(r.summary, "Timed out: 127.0.0.1");
    assert.ok(took >= 250 && took < 3000, p + " took " + took + " ms");
  }
  // setTimeout would make a delay this large 1 ms; the fetch must not time out at once.
  const r = await get("/plain", { timeoutMs: Infinity });
  assert.equal(r.ok, true, r.text);
});

test("opts.signal stops a fetch", NET, async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  const r = await get("/hang", { signal: ac.signal });
  assert.deepEqual([r.ok, r.text, r.summary], [false, "Error: stopped before the page was read.", "Stopped"]);
  const before = seen.length;
  const r2 = await get("/page", { signal: AbortSignal.abort() });
  assert.equal(r2.summary, "Stopped");
  assert.equal(seen.length, before);
});

test("opts.signal stops a fetch in the middle of its body, and its connection is closed", NET, async () => {
  const s = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    const tick = setInterval(() => res.write("drip\n"), 20);
    res.on("close", () => clearInterval(tick));
  });
  await listen(s);
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 150);
    const t0 = Date.now();
    const r = await w.fetchUrl({ url: "http://127.0.0.1:" + s.address().port + "/" }, { allowPrivate: true, signal: ac.signal, timeoutMs: 10000 });
    assert.deepEqual([r.ok, r.text, r.summary], [false, "Error: stopped before the page was read.", "Stopped"]);
    assert.ok(Date.now() - t0 < 3000);
    let open = await connections(s);
    for (let k = 0; k < 100 && open; k++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      open = await connections(s);
    }
    assert.equal(open, 0, "the connection was closed");
  } finally {
    s.closeAllConnections();
    await new Promise((resolve) => s.close(resolve));
  }
});

// Node ends a request answered with "101 Switching Protocols" with neither a response nor
// an error, and the deadline only aborted the request, so the fetch never settled at all.
test("a 101 Switching Protocols answer ends the fetch at once, instead of never", NET, async () => {
  const s = await rawServer((sock) => sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"));
  let watchdog;
  try {
    const t0 = Date.now();
    const r = await Promise.race([
      w.fetchUrl({ url: "http://127.0.0.1:" + s.address().port + "/ws" }, { allowPrivate: true, timeoutMs: 1500 }),
      new Promise((resolve) => { watchdog = setTimeout(resolve, 5000, { hung: true }); }),
    ]);
    assert.notEqual(r.hung, true, "fetchUrl did not settle 5 s after a 1.5 s deadline");
    assert.equal(r.ok, false);
    assert.equal(r.text, "Error: the site answered 101 Switching Protocols (it wants another protocol, such as a WebSocket), not a web page.");
    assert.equal(r.summary, "Not a web page (HTTP 101)");
    assert.ok(Date.now() - t0 < 1400, "answered without waiting for the deadline");
  } finally {
    clearTimeout(watchdog);
    await s.stop();
  }
});

test("redirects: relative Location, 5 hops followed, a 6th refused", NET, async () => {
  let mark = seen.length;
  let r = await get("/r/5");
  assert.equal(r.ok, true, r.text);
  assert.ok(r.text.startsWith("URL: " + base + "/r/0  (redirected from " + base + "/r/5)\nStatus: 200 OK\n"), r.text);
  assert.equal(content(r), "arrived");
  assert.equal(r.finalUrl, base + "/r/0");
  assert.deepEqual(seen.slice(mark).map((s) => s.url), ["/r/5", "/r/4", "/r/3", "/r/2", "/r/1", "/r/0"]);
  mark = seen.length;
  r = await get("/r/6");
  assert.equal(r.ok, false);
  assert.equal(r.text, "Error: too many redirects (more than 5), starting from " + base + "/r/6.");
  assert.equal(r.summary, "Too many redirects");
  assert.deepEqual(seen.slice(mark).map((s) => s.url), ["/r/6", "/r/5", "/r/4", "/r/3", "/r/2", "/r/1"]);
});

test("every redirect hop is checked again: scheme, credentials, port and address", NET, async () => {
  const only127 = { allowPrivate: (ip) => ip === "127.0.0.1" };
  const cases = [
    ["/to-file", /^Error: Only http:\/\/ and https:\/\/ web addresses can be fetched/],
    ["/to-v6", /^Error: Refused: \[::1\] is on this computer or a private network/],
    ["/to-localhost", /^Error: Refused: localhost is on this computer/],
    ["/to-ten", /^Error: Refused: 10\.0\.0\.1 is on this computer/],
    ["/to-badport", /^Error: Port 25 belongs to another kind of server/],
    ["/to-creds", /^Error: Web addresses with a user name or password/],
    ["/to-data", /^Error: Only http:\/\/ and https:\/\/ web addresses can be fetched, not data: addresses\./],
    ["/to-js", /^Error: Only http:\/\/ and https:\/\/ web addresses can be fetched, not javascript: addresses\./],
    ["/to-hostport", /^Error: Only http:\/\/ and https:\/\/ web addresses can be fetched, not localhost: addresses\./],
  ];
  for (const [p, re] of cases) {
    const r = await get(p, only127);
    assert.equal(r.ok, false, p);
    assert.match(r.text, re, p);
    assert.ok(r.text.includes("(" + base + p + " redirected to "), r.text);
  }
  // A redirect to another host name is not followed at all (see the tests on other sites below),
  // so that name is not even looked up.
  const lookup = stubLookup({ "evil.example": ["192.168.1.10"] });
  const r = await get("/to-name", Object.assign({ lookup }, only127));
  assert.match(r.text, /^Error: http:\/\/127\.0\.0\.1:\d+\/to-name redirected to http:\/\/evil\.example:\d+\/page, a different site/);
  assert.equal(lookup.calls.length, 0);
  assert.equal(seen.filter((s) => s.url === "/page" && s.headers.host !== "127.0.0.1:" + port).length, 0);
});

// Node reads header bytes as latin1, and the URL parser then encoded each byte as UTF-8:
// "/café" sent as UTF-8 became "/caf%C3%83%C2%A9", a page that does not exist. Browsers
// percent-encode the bytes as they came.
test("a Location with bytes that are not ASCII leads to the address it names", NET, async () => {
  let r = await get("/to-utf8");
  const path8 = "/caf%C3%A9/%D7%A9%D7%9C%D7%95%D7%9D";
  assert.equal(r.finalUrl, base + path8);
  assert.equal(seen[seen.length - 1].url, path8);
  r = await get("/to-latin1");
  assert.equal(r.finalUrl, base + "/caf%E9?q=%E9");
  assert.equal(seen[seen.length - 1].url, "/caf%E9?q=%E9");
});

test("a non-2xx answer keeps its page but is ok:false; a 3xx without Location is returned as is", NET, async () => {
  let r = await get("/missing");
  assert.equal(r.ok, false);
  assert.equal(r.summary, "HTTP 404 from 127.0.0.1");
  assert.ok(r.text.startsWith("URL: " + base + "/missing\nStatus: 404 Not Found\nContent-Type: text/html\n\n" +
    "# Not here\n\nTry the home page.\n\n[The whole page,"), r.text);
  r = await get("/noloc");
  assert.equal(r.ok, false);
  assert.equal(r.summary, "HTTP 301 from 127.0.0.1");
  assert.match(r.text, /\nStatus: 301 Moved Permanently\n/);
  assert.equal(content(r), "moved somewhere");
  // The reason phrase is the site's own text: a 30,000-character one is shortened.
  r = await get("/bigstatus");
  assert.equal(r.ok, true);
  assert.match(r.text, /\nStatus: 200 A{97}\.\.\.\n/);
});

test("PDFs, images and other binary files are refused, naming the type", NET, async () => {
  let r = await get("/doc.pdf");
  assert.equal(r.ok, false);
  assert.equal(r.text, "Error: this is a PDF (1 KB) and fetch_url reads only web pages and text. " +
    "For a paper, look for its HTML version, such as the article or abstract page.");
  assert.equal(r.summary, "Not read: a PDF");
  r = await get("/img.png");
  assert.equal(r.text, "Error: this is an image (image/png, 16 B), and fetch_url reads only web pages and text.");
  assert.equal(r.summary, "Not read: image/png");
  r = await get("/sniff-binary");
  assert.equal(r.text, "Error: this is a binary file (no Content-Type, 12 B), and fetch_url reads only web pages and text.");
  r = await get("/sniff-pdf"); // a PDF sent with no Content-Type still gets the hint
  assert.equal(r.text, "Error: this is a PDF (13 B) and fetch_url reads only web pages and text. " +
    "For a paper, look for its HTML version, such as the article or abstract page.");
});

test("with no Content-Type the body decides: HTML, text or binary", NET, async () => {
  let r = await get("/sniff-html");
  assert.match(r.text, /\nContent-Type: \(not given\)\nTitle: Sniffed\n\nyes\n/);
  r = await get("/sniff-text");
  assert.equal(content(r), "just text");
  // A byte order mark may come before the HTML; UTF-16 is text despite its NUL bytes.
  r = await get("/sniff-bom-html");
  assert.match(r.text, /\nTitle: With BOM\n\nbom\n/);
  r = await get("/sniff-utf16");
  assert.equal(content(r), "wide");
  r = await get("/xhtml");
  assert.equal(content(r), "xhtml body");
  r = await get("/plain");
  assert.equal(content(r), "hello\nworld");
  r = await get("/empty");
  assert.equal(r.ok, true);
  assert.equal(content(r), "(The page has no text.)");
  assert.equal(r.summary, "Fetched 127.0.0.1: no text");
});

test("JSON is re-indented with its numbers and escapes kept exactly", NET, async () => {
  let r = await get("/data.json");
  assert.equal(r.ok, true);
  assert.equal(content(r), [
    "{",
    "  \"a\": 1,",
    "  \"big\": 12345678901234567890,",
    "  \"list\": [",
    "    1,",
    "    2,",
    "    {",
    "      \"x\": \"y\\u00e9\"",
    "    }",
    "  ],",
    "  \"empty\": {},",
    "  \"arr\": []",
    "}",
  ].join("\n"));
  r = await get("/obj.json"); // application/vnd.api+json: any +json type
  assert.equal(content(r), JSON.stringify(OBJ, null, 2));
});

test("character sets: Content-Type, <meta>, a BOM, and the windows-1252 guess", NET, async () => {
  assert.equal(content(await get("/cp1252-header")), "“quoted” café €");
  const r = await get("/cp1252-meta");
  assert.match(r.text, /\nTitle: café\n/);
  assert.equal(content(r), "naïve – dash");
  assert.equal(content(await get("/cp1252-equiv")), "© 2026");
  assert.equal(content(await get("/guess")), "café au lait");
  assert.equal(content(await get("/bom")), "héllo");
  // A byte order mark wins over the Content-Type charset, as in browsers.
  assert.equal(content(await get("/bom-wins")), "héllo");
  // A charset TextDecoder does not know is passed over: then <meta>, then the UTF-8 test.
  assert.equal(content(await get("/unknown-charset")), "café");
  assert.equal(content(await get("/unknown-charset-meta")), "café");
});

test("paging: start continues where the last part ended; start past the end is an error", NET, async () => {
  const r1 = await get("/long");
  assert.equal(r1.ok, true);
  const m1 = /\n\n\[Characters 0-(\d+) of (\d+)\. More follows: call fetch_url again with the same url and start=(\d+)\.\]$/.exec(r1.text);
  assert.ok(m1, r1.text.slice(-200));
  const b1 = Number(m1[1]);
  assert.equal(Number(m1[2]), LONG.length);
  assert.equal(Number(m1[3]), b1);
  assert.ok(b1 > 15000 && b1 <= 16000, String(b1));
  assert.equal(LONG[b1 - 1], "\n", "the part ends at a line end");
  assert.equal(content(r1), LONG.slice(0, b1).trimEnd());
  assert.equal(r1.summary, "Fetched 127.0.0.1: characters 0-" + fmt(b1) + " of " + fmt(LONG.length));
  // The aliases a small model may use: link and offset (as a string).
  const r2 = await w.fetchUrl({ link: base + "/long", offset: String(b1) }, { allowPrivate: true, timeoutMs: 5000 });
  const m2 = /\n\n\[Characters (\d+)-(\d+) of \d+\. More follows/.exec(r2.text);
  assert.equal(Number(m2[1]), b1);
  const b2 = Number(m2[2]);
  assert.equal(content(r2), LONG.slice(b1, b2).trimEnd());
  assert.ok(LONG.startsWith(content(r1) + "\n" + content(r2)), "two calls give consecutive parts");
  const r3 = await get("/long", {}, { start: 40000 });
  assert.match(r3.text, /\n\n\[Characters 40000-41400 of 41400: the end of the page\.\]$/);
  const r4 = await get("/long", {}, { start: LONG.length + 5 });
  assert.equal(r4.ok, false);
  assert.equal(r4.text, "Error: start=" + (LONG.length + 5) + " is past the end: the page has " + LONG.length +
    " characters (call with start=0 to read it from the beginning).");
  // Exactly one part, and one character more.
  assert.match((await get("/exact")).text, /\n\n\[The whole page, 16,000 characters\.\]$/);
  assert.match((await get("/exact1")).text, /\n\n\[Characters 0-16000 of 16001\. More follows: call fetch_url again with the same url and start=16000\.\]$/);
  const r5 = await get("/exact1", {}, { start: 16000 });
  assert.equal(content(r5), "c");
  assert.match(r5.text, /\n\n\[Characters 16000-16001 of 16001: the end of the page\.\]$/);
});

test("an emoji at the page cut is never split", NET, async () => {
  const r1 = await get("/emoji");
  assert.ok(r1.text.isWellFormed());
  assert.match(r1.text, /start=15999\.\]$/);
  assert.equal(content(r1), "x".repeat(15999));
  for (const start of [15999, 16000]) { // 16000 points between the two halves: it moves back
    const r = await get("/emoji", {}, { start });
    assert.ok(r.text.isWellFormed());
    assert.ok(content(r).startsWith("\u{1F600}yyy"), String(start));
    assert.match(r.text, /\[Characters 15999-16101 of 16101: the end of the page\.\]$/);
  }
});

test("connection and protocol errors become plain messages", NET, async () => {
  let r = await get("/bigheader");
  assert.equal(r.text, "Error: 127.0.0.1 sent response headers over 64 KB, so the page was not read.");
  const s = http.createServer();
  await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
  const closed = s.address().port;
  await new Promise((resolve) => s.close(resolve));
  r = await w.fetchUrl({ url: "http://127.0.0.1:" + closed + "/" }, { allowPrivate: true, timeoutMs: 10000 });
  assert.equal(r.text, "Error: 127.0.0.1 refused the connection.");
  assert.equal(r.summary, "Connection refused: 127.0.0.1");
});

test("a connection that drops in the middle keeps what arrived, and says so", NET, async () => {
  const note = "\n[The connection closed before the whole page arrived, so the end may be missing.]";
  let r = await get("/truncated");
  assert.equal(r.ok, true, r.text);
  assert.equal(content(r), "partial text");
  assert.ok(r.text.endsWith(note), r.text);
  r = await get("/truncated-gzip");
  assert.equal(r.ok, true, r.text);
  assert.ok(r.text.endsWith(note), r.text.slice(-300));
  const got = content(r);
  assert.ok(got.startsWith("row 0 0\nrow 1 7919\n") && got.length > 1000, got.slice(0, 100));
  // Cut inside a UTF-8 character: the half character goes, and the rest is still read as
  // UTF-8 (it failed the UTF-8 test and the whole page became windows-1252: "cafÃ© ok Ã").
  r = await get("/truncated-utf8");
  assert.equal(content(r), "café ok");
  assert.ok(r.text.endsWith(note), r.text);
});

test("IPv6: literal addresses and names that resolve to IPv6 are connected to as checked", NET, async (t) => {
  const s6 = http.createServer((req, res) => reply(res, 200, { "Content-Type": "text/plain" }, "over IPv6, host " + req.headers.host));
  try {
    await new Promise((resolve, reject) => { s6.once("error", reject); s6.listen(0, "::1", resolve); });
  } catch (e) {
    t.skip("IPv6 loopback is not available here (" + e.code + ")");
    return;
  }
  try {
    const p6 = s6.address().port;
    let r = await w.fetchUrl({ url: "http://[::1]:" + p6 + "/" }, { allowPrivate: true, timeoutMs: 5000 });
    assert.equal(content(r), "over IPv6, host [::1]:" + p6);
    const lookup = stubLookup({ "six.example": ["::1"] });
    r = await w.fetchUrl({ url: "http://six.example:" + p6 + "/" }, { allowPrivate: true, lookup, timeoutMs: 5000 });
    assert.equal(content(r), "over IPv6, host six.example:" + p6);
    r = await w.fetchUrl({ url: "http://six.example:" + p6 + "/" }, { lookup, timeoutMs: 5000 });
    assert.match(r.text, /^Error: Refused: six\.example is on this computer/);
  } finally {
    s6.closeAllConnections();
    await new Promise((resolve) => s6.close(resolve));
  }
});

// A self-signed certificate for localhost, 127.0.0.1 and nothing else, valid until 2126 (an EC P-256 key made for this test and
// good for nothing else). It is stored here, rather than made with the openssl program when the test runs, because openssl is
// not on every machine that runs the tests (and the one a Mac ships is not the one that takes the same options), and a
// certificate that expires would turn into a different failure one day. mac-webtools.test.js serves the same one.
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

test("an invalid certificate is refused, and the page is not read", { timeout: 30000 }, async () => {
  let served = 0;
  const s = https.createServer({ key: TEST_KEY, cert: TEST_CERT }, (req, res) => {
    served++;
    res.end("secret");
  });
  await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
  try {
    const sp = s.address().port;
    const bad = /^Error: The site's security certificate is not valid \((DEPTH_ZERO_SELF_SIGNED_CERT|ERR_TLS_CERT_ALTNAME_INVALID)\), so it was not read\.$/;
    // On a Mac the Keychain's roots are read first, as the app does when it starts: on a managed Mac the
    // read alone can take longer than this test's deadline, and it is not what is tested here.
    await w.warmSystemRoots();
    let r = await w.fetchUrl({ url: "https://127.0.0.1:" + sp + "/" }, { allowPrivate: true, timeoutMs: 5000 });
    assert.equal(r.ok, false);
    assert.match(r.text, bad);
    assert.equal(r.summary, "Certificate not valid: 127.0.0.1");
    // https goes through the checked address too (and checks the certificate against the name).
    const lookup = stubLookup({ "secure.example": ["127.0.0.1"] });
    r = await w.fetchUrl({ url: "https://secure.example:" + sp + "/" }, { allowPrivate: true, lookup, timeoutMs: 5000 });
    assert.match(r.text, bad);
    assert.equal(lookup.calls.length, 1);
    // NODE_TLS_REJECT_UNAUTHORIZED=0 in the environment (set for some other program)
    // turned certificate checks off for every request, fetch_url's included.
    const child = await new Promise((resolve) => {
      // (The child reads the Keychain's roots first too, as above.)
      const script = "const w = require(process.argv[1]); w.warmSystemRoots().then(() => w.fetchUrl({ url: process.argv[2] }, { allowPrivate: true, timeoutMs: 5000 }))" +
        ".then((r) => process.stdout.write(r.text));";
      execFile(process.execPath, ["-e", script, require.resolve("../webtools"), "https://127.0.0.1:" + sp + "/"],
        { env: Object.assign({}, process.env, { NODE_TLS_REJECT_UNAUTHORIZED: "0" }), timeout: 20000 },
        (e, stdout, stderr) => resolve({ stdout, stderr }));
    });
    assert.match(child.stdout, bad, child.stderr);
    assert.equal(served, 0, "no request got through");
  } finally {
    s.closeAllConnections();
    await new Promise((resolve) => s.close(resolve));
  }
});

// ---------- htmlToText ----------

const md = (html, pageUrl) => w.htmlToText(html, pageUrl === undefined ? "https://example.com/dir/page.html" : pageUrl).text;

test("htmlToText: headings, paragraphs, line breaks and whitespace", () => {
  assert.equal(md("<h1>A</h1><h2>B</h2><h3>C</h3><h4>D</h4><h5>E</h5><h6>F</h6>"),
    "# A\n\n## B\n\n### C\n\n#### D\n\n##### E\n\n###### F");
  assert.equal(md("<p>  one \n\t two  </p><p>three</p>"), "one two\n\nthree");
  assert.equal(md("a<br>b<br><br>c<br><br><br><br>d"), "a\nb\n\nc\n\nd");
  assert.equal(md("<div>x</div><div>y</div><section>z</section>a<hr>b"), "x\ny\nz\na\n\nb");
  assert.equal(md("<p>a</p>\n\n\n<p></p><p> </p><div></div><p>b</p>"), "a\n\nb");
  assert.equal(md("<dl><dt>Term</dt><dd>Meaning</dd></dl>"), "Term\nMeaning");
  assert.equal(md("<span>in</span><span>line</span> <b>bold</b><i>it</i>"), "inline boldit");
  assert.equal(md("E = mc<sup>2</sup> and H<sub>2</sub>O"), "E = mc^2 and H2O");
});

test("htmlToText: nested and ordered lists", () => {
  assert.equal(md("<ul><li>a<ul><li>b<ul><li>c</li></ul></li></ul></li><li>d</li></ul>"), "- a\n  - b\n    - c\n- d");
  assert.equal(md("<ol><li>x<li>y</ol><ol start=\"7\"><li>z</ol>"), "1. x\n2. y\n\n7. z");
  assert.equal(md("<ol><li><p>one</p><p>more</p></li><li>two</li></ol>"), "1. one\n\n  more\n\n2. two");
  assert.equal(md("<p>before</p><ul><li>item</li></ul><p>after</p>"), "before\n\n- item\n\nafter");
});

test("htmlToText: links are resolved; javascript: and same-page links keep only their text", () => {
  assert.equal(md("<a href=\"other.html\">Other</a> <a href=\"/abs?q=1&amp;r=2\">Abs</a> <a href=\"https://x.org/a(b)\">P</a>"),
    "[Other](https://example.com/dir/other.html) [Abs](https://example.com/abs?q=1&r=2) [P](https://x.org/a%28b%29)");
  assert.equal(md("<a href=\"?a=1&copy=2\">Q</a>"), "[Q](https://example.com/dir/page.html?a=1&copy=2)");
  assert.equal(md("<a href=\"javascript:void(0)\">Click</a> <a href=\"java&#x09;script:alert(1)\">Two</a> " +
    "<a href=\"#top\">Top</a> <a>Plain</a> <a href=\"data:text/html,x\">Data</a>"), "Click Two Top Plain Data");
  assert.equal(md("<a href=\"mailto:a@b.org\">mail</a>"), "[mail](mailto:a@b.org)");
  assert.equal(md("<a href=\"/c\"><h3>Card</h3><p>Desc</p></a>"), "[Card Desc](https://example.com/c)");
  assert.equal(md("<h2><a href=\"/t\">Title</a></h2>"), "## [Title](https://example.com/t)");
  assert.equal(md("<a href=\"/h\" aria-label=\"Home\"><svg><path d=\"M0\"/></svg></a>"), "[Home](https://example.com/h)");
  assert.equal(md("<a href=\"/i\"><img src=\"l.png\" alt=\"Logo\"></a>"), "[[image: Logo]](https://example.com/i)");
  assert.equal(md("<a href=\"/one\">one<a href=\"/two\">two</a>"), "[one](https://example.com/one)[two](https://example.com/two)");
  assert.equal(md("<base href=\"https://other.org/sub/\"><a href=\"x\">X</a>"), "[X](https://other.org/sub/x)");
  assert.equal(md("<a href=\"rel\">no base</a>", ""), "no base");
  // An <a> that is never closed is not allowed to swallow the page.
  const out = md("<a href=\"/x\">" + "word ".repeat(400) + "<p>after</p>");
  assert.ok(!out.includes("]("));
  assert.ok(out.endsWith("word\n\nafter"));
});

test("htmlToText: character references", () => {
  assert.equal(md("&amp; &lt; &gt; &quot; &#39; &apos; &#x41;&#65; &copy; &eacute;&uuml;&szlig;&Ntilde; &mdash;&ndash;&hellip; " +
    "&lsquo;&rsquo;&ldquo;&rdquo; &laquo;&raquo; &bull;&middot; &deg;&plusmn;&times;&divide; &euro;&pound;&yen;&cent; &sect;&para; &trade;&reg;"),
  "& < > \" ' ' AA © éüßÑ —–… ‘’“” «» •· " +
    "°±×÷ €£¥¢ §¶ ™®");
  assert.equal(md("&alpha;&beta;&mu;&Delta; &le;&ge;&ne;&infin;"), "αβμΔ ≤≥≠∞");
  assert.equal(md("&bogus; &#xD800; &#0; &#x110000; &#99999999999; &#150; &#; &amp &copy2026 a&nbsp;&nbsp;b"),
    "&bogus; \uFFFD \uFFFD \uFFFD \uFFFD – &#; & ©2026 a b");
  assert.equal(md("&#x1F600; &#128512;"), "\u{1F600} \u{1F600}");
  assert.equal(md("hy&shy;phen z&zwj;w a\u0001b"), "hyphen z\u200Dw ab");
  // Control characters written as references go too (an ESC would start a terminal escape
  // sequence), and so do the C1 codes windows-1252 leaves undefined; a CR shows as a space.
  assert.equal(md("a&#1;b&#27;[31mc&#x7f;d&#x81;e&#x80;"), "ab[31mcde\u20AC");
  assert.equal(md("<pre>a&#13;&#10;b&#27;c</pre>"), "```\na \nbc\n```");
  assert.equal(w.htmlToText("<title>T&#27;[2Ji&#7;t</title>", "").title, "T[2Jit");
});

test("htmlToText: pre keeps its whitespace in a fenced block; inline code gets backticks", () => {
  assert.equal(md("<p>x</p><pre>\n  a\n\n\n    b &lt;tag&gt;\n</pre><p>y</p>"), "x\n\n```\n  a\n\n\n    b <tag>\n```\n\ny");
  assert.equal(md("<pre class=\"language-js\"><code>let a = 1;\r\nlet b = 2;</code></pre>"), "```js\nlet a = 1;\nlet b = 2;\n```");
  assert.equal(md("<pre><code class=\"lang-py\">x = 1</code></pre>"), "```py\nx = 1\n```");
  assert.equal(md("<pre>a ``` b</pre>"), "````\na ``` b\n````");
  assert.equal(md("<pre><a href=\"/x\">link</a><br>line</pre>"), "```\nlink\nline\n```");
  assert.equal(md("Use <code>npm test</code> and <code> </code>then <code>a</code>."), "Use `npm test` and then `a`.");
  assert.equal(md("<pre>open to the end"), "```\nopen to the end\n```");
});

test("htmlToText: tables, blockquotes and images", () => {
  assert.equal(md("<table><tr><th>Name</th><th>Age</th></tr><tr><td>Ann</td><td></td><td>9</td></tr></table><p>next</p>"),
    "Name | Age\nAnn | | 9\n\nnext");
  assert.equal(md("<blockquote><p>q</p><p>r</p></blockquote>after"), "> q\n>\n> r\n\nafter");
  assert.equal(md("<blockquote>a<blockquote>b</blockquote>c</blockquote>"), "> a\n>\n> > b\n>\n> c");
  assert.equal(md("<p>A <img src=\"c.png\" alt=\" A  cat \"> and <img src=\"d.png\"> <img alt=\"\"></p>"), "A [image: A cat] and");
});

test("htmlToText: scripts, styles, comments, templates, svg and the head are dropped; the title is kept", () => {
  const r = w.htmlToText("<html><head><title>My &amp; <b>Title</b></title><meta charset=utf-8><link rel=x href=y>" +
    "<style>p { color: red }</style></head><body><SCRIPT type=x>if (a<b) { x = '</p>'; }</SCRIPT >after" +
    "<script>var s = '</scripty>';</script> <noscript><p>Enable JS</p></noscript><template><p>t</p></template>" +
    "<svg><title>Icon</title><text>svg text</text></svg><math><mi>x</mi></math><iframe>frame</iframe>" +
    "<object>obj</object> a<!-- hidden -->b<!-->c<!--->d <!DOCTYPE x><?php echo 1 ?>e</body></html>", "https://example.com/");
  assert.equal(r.title, "My & <b>Title</b>");
  assert.equal(r.text, "after abcd e");
  assert.equal(w.htmlToText("<p>no title</p>", "").title, "");
  assert.equal(md("<svg><circle/><p>after an unclosed svg</p>"), "after an unclosed svg");
  assert.equal(md("<title>First</title><title>Second</title>x"), "x");
  // "--!>" also ends a comment; a lone "--" inside one does not.
  assert.equal(md("a<!-- x --!>b<!-- y -- z -->c<!---->d"), "abcd");
});

test("htmlToText: malformed and unclosed markup", () => {
  assert.equal(md("<p>one<p>two<div>three"), "one\n\ntwo\nthree");
  assert.equal(md("a < b and c > d, 1<2 & 3>2"), "a < b and c > d, 1<2 & 3>2");
  assert.equal(md("<b>bold <i>both</b> italic"), "bold both italic");
  assert.equal(md("x <a href=y"), "x");
  assert.equal(md("x <img alt='unclosed"), "x");
  assert.equal(md("text <!-- never closed <p>gone</p>"), "text");
  assert.equal(md("<p title=\"a>b\">quoted gt</p>"), "quoted gt");
  assert.equal(md("</p>a</div>b</>c</ x>d</"), "a\nbcd</");
  assert.equal(md("<li>loose item</li></ul></ol></blockquote></pre></table>tail"), "- loose item\n\ntail");
  assert.equal(md(""), "");
  assert.equal(w.htmlToText(null).text, "");
});

test("htmlToText: an emoji at the text limit is not split", () => {
  const max = w.WEB_LIMITS.textChars;
  const r = w.htmlToText("x".repeat(max - 1) + "\u{1F600}" + "y".repeat(10), "");
  assert.equal(r.cut, true);
  assert.equal(r.text.length, max - 1);
  assert.ok(r.text.isWellFormed());
  // The title, alt texts and link labels are cut to a length too: an emoji there was cut in
  // half and came out as U+FFFD.
  const e = "\u{1F600}";
  const t = w.htmlToText("<title>" + "x".repeat(w.WEB_LIMITS.titleChars - 1) + e + "</title>" +
    "<img alt=\"" + "a".repeat(199) + e + "\"> <a href=\"/l\" aria-label=\"" + "b".repeat(199) + e + "\"></a>", "https://example.com/");
  assert.equal(t.title, "x".repeat(w.WEB_LIMITS.titleChars - 1));
  assert.equal(t.text, "[image: " + "a".repeat(199) + "] [" + "b".repeat(199) + "](https://example.com/l)");
});

test("htmlToText converts 5 MB of HTML well under 2 seconds", { timeout: 30000 }, () => {
  const block = "<div class=\"item\"><h2>Title &amp; more</h2><p>Some <b>bold</b> text, a " +
    "<a href=\"/path/to/page?id=123&amp;x=1\">link</a> and &eacute;ntities &#x263A;.</p>" +
    "<ul><li>one</li><li>two</li></ul><!-- note --><script>var x = '<p>';</script></div>\n";
  const html = "<!doctype html><html><head><title>Big</title></head><body>" +
    block.repeat(Math.ceil((5 << 20) / block.length)) + "</body></html>";
  const t0 = performance.now();
  const r = w.htmlToText(html, "https://example.com/");
  const ms = performance.now() - t0;
  assert.ok(ms < 2000, "took " + Math.round(ms) + " ms");
  assert.equal(r.title, "Big");
  assert.ok(r.text.startsWith("## Title & more\n\nSome bold text, a [link](https://example.com/path/to/page?id=123&x=1) " +
    "and éntities ☺.\n\n- one\n- two\n\n## Title & more"), r.text.slice(0, 300));
});

test("hostile HTML stays linear: unclosed tags, comments and quotes, deep nesting", { timeout: 60000 }, () => {
  const N = 100000;
  const cases = [
    ["unclosed <a", "<a ".repeat(N)],
    ["unclosed comments", "<!--".repeat(N)],
    ["unclosed quotes", "<a href='".repeat(N)],
    ["bare <", "<".repeat(10 * N) + "x"],
    ["ampersands", "&".repeat(10 * N)],
    ["numeric references", "&#".repeat(5 * N) + "&#x" + "f".repeat(N)],
    ["long entity names", ("&" + "a".repeat(40)).repeat(N)],
    ["unclosed script", "<script>" + "</scrip".repeat(N)],
    ["deep lists", "<ul><li>x".repeat(N)],
    ["deep quotes", "<blockquote>".repeat(N) + "x"],
    ["nested svg", "<svg>".repeat(N) + "<p>after</p>"],
    ["table cells", "<table><tr>" + "<td>".repeat(N) + "x"],
    ["many links", "<a href=x>".repeat(N) + "text"],
    ["many attributes", "<b" + " a=1".repeat(5 * N) + ">x"],
    ["unclosed pre", "<pre>" + "x\n".repeat(N)],
    ["backticks in pre", "<pre>" + "`".repeat(10 * N) + "</pre>"],
    ["one long word", "x".repeat(50 * N)],
    ["bogus end tags", "</ ".repeat(N)],
    ["doctype soup", "<!".repeat(N)],
    ["whitespace", " \n\t".repeat(10 * N) + "x"],
  ];
  for (const [name, html] of cases) {
    const t0 = performance.now();
    const r = w.htmlToText(html, "https://example.com/");
    const ms = performance.now() - t0;
    assert.ok(ms < 1500, name + " took " + Math.round(ms) + " ms");
    assert.ok(r.text.length <= w.WEB_LIMITS.textChars, name);
    assert.ok(r.text.isWellFormed(), name);
  }
  assert.equal(w.htmlToText("<svg>".repeat(N) + "<p>after</p>", "").text, "after");
  // Relative links against a long page address would make the text balloon: it stops at the limit.
  const t0 = performance.now();
  const r = w.htmlToText("<a href=b>x</a>".repeat(300000), "https://example.com/" + "d/".repeat(900));
  assert.ok(performance.now() - t0 < 1500);
  assert.equal(r.cut, true);
  assert.ok(r.text.length <= w.WEB_LIMITS.textChars);
});

// Each relative link was resolved with new URL(href, base), which parses the whole base
// again: 5 MB of links under a 1 MB <base> took a quarter of an hour, and links with no
// text (which add nothing to the output, so the text limit never stopped them) cost time
// in proportion to the length of the page address: 1.5 s at 4,000 characters.
test("links stay fast under a huge <base> or a long page address, and resolve as before", { timeout: 60000 }, () => {
  const fill = (unit) => unit.repeat(Math.floor((5 << 20) / unit.length));
  // Page addresses three times longer than fetch_url allows, so that any cost per link shows.
  // The 1 MB <base> comes last: if link resolution ever gets slow again, a case before it
  // fails in seconds instead of blocking the test file for minutes.
  const longPath = "https://example.com/" + "d/".repeat(6000);
  const longQuery = "https://example.com/s?q=" + "q".repeat(12000);
  const cases = [
    ["links with no text, 12,000-character page address", fill("<a href=b></a>"), longPath],
    ["text links, 12,000-character page address", fill("<a href=b>x</a>"), longPath],
    ["text links, 12,000-character query in the page address", fill("<a href=b>x</a>"), longQuery],
    ["same-document links, 12,000-character query in the page address", fill("<a href=https:>x</a>"), longQuery],
    ["text links under a 1 MB <base>", "<base href=\"https://example.com/" + "x".repeat(1 << 20) + "/\">" + fill("<a href=b>x</a>"), "https://example.com/"],
  ];
  // The limit is relative to the same input under a short page address, timed here and now:
  // a fixed cutoff failed on a loaded CI runner (1.8-2.2 s for work that takes 0.3-0.5 s on
  // a free machine) yet would not catch a slowdown of 4x on a fast one. Resolving every link
  // with new URL() costs 15-20x the baseline for the long addresses and minutes for the
  // huge <base>, so 8x still fails them, while ordinary machine speed and noise cancel out.
  // The first run only warms the code up, so the baseline is the faster of the next two.
  const baseHtml = fill("<a href=b>x</a>");
  const run = (html, pageUrl) => {
    const t0 = performance.now();
    const r = w.htmlToText(html, pageUrl);
    return [r, performance.now() - t0];
  };
  run(baseHtml, "https://example.com/");
  const baseline = Math.min(run(baseHtml, "https://example.com/")[1], run(baseHtml, "https://example.com/")[1]);
  const limit = Math.max(1500, 8 * baseline);
  const results = {};
  for (const [name, html, pageUrl] of cases) {
    const [r, ms] = run(html, pageUrl);
    results[name] = r;
    assert.ok(ms < limit, name + " took " + Math.round(ms) + " ms; the limit is " + Math.round(limit) + " ms (8x the " + Math.round(baseline) + " ms of the same links under a short address)");
    assert.ok(r.text.length <= w.WEB_LIMITS.textChars && r.text.isWellFormed(), name);
  }
  // A long query (a search results page) costs nothing per link, so every link up to the
  // text limit is still a link.
  const q = results["text links, 12,000-character query in the page address"];
  const one = "[x](https://example.com/b)";
  assert.ok(q.cut && one.startsWith(q.text.replaceAll(one, "")), q.text.slice(-200));
  // Where links lead is unchanged: the base's query and fragment play no part, except for a
  // link that is only a scheme (and a fragment), which keeps the query, as in browsers.
  const page = "https://e.org/d/p?q=" + "q".repeat(3000) + "#h";
  assert.equal(md("<a href=b>x</a> <a href=?q2>y</a> <a href=../c#f>z</a> <a href=//o.org/w>v</a>", page),
    "[x](https://e.org/d/b) [y](https://e.org/d/p?q2) [z](https://e.org/c#f) [v](https://o.org/w)");
  assert.equal(md("<a href=https:>s</a> <a href=\"HTTPS:#top\">t</a>", "https://e.org/d/p?q=1#h"),
    "[s](https://e.org/d/p?q=1) [t](https://e.org/d/p?q=1#top)");
  // Under a long <base>, a link whose target would be over linkUrlChars keeps only its text.
  assert.equal(md("<base href=\"https://x.org/" + "x".repeat(3000) + "/\"><a href=rel>rel</a> <a href=\"https://x.org/a\">abs</a> " +
    "<a href=\"//y.org/p\">proto</a> <a href=/q>root</a>"), "rel [abs](https://x.org/a) [proto](https://y.org/p) [root](https://x.org/q)");
});

// ---------- audit fixes: a redirect to another site is the model's to ask for ----------

const SITES = (extra) => stubLookup(Object.assign({
  "site.example": ["127.0.0.1"], "www.site.example": ["127.0.0.1"], "evil.example": ["127.0.0.1"],
}, extra));
const ONLY127 = { allowPrivate: (ip) => ip === "127.0.0.1" };

test("a redirect to another site is not followed: the model is told the address and must ask for it", NET, async () => {
  const lookup = SITES();
  const mark = seen.length;
  const from = "http://site.example:" + port + "/to-name";
  const to = "http://evil.example:" + port + "/page";
  const r = await get("/to-name", Object.assign({ lookup }, ONLY127), { url: from });
  assert.equal(r.ok, false);
  assert.equal(r.text, "Error: " + from + " redirected to " + to + ", a different site, so it was not fetched. " +
    "To read that page, call fetch_url again with that address.");
  assert.equal(r.summary, "Redirected to evil.example");
  assert.deepEqual(seen.slice(mark).map((s) => s.url), ["/to-name"], "only the first site was asked");
  assert.deepEqual(lookup.calls.map((c) => c.host), ["site.example"], "the other site was not even looked up");
  assert.equal(r.finalUrl, undefined);

  // The answer to a call that names the new address is the page itself.
  const again = await get("/page", Object.assign({ lookup }, ONLY127), { url: "http://evil.example:" + port + "/page" });
  assert.equal(again.ok, true, again.text);
});

test("the site a redirect is compared with is the one the call named, hop after hop", NET, async () => {
  const lookup = SITES();
  const mark = seen.length;
  // site.example -> www.site.example (the same site) -> evil.example (another one).
  const r = await get("/to-www-name", Object.assign({ lookup }, ONLY127), { url: "http://site.example:" + port + "/to-www-name" });
  assert.equal(r.ok, false);
  assert.match(r.text, /^Error: http:\/\/www\.site\.example:\d+\/to-name redirected to http:\/\/evil\.example:\d+\/page, a different site/);
  assert.deepEqual(seen.slice(mark).map((s) => s.url), ["/to-www-name", "/to-name"]);
  assert.ok(!lookup.calls.some((c) => c.host === "evil.example"));
});

test("a redirect between a site and its www. name is the same site, and is followed", NET, async () => {
  const lookup = SITES();
  let r = await get("/to-www", Object.assign({ lookup }, ONLY127), { url: "http://site.example:" + port + "/to-www" });
  assert.equal(r.ok, true, r.text);
  assert.equal(r.finalUrl, "http://www.site.example:" + port + "/page");
  r = await get("/to-apex", Object.assign({ lookup }, ONLY127), { url: "http://www.site.example:" + port + "/to-apex" });
  assert.equal(r.ok, true, r.text);
  assert.equal(r.finalUrl, "http://site.example:" + port + "/page");
});

test("a hop to the same site is checked again, so a name that now points somewhere private is refused", NET, async () => {
  // The first lookup answers with the test server; the second, for the next hop, with a LAN address.
  const lookup = stubLookup((host, n) => (n === 1 ? ["127.0.0.1"] : ["10.0.0.1"]));
  const mark = seen.length;
  const from = "http://site.example:" + port + "/r/1";
  const r = await get("/r/1", Object.assign({ lookup }, ONLY127), { url: from });
  assert.equal(r.ok, false);
  assert.match(r.text, /^Error: Refused: site\.example is on this computer or a private network/);
  assert.ok(r.text.includes("(" + from + " redirected to http://site.example:" + port + "/r/0.)"), r.text);
  assert.deepEqual(seen.slice(mark).map((s) => s.url), ["/r/1"]);
});

// The same guard with the adapters faked, so that it is tested on every machine (a CI runner
// has only private addresses, and the test above skips itself there).
test("the own-address guard, with fake adapters: own addresses, /24 and /64 networks, and wide ones by address only", NET, async (t) => {
  const real = os.networkInterfaces;
  t.after(() => { os.networkInterfaces = real; });
  os.networkInterfaces = () => ({
    eth0: [
      { address: "93.184.216.34", family: "IPv4", internal: false, cidr: "93.184.216.34/24" },
      { address: "2606:4700:4700::1111", family: "IPv6", internal: false, cidr: "2606:4700:4700::1111/64" },
    ],
    wide4: [{ address: "45.10.20.30", family: "IPv4", internal: false, cidr: "45.10.20.30/15" }],
    wide6: [{ address: "2a00:1450:4001::2", family: "IPv6", internal: false, cidr: "2a00:1450:4001::2/47" }],
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, cidr: "127.0.0.1/8" }],
  });
  const refusedAt = (url) => assert.throws(() => w.checkUrl(url), { message: REFUSED }, url);
  const allowedAt = (url) => assert.doesNotThrow(() => w.checkUrl(url), url);
  // The adapter's own address, and the rest of its network, are refused...
  refusedAt("http://93.184.216.34/");
  refusedAt("http://93.184.216.200/");
  refusedAt("http://[::ffff:93.184.216.35]/");
  refusedAt("http://[2606:4700:4700::1111]/");
  refusedAt("http://[2606:4700:4700::2222]/");
  refusedAt("http://[2606:4700:4700:0:1:2:3:4]/");
  // ...and the next network over is public, so it is not.
  allowedAt("http://93.184.217.1/");
  allowedAt("http://[2606:4700:4701::1]/");
  // A network wider than /16 (IPv4) or /48 (IPv6) is not taken as "local": only the address.
  refusedAt("http://45.10.20.30/");
  allowedAt("http://45.10.20.31/");
  allowedAt("http://45.11.0.1/");
  refusedAt("http://[2a00:1450:4001::2]/");
  allowedAt("http://[2a00:1450:4001::3]/");

  // A host name that points there is refused too, before any connection.
  const before = seen.length;
  for (const answer of [["93.184.216.34"], ["93.184.216.99"], ["2606:4700:4700::abcd"], ["93.184.217.1", "93.184.216.7"]]) {
    const lookup = stubLookup({ "my-pc.example": answer });
    const r = await w.fetchUrl({ url: "http://my-pc.example:" + port + "/page" }, { lookup, timeoutMs: 5000 });
    assert.equal(r.ok, false, answer.join());
    assert.equal(r.text, "Error: Refused: my-pc.example is on this computer or a private network; fetch_url only reaches public web sites.", answer.join());
  }
  assert.equal(seen.length, before, "nothing reached the server");
});
