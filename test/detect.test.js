"use strict";
// Server detection: app:probe looks at exactly one URL, app:detect may fall back to
// the default local ports.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

const { loadMain } = require("./helpers/electron-stub");
const { listen, close, closedPort, ollamaServer, openaiServer } = require("./helpers/mock-servers");

const main = loadMain();

async function start(t, server, port) {
  const p = await listen(server, port);
  t.after(() => close(server));
  return p;
}

test("probe recognises Ollama and lists its models", async (t) => {
  const port = await start(t, ollamaServer());
  assert.deepEqual(await main.invoke("app:probe", "http://127.0.0.1:" + port), {
    baseUrl: "http://127.0.0.1:" + port, backend: "ollama", models: ["mock:latest", "other:7b"],
  });
});

test("probe recognises an OpenAI-compatible server", async (t) => {
  const port = await start(t, openaiServer());
  assert.deepEqual(await main.invoke("app:probe", "http://127.0.0.1:" + port), {
    baseUrl: "http://127.0.0.1:" + port, backend: "openai", models: ["mock-model"],
  });
});

test("a server answering unknown paths with 200 + error JSON is not taken for Ollama", async (t) => {
  // GET /api/tags -> 200 {"error": "Unexpected endpoint or method..."}; /v1/models works.
  const port = await start(t, openaiServer("done", 200));
  assert.deepEqual(await main.invoke("app:probe", "http://127.0.0.1:" + port), {
    baseUrl: "http://127.0.0.1:" + port, backend: "openai", models: ["mock-model"],
  });
});

test("a server answering 200 with something else entirely is not a backend", async (t) => {
  const web = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<html><body>It works!</body></html>");
  });
  const port = await start(t, web);
  assert.equal(await main.invoke("app:probe", "http://127.0.0.1:" + port), null);

  const jsonButWrong = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ models: "nope", data: { not: "a list" } }));
  });
  const port2 = await start(t, jsonButWrong);
  assert.equal(await main.invoke("app:probe", "http://127.0.0.1:" + port2), null);
});

test("probe accepts the URL forms people paste", async (t) => {
  const port = await start(t, openaiServer());
  const base = "http://127.0.0.1:" + port;
  for (const typed of [base + "/", base + "/v1", base + "/v1/", "127.0.0.1:" + port, "  " + base + "  ", "HTTP://127.0.0.1:" + port + "/V1"]) {
    const found = await main.invoke("app:probe", typed);
    assert.ok(found, "not recognised: " + JSON.stringify(typed));
    assert.equal(found.baseUrl, base, "base URL not normalised for " + JSON.stringify(typed));
    assert.equal(found.backend, "openai");
  }
});

test("probe keeps a path prefix in front of /v1", async (t) => {
  // e.g. a reverse proxy serving the API under /llm
  const proxied = http.createServer((req, res) => {
    if (req.url === "/llm/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ data: [{ id: "behind-proxy" }] }));
    }
    res.writeHead(404);
    res.end();
  });
  const port = await start(t, proxied);
  const found = await main.invoke("app:probe", "http://127.0.0.1:" + port + "/llm/v1");
  assert.deepEqual(found, { baseUrl: "http://127.0.0.1:" + port + "/llm", backend: "openai", models: ["behind-proxy"] });
});

test("probe returns null for input that is not an http(s) URL", async () => {
  for (const typed of ["", "   ", "ftp://127.0.0.1:21", "file:///etc/passwd", "javascript:alert(1)", "http://", "not a url"]) {
    assert.equal(await main.invoke("app:probe", typed), null, JSON.stringify(typed));
  }
});

test("Connect does not fall back to the default ports; start-up detection still does", async (t) => {
  const dead = "http://127.0.0.1:" + (await closedPort());

  // Make sure something answers on a default port (Ollama's). If the port is taken,
  // a real server is already there, which serves the first assertion just as well.
  let ours = false;
  const onDefaultPort = ollamaServer();
  try {
    await start(t, onDefaultPort, 11434);
    ours = true;
  } catch (e) {
    if (e.code !== "EADDRINUSE") throw e;
    t.diagnostic("port 11434 already in use; fallback assertion skipped");
  }

  assert.equal(await main.invoke("app:probe", dead), null);

  if (ours) {
    const found = await main.invoke("app:detect", dead);
    assert.deepEqual(found, { baseUrl: "http://127.0.0.1:11434", backend: "ollama", models: ["mock:latest", "other:7b"] });
  }
});
