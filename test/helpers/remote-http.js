"use strict";
// What the remote control tests share: one HTTP request, an open live stream (server-sent events) and
// the small waits. Requests go to 127.0.0.1 with a Host header a browser would send for it, so a test
// can change the Host, the Cookie and the other headers.

const http = require("http");
const net = require("net");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting for: " + fn.toString().slice(0, 120));
    await sleep(10);
  }
}
const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
});

// One request. Host is what a browser would send for this address unless a test says otherwise; a POST
// carries X-LLMChat unless csrf is false.
function call(port, method, p, o = {}) {
  return new Promise((resolve, reject) => {
    const body = o.body === undefined ? null : typeof o.body === "string" ? o.body : JSON.stringify(o.body);
    const headers = Object.assign({ Host: "127.0.0.1:" + port }, o.headers || {});
    if (o.cookie) headers.Cookie = o.cookie;
    if (body !== null) { headers["Content-Length"] = Buffer.byteLength(body); headers["Content-Type"] = "application/json"; }
    if (method === "POST" && o.csrf !== false && !("X-LLMChat" in headers)) headers["X-LLMChat"] = "1";
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json, cookie: [].concat(res.headers["set-cookie"] || []) });
      });
    });
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

// An open /api/events connection: what has arrived so far, as events.
function stream(port, cookie, o = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "GET", path: "/api/events", headers: Object.assign({ Host: "127.0.0.1:" + port, Cookie: cookie }, o.headers || {}), agent: false }, (res) => {
      const s = { status: res.statusCode, headers: res.headers, text: "", ended: false, close: () => req.destroy() };
      s.events = () => s.text.split("\n\n").filter(Boolean).map((blk) => {
        const e = { event: "message", data: "" };
        for (const line of blk.split("\n")) {
          if (line.startsWith("event: ")) e.event = line.slice(7);
          else if (line.startsWith("data: ")) e.data += line.slice(6);
          else if (line.startsWith("retry: ")) e.event = "retry";
        }
        return e;
      });
      s.named = (name) => s.events().filter((e) => e.event === name).map((e) => { try { return JSON.parse(e.data); } catch (x) { return e.data; } });
      res.setEncoding("utf8");
      res.on("error", () => {});
      res.on("data", (d) => { s.text += d; });
      res.on("end", () => { s.ended = true; });
      res.on("close", () => { s.ended = true; });
      resolve(s);
    });
    req.on("error", (e) => { if (!req.reusedSocket) reject(e); });
    req.end();
  });
}

module.exports = { sleep, until, freePort, call, stream };
