"use strict";
// fetch_url: the tool that lets the model read a web page. It fetches one http(s) URL,
// follows redirects by hand and turns the page into light Markdown (htmlToText), which
// the model reads in parts of 16,000 characters. Plain Node with no dependencies: it runs
// in a worker thread in the app, which may stop it at any moment, and it is tested
// without Electron (test/webtools.test.js). Nothing here writes files or keeps state
// between calls.
//
// Safety rules, in the order they apply:
//  1. Only http: and https: URLs of at most 4,000 characters, with no user name or
//     password, and not on a port of another protocol (the WHATWG Fetch "bad port" list:
//     SMTP, SSH, IRC, ...). checkUrl() makes these checks without touching the network.
//  2. Nothing on this computer or the local network: the llama.cpp server on 127.0.0.1,
//     router pages, cloud metadata at 169.254.169.254, LAN devices. "localhost" names are
//     refused without a lookup and IP literals are checked as written (the URL parser has
//     already turned forms such as 2130706433 or 0x7f.1 into dotted IPv4). A host name is
//     resolved once; if ANY of its addresses is not public unicast (isBlockedAddress) or
//     is one of this computer's own addresses or on its adapters' networks (isOwnAddress:
//     a computer can have a public address, with no NAT in between), the fetch is refused,
//     and otherwise the socket connects to exactly the addresses that were checked, through
//     a lookup function handed to http(s).request. A DNS answer that changes between the
//     check and the connection (DNS rebinding) therefore cannot move the connection.
//  3. Redirects are followed by hand, at most 5, and every hop goes through 1 and 2 again.
//     Only within the site the call named: the user approved that host (the card, "allow this
//     site for this chat"), so a redirect to another host is not followed. The model is told
//     the new address and has to ask for it, which raises a card for that host. (www.x.com and
//     x.com count as one site; http to https on the same host is no change.)
//  4. GET only, with no cookies, Referer or credentials, the normal certificate checks
//     (whatever NODE_TLS_REJECT_UNAUTHORIZED says) and no proxy; one deadline covers the
//     whole fetch, and at most 5 MB of decompressed body is read, so a small compressed
//     "zip bomb" stops there too.
//
// On a Mac (opts.platform "darwin", else process.platform: only a test gives another) these also
// apply, and nothing else about a fetch differs: a file path is not taken for a web address; names
// that only a local network answers (.local and the like) are refused without a lookup, because
// macOS would ask the whole network for them; the VPN "fake IP" range is explained when it is the
// reason for a refusal; https also trusts the roots in the system Keychain (and the ones that
// NODE_EXTRA_CA_CERTS names, as everywhere); and the request says it comes from a Mac.

const http = require("http");
const https = require("https");
const net = require("net");
const dns = require("dns");
const os = require("os");
const tls = require("tls");
const zlib = require("zlib");
const { Worker } = require("worker_threads");

const WEB_LIMITS = {
  pageChars: 16000,          // converted text in one reply
  cutWindow: 1000,           // a reply ends at a line end when one is this close to the limit
  urlChars: 4000,
  redirects: 5,
  timeoutMs: 20000,          // one deadline for DNS, connect, TLS, headers and body, across redirects
  maxBytes: 5 << 20,         // decompressed body; the rest of a longer page is not read
  headerBytes: 64 << 10,     // response headers
  prettyJsonBytes: 1 << 20,  // JSON up to this size is re-indented
  textChars: 3000000,        // converted text kept from one page (relative links can make it grow)
  titleChars: 300,
  linkUrlChars: 2000,        // a longer link target is left out and only its text is kept
  linkTextChars: 1000,       // longer "link text" is an unclosed <a>, so it becomes plain text
};

// The message of a ToolError is meant for the model; summary is the short line for the chat.
class ToolError extends Error {
  constructor(message, summary) {
    super(message);
    this.summary = summary;
  }
}

// ---------- tool definition (OpenAI function format, as in filetools.js) ----------

const str = (description) => ({ type: "string", description });
const fn = (name, description, properties, required) => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties, required } },
});

const WEB_TOOL_DEFS = [
  fn("fetch_url",
    "Read a web page from the internet. Returns its text as light Markdown (headings, lists, " +
      "links as [text](url)). Works for web pages, plain text and JSON, not for PDFs or images. " +
      "A long page comes in parts: call again with the same url and the start number given at the end.",
    {
      url: str("The full web address, e.g. https://example.com/page."),
      start: { type: "integer", description: "Character position to continue from. Default: 0." },
    },
    ["url"]),
];
const WEB_TOOL_NAMES = WEB_TOOL_DEFS.map((t) => t.function.name);

// Small models do not always use the parameter names they were given.
const URL_KEYS = ["url", "link", "href", "address", "uri", "website", "page"];
const START_KEYS = ["start", "offset", "start_char"];

function argsObject(args) {
  if (typeof args === "string") {
    const t = args.trim();
    if (t.startsWith("{")) {
      try { return argsObject(JSON.parse(t)); } catch (e) { /* not JSON: a bare URL */ }
    }
    return { url: t };
  }
  return args && typeof args === "object" && !Array.isArray(args) ? args : {};
}

function urlArg(a) {
  for (const k of URL_KEYS) {
    const v = a[k];
    if (typeof v === "string" && v.trim()) return v;
  }
  throw new ToolError("url is required: the web address to read, e.g. https://example.com/page.", "No URL given");
}

function startArg(a) {
  for (const k of START_KEYS) {
    const v = a[k];
    if (v === undefined || v === null || v === "") continue;
    const n = typeof v === "number" ? v : Number(String(v).trim().replace(/[,_]/g, ""));
    if (!Number.isFinite(n)) throw new ToolError("start must be a whole number (a character position), not " + JSON.stringify(String(v).slice(0, 50)) + ".", "Bad start");
    return Math.max(0, Math.trunc(n));
  }
  return 0;
}

// What a fetch_url call asks for, read exactly the way fetchUrl reads it: the address as
// given (not yet checked) and the start position. The approval card uses this, so that the
// card and the run cannot disagree. Throws a ToolError for a missing address or a start that
// is not a number, the same errors the run would give.
function fetchArgs(args) {
  const a = argsObject(args);
  return { url: urlArg(a), start: startArg(a) };
}

// ---------- which addresses may be reached ----------

const V4_BLOCKED = new net.BlockList();
for (const [a, p] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4]]) { // 240/4 includes 255.255.255.255
  V4_BLOCKED.addSubnet(a, p, "ipv4");
}
// 198.18.0.0/15, which VPN and proxy tools (Surge, Clash, sing-box and the like) answer every name with in "fake IP" mode.
const FAKE_IP = new net.BlockList();
FAKE_IP.addSubnet("198.18.0.0", 15, "ipv4");
const isFakeIp = (ip) => typeof ip === "string" && net.isIP(bareIp(ip)) === 4 && FAKE_IP.check(bareIp(ip), "ipv4");
const V6_BLOCKED = new net.BlockList();
for (const [a, p] of [["::", 96], ["100::", 64], ["2001::", 23], ["2001:db8::", 32], ["3fff::", 20],
  ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]]) {
  V6_BLOCKED.addSubnet(a, p, "ipv6");
}

// The 16 bytes of a valid IPv6 address (checked with net.isIP first).
function v6Bytes(a) {
  let s = a;
  let v4 = null;
  const last = s.lastIndexOf(":");
  if (s.indexOf(".", last) !== -1) {
    v4 = s.slice(last + 1).split(".").map(Number);
    s = s.slice(0, last + 1) + "0:0";
  }
  const halves = s.split("::");
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length > 1 && halves[1] ? halves[1].split(":") : [];
  const groups = head.concat(new Array(8 - head.length - tail.length).fill("0"), tail);
  const b = new Array(16);
  for (let k = 0; k < 8; k++) {
    const g = parseInt(groups[k], 16) || 0;
    b[2 * k] = g >> 8;
    b[2 * k + 1] = g & 255;
  }
  if (v4) for (let k = 0; k < 4; k++) b[12 + k] = v4[k];
  return b;
}

const startsWithBytes = (b, prefix) => prefix.every((x, k) => b[k] === x);

// Where the local-use NAT64 prefix 64:ff9b:1::/48 can carry its IPv4 address: the prefix
// in use may be /48, /56, /64 or /96 (RFC 6052 section 2.2; byte 8 is always skipped).
const NAT64_LOCAL_LAYOUTS = [[12, 13, 14, 15], [9, 10, 11, 12], [7, 9, 10, 11], [6, 7, 9, 10]];

// The IPv4 addresses that an IPv6 address (its 16 bytes) stands for: IPv4-mapped, NAT64
// (the well-known prefix, and each layout of the local-use one) and 6to4. null for others.
function embeddedV4(b) {
  const at = (k) => k.map((i) => b[i]).join(".");
  if (startsWithBytes(b, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff])) return [at([12, 13, 14, 15])];
  if (startsWithBytes(b, [0, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0])) return [at([12, 13, 14, 15])];
  if (startsWithBytes(b, [0, 0x64, 0xff, 0x9b, 0, 1])) return NAT64_LOCAL_LAYOUTS.map(at);
  if (b[0] === 0x20 && b[1] === 0x02) return [at([2, 3, 4, 5])]; // 6to4
  return null;
}

// An address as written, without [brackets] or a %zone.
function bareIp(ip) {
  let a = ip.trim();
  if (a.startsWith("[") && a.endsWith("]")) a = a.slice(1, -1);
  const zone = a.indexOf("%");
  return zone === -1 ? a : a.slice(0, zone);
}

// True when ip is not a public unicast address: this computer, a private or link-local
// network, multicast, reserved or documentation ranges. Anything that is not a valid IP
// address counts as blocked too. (The ranges only: the guard also refuses this computer's
// own public addresses and networks, see isOwnAddress.)
function isBlockedAddress(ip) {
  if (typeof ip !== "string") return true;
  const a = bareIp(ip);
  const family = net.isIP(a);
  if (family === 4) return V4_BLOCKED.check(a, "ipv4");
  if (family !== 6) return true;
  const b = v6Bytes(a);
  // IPv6 forms that carry an IPv4 address are judged by that address.
  const v4 = embeddedV4(b);
  if (v4) return v4.some((x) => V4_BLOCKED.check(x, "ipv4"));
  // Every public IPv6 address is in 2000::/3; the list catches the special ranges inside it.
  if ((b[0] & 0xe0) !== 0x20) return true;
  return V6_BLOCKED.check(a, "ipv6");
}

// This computer's own addresses, and the networks of its adapters. A computer can have a
// public address of its own (no NAT, as on many university and office networks, and with
// IPv6 almost everywhere), and then its services, and the devices beside it on the same
// network, have public addresses too. Read from the adapters for each fetch, never kept:
// they change. A network wider than /16 (IPv4) or /48 (IPv6) is not taken as "local",
// only the adapter's own address.
function ownNetworks() {
  const v4 = new net.BlockList();
  const v6 = new net.BlockList();
  let adapters = {};
  try { adapters = os.networkInterfaces(); } catch (e) { /* not known: the ranges above still apply */ }
  for (const list of Object.values(adapters || {})) {
    for (const a of Array.isArray(list) ? list : []) {
      const address = a && typeof a.address === "string" ? bareIp(a.address) : "";
      const family = net.isIP(address);
      if (!family) continue;
      const type = family === 4 ? "ipv4" : "ipv6";
      const block = family === 4 ? v4 : v6;
      try {
        block.addAddress(address, type);
        const bits = Number(String(a.cidr || "").split("/")[1]);
        if (!a.internal && Number.isInteger(bits) && bits >= (family === 4 ? 16 : 48) && bits <= (family === 4 ? 32 : 128)) {
          block.addSubnet(address, bits, type);
        }
      } catch (e) { /* an address the block list does not take */ }
    }
  }
  return { v4, v6 };
}

// True when ip is one of this computer's addresses or on the network of one of its adapters
// (own: the result of ownNetworks). An IPv6 form that carries an IPv4 address counts by both.
function isOwnAddress(ip, own) {
  if (typeof ip !== "string") return false;
  const a = bareIp(ip);
  const family = net.isIP(a);
  if (family === 4) return own.v4.check(a, "ipv4");
  if (family !== 6) return false;
  if (own.v6.check(a, "ipv6")) return true;
  const v4 = embeddedV4(v6Bytes(a));
  return v4 !== null && v4.some((x) => own.v4.check(x, "ipv4"));
}

// A function that reads ownNetworks once, when first called (reading the adapters takes a
// few milliseconds on Windows, and a fetch may check several addresses).
function ownNetworksOnce() {
  let own = null;
  return () => own || (own = ownNetworks());
}

// The guard's verdict on one address: refused when it is not public unicast or is this
// computer or its network, unless allow (from opts.allowPrivate, tests only) lets it through.
function refusedAddress(ip, allow, own) {
  return (isBlockedAddress(ip) || isOwnAddress(ip, own())) && !allow(ip);
}

// opts.allowPrivate (tests only): true allows every address, a function(ip) the ones it
// returns true for.
function allowFn(v) {
  if (v === true) return () => true;
  if (typeof v === "function") {
    return (ip) => {
      try { return v(ip) === true; } catch (e) { return false; }
    };
  }
  return () => false;
}

// ---------- URLs ----------

// Ports of other protocols (WHATWG Fetch, "bad port"): a web request sent there could be
// read as a command by a mail, SSH or IRC server.
const BAD_PORTS = new Set([1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87,
  95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427,
  465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995,
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679,
  6697, 10080]);

const bareHost = (h) => (h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h);
const isHigh = (c) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c) => c >= 0xdc00 && c <= 0xdfff;
// The first n UTF-16 units of s, one fewer when the cut would split a surrogate pair.
function headOf(s, n) {
  if (s.length <= n) return s;
  return s.slice(0, n > 0 && isHigh(s.charCodeAt(n - 1)) ? n - 1 : n);
}
const clip = (s, n) => (s.length > n ? headOf(s, n - 3) + "..." : s);

// fakeIp: the address a name was answered with when it is one of the "fake IP" kind (a Mac only says so).
function refused(host, fakeIp) {
  const why = fakeIp ? " " + host + " was answered with " + fakeIp + ", an address that a VPN or proxy in fake-IP mode (Surge, Clash and" +
    " similar) hands out for every name; fetch_url cannot tell where it leads. Turn that mode off or exclude this app, then try again." : "";
  return new ToolError("Refused: " + host + " is on this computer or a private network; " +
    "fetch_url only reaches public web sites." + why, "Refused " + clip(host, 50) + " (private address)");
}

// Names that only a local network answers. On a Mac a lookup of one is sent to the whole network (mDNS) and waits for
// answers, and the result would be refused anyway.
const LOCAL_NAME_ENDINGS = ["local", "lan", "home.arpa", "internal", "localdomain", "corp", "intranet"];
const isLocalName = (name) => LOCAL_NAME_ENDINGS.some((e) => name === e || name.endsWith("." + e));
// A file path written where a web address belongs (a Mac or Linux path, or one under ~; "//host/x" is a web address).
const isPosixPath = (s) => s === "~" || s.startsWith("~/") || (s.startsWith("/") && !s.startsWith("//"));

const platformOf = (o) => (o && typeof o.platform === "string" && o.platform ? o.platform : process.platform);

// The syntactic checks (rule 1, plus "localhost" names and IP literals from rule 2), with
// no DNS. Returns { url } or throws an Error whose message is meant for the model.
// opts.allowPrivate as for fetchUrl (tests only); opts.platform too.
function checkUrl(raw, opts) {
  return checkUrlWith(raw, opts ? opts.allowPrivate : undefined, ownNetworksOnce(), platformOf(opts));
}

// checkUrl, with the adapters' networks read through own (see ownNetworksOnce), so that a
// fetch reads them once for all its redirects.
function checkUrlWith(raw, allowPrivate, own, platform) {
  let s = raw === undefined || raw === null ? "" : String(raw).trim();
  if (s.length >= 2 && /^(?:<.*>|".*"|'.*')$/s.test(s)) s = s.slice(1, -1).trim();
  if (!s) throw new ToolError("A URL is needed, such as https://example.com/page.", "No URL given");
  if (s.length > WEB_LIMITS.urlChars) {
    throw new ToolError("The URL is too long (" + s.length + " characters; the limit is " + WEB_LIMITS.urlChars + ").", "URL too long");
  }
  if (platform === "darwin" && isPosixPath(s)) throw new ToolError("That is a file path, not a web address; use read_file.", "Not a web address");
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(s);
  if (s.startsWith("//")) {
    s = "https:" + s;
  } else if (!m) {
    s = "https://" + s;
  } else {
    const scheme = m[1].toLowerCase();
    if (scheme !== "http" && scheme !== "https") {
      // "example.com:8080/x" and "localhost:3000" are a host and a port, not a scheme.
      if (/^\d+(?:[/?#]|$)/.test(s.slice(m[0].length))) {
        s = "https://" + s;
      } else if (scheme.length === 1) {
        throw new ToolError("That looks like a file path. fetch_url reads only web pages (http:// and https:// addresses).", "Not a web address");
      } else {
        throw new ToolError("Only http:// and https:// web addresses can be fetched, not " + scheme + ": addresses.", "Not a web address (" + clip(scheme, 20) + ":)");
      }
    }
  }
  let url;
  try {
    url = new URL(s);
  } catch (e) {
    throw new ToolError("That is not a valid web address: " + clip(s, 200), "Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ToolError("Only http:// and https:// web addresses can be fetched.", "Not a web address");
  }
  if (url.username || url.password) {
    throw new ToolError("Web addresses with a user name or password (user:password@...) are not fetched.", "URL with a password");
  }
  if (url.port && BAD_PORTS.has(Number(url.port))) {
    throw new ToolError("Port " + url.port + " belongs to another kind of server (not web pages), so fetch_url does not connect to it.", "Port " + url.port + " not allowed");
  }
  if (url.port === "0") throw new ToolError("Port 0 is not a port a web site can use.", "Port 0 not allowed");
  const host = bareHost(url.hostname);
  if (!host) throw new ToolError("That web address has no host name: " + clip(s, 200), "Invalid URL");
  let name = host.toLowerCase();
  while (name.endsWith(".")) name = name.slice(0, -1);
  if (allowPrivate !== true && (name === "localhost" || name.endsWith(".localhost"))) throw refused(url.hostname);
  if (platform === "darwin" && allowPrivate !== true && isLocalName(name)) throw refused(url.hostname);
  if (net.isIP(host) && refusedAddress(host, allowFn(allowPrivate), own)) throw refused(url.hostname);
  return { url };
}

// ---------- HTML to text ----------

// Named character references: the HTML 4 set (Latin-1, Greek, symbols, punctuation) and a
// few common HTML 5 additions. Other names are left as written.
const ENTITIES = Object.create(null);
function addRun(names, first) {
  names.split(" ").forEach((name, k) => { if (name !== "-") ENTITIES[name] = first + k; });
}
function addPairs(list) {
  const p = list.split(" ");
  for (let k = 0; k < p.length; k += 2) ENTITIES[p[k]] = Number(p[k + 1]);
}
const LATIN1_NAMES = "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg " +
  "plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute " +
  "Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve " +
  "Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc " +
  "atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute " +
  "ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";
addRun(LATIN1_NAMES, 160);
addRun("Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho - Sigma " +
  "Tau Upsilon Phi Chi Psi Omega", 913);
addRun("alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigmaf " +
  "sigma tau upsilon phi chi psi omega", 945);
addPairs("quot 34 amp 38 apos 39 lt 60 gt 62 QUOT 34 AMP 38 LT 60 GT 62 COPY 169 REG 174 " +
  "OElig 338 oelig 339 Scaron 352 scaron 353 Yuml 376 fnof 402 circ 710 tilde 732 thetasym 977 upsih 978 " +
  "piv 982 ensp 8194 emsp 8195 thinsp 8201 zwnj 8204 zwj 8205 lrm 8206 rlm 8207 ndash 8211 mdash 8212 " +
  "lsquo 8216 rsquo 8217 sbquo 8218 ldquo 8220 rdquo 8221 bdquo 8222 dagger 8224 Dagger 8225 bull 8226 " +
  "hellip 8230 permil 8240 prime 8242 Prime 8243 lsaquo 8249 rsaquo 8250 oline 8254 frasl 8260 euro 8364 " +
  "image 8465 weierp 8472 real 8476 trade 8482 alefsym 8501 larr 8592 uarr 8593 rarr 8594 darr 8595 " +
  "harr 8596 crarr 8629 lArr 8656 uArr 8657 rArr 8658 dArr 8659 hArr 8660 forall 8704 part 8706 exist 8707 " +
  "empty 8709 nabla 8711 isin 8712 notin 8713 ni 8715 prod 8719 sum 8721 minus 8722 lowast 8727 radic 8730 " +
  "prop 8733 infin 8734 ang 8736 and 8743 or 8744 cap 8745 cup 8746 int 8747 there4 8756 sim 8764 " +
  "cong 8773 asymp 8776 ne 8800 equiv 8801 le 8804 ge 8805 sub 8834 sup 8835 nsub 8836 sube 8838 " +
  "supe 8839 oplus 8853 otimes 8855 perp 8869 sdot 8901 lceil 8968 rceil 8969 lfloor 8970 rfloor 8971 " +
  "lang 10216 rang 10217 loz 9674 spades 9824 clubs 9827 hearts 9829 diams 9830 " +
  "Tab 9 NewLine 10 excl 33 num 35 dollar 36 percnt 37 lpar 40 rpar 41 ast 42 plus 43 comma 44 period 46 " +
  "sol 47 colon 58 semi 59 equals 61 quest 63 commat 64 lsqb 91 lbrack 91 bsol 92 rsqb 93 rbrack 93 " +
  "Hat 94 lowbar 95 grave 96 lcub 123 lbrace 123 verbar 124 vert 124 rcub 125 rbrace 125 hyphen 8208 " +
  "dash 8208 ZeroWidthSpace 8203 check 10003 cross 10007 star 9734 starf 9733 half 189");
// Names that browsers also accept without the closing ';' (the Latin-1 ones and a few more).
const LEGACY = new Set(LATIN1_NAMES.split(" ").concat(["amp", "lt", "gt", "quot", "AMP", "LT", "GT", "QUOT", "COPY", "REG"]));
// &#128; to &#159; mean the windows-1252 characters, as in browsers (0 = unchanged).
const C1 = [0x20ac, 0, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0,
  0x017d, 0, 0, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0,
  0x017e, 0x0178];

function codePointText(cp) {
  if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "\uFFFD";
  if (cp >= 0x80 && cp <= 0x9f) return C1[cp - 0x80] ? String.fromCharCode(C1[cp - 0x80]) : "";
  // Control characters go, as they do when the page has them as bytes (CONTROL_CHARS). A
  // CR written as a reference shows as a space in browsers (only a CR byte is a line end).
  if (cp === 13) return " ";
  if (cp < 32 ? cp !== 9 && cp !== 10 && cp !== 12 : cp === 127) return "";
  return String.fromCodePoint(cp);
}

const isWs = (c) => c === 32 || c === 10 || c === 9 || c === 12 || c === 13;
const isAlpha = (c) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90);
const isDigit = (c) => c >= 48 && c <= 57;

// Decodes character references in one pass. Without a ';' browsers still read the longest
// legacy name at the start ("&copy2026" is "(c)2026"), except in attribute values when a
// letter, digit or '=' follows ("?a=1&copy=2" is a query string, not a copyright sign).
function decodeEntities(s, inAttr) {
  let amp = s.indexOf("&");
  if (amp === -1) return s;
  const n = s.length;
  const out = [];
  let last = 0;
  while (amp !== -1) {
    let i = amp + 1;
    let rep = null;
    if (s.charCodeAt(i) === 35) { // &#
      i++;
      const hex = (s.charCodeAt(i) | 32) === 120;
      if (hex) i++;
      const digits = i;
      let cp = 0;
      while (i < n) {
        const c = s.charCodeAt(i);
        let d;
        if (isDigit(c)) d = c - 48;
        else if (hex && (c | 32) >= 97 && (c | 32) <= 102) d = (c | 32) - 87;
        else break;
        if (cp <= 0x10ffff) cp = cp * (hex ? 16 : 10) + d;
        i++;
      }
      if (i > digits) {
        if (s.charCodeAt(i) === 59) i++;
        rep = codePointText(cp);
      }
    } else {
      const start = i;
      while (i < n && i - start < 32) {
        const c = s.charCodeAt(i);
        if (!isAlpha(c) && !isDigit(c)) break;
        i++;
      }
      if (i > start) {
        const name = s.slice(start, i);
        if (s.charCodeAt(i) === 59 && ENTITIES[name] !== undefined) {
          rep = String.fromCharCode(ENTITIES[name]);
          i++;
        } else {
          for (let k = Math.min(name.length, 6); k >= 2; k--) { // legacy names have 2 to 6 letters
            const prefix = name.slice(0, k);
            if (!LEGACY.has(prefix)) continue;
            if (!inAttr || (k === name.length && s.charCodeAt(i) !== 61)) {
              rep = String.fromCharCode(ENTITIES[prefix]);
              i = start + k;
            }
            break;
          }
        }
      }
    }
    if (rep !== null) {
      out.push(s.slice(last, amp), rep);
      last = i;
      amp = s.indexOf("&", i);
    } else {
      amp = s.indexOf("&", amp + 1);
    }
  }
  out.push(s.slice(last));
  return out.join("");
}

// The end of a tag name that starts at i.
function nameEnd(s, i) {
  const n = s.length;
  while (i < n) {
    const c = s.charCodeAt(i);
    if (isWs(c) || c === 47 || c === 62) break;
    i++;
  }
  return i;
}

// Reads a tag's attributes from i through its '>' and returns the index after the '>', or
// -1 when the input ends inside the tag (browsers then drop the tag). A '>' inside a quoted
// value does not end the tag. The values of the names in the set `want` go into attrs; the
// first of two equal names wins, as in browsers.
function scanTag(s, i, want, attrs) {
  const n = s.length;
  while (i < n) {
    let c = s.charCodeAt(i);
    if (c === 62) return i + 1;
    if (isWs(c) || c === 47) { i++; continue; }
    const ns = i++;
    while (i < n) {
      c = s.charCodeAt(i);
      if (isWs(c) || c === 47 || c === 62 || c === 61) break;
      i++;
    }
    const name = want ? s.slice(ns, i).toLowerCase() : "";
    while (i < n && isWs(s.charCodeAt(i))) i++;
    if (s.charCodeAt(i) !== 61) {
      if (want && want.has(name) && attrs[name] === undefined) attrs[name] = "";
      continue;
    }
    i++;
    while (i < n && isWs(s.charCodeAt(i))) i++;
    c = s.charCodeAt(i);
    let vs;
    let ve;
    if (c === 34 || c === 39) {
      vs = i + 1;
      ve = s.indexOf(c === 34 ? "\"" : "'", vs);
      if (ve === -1) return -1;
      i = ve + 1;
    } else {
      vs = i;
      while (i < n) {
        c = s.charCodeAt(i);
        if (isWs(c) || c === 62) break;
        i++;
      }
      ve = i;
    }
    if (want && want.has(name) && attrs[name] === undefined) attrs[name] = decodeEntities(s.slice(vs, ve), true);
  }
  return -1;
}

// Where the comment that starts at lt ("<!--") ends, as browsers read it: after "-->" or
// "--!>", and at once for the empty comments "<!-->" and "<!--->". s.length when it is never
// closed. Each search starts after the last, so this stays linear.
function commentEnd(s, lt) {
  const c = s.charCodeAt(lt + 4);
  if (c === 62) return lt + 5;
  if (c === 45 && s.charCodeAt(lt + 5) === 62) return lt + 6;
  let e = s.indexOf("--", lt + 4);
  while (e !== -1) {
    const d = s.charCodeAt(e + 2);
    if (d === 62) return e + 3;
    if (d === 33 && s.charCodeAt(e + 3) === 62) return e + 4;
    e = s.indexOf("--", e + 1);
  }
  return s.length;
}

// Where the end tag </name> of a raw-text element (script, style, title, ...) starts, or -1.
// name is lower case; the match ignores case and needs a space, '/' or '>' after the name.
function findEndTag(s, from, name) {
  const len = name.length;
  let i = from;
  for (;;) {
    const j = s.indexOf("</", i);
    if (j === -1) return -1;
    let k = 0;
    while (k < len && (s.charCodeAt(j + 2 + k) | 32) === name.charCodeAt(k)) k++;
    if (k === len) {
      const c = s.charCodeAt(j + 2 + len);
      if (isWs(c) || c === 47 || c === 62 || Number.isNaN(c)) return j;
    }
    i = j + 2;
  }
}

// Elements whose contents are not markup: dropped, except title (kept as the title) and
// textarea (kept as text).
const RAW_TEXT = new Set(["script", "style", "xmp", "iframe", "noembed", "noframes", "noscript", "title",
  "textarea", "plaintext"]);
// Elements whose contents are parsed but not shown.
const DROP = new Set(["template", "svg", "math", "object"]);
// These start tags end an unclosed <svg> or <math>, as in browsers.
const BREAKOUT = new Set(("b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr " +
  "i img li listing menu meta nobr ol p pre ruby s small span strong strike sub sup table tt u ul var").split(" "));
// Elements that start and end a line, and those that start and end a paragraph.
const BLOCK = new Set(("address article aside body caption center details dialog dir div dd dt fieldset " +
  "figcaption footer form header hgroup html legend main nav search section summary").split(" "));
const PARA = new Set(["p", "dl", "figure", "hr"]);
// The attributes read from each element.
const WANT = new Map([
  ["a", new Set(["href", "title", "aria-label"])],
  ["img", new Set(["alt"])],
  ["base", new Set(["href"])],
  ["ol", new Set(["start"])],
  ["pre", new Set(["class"])],
  ["code", new Set(["class"])],
]);
const NO_ATTRS = Object.create(null);

const CONTROL_CHARS = /[\x00-\x08\x0b\x0e-\x1f\x7f]+/g;
const WS_RUN = /[ \t\n\f\r\u00A0]+/g; // no-break spaces too: for the model they are spaces
const collapse = (s) => s.replace(WS_RUN, " ").trim();

// How many characters of base address htmlToText may parse while resolving links (about
// 0.1 s of work): more than any real page needs (the text limit comes first: 3,000,000
// characters of output is at most a few hundred thousand links with ordinary addresses),
// and a bound for a page built to be slow.
const RESOLVE_BUDGET = 40e6;

function langOf(cls) {
  const m = cls ? /(?:^|\s)(?:language|lang)-([\w+#.-]{1,20})/.exec(cls.slice(0, 200)) : null;
  return m ? m[1] : "";
}

// html: the page as a string; baseUrl: its address, for resolving relative links.
// Returns { title, text, cut }: text is light Markdown, cut is true when it reached
// WEB_LIMITS.textChars. One linear pass with no backtracking regular expressions, so
// hostile input (unclosed tags, comments or quotes, deep nesting) costs no more than a
// normal page of the same size.
function htmlToText(html, baseUrl) {
  let s = html === undefined || html === null ? "" : String(html);
  // As in the HTML input stream: CR LF and lone CR become LF; control characters go.
  if (s.indexOf("\r") !== -1) s = s.replace(/\r\n?/g, "\n");
  s = s.replace(CONTROL_CHARS, "");
  const n = s.length;
  // Relative links are resolved against the page address or its <base>. new URL(href, base)
  // parses the base again for every link, so linkBase is that address as a string without
  // its query and fragment: a long query string then costs nothing per link. Only a link
  // with nothing after it but a fragment keeps the query: "#..." (not a link here), and
  // "https:" or "https:#..." (fullBase).
  let linkBase = null;
  let fullBase = null;
  const withoutQuery = (u) => { const q = u.href.search(/[?#]/); return q === -1 ? u.href : u.href.slice(0, q); };
  const setBase = (u) => { linkBase = u ? withoutQuery(u) : null; fullBase = u ? u.href : null; };
  let resolveBudget = RESOLVE_BUDGET;
  try { setBase(baseUrl ? new URL(String(baseUrl)) : null); } catch (e) { setBase(null); }
  let baseSeen = false;

  const parts = [];
  let outLen = 0;
  let full = false;
  let brk = 0;          // pending break before the next text: 1 = new line, 2 = blank line
  let brkQ = 0;         // blockquote depth that the blank line belongs to
  let space = false;    // pending space before the next word
  let lineStart = true;
  let quote = 0;
  const lists = [];     // open ul/ol: { ordered, n }
  let marker = null;    // "- " or "3. " waiting for the list item's first text
  let heading = 0;
  let sup = false;
  let code = 0;
  let codeOpen = false; // the opening backtick has been written
  let pre = 0;
  let preParts = null;
  let preLang = "";
  const tables = [];    // cells seen in the current row of each open table
  let seps = 0;         // cell separators waiting for the next text
  let link = null;      // the open <a>: its text is collected here
  let skipName = null;  // inside a dropped element
  let skipDepth = 0;
  let title = null;

  const push = (t) => {
    parts.push(t);
    outLen += t.length;
    if (outLen > WEB_LIMITS.textChars) full = true;
  };
  const quotePrefix = (q) => (q > 0 ? "> ".repeat(Math.min(q, 5)) : "");

  function want(level) {
    if (link) { space = true; return; }
    if (pre) return;
    if (!brk || quote < brkQ) brkQ = quote;
    if (level > brk) brk = level;
  }

  function lineBreak() {
    if (pre) { preParts.push("\n"); return; }
    if (link) { space = true; return; }
    if (!brk) brkQ = quote;
    brk = Math.min(brk + 1, 2);
  }

  // Line prefix: quote marks, list indent and list marker.
  function linePrefix() {
    const depth = Math.min(lists.length, 10);
    let p = quotePrefix(quote);
    if (marker) {
      p += "  ".repeat(Math.max(depth - 1, 0)) + marker;
      marker = null;
    } else {
      p += "  ".repeat(depth);
    }
    return p;
  }

  function flushBreak() {
    if (!brk) return;
    if (outLen) push(brk === 2 ? "\n" + quotePrefix(Math.min(brkQ, quote)).trimEnd() + "\n" : "\n");
    brk = 0;
    lineStart = true;
  }

  // Writes inline text that has no space at either end.
  function put(t) {
    if (code && !codeOpen) { t = "`" + t; codeOpen = true; }
    if (sup) { t = "^" + t; sup = false; }
    if (link) {
      if (link.len && space) t = " " + t;
      space = false;
      link.parts.push(t);
      link.len += t.length;
      if (link.len > WEB_LIMITS.linkTextChars) spillLink();
      return;
    }
    flushBreak();
    if (lineStart) {
      let p = linePrefix();
      if (heading) { p += "#".repeat(heading) + " "; heading = 0; }
      if (seps) { p += "| ".repeat(Math.min(seps, 50)); seps = 0; }
      push(p + t);
      lineStart = false;
    } else if (seps) {
      push(" |" + " |".repeat(Math.min(seps, 50) - 1) + " " + t);
      seps = 0;
    } else {
      push(space ? " " + t : t);
    }
    space = false;
  }

  // Writes text that ends with no separator, such as a closing backtick.
  function glue(t) {
    if (link) { link.parts.push(t); link.len += t.length; } else push(t);
  }

  function text(t) {
    if (skipName || !t) return;
    if (t.indexOf("&") !== -1) t = decodeEntities(t, false);
    if (pre) { preParts.push(t.indexOf("\u00A0") === -1 ? t : t.replace(/\u00A0/g, " ")); return; }
    if (t.indexOf("\u00AD") !== -1) t = t.replace(/\u00AD/g, ""); // soft hyphens only split words
    t = t.replace(WS_RUN, " ");
    if (t.charCodeAt(0) === 32) { space = true; t = t.slice(1); }
    if (!t) return;
    let tail = false;
    if (t.charCodeAt(t.length - 1) === 32) { tail = true; t = t.slice(0, -1); }
    put(t);
    if (tail) space = true;
  }

  // The href of an <a> that may be a link, or null when it is plainly not one: no href, a
  // fragment on the same page, javascript:/vbscript:/data:, or a relative address with no
  // base to resolve it against. Cheap: the URL itself is parsed only when the link has
  // text to show (linkTarget, from closeLink), so links with no text cost nothing.
  function linkHref(raw) {
    if (raw === undefined) return null;
    const h = raw.trim();
    if (!h || h[0] === "#") return null;
    const bare = h.replace(/[\t\n\r]/g, "");
    if (/^(?:javascript|vbscript|data):/i.test(bare)) return null;
    if (!linkBase && !/^[a-z][a-z0-9+.-]*:/i.test(bare)) return null;
    return h;
  }

  // A link target as written in the output, or null when the link should become plain
  // text: an unusable URL, javascript:/data: after parsing, or one longer than linkUrlChars.
  // Each one parses linkBase again; once that has cost RESOLVE_BUDGET characters (a page
  // address thousands of characters long and a page of nothing but links), links stay text.
  function linkTarget(h) {
    const against = linkBase && /^[a-z][a-z0-9+.-]*:(?:#|$)/i.test(h.replace(/[\t\n\r]/g, "")) ? fullBase : linkBase;
    if (against) {
      resolveBudget -= against.length + h.length;
      if (resolveBudget < 0) return null;
    }
    let u;
    try { u = against ? new URL(h, against) : new URL(h); } catch (e) { return null; }
    if (u.protocol === "javascript:" || u.protocol === "vbscript:" || u.protocol === "data:") return null;
    if (u.href.length > WEB_LIMITS.linkUrlChars) return null;
    return u.href.replace(/[()]/g, (c) => (c === "(" ? "%28" : "%29"));
  }

  function openLink(href, label) {
    link = { href, label, parts: [], len: 0, brk, brkQ, space };
    brk = 0;
    space = false;
  }

  function closeLink() {
    if (!link) return;
    const l = link;
    link = null;
    const trailing = space;
    brk = l.brk;
    brkQ = l.brkQ;
    space = l.space;
    const own = l.parts.join("");
    const t = own || l.label;
    if (t) {
      // Not a usable link after all: its own text stays (the label only named the link).
      const target = linkTarget(l.href);
      if (target) put("[" + t + "](" + target + ")");
      else if (own) put(own);
    }
    if (trailing) space = true;
  }

  // Very long link text means an <a> that was never closed: keep what it holds as text.
  function spillLink() {
    const l = link;
    link = null;
    brk = l.brk;
    brkQ = l.brkQ;
    space = l.space;
    put(l.parts.join(""));
  }

  function startPre(a) {
    if (pre) { pre++; return; }
    closeLink();
    want(2);
    pre = 1;
    preParts = [];
    preLang = langOf(a.class);
  }

  function endPre() {
    if (!pre || --pre) return;
    let body = preParts.join("");
    preParts = null;
    if (body.charCodeAt(0) === 10) body = body.slice(1); // browsers ignore a newline right after <pre>
    body = body.trimEnd();
    if (body.trim()) {
      let fence = "```";
      if (body.includes(fence)) {
        let run = 0;
        let longest = 0;
        for (let k = 0; k < body.length; k++) {
          if (body.charCodeAt(k) === 96) { if (++run > longest) longest = run; } else run = 0;
        }
        fence = "`".repeat(longest + 1);
      }
      flushBreak();
      if (!lineStart) push("\n");
      const p = linePrefix();
      const cont = quotePrefix(quote) + "  ".repeat(Math.min(lists.length, 10));
      const block = fence + preLang + "\n" + body + "\n" + fence;
      push(p + (cont ? block.split("\n").join("\n" + cont) : block));
      lineStart = false;
      space = false;
      heading = 0;
      seps = 0;
    }
    want(2);
  }

  function startTag(name, a) {
    const h = name.length === 2 && name.charCodeAt(0) === 104 ? name.charCodeAt(1) - 48 : 0;
    if (h >= 1 && h <= 6) {
      want(2);
      if (!link) heading = h;
      return;
    }
    switch (name) {
      case "br": lineBreak(); return;
      case "p": case "dl": case "figure": case "hr": want(2); return;
      case "ul": case "ol": case "menu": {
        want(lists.length ? 1 : 2);
        let first = 1;
        if (name === "ol" && a.start !== undefined) {
          const v = parseInt(a.start, 10);
          if (Number.isFinite(v)) first = Math.max(-1e9, Math.min(1e9, v));
        }
        lists.push({ ordered: name === "ol", n: first });
        return;
      }
      case "li": {
        want(1);
        if (link) return;
        const l = lists[lists.length - 1];
        marker = l && l.ordered ? l.n++ + ". " : "- ";
        return;
      }
      case "blockquote": want(2); quote++; return;
      case "pre": case "listing": startPre(a); return;
      case "code":
        if (pre) { if (!preLang) preLang = langOf(a.class); } else code++;
        return;
      case "table": want(2); tables.push(0); seps = 0; return;
      case "tr":
        want(1);
        if (tables.length) tables[tables.length - 1] = 0;
        seps = 0;
        return;
      case "td": case "th": {
        const k = tables.length - 1;
        if (k >= 0) {
          if (tables[k] > 0 && !link) seps++;
          tables[k]++;
        } else {
          space = true;
        }
        return;
      }
      case "a": {
        closeLink(); // a new link ends one that is still open, as in browsers
        if (pre) return;
        const href = linkHref(a.href);
        if (href) openLink(href, headOf(collapse(a["aria-label"] || a.title || ""), 200));
        return;
      }
      case "img": {
        if (pre || !a.alt) return;
        const alt = headOf(collapse(a.alt), 200);
        if (alt) put("[image: " + alt + "]");
        return;
      }
      case "base":
        if (!baseSeen && a.href) {
          baseSeen = true;
          try {
            const b = fullBase ? new URL(a.href.trim(), fullBase) : new URL(a.href.trim());
            if (b.protocol === "http:" || b.protocol === "https:") setBase(b);
          } catch (e) { /* keep the page address */ }
        }
        return;
      case "sup": if (!pre) sup = true; return;
      case "option": space = true; return;
      default:
        if (BLOCK.has(name)) want(1);
    }
  }

  function endTag(name) {
    const h = name.length === 2 && name.charCodeAt(0) === 104 ? name.charCodeAt(1) - 48 : 0;
    if (h >= 1 && h <= 6) { want(2); heading = 0; return; }
    switch (name) {
      case "br": lineBreak(); return; // browsers read </br> as <br>
      case "p": case "dl": case "figure": want(2); return;
      case "ul": case "ol": case "menu":
        if (lists.length) lists.pop();
        marker = null;
        want(lists.length ? 1 : 2);
        return;
      case "li": want(1); marker = null; return;
      case "blockquote": want(2); if (quote) quote--; return;
      case "pre": case "listing": endPre(); return;
      case "code":
        if (!pre && code && --code === 0) {
          if (codeOpen) glue("`");
          codeOpen = false;
        }
        return;
      case "table": tables.pop(); seps = 0; want(2); return;
      case "tr": want(1); seps = 0; return;
      case "td": case "th": space = true; return;
      case "a": closeLink(); return;
      case "sup": sup = false; return;
      case "option": space = true; return;
      default:
        if (BLOCK.has(name)) want(1);
    }
  }

  // Handles one start tag; returns where to go on (after a raw-text element's contents).
  function onStartTag(name, a, self, at) {
    if (RAW_TEXT.has(name)) {
      if (name === "plaintext") { text(s.slice(at)); return n; }
      const end = findEndTag(s, at, name);
      const stop = end === -1 ? n : end;
      if (!skipName) {
        if (name === "title") {
          if (title === null) title = headOf(collapse(decodeEntities(s.slice(at, stop), false)), WEB_LIMITS.titleChars);
        } else if (name === "textarea") {
          text(s.slice(at, stop));
        }
      }
      if (end === -1) return n;
      const gt = s.indexOf(">", end + 2);
      return gt === -1 ? n : gt + 1;
    }
    if (skipName) {
      if (name === skipName) {
        if (!self) skipDepth++;
        return at;
      }
      if ((skipName !== "svg" && skipName !== "math") || !BREAKOUT.has(name)) return at;
      skipName = null;
      skipDepth = 0;
    }
    if (DROP.has(name)) {
      if (!self) { skipName = name; skipDepth = 1; }
      return at;
    }
    startTag(name, a);
    return at;
  }

  function onEndTag(name) {
    if (skipName) {
      if (name === skipName && --skipDepth === 0) skipName = null;
      return;
    }
    endTag(name);
  }

  let i = 0;
  let textStart = 0;
  const flushText = (end) => { if (end > textStart) text(s.slice(textStart, end)); };
  while (i < n && !full) {
    const lt = s.indexOf("<", i);
    if (lt === -1) break;
    const c = s.charCodeAt(lt + 1);
    let next = -2; // where the markup ends; -2: this '<' is text
    if (c === 33) { // <! comment, doctype or CDATA
      if (s.startsWith("<!--", lt)) {
        next = commentEnd(s, lt);
      } else {
        const e = s.indexOf(">", lt + 2);
        next = e === -1 ? n : e + 1;
      }
      flushText(lt);
    } else if (c === 63) { // <? is a bogus comment up to '>'
      const e = s.indexOf(">", lt + 2);
      next = e === -1 ? n : e + 1;
      flushText(lt);
    } else if (c === 47) { // </
      const c2 = s.charCodeAt(lt + 2);
      if (isAlpha(c2)) {
        const ne = nameEnd(s, lt + 2);
        const name = s.slice(lt + 2, ne).toLowerCase();
        const e = scanTag(s, ne, null, null);
        flushText(lt);
        if (e === -1) { next = n; } else { onEndTag(name); next = e; }
      } else if (c2 === 62) {
        flushText(lt);
        next = lt + 3; // "</>" is dropped
      } else if (!Number.isNaN(c2)) {
        const e = s.indexOf(">", lt + 2);
        flushText(lt);
        next = e === -1 ? n : e + 1;
      }
    } else if (isAlpha(c)) {
      const ne = nameEnd(s, lt + 1);
      const name = s.slice(lt + 1, ne).toLowerCase();
      const wanted = WANT.get(name) || null;
      const attrs = wanted ? Object.create(null) : NO_ATTRS;
      const e = scanTag(s, ne, wanted, attrs);
      flushText(lt);
      if (e === -1) next = n; // the input ends inside the tag: browsers drop it
      else next = onStartTag(name, attrs, s.charCodeAt(e - 2) === 47, e);
    }
    if (next === -2) { i = lt + 1; continue; }
    i = textStart = next;
  }
  if (!full) flushText(n);
  // Close what the page left open.
  if (codeOpen) glue("`");
  closeLink();
  if (pre) { pre = 1; endPre(); }
  let out = parts.join("").trim();
  if (out.length > WEB_LIMITS.textChars) {
    let end = WEB_LIMITS.textChars;
    if (isHigh(out.charCodeAt(end - 1))) end--;
    out = out.slice(0, end);
  }
  return { title: (title || "").toWellFormed(), text: out.toWellFormed(), cut: full };
}

// ---------- content types and character sets ----------

const TEXT_TYPES = new Set(["application/xml", "application/javascript", "application/x-javascript",
  "application/ecmascript", "application/x-yaml", "application/yaml", "application/x-ndjson",
  "application/ndjson", "application/toml", "application/x-sh", "application/sql", "application/x-tex"]);
const ARCHIVE_TYPES = new Set(["application/zip", "application/gzip", "application/x-gzip", "application/x-tar",
  "application/x-7z-compressed", "application/vnd.rar", "application/x-rar-compressed", "application/x-bzip2",
  "application/x-xz", "application/zstd", "application/java-archive", "application/vnd.android.package-archive",
  "application/x-apple-diskimage", "application/x-iso9660-image"]);
const BINARY_TYPES = new Set(["application/octet-stream", "application/x-msdownload", "application/x-executable",
  "application/wasm", "application/x-shockwave-flash", "application/x-sqlite3", "application/x-protobuf",
  "application/x-hdf5", "application/msword", "application/rtf"]);

// What a Content-Type (without parameters) is: html, json, text, pdf, binary, or unknown
// (no type or one not listed here: the body decides, see sniff).
function kindOfType(mime) {
  if (!mime) return "unknown";
  if (mime === "text/html" || mime === "application/xhtml+xml") return "html";
  if (mime === "application/pdf" || mime === "application/x-pdf") return "pdf";
  const slash = mime.indexOf("/");
  const top = mime.slice(0, slash);
  const sub = mime.slice(slash + 1);
  if ((top === "application" || top === "text") && (sub === "json" || sub.endsWith("+json"))) return "json";
  if (top === "text" || TEXT_TYPES.has(mime) || (top === "application" && sub.endsWith("+xml"))) return "text";
  if (["image", "audio", "video", "font", "model"].includes(top)) return "binary";
  if (ARCHIVE_TYPES.has(mime) || BINARY_TYPES.has(mime) || sub.endsWith("+zip") ||
      /^vnd\.(?:ms-|openxmlformats|oasis\.opendocument)/.test(sub)) return "binary";
  return "unknown";
}

function binaryWords(mime) {
  const top = mime.slice(0, mime.indexOf("/"));
  if (top === "image") return "an image";
  if (top === "audio") return "an audio file";
  if (top === "video") return "a video";
  if (top === "font") return "a font";
  if (ARCHIVE_TYPES.has(mime) || mime.endsWith("+zip")) return "an archive";
  if (/msword|ms-excel|ms-powerpoint|openxmlformats|opendocument/.test(mime)) return "an Office document";
  return "a binary file";
}

function fmtSize(n) {
  if (n < 1024) return n + " B";
  const units = ["KB", "MB", "GB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (v >= 100 || Number.isInteger(v) ? v.toFixed(0) : v.toFixed(1)) + " " + units[i];
}
const fmtNum = (n) => n.toLocaleString("en-US");

function notReadable(kind, mime, size) {
  if (kind === "pdf") {
    return new ToolError("this is a PDF (" + (size >= 0 ? fmtSize(size) : "size unknown") + ") and fetch_url reads only " +
      "web pages and text. For a paper, look for its HTML version, such as the article or abstract page.", "Not read: a PDF");
  }
  const type = mime || "no Content-Type";
  return new ToolError("this is " + binaryWords(mime) + " (" + type + (size >= 0 ? ", " + fmtSize(size) : "") +
    "), and fetch_url reads only web pages and text.", "Not read: " + clip(type, 60));
}

// The kind of a body sent with no usable Content-Type: binary when its first 8 KB hold a
// NUL byte, HTML when it starts (after a byte order mark and white space) with
// "<!doctype html" or "<html", otherwise text. A PDF is named as one, so that the model
// gets the hint about papers.
function sniff(buf) {
  if (buf.subarray(0, 5).toString("latin1") === "%PDF-") return "pdf";
  const bom = bomOf(buf);
  let head;
  if (bom) {
    // A byte order mark means text (UTF-16 is full of NUL bytes): look at the decoded start.
    head = new TextDecoder(bom.enc).decode(buf.subarray(bom.skip, bom.skip + 8192));
  } else {
    const n = Math.min(buf.length, 8192);
    for (let i = 0; i < n; i++) if (buf[i] === 0) return "binary";
    head = buf.subarray(0, n).toString("latin1");
  }
  let i = 0;
  while (i < head.length && isWs(head.charCodeAt(i))) i++;
  const start = head.slice(i, i + 14).toLowerCase();
  return start.startsWith("<!doctype html") || start.startsWith("<html") ? "html" : "text";
}

function bomOf(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { enc: "utf-8", skip: 3 };
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { enc: "utf-16le", skip: 2 };
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return { enc: "utf-16be", skip: 2 };
  return null;
}

// The charset parameter of a Content-Type or of a <meta http-equiv> content value.
function charsetParam(v) {
  const m = v ? /charset\s*=\s*["']?([^"'\s;,]+)/i.exec(v) : null;
  return m ? m[1] : null;
}

const META_WANT = new Set(["charset", "http-equiv", "content"]);

// A <meta charset> or <meta http-equiv="content-type"> in the first 4 KB of an HTML page.
function metaCharset(buf) {
  const s = buf.subarray(0, 4096).toString("latin1");
  const n = s.length;
  let i = 0;
  while (i < n) {
    const lt = s.indexOf("<", i);
    if (lt === -1) return null;
    if (s.startsWith("<!--", lt)) {
      // As in the WHATWG prescan: the "-->" may reuse the dashes of "<!--".
      const e = s.indexOf("-->", lt + 2);
      if (e === -1) return null;
      i = e + 3;
      continue;
    }
    const after = s.charCodeAt(lt + 5);
    if (s.slice(lt + 1, lt + 5).toLowerCase() === "meta" && (isWs(after) || after === 47)) {
      const a = Object.create(null);
      const e = scanTag(s, lt + 5, META_WANT, a);
      if (a.charset && a.charset.trim()) return a.charset.trim();
      if (a["http-equiv"] && a["http-equiv"].trim().toLowerCase() === "content-type") {
        const cs = charsetParam(a.content);
        if (cs) return cs;
      }
      if (e === -1) return null;
      i = e;
      continue;
    }
    i = lt + 1;
  }
  return null;
}

function decoderFor(label) {
  try { return new TextDecoder(label.trim().toLowerCase()); } catch (e) { return null; } // unknown label
}

// The body as text. The charset comes from, in order: a byte order mark (browsers let it
// win over everything else), the Content-Type, a <meta> tag (HTML only), and otherwise
// UTF-8 if the bytes are valid UTF-8, else windows-1252. cut: the body was cut, so an
// incomplete character at the end is dropped instead of failing the UTF-8 test.
function decodeBody(buf, kind, headerCharset, cut) {
  const bom = bomOf(buf);
  if (bom) return new TextDecoder(bom.enc).decode(buf.subarray(bom.skip), { stream: cut });
  let dec = headerCharset ? decoderFor(headerCharset) : null;
  if (!dec && kind === "html") {
    const meta = metaCharset(buf);
    // A page cannot really declare UTF-16 from inside itself (WHATWG): that means UTF-8.
    if (meta) dec = /^utf-?16/i.test(meta.trim()) ? new TextDecoder("utf-8") : decoderFor(meta);
  }
  if (dec) return dec.decode(buf, { stream: cut });
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf, { stream: cut });
  } catch (e) {
    const w = decoderFor("windows-1252");
    return w ? w.decode(buf) : buf.toString("latin1");
  }
}

// Line ends as LF and no control characters, as for HTML.
function cleanText(t) {
  if (t.indexOf("\r") !== -1) t = t.replace(/\r\n?/g, "\n");
  return t.replace(CONTROL_CHARS, "");
}

// JSON re-indented with two spaces, like JSON.stringify(value, null, 2), but working on
// the text: numbers and escapes stay exactly as sent (JSON.parse would round large
// integers such as 64-bit IDs). null when it is not valid JSON, or is nested too deep or
// would grow too much to be worth it.
function prettyJson(t) {
  try { JSON.parse(t); } catch (e) { return null; }
  const n = t.length;
  const max = n * 4 + 65536;
  const out = [];
  let len = 0;
  let depth = 0;
  const add = (x) => { out.push(x); len += x.length; };
  const newline = () => add("\n" + "  ".repeat(depth));
  const jsonWs = (c) => c === 32 || c === 10 || c === 13 || c === 9;
  let i = 0;
  while (i < n) {
    const c = t.charCodeAt(i);
    if (c === 34) { // a string, copied through its closing quote
      let j = i + 1;
      while (j < n) {
        const d = t.charCodeAt(j);
        if (d === 92) j += 2;
        else if (d === 34) break;
        else j++;
      }
      add(t.slice(i, j + 1));
      i = j + 1;
    } else if (c === 123 || c === 91) { // { [
      let j = i + 1;
      while (j < n && jsonWs(t.charCodeAt(j))) j++;
      if (t.charCodeAt(j) === c + 2) { add(t[i] + t[j]); i = j + 1; continue; } // {} []
      if (++depth > 64) return null;
      add(t[i]);
      newline();
      i++;
    } else if (c === 125 || c === 93) { // } ]
      depth--;
      newline();
      add(t[i]);
      i++;
    } else if (c === 44) { // ,
      add(",");
      newline();
      i++;
    } else if (c === 58) { // :
      add(": ");
      i++;
    } else if (jsonWs(c)) {
      i++;
    } else { // a number, true, false or null
      let j = i + 1;
      while (j < n) {
        const d = t.charCodeAt(j);
        if (jsonWs(d) || d === 44 || d === 58 || d === 93 || d === 125) break;
        j++;
      }
      add(t.slice(i, j));
      i = j;
    }
    if (len > max) return null;
  }
  return out.join("");
}

// ---------- the request ----------

const REQUEST_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) LocalLLMChat/1.0",
  Accept: "text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.9,*/*;q=0.5",
  "Accept-Language": "en-US,en;q=0.8",
  "Accept-Encoding": "gzip, deflate, br",
};
// What a Mac sends in place of the Windows token (the same shape; the frozen "10_15_7" is what every macOS version and chip reports).
const MAC_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) LocalLLMChat/1.0";
const requestHeaders = (platform) => Object.assign({}, REQUEST_HEADERS, platform === "darwin" ? { "User-Agent": MAC_USER_AGENT } : null);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

// Node gives a header value one character per byte (latin1), and the URL parser would
// encode each of those characters as UTF-8: an address sent as raw UTF-8 would be encoded
// twice ("/café" became "/caf%C3%83%C2%A9"). Browsers percent-encode each byte of a
// Location that is not ASCII instead (Chrome: EscapeNonASCII), which keeps UTF-8 as UTF-8
// and a byte of any other encoding as that byte.
function escapeHighBytes(v) {
  if (typeof v !== "string") return v;
  return v.replace(/[\x80-\xff]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

function abortError() {
  const e = new Error("aborted");
  e.name = "AbortError";
  e.code = "ABORT_ERR";
  return e;
}

// Settles with promise, or rejects as soon as signal aborts (dns.lookup cannot be stopped).
function abortable(promise, signal) {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (e) => { signal.removeEventListener("abort", onAbort); reject(e); });
  });
}

// Every address of host, as [{ address, family }].
function lookupAll(host, ctx) {
  const lookup = ctx.lookup || dns.lookup;
  const p = new Promise((resolve, reject) => {
    lookup(host, { all: true }, (err, list, family) => {
      if (err) { reject(err); return; }
      if (typeof list === "string") list = [{ address: list, family }]; // a lookup that ignores all:true
      resolve((Array.isArray(list) ? list : []).map((x) => {
        const address = String(x && typeof x === "object" ? x.address : x);
        return { address, family: net.isIP(address) };
      }));
    });
  });
  return abortable(p, ctx.signal);
}

// The addresses to connect to for url: all of them checked (rule 2 at the top).
async function checkedAddresses(url, ctx) {
  const host = bareHost(url.hostname);
  const family = net.isIP(host);
  const list = family ? [{ address: host, family }] : await lookupAll(host, ctx);
  if (!list.length) {
    const e = new Error("no addresses");
    e.code = "ENOTFOUND";
    throw e;
  }
  for (const a of list) {
    if (!a.family || refusedAddress(a.address, ctx.allow, ctx.own)) throw refused(url.hostname, ctx.platform === "darwin" && isFakeIp(a.address) ? bareIp(a.address) : "");
  }
  return list;
}

// A lookup function for http(s).request that answers with the checked addresses only, so
// the socket cannot go anywhere else. Node asks for one address, or for all of them when
// it tries IPv6 and IPv4 in turn (autoSelectFamily).
function pinnedLookup(list) {
  return (hostname, options, cb) => {
    if (typeof options === "function") { cb = options; options = {}; }
    const o = options || {};
    const want = o.family === 4 || o.family === 6 ? o.family : 0;
    const usable = want ? list.filter((a) => a.family === want) : list;
    if (!usable.length) {
      const e = new Error("no address of family " + want + " for " + hostname);
      e.code = "ENOTFOUND";
      process.nextTick(cb, e);
    } else if (o.all) {
      process.nextTick(cb, null, usable.map((a) => ({ address: a.address, family: a.family })));
    } else {
      process.nextTick(cb, null, usable[0].address, usable[0].family);
    }
  };
}

// The roots https trusts when this is not Node's own list. A Mac keeps the roots that a company proxy or a developer added
// in its Keychain, which Node does not read: the system roots are added to Node's own default list when this Node can list
// them (22.15 and later), and kept for the redirects of one fetch. null: Node's own list, as everywhere else and when anything
// goes wrong. (A list given to https.request replaces Node's default list instead of adding to it, so the default list itself
// is the base: it holds the bundled roots and the ones NODE_EXTRA_CA_CERTS names, as it does on every other platform.)
async function trustStore(ctx) {
  if (ctx.platform !== "darwin" || !ctx.tls || typeof ctx.tls.getCACertificates !== "function") return null;
  if (ctx.ca === undefined) {
    // (An empty list is not given on: an https.request with ca: [] trusts nothing at all, which no list from a failed read should cause.)
    try {
      const base = ctx.tls.getCACertificates("default");
      // The real tls: the system roots come from the worker (systemRoots), so the read never stops the
      // main process. A tls given by a test is asked directly.
      const system = ctx.tls === tls ? await systemRoots() : ctx.tls.getCACertificates("system");
      // (A Node started with the system store on already has those roots in its default list: each one is kept once.)
      const all = [...new Set(base.concat(system))];
      ctx.ca = all.length ? all : null;
    } catch (e) { ctx.ca = null; }
  }
  return ctx.ca;
}

// The Mac's system roots, read once per process in a worker thread. tls.getCACertificates("system")
// is synchronous and asks the Keychain about every root: on a managed Mac that has taken 6-7 seconds,
// which, on the main process, froze the app at the first https fetch of each run and used up most of
// the fetch's deadline. The app starts the read when it starts on a Mac (main.js calls warmSystemRoots),
// so it is usually done before the model asks for a page; a fetch that comes earlier waits for it
// without blocking anything. Any failure gives an empty list, which leaves Node's own roots in force.
// (Not started when this file is loaded: a process that ends soon after, a test's child Node say, would
// wait for the Keychain read to finish before it could exit.)
let systemRootsRead = null;
function systemRoots() {
  if (systemRootsRead) return systemRootsRead;
  systemRootsRead = new Promise((resolve) => {
    let worker;
    try {
      worker = new Worker(
        "const { parentPort } = require('worker_threads');" +
        "let list = [];" +
        "try { list = require('tls').getCACertificates('system'); } catch (e) { list = []; }" +
        "parentPort.postMessage(Array.isArray(list) ? list : []);",
        { eval: true });
    } catch (e) { resolve([]); return; }
    worker.unref(); // never what keeps the app (or a test) from ending
    worker.once("message", (list) => {
      resolve(Array.isArray(list) ? list.filter((pem) => typeof pem === "string") : []);
      worker.terminate().catch(() => {});
    });
    worker.once("error", () => resolve([]));
    worker.once("exit", () => resolve([]));
  });
  return systemRootsRead;
}

async function send(url, list, ctx) {
  const secure = url.protocol === "https:";
  const ca = secure ? await trustStore(ctx) : null;
  if (ctx.signal && ctx.signal.aborted) throw abortError();
  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).request(Object.assign({
      method: "GET",
      protocol: url.protocol,
      hostname: bareHost(url.hostname),
      port: url.port || (secure ? 443 : 80),
      path: url.pathname + url.search,
      headers: requestHeaders(ctx.platform),
      agent: false, // a fresh connection: no pooled socket, no proxy settings, nothing shared
      lookup: pinnedLookup(list),
      maxHeaderSize: WEB_LIMITS.headerBytes,
      // Stated, so that NODE_TLS_REJECT_UNAUTHORIZED=0 in the environment cannot turn the
      // certificate check off.
      rejectUnauthorized: true,
      signal: ctx.signal,
    }, ca ? { ca } : null));
    req.on("response", resolve);
    req.on("error", reject);
    // A "101 Switching Protocols" answer (a WebSocket, say) is not a page: without this
    // listener Node closes the socket and the request ends with neither a response nor
    // an error.
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      reject(new ToolError("the site answered " + res.statusCode + " " + clip(String(res.statusMessage || "Switching Protocols"), 60) +
        " (it wants another protocol, such as a WebSocket), not a web page.", "Not a web page (HTTP " + res.statusCode + ")"));
    });
    // Any other way the request can end without an answer.
    req.on("close", () => {
      const e = new Error("the connection closed before an answer came");
      e.code = "ECONNRESET";
      reject(e);
    });
    req.end();
  });
}

// The most codings one body may have. Real servers send one; each extra layer is another
// decompressor (memory, and a round trip to the thread pool for every chunk), so a long list
// is only good for tying the fetch up.
const MAX_CODINGS = 3;

// The codings of a Content-Encoding header, in the order they were applied.
function codingsOf(header) {
  const list = String(header || "").split(",").map((c) => c.trim().toLowerCase()).filter((c) => c && c !== "identity");
  for (const c of list) {
    if (!["gzip", "x-gzip", "deflate", "br"].includes(c)) {
      throw new ToolError("the page is compressed as \"" + clip(c, 40) + "\", which fetch_url cannot read.", "Unknown compression (" + clip(c, 30) + ")");
    }
  }
  if (list.length > MAX_CODINGS) {
    throw new ToolError("the page is compressed " + list.length + " times over (Content-Encoding), which fetch_url does not read.", "Compressed " + list.length + " times over");
  }
  return list;
}

// One decompression step. The zlib stream is made when the first bytes arrive, because
// "deflate" should be zlib-wrapped (RFC 9110) but some servers send raw deflate: a zlib
// header has compression method 8 and its first two bytes are a multiple of 31.
// maxOut: for a step whose output goes into another step, the most bytes it may pass on
// (onOverflow is called instead); 0 for the last step, whose output the collector counts.
function stage(coding, sink, onError, streams, maxOut, onOverflow) {
  let z = null;
  let head = null;
  let out = 0;
  const begin = (buf) => {
    if (coding === "br") z = zlib.createBrotliDecompress();
    else if (coding === "deflate") {
      z = (buf[0] & 0x0f) === 8 && ((buf[0] << 8) | buf[1]) % 31 === 0 ? zlib.createInflate() : zlib.createInflateRaw();
    } else z = zlib.createGunzip();
    streams.push(z);
    z.on("data", (d) => {
      out += d.length;
      if (maxOut && out > maxOut) onOverflow();
      else sink.write(d);
    });
    z.on("end", () => sink.end());
    z.on("error", onError);
    z.write(buf);
  };
  return {
    write(buf) {
      if (z) { z.write(buf); return; }
      head = head ? Buffer.concat([head, buf]) : buf;
      if (head.length >= 2) { const h = head; head = null; begin(h); }
    },
    end() {
      if (!z && head) begin(head);
      if (z) z.end(); else sink.end(); // no body at all
    },
  };
}

// Compressed input is handed to the decompressors in pieces of at least this size: a server
// that sends its body one byte at a time would otherwise cost one thread-pool round trip,
// and one queued buffer, per byte.
const FEED_BYTES = 64 << 10;

// Reads the body, decompressed, up to maxBytes. Resolves { buf, cut, early }: cut when the
// limit stopped the reading, early when the connection closed before the end (what came
// is kept).
function readBody(res, codings, ctx) {
  const maxBytes = ctx.maxBytes;
  return new Promise((resolve, reject) => {
    const streams = [];
    let out = null; // the decompressed body, in one buffer that grows (not one per chunk)
    let size = 0;
    let raw = 0;
    let cut = false;
    let early = false;
    let ended = false; // no more input: the body ended, hit the limit or lost its connection
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      ctx.signal.removeEventListener("abort", onAbort);
      for (const z of streams) z.destroy();
      res.destroy();
      if (err) reject(err);
      else resolve({ buf: out ? out.subarray(0, size) : Buffer.alloc(0), cut, early });
    };
    const onAbort = () => finish(abortError());
    const collector = {
      write(d) {
        if (done) return;
        let n = d.length;
        if (size + n > maxBytes) { n = maxBytes - size; cut = true; }
        if (n > 0) {
          if (!out || size + n > out.length) {
            const grown = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(size + n, out ? out.length * 2 : 65536)));
            if (out) out.copy(grown, 0, 0, size);
            out = grown;
          }
          d.copy(out, size, 0, n);
          size += n;
        }
        if (cut) finish(null);
      },
      end() { finish(null); },
    };
    const onDecodeError = (e) => {
      // Compressed data cut short by the limit or by the connection ends in a zlib error:
      // keep what came. Otherwise the data is damaged.
      if (cut || early) finish(null);
      else finish(new ToolError("the page could not be decompressed (" + ((e && e.code) || "bad data") + ").", "Could not decompress the page"));
    };
    // A step between two others may pass on maxBytes, as the network may: nested codings
    // must not turn a small body into an unbounded stream in the middle.
    const onOverflow = () => { cut = true; finish(null); };
    let sink = collector;
    codings.forEach((c, k) => { sink = stage(c, sink, onDecodeError, streams, k === 0 ? 0 : maxBytes, onOverflow); });
    const input = sink;
    // Compressed input waits here until FEED_BYTES have come (or the input ends).
    let held = null;
    let heldLen = 0;
    const feed = (c) => {
      if (!codings.length || (!heldLen && c.length >= FEED_BYTES)) { input.write(c); return; }
      let off = 0;
      while (off < c.length) {
        if (!held) { held = Buffer.allocUnsafe(FEED_BYTES); heldLen = 0; }
        const n = Math.min(FEED_BYTES - heldLen, c.length - off);
        c.copy(held, heldLen, off, off + n);
        heldLen += n;
        off += n;
        if (heldLen === FEED_BYTES) { const b = held; held = null; heldLen = 0; input.write(b); }
      }
    };
    const endInput = () => {
      ended = true;
      if (heldLen) { const b = held.subarray(0, heldLen); held = null; heldLen = 0; input.write(b); }
      input.end();
    };
    if (ctx.signal.aborted) { finish(abortError()); return; }
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    res.on("data", (c) => {
      if (done || ended) return;
      raw += c.length;
      feed(c);
      if (!done && raw > maxBytes) { // a compressed body this large is cut here too
        cut = true;
        endInput();
      }
    });
    res.on("end", () => { if (!done && !ended) endInput(); });
    res.on("error", (e) => {
      if (done || ended) return;
      if (raw > 0) { early = true; endInput(); } else finish(e);
    });
    res.on("close", () => {
      if (done || ended || res.complete) return;
      early = true;
      endInput();
    });
  });
}

// ---------- results ----------

const ok = (text, summary) => ({ ok: true, text, summary });
const fail = (text, summary) => ({ ok: false, text, summary });

function seconds(ms) {
  const s = Math.round(ms / 100) / 10;
  return s + (s === 1 ? " second" : " seconds");
}

// The part of text from start: at most pageChars, ending at a line end when one is close
// to the limit, and never between the two halves of a surrogate pair.
function pageOf(text, start) {
  const total = text.length;
  let a = start;
  if (a > 0 && a < total && isLow(text.charCodeAt(a)) && isHigh(text.charCodeAt(a - 1))) a--;
  let b = Math.min(total, a + WEB_LIMITS.pageChars);
  if (b < total) {
    const nl = text.lastIndexOf("\n", b - 1);
    if (nl >= b - WEB_LIMITS.cutWindow && nl + 1 > a) b = nl + 1;
    else if (isHigh(text.charCodeAt(b - 1))) b--;
  }
  return { a, b };
}

// Error results for failures that are not ToolErrors.
function failure(e, why, ctx) {
  const host = ctx.host || "the site";
  if (why === "timeout") return fail("Error: the request to " + host + " timed out after " + seconds(ctx.timeoutMs) + ".", "Timed out: " + clip(host, 60));
  if (why === "stopped") return fail("Error: stopped before the page was read.", "Stopped");
  if (e instanceof ToolError) return fail("Error: " + e.message, e.summary || clip(e.message, 100));
  const code = String((e && e.code) || "");
  const short = clip(host, 50);
  if (/^(?:ENOTFOUND|EAI_AGAIN|EAI_NONAME|EAI_NODATA|EAI_FAIL)$/.test(code)) {
    return fail("Error: Could not find the site " + host + "." + (code === "EAI_AGAIN"
      ? " The name lookup failed; the computer may be offline." : " Check the address."), "Could not find " + short);
  }
  if (/^(?:CERT_|UNABLE_TO_)/.test(code) || ["DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
    "ERR_TLS_CERT_ALTNAME_INVALID", "HOSTNAME_MISMATCH"].includes(code)) {
    return fail("Error: The site's security certificate is not valid (" + code + "), so it was not read.", "Certificate not valid: " + short);
  }
  if (code === "ECONNREFUSED") return fail("Error: " + host + " refused the connection.", "Connection refused: " + short);
  if (code === "ECONNRESET" || code === "EPIPE") return fail("Error: the connection to " + host + " was closed before the page arrived.", "Connection closed: " + short);
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "ENETDOWN") {
    return fail("Error: " + host + " cannot be reached from this computer (no network route); it may be offline.", "Unreachable: " + short);
  }
  if (code === "ETIMEDOUT") return fail("Error: the connection to " + host + " timed out.", "Timed out: " + short);
  if (code === "HPE_HEADER_OVERFLOW") {
    return fail("Error: " + host + " sent response headers over " + fmtSize(WEB_LIMITS.headerBytes) + ", so the page was not read.", "Headers too large: " + short);
  }
  if (code.startsWith("HPE_")) return fail("Error: " + host + " sent a response that is not valid HTTP (" + code + ").", "Bad response: " + short);
  if (code === "EPROTO" || code.startsWith("ERR_SSL_") || code.startsWith("ERR_TLS_")) {
    return fail("Error: a secure connection to " + host + " could not be made (" + code + ").", "Secure connection failed: " + short);
  }
  const msg = String((e && e.message) || e);
  return fail("Error: the fetch failed: " + msg + (code && !msg.includes(code) ? " (" + code + ")" : "") + ".", "Failed" + (code ? " (" + code + ")" : ""));
}

// The host as the approval knows it: lower case, and without a leading "www.", so that a
// redirect between example.com and www.example.com stays on the site that was approved.
const siteOf = (hostname) => String(hostname).toLowerCase().replace(/\.$/, "").replace(/^www\./, "");

// A refusal on a redirect hop says where the redirect came from.
function fromRedirect(e, from, to) {
  if (from && e instanceof ToolError) e.message += " (" + from + " redirected to " + clip(to, 300) + ".)";
  return e;
}

// Follows redirects by hand, reads the final page and builds the result.
async function fetchOnce(a, ctx) {
  const args = fetchArgs(a); // read the way the approval check reads them
  const start = args.start;
  let url = checkUrlWith(args.url, ctx.allowPrivate, ctx.own, ctx.platform).url;
  const first = url.href;
  const approved = siteOf(url.hostname); // the site the card named; redirects stay on it
  ctx.host = url.hostname;
  let redirectedFrom = null; // the address that redirected to url
  let res;
  for (let hops = 0; ; hops++) {
    let list;
    try {
      list = await checkedAddresses(url, ctx);
    } catch (e) {
      throw fromRedirect(e, redirectedFrom, url.href);
    }
    res = await send(url, list, ctx);
    const loc = escapeHighBytes(res.headers.location);
    if (!REDIRECTS.has(res.statusCode) || !loc) break;
    res.destroy();
    if (hops >= WEB_LIMITS.redirects) {
      throw new ToolError("too many redirects (more than " + WEB_LIMITS.redirects + "), starting from " + first + ".", "Too many redirects");
    }
    let next;
    try {
      next = new URL(loc, url);
    } catch (e) {
      throw new ToolError("the site redirected to an address that is not valid: " + clip(String(loc), 200), "Bad redirect");
    }
    redirectedFrom = url.href;
    try {
      // A Location is a URL as it stands: "example.com:8080/x" has the scheme "example.com",
      // and checkUrl's guesses for what a model types (https:// in front) do not apply.
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        const scheme = next.protocol.slice(0, -1);
        throw new ToolError("Only http:// and https:// web addresses can be fetched, not " + scheme + ": addresses.", "Not a web address (" + clip(scheme, 20) + ":)");
      }
      url = checkUrlWith(next.href, ctx.allowPrivate, ctx.own, ctx.platform).url;
    } catch (e) {
      throw fromRedirect(e, redirectedFrom, next.href);
    }
    // Another site is not fetched on the approval of this one: not even looked up. The model
    // gets the address and asks again, and the user is asked about the new host.
    if (siteOf(url.hostname) !== approved) {
      throw new ToolError(redirectedFrom + " redirected to " + clip(url.href, WEB_LIMITS.linkUrlChars) +
        ", a different site, so it was not fetched. To read that page, call fetch_url again with that address.",
      "Redirected to " + clip(url.hostname, 50));
    }
    ctx.host = url.hostname;
  }

  const status = res.statusCode;
  // The reason phrase is the server's to choose and may fill all 64 KB of the headers.
  const statusText = clip(String(res.statusMessage || http.STATUS_CODES[status] || "").replace(CONTROL_CHARS, " ").trim(), 100);
  const typeSent = String(res.headers["content-type"] || "").replace(CONTROL_CHARS, " ").trim();
  const mime = typeSent.split(";")[0].trim().toLowerCase();
  const lengthHeader = Number(res.headers["content-length"]);
  const length = Number.isFinite(lengthHeader) && lengthHeader >= 0 ? lengthHeader : -1;
  let kind = kindOfType(mime);
  let codings;
  try {
    if (kind === "pdf" || kind === "binary") throw notReadable(kind, mime, length);
    codings = codingsOf(res.headers["content-encoding"]);
  } catch (e) {
    res.destroy();
    throw e;
  }
  const body = await readBody(res, codings, ctx);
  if (kind === "unknown") {
    kind = sniff(body.buf);
    if (kind === "pdf" || kind === "binary") throw notReadable(kind, mime, length >= 0 ? length : body.cut ? -1 : body.buf.length);
  }
  // A body that stopped early, at the limit or with its connection, may end inside a
  // character: decode it as cut either way.
  const decoded = decodeBody(body.buf, kind, charsetParam(typeSent), body.cut || body.early);
  let title = "";
  let all;
  let tooLong = false;
  if (kind === "html") {
    const h = htmlToText(decoded, url.href);
    title = h.title;
    all = h.text;
    tooLong = h.cut;
  } else {
    all = cleanText(decoded);
    if (kind === "json" && !body.cut && body.buf.length < WEB_LIMITS.prettyJsonBytes) all = prettyJson(all) || all;
    if (all.length > WEB_LIMITS.textChars) {
      let end = WEB_LIMITS.textChars;
      if (isHigh(all.charCodeAt(end - 1))) end--;
      all = all.slice(0, end);
      tooLong = true;
    }
  }

  const total = all.length;
  if (start > 0 && start >= total) {
    throw new ToolError("start=" + start + " is past the end: the page has " + total + " characters" +
      (total ? " (call with start=0 to read it from the beginning)" : "") + ".", "start is past the end");
  }
  const head = ["URL: " + url.href + (url.href !== first ? "  (redirected from " + first + ")" : ""),
    "Status: " + status + (statusText ? " " + statusText : ""),
    "Content-Type: " + (typeSent ? clip(typeSent, 200) : "(not given)")];
  if (title) head.push("Title: " + title);
  const notes = [];
  let content;
  let summary;
  const host = clip(url.hostname, 60);
  if (!total) {
    content = "(The page has no text.)";
    summary = "Fetched " + host + ": no text";
  } else {
    const { a: from, b: to } = pageOf(all, start);
    content = all.slice(from, to).trimEnd();
    if (to < total) {
      notes.push("[Characters " + from + "-" + to + " of " + total + ". More follows: call fetch_url again with the same url and start=" + to + ".]");
      summary = "Fetched " + host + ": characters " + fmtNum(from) + "-" + fmtNum(to) + " of " + fmtNum(total);
    } else if (from === 0) {
      notes.push("[The whole page, " + fmtNum(total) + " characters.]");
      summary = "Fetched " + host + ": " + fmtNum(total) + " characters";
    } else {
      notes.push("[Characters " + from + "-" + to + " of " + total + ": the end of the page.]");
      summary = "Fetched " + host + ": characters " + fmtNum(from) + "-" + fmtNum(to) + " of " + fmtNum(total);
    }
  }
  if (body.cut) notes.push("[The page was cut at " + fmtSize(ctx.maxBytes) + ".]");
  if (body.early) notes.push("[The connection closed before the whole page arrived, so the end may be missing.]");
  if (tooLong) notes.push("[The text was cut at " + fmtNum(WEB_LIMITS.textChars) + " characters.]");
  const text = head.join("\n") + "\n\n" + content + (notes.length ? "\n\n" + notes.join("\n") : "");
  const result = status >= 200 && status < 300 ? ok(text, summary) : fail(text, "HTTP " + status + " from " + host);
  result.finalUrl = url.href;
  return result;
}

// fetch_url. args: { url, start }; opts (all optional): { timeoutMs, maxBytes, signal,
// allowPrivate, lookup, platform and tls (tests only) }. Never rejects: a failure is a result with
// ok:false and a message for the model.
async function fetchUrl(args, opts) {
  const o = opts && typeof opts === "object" ? opts : {};
  const ctrl = new AbortController();
  let why = null;
  const stop = (reason) => { if (!why) { why = reason; ctrl.abort(); } };
  const ctx = {
    signal: ctrl.signal,
    lookup: typeof o.lookup === "function" ? o.lookup : null,
    allowPrivate: o.allowPrivate,
    allow: allowFn(o.allowPrivate),
    own: ownNetworksOnce(),
    platform: platformOf(o),
    tls: o.tls && typeof o.tls === "object" ? o.tls : tls,
    // setTimeout turns a delay over 2^31-1 ms into 1 ms, which would time out every fetch.
    timeoutMs: o.timeoutMs > 0 ? Math.min(o.timeoutMs, 0x7fffffff) : WEB_LIMITS.timeoutMs,
    maxBytes: o.maxBytes > 0 ? Math.floor(o.maxBytes) : WEB_LIMITS.maxBytes,
    host: "",
  };
  const timer = setTimeout(() => stop("timeout"), ctx.timeoutMs);
  const onStop = () => stop("stopped");
  const signal = o.signal && typeof o.signal.addEventListener === "function" ? o.signal : null;
  if (signal) {
    if (signal.aborted) onStop();
    else signal.addEventListener("abort", onStop, { once: true });
  }
  // The deadline and opts.signal end the fetch by themselves, whatever stage it is waiting
  // in: each stage also stops on ctrl.signal, but a fetch must not hang on one that cannot.
  let onHalt;
  const halted = new Promise((resolve, reject) => {
    onHalt = () => reject(abortError());
    ctrl.signal.addEventListener("abort", onHalt, { once: true });
  });
  halted.catch(() => {}); // settled or not, never an unhandled rejection
  let result;
  try {
    if (why) throw abortError();
    const work = fetchOnce(argsObject(args), ctx);
    work.catch(() => {}); // when the deadline wins, the work's own ending is not wanted
    result = await Promise.race([work, halted]);
  } catch (e) {
    result = failure(e, why, ctx);
  } finally {
    ctrl.signal.removeEventListener("abort", onHalt);
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onStop);
  }
  result.text = String(result.text).toWellFormed();
  result.summary = clip(String(result.summary), 100).toWellFormed();
  return result;
}

// Starts reading the system roots (on a Mac whose Node can list them) so that the first https fetch
// does not wait for it. Resolves the list; elsewhere, or with a Node that cannot list them, [].
function warmSystemRoots(platform) {
  if ((platform || process.platform) !== "darwin" || typeof tls.getCACertificates !== "function") return Promise.resolve([]);
  return systemRoots();
}

module.exports = {
  WEB_TOOL_DEFS, WEB_TOOL_NAMES, WEB_LIMITS, warmSystemRoots,
  fetchUrl, fetchArgs, htmlToText, isBlockedAddress, checkUrl, requestHeaders, failure,
};
