"use strict";
// Small HTTP servers that speak the two wire formats main.js understands. Each server keeps
// the JSON body of every chat request it got in server.bodies. Its mode is server.mode, which
// a test can change between requests (a server restarted with other options).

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

async function readJson(req) {
  let s = "";
  for await (const chunk of req) s += chunk;
  try { return JSON.parse(s); } catch (e) { return null; }
}

const json = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

// What a chat request asked for: whether it offered tools, and the role of its last message.
function requestShape(body) {
  const msgs = body && Array.isArray(body.messages) ? body.messages : [];
  return { hasTools: !!(body && Array.isArray(body.tools)), lastRole: msgs.length ? msgs[msgs.length - 1].role : "" };
}

// Ollama: GET /api/tags, POST /api/chat streaming NDJSON.
//   mode "done"      - last object has done:true (what Ollama does)
//   mode "truncated" - connection closes without a done:true object
//   mode "slow"      - many tokens 50 ms apart, for abort tests
//   mode "http500"   - the chat request fails
//   mode "tools"     - offered tools, it calls list_directory (unless the last message is a tool result)
//   mode "notools"   - offered tools, it answers 400 "does not support tools", like Ollama
function ollamaServer(initialMode = "done") {
  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/api/tags") {
      return json(res, 200, { models: [{ name: "mock:latest" }, { name: "other:7b" }] });
    }
    if (req.method === "POST" && req.url === "/api/chat") {
      const body = await readJson(req);
      const mode = server.mode;
      server.bodies.push(body);
      const { hasTools, lastRole } = requestShape(body);
      if (mode === "http500") return json(res, 500, { error: "model failed to load" });
      // AUTO-COMPRESS: a non-streaming request (no stream in the body) is the summary
      // request; it gets a short answer, whatever was asked.
      if (!body.stream) return json(res, 200, { message: { role: "assistant", content: "Short summary." }, done: true });
      if (mode === "notools" && hasTools) return json(res, 400, { error: "registry.ollama.ai/library/mock:latest does not support tools" });
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      if (mode === "tools" && hasTools && lastRole !== "tool") {
        res.write(JSON.stringify({ message: { role: "assistant", content: "", tool_calls: [{ function: { name: "list_directory", arguments: { path: "sub" } } }] }, done: false }) + "\n");
        res.write(JSON.stringify({ message: { role: "assistant", content: "" }, done: true, done_reason: "stop" }) + "\n");
        return res.end();
      }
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
  server.mode = initialMode;
  server.bodies = [];
  return server;
}

// OpenAI-compatible: GET /v1/models, POST /v1/chat/completions streaming SSE.
//   mode "done"      - stream ends with "data: [DONE]"
//   mode "nodone"    - stream closes after the last chunk
//   mode "tools"     - offered tools, it calls read_file (arguments split over two pieces)
//                      and list_directory, unless the last message is a tool result
//   mode "slowtools" - the same, 150 ms between pieces, for Stop tests
//   mode "notools"   - offered tools, it answers 500 "tools param requires --jinja flag",
//                      like llama.cpp's server started without --jinja
//   mode "oldnotools" - the same with an older llama.cpp's "Cannot use tools with stream"
//   mode "sseerror"  - one piece of text, then data: {"error": ...} and the stream ends, as
//                      llama-server does when a tool call does not parse
//   unknownPathStatus - status for any other path. 200 reproduces servers that answer
//                       unknown endpoints with "200 OK" and an error object.
function openaiServer(initialMode = "done", unknownPathStatus = 404) {
  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      return json(res, 200, { object: "list", data: [{ id: "mock-model", object: "model" }] });
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const body = await readJson(req);
      const mode = server.mode;
      server.bodies.push(body);
      const { hasTools, lastRole } = requestShape(body);
      if (!body.stream) return json(res, 200, { choices: [{ message: { role: "assistant", content: "Short summary." }, finish_reason: "stop" }] });
      if (mode === "notools" && hasTools) {
        return json(res, 500, { error: { code: 500, message: "tools param requires --jinja flag", type: "server_error" } });
      }
      if (mode === "oldnotools" && hasTools) {
        return json(res, 500, { error: { code: 500, message: "Cannot use tools with stream", type: "server_error" } });
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (mode === "sseerror") {
        res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: "Let me" } }] }) + "\n\n");
        res.write("data: " + JSON.stringify({ error: { code: 500, message: "Failed to parse tool call arguments as JSON", type: "server_error" } }) + "\n\n");
        return res.end();
      }
      if ((mode === "tools" || mode === "slowtools") && hasTools && lastRole !== "tool") {
        const pieces = [
          { index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: "" } },
          { index: 0, function: { arguments: "{\"path\": \"no" } },
          { index: 0, function: { arguments: "tes.txt\"}" } },
          { index: 1, id: "call_2", type: "function", function: { name: "list_directory", arguments: "{}" } },
        ];
        for (const tc of pieces) {
          if (res.destroyed) return;
          res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [tc] } }] }) + "\n\n");
          await sleep(mode === "slowtools" ? 150 : 5);
        }
        res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) + "\n\n");
        res.write("data: [DONE]\n\n");
        return res.end();
      }
      for (const piece of ["Hello", ", ", "world"]) {
        res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: piece } }] }) + "\n\n");
        await sleep(5);
      }
      res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "\n\n");
      if (mode !== "nodone") res.write("data: [DONE]\n\n");
      return res.end();
    }
    await drain(req);
    return json(res, unknownPathStatus, { error: "Unexpected endpoint or method. (" + req.method + " " + req.url + ")" });
  });
  server.mode = initialMode;
  server.bodies = [];
  return server;
}

module.exports = { sleep, waitFor, listen, close, closedPort, ollamaServer, openaiServer };
