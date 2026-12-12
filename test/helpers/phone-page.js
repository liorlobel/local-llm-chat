"use strict";
// Loads the phone page (phone.html's elements, markdown.js and phone.js) into a vm context with the
// small fake DOM, a fetch whose answers the test gives, and an EventSource the test drives. The page's
// own server (remote.js) is not involved: phone.test.js plays it.

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { Document, makeEvent } = require("./fakedom");

const APP = path.join(__dirname, "..", "..");
const tick = () => new Promise((r) => setImmediate(r));
async function settle(n = 10) { for (let i = 0; i < n; i++) await tick(); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));

// An element for each tag of phone.html that has an id, in one flat list, with its class and its hidden flag.
function buildPhone(doc) {
  const html = fs.readFileSync(path.join(APP, "phone.html"), "utf8");
  const body = html.slice(html.indexOf("<body"));
  const re = /<([a-zA-Z][\w-]*)([^>]*)>/g;
  let m;
  while ((m = re.exec(body))) {
    const attrs = m[2];
    const id = /\sid="([^"]+)"/.exec(attrs);
    if (!id) continue;
    const el = doc.createElement(m[1]);
    el.id = id[1];
    const cls = /\sclass="([^"]+)"/.exec(attrs);
    if (cls) el.className = cls[1];
    el.hidden = /\shidden(\s|\/|$)/.test(attrs);
    const type = /\stype="([^"]+)"/.exec(attrs);
    if (type) el.type = type[1];
    doc.body.appendChild(el);
  }
}

// opts: { routes: { "GET /api/session": (body, init) => ({ status, body }) | Promise, ... }, userAgent }
function loadPhone(opts = {}) {
  const doc = new Document();
  buildPhone(doc);
  const log = { fetch: [], errors: [], copies: [] };
  const routes = Object.assign({}, opts.routes);

  const fetchStub = async (url, init) => {
    const body = init && typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    const key = ((init && init.method) || "GET") + " " + url;
    log.fetch.push({ key, url, method: (init && init.method) || "GET", headers: clone(init && init.headers), body });
    const route = routes[key];
    if (!route) throw new Error("no route for " + key);
    const r = await route(body, init);
    return { status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => clone(r.body) };
  };

  class EventSource {
    constructor(url) { this.url = url; this.handlers = {}; this.closed = false; EventSource.instances.push(this); }
    addEventListener(name, fn) { (this.handlers[name] = this.handlers[name] || []).push(fn); }
    close() { this.closed = true; }
    // What the server sends.
    emit(name, obj) { for (const fn of this.handlers[name] || []) fn({ data: typeof obj === "string" ? obj : JSON.stringify(obj) }); }
  }
  EventSource.instances = [];

  // The page's clock runs as usual; a test can move it forward (clock.skew, in ms). A repeating timer runs when the test says (tickIntervals).
  const clock = { skew: 0 };
  const realNow = Date.now.bind(Date);
  class FakeDate extends Date { static now() { return realNow() + clock.skew; } }
  const intervals = [];
  const sandbox = {
    document: doc,
    Date: FakeDate,
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval: () => {},
    window: { innerHeight: 800 },
    navigator: { userAgent: opts.userAgent || "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36" },
    fetch: fetchStub,
    EventSource,
    setTimeout, clearTimeout,
    console: { log() {}, warn() {}, error: (...a) => log.errors.push(a.join(" ")) },
  };
  // A page copies text with a hidden box and execCommand.
  doc.execCommand = (name) => { log.copies.push({ name, text: doc.body.children[doc.body.children.length - 1].value }); return true; };
  vm.createContext(sandbox);
  for (const f of ["markdown.js", "phone.js"]) vm.runInContext(fs.readFileSync(path.join(APP, f), "utf8"), sandbox, { filename: f });

  const $ = (id) => doc.getElementById(id);
  return {
    doc, log, routes, EventSource, $, sandbox, clock, intervals,
    tickIntervals: async () => { for (const i of intervals.slice()) i.fn(); await settle(); },
    es: () => EventSource.instances[EventSource.instances.length - 1],
    sleep, settle,
    submit: async (id) => { $(id).dispatchEvent(makeEvent("submit")); await settle(); },
    click: async (el) => { el.click(); await settle(); },
    msgs: () => $("msgs").children,
    posts: (cmd) => log.fetch.filter((f) => f.key === "POST /api/cmd" && (!cmd || (f.body && f.body.cmd === cmd))),
  };
}

module.exports = { loadPhone, settle, sleep, makeEvent };
