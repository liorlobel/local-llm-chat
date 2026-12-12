"use strict";
// Remote control (main process). A small web server that lets a paired phone, or another computer,
// use this app's window: see its chats, send a message, stop a reply, and allow or deny a tool call.
//
// What it is, and is not:
//  - The window on this PC stays the one place where the chats live and where a reply, and the tool
//    steps after it, are run. A phone only watches it and sends it commands (remote-bridge.js is the
//    page's end). So two screens never hold two copies of the chats that could overwrite each other.
//  - Off until it is turned on in Settings. It listens on this computer's own address (127.0.0.1) and,
//    when "private network" is chosen, on the Tailscale address of this PC (100.64.0.0/10). Never on
//    0.0.0.0 and never on a LAN or internet address: reaching it from outside needs a private link
//    (Tailscale) that the person already trusts. `tailscale serve` in front of the loopback address
//    works too.
//  - A device is paired once, with a code that the Settings page shows on the PC (five minutes, five
//    wrong tries, then it is gone). The device then holds a random token in a cookie; only the hash of
//    the token is kept (remote.json). A device is revoked from Settings, and one not used for 30 days
//    is dropped.
//  - What a device may do beyond chatting is decided on the PC when the code is made: "tools" lets it
//    allow or deny the calls that read, change or fetch, and "commands" also the ones that run
//    commands. The check is made here, not in the page.
//  - The tool channels of the app (tools:run and the rest) are NOT reachable from here. A call is only
//    ever run by the window's own turn, after the window's own approval card has been answered, here or
//    on the PC.
//  - On a Mac (opts.platform "darwin") it is the same server, with what only a Mac needs: the messages
//    and the pages say Mac, a pairing code ends by the clock as well as by its timer (a Mac sleeps), a
//    port that another program already holds on every address is noticed (BSD lets 127.0.0.1 be bound
//    all the same), and state() tells the Settings page what could not be listened on. Everywhere else
//    nothing is added to what state(), /api/session and the live stream say.

const nodeHttp = require("http");
const nodeFs = require("fs");
const nodePath = require("path");
const nodeOs = require("os");
const nodeCrypto = require("crypto");
const nodeNet = require("net");
const nodeChild = require("child_process");

const DEFAULT_PORT = 8731;
const PORT_MIN = 1024;
const PORT_MAX = 65535;
const LIMITS = {
  pairMs: 5 * 60 * 1000,        // how long a code lives
  pairTries: 5,                 // wrong tries before it is gone
  devices: 10,
  idleMs: 30 * 24 * 3600 * 1000, // a device not seen for this long is dropped
  body: 256 * 1024,             // what a request may carry (text only)
  drain: 8 * 1024 * 1024,       // how much of a larger one is read and thrown away before the connection is cut
  drainMs: 5000,
  text: 100000,                 // characters in one message sent from a phone
  view: 24 * 1024 * 1024,       // the largest view the window may publish
  failMax: 10,                  // wrong pairing codes in the window below ...
  failWindowMs: 60 * 1000,
  lockMs: 60 * 1000,            // ... lock pairing for this long (device keys are 256 bits and are not counted)
  cmdMax: 40,                   // commands from one device in the window below
  cmdWindowMs: 10 * 1000,
  streamsPerDevice: 4,
  streamsTotal: 12,
  opensMax: 12,                 // live pages one device may open in the window below (each makes the window build a view)
  opensWindowMs: 10 * 1000,
  heartbeatMs: 20 * 1000,
  replyMs: 15 * 1000,           // how long the window has to answer a command
  seenMs: 60 * 1000,            // "last seen" is written at most this often
  nameMax: 40,
  buffered: 8 * 1024 * 1024,    // a stream this far behind is cut
};
// Letters and digits without the ones that look alike (no I, O, 0, 1): 32 of them, 5 bits each.
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;
const TOOL_KINDS = new Set(["read", "write", "web", "library"]);
const COOKIE = "llmchat_device";
const COOKIE_MAX_AGE = 400 * 24 * 3600; // the longest a browser keeps one; the server's own 30-day rule is the one that counts

// The files the page is made of. Nothing else is served, so no path can reach anything else.
const STATIC = {
  "/": ["phone.html", "text/html; charset=utf-8"],
  "/phone.css": ["phone.css", "text/css; charset=utf-8"],
  "/phone.js": ["phone.js", "text/javascript; charset=utf-8"],
  "/markdown.js": ["markdown.js", "text/javascript; charset=utf-8"],
};
const SECURITY = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
};
const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const LSOF = "/usr/sbin/lsof"; // where every Mac has it (an app started from the Dock has no /usr/sbin in its PATH)
const WHO_MS = 1000;           // how long the name of the program that holds a port may take
const PROBE_MS = 300;          // how long a connection to our own port may take before nothing is taken to answer
const TAILSCALE_ULA = /^fd7a:115c:a1e0:/i; // the first 48 bits of the IPv6 address every Tailscale node has

// The Tailscale range: 100.64.0.0/10.
function isTailnetV4(a) {
  if (typeof a !== "string") return false;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
  if (!m) return false;
  const n = m.slice(1).map(Number);
  return n.every((x) => x <= 255) && n[0] === 100 && n[1] >= 64 && n[1] <= 127;
}

function cleanName(v) {
  const s = typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim() : "";
  return s.slice(0, LIMITS.nameMax) || "Phone";
}

// The program that listens on a port, as "node, pid 123", from the output of lsof -F pc (one "p" line, then
// its "c" line, for each process); "" when it says nothing.
function parseLsof(text) {
  let pid = "";
  for (const line of String(text || "").split("\n")) {
    if (line[0] === "p") pid = line.slice(1).trim();
    else if (line[0] === "c" && pid) return line.slice(1).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 40) + ", pid " + pid;
  }
  return "";
}
// lsof is best effort: not there, no answer in a second, or nobody found is the same as not knowing.
function lsofWho(port) {
  return new Promise((resolve) => {
    nodeChild.execFile(LSOF, ["-nP", "-iTCP:" + port, "-sTCP:LISTEN", "-Fpc"], { timeout: WHO_MS, windowsHide: true }, (err, out) => resolve(err ? "" : parseLsof(out)));
  });
}
// True when something accepts a connection on 127.0.0.1:port.
function answers(port) {
  return new Promise((resolve) => {
    const s = nodeNet.connect({ host: "127.0.0.1", port });
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(PROBE_MS, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

// "k7qm 4txp" -> "K7QM4TXP"
function normalizeCode(v) {
  return typeof v === "string" ? v.toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
}
const showCode = (c) => c.slice(0, 4) + "-" + c.slice(4);

const num = (v, d) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d);

// What remote.json may hold, checked field by field (it is a file on disk, so it can be anything).
function cleanConfig(j) {
  const o = j && typeof j === "object" && !Array.isArray(j) ? j : {};
  const devices = [];
  if (Array.isArray(o.devices)) {
    for (const d of o.devices) {
      if (!d || typeof d !== "object") continue;
      if (typeof d.id !== "string" || !/^[a-f0-9]{16}$/.test(d.id)) continue;
      if (typeof d.hash !== "string" || !/^[a-f0-9]{64}$/.test(d.hash)) continue;
      if (devices.some((x) => x.id === d.id || x.hash === d.hash)) continue;
      const tools = d.tools === true;
      devices.push({ id: d.id, hash: d.hash, name: cleanName(d.name), createdAt: num(d.createdAt, 0), lastSeen: num(d.lastSeen, 0), tools, commands: tools && d.commands === true });
      if (devices.length >= LIMITS.devices) break;
    }
  }
  return {
    enabled: o.enabled === true,
    reach: o.reach === "private" ? "private" : "local",
    port: Number.isInteger(o.port) && o.port >= PORT_MIN && o.port <= PORT_MAX ? o.port : DEFAULT_PORT,
    devices,
  };
}

// opts: { file, dir, version, bridge: { send(msg, ms) -> Promise<reply>, clients(n) }, onChange(state),
//         fs, http, os, crypto, now, platform, who(port) -> Promise<"program, pid 1"> }
// platform is read when the remote is made (process.platform unless given); who is for a Mac, where it is lsof unless given.
function createRemote(opts) {
  const io = opts.fs || nodeFs;
  const httpMod = opts.http || nodeHttp;
  const osMod = opts.os || nodeOs;
  const crypto = opts.crypto || nodeCrypto;
  const now = opts.now || Date.now;
  const file = opts.file;
  const dir = opts.dir;
  const version = String(opts.version || "");
  const bridge = opts.bridge || { send: () => Promise.reject(new Error("no window")), clients: () => {} };
  const onChange = typeof opts.onChange === "function" ? opts.onChange : () => {};
  const platform = typeof opts.platform === "string" && opts.platform ? opts.platform : process.platform;
  const mac = platform === "darwin";
  const host = mac ? "Mac" : "PC"; // what a phone is told this computer is
  const whoIs = typeof opts.who === "function" ? opts.who : mac ? lsofWho : null;

  let cfg = cleanConfig(null);
  const servers = new Map();  // address -> { srv, port, sockets }
  let error = "";
  const bindFails = new Map(); // address -> why the last listen on it failed (shown on a Mac)
  let pairing = null;         // { code, expires, tools, commands, tries }
  let pairTimer = null;
  const streams = new Set();  // { res, id }
  let up = false;             // the window is there to answer
  let ask = null;             // { callId, kind }: the approval card the window shows now
  const fails = [];           // the times of wrong pairing codes
  let lockedUntil = 0;
  const buckets = new Map();
  const opens = new Map();
  let chain = Promise.resolve();
  let saveTimer = null;
  let saveError = "";         // the last write of remote.json failed: a removed device could come back after a restart
  let rescanTimer = null;
  let beatTimer = null;
  const pages = new Map();

  const unref = (t) => { if (t && typeof t.unref === "function") t.unref(); return t; };

  // ---------- the file ----------

  function load() {
    try { cfg = cleanConfig(JSON.parse(io.readFileSync(file, "utf8"))); } catch (e) { cfg = cleanConfig(null); }
  }
  function save() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    try {
      const tmp = file + ".tmp";
      io.writeFileSync(tmp, JSON.stringify(cfg, null, 1), { mode: 0o600 });
      io.renameSync(tmp, file);
      saveError = "";
      return true;
    } catch (e) {
      // Nothing else can be done here, but it is not silent: Settings shows it, and the heartbeat tries again.
      saveError = "Could not save remote.json (" + (e && (e.code || e.message) || "error") + "). A device you removed may be paired again after a restart.";
      return false;
    }
  }
  function saveSoon() {
    if (saveTimer) return;
    saveTimer = unref(setTimeout(() => { saveTimer = null; save(); }, 2000));
  }

  // ---------- what the Settings page shows ----------

  // The address of the Tailscale interface (named Tailscale on Windows, tailscale0 on Linux, utunN on a Mac). An address in
  // 100.64.0.0/10 on any other interface (a mobile network's carrier-grade NAT, say) is not a private network of this person's.
  // (Every VPN on a Mac is a utunN, and some of them hand out 100.64.0.0/10 too: Cloudflare WARP gives each device an address in
  // 100.96.0.0/12, which the other devices of its organisation can reach. So on a Mac only an address with Tailscale's own IPv6
  // address on the same interface, "confirmed", is listened on, and Settings says why for any other. Elsewhere, as it has always
  // been, the name of the interface and the range decide.)
  const isTailscaleIf = (name) => /tailscale/i.test(String(name)) || /^utun\d+$/.test(String(name));
  function tailnetInfo() {
    const out = [];
    let nets = {};
    try { nets = osMod.networkInterfaces() || {}; } catch (e) { nets = {}; }
    for (const [name, list] of Object.entries(nets)) {
      if (!isTailscaleIf(name)) continue;
      const confirmed = (list || []).some((n) => n && (n.family === "IPv6" || n.family === 6) && TAILSCALE_ULA.test(String(n.address)));
      for (const n of list || []) {
        if (n && (n.family === "IPv4" || n.family === 4) && !n.internal && isTailnetV4(n.address) && !out.some((x) => x.address === n.address)) out.push({ address: n.address, name, confirmed });
      }
    }
    return out;
  }
  const tailnetAddrs = () => tailnetInfo().filter((t) => !mac || t.confirmed).map((t) => t.address);
  const wanted = () => ["127.0.0.1"].concat(cfg.reach === "private" ? tailnetAddrs() : []);
  const liveCount = (id) => { let n = 0; for (const s of streams) if (s.id === id) n++; return n; };
  const publicDevice = (d) => ({ id: d.id, name: d.name, createdAt: d.createdAt, lastSeen: d.lastSeen, tools: d.tools, commands: d.commands, online: liveCount(d.id) > 0 });

  // One sentence for each address that could not be listened on, and for each one that may not be Tailscale's (and is left alone).
  function warnings() {
    const out = [];
    for (const [addr, why] of bindFails) out.push("Could not listen on " + addr + ":" + cfg.port + " (" + why + "). It is tried again every 20 seconds.");
    if (cfg.reach === "private") {
      for (const t of tailnetInfo()) {
        if (!t.confirmed) out.push(t.address + " (" + t.name + ") has no Tailscale IPv6 address (fd7a:115c:a1e0::), so it may belong to another VPN, and the app does not listen on it.");
      }
    }
    return out;
  }

  function state() {
    expireCode();
    const s = {
      enabled: cfg.enabled,
      reach: cfg.reach,
      port: cfg.port,
      running: servers.size > 0,
      urls: [...servers.keys()].map((a) => "http://" + a + ":" + cfg.port + "/"),
      error: error || saveError,
      tailnet: tailnetAddrs(),
      pairing: pairing ? { code: showCode(pairing.code), expires: pairing.expires, tools: pairing.tools, commands: pairing.commands } : null,
      devices: cfg.devices.map(publicDevice),
      clients: streams.size,
      up,
    };
    if (mac) { s.platform = platform; s.warnings = warnings(); }
    return s;
  }
  function changed() { try { onChange(state()); } catch (e) { /* the Settings page is not worth a crash */ } }

  // ---------- who is asking ----------

  function parseCookies(h) {
    const out = {};
    if (typeof h !== "string") return out;
    for (const part of h.split(";")) {
      const i = part.indexOf("=");
      if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    return out;
  }
  const hashOf = (token) => crypto.createHash("sha256").update(token).digest();
  // All the values of one cookie name (a browser can hold the same name for two paths or domains).
  function cookieValues(header, name) {
    const out = [];
    if (typeof header !== "string") return out;
    for (const part of header.split(";")) {
      const i = part.indexOf("=");
      if (i > 0 && part.slice(0, i).trim() === name && out.length < 5) out.push(part.slice(i + 1).trim());
    }
    return out;
  }

  // The device a request belongs to, or null. Every device is compared, so the time taken does not
  // say which one matched (or that none did).
  function deviceOf(req) {
    let found = null;
    for (const token of cookieValues(req.headers.cookie, COOKIE)) {
      if (!token || token.length > 100 || !/^[A-Za-z0-9_-]+$/.test(token)) continue;
      const h = hashOf(token);
      for (const d of cfg.devices) {
        const same = crypto.timingSafeEqual(h, Buffer.from(d.hash, "hex"));
        if (same && !found) found = d;
      }
    }
    if (found && now() - found.lastSeen > LIMITS.idleMs) { dropDevice(found.id); return null; }
    return found;
  }
  function touch(d) {
    if (now() - d.lastSeen < LIMITS.seenMs) return;
    d.lastSeen = now();
    saveSoon();
    changed();
  }
  const hadCookie = (req) => !!parseCookies(req.headers.cookie)[COOKIE];

  function noteFail() { // a wrong pairing code
    const t = now();
    fails.push(t);
    while (fails.length && t - fails[0] > LIMITS.failWindowMs) fails.shift();
    if (fails.length >= LIMITS.failMax) { lockedUntil = t + LIMITS.lockMs; fails.length = 0; }
  }
  const locked = () => now() < lockedUntil;

  function rateOk(d) {
    const t = now();
    let b = buckets.get(d.id);
    if (!b || t - b.start > LIMITS.cmdWindowMs) { b = { start: t, n: 0 }; buckets.set(d.id, b); }
    b.n++;
    return b.n <= LIMITS.cmdMax;
  }

  function dropDevice(id) {
    const before = cfg.devices.length;
    cfg.devices = cfg.devices.filter((d) => d.id !== id);
    if (cfg.devices.length === before) return false;
    buckets.delete(id);
    opens.delete(id);
    for (const s of [...streams]) if (s.id === id) endStream(s);
    save();
    changed();
    return true;
  }

  // ---------- answering ----------

  function head(extra) { return Object.assign({}, SECURITY, extra || {}); }
  function text(res, status, msg, extra) {
    const body = String(msg);
    res.writeHead(status, head(Object.assign({ "Content-Type": "text/plain; charset=utf-8", "Content-Length": Buffer.byteLength(body) }, extra || {})));
    res.end(body);
  }
  function json(res, status, obj, extra) {
    const body = JSON.stringify(obj);
    res.writeHead(status, head(Object.assign({ "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) }, extra || {})));
    res.end(body);
  }
  const fail = (res, status, error2, extra) => json(res, status, { ok: false, error: error2 }, extra);

  // The Host header must name this computer or the private network: a page on another site that
  // is made to resolve to 127.0.0.1 (DNS rebinding) sends its own name.
  function hostOk(hostHeader, req) {
    if (typeof hostHeader !== "string" || !hostHeader || hostHeader.length > 255) return false;
    let h = hostHeader.toLowerCase();
    if (h.startsWith("[")) {
      const end = h.indexOf("]");
      if (end < 0) return false;
      h = h.slice(0, end + 1);
    } else {
      const c = h.lastIndexOf(":");
      if (c !== -1) h = h.slice(0, c);
    }
    if (h === "127.0.0.1" || h === "localhost" || h === "[::1]") return true;
    const tsName = /^([a-z0-9-]+\.)+ts\.net$/.test(h);
    // `tailscale serve` connects from this computer and says it spoke https; its name is then the Host, whatever "reach" is.
    if (tsName && req && viaHttps(req)) return true;
    if (cfg.reach !== "private") return false;
    return isTailnetV4(h) || tsName;
  }
  function originOk(req) {
    const o = req.headers.origin;
    if (o === undefined) return true;
    try { return new URL(o).host === String(req.headers.host || "").toLowerCase(); } catch (e) { return false; }
  }
  const viaHttps = (req) => req.headers["x-forwarded-proto"] === "https" && /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(String(req.socket && req.socket.remoteAddress));
  function cookieOf(token, req, maxAge) {
    return COOKIE + "=" + token + "; Path=/; HttpOnly; SameSite=Strict; Max-Age=" + maxAge + (viaHttps(req) ? "; Secure" : "");
  }

  // The body of a request, or null when it is too large (or the connection broke). A body that is too
  // large is not kept: the sender is answered at once (so that it is told why) while the rest of its
  // body is read and thrown away, up to a few megabytes and a few seconds, and then the connection is cut.
  function readBody(req) {
    return new Promise((resolve) => {
      let size = 0;
      let done = false;
      const chunks = [];
      const end = (v) => { if (!done) { done = true; resolve(v); } };
      const cut = () => { try { req.destroy(); } catch (e) { /* gone */ } };
      req.on("data", (c) => {
        size += c.length;
        if (done) { if (size > LIMITS.drain) cut(); return; }
        if (size > LIMITS.body) { end(null); unref(setTimeout(cut, LIMITS.drainMs)); return; }
        chunks.push(c);
      });
      req.on("end", () => end(Buffer.concat(chunks).toString("utf8")));
      req.on("error", () => end(null));
      req.on("close", () => end(null));
    });
  }

  function serveStatic(res, name, type) {
    let body = pages.get(name);
    if (!body) {
      try { body = io.readFileSync(nodePath.join(dir, name)); } catch (e) { return text(res, 404, "Not found."); }
      pages.set(name, body);
    }
    const h = { "Content-Type": type, "Content-Length": body.length };
    if (name === "phone.html") h["Content-Security-Policy"] = PAGE_CSP;
    res.writeHead(200, head(h));
    res.end(body);
  }

  // ---------- the live stream ----------

  function sseRaw(s, event, data) {
    const res = s.res;
    if (res.destroyed || res.writableEnded) return false;
    if (res.writableLength > LIMITS.buffered) { try { res.destroy(); } catch (e) { /* gone */ } return false; }
    res.write("event: " + event + "\ndata: " + data + "\n\n");
    return true;
  }
  function broadcast(event, obj) {
    if (!streams.size) return;
    const data = JSON.stringify(obj);
    for (const s of [...streams]) sseRaw(s, event, data);
  }
  function endStream(s) {
    if (!streams.delete(s)) return;
    try { s.res.end(); } catch (e) { /* gone */ }
    streamsChanged();
  }
  function streamsChanged() {
    // The window publishes only while a page is open, so a card it showed earlier cannot be known to be open still.
    if (!streams.size) ask = null;
    try { bridge.clients(streams.size); } catch (e) { /* no window */ }
    changed();
  }
  function opensOk(d) {
    const t = now();
    let b = opens.get(d.id);
    if (!b || t - b.start > LIMITS.opensWindowMs) { b = { start: t, n: 0 }; opens.set(d.id, b); }
    b.n++;
    return b.n <= LIMITS.opensMax;
  }

  function events(req, res) {
    const d = deviceOf(req);
    // A cookie that no device matches (the device was removed) is not counted as a failure: the page of a
    // removed device asks again every few seconds, and that must not lock the pairing of a new one.
    if (!d) return fail(res, 401, "This device is not paired.");
    touch(d);
    if (!opensOk(d)) return fail(res, 429, "Too many pages opened; wait a moment.");
    if (streams.size >= LIMITS.streamsTotal || liveCount(d.id) >= LIMITS.streamsPerDevice) return fail(res, 429, "Too many open pages.");
    res.writeHead(200, head({ "Content-Type": "text/event-stream; charset=utf-8", Connection: "keep-alive", "X-Accel-Buffering": "no" }));
    res.write("retry: 3000\n\n");
    const s = { res, id: d.id };
    streams.add(s);
    const gone = () => { if (streams.delete(s)) streamsChanged(); };
    req.on("close", gone);
    res.on("close", gone);
    sseRaw(s, "hello", JSON.stringify(Object.assign({ up, version, device: { name: d.name, tools: d.tools, commands: d.commands } }, mac ? { host } : null)));
    streamsChanged();
  }

  // ---------- commands ----------

  const idOf = (v) => ((typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.length > 0 && v.length <= 100) ? v : undefined);

  // The chat a phone says it is showing: undefined when it does not say, null for "none", else its id; false when it is not an id.
  const chatOf = (v) => (v === undefined ? undefined : v === null ? null : (idOf(v) === undefined ? false : idOf(v)));

  // What a device may send, as the message the window gets; null for anything else.
  function cleanCommand(b) {
    switch (b.cmd) {
      case "snapshot": case "new": case "stop": return { cmd: b.cmd };
      case "regenerate": { const chat = chatOf(b.chat); return chat === false ? null : chat === undefined ? { cmd: "regenerate" } : { cmd: "regenerate", chat }; }
      // (the chat is "chat" here, not "id": the window's messages carry an id of their own, the one its answer is matched by)
      case "select": { const id = idOf(b.id); return id === undefined ? null : { cmd: "select", chat: id }; }
      case "send": {
        if (typeof b.text !== "string") return null;
        const t = b.text.trim();
        const chat = chatOf(b.chat);
        if (!t || t.length > LIMITS.text || chat === false) return null;
        return chat === undefined ? { cmd: "send", text: t } : { cmd: "send", text: t, chat };
      }
      case "answer": {
        if (typeof b.callId !== "string" || !b.callId || b.callId.length > 100) return null;
        return b.choice === "once" || b.choice === "deny" ? { cmd: "answer", callId: b.callId, choice: b.choice } : null;
      }
      default: return null;
    }
  }

  async function command(req, res) {
    const d = deviceOf(req);
    if (!d) return fail(res, 401, "This device is not paired.");
    touch(d);
    if (!rateOk(d)) return fail(res, 429, "Too many commands; wait a moment.");
    const raw = await readBody(req);
    if (raw === null) return fail(res, 413, "That request is too large.");
    // The device may have been removed while the body was coming.
    if (!cfg.devices.includes(d)) return fail(res, 401, "This device is not paired.");
    let b;
    try { b = JSON.parse(raw); } catch (e) { return fail(res, 400, "That is not JSON."); }
    if (!b || typeof b !== "object" || Array.isArray(b)) return fail(res, 400, "That is not a command.");
    const msg = cleanCommand(b);
    if (!msg) return fail(res, 400, "That command is not understood.");
    if (!up) return fail(res, 503, "The app window is not open on the " + host + ".");
    if (msg.cmd === "answer") {
      // The card must be the one the window shows now, and the device must be allowed to answer its kind.
      if (!ask || ask.callId !== msg.callId) return fail(res, 409, "That question is no longer open.");
      // The kinds the window uses are read, write, web, library and shell. Only the first four are tools; shell, and
      // anything this code does not know, needs the stronger permission.
      if (TOOL_KINDS.has(ask.kind) ? !d.tools : !d.commands) {
        return fail(res, 403, ask.kind === "shell"
          ? "This device may not run commands. Allow it when pairing on the " + host + ", or answer on the " + host + "."
          : "This device may not allow tool calls. Allow it when pairing on the " + host + ", or answer on the " + host + ".");
      }
      msg.kind = ask.kind; // the window checks it is still this kind of card
    }
    // A turn a phone starts is run under what that device may do: a call it may not approve is asked on the PC, whatever
    // the PC's settings (Auto, "allow for this chat") would otherwise let through. This comes from here, never from the phone.
    if (msg.cmd === "send" || msg.cmd === "regenerate") msg.perm = { tools: !!d.tools, commands: !!d.commands };
    let reply;
    try { reply = await bridge.send(msg, LIMITS.replyMs); } catch (e) { return fail(res, 504, "The app did not answer in time."); }
    if (reply && reply.ok === true) return json(res, 200, { ok: true });
    return fail(res, 409, reply && typeof reply.error === "string" && reply.error ? reply.error.slice(0, 300) : "That did not work.");
  }

  // ---------- pairing ----------

  function newCode() {
    let c = "";
    for (let i = 0; i < CODE_LENGTH; i++) c += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    return c;
  }
  function clearPairing() {
    pairing = null;
    if (pairTimer) { clearTimeout(pairTimer); pairTimer = null; }
  }
  // A code lives five minutes, but its timer stops while a Mac sleeps (pair() has always looked at the clock too): on a
  // Mac the clock ends it here as well, so that Settings does not show a code that no longer works. true when it ended now.
  function expireCode() {
    if (!mac || !pairing || now() <= pairing.expires) return false;
    clearPairing();
    return true;
  }

  function startPairing(o) {
    if (!cfg.enabled) return { ok: false, error: "Turn remote control on first." };
    if (!servers.size) return { ok: false, error: error || "The remote server is not running." };
    for (const d of [...cfg.devices]) if (now() - d.lastSeen > LIMITS.idleMs && liveCount(d.id) === 0) dropDevice(d.id);
    if (cfg.devices.length >= LIMITS.devices) return { ok: false, error: "There are already " + LIMITS.devices + " paired devices. Remove one first." };
    clearPairing();
    // Only a plain true switches a permission on (anything else is "no"), and commands need tools.
    const tools = !!o && o.tools === true;
    pairing = { code: newCode(), expires: now() + LIMITS.pairMs, tools, commands: tools && o.commands === true, tries: 0 };
    pairTimer = unref(setTimeout(() => { pairTimer = null; pairing = null; changed(); }, LIMITS.pairMs));
    changed();
    return { ok: true, pairing: state().pairing };
  }
  function cancelPairing() { clearPairing(); changed(); return state(); }

  async function pair(req, res) {
    if (locked()) return fail(res, 429, "Too many wrong tries. Wait a minute.", { "Retry-After": "60" });
    const raw = await readBody(req);
    if (raw === null) return fail(res, 413, "That request is too large.");
    let b;
    try { b = JSON.parse(raw); } catch (e) { return fail(res, 400, "That is not JSON."); }
    if (!b || typeof b !== "object" || Array.isArray(b)) return fail(res, 400, "That is not a pairing request.");
    const p = pairing;
    if (!p || now() > p.expires) {
      // Nothing is open, so there is nothing to guess: this is not counted, and cannot lock the owner's next pairing.
      return fail(res, 403, "No pairing is open. Press Pair a device in Settings on the " + host + ", then enter the code.");
    }
    const given = normalizeCode(b.code);
    const a = Buffer.from(given.padEnd(CODE_LENGTH, "-").slice(0, CODE_LENGTH));
    const same = crypto.timingSafeEqual(a, Buffer.from(p.code)) && given.length === CODE_LENGTH;
    if (!same) {
      noteFail();
      p.tries++;
      if (p.tries >= LIMITS.pairTries) { clearPairing(); changed(); return fail(res, 403, "Too many wrong codes. Press Pair a device on the " + host + " for a new one."); }
      return fail(res, 403, "That code is not right.");
    }
    if (cfg.devices.length >= LIMITS.devices) { clearPairing(); changed(); return fail(res, 409, "There are already too many paired devices."); }
    const token = crypto.randomBytes(32).toString("base64url");
    const t = now();
    const dev = {
      id: crypto.randomBytes(8).toString("hex"),
      hash: hashOf(token).toString("hex"),
      name: cleanName(b.name),
      createdAt: t, lastSeen: t,
      tools: p.tools, commands: p.commands,
    };
    cfg.devices.push(dev);
    clearPairing();
    save();
    changed();
    return json(res, 200, { ok: true, device: { name: dev.name, tools: dev.tools, commands: dev.commands } }, { "Set-Cookie": cookieOf(token, req, COOKIE_MAX_AGE) });
  }

  // ---------- routing ----------

  async function route(req, res) {
    if (!hostOk(req.headers.host, req)) return text(res, 421, "Unknown host.");
    let u;
    try { u = new URL(req.url, "http://x"); } catch (e) { return text(res, 400, "Bad request."); }
    const p = u.pathname;
    if (req.method === "GET") {
      if (Object.prototype.hasOwnProperty.call(STATIC, p)) return serveStatic(res, STATIC[p][0], STATIC[p][1]);
      if (p === "/api/session") {
        const d = deviceOf(req);
        if (d) touch(d);
        return json(res, 200, Object.assign({ app: "Local LLM Chat", version, paired: !!d, up, device: d ? { name: d.name, tools: d.tools, commands: d.commands } : null }, mac ? { host } : null),
          !d && hadCookie(req) ? { "Set-Cookie": cookieOf("", req, 0) } : null);
      }
      if (p === "/api/events") return events(req, res);
      return text(res, 404, "Not found.");
    }
    if (req.method === "POST") {
      // A page of another site cannot send this header without the browser asking this server first
      // (it never agrees), and the cookie is SameSite=Strict besides.
      if (req.headers["x-llmchat"] !== "1" || !originOk(req)) return fail(res, 403, "Not allowed from here.");
      if (p === "/api/pair") return pair(req, res);
      if (p === "/api/cmd") return command(req, res);
      if (p === "/api/forget") {
        const d = deviceOf(req);
        if (d) dropDevice(d.id);
        return json(res, 200, { ok: true }, { "Set-Cookie": cookieOf("", req, 0) });
      }
      return text(res, 404, "Not found.");
    }
    return text(res, 405, "Method not allowed.", { Allow: "GET, POST" });
  }
  function handle(req, res) {
    try { if (req.socket) req.socket.setNoDelay(true); } catch (e) { /* gone */ }
    route(req, res).catch(() => { try { if (!res.headersSent) text(res, 500, "Something went wrong."); else res.end(); } catch (e) { /* gone */ } });
  }

  // ---------- listening ----------

  // "Port N is in use by another program", and which one when it can be found out (a Mac, through lsof).
  async function inUseText() {
    let who = "";
    if (whoIs) {
      let timer;
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve(""), WHO_MS); });
      try { who = String(await Promise.race([Promise.resolve(whoIs(cfg.port)), late]) || ""); } catch (e) { who = ""; }
      clearTimeout(timer);
    }
    return "Port " + cfg.port + " is in use by another program" + (who ? " (" + who + ")" : "") + ". Choose another port.";
  }

  async function listenOn(addr) {
    // BSD (macOS) lets a program bind 127.0.0.1 while another one holds the same port on every address, so listen() would
    // not fail, and that program would lose its connections from this computer to this server. Something that answers
    // on the port is somebody else's.
    if (mac && addr === "127.0.0.1" && await answers(cfg.port)) { error = await inUseText(); return false; }
    return new Promise((resolve) => {
      const srv = httpMod.createServer(handle);
      const entry = { srv, port: cfg.port, sockets: new Set() };
      srv.headersTimeout = 15000;
      srv.requestTimeout = 60000;
      srv.keepAliveTimeout = 5000;
      srv.maxHeadersCount = 50;
      srv.on("clientError", (e, socket) => { try { socket.destroy(); } catch (x) { /* gone */ } });
      srv.on("connection", (s) => { entry.sockets.add(s); s.on("close", () => entry.sockets.delete(s)); });
      srv.once("error", (e) => {
        if (addr === "127.0.0.1" && e.code === "EADDRINUSE") {
          inUseText().then((text) => { error = text; resolve(false); });
          return;
        }
        if (addr === "127.0.0.1") error = "Could not start: " + (e.code || e.message);
        else if (mac) bindFails.set(addr, e.code || "error");
        resolve(false);
      });
      try {
        srv.listen(cfg.port, addr, () => {
          srv.removeAllListeners("error");
          srv.on("error", () => {});
          servers.set(addr, entry);
          bindFails.delete(addr);
          resolve(true);
        });
      } catch (e) { error = "Could not start: " + e.message; resolve(false); }
    });
  }
  function closeOne(addr) {
    const e = servers.get(addr);
    servers.delete(addr);
    if (!e) return Promise.resolve();
    return new Promise((resolve) => {
      try { e.srv.close(() => resolve()); } catch (x) { resolve(); }
      for (const s of e.sockets) { try { s.destroy(); } catch (x) { /* gone */ } }
      unref(setTimeout(resolve, 1000));
    });
  }
  async function closeAll() {
    for (const addr of [...servers.keys()]) await closeOne(addr);
    for (const s of [...streams]) endStream(s);
  }

  async function doSync() {
    const before = [...servers.keys()].join() + "|" + error + "|" + cfg.enabled + "|" + [...bindFails].join();
    if (!cfg.enabled) {
      clearPairing();
      error = "";
      bindFails.clear();
      await closeAll();
    } else {
      error = "";
      const want = wanted();
      for (const addr of [...bindFails.keys()]) if (!want.includes(addr)) bindFails.delete(addr);
      for (const [addr, e] of [...servers]) if (!want.includes(addr) || e.port !== cfg.port) await closeOne(addr);
      for (const addr of want) {
        if (servers.has(addr)) continue;
        const ok = await listenOn(addr);
        if (!ok && addr === "127.0.0.1") break;
      }
    }
    if (before !== [...servers.keys()].join() + "|" + error + "|" + cfg.enabled + "|" + [...bindFails].join()) changed();
    watchNetwork();
  }
  function sync() {
    chain = chain.then(doSync, doSync);
    return chain;
  }
  // With "private network" chosen, the Tailscale address may appear later (it was started after the
  // app) or change: look again now and then.
  function watchNetwork() {
    const need = cfg.enabled && cfg.reach === "private";
    if (need && !rescanTimer) rescanTimer = unref(setInterval(() => { sync(); }, 20000));
    else if (!need && rescanTimer) { clearInterval(rescanTimer); rescanTimer = null; }
  }

  // ---------- what the app calls ----------

  function beat() {
    if (expireCode()) changed();
    for (const s of [...streams]) sseRaw(s, "ping", "{}");
    // A device with a page open is in use (a 30-day idle rule must not drop it), and one that has not been seen for that long
    // and holds no page goes, so that it does not count against the limit for ever.
    const live = new Set([...streams].map((s) => s.id));
    for (const d of [...cfg.devices]) {
      if (live.has(d.id)) touch(d);
      else if (now() - d.lastSeen > LIMITS.idleMs) dropDevice(d.id);
    }
    if (saveError && save()) changed();
  }

  async function start() {
    load();
    if (!beatTimer) beatTimer = unref(setInterval(beat, LIMITS.heartbeatMs));
    await sync();
    return state();
  }

  async function set(patch) {
    const p = patch && typeof patch === "object" ? patch : {};
    if (typeof p.reach === "string" && (p.reach === "local" || p.reach === "private")) cfg.reach = p.reach;
    if (Number.isInteger(p.port) && p.port >= PORT_MIN && p.port <= PORT_MAX) cfg.port = p.port;
    if (typeof p.enabled === "boolean") cfg.enabled = p.enabled;
    save();
    await sync();
    return state();
  }

  async function revoke(id) {
    dropDevice(String(id || ""));
    return state();
  }
  async function revokeAll() {
    for (const d of [...cfg.devices]) dropDevice(d.id);
    return state();
  }

  function rendererUp(flag) {
    const on = !!flag;
    if (on === up) { if (on) { try { bridge.clients(streams.size); } catch (e) { /* no window */ } } return; }
    up = on;
    if (!on) ask = null;
    broadcast("app", { up });
    if (on) { try { bridge.clients(streams.size); } catch (e) { /* no window */ } }
    changed();
  }

  // A view from the window, passed on to every open page. Nothing is kept here but the open card
  // (to check an answer against it).
  function publish(view) {
    if (!view || typeof view !== "object" || Array.isArray(view)) return false;
    if (view.kind !== "full" && view.kind !== "patch") return false;
    let data;
    try { data = JSON.stringify(view); } catch (e) { return false; }
    if (data.length > LIMITS.view) { broadcast("view", { kind: "error", error: "This chat is too large to show here." }); return false; }
    if (!up) { up = true; broadcast("app", { up }); changed(); }
    if (view.kind === "full" || Object.prototype.hasOwnProperty.call(view, "ask")) {
      const a = view.ask;
      ask = a && typeof a === "object" && typeof a.callId === "string" ? { callId: a.callId.slice(0, 100), kind: String(a.kind || "") } : null;
    }
    for (const s of [...streams]) sseRaw(s, "view", data);
    return true;
  }

  async function dispose() {
    if (saveTimer || saveError) save(); // (a write that failed earlier is tried once more)
    clearPairing();
    if (rescanTimer) { clearInterval(rescanTimer); rescanTimer = null; }
    if (beatTimer) { clearInterval(beatTimer); beatTimer = null; }
    await closeAll();
  }

  return { start, state, set, startPairing, cancelPairing, revoke, revokeAll, rendererUp, publish, heartbeat: beat, dispose };
}

module.exports = { createRemote, cleanConfig, isTailnetV4, normalizeCode, cleanName, parseLsof, CODE_ALPHABET, DEFAULT_PORT, LIMITS, COOKIE, TOOL_KINDS, PAGE_CSP, STATIC };
