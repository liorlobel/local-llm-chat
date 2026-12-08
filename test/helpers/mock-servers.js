"use strict";
// Small HTTP servers that speak the two wire formats main.js understands.

const http = require("http");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(10);
  }
  return predicate();
}

function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => {
    if (server.closeAllConnections) server.closeAllConnections();
    server.close(() => resolve());
  });
}

// A port nothing is listening on (bound once, then released).
async function closedPort() {
  const s = http.createServer();
  const port = await listen(s);
  await close(s);
  return port;
}

async function drain(req) {
  for await (const _chunk of req) { /* discard */ }
}

const json = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

// Ollama: GET /api/tags, POST /api/chat streaming NDJSON.
//   mode "done"      - last object has done:true (what Ollama does)
//   mode "truncated" - connection closes without a done:true object
//   mode "slow"      - many tokens 50 ms apart, for abort tests
//   mode "http500"   - the chat request fails
function ollamaServer(mode = "done") {
  return http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/api/tags") {
      return json(res, 200, { models: [{ name: "mock:latest" }, { name: "other:7b" }] });
    }
    if (req.method === "POST" && req.url === "/api/chat") {
      await drain(req);
      if (mode === "http500") return json(res, 500, { error: "model failed to load" });
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      const pieces = ["Hello", ", ", "world"];
      const count = mode === "slow" ? 200 : pieces.length;
      for (let i = 0; i < count; i++) {
        if (res.destroyed) return;
        res.write(JSON.stringify({ message: { role: "assistant", content: pieces[i % 3] }, done: false }) + "\n");
        await sleep(mode === "slow" ? 50 : 5);
      }
      if (mode !== "truncated") {
        res.write(JSON.stringify({ message: { role: "assistant", content: "" }, done: true, done_reason: "stop" }) + "\n");
      }
      return res.end();
    }
    res.writeHead(404);
    res.end("404 page not found");
  });
}

// OpenAI-compatible: GET /v1/models, POST /v1/chat/completions streaming SSE.
//   mode "done"   - stream ends with "data: [DONE]"
//   mode "nodone" - stream closes after the last chunk
//   unknownPathStatus - status for any other path. 200 reproduces servers that answer
//                       unknown endpoints with "200 OK" and an error object.
function openaiServer(mode = "done", unknownPathStatus = 404) {
  return http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      return json(res, 200, { object: "list", data: [{ id: "mock-model", object: "model" }] });
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      await drain(req);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const piece of ["Hello", ", ", "world"]) {
        res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: piece } }] }) + "\n\n");
        await sleep(5);
      }
      res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "\n\n");
      if (mode === "done") res.write("data: [DONE]\n\n");
      return res.end();
    }
    await drain(req);
    return json(res, unknownPathStatus, { error: "Unexpected endpoint or method. (" + req.method + " " + req.url + ")" });
  });
}

module.exports = { sleep, waitFor, listen, close, closedPort, ollamaServer, openaiServer };
