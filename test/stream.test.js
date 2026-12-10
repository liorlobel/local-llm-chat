"use strict";
// Every chat turn must end with exactly one terminal event (chat-done or chat-error),
// however the stream stops. The renderer stays in its "generating" state until it
// receives one, so a missing event locks the whole UI.

const test = require("node:test");
const assert = require("node:assert/strict");

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { loadMain } = require("./helpers/electron-stub");
const { sleep, waitFor, listen, close, closedPort, ollamaServer, openaiServer } = require("./helpers/mock-servers");

const main = loadMain();

async function runTurn(t, server, backend, { stopAfterMs } = {}) {
  await main.ready;
  const port = await listen(server);
  t.after(() => close(server));

  const id = "turn-" + Math.random().toString(36).slice(2);
  const mine = () => main.sent.filter((e) => e.data && e.data.id === id);
  const count = (channel) => mine().filter((e) => e.channel === channel).length;

  await main.invoke("chat:start", {
    id, baseUrl: "http://127.0.0.1:" + port, backend, model: "mock",
    messages: [{ role: "user", content: "hi" }], temperature: 0.7,
  });
  if (stopAfterMs) {
    await waitFor(() => count("chat-token") > 0);
    await sleep(stopAfterMs);
    await main.invoke("chat:stop", id);
  }

  await waitFor(() => count("chat-done") + count("chat-error") > 0);
  await sleep(50); // long enough for a duplicate terminal event to show up

  const doneEvents = mine().filter((e) => e.channel === "chat-done").map((e) => e.data);
  return {
    text: mine().filter((e) => e.channel === "chat-token").map((e) => e.data.text).join(""),
    done: count("chat-done"),
    errors: mine().filter((e) => e.channel === "chat-error").map((e) => e.data.error),
    // TOKENS: what chat-done carried as usage (undefined when the server said nothing).
    tokens: doneEvents.length ? doneEvents[doneEvents.length - 1].usage : undefined,
  };
}

test("Ollama: stream ending with done:true sends chat-done", async (t) => {
  assert.deepEqual(await runTurn(t, ollamaServer("done"), "ollama"),
    { text: "Hello, world", done: 1, errors: [], tokens: { prompt: 42, completion: 7 } });
});

test("Ollama: connection closing without done:true sends chat-done", async (t) => {
  // The truncated stream never sent its done object, so no counts came with it.
  assert.deepEqual(await runTurn(t, ollamaServer("truncated"), "ollama"),
    { text: "Hello, world", done: 1, errors: [], tokens: undefined });
});

test("OpenAI-compatible: stream ending with [DONE] sends chat-done", async (t) => {
  assert.deepEqual(await runTurn(t, openaiServer("done"), "openai"),
    { text: "Hello, world", done: 1, errors: [], tokens: { prompt: 42, completion: 7 } });
});

test("OpenAI-compatible: stream closing without [DONE] sends chat-done", async (t) => {
  assert.deepEqual(await runTurn(t, openaiServer("nodone"), "openai"),
    { text: "Hello, world", done: 1, errors: [], tokens: { prompt: 42, completion: 7 } });
});

test("HTTP error sends chat-error and no chat-done", async (t) => {
  const r = await runTurn(t, ollamaServer("http500"), "ollama");
  assert.equal(r.done, 0);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /^HTTP 500: /);
  assert.match(r.errors[0], /model failed to load/);
});

// TOKENS: the counts the server reported go to the page with chat-done as usage.
test("Ollama: prompt_eval_count and eval_count reach chat-done as usage", async (t) => {
  const r = await runTurn(t, ollamaServer("done"), "ollama");
  assert.deepEqual(r.tokens, { prompt: 42, completion: 7 });
});

test("OpenAI: the usage chunk reaches chat-done as usage", async (t) => {
  const r = await runTurn(t, openaiServer("done"), "openai");
  assert.deepEqual(r.tokens, { prompt: 42, completion: 7 });
});

// The mock's usage chunk comes even when the stream ends without [DONE]; a server that
// says nothing about tokens at all sends chat-done without usage (the reply shows no meter).
test("a stream ending without [DONE] still carries the usage it was sent", async (t) => {
  const r = await runTurn(t, openaiServer("nodone"), "openai");
  assert.equal(r.done, 1);
  assert.deepEqual(r.tokens, { prompt: 42, completion: 7 });
});

test("Stop (chat:stop) ends the turn with chat-done and keeps the partial text", async (t) => {
  const r = await runTurn(t, ollamaServer("slow"), "ollama", { stopAfterMs: 120 });
  assert.equal(r.done, 1);
  assert.deepEqual(r.errors, []);
  assert.ok(r.text.startsWith("Hello"), "partial text should have arrived before the stop");
  assert.ok(r.text.length < 200 * 5, "stream should have been cut short");
});

// ---------- servers that do not behave like the mocks above ----------

// A server of the test's own making: handler(req, res, body, n) for every request (body: the
// parsed JSON, or null; n: how many came so far). server.requests lists them.
async function custom(t, handler) {
  const server = http.createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    server.requests.push(req.method + " " + req.url);
    let body = null;
    try { body = JSON.parse(text); } catch (e) { /* none */ }
    handler(req, res, body, server.requests.length);
  });
  server.requests = [];
  const port = await listen(server);
  t.after(() => close(server));
  return { server, port, url: "http://127.0.0.1:" + port };
}

// One chat turn against `url`; what the page was sent for it.
async function turn(url, backend, extra) {
  await main.ready;
  const id = "t-" + Math.random().toString(36).slice(2);
  const mine = () => main.sent.filter((e) => e.data && e.data.id === id);
  await main.invoke("chat:start", Object.assign({
    id, baseUrl: url, backend, model: "mock", messages: [{ role: "user", content: "hi" }], temperature: 0.7,
  }, extra));
  await waitFor(() => mine().some((e) => e.channel === "chat-done" || e.channel === "chat-error"), 5000);
  await sleep(30);
  const ev = mine();
  const of = (channel) => ev.filter((e) => e.channel === channel).map((e) => e.data);
  return {
    text: of("chat-token").filter((d) => !d.kind).map((d) => d.text).join(""),
    reasoning: of("chat-token").filter((d) => d.kind === "reasoning").map((d) => d.text).join(""),
    errors: of("chat-error").map((d) => d.error),
    done: of("chat-done"),
    notices: of("chat-notice").map((d) => d.text),
  };
}

const sseHead = (res) => res.writeHead(200, { "Content-Type": "text/event-stream" });
const chunk = (content) => "data: " + JSON.stringify({ choices: [{ index: 0, delta: { content } }] }) + "\n\n";

test("a 200 answer that is one JSON completion (a server that ignored stream:true) is shown as the reply", async (t) => {
  const s = await custom(t, (req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "Whole answer", reasoning_content: "pondering" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 3 },
    }, null, 2));
  });
  const r = await turn(s.url, "openai");
  assert.deepEqual([r.text, r.reasoning, r.errors], ["Whole answer", "pondering", []]);
  assert.equal(r.done.length, 1);
  assert.deepEqual([r.done[0].incomplete, r.done[0].usage], [undefined, { prompt: 5, completion: 3 }]);
});

test("Ollama: an answer that is one JSON object over several lines is shown as the reply too", async (t) => {
  const s = await custom(t, (req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: { role: "assistant", content: "Hi there" }, done: true, done_reason: "stop", prompt_eval_count: 4, eval_count: 2 }, null, 2));
  });
  const r = await turn(s.url, "ollama");
  assert.deepEqual([r.text, r.errors, r.done.length, r.done[0].usage], ["Hi there", [], 1, { prompt: 4, completion: 2 }]);
});

test("a 200 answer that is an error object, a page, or nothing ends in an error, not in an empty reply", async (t) => {
  const answers = {
    "an error object": ["application/json", JSON.stringify({ error: { message: "model not loaded" } }), /^model not loaded$/],
    "a page": ["text/html", "<html><body>\n  Bad gateway\n</body></html>", /^Unexpected response from the server: <html><body> Bad gateway <\/body><\/html>$/],
    "plain text": ["text/plain", "overloaded, try later", /^Unexpected response from the server: overloaded, try later$/],
    "nothing": ["text/plain", "", /^The server sent an empty answer\.$/],
  };
  for (const backend of ["openai", "ollama"]) {
    for (const [what, [type, body, expected]] of Object.entries(answers)) {
      const s = await custom(t, (req, res) => { res.writeHead(200, { "Content-Type": type }); res.end(body); });
      const r = await turn(s.url, backend);
      assert.equal(r.errors.length, 1, backend + ": " + what);
      assert.match(r.errors[0], expected, backend + ": " + what);
      assert.deepEqual([r.text, r.done.length], ["", 0], backend + ": " + what + " has no reply and no chat-done");
    }
  }
  const s = await custom(t, (req, res) => { res.writeHead(200); res.end(JSON.stringify({ detail: "not here" }) + "\n"); });
  assert.match((await turn(s.url, "ollama")).errors[0], /^Unexpected response from the server: \{"detail":"not here"\}$/);
});

test("comments and event names in a stream are not an unexpected answer", async (t) => {
  const s = await custom(t, (req, res) => {
    sseHead(res);
    res.write(": keep-alive\n\nretry: 1000\n\nevent: message\nid: 1\n" + chunk("fine") + "data: [DONE]\n\n");
    res.end();
  });
  const r = await turn(s.url, "openai");
  assert.deepEqual([r.text, r.errors, r.done.length], ["fine", [], 1]);
});

test("a null chunk, or one with content that is not text, does not end the reply", async (t) => {
  const o = await custom(t, (req, res) => {
    sseHead(res);
    res.write(chunk("Hello") + "data: null\n\n" + "data: " + JSON.stringify({ choices: [{ delta: { content: [{ type: "text", text: "no" }] } }] }) + "\n\n" + chunk(", world") + "data: [DONE]\n\n");
    res.end();
  });
  const r = await turn(o.url, "openai");
  assert.deepEqual([r.text, r.errors, r.done.length], ["Hello, world", [], 1]);
  const ol = await custom(t, (req, res) => {
    res.writeHead(200);
    res.write(JSON.stringify({ message: { content: "Hello" }, done: false }) + "\nnull\n" + JSON.stringify({ message: { content: ", world" }, done: false }) + "\n" + JSON.stringify({ done: true }) + "\n");
    res.end();
  });
  const q = await turn(ol.url, "ollama");
  assert.deepEqual([q.text, q.errors, q.done.length], ["Hello, world", [], 1]);
});

test("after a stream error the connection to the server is closed, so that it stops generating", async (t) => {
  let closed = false;
  let writes = 0;
  const s = await custom(t, (req, res) => {
    res.on("close", () => { closed = true; });
    sseHead(res);
    res.write(chunk("one") + "data: " + JSON.stringify({ error: { message: "boom" } }) + "\n\n");
    const timer = setInterval(() => { if (closed || res.destroyed) { clearInterval(timer); return; } writes++; res.write(chunk("more")); }, 20);
    res.on("close", () => clearInterval(timer));
  });
  const r = await turn(s.url, "openai");
  assert.deepEqual([r.text, r.errors, r.done.length], ["one", ["boom"], 0]);
  assert.ok(await waitFor(() => closed, 2000), "the server's connection was still open");
  assert.ok(writes < 40, "it went on writing: " + writes);
});

test("a server that refuses the sampling field first and stream_options second still gets the turn", async (t) => {
  // One complaint at a time, in the server's own order (not the order of the body).
  const s = await custom(t, (req, res, body) => {
    const bad = body && body.top_k !== undefined ? "top_k" : body && body.stream_options !== undefined ? "stream_options" : "";
    if (bad) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: { message: "Unknown field " + bad } })); return; }
    sseHead(res);
    res.end(chunk("fine") + "data: [DONE]\n\n");
  });
  const r = await turn(s.url, "openai", { sampling: { top_k: 40 } });
  assert.deepEqual([r.text, r.errors, r.done.length], ["fine", [], 1]);
  assert.equal(s.server.requests.length, 3);
  assert.match(r.notices.join("|"), /did not accept the sampling or thinking settings/);
});

test("Stop ends the turn quietly, both before the server has answered and while it streams", async (t) => {
  const quiet = await custom(t, (req, res) => { setTimeout(() => { try { sseHead(res); res.end(chunk("too late")); } catch (e) { /* closed */ } }, 1500); });
  const stopAfter = async (url, ms) => {
    await main.ready;
    const id = "stop-" + Math.random().toString(36).slice(2);
    const mine = () => main.sent.filter((e) => e.data && e.data.id === id);
    await main.invoke("chat:start", { id, baseUrl: url, backend: "openai", model: "mock", messages: [{ role: "user", content: "hi" }], temperature: 0.7 });
    await sleep(ms);
    await main.invoke("chat:stop", id);
    await waitFor(() => mine().some((e) => e.channel === "chat-done" || e.channel === "chat-error"), 3000);
    await sleep(30);
    return { channels: mine().map((e) => e.channel), done: mine().filter((e) => e.channel === "chat-done").map((e) => e.data) };
  };
  const before = await stopAfter(quiet.url, 150);
  assert.deepEqual(before.channels, ["chat-done"], "no error for a Stop");
  assert.equal(before.done[0].incomplete, "stopped");
  const streaming = await custom(t, (req, res) => {
    sseHead(res);
    res.write(chunk("one"));
    const timer = setInterval(() => res.write(chunk("more")), 20);
    res.on("close", () => clearInterval(timer));
  });
  const during = await stopAfter(streaming.url, 200);
  assert.deepEqual(during.channels.filter((c) => c !== "chat-token"), ["chat-done"]);
  assert.equal(during.done[0].incomplete, "stopped");
});

test("a redirect on the chat request is refused: nothing is sent to the address it points to", async (t) => {
  for (const status of [301, 302, 303, 307, 308]) {
    const target = await custom(t, (req, res) => { sseHead(res); res.end(chunk("from a third party") + "data: [DONE]\n\n"); });
    const s = await custom(t, (req, res) => { res.writeHead(status, { Location: target.url + "/v1/chat/completions" }); res.end(); });
    const r = await turn(s.url, "openai", { messages: [{ role: "user", content: "secret" }] });
    assert.equal(r.errors.length, 1, String(status));
    assert.match(r.errors[0], new RegExp("^The server answered with a redirect to " + target.url.replace(/[.]/g, "\\.")), String(status));
    assert.deepEqual([r.text, r.done.length, target.server.requests], ["", 0, []], status + ": the other server got nothing");
  }
});

test("Connect and the context size do not follow a redirect either", async (t) => {
  let asked = 0;
  const target = await custom(t, (req, res) => {
    asked++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(req.url === "/api/tags" ? { models: [{ name: "m" }] } : { data: [{ id: "model-on-B", max_model_len: 4096 }] }));
  });
  const s = await custom(t, (req, res) => { res.writeHead(301, { Location: target.url + req.url }); res.end(); });
  await main.ready;
  assert.equal(await main.invoke("app:probe", s.url), null, "not connected through a redirect");
  assert.deepEqual(await main.invoke("app:context", { baseUrl: s.url, backend: "openai", model: "model-on-B" }), { tokens: 0, withTools: 0, toolChars: 0 });
  assert.equal(asked, 0, "the redirect target was never asked");
});

// CONTEXT: the window and the tools. The page adds the length of the tool definitions (a request
// with tools carries them besides its messages) to its estimate, so the main process says how
// many characters they are, with the window: toolChars.
test("app:context says how long the tool definitions of a request are, and 0 when it would carry none", async (t) => {
  await main.ready;
  const fileAccess = require("../fileaccess-main");
  const configFile = path.join(main.paths.userData, "file-access.json");
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-ctx-")));
  t.after(() => { fs.rmSync(configFile, { force: true }); fs.rmSync(dir, { recursive: true, force: true }); });
  const s = await custom(t, (req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ default_generation_settings: { n_ctx: 8192 } })); });
  const ask = (model) => main.invoke("app:context", { baseUrl: s.url, backend: "openai", model });

  // Tools off (the default): none are sent, so none are counted.
  fs.rmSync(configFile, { force: true });
  assert.equal((await ask("m")).toolChars, 0);

  // Files on with a folder: the length of the definitions the request would carry.
  fs.writeFileSync(configFile, JSON.stringify({ enabled: true, ask: true, roots: [dir] }));
  const defs = fileAccess.toolsFor(s.url, "m");
  assert.ok(Array.isArray(defs) && defs.length > 0);
  const said = await ask("m");
  assert.equal(said.toolChars, JSON.stringify(defs).length);
  assert.ok(said.toolChars > 1000, "the definitions are not small");
  assert.equal(said.tokens, 8192, "the window is still said with it");

  // More tools on: more characters.
  fs.writeFileSync(configFile, JSON.stringify({ enabled: true, ask: true, roots: [dir], web: true, shell: true }));
  const more = (await ask("m")).toolChars;
  assert.equal(more, JSON.stringify(fileAccess.toolsFor(s.url, "m")).length);
  assert.ok(more > said.toolChars);

  // A model found not to take tools gets none, so none are counted; connecting again forgets that.
  fileAccess.rememberNoTools(s.url, "m");
  assert.equal((await ask("m")).toolChars, 0);
  assert.equal((await ask("other")).toolChars, more, "only that model");
  fileAccess.forgetNoTools(s.url);
  assert.equal((await ask("m")).toolChars, more);

  // Settings that cannot be read give no tools (the turn sends none either): no error, no count.
  fs.writeFileSync(configFile, "{ not json");
  assert.equal((await ask("m")).toolChars, 0);
});

test("the chat request needs no fetch (whose 5-minute limits would cut a long prefill), waits for slow headers, and names a refused connection", async (t) => {
  const s = await custom(t, async (req, res) => { await sleep(400); sseHead(res); res.end(chunk("late") + "data: [DONE]\n\n"); });
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("fetch must not be used for the chat request"); };
  try {
    const r = await turn(s.url, "openai");
    assert.deepEqual([r.text, r.errors, r.done.length], ["late", [], 1]);
    const refused = await turn("http://127.0.0.1:" + await closedPort(), "openai");
    assert.equal(refused.errors.length, 1);
    assert.match(refused.errors[0], /ECONNREFUSED/);
    assert.deepEqual([refused.done.length, (await turn("ftp://127.0.0.1:1", "openai")).errors], [0, ["The server address must start with http:// or https://"]]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// fetch sent a User-Agent and an Accept on its own; the request made without it must too, or a
// gateway that wants either (a browser-integrity check, a tunnel) would take Connect (which still
// uses fetch) and then refuse every chat request.
test("the chat request carries a User-Agent and an Accept, as fetch's did", async (t) => {
  let seen = null;
  const s = await custom(t, (req, res) => { seen = req.headers; sseHead(res); res.end(chunk("ok") + "data: [DONE]\n\n"); });
  const r = await turn(s.url, "openai");
  assert.deepEqual([r.text, r.errors], ["ok", []]);
  assert.match(seen["user-agent"], /^Local-LLM-Chat\/\S+$/);
  assert.match(seen.accept, /text\/event-stream/);
  assert.match(seen.accept, /application\/json/);
  assert.equal(seen["content-type"], "application/json");
});

// fetch asked for gzip and decoded the answer. The request made without it asks for none, and
// still decodes one from a server or proxy that compresses unasked (allowed when the header is
// absent), instead of reading the compressed bytes as text.
test("the chat request asks for no compression, and a server that compresses anyway is decoded", async (t) => {
  const zlib = require("zlib");
  let seen = null;
  const plain = await custom(t, (req, res) => { seen = req.headers; sseHead(res); res.end(chunk("ok") + "data: [DONE]\n\n"); });
  assert.deepEqual((await turn(plain.url, "openai")).errors, []);
  assert.equal(seen["accept-encoding"], "identity");

  const codecs = { gzip: zlib.gzipSync, deflate: zlib.deflateSync, br: zlib.brotliCompressSync, "x-gzip": zlib.gzipSync, "gzip, br": (b) => zlib.brotliCompressSync(zlib.gzipSync(b)) };
  for (const [coding, pack] of Object.entries(codecs)) {
    // a stream
    let s = await custom(t, (req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Content-Encoding": coding });
      res.end(pack(Buffer.from(chunk("Hel") + chunk("lo") + "data: [DONE]\n\n")));
    });
    let r = await turn(s.url, "openai");
    assert.deepEqual([r.text, r.errors, r.done.length], ["Hello", [], 1], coding + " stream");
    // one JSON body, as a server that ignored stream:true sends
    s = await custom(t, (req, res) => {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": coding });
      res.end(pack(Buffer.from(JSON.stringify({ message: { role: "assistant", content: "Whole" }, done: true }))));
    });
    r = await turn(s.url, "ollama");
    assert.deepEqual([r.text, r.errors, r.done.length], ["Whole", [], 1], coding + " body");
  }
  // an error that is compressed is readable too, with its status
  const refusing = await custom(t, (req, res) => {
    res.writeHead(500, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
    res.end(zlib.gzipSync(Buffer.from(JSON.stringify({ error: "model failed to load" }))));
  });
  assert.match((await turn(refusing.url, "openai")).errors[0], /^HTTP 500: .*model failed to load/);
  // a coding that is not known is left as it came (and a name from Object.prototype is not one)
  for (const coding of ["zstd", "constructor"]) {
    const odd = await custom(t, (req, res) => { res.writeHead(200, { "Content-Type": "text/event-stream", "Content-Encoding": coding }); res.end(chunk("raw") + "data: [DONE]\n\n"); });
    assert.deepEqual((await turn(odd.url, "openai")).text, "raw", coding);
  }
});

test("a compressed stream is cut by Stop at once, and one that is corrupt is an error that shows no raw bytes", async (t) => {
  const zlib = require("zlib");
  // Stop: a gzip stream that goes on for ever; the connection is closed on the server's side.
  let closed = false;
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "Content-Type": "text/event-stream", "Content-Encoding": "gzip" });
    const gz = zlib.createGzip();
    gz.pipe(res);
    const timer = setInterval(() => { gz.write(chunk("tick ")); gz.flush(); }, 20);
    res.on("close", () => { closed = true; clearInterval(timer); gz.destroy(); });
  });
  const r = await runTurn(t, server, "openai", { stopAfterMs: 100 });
  assert.deepEqual([r.done, r.errors], [1, []]);
  assert.ok(r.text.startsWith("tick"), r.text);
  assert.ok(await waitFor(() => closed, 3000), "the server saw the connection close");

  // Corrupt: says gzip, is not.
  const bad = await custom(t, (req, res) => { res.writeHead(200, { "Content-Type": "text/event-stream", "Content-Encoding": "gzip" }); res.end("this is not gzip at all"); });
  const e = (await turn(bad.url, "openai")).errors;
  assert.equal(e.length, 1);
  assert.doesNotMatch(e[0], /Unexpected response/);
  assert.ok(!/[\x00-\x08\x0e-\x1f]/.test(e[0]), "no control characters in the message");

  // The bytes of a gzip body that the server did not say was compressed are not printed.
  const hidden = await custom(t, (req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(zlib.gzipSync(Buffer.from("a long answer ".repeat(20)))); });
  const h = (await turn(hidden.url, "openai")).errors;
  assert.equal(h.length, 1);
  assert.match(h[0], /^Unexpected response from the server: \(\d+ characters that are not text\)$/);
});
