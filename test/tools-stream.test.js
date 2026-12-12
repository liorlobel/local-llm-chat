"use strict";
// The model's tools in the main process: the tools offered with a chat request, the tool calls
// a reply makes (both wire formats), the retry without tools for a model or server that has
// none, the tools:* IPC handlers (settings, the approval card's check, runs), the worker that
// runs a tool and can be stopped, and that the page tests' stand-in for the check matches it.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { isDeepStrictEqual } = require("util");

const { loadMain } = require("./helpers/electron-stub");
const { sleep, waitFor, listen, close, ollamaServer, openaiServer } = require("./helpers/mock-servers");

const main = loadMain();
// main.js loaded it with the stand-in electron module; require returns that same instance.
const fileAccess = require("../fileaccess-main");
const { TOOL_NAMES } = require("../filetools");

const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-fa-")));
fs.writeFileSync(path.join(folder, "notes.txt"), "alpha\nbeta\n");
test.after(() => fs.rmSync(folder, { recursive: true, force: true }));

const configFile = path.join(main.paths.userData, "file-access.json");
const setConfig = (c) => fs.writeFileSync(configFile, JSON.stringify(c));
const ON = { enabled: true, ask: true, roots: [folder] };
const with_ = (extra) => Object.assign({}, ON, extra);

const tempFolder = (t, prefix) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

async function serve(t, server) {
  const port = await listen(server);
  t.after(() => close(server));
  return "http://127.0.0.1:" + port;
}

let seq = 0;
// One chat turn; returns what the page received for it.
async function turn(baseUrl, backend, opts = {}) {
  await main.ready;
  const id = "fa-turn-" + ++seq;
  const of = (channel) => main.sent.filter((e) => e.channel === channel && e.data && e.data.id === id).map((e) => e.data);
  await main.invoke("chat:start", {
    id, baseUrl, backend, model: opts.model || "mock",
    messages: opts.messages || [{ role: "user", content: "hi" }],
    temperature: 0.7,
    contextLength: opts.contextLength || 0,
    useTools: opts.useTools !== false,
    keepToolHistory: !!opts.keepToolHistory,
  });
  if (opts.stopAfter) {
    await opts.stopAfter();
    await main.invoke("chat:stop", id);
  }
  await waitFor(() => of("chat-done").length + of("chat-error").length > 0);
  await sleep(50); // long enough for a duplicate terminal event to show up
  return {
    id,
    text: of("chat-token").map((d) => d.text).join(""),
    done: of("chat-done"),
    errors: of("chat-error").map((d) => d.error),
    notices: of("chat-notice").map((d) => d.text),
  };
}

// ---------- tools in chat requests ----------

test("no tools are offered while every kind is off, or the page did not ask", async (t) => {
  const server = openaiServer("tools");
  const url = await serve(t, server);
  const off = [
    [{ enabled: false, ask: true, roots: [folder] }, true],
    [{ enabled: true, ask: true, roots: [] }, true],
    [{ enabled: false, roots: [folder], writable: [folder] }, true], // writing needs file access on
    [with_({ web: true, shell: true }), false],
  ];
  for (const [config, useTools] of off) {
    setConfig(config);
    const r = await turn(url, "openai", { useTools });
    assert.equal(server.bodies[server.bodies.length - 1].tools, undefined);
    assert.equal(r.text, "Hello, world");
    assert.deepEqual(r.done, [{ id: r.id, usage: { prompt: 42, completion: 7 } }]);
  }
});

test("each kind adds its own tools", async (t) => {
  const server = openaiServer("done");
  const url = await serve(t, server);
  const { WRITE_TOOL_NAMES } = require("../writetools");
  const names = async (config) => {
    setConfig(config);
    await turn(url, "openai");
    const tools = server.bodies[server.bodies.length - 1].tools;
    return tools ? tools.map((x) => x.function.name) : [];
  };
  assert.deepEqual(await names(ON), TOOL_NAMES);
  assert.deepEqual(await names(with_({ writable: [folder] })), [...TOOL_NAMES, ...WRITE_TOOL_NAMES]);
  assert.deepEqual(await names(with_({ writable: ["elsewhere"] })), TOOL_NAMES); // only a folder in the list can be writable
  assert.deepEqual(await names({ web: true }), ["fetch_url"]);
  assert.deepEqual(await names({ shell: true }), ["run_command"]);
  assert.deepEqual(await names(with_({ writable: [folder], web: true, shell: true })),
    [...TOOL_NAMES, ...WRITE_TOOL_NAMES, "fetch_url", "run_command"]);
});

test("the page and the main process sort the tools into the same kinds", () => {
  const page = require("../fileaccess.js");
  const all = [...TOOL_NAMES, ...require("../writetools").WRITE_TOOL_NAMES, ...require("../webtools").WEB_TOOL_NAMES,
    ...require("../shelltools").SHELL_TOOL_NAMES, ...require("../librarytools").LIBRARY_TOOL_NAMES];
  assert.deepEqual([...all].sort(), [...page.TOOL_NAMES].sort());
  for (const name of all) assert.equal(page.kindOf(name), fileAccess.kindOf(name), name);
  assert.equal(page.kindOf("constructor"), null);
  assert.equal(fileAccess.kindOf("constructor"), null);
});

test("OpenAI-compatible: tool calls streamed in pieces reach the page whole", async (t) => {
  setConfig(ON);
  const server = openaiServer("tools");
  const url = await serve(t, server);
  const r = await turn(url, "openai");
  assert.deepEqual(server.bodies[0].tools.map((x) => x.function.name), TOOL_NAMES);
  assert.deepEqual(r.errors, []);
  assert.equal(r.text, "");
  assert.deepEqual(r.done, [{
    id: r.id,
    toolCalls: [
      { id: "call_1", name: "read_file", arguments: "{\"path\": \"notes.txt\"}" },
      { id: "call_2", name: "list_directory", arguments: "{}" },
    ],
  }]);

  // The next request carries the calls and their results, and gets the answer.
  const history = [
    { role: "system", content: "Be brief.\n\n[Tools]\nYou have tools." },
    { role: "user", content: "What is in notes.txt?" },
    { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"notes.txt\"}" } }] },
    { role: "tool", tool_call_id: "call_1", content: "1: alpha" },
  ];
  const r2 = await turn(url, "openai", { messages: history });
  assert.deepEqual(server.bodies[1].messages, history);
  assert.equal(r2.text, "Hello, world");
  assert.deepEqual(r2.done, [{ id: r2.id, usage: { prompt: 42, completion: 7 } }]);
});

test("Ollama: a tool call arrives whole and gets an id", async (t) => {
  setConfig(ON);
  const server = ollamaServer("tools");
  const url = await serve(t, server);
  const r = await turn(url, "ollama");
  assert.deepEqual(server.bodies[0].tools.map((x) => x.function.name), TOOL_NAMES);
  assert.equal(r.done.length, 1);
  const calls = r.done[0].toolCalls;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "list_directory");
  assert.equal(calls[0].arguments, "{\"path\":\"sub\"}");
  assert.match(calls[0].id, /^call_[0-9a-z]+_0$/);
});

test("Ollama: with tools on and no context length set, the window is widened once per model", async (t) => {
  setConfig(ON);
  const server = ollamaServer("done");
  const url = await serve(t, server);
  const r1 = await turn(url, "ollama", { model: "ctx-a" });
  assert.equal(server.bodies[0].options.num_ctx, 16384);
  assert.equal(r1.notices.length, 1);
  assert.match(r1.notices[0], /16,384 tokens/);
  const r2 = await turn(url, "ollama", { model: "ctx-a" });
  assert.equal(server.bodies[1].options.num_ctx, 16384);
  assert.deepEqual(r2.notices, []);
  // A length set by the user wins, and a request without tools is left alone.
  await turn(url, "ollama", { model: "ctx-b", contextLength: 8192 });
  assert.equal(server.bodies[2].options.num_ctx, 8192);
  await turn(url, "ollama", { model: "ctx-c", useTools: false });
  assert.equal(server.bodies[3].options.num_ctx, undefined);
});

test("a server without tool support gets the request again without tools; that model's later turns go without them and say so", async (t) => {
  setConfig(ON);
  const server = openaiServer("notools");
  const url = await serve(t, server);
  const history = [
    { role: "system", content: "Be brief.\n\n[Tools]\nYou have tools." },
    { role: "user", content: "earlier" },
    { role: "assistant", content: "Let me look.", tool_calls: [{ id: "c1", type: "function", function: { name: "list_directory", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "Folder ..." },
    { role: "assistant", content: "It has one file." },
    { role: "user", content: "hi" },
  ];
  const r = await turn(url, "openai", { messages: history, model: "plain" });
  assert.deepEqual(r.errors, []);
  assert.equal(r.text, "Hello, world");
  assert.equal(r.notices.length, 1);
  assert.match(r.notices[0], /does not support tool calls/);
  assert.equal(server.bodies.length, 2);
  assert.ok(Array.isArray(server.bodies[0].tools));
  assert.equal(server.bodies[1].tools, undefined);
  // The two parts of the earlier answer become one reply: strict templates refuse two in a row.
  assert.deepEqual(server.bodies[1].messages, [
    { role: "system", content: "Be brief." },
    { role: "user", content: "earlier" },
    { role: "assistant", content: "Let me look.\n\nIt has one file." },
    { role: "user", content: "hi" },
  ]);

  // That model now gets no tools at all, and each such turn says so again (the Tools button
  // still shows them on); another model still gets them.
  const r2 = await turn(url, "openai", { model: "plain" });
  assert.equal(server.bodies.length, 3);
  assert.equal(server.bodies[2].tools, undefined);
  assert.equal(r2.notices.length, 1);
  assert.match(r2.notices[0], /does not support tool calls.*press Connect in Settings/);
  assert.equal(r2.text, "Hello, world");
  await turn(url, "openai", { model: "other" });
  assert.ok(Array.isArray(server.bodies[3].tools));
});

test("an older llama.cpp's 'Cannot use tools with stream' is retried without tools", async (t) => {
  setConfig(ON);
  const server = openaiServer("oldnotools");
  const url = await serve(t, server);
  const r = await turn(url, "openai", { model: "old-llama" });
  assert.equal(r.text, "Hello, world");
  assert.deepEqual(server.bodies.map((b) => Array.isArray(b.tools)), [true, false]);
});

test("Ollama: 'does not support tools' is retried without tools", async (t) => {
  setConfig(ON);
  const server = ollamaServer("notools");
  const url = await serve(t, server);
  const r = await turn(url, "ollama");
  assert.equal(r.text, "Hello, world");
  assert.equal(r.notices.filter((n) => /does not support tool calls/.test(n)).length, 1);
  assert.deepEqual(server.bodies.map((b) => Array.isArray(b.tools)), [true, false]);
  assert.deepEqual(r.done, [{ id: r.id, usage: { prompt: 42, completion: 7 } }]);
});

test("any other HTTP error with tools on is an error, not a retry", async (t) => {
  setConfig(ON);
  const server = ollamaServer("http500");
  const url = await serve(t, server);
  const r = await turn(url, "ollama", { contextLength: 4096 });
  assert.equal(server.bodies.length, 1);
  assert.deepEqual(r.notices, []);
  assert.equal(r.done.length, 0);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /^HTTP 500: .*model failed to load/);
});

test("an error the server sends after the stream started ends the turn with that error", async (t) => {
  setConfig(ON);
  const server = openaiServer("sseerror");
  const url = await serve(t, server);
  const r = await turn(url, "openai");
  assert.equal(r.text, "Let me");
  assert.deepEqual(r.done, []);
  assert.deepEqual(r.errors, ["Failed to parse tool call arguments as JSON"]);
});

test("a reply stopped while it streams its tool calls hands none to the page", async (t) => {
  setConfig(ON);
  const server = openaiServer("slowtools");
  const url = await serve(t, server);
  const r = await turn(url, "openai", {
    stopAfter: async () => { await waitFor(() => server.bodies.length > 0); await sleep(200); },
  });
  // The tools stream ends without a usage chunk, so no usage.
  assert.deepEqual(r.done, [{ id: r.id, incomplete: "stopped" }]); // no toolCalls
  assert.deepEqual(r.errors, []);
});

test("keepToolHistory: the last answer of a long tool turn keeps the calls and results, without tools", async (t) => {
  setConfig(ON);
  const server = openaiServer("done");
  const url = await serve(t, server);
  const history = [
    { role: "user", content: "Summarise notes.txt" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"notes.txt\"}" } }] },
    { role: "tool", tool_call_id: "c1", content: "1: alpha" },
    { role: "user", content: "[Tools] The tools were used 20 times in this turn, which is the limit." },
  ];
  const r = await turn(url, "openai", { messages: history, useTools: false, keepToolHistory: true });
  assert.equal(r.text, "Hello, world");
  assert.equal(server.bodies[0].tools, undefined);
  assert.deepEqual(server.bodies[0].messages, history);
  // Without it, the same history goes without the tool steps, and the two user messages that
  // are then in a row become one (strict chat templates refuse two in a row).
  await turn(url, "openai", { messages: history, useTools: false });
  assert.deepEqual(server.bodies[1].messages, [{ role: "user", content: history[0].content + "\n\n" + history[3].content }]);
});

test("Ollama: the last answer of a long tool turn keeps the widened window, since it carries what the tools returned", async (t) => {
  setConfig(ON);
  const server = ollamaServer("done");
  const url = await serve(t, server);
  const history = [{ role: "user", content: "question" }];
  for (let k = 0; k < 20; k++) {
    history.push({ role: "assistant", content: "", tool_calls: [{ function: { name: "read_file", arguments: { path: "f" + k } } }] });
    history.push({ role: "tool", content: "x".repeat(2000), tool_name: "read_file" });
  }
  history.push({ role: "user", content: "[Tools] The tools were used 20 times in this turn, which is the limit." });
  await turn(url, "ollama", { model: "ctx-long", messages: history });
  await turn(url, "ollama", { model: "ctx-long", messages: history, useTools: false, keepToolHistory: true });
  assert.equal(server.bodies[0].options.num_ctx, 16384);
  assert.equal(server.bodies[1].tools, undefined);
  assert.deepEqual(server.bodies[1].messages, history);
  assert.equal(server.bodies[1].options.num_ctx, 16384); // not Ollama's default, which drops the question
  // A length the user set still wins.
  await turn(url, "ollama", { model: "ctx-long", messages: history, useTools: false, keepToolHistory: true, contextLength: 32768 });
  assert.equal(server.bodies[2].options.num_ctx, 32768);
});

test("a tool list that cannot be built does not leave the turn hanging: it goes on without tools", async (t) => {
  setConfig(with_({ web: true }));
  const server = openaiServer("done");
  const url = await serve(t, server);
  // webtools.js fails to load (a broken install) when the tool list is built.
  const Module = require("module");
  const realLoad = Module._load;
  Module._load = function (request, parent, ...rest) {
    if (request === "./webtools" && parent && /fileaccess-main\.js$/.test(parent.filename)) throw new SyntaxError("Unexpected token '}'");
    return realLoad.call(this, request, parent, ...rest);
  };
  t.after(() => { Module._load = realLoad; });
  const rejections = [];
  const onRejection = (e) => rejections.push(e);
  process.on("unhandledRejection", onRejection);
  t.after(() => process.off("unhandledRejection", onRejection));

  const r = await turn(url, "openai", { messages: [{ role: "system", content: "Be brief.\n\n[Tools]\nYou have tools." }, { role: "user", content: "hi" }] });
  assert.deepEqual(r.done, [{ id: r.id, usage: { prompt: 42, completion: 7 } }]);
  assert.deepEqual(r.errors, []);
  assert.equal(r.text, "Hello, world");
  assert.equal(r.notices.length, 1);
  assert.match(r.notices[0], /tools could not be loaded \(Unexpected token '\}'\)/);
  assert.equal(server.bodies[0].tools, undefined);
  assert.deepEqual(server.bodies[0].messages, [{ role: "system", content: "Be brief." }, { role: "user", content: "hi" }]);
  assert.deepEqual(rejections, []);
});

test("connecting again (Connect or Auto-detect) lets a model found without tool support try them again", async (t) => {
  setConfig(ON);
  const server = openaiServer("notools");
  const url = await serve(t, server);
  const offered = () => Array.isArray(server.bodies[server.bodies.length - 1].tools);
  await turn(url, "openai", { model: "jinja" });
  assert.deepEqual(server.bodies.map((b) => Array.isArray(b.tools)), [true, false]);

  // llama-server is restarted with --jinja at the same address, and the user presses Connect.
  server.mode = "done";
  await turn(url, "openai", { model: "jinja" });
  assert.equal(offered(), false); // not before connecting again
  assert.deepEqual(await main.invoke("app:probe", url), { baseUrl: url, backend: "openai", models: ["mock-model"] });
  let r = await turn(url, "openai", { model: "jinja" });
  assert.equal(offered(), true);
  assert.deepEqual(r.notices, []);

  // The same through Auto-detect.
  server.mode = "notools";
  await turn(url, "openai", { model: "jinja" });
  server.mode = "done";
  await main.invoke("app:detect", url);
  r = await turn(url, "openai", { model: "jinja" });
  assert.equal(offered(), true);
  assert.deepEqual(r.notices, []);
});

test("stripToolHistory joins two user messages in a row, pictures included", () => {
  // A reply that only called tools, stopped, then the user's next message.
  assert.deepEqual(fileAccess.stripToolHistory([
    { role: "user", content: "list my files" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "list_directory", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "Stopped by the user before this ran." },
    { role: "user", content: "never mind, what is 2+2?" },
  ]), [{ role: "user", content: "list my files\n\nnever mind, what is 2+2?" }]);
  // Ollama keeps pictures beside the text; OpenAI-compatible servers in parts.
  assert.deepEqual(fileAccess.stripToolHistory([
    { role: "user", content: "", images: ["AAA"] },
    { role: "user", content: "what is this?", images: ["BBB"] },
  ]), [{ role: "user", content: "what is this?", images: ["AAA", "BBB"] }]);
  const picture = { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } };
  assert.deepEqual(fileAccess.stripToolHistory([
    { role: "user", content: [{ type: "text", text: "look" }, picture] },
    { role: "user", content: "and?" },
  ]), [{ role: "user", content: [{ type: "text", text: "look" }, picture, { type: "text", text: "and?" }] }]);
});

test("the user's own system prompt stays whole, even with '[Tools]' in it", async (t) => {
  const own = "Format every answer as:\n[Tools] used: <names>\n[Answer] <text>\nAlways reply in Hebrew.";
  const note = "[Tools]\nYou have tools that work on the user's computer.";
  const strip = (content, opts) => fileAccess.stripToolHistory([{ role: "system", content }, { role: "user", content: "hi" }], opts)[0];
  // The page's paragraph goes; the prompt before it stays as it was.
  assert.deepEqual(strip(own + "\n\n" + note), { role: "system", content: own });
  assert.deepEqual(strip("[Tools] are listed below.\n\n" + note), { role: "system", content: "[Tools] are listed below." });
  // Without the paragraph (the page added none: no tools were offered), nothing is cut.
  assert.deepEqual(strip(own), { role: "system", content: own });
  assert.deepEqual(strip(own + "\n\n" + note, { noteAdded: false }), { role: "system", content: own + "\n\n" + note });

  // A turn with every tool off sends the prompt as the user wrote it.
  setConfig({ enabled: false, roots: [] });
  const server = openaiServer("done");
  const url = await serve(t, server);
  await turn(url, "openai", { useTools: false, messages: [{ role: "system", content: "[Tools]\nmy own list of tools" }, { role: "user", content: "hi" }] });
  assert.deepEqual(server.bodies[0].messages[0], { role: "system", content: "[Tools]\nmy own list of tools" });
});

test("isNoToolsError recognises the usual server messages and nothing else", () => {
  const yes = [
    [400, "{\"error\":\"registry.ollama.ai/library/gemma:2b does not support tools\"}"],
    [500, "{\"error\":{\"message\":\"tools param requires --jinja flag\"}}"],
    [500, "{\"error\":{\"message\":\"Cannot use tools with stream\"}}"],
    [400, "{\"error\":{\"message\":\"Unsupported param: tools\"}}"],
    [400, "\"auto\" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set"],
    [400, "Function calling is not enabled for this model"],
    [422, "Tools are not supported by this model"],
  ];
  for (const [status, text] of yes) assert.ok(fileAccess.isNoToolsError(status, text), text);
  assert.ok(!fileAccess.isNoToolsError(500, "model failed to load"));
  assert.ok(!fileAccess.isNoToolsError(200, "does not support tools"));
});

test("stripToolHistory drops tool calls, results and the tools paragraph, joins replies and drops trailing ones", () => {
  const msgs = [
    { role: "system", content: "[Tools]\nonly the note" },
    { role: "user", content: "a", images: ["x"] },
    { role: "assistant", content: "", tool_calls: [] },
    { role: "tool", tool_call_id: "1", content: "r" },
    { role: "assistant", content: "b" },
    { role: "user", content: "c" },
  ];
  assert.deepEqual(fileAccess.stripToolHistory(msgs), [
    { role: "user", content: "a", images: ["x"] }, { role: "assistant", content: "b" }, { role: "user", content: "c" },
  ]);
  // The paragraph goes, the rest of the system prompt stays.
  assert.deepEqual(fileAccess.stripToolHistory([{ role: "system", content: "Be brief.\n\n[Tools]\nx" }, { role: "user", content: "q" }]),
    [{ role: "system", content: "Be brief." }, { role: "user", content: "q" }]);
  // Text before tool calls and the answer after them become one reply.
  assert.deepEqual(fileAccess.stripToolHistory([
    { role: "user", content: "q" },
    { role: "assistant", content: "Looking.", tool_calls: [{ id: "1" }] },
    { role: "tool", tool_call_id: "1", content: "r" },
    { role: "assistant", content: "Found it." },
    { role: "user", content: "next" },
  ]), [{ role: "user", content: "q" }, { role: "assistant", content: "Looking.\n\nFound it." }, { role: "user", content: "next" }]);
  // Replies after the user's last message are dropped: llama-server would continue them.
  assert.deepEqual(fileAccess.stripToolHistory([
    { role: "user", content: "q" },
    { role: "assistant", content: "Looking.", tool_calls: [{ id: "1" }] },
    { role: "tool", tool_call_id: "1", content: "r" },
  ]), [{ role: "user", content: "q" }]);
  assert.deepEqual(fileAccess.stripToolHistory(null), []);
});

test("tool-call pieces are put together the way servers send them", () => {
  const acc = [];
  fileAccess.addOpenAICallDeltas(acc, [{ index: 0, id: "a", function: { name: "read_file", arguments: "{\"pa" } }]);
  fileAccess.addOpenAICallDeltas(acc, [{ index: 0, function: { arguments: "th\":\"x\"}" } }, { index: 1, function: { name: "find_files", arguments: { pattern: "*.md" } } }]);
  fileAccess.addOpenAICallDeltas(acc, [null, { index: 999, function: { name: "x" } }]);
  fileAccess.addOllamaCalls(acc, [{ function: { name: "" } }, { function: { name: "list_directory", arguments: {} } }]);
  acc.push({ id: "a", name: "search_text", arguments: "" }); // a repeated id
  acc.push({ id: "", name: "", arguments: "{}" });           // no name: dropped
  const calls = fileAccess.finishCalls(acc);
  assert.deepEqual(calls.map((c) => [c.name, c.arguments]), [
    ["read_file", "{\"path\":\"x\"}"],
    ["find_files", "{\"pattern\":\"*.md\"}"],
    ["list_directory", "{}"],
    ["search_text", "{}"],
  ]);
  assert.equal(calls[0].id, "a");
  assert.equal(new Set(calls.map((c) => c.id)).size, 4);
});

test("the page and the main process mark the system-prompt paragraph the same way", () => {
  assert.equal(require("../fileaccess.js").NOTE_MARK, fileAccess.NOTE_MARK);
});

test("the page and the main process give a call cut off by a reload or a quit the same text", () => {
  assert.equal(fileAccess.INTERRUPTED_TEXT, require("../fileaccess.js").INTERRUPTED);
});

// ---------- settings (tools:*) ----------

const DEFAULTS = { enabled: false, auto: false, ask: true, askWrite: true, web: false, askWeb: true, shell: false, askShell: true };
const settingsOf = (s) => {
  const o = { roots: s.roots };
  for (const k of Object.keys(DEFAULTS)) o[k] = s[k];
  return o;
};

test("tools:get, tools:set and tools:remove-root keep file-access.json", async () => {
  fs.rmSync(configFile, { force: true });
  let s = await main.invoke("tools:get");
  assert.deepEqual(settingsOf(s), Object.assign({ roots: [] }, DEFAULTS));
  assert.equal(typeof s.shellName, "string");
  assert.ok(s.shellName.length > 0);
  assert.equal(s.shellCwd, ""); // commands are off
  assert.equal(s.backupDir, path.join(main.paths.userData, "backups"));

  const gone = path.join(folder, "gone");
  setConfig({
    enabled: true, ask: false, roots: [folder, gone, "relative\\path", 5, folder], writable: [folder, "elsewhere", gone],
    web: "yes", shell: true, askShell: false,
  });
  s = await main.invoke("tools:get");
  assert.deepEqual(s.roots, [{ path: folder, exists: true, writable: true }, { path: gone, exists: false, writable: true }]);
  assert.deepEqual([s.enabled, s.ask, s.web, s.shell, s.askShell], [true, false, false, true, false]);
  assert.equal(s.shellCwd, folder); // commands start in the first folder that is there

  s = await main.invoke("tools:set", { enabled: false, ask: "yes", roots: ["C:\\"], web: true, writable: { path: folder, on: false } });
  assert.deepEqual([s.enabled, s.ask, s.web, s.roots.length], [false, false, true, 2]);
  // auto: only a boolean is kept; it is saved and comes back from tools:get.
  s = await main.invoke("tools:set", { auto: "yes" });
  assert.equal(s.auto, false);
  s = await main.invoke("tools:set", { auto: true });
  assert.equal(s.auto, true);
  s = await main.invoke("tools:set", { auto: false });
  assert.equal(s.auto, false);
  assert.deepEqual(s.roots.map((r) => r.writable), [false, true]);
  assert.equal(s.shellCwd, os.homedir()); // file access off: commands start in the home folder
  // Only a folder in the list can be made writable.
  s = await main.invoke("tools:set", { writable: { path: os.homedir(), on: true } });
  assert.deepEqual(s.roots.map((r) => [r.path, r.writable]), [[folder, false], [gone, true]]);
  const after = await main.invoke("tools:remove-root", gone);
  assert.deepEqual(after.roots, [{ path: folder, exists: true, writable: false }]);
  const saved = JSON.parse(fs.readFileSync(configFile, "utf8"));
  assert.deepEqual([saved.roots, saved.writable, saved.web, saved.shell], [[folder], [], true, true]);

  fs.writeFileSync(configFile, "{not json");
  s = await main.invoke("tools:get");
  assert.deepEqual(settingsOf(s), Object.assign({ roots: [] }, DEFAULTS));
});

test("tools:get and tools:set keep the most rounds of tool calls in a turn: 20 unless set, a whole number from 1 to 100", async () => {
  fs.rmSync(configFile, { force: true });
  let s = await main.invoke("tools:get");
  assert.equal(s.maxRounds, 20, "the default");

  s = await main.invoke("tools:set", { maxRounds: 5 });
  assert.equal(s.maxRounds, 5);
  assert.equal(JSON.parse(fs.readFileSync(configFile, "utf8")).maxRounds, 5, "kept in file-access.json");
  assert.equal((await main.invoke("tools:get")).maxRounds, 5, "and read back");

  // A number outside the range is moved into it, a number as text is read, a fraction rounded.
  for (const [sent, kept] of [[500, 100], [0, 1], [-4, 1], ["12", 12], [7.6, 8]]) {
    s = await main.invoke("tools:set", { maxRounds: sent });
    assert.equal(s.maxRounds, kept, JSON.stringify(sent));
  }
  // What is not a number leaves the limit as it was, and so does a patch without it.
  s = await main.invoke("tools:set", { maxRounds: 12 });
  for (const bad of ["", "many", null, true, [], {}, NaN]) {
    s = await main.invoke("tools:set", { maxRounds: bad });
    assert.equal(s.maxRounds, 12, String(bad));
  }
  s = await main.invoke("tools:set", { web: true });
  assert.equal(s.maxRounds, 12, "another setting does not touch it");
  assert.equal(JSON.parse(fs.readFileSync(configFile, "utf8")).maxRounds, 12);

  // A file edited by hand, or damaged: the limit in it is used within the range, else the default.
  for (const [inFile, want] of [[250, 100], [0, 1], ["x", 20], [null, 20], [true, 20]]) {
    setConfig({ enabled: true, roots: [folder], maxRounds: inFile });
    assert.equal((await main.invoke("tools:get")).maxRounds, want, JSON.stringify(inFile));
  }
  setConfig({ enabled: true, roots: [folder] });
  assert.equal((await main.invoke("tools:get")).maxRounds, 20, "a file from before the setting");
  fs.writeFileSync(configFile, "{not json");
  assert.equal((await main.invoke("tools:get")).maxRounds, 20, "a damaged file");
  fs.rmSync(configFile, { force: true });
});

// Makes fs.promises.stat take ms on the folder dir (and below it), as on a network share that
// does not answer, until the test ends.
function slowFolder(t, dir, ms) {
  const realStat = fs.promises.stat;
  fs.promises.stat = function (p, ...rest) {
    if (String(p).startsWith(dir)) return sleep(ms).then(() => realStat.call(this, p, ...rest));
    return realStat.call(this, p, ...rest);
  };
  t.after(() => { fs.promises.stat = realStat; });
}

test("tools:get does not wait for a chosen folder that does not answer: it says that folder is not answering", async (t) => {
  const share = tempFolder(t, "llmchat-silent-");
  slowFolder(t, share, 4000);
  const gone = path.join(folder, "gone");
  setConfig({ enabled: true, ask: true, roots: [share, folder, gone], shell: true });
  const t0 = Date.now();
  const s = await main.invoke("tools:get");
  const ms = Date.now() - t0;
  // exists: null is "did not answer in time", which Settings shows apart from "not found".
  assert.deepEqual(s.roots.map((r) => [r.path, r.exists]), [[share, null], [folder, true], [gone, false]]);
  assert.ok(ms < 3000, "tools:get took " + ms + " ms");
  assert.equal(s.shellCwd, folder);
});

test("tools:add-root takes a folder only from the folder picker, and keeps it as picked", async (t) => {
  fs.rmSync(configFile, { force: true });
  main.openDialog.answer = { canceled: true, filePaths: [] };
  let r = await main.invoke("tools:add-root");
  assert.equal(r.added, false);
  assert.ok(main.openDialog.calls[main.openDialog.calls.length - 1].properties.includes("openDirectory"));

  const a = path.join(folder, "a");
  const ab = path.join(a, "b");
  fs.mkdirSync(ab, { recursive: true });
  main.openDialog.answer = { canceled: false, filePaths: [ab] };
  r = await main.invoke("tools:add-root");
  assert.equal(r.added, true);
  assert.equal(r.state.enabled, true); // the first folder turns file access on
  assert.deepEqual(r.state.roots, [{ path: ab, exists: true, writable: false }]);

  r = await main.invoke("tools:add-root");
  assert.equal(r.added, false);
  assert.match(r.error, /already in the list/);

  // The folder around it can be added too: each folder is writable or not on its own.
  main.openDialog.answer = { canceled: false, filePaths: [a] };
  r = await main.invoke("tools:add-root");
  assert.deepEqual(r.state.roots.map((x) => x.path), [ab, a]);

  // Through a link the folder keeps the name it was picked by; the real one is the same folder.
  const link = path.join(os.tmpdir(), "llmchat-link-" + process.pid);
  fs.rmSync(link, { force: true, recursive: true });
  fs.symlinkSync(folder, link, "junction");
  t.after(() => fs.rmSync(link, { force: true, recursive: true }));
  main.openDialog.answer = { canceled: false, filePaths: [link] };
  r = await main.invoke("tools:add-root");
  assert.equal(r.added, true);
  assert.equal(r.state.roots[2].path, link);
  main.openDialog.answer = { canceled: false, filePaths: [folder] };
  r = await main.invoke("tools:add-root");
  assert.match(r.error, /already in the list/);

  const refused = [
    [main.paths.userData, /own data folder/],
    [path.join(main.paths.userData, "x"), /own data folder/],
    [path.join(folder, "notes.txt"), /not a folder/],
    [path.join(folder, "missing"), /cannot be opened/],
  ];
  fs.mkdirSync(path.join(main.paths.userData, "x"), { recursive: true });
  for (const [pick, re] of refused) {
    main.openDialog.answer = { canceled: false, filePaths: [pick] };
    r = await main.invoke("tools:add-root");
    assert.equal(r.added, false, pick);
    assert.match(r.error, re, pick);
  }
  assert.deepEqual(r.state.roots.map((x) => x.path), [ab, a, link]);
});

test("tools:add-root asks before adding a whole drive", async () => {
  fs.rmSync(configFile, { force: true });
  const drive = path.parse(folder).root;
  main.openDialog.answer = { canceled: false, filePaths: [drive] };
  main.messageBox.answer = { response: 1 }; // Cancel
  const asked = main.messageBox.calls.length;
  let r = await main.invoke("tools:add-root");
  assert.equal(r.added, false);
  assert.equal(main.messageBox.calls.length, asked + 1);
  assert.match(main.messageBox.calls[asked].detail, /whole drive/);

  main.messageBox.answer = { response: 0 }; // Add anyway
  r = await main.invoke("tools:add-root");
  assert.equal(r.added, true);
  assert.deepEqual(r.state.roots.map((x) => x.path), [drive]);
  r = await main.invoke("tools:remove-root", drive);
  assert.deepEqual(r.roots, []);
});

test("tools:add-root refuses a folder of keys or credentials, which the tools would leave out anyway", async (t) => {
  fs.rmSync(configFile, { force: true });
  const dir = tempFolder(t, "llmchat-priv-");
  const ssh = path.join(dir, ".ssh");
  const inner = path.join(ssh, "keys");
  const gcloud = path.join(dir, "gcloud");
  const gnupgDoc = path.join(dir, "gnupg", "doc");
  for (const d of [inner, gcloud, gnupgDoc]) fs.mkdirSync(d, { recursive: true });

  for (const [pick, named] of [[ssh, ".ssh"], [inner, ".ssh"], [gcloud, "gcloud"]]) {
    main.openDialog.answer = { canceled: false, filePaths: [pick] };
    const r = await main.invoke("tools:add-root");
    assert.equal(r.added, false, pick);
    assert.match(r.error, /folder of keys or credentials, which the file tools will not use/, pick);
    assert.ok(r.error.includes(named), r.error);
    assert.deepEqual(r.state.roots, [], "nothing was added: " + pick);
  }
  assert.equal(fs.existsSync(configFile), false, "nothing was saved");

  // A plain word above the chosen folder (a project called gnupg) is no reason.
  main.openDialog.answer = { canceled: false, filePaths: [gnupgDoc] };
  let r = await main.invoke("tools:add-root");
  assert.equal(r.added, true, r.error);

  // A folder that is in the list anyway (a hand-edited file, or added by an older version) is shown as one that is not used.
  setConfig({ enabled: true, roots: [ssh, folder, gcloud] });
  r = await main.invoke("tools:get");
  assert.deepEqual(r.roots, [
    { path: ssh, exists: true, writable: false, private: ".ssh" },
    { path: folder, exists: true, writable: false },
    { path: gcloud, exists: true, writable: false, private: "gcloud" },
  ]);
});

// ---------- checking and running a tool ----------

test("tools:run and tools:check refuse unknown tools, and run nothing that is turned off", async () => {
  setConfig(ON);
  let r = await main.invoke("tools:run", { runId: "x1", name: "rm_rf", args: {} });
  assert.deepEqual(r, { ok: false, text: "Error: there is no tool named \"rm_rf\".", summary: "Unknown tool", stopped: false });
  r = await main.invoke("tools:check", { name: "rm_rf", args: {} });
  assert.deepEqual([r.ok, r.summary], [false, "Unknown tool"]);
  const off = [
    ["write_file", { path: "x.txt", content: "x" }, /no folder is writable/],
    ["fetch_url", { url: "https://example.com" }, /fetching web pages is turned off/],
    ["run_command", { command: "echo hi" }, /running commands is turned off/],
  ];
  for (const [name, args, re] of off) {
    for (const channel of ["tools:run", "tools:check"]) {
      r = await main.invoke(channel, { runId: "x1b", name, args });
      assert.deepEqual([r.ok, r.summary], [false, "Turned off"], name);
      assert.match(r.text, re, name);
    }
  }
  assert.ok(!fs.existsSync(path.join(folder, "x.txt")));
  for (const config of [{ enabled: false, ask: true, roots: [folder] }, { enabled: true, ask: true, roots: [] }]) {
    setConfig(config);
    r = await main.invoke("tools:run", { runId: "x2", name: "read_file", args: { path: "notes.txt" } });
    assert.equal(r.summary, "Turned off");
    assert.match(r.text, /file access is turned off/);
  }
});

test("tools:run reads with the saved folders only, in a worker", async () => {
  setConfig(ON);
  let r = await main.invoke("tools:run", { runId: "x3", name: "read_file", args: "{\"path\":\"notes.txt\"}" });
  assert.equal(r.ok, true);
  assert.match(r.text, /\n1: alpha\n2: beta\n/);
  assert.equal(r.stopped, false);

  // Folders sent by the page are ignored.
  r = await main.invoke("tools:run", { runId: "x4", name: "list_directory", args: { path: os.homedir() }, roots: [os.homedir()], opts: { roots: [os.homedir()] } });
  assert.equal(r.ok, false);
  assert.match(r.text, /outside the folders/);

  // The app's own data folder is not opened, even inside a chosen folder.
  setConfig({ enabled: true, ask: true, roots: [path.dirname(main.paths.userData)] });
  r = await main.invoke("tools:run", { runId: "x5", name: "read_file", args: { path: "userData/file-access.json" } });
  assert.match(r.text, /own data folder/);
  r = await main.invoke("tools:run", { runId: "x6", name: "list_directory", args: {} });
  assert.equal(r.ok, true);
  assert.ok(!r.text.includes("userData"));
  assert.match(r.text, /1 private item not shown/);
});

test("tools:check works out what the approval card shows, and runs nothing", async () => {
  setConfig(with_({ writable: [folder], web: true }));
  let r = await main.invoke("tools:check", { name: "read_file", args: { path: "notes.txt", start_line: 2 } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.card, { tool: "read_file", path: path.join(folder, "notes.txt"), folders: null, start: 2, end: null });
  // A read goes with what its card shows too: the file, or the folders when no path is given.
  assert.deepEqual(r.expect, { path: path.join(folder, "notes.txt") });
  r = await main.invoke("tools:check", { name: "list_directory", args: {} });
  assert.deepEqual(r.card, { tool: "list_directory", path: null, folders: [folder] });
  assert.deepEqual(r.expect, { folders: [folder] });
  r = await main.invoke("tools:check", { name: "read_file", args: { path: os.homedir() } });
  assert.equal(r.ok, false);
  assert.match(r.text, /outside the folders/);

  r = await main.invoke("tools:check", { name: "write_file", args: { path: "new.txt", content: "hello\n" } });
  assert.equal(r.ok, true);
  assert.equal(r.card.action, "Create");
  assert.equal(r.card.path, path.join(folder, "new.txt"));
  // The card's file goes with the run (contract C1), so a run cannot land on another file.
  assert.deepEqual(r.expect, { exists: false, path: path.join(folder, "new.txt") });
  assert.ok(!fs.existsSync(path.join(folder, "new.txt"))); // a check writes nothing

  r = await main.invoke("tools:check", { name: "fetch_url", args: { url: "example.com/a?b=1" } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.card, { tool: "fetch_url", url: "https://example.com/a?b=1", host: "example.com", start: 0 });
  r = await main.invoke("tools:check", { name: "fetch_url", args: { url: "file:///C:/Windows/win.ini" } });
  assert.equal(r.ok, false);
});

test("tools:run writes only in writable folders, keeps a backup, and refuses a file changed since the check", async () => {
  const f = path.join(folder, "w.txt");
  fs.writeFileSync(f, "one\n");
  const args = { path: "w.txt", old_text: "one", new_text: "two" };
  setConfig(ON);
  let r = await main.invoke("tools:run", { runId: "w0", name: "edit_file", args });
  assert.match(r.text, /no folder is writable/);

  setConfig(with_({ writable: [folder] }));
  let c = await main.invoke("tools:check", { name: "edit_file", args });
  assert.equal(c.ok, true);
  assert.deepEqual(c.card.diff.map((d) => d.t + d.text), ["-one", "+two"]);
  fs.writeFileSync(f, "one!\n"); // changed after the user saw the card
  r = await main.invoke("tools:run", { runId: "w1", name: "edit_file", args, expect: c.expect });
  assert.equal(r.ok, false);
  assert.match(r.text, /changed after the user was asked/);
  assert.equal(fs.readFileSync(f, "utf8"), "one!\n");

  c = await main.invoke("tools:check", { name: "edit_file", args });
  r = await main.invoke("tools:run", { runId: "w2", name: "edit_file", args, expect: c.expect });
  assert.equal(r.ok, true, r.text);
  assert.equal(fs.readFileSync(f, "utf8"), "two!\n");
  const days = fs.readdirSync(path.join(main.paths.userData, "backups"));
  assert.equal(days.length, 1);
  assert.match(days[0], /^\d{4}-\d{2}-\d{2}$/);
  const copies = fs.readdirSync(path.join(main.paths.userData, "backups", days[0]));
  assert.ok(copies.some((n) => fs.readFileSync(path.join(main.paths.userData, "backups", days[0], n), "utf8") === "one!\n"), copies.join(", "));
});

// A worker thread does not show in process.getActiveResourcesInfo(), so whether one was really
// stopped shows in the CPU time this process uses while it waits.
async function cpuWhileIdle(ms) {
  const before = process.cpuUsage();
  await sleep(ms);
  const d = process.cpuUsage(before);
  return (d.user + d.system) / 1000;
}

test("a tool that runs too long is stopped, and Stop cancels a run", async (t) => {
  const evil = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-slow-")));
  t.after(() => fs.rmSync(evil, { recursive: true, force: true }));
  // A regular expression that backtracks for seconds; a worker left running would end by
  // itself in the end rather than keep the test run alive.
  fs.writeFileSync(path.join(evil, "a.txt"), "a".repeat(30) + "!\n");
  const opts = { roots: [evil], denyDirs: [] };
  const args = { query: "(a+)+$", regex: true };

  const t0 = Date.now();
  let r = await fileAccess.runInWorker("slow-1", "search_text", args, opts, 400);
  assert.deepEqual([r.ok, r.summary, !!r.stopped], [false, "Timed out", false]);
  assert.ok(Date.now() - t0 < 5000);
  await sleep(100);
  assert.ok(await cpuWhileIdle(600) < 300, "the timed-out worker still runs");

  const p = fileAccess.runInWorker("slow-2", "search_text", args, opts);
  await sleep(200);
  await main.invoke("tools:cancel", "slow-2");
  r = await p;
  assert.deepEqual([r.ok, r.summary, r.stopped, r.text], [false, "Stopped", true, "Stopped by the user."]);
  await sleep(100);
  assert.ok(await cpuWhileIdle(600) < 300, "the stopped worker still runs");
  await main.invoke("tools:cancel", "slow-2"); // already over: nothing happens
  await main.invoke("tools:cancel", "nope");
});

// ---------- long results ----------

test("cutMiddle keeps the start and the end of a long result, at line breaks, and says how much it cut", () => {
  const { cutMiddle } = fileAccess;
  assert.equal(cutMiddle("short", 100), "short");
  const lines = [];
  for (let k = 0; k < 2000; k++) lines.push("line " + k + " " + "x".repeat(40));
  lines.push("[Stopped at the result limit. Give a narrower path or pattern to see the rest.]");
  const text = lines.join("\n");
  const out = cutMiddle(text, 40000);
  assert.ok(out.length <= 40000, String(out.length));
  const m = /\n\[\.\.\. (\d+) characters cut here \.\.\.\]\n/.exec(out);
  assert.ok(m, "no cut line");
  const head = out.slice(0, m.index);
  const tail = out.slice(m.index + m[0].length);
  assert.ok(text.startsWith(head + "\n"), "the start ends at a line break");
  assert.ok(text.endsWith("\n" + tail), "the end starts at a line break");
  // At least the last 2,000 characters, to the line start before them (see the next test).
  assert.ok(tail.length >= 2000 && tail.length <= 3000, String(tail.length));
  assert.ok(tail.endsWith("[Stopped at the result limit. Give a narrower path or pattern to see the rest.]"));
  assert.equal(Number(m[1]), text.length - head.length - tail.length);

  // One long line of pictographs (two UTF-16 units each): no cut splits a pair.
  const face = String.fromCodePoint(0x1f600);
  const wide = face.repeat(30000);
  for (const [limit, tailChars] of [[40000, 2000], [40001, 1999], [39999, 2001]]) {
    const cut = cutMiddle(wide, limit, tailChars);
    assert.ok(cut.length <= limit, limit + ": " + cut.length);
    assert.ok(cut.isWellFormed(), limit + ": a surrogate pair was split");
    const k = cut.indexOf("\n[... ");
    const end = cut.indexOf(" characters cut here ...]\n", k) + " characters cut here ...]\n".length;
    assert.ok(k > 0 && end > k, limit);
    assert.equal(cut.slice(0, k), face.repeat(k / 2), limit + ": the start");
    assert.equal(cut.slice(end), face.repeat((cut.length - end) / 2), limit + ": the end");
  }
});

test("a result cut here and cut again by the page has one cut line, which counts both cuts, and keeps its closing note", () => {
  const page = require("../fileaccess.js");
  const LINE = /\n?\[\.\.\. (\d+) characters cut here \.\.\.\]\n?/g;
  const makers = {
    "300-character lines": (i) => "line " + String(i).padStart(4, "0") + " " + "x".repeat(290),
    "700-character lines": (i) => "row " + i + " " + "y".repeat(690),
    "1,500-character lines": (i) => "r" + i + " " + "z".repeat(1500),
  };
  const note = "[Stopped at the result limit. Give a narrower path or pattern to see the rest.]";
  const texts = { "no line breaks": "q".repeat(50000) + note };
  for (const [what, line] of Object.entries(makers)) {
    const lines = [];
    for (let i = 0, n = 0; n < 60000; i++) { lines.push(line(i)); n += lines[i].length + 1; }
    texts[what] = lines.join("\n") + "\n" + note;
  }
  for (const [what, text] of Object.entries(texts)) {
    const once = fileAccess.cutMiddle(text, fileAccess.MAX_RESULT_CHARS);
    const twice = page.cutMiddle(once, page.KEEP_CHARS);
    const counts = [...twice.matchAll(LINE)].map((m) => Number(m[1]));
    assert.equal(counts.length, 1, what + ": " + JSON.stringify(twice.slice(twice.indexOf("[... ") - 40, twice.lastIndexOf("[... ") + 60)));
    assert.ok(twice.length <= page.KEEP_CHARS, what);
    assert.ok(twice.endsWith(note), what);
    // What is shown and what the line says was cut add up to the whole, exactly: the line
    // breaks around this process's line were not in the text, and are not counted.
    const shown = twice.replace(LINE, "").length;
    assert.equal(shown + counts[0], text.length, what);
    // The page keeps at least as much of the end as this process does.
    const end = twice.slice(twice.indexOf("\n", twice.indexOf("[... ")) + 1);
    assert.ok(end.length >= 2000 && text.endsWith(end), what + ": an end of " + end.length);
  }
});

test("a result over the limit is cut in the middle, so the tool's closing note reaches the model", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-long-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sub = path.join(dir, "a-fairly-long-folder-name-for-project-notes", "another-level-of-subfolders-2026");
  fs.mkdirSync(sub, { recursive: true });
  for (let i = 0; i < 120; i++) {
    fs.writeFileSync(path.join(sub, "meeting-notes-and-action-items-" + String(i).padStart(3, "0") + ".md"),
      "needle " + "lorem ipsum dolor sit amet ".repeat(14) + "\n");
  }
  setConfig({ enabled: true, ask: true, roots: [dir] });
  const whole = await require("../filetools").runTool("search_text", { query: "needle" }, { roots: [dir], denyDirs: [] });
  assert.ok(whole.text.length > fileAccess.MAX_RESULT_CHARS, "the search should send more than the limit");
  const note = whole.text.split("\n").pop();
  assert.match(note, /^\[Stopped at the result limit/);
  const r = await main.invoke("tools:run", { runId: "long-1", name: "search_text", args: { query: "needle" } });
  assert.ok(r.text.length <= fileAccess.MAX_RESULT_CHARS, String(r.text.length));
  assert.ok(r.text.endsWith("\n" + note), "the closing note is lost");
  assert.match(r.text, /\n\[\.\.\. \d+ characters cut here \.\.\.\]\n/);
  assert.ok(r.text.startsWith(whole.text.slice(0, 1000)));
});

// ---------- Stop during a check, commands and web pages ----------

test("a check sent with a run id of its own can be stopped through tools:cancel", async () => {
  setConfig(ON);
  // Stop comes while the check's worker is still starting.
  const p = main.invoke("tools:check", { runId: "chk-1", name: "read_file", args: { path: "notes.txt" } });
  assert.equal(fileAccess.anyRunning(), true);
  await main.invoke("tools:cancel", "chk-1");
  const r = await p;
  assert.deepEqual([r.ok, r.error, r.text, r.summary, r.card], [false, "Stopped by the user.", "Stopped by the user.", "Stopped", undefined]);
  await sleep(50);
  assert.equal(fileAccess.anyRunning(), false);
  // Not stopped, the same check answers as before; the id does not outlive it.
  const ok = await main.invoke("tools:check", { runId: "chk-2", name: "read_file", args: { path: "notes.txt" } });
  assert.equal(ok.ok, true);
  assert.equal(ok.card.path, path.join(folder, "notes.txt"));
  await sleep(50);
  assert.equal(fileAccess.anyRunning(), false);
});

const SHELL_ON = with_({ shell: true, askShell: true });

test("run_command through tools:check, tools:run and tools:cancel, with commands on", async () => {
  setConfig(SHELL_ON);
  const c = await main.invoke("tools:check", { name: "run_command", args: { command: "echo hello-from-the-shell" } });
  assert.equal(c.ok, true, c.text);
  assert.deepEqual(Object.keys(c.card).sort(), ["command", "cwd", "shell", "timeoutSec", "tool"]);
  assert.deepEqual([c.card.tool, c.card.command, c.card.cwd, c.card.timeoutSec], ["run_command", "echo hello-from-the-shell", folder, 60]);
  assert.equal(typeof c.card.shell, "string");
  assert.deepEqual(c.expect, { cwd: folder });

  let r = await main.invoke("tools:run", { runId: "sh-1", name: "run_command", args: { command: "echo hello-from-the-shell" }, expect: c.expect });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /^Exit code 0 after /);
  assert.match(r.text, /hello-from-the-shell/);

  // A long command, stopped: its process tree is ended at once.
  const t0 = Date.now();
  const p = main.invoke("tools:run", { runId: "sh-2", name: "run_command", args: { command: "sleep 30" } });
  await sleep(1000);
  await main.invoke("tools:cancel", "sh-2");
  r = await p;
  assert.deepEqual([r.ok, r.stopped, r.summary], [false, true, "Stopped"]);
  assert.ok(Date.now() - t0 < 15000, "took " + (Date.now() - t0) + " ms");
  assert.equal(fileAccess.anyRunning(), false);
});

test("fetch_url through tools:check and tools:run, with the web on: this computer's addresses are refused without any network", async () => {
  setConfig({ web: true, askWeb: true });
  let c = await main.invoke("tools:check", { name: "fetch_url", args: { url: "example.com/docs?page=2", start: 100 } });
  assert.equal(c.ok, true, c.text);
  assert.deepEqual(c.card, { tool: "fetch_url", url: "https://example.com/docs?page=2", host: "example.com", start: 100 });
  for (const url of ["http://127.0.0.1/status", "localhost:3000/x"]) {
    c = await main.invoke("tools:check", { name: "fetch_url", args: { url } });
    assert.equal(c.ok, false, url);
    assert.equal(c.card, undefined, url);
    assert.match(c.text, /^Error: .*(127\.0\.0\.1|localhost)/, url);
  }
  // With asking off there is no check: the run, in the worker, refuses it too.
  const r = await main.invoke("tools:run", { runId: "web-1", name: "fetch_url", args: { url: "http://127.0.0.1/status" } });
  assert.deepEqual([r.ok, r.stopped], [false, false]);
  assert.match(r.text, /127\.0\.0\.1/);
});

test("fetch_url: the card shows the address and the start the run uses, whatever names and forms the arguments take", async (t) => {
  const web = require("../webtools");
  // A page of 40,000 characters from a server on this computer, which the run (fetchUrl, as the
  // worker calls it) reaches under a made-up public name through a stand-in for DNS.
  const page = ("0123456789".repeat(9) + "abcdefgh\n").repeat(400);
  const server = require("http").createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(page);
  });
  const port = await listen(server);
  t.after(() => close(server));
  const lookup = (host, options, cb) => {
    if (host !== "card.example") {
      const e = new Error("getaddrinfo ENOTFOUND " + host);
      e.code = "ENOTFOUND";
      process.nextTick(cb, e);
    } else if (options && options.all) process.nextTick(cb, null, [{ address: "127.0.0.1", family: 4 }]);
    else process.nextTick(cb, null, "127.0.0.1", 4);
  };
  const run = (args) => web.fetchUrl(args, { lookup, allowPrivate: true, timeoutMs: 5000 });
  setConfig({ web: true, askWeb: true });
  const url = "http://card.example:" + port + "/page";
  const shapes = [
    { url, start_char: 300 },
    { url, start: "16,000" },
    { url, start: 0, offset: 500 },
    { link: url, offset: "1_000" },
    JSON.stringify({ href: url, start: 700 }), // the arguments as a JSON string
  ];
  for (const args of shapes) {
    const c = await main.invoke("tools:check", { runId: "chk-web", name: "fetch_url", args });
    assert.equal(c.ok, true, c.text);
    // tools:run hands the worker the arguments as an object.
    const r = await run(typeof args === "string" ? JSON.parse(args) : args);
    assert.equal(r.ok, true, r.text);
    const used = /^URL: (\S+)/.exec(r.text)[1];
    const from = /\[The whole page, /.test(r.text) ? 0 : Number(/\[Characters (\d+)-/.exec(r.text)[1]);
    assert.deepEqual([c.card.url, c.card.start], [used, from], JSON.stringify(args));
  }
  // A start that is not a number, or no address: the check refuses it in the run's own words.
  for (const args of [{ url, start: "abc" }, { url, offset: "12 pages" }, { start: 5 }]) {
    const c = await main.invoke("tools:check", { runId: "chk-web", name: "fetch_url", args });
    const r = await run(args);
    assert.equal(c.ok, false, JSON.stringify(args));
    assert.deepEqual([c.text, c.summary], [r.text, r.summary], JSON.stringify(args));
  }
});

test("an error a tool gives keeps its own short summary on the check, as on the run", async () => {
  setConfig(SHELL_ON);
  const c = await main.invoke("tools:check", { name: "run_command", args: { command: "  " } });
  assert.deepEqual([c.ok, c.text, c.summary], [false, "Error: The command is empty.", "Empty command"]);
  const r = await main.invoke("tools:run", { runId: "sum-1", name: "run_command", args: { command: "  " } });
  assert.deepEqual([r.ok, r.text, r.summary], [c.ok, c.text, c.summary]);
});

test("run_command runs only in the folder its approval card showed", async (t) => {
  const a = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-cwd-a-")));
  const b = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-cwd-b-")));
  t.after(() => { for (const d of [a, b]) fs.rmSync(d, { recursive: true, force: true }); });
  setConfig({ enabled: true, ask: true, roots: [a, b], shell: true });
  const args = { command: "echo x > marker.txt" };
  const c = await main.invoke("tools:check", { name: "run_command", args });
  assert.deepEqual([c.card.cwd, c.expect], [a, { cwd: a }]);

  // The first folder is taken out of the list while the card waits: the command would now
  // start in the other one, so nothing runs.
  await main.invoke("tools:remove-root", a);
  let r = await main.invoke("tools:run", { runId: "cwd-1", name: "run_command", args, expect: c.expect });
  assert.deepEqual([r.ok, r.summary], [false, "Folder changed"]);
  assert.ok(r.text.includes(a) && r.text.includes(b), r.text);
  assert.match(r.text, /nothing was run/);
  assert.ok(!fs.existsSync(path.join(a, "marker.txt")) && !fs.existsSync(path.join(b, "marker.txt")));

  // Asked about and run in the same folder: it runs there.
  const c2 = await main.invoke("tools:check", { name: "run_command", args });
  assert.deepEqual(c2.expect, { cwd: b });
  r = await main.invoke("tools:run", { runId: "cwd-2", name: "run_command", args, expect: c2.expect });
  assert.equal(r.ok, true, r.text);
  assert.ok(fs.existsSync(path.join(b, "marker.txt")));
  // An expect that is not a folder name refuses too; no expect at all (asking off, no card) runs.
  r = await main.invoke("tools:run", { runId: "cwd-3", name: "run_command", args: { command: "echo hi" }, expect: { cwd: 5 } });
  assert.equal(r.summary, "Folder changed");
  r = await main.invoke("tools:run", { runId: "cwd-4", name: "run_command", args: { command: "echo hi" } });
  assert.equal(r.ok, true, r.text);
});

test("run_command: the card's folder in another letter case is the same folder on Windows", { skip: process.platform !== "win32" }, async (t) => {
  setConfig(SHELL_ON);
  const r = await main.invoke("tools:run", { runId: "cwd-5", name: "run_command", args: { command: "echo hi" }, expect: { cwd: folder.toUpperCase() + "\\" } });
  assert.equal(r.ok, true, r.text);
});

test("looking at the chosen folders for commands does not block the main process, and a folder that does not answer is passed over", async (t) => {
  // The first folder stands for a share that does not answer: looking at it takes long.
  const slow = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-slowshare-")));
  t.after(() => fs.rmSync(slow, { recursive: true, force: true }));
  let delay = 1500;
  const realStatSync = fs.statSync;
  const realStat = fs.promises.stat;
  fs.statSync = function (p, ...rest) {
    if (String(p) === slow) { const end = Date.now() + delay; while (Date.now() < end) { /* waits */ } }
    return realStatSync.call(this, p, ...rest);
  };
  fs.promises.stat = function (p, ...rest) {
    if (String(p) === slow) return sleep(delay).then(() => realStat.call(this, p, ...rest));
    return realStat.call(this, p, ...rest);
  };
  t.after(() => { fs.statSync = realStatSync; fs.promises.stat = realStat; });
  setConfig({ enabled: true, ask: true, roots: [slow, folder], shell: true });

  let last = Date.now();
  let worst = 0;
  const tick = setInterval(() => { const now = Date.now(); worst = Math.max(worst, now - last); last = now; }, 10);
  const s = await main.invoke("tools:get");
  await sleep(100); // a block that ended just now shows in the next tick
  clearInterval(tick);
  assert.ok(worst < 500, "the main process was blocked for " + worst + " ms");
  assert.equal(s.shellCwd, slow); // it answered within the wait

  delay = 4000; // longer than the wait (2 s): the next folder is used
  const t0 = Date.now();
  const c = await main.invoke("tools:check", { name: "run_command", args: { command: "echo hi" } });
  assert.equal(c.card.cwd, folder);
  assert.ok(Date.now() - t0 < 3500, "took " + (Date.now() - t0) + " ms");
});

test("commands do not wait for a later chosen folder that does not answer: the first folder that is there decides at once", async (t) => {
  const share = tempFolder(t, "llmchat-later-share-");
  slowFolder(t, share, 4000);
  setConfig({ enabled: true, ask: true, roots: [folder, share], shell: true, askShell: true });
  const args = { command: "echo hi" };
  let t0 = Date.now();
  const c = await main.invoke("tools:check", { runId: "chk-later", name: "run_command", args });
  const checkMs = Date.now() - t0;
  assert.equal(c.ok, true, c.text);
  assert.deepEqual([c.card.cwd, c.expect], [folder, { cwd: folder }]);
  assert.ok(checkMs < 1000, "the card waited " + checkMs + " ms");
  const r = await main.invoke("tools:run", { runId: "later-1", name: "run_command", args, expect: c.expect });
  assert.equal(r.ok, true, r.text);
  // The run looks at the folders again, and does not wait for the share either. (Timed with a
  // command refused before any shell starts, so only the looking counts.)
  t0 = Date.now();
  const refused = await main.invoke("tools:run", { runId: "later-2", name: "run_command", args: { command: " " }, expect: c.expect });
  const runMs = Date.now() - t0;
  assert.equal(refused.summary, "Empty command");
  assert.ok(runMs < 1000, "the run waited " + runMs + " ms");
});

// ---------- the run does what its card showed (contract C1), and writable folders (C6) ----------

test("a write runs only on the file its approval card showed: 'Can write' unticked on that folder while the card waits refuses it, and nothing is written", async (t) => {
  const a = tempFolder(t, "llmchat-c1a-");
  const b = tempFolder(t, "llmchat-c1b-");
  setConfig({ enabled: true, ask: true, roots: [a, b], writable: [a, b] });
  const args = { path: "x.md", content: "# Notes\n" };
  const c = await main.invoke("tools:check", { name: "write_file", args });
  assert.equal(c.ok, true, c.text);
  assert.equal(c.card.path, path.join(a, "x.md"));
  assert.deepEqual(c.expect, { exists: false, path: path.join(a, "x.md") });

  // The same path would now lead to B: the run refuses, naming both files.
  await main.invoke("tools:set", { writable: { path: a, on: false } });
  let r = await main.invoke("tools:run", { runId: "c1-w1", name: "write_file", args, expect: c.expect });
  assert.deepEqual([r.ok, r.stopped], [false, false]);
  assert.match(r.text, /target changed after the user was asked/);
  assert.ok(r.text.includes(path.join(a, "x.md")) && r.text.includes(path.join(b, "x.md")), r.text);
  assert.deepEqual([fs.readdirSync(a), fs.readdirSync(b)], [[], []]);

  // A card for A's file by its full path: A is read-only by the time of the run.
  const full = { path: path.join(a, "y.md"), content: "y\n" };
  await main.invoke("tools:set", { writable: { path: a, on: true } });
  const c2 = await main.invoke("tools:check", { name: "write_file", args: full });
  assert.equal(c2.ok, true, c2.text);
  await main.invoke("tools:set", { writable: { path: a, on: false } });
  r = await main.invoke("tools:run", { runId: "c1-w2", name: "write_file", args: full, expect: c2.expect });
  assert.equal(r.ok, false);
  assert.match(r.text, /read-only for the model/);
  assert.deepEqual([fs.readdirSync(a), fs.readdirSync(b)], [[], []]);

  // Nothing changed while the card waited: the run writes the card's file.
  await main.invoke("tools:set", { writable: { path: a, on: true } });
  const c3 = await main.invoke("tools:check", { name: "write_file", args });
  r = await main.invoke("tools:run", { runId: "c1-w3", name: "write_file", args, expect: c3.expect });
  assert.equal(r.ok, true, r.text);
  assert.equal(fs.readFileSync(path.join(a, "x.md"), "utf8"), "# Notes\n");
  assert.deepEqual(fs.readdirSync(b), []);
});

test("a read runs only on what its approval card showed: a folder taken out of the list or gone while the card waits refuses it, and nothing is read", async (t) => {
  const base = tempFolder(t, "llmchat-c1r-");
  const a = path.join(base, "A");
  const b = path.join(base, "B");
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  fs.writeFileSync(path.join(a, "notes.txt"), "A's notes\n");
  fs.writeFileSync(path.join(b, "notes.txt"), "B's private notes\n");
  const both = { enabled: true, ask: true, roots: [a, b] };
  const args = { path: "notes.txt" };
  const refused = (r, shown, now) => {
    assert.deepEqual([r.ok, r.stopped, r.summary], [false, false, "Target changed"], r.text);
    assert.equal(r.text, "Error: The target changed after the user was asked: the card showed " + shown + ", but the call now leads to " + now +
      " (the folders in Settings may have changed). Nothing was read. Call the tool again if it is still needed.");
  };

  // A is taken out of the list while the card for A's file waits.
  setConfig(both);
  let c = await main.invoke("tools:check", { runId: "chk-r1", name: "read_file", args });
  assert.deepEqual([c.card.path, c.expect], [path.join(a, "notes.txt"), { path: path.join(a, "notes.txt") }]);
  await main.invoke("tools:remove-root", a);
  let r = await main.invoke("tools:run", { runId: "r1", name: "read_file", args, expect: c.expect });
  refused(r, path.join(a, "notes.txt"), path.join(b, "notes.txt"));

  // A goes away (an offline drive) with the settings unchanged.
  setConfig(both);
  c = await main.invoke("tools:check", { runId: "chk-r2", name: "read_file", args });
  fs.renameSync(a, a + "-away");
  try {
    r = await main.invoke("tools:run", { runId: "r2", name: "read_file", args, expect: c.expect });
  } finally {
    fs.renameSync(a + "-away", a);
  }
  refused(r, path.join(a, "notes.txt"), path.join(b, "notes.txt"));

  // With no path, the card shows the folders searched; a folder taken out changes that too.
  c = await main.invoke("tools:check", { runId: "chk-r3", name: "search_text", args: { query: "notes" } });
  assert.deepEqual(c.expect, { folders: [a, b] });
  await main.invoke("tools:remove-root", b);
  r = await main.invoke("tools:run", { runId: "r3", name: "search_text", args: { query: "notes" }, expect: c.expect });
  refused(r, "the folders " + a + ", " + b, "the folders " + a);

  // Nothing changed while the card waited: it reads what the card showed.
  setConfig(both);
  c = await main.invoke("tools:check", { runId: "chk-r4", name: "read_file", args });
  r = await main.invoke("tools:run", { runId: "r4", name: "read_file", args, expect: c.expect });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /1: A's notes/);
  // No card (asking is off): it reads what the path leads to now, as before.
  setConfig({ enabled: true, ask: false, roots: [b, a] });
  r = await main.invoke("tools:run", { runId: "r5", name: "read_file", args });
  assert.match(r.text, /1: B's private notes/);
  assert.equal(fileAccess.anyRunning(), false);
});

test("a read's card in another letter case and with / is the same file on Windows", { skip: process.platform !== "win32" }, async () => {
  setConfig(ON);
  const shown = path.join(folder, "notes.txt").toUpperCase().replace(/\\/g, "/");
  const r = await main.invoke("tools:run", { runId: "r6", name: "read_file", args: { path: "notes.txt" }, expect: { path: shown } });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /1: alpha/);
});

test("a read whose second look at its target runs out of time reads nothing: the folder its card showed may be offline", async (t) => {
  const base = tempFolder(t, "llmchat-c1t-");
  const a = path.join(base, "A");
  const b = path.join(base, "B");
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  fs.writeFileSync(path.join(a, "notes.txt"), "A's notes\n");
  fs.writeFileSync(path.join(b, "notes.txt"), "B's private notes\n");
  setConfig({ enabled: true, ask: true, roots: [a, b] });
  // The second look gets 1 ms, as when an offline share holds it up: the read could then pass
  // over that folder and read B's file, so it does not run.
  const r = await fileAccess.runRead("rt1", "read_file", { path: "notes.txt" }, fileAccess.load(), { path: path.join(a, "notes.txt") }, 1);
  assert.deepEqual([r.ok, r.summary], [false, "Timed out"], r.text);
  assert.equal(r.text, "Error: The target could not be checked again in time (a chosen folder may be slow or offline), so it may not be " +
    "what the user was asked about. Nothing was read. Call the tool again if it is still needed.");
  assert.equal(fileAccess.anyRunning(), false);
});

// A tool's worker is a new thread for every call, so it cannot remember that a folder did not
// answer; its own look at one would hold another thread of the process's pool (four) each time.
// The main process makes one look per folder and tells the workers which folders are late.
test("a chosen folder whose look has been under way for over two seconds is passed over by every tool call, without a look of its own", { timeout: 20000 }, async (t) => {
  const share = tempFolder(t, "llmchat-late-share-");
  const real = fs.promises.stat;
  let mainLooks = 0;
  fs.promises.stat = function (p, ...rest) {
    // the main process's own look: slow the first time, quick after that
    if (String(p) === share && ++mainLooks === 1) return sleep(3500).then(() => real.call(this, p, ...rest));
    return real.call(this, p, ...rest);
  };
  t.after(() => { fs.promises.stat = real; });
  setConfig({ enabled: true, ask: false, roots: [share, folder] });
  const read = (id) => main.invoke("tools:run", { runId: id, name: "read_file", args: { path: path.join(folder, "notes.txt") } });
  const late = /Chosen folders not used in this call: .*llmchat-late-share-\S* \(did not answer within 2 seconds/;
  // Calls that come while the look is under way wait for it together, for what is left of its two
  // seconds, and their workers are told the folder is late before they start: not one of them
  // has a look of its own at it (the worker would find this folder, which is only slow in the
  // main process, and use it, so the note on every one of them shows it was not looked at).
  const t0 = Date.now();
  const during = await Promise.all(["late-1", "late-2", "late-3", "late-4"].map(read));
  assert.ok(Date.now() - t0 >= 1800, "the calls waited for the look: " + (Date.now() - t0) + " ms");
  during.forEach((r, i) => {
    assert.equal(r.ok, true, r.text);
    assert.match(r.text, late, "call " + (i + 1));
  });
  // Once two seconds have gone by, a call passes the folder over at once.
  const t1 = Date.now();
  for (const id of ["late-5", "late-6"]) {
    const r = await read(id);
    assert.equal(r.ok, true, r.text);
    assert.match(r.text, late, id);
  }
  assert.ok(Date.now() - t1 < 1500, "passed over at once: " + (Date.now() - t1) + " ms");
  const check = await main.invoke("tools:check", { name: "read_file", args: { path: path.join(folder, "notes.txt") } });
  assert.equal(check.ok, true);
  assert.equal(mainLooks, 1, "one look at the folder, however many calls");
  await sleep(1700); // the look ends: the folder answered, so it is used again
  const back = await read("late-7");
  assert.doesNotMatch(back.text, /Chosen folders not used/);
});

test("Stop and stopAll end a call that waits for a chosen folder's look at once, before any worker starts", { timeout: 20000 }, async (t) => {
  const share = tempFolder(t, "llmchat-late-stop-");
  const real = fs.promises.stat;
  fs.promises.stat = function (p, ...rest) {
    if (String(p) === share) return sleep(4000).then(() => real.call(this, p, ...rest)); // the main process's own look
    return real.call(this, p, ...rest);
  };
  t.after(() => { fs.promises.stat = real; });
  const target = path.join(folder, "never-written.txt");
  setConfig({ enabled: true, ask: false, askWrite: false, roots: [share, folder], writable: [folder] });
  const readArgs = { path: path.join(folder, "notes.txt") };
  const stopped = async (id, name, args, why) => {
    const t0 = Date.now();
    const call = main.invoke("tools:run", { runId: id, name, args });
    await sleep(150);
    assert.equal(fileAccess.anyRunning(), true, id + ": the call is waiting");
    if (why === "user") await main.invoke("tools:cancel", id);
    else await fileAccess.stopAll();
    const r = await call;
    assert.ok(Date.now() - t0 < 1500, id + ": ended at once: " + (Date.now() - t0) + " ms");
    assert.equal(fileAccess.anyRunning(), false, id + ": nothing is left running");
    return r;
  };
  let r = await stopped("ws-1", "read_file", readArgs, "user");
  assert.deepEqual([r.ok, r.stopped, r.text], [false, true, "Stopped by the user."]);
  r = await stopped("ws-2", "write_file", { path: target, content: "x\n" }, "user");
  assert.deepEqual([r.ok, r.stopped, r.text], [false, true, "Stopped by the user. Nothing was written."]);
  assert.equal(fs.existsSync(target), false, "nothing was written");
  r = await stopped("ws-3", "read_file", readArgs, "app");
  assert.deepEqual([r.ok, r.interrupted], [false, true]);
  assert.match(r.text, /^Interrupted/);
  // Not stopped: it runs when the wait is over.
  const ok = await main.invoke("tools:run", { runId: "ws-4", name: "read_file", args: readArgs });
  assert.equal(ok.ok, true, ok.text);
  assert.match(ok.text, /1: alpha/);
});

test("run_command: Files turned off while the card waits refuses the run, which would start in the home folder", async (t) => {
  const a = tempFolder(t, "llmchat-c1sh-");
  setConfig({ enabled: true, ask: true, roots: [a], shell: true, askShell: true });
  const args = { command: "echo hi" };
  const c = await main.invoke("tools:check", { name: "run_command", args });
  assert.deepEqual([c.card.cwd, c.expect], [a, { cwd: a }]);
  await main.invoke("tools:set", { enabled: false });
  const r = await main.invoke("tools:run", { runId: "c1-sh1", name: "run_command", args, expect: c.expect });
  assert.deepEqual([r.ok, r.summary], [false, "Folder changed"]);
  assert.ok(r.text.includes(a) && r.text.includes(os.homedir()), r.text);
  assert.match(r.text, /nothing was run/);
});

test("writes: a relative path is the file read_file finds, else a new file in the first writable folder of the list; a read-only folder inside a writable one stays read-only", async (t) => {
  const base = tempFolder(t, "llmchat-c6-");
  const a = path.join(base, "ProjectA");
  const b = path.join(base, "ProjectB");
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  fs.writeFileSync(path.join(a, "README.md"), "version 1 (A)\n");
  fs.writeFileSync(path.join(b, "README.md"), "version 1 (B)\n");
  fs.writeFileSync(path.join(b, "only-b.txt"), "b\n");
  setConfig({ enabled: true, ask: true, roots: [a, b] });

  // "Can write" ticked on B first, then on A: the list's order counts, not the order of ticking.
  await main.invoke("tools:set", { writable: { path: b, on: true } });
  const s = await main.invoke("tools:set", { writable: { path: a, on: true } });
  assert.deepEqual(s.roots.map((x) => [x.path, x.writable]), [[a, true], [b, true]]);
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, "utf8")).writable, [a, b]);
  const c = await main.invoke("tools:check", { name: "write_file", args: { path: "todo.txt", content: "x\n" } });
  assert.equal(c.card.path, path.join(a, "todo.txt"));

  // Only B writable. read_file reads A's README.md, so edit_file means that one too: refused,
  // and B's copy is not edited in its place.
  await main.invoke("tools:set", { writable: { path: a, on: false } });
  let r = await main.invoke("tools:run", { runId: "c6-1", name: "read_file", args: { path: "README.md" } });
  assert.ok(r.text.includes(path.join(a, "README.md")), r.text);
  r = await main.invoke("tools:run", { runId: "c6-2", name: "edit_file", args: { path: "README.md", old_text: "version 1", new_text: "version 2" } });
  assert.equal(r.ok, false);
  assert.match(r.text, /read-only for the model/);
  assert.ok(r.text.includes(a), r.text);
  assert.equal(fs.readFileSync(path.join(a, "README.md"), "utf8"), "version 1 (A)\n");
  assert.equal(fs.readFileSync(path.join(b, "README.md"), "utf8"), "version 1 (B)\n");
  // A file only B has is edited there, and a new file goes to B.
  r = await main.invoke("tools:run", { runId: "c6-3", name: "edit_file", args: { path: "only-b.txt", old_text: "b", new_text: "bb" } });
  assert.equal(r.ok, true, r.text);
  assert.equal(fs.readFileSync(path.join(b, "only-b.txt"), "utf8"), "bb\n");
  r = await main.invoke("tools:run", { runId: "c6-4", name: "write_file", args: { path: "todo.txt", content: "x\n" } });
  assert.equal(r.ok, true, r.text);
  assert.ok(fs.existsSync(path.join(b, "todo.txt")) && !fs.existsSync(path.join(a, "todo.txt")));

  // Nested chosen folders: proj may be written, proj/data (chosen too, "Can write" off) not.
  const proj = path.join(base, "proj");
  const data = path.join(proj, "data");
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, "results.csv"), "id,value\n1,0.5\n");
  setConfig({ enabled: true, ask: true, roots: [proj, data], writable: [proj] });
  const refused = [
    ["edit_file", { path: path.join(data, "results.csv"), old_text: "0.5", new_text: "0.9" }],
    ["edit_file", { path: "data/results.csv", old_text: "0.5", new_text: "0.9" }],
    ["write_file", { path: path.join(data, "new", "x.txt"), content: "x\n" }],
  ];
  for (const [name, args] of refused) {
    for (const channel of ["tools:check", "tools:run"]) {
      r = await main.invoke(channel, { runId: "c6-n", name, args });
      assert.equal(r.ok, false, channel + " " + JSON.stringify(args));
      assert.match(r.text, /read-only for the model/, channel);
      assert.ok(r.text.includes(data), r.text);
    }
  }
  assert.equal(fs.readFileSync(path.join(data, "results.csv"), "utf8"), "id,value\n1,0.5\n");
  assert.ok(!fs.existsSync(path.join(data, "new")));
  r = await main.invoke("tools:run", { runId: "c6-5", name: "write_file", args: { path: path.join(proj, "notes.txt"), content: "n\n" } });
  assert.equal(r.ok, true, r.text);
});

// ---------- the page tests' stand-in for the check ----------
// The page tests (page-tools.test.js) answer the page's checks with defaultCheck in
// test/helpers/page.js, which works the answer out from the arguments alone. It has to give
// what tools:check gives, or those tests show cards and send runs that the app never would.

test("the page tests' stand-in for tools:check (test/helpers/page.js defaultCheck) gives the fields the real check gives, for every tool", async (t) => {
  const { defaultCheck } = require("./helpers/page");
  const dir = tempFolder(t, "llmchat-stand-in-");
  fs.writeFileSync(path.join(dir, "notes.txt"), "alpha\nbeta\n");
  // The Office files the Office tools check (they must be there, and be what their name says).
  fs.writeFileSync(path.join(dir, "d.docx"), require("../docx").buildDocx("hi"));
  fs.writeFileSync(path.join(dir, "x.xlsx"), require("../xlsx").buildXlsx("a,b\n1,2"));
  fs.writeFileSync(path.join(dir, "p.pptx"), require("../pptx").buildPptx("# Title\n\nbody"));
  setConfig({ enabled: true, ask: true, roots: [dir], writable: [dir], askWrite: true, web: true, askWeb: true, shell: true, askShell: true });
  const cases = [
    ["list_directory", {}],
    ["list_directory", { path: "." }],
    ["find_files", { pattern: "*.txt" }],
    ["search_text", { query: "alpha" }],
    ["read_file", { path: "notes.txt" }],
    ["read_file", { path: "notes.txt", start_line: 2, end_line: 3 }],
    ["write_file", { path: "new.txt", content: "x\n" }],
    ["write_file", { path: "notes.txt", content: "x\n", overwrite: true }],
    ["edit_file", { path: "notes.txt", old_text: "alpha", new_text: "ALPHA" }],
    ["run_command", { command: "echo hi" }],
    ["run_command", { command: "" }],
    ["fetch_url", { url: "https://example.com/a" }],
    ["fetch_url", { url: "example.com/a", start: 5 }],
    ["fetch_url", { link: "https://example.com/a" }],
    ["fetch_url", { url: "http://127.0.0.1/x" }],
    ["fetch_url", {}],
    // The Office tools: their cards have fields of their own, and a replace carries a warning.
    ["read_docx", { path: "d.docx" }],
    ["read_docx", { path: "d.docx", start_line: 1, end_line: 2 }],
    ["write_docx", { path: "new.docx", content: "# Hi\nline\n" }],
    ["write_docx", { path: "d.docx", content: "x", overwrite: true }],
    ["read_xlsx", { path: "x.xlsx" }],
    ["read_xlsx", { path: "x.xlsx", sheet: "Sheet1", range: "A1:B2" }],
    ["read_xlsx", {}],
    ["read_pptx", { path: "p.pptx" }],
    ["read_pptx", { path: "p.pptx", slide: 1 }],
    ["read_pptx", {}],
    ["write_xlsx", { path: "n.xlsx", content: "a,b\n1,2" }],
    ["write_xlsx", { path: "x.xlsx", content: "a,b\n1,2", overwrite: true }],
    ["write_pptx", { path: "n.pptx", content: "# T\n\nb" }],
    ["write_pptx", { path: "p.pptx", content: "# T\n\nb", overwrite: true }],
  ];
  // Whether it passed; the card's and the run's expected fields, each with its type; and the
  // card's values that both work out from the arguments alone (paths and folders differ).
  const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
  const fields = (o) => (o && typeof o === "object" ? Object.fromEntries(Object.keys(o).sort().map((k) => [k, typeOf(o[k])])) : null);
  const SAME = ["tool", "action", "exists", "command", "timeoutSec", "url", "host", "start", "end", "pattern", "query", "regex"];
  const shape = (r) => ({
    ok: r.ok === true,
    card: fields(r.card),
    values: r.card ? Object.fromEntries(SAME.filter((k) => k in r.card).map((k) => [k, r.card[k]])) : null,
    expect: fields(r.expect),
  });
  const differ = [];
  for (const [name, args] of cases) {
    const req = { runId: "chk-stand-in", name, args };
    const real = shape(await main.invoke("tools:check", JSON.parse(JSON.stringify(req))));
    const fake = shape(defaultCheck(JSON.parse(JSON.stringify(req))));
    if (!isDeepStrictEqual(real, fake)) differ.push(name + " " + JSON.stringify(args) + "\n  tools:check:  " + JSON.stringify(real) + "\n  defaultCheck: " + JSON.stringify(fake));
  }
  assert.ok(!differ.length, "defaultCheck in test/helpers/page.js differs from tools:check in " + differ.length + " of " + cases.length + " cases:\n" + differ.join("\n"));
});

// ---------- Stop during a write (contract C3) ----------
// On a local disk a write takes milliseconds, too short to press Stop in. These tests run in a
// child process with the electron stub's slow disk (see there), which stops a write half way.

const { spawn } = require("child_process");

// Runs scenario(main, fileAccess) in a child Node process loaded with the stub's slow disk,
// and resolves to what the scenario resolves to. The scenario is sent as source text, so it
// uses nothing from this file, and its result must survive JSON.
function inChildWithSlowDisk(scenario) {
  const stub = path.join(__dirname, "helpers", "electron-stub.js");
  const code = [
    "const main = require(" + JSON.stringify(stub) + ").loadMain();",
    "const fileAccess = require(" + JSON.stringify(path.join(__dirname, "..", "fileaccess-main.js")) + ");",
    "(" + scenario.toString() + ")(main, fileAccess).then(",
    "  (r) => process.stdout.write('RESULT=' + JSON.stringify(r), () => process.exit(0)),",
    "  (e) => process.stderr.write(String((e && e.stack) || e), () => process.exit(1)));",
  ].join("\n");
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--require", stub, "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    const timer = setTimeout(() => child.kill(), 60000);
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      const k = out.indexOf("RESULT=");
      if (exitCode !== 0 || k < 0) reject(new Error("the child process failed (exit code " + exitCode + "): " + (err || out).slice(-3000)));
      else resolve(JSON.parse(out.slice(k + "RESULT=".length)));
    });
  });
}

// Stop through tools:run and tools:cancel, as the page does it.
async function stopDuringWrites(main, fileAccess) {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFor = async (ok, ms = 10000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (ok()) return true;
      await sleep(2);
    }
    return ok();
  };
  // Waits without letting the main process handle anything meanwhile.
  const spinUntil = (ok, ms = 10000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) if (ok()) return true;
    return false;
  };
  const sizeOf = (f) => { try { return fs.statSync(f).size; } catch (e) { return -1; } };
  const textOf = (f) => { try { return fs.readFileSync(f, "utf8"); } catch (e) { return null; } };
  await main.ready;
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-c3-")));
  fs.writeFileSync(path.join(main.paths.userData, "file-access.json"), JSON.stringify({ enabled: true, ask: true, roots: [dir], writable: [dir] }));
  const backups = path.join(main.paths.userData, "backups");
  const backupTexts = () => {
    const all = [];
    for (const day of fs.existsSync(backups) ? fs.readdirSync(backups) : []) {
      for (const n of fs.readdirSync(path.join(backups, day))) all.push(fs.readFileSync(path.join(backups, day, n), "utf8"));
    }
    return all;
  };
  const listing = () => fs.readdirSync(dir).sort();
  // A call looks at the chosen folders in the main process before its worker starts
  // (fileaccess-main.js runInWorker), and the worker needs the event loop to start. The cases
  // below that hold the loop up from the start of a call wait for that look first, so that the
  // worker is running when they do. (The microtasks that follow the look create the worker before
  // the timer of waitFor runs again.)
  let runs = 0;
  let looksDone = 0;
  const realStat = fs.promises.stat;
  fs.promises.stat = function (p, ...rest) {
    const r = realStat.call(this, p, ...rest);
    if (String(p) === dir) r.then(() => { looksDone++; }, () => { looksDone++; });
    return r;
  };
  const workerStarted = () => waitFor(() => looksDone >= runs);
  const run = (runId, args) => { runs++; return main.invoke("tools:run", { runId, name: "write_file", args }); };
  const content = "0123456789abcdef\n".repeat(30000);
  const out = { dir, bytes: Buffer.byteLength(content), anyRunningAtStart: fileAccess.anyRunning() };
  process.env.LLMCHAT_SLOW_DISK = "800"; // each write stops half way for 0.8 s

  // (a) Stop after a new file's write started.
  const fNew = path.join(dir, "SLOWWRITE-new.txt");
  let p = run("c3-new", { path: "SLOWWRITE-new.txt", content });
  out.newHalf = await waitFor(() => sizeOf(fNew) > 0);
  await sleep(100); // the commit came before the first byte
  await main.invoke("tools:cancel", "c3-new");
  out.newStillRunning = fileAccess.anyRunning();
  out.newResult = await p;
  out.newSize = sizeOf(fNew);
  out.afterNew = listing();

  // (b) The same while a file is replaced (the new text goes to a temporary file first).
  const fOld = path.join(dir, "SLOWWRITE-old.txt");
  fs.writeFileSync(fOld, "old text\n");
  p = run("c3-old", { path: "SLOWWRITE-old.txt", content, overwrite: true });
  out.oldTmpSeen = await waitFor(() => listing().some((n) => n.endsWith(".tmp")));
  await sleep(100);
  await main.invoke("tools:cancel", "c3-old");
  out.oldResult = await p;
  out.oldReplaced = textOf(fOld) === content;
  out.oldBackedUp = backupTexts().includes("old text\n");
  out.afterOld = listing();

  // (c) Stop before the write started: it is still reading the old file (0.8 s).
  const fKeep = path.join(dir, "SLOWREAD-keep.txt");
  fs.writeFileSync(fKeep, "keep me\n");
  const backupCount = backupTexts().length;
  p = run("c3-keep", { path: "SLOWREAD-keep.txt", content, overwrite: true });
  await sleep(200);
  await main.invoke("tools:cancel", "c3-keep");
  out.keepResult = await p;
  out.keepText = textOf(fKeep);
  out.keepNewBackups = backupTexts().length - backupCount;
  out.afterKeep = listing();

  // (d) Stop handled after the write had started but before the main process saw its commit
  // (its event loop was busy): the commit that was waiting counts, and the write is finished.
  const fRace = path.join(dir, "SLOWWRITE-race.txt");
  p = run("c3-race", { path: "SLOWWRITE-race.txt", content });
  await workerStarted();
  out.raceHalf = spinUntil(() => sizeOf(fRace) > 0);
  main.invoke("tools:cancel", "c3-race");
  out.raceResult = await p;
  out.raceSize = sizeOf(fRace);

  // (d2) The commit was sent just before Stop was decided on, too late to be handled first:
  // the thread is ended, and what it sent before it ended counts. Here the event loop is held
  // up, by an immediate queued just before the Stop, from while the write still reads the old
  // file until its new text is half written; the commit is sent in that time.
  const fCut = path.join(dir, "SLOWREAD-SLOWWRITE-cut.txt");
  fs.writeFileSync(fCut, "old cut\n");
  const tmpCut = () => listing().filter((n) => n.startsWith(".SLOWREAD-SLOWWRITE-cut.txt.") && n.endsWith(".tmp"));
  const halfWritten = () => tmpCut().some((n) => sizeOf(path.join(dir, n)) >= Math.floor(out.bytes / 2));
  p = run("c3-cut", { path: "SLOWREAD-SLOWWRITE-cut.txt", content, overwrite: true });
  await sleep(200); // still reading the old file (0.8 s)
  out.cutTmpBefore = tmpCut().length;
  setImmediate(() => setImmediate(() => { out.cutHalf = spinUntil(halfWritten); }));
  main.invoke("tools:cancel", "c3-cut");
  out.cutResult = await p;
  out.cutText = textOf(fCut);
  // Its temporary file is left behind (the thread was ended in the middle of it).
  out.cutTmpLeft = tmpCut().length;
  for (const n of tmpCut()) {
    try { fs.rmSync(path.join(dir, n), { force: true }); } catch (e) { /* (e) leaves it out */ }
  }

  // (e) The same when the write was over before Stop was handled: the real result. (A new
  // file: on Windows, looking at a file while it is renamed over could make the rename fail.)
  delete process.env.LLMCHAT_SLOW_DISK;
  const fLate = path.join(dir, "late.txt");
  p = run("c3-late", { path: "late.txt", content: "new\n" });
  await workerStarted();
  out.lateWritten = spinUntil(() => textOf(fLate) === "new\n");
  spinUntil(() => false, 500); // long enough for the worker to send its result
  main.invoke("tools:cancel", "c3-late");
  out.lateResult = await p;
  out.afterLate = listing();
  out.anyRunningAtEnd = fileAccess.anyRunning();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* a file of (d2) may still be open */ }
  return out;
}

test("Stop during a write: once the write has started it is finished and says so; before, nothing is written; a write cut off at the last moment says the file may be incomplete", async () => {
  const r = await inChildWithSlowDisk(stopDuringWrites);
  const at = (n) => path.join(r.dir, n);
  const late = "Stop came after the write had started, so it was finished.";
  assert.equal(r.anyRunningAtStart, false);

  // (a) a new file: written whole, and the answer is the real one.
  assert.ok(r.newHalf);
  assert.equal(r.newStillRunning, true); // Stop did not end it half way
  assert.deepEqual([r.newResult.ok, r.newResult.stopped], [true, false], r.newResult.text);
  assert.ok(r.newResult.text.startsWith("Created " + at("SLOWWRITE-new.txt")), r.newResult.text);
  assert.ok(r.newResult.text.endsWith("\n" + late), r.newResult.text);
  assert.equal(r.newSize, r.bytes);
  assert.deepEqual(r.afterNew, ["SLOWWRITE-new.txt"]);

  // (b) a replaced file: the new text, a backup of the old one, no temporary file.
  assert.ok(r.oldTmpSeen);
  assert.deepEqual([r.oldResult.ok, r.oldResult.stopped], [true, false], r.oldResult.text);
  assert.ok(r.oldResult.text.startsWith("Replaced " + at("SLOWWRITE-old.txt")), r.oldResult.text);
  assert.ok(r.oldResult.text.endsWith("\n" + late), r.oldResult.text);
  assert.deepEqual([r.oldReplaced, r.oldBackedUp], [true, true]);
  assert.deepEqual(r.afterOld, ["SLOWWRITE-new.txt", "SLOWWRITE-old.txt"]);

  // (c) before the commit: stopped, and nothing written, backed up or left behind.
  assert.deepEqual(r.keepResult, { ok: false, text: "Stopped by the user. Nothing was written.", summary: "Stopped", stopped: true });
  assert.equal(r.keepText, "keep me\n");
  assert.equal(r.keepNewBackups, 0);
  assert.deepEqual(r.afterKeep, ["SLOWREAD-keep.txt", "SLOWWRITE-new.txt", "SLOWWRITE-old.txt"]);

  // (d) the commit was waiting: the write is finished, and the answer says so.
  assert.ok(r.raceHalf);
  assert.deepEqual([r.raceResult.ok, r.raceResult.stopped], [true, false], r.raceResult.text);
  assert.ok(r.raceResult.text.startsWith("Created " + at("SLOWWRITE-race.txt")), r.raceResult.text);
  assert.ok(r.raceResult.text.endsWith("\n" + late), r.raceResult.text);
  assert.equal(r.raceSize, r.bytes);

  // (d2) the commit came too late to be handled first: the answer says the file may be
  // incomplete, not that nothing was written. (The file is in fact still the old one.) It is
  // not marked stopped, although Stop ended it: the page shows a stopped step as a grey
  // "Stopped", as if nothing had happened.
  assert.equal(r.cutTmpBefore, 0);
  assert.ok(r.cutHalf);
  assert.deepEqual([r.cutResult.ok, r.cutResult.stopped, r.cutResult.summary], [false, false, "Interrupted"], r.cutResult.text);
  assert.equal(r.cutResult.text, "Error: The write was interrupted after it started; " + at("SLOWREAD-SLOWWRITE-cut.txt") +
    " may be incomplete. Check it before using it.");
  assert.equal(r.cutText, "old cut\n");
  // The page, given that answer after the user pressed Stop, shows the step as interrupted.
  const page = await require("./helpers/page").load({
    tools: { enabled: true, ask: true, roots: [{ path: "C:\\notes", exists: true, writable: true }], askWrite: true },
  });
  page.run("window.api").cancelTool = async (id) => { page.log.cancelTool.push(id); }; // answered when the run ends
  await page.send("write cut.txt");
  await page.done([{ id: "c1", name: "write_file", arguments: JSON.stringify({ path: "cut.txt", content: "x" }) }]);
  await page.choose("Allow");
  await page.stop();
  await page.finishRun(r.cutResult);
  await page.waitFor(() => page.conv().messages.some((m) => m.role === "tool"), "the tool result");
  const shown = page.conv().messages.find((m) => m.role === "tool");
  assert.deepEqual([shown.ok, shown.summary, shown.content], [false, "Interrupted", r.cutResult.text]);
  assert.match(page.doc.querySelectorAll(".fa-step")[0].className, /\bfa-err\b/);

  // (e) the result was on its way too: it is the answer.
  assert.ok(r.lateWritten);
  assert.deepEqual([r.lateResult.ok, r.lateResult.stopped], [true, false], r.lateResult.text);
  assert.ok(r.lateResult.text.startsWith("Created " + at("late.txt")), r.lateResult.text);
  assert.ok(r.lateResult.text.endsWith("\n" + late), r.lateResult.text);
  const strayTmp = r.afterLate.filter((n) => n.endsWith(".tmp") && !n.startsWith(".SLOWREAD-SLOWWRITE-cut.txt."));
  assert.deepEqual(strayTmp, []);
  assert.equal(r.anyRunningAtEnd, false);
});

// The limits, through runInWorker and stopAll() directly, and a quit through main.js.
async function writeLimits(main, fileAccess) {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFor = async (ok, ms = 10000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (ok()) return true;
      await sleep(2);
    }
    return ok();
  };
  const sizeOf = (f) => { try { return fs.statSync(f).size; } catch (e) { return -1; } };
  await main.ready;
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-c3l-")));
  const opts = { roots: [dir], writable: [dir], denyDirs: [main.paths.userData], backupDir: path.join(main.paths.userData, "backups"), mode: "run" };
  const write = (id, name, more, ...limits) => fileAccess.runInWorker(id, "write_file", Object.assign({ path: path.join(dir, name), content }, more), opts, ...limits);
  const content = "0123456789abcdef\n".repeat(30000);
  const out = { dir, bytes: Buffer.byteLength(content) };
  process.env.LLMCHAT_SLOW_DISK = "1000";

  // (f) A write that has started is ended at the hard limit only (here 0.3 s instead of 120).
  let t0 = Date.now();
  out.hard = await write("lim-hard", "SLOWWRITE-hard.txt", {}, 30000, 300);
  out.hardMs = Date.now() - t0;
  out.hardSize = sizeOf(path.join(dir, "SLOWWRITE-hard.txt"));

  // (g) The time limit (0.7 s here) does not end a write that has started.
  t0 = Date.now();
  out.time = await write("lim-time", "SLOWWRITE-time.txt", {}, 700);
  out.timeMs = Date.now() - t0;
  out.timeSize = sizeOf(path.join(dir, "SLOWWRITE-time.txt"));

  // (h) Before the write started it does, and the answer says that nothing was written.
  fs.writeFileSync(path.join(dir, "SLOWREAD-slow.txt"), "slow\n");
  out.early = await write("lim-early", "SLOWREAD-slow.txt", { overwrite: true }, 300);
  out.earlyText = fs.readFileSync(path.join(dir, "SLOWREAD-slow.txt"), "utf8");

  // (i) stopAll() (a reload, a quit) lets a write that has started finish.
  const fAll = path.join(dir, "SLOWWRITE-all.txt");
  let p = write("lim-all", "SLOWWRITE-all.txt", {});
  await waitFor(() => sizeOf(fAll) > 0);
  await sleep(50);
  t0 = Date.now();
  await fileAccess.stopAll();
  out.allMs = Date.now() - t0;
  out.all = await p;
  out.allSize = sizeOf(fAll);

  // (j) When that takes longer than stopAll() waits, stopAll() settles at its limit, and the
  // write still goes on to its end.
  const fLong = path.join(dir, "SLOWWRITE-long.txt");
  p = write("lim-long", "SLOWWRITE-long.txt", {});
  await waitFor(() => sizeOf(fLong) > 0);
  await sleep(50);
  t0 = Date.now();
  await fileAccess.stopAll(200);
  out.longMs = Date.now() - t0;
  out.longSizeAtLimit = sizeOf(fLong);
  out.long = await p;
  out.longSize = sizeOf(fLong);

  // (k) Quitting while a write that has started runs: the quit waits for it, then goes ahead.
  // (Last: main.js stays quitting.)
  const fQuit = path.join(dir, "SLOWWRITE-quit.txt");
  p = write("lim-quit", "SLOWWRITE-quit.txt", {});
  await waitFor(() => sizeOf(fQuit) > 0);
  await sleep(50);
  t0 = Date.now();
  main.quit();
  out.quitAtFirst = main.quitLog.slice();
  await waitFor(() => main.quitLog.length > 1, 6000);
  out.quitMs = Date.now() - t0;
  out.quitLog = main.quitLog.slice();
  out.quit = await p;
  out.quitSize = sizeOf(fQuit);

  out.listing = fs.readdirSync(dir).sort();
  out.anyRunningAtEnd = fileAccess.anyRunning();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* a file of (f) may still be open */ }
  return out;
}

test("a write that has started ends only at its hard limit, saying the file may be incomplete; the time limit, stopAll() and quitting let it finish", async () => {
  const r = await inChildWithSlowDisk(writeLimits);
  const at = (n) => path.join(r.dir, n);

  // (f) the hard limit
  assert.deepEqual([r.hard.ok, r.hard.summary], [false, "Interrupted"], r.hard.text);
  assert.equal(r.hard.text, "Error: The write was interrupted after it started (it did not finish within 0.3 seconds); " +
    at("SLOWWRITE-hard.txt") + " may be incomplete. Check it before using it.");
  assert.ok(r.hardMs < 1000, "took " + r.hardMs + " ms");
  assert.ok(r.hardSize < r.bytes, String(r.hardSize));

  // (g) past the time limit, the real result
  assert.equal(r.time.ok, true, r.time.text);
  assert.ok(r.time.text.startsWith("Created " + at("SLOWWRITE-time.txt")), r.time.text);
  assert.ok(r.timeMs >= 1000, "took " + r.timeMs + " ms");
  assert.equal(r.timeSize, r.bytes);

  // (h) the time limit before the write started: nothing was written, and it says so
  assert.deepEqual(r.early, { ok: false, text: "Error: the tool took longer than 0.3 seconds and was stopped. Nothing was written.", summary: "Timed out" });
  assert.equal(r.earlyText, "slow\n");

  // (i) stopAll() waited for the write, which finished, with its real result: the user did
  // not press Stop.
  assert.equal(r.all.ok, true, r.all.text);
  assert.ok(r.all.text.startsWith("Created " + at("SLOWWRITE-all.txt")), r.all.text);
  assert.ok(!r.all.text.includes("Stop came"), r.all.text);
  assert.equal(r.allSize, r.bytes);
  assert.ok(r.allMs >= 300 && r.allMs < 5000, "stopAll took " + r.allMs + " ms");

  // (j) stopAll() settled at its limit; the write still finished
  assert.ok(r.longMs < 900, "stopAll took " + r.longMs + " ms");
  assert.ok(r.longSizeAtLimit < r.bytes, String(r.longSizeAtLimit));
  assert.equal(r.long.ok, true, r.long.text);
  assert.equal(r.longSize, r.bytes);

  // (k) the quit was held until the write had finished
  assert.deepEqual(r.quitAtFirst, ["prevented"]);
  assert.deepEqual(r.quitLog, ["prevented", "quit"]);
  assert.ok(r.quitMs >= 300 && r.quitMs < 5000, "the quit took " + r.quitMs + " ms");
  assert.equal(r.quit.ok, true, r.quit.text);
  assert.ok(!r.quit.text.includes("Stop came"), r.quit.text);
  assert.equal(r.quitSize, r.bytes);

  assert.ok(!r.listing.some((n) => n.endsWith(".tmp")), r.listing.join(", "));
  assert.equal(r.anyRunningAtEnd, false);
});

// ---------- old backups ----------

// In a child process, where no write has run yet in this session.
async function pruneBackups(main) {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  await main.ready;
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-prune-")));
  fs.writeFileSync(path.join(main.paths.userData, "file-access.json"), JSON.stringify({ enabled: true, ask: true, roots: [dir], writable: [dir] }));
  const backups = path.join(main.paths.userData, "backups");
  const day = (daysAgo) => {
    const d = new Date(Date.now() - daysAgo * 86400000);
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  };
  const out = { old: day(40), recent: day(20) };
  for (const name of [out.old, out.recent, "2001-02-03", "keep-me"]) {
    fs.mkdirSync(path.join(backups, name), { recursive: true });
    fs.writeFileSync(path.join(backups, name, "copy.txt"), name);
  }
  fs.writeFileSync(path.join(backups, "1999-01-01"), "a file, not a day folder");
  const listing = () => fs.readdirSync(backups).sort();
  out.before = listing();
  out.first = await main.invoke("tools:run", { runId: "prune-1", name: "write_file", args: { path: "a.txt", content: "a\n" } });
  for (let i = 0; i < 100 && listing().includes(out.old); i++) await sleep(20);
  await sleep(100);
  out.afterFirst = listing();
  // Once per session: a later write does not look again.
  fs.mkdirSync(path.join(backups, "2002-03-04"));
  out.second = await main.invoke("tools:run", { runId: "prune-2", name: "write_file", args: { path: "b.txt", content: "b\n" } });
  await sleep(300);
  out.afterSecond = listing();
  fs.rmSync(dir, { recursive: true, force: true });
  return out;
}

test("before the first write of a session, backup day folders older than 30 days are removed, and nothing else", async () => {
  const r = await inChildWithSlowDisk(pruneBackups);
  assert.equal(r.first.ok, true, r.first.text);
  assert.equal(r.second.ok, true, r.second.text);
  assert.deepEqual(r.before, ["1999-01-01", "2001-02-03", r.old, r.recent, "keep-me"].sort());
  assert.deepEqual(r.afterFirst, ["1999-01-01", r.recent, "keep-me"].sort());
  assert.deepEqual(r.afterSecond, ["1999-01-01", "2002-03-04", r.recent, "keep-me"].sort());
});

// ---------- attaching a file (tools:import-file) ----------

// A real .docx, built by the same code the app ships.
const sampleDocx = (t, name) => {
  const buf = Buffer.from(require("../docx").buildDocx("# Title\n\nHello from the test."));
  const file = path.join(tempFolder(t, "llmchat-src-"), name);
  fs.writeFileSync(file, buf);
  return file;
};

test("importName keeps safe names and refuses anything that is not an Office file", () => {
  assert.equal(fileAccess.importName("Report.docx"), "Report.docx");
  assert.equal(fileAccess.importName("a b+c (1).pptx"), "a b+c (1).pptx");
  assert.equal(fileAccess.importName("notes.xlsx"), "notes.xlsx");
  assert.equal(fileAccess.importName("report.DOCX"), "report.docx");
  assert.equal(fileAccess.importName("notes."), null); // no extension at all
  // A Windows path in the name: only its last name survives, with the separators replaced.
  // (path.basename behaves per platform, so this is checked with a plain string.)
  assert.equal(fileAccess.importName("C:\\fake\\path\\..\\notes.xlsx"), "notes.xlsx");
  assert.equal(fileAccess.importName("/etc/passwd.docx"), "passwd.docx");
  for (const bad of ["notes.txt", "notes", "image.png", "notes.docx.exe", "", null, 42]) {
    assert.equal(fileAccess.importName(bad), null, String(bad));
  }
});

test("tools:import-file copies an Office file into the attachments folder", async (t) => {
  const file = sampleDocx(t, "My Report.docx");
  const res = await main.invoke("tools:import-file", { path: file, name: "My Report.docx" });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.name, "My Report.docx");
  assert.equal(path.dirname(res.path), fileAccess.attachmentsDir());
  assert.match(path.basename(res.path), /^\d{8}-\d{6}-My Report\.docx$/);
  // The copy is the file, and the original is untouched.
  assert.ok(fs.readFileSync(res.path).equals(fs.readFileSync(file)));
  // Two imports of the same name get two files, not one over the other.
  const again = await main.invoke("tools:import-file", { path: file, name: "My Report.docx" });
  assert.equal(again.ok, true);
  assert.notEqual(again.path, res.path);
});

test("tools:import-file refuses what is not an Office file, and says why", async (t) => {
  const dir = tempFolder(t, "llmchat-imp-");
  const txt = path.join(dir, "notes.txt");
  fs.writeFileSync(txt, "hello");
  let res = await main.invoke("tools:import-file", { path: txt, name: "notes.txt" });
  assert.equal(res.ok, false);
  assert.match(res.text, /not a Word, Excel, PowerPoint or PDF file/);

  // A .docx that is not one: the ZIP check catches a renamed file.
  const fake = path.join(dir, "fake.docx");
  fs.writeFileSync(fake, "MZ this is a program, not a document");
  res = await main.invoke("tools:import-file", { path: fake, name: "fake.docx" });
  assert.equal(res.ok, false);
  assert.match(res.text, /does not look like/);

  // Old formats get the "save it in a newer one" hint.
  res = await main.invoke("tools:import-file", { path: fake, name: "old.docx" });
  assert.equal(res.ok, false);
  assert.match(res.text, /save/i);

  // A missing file, a folder, and no path at all.
  res = await main.invoke("tools:import-file", { path: path.join(dir, "gone.docx"), name: "gone.docx" });
  assert.equal(res.ok, false);
  assert.match(res.text, /cannot read the file/);
  res = await main.invoke("tools:import-file", { path: dir, name: "dir.docx" });
  assert.equal(res.ok, false);
  res = await main.invoke("tools:import-file", {});
  assert.equal(res.ok, false);
});

test("an attached Office file is read by read_docx, while the rest of the app's data stays shut", async (t) => {
  const file = sampleDocx(t, "Attached.docx");
  const imp = await main.invoke("tools:import-file", { path: file, name: "Attached.docx" });
  assert.equal(imp.ok, true, JSON.stringify(imp));
  setConfig(with_());
  // The attachments folder is the one folder inside the app's data the read tools open.
  const check = await main.invoke("tools:check", { name: "read_docx", args: { path: imp.path } });
  assert.equal(check.ok, true, JSON.stringify(check));
  const run = await main.invoke("tools:run", { name: "read_docx", args: { path: imp.path } });
  assert.equal(run.ok, true, JSON.stringify(run));
  assert.match(run.text, /Hello from the test\./);
  // A folder inside the attachments folder is still refused, and so is the rest of userData.
  const sub = path.join(fileAccess.attachmentsDir(), "sub");
  fs.mkdirSync(sub, { recursive: true });
  const bad = await main.invoke("tools:check", { name: "read_file", args: { path: sub } });
  assert.equal(bad.ok, false);
  // The rest of the app's data is refused too. It is not one of the chosen folders, so the
  // answer is the outside-the-folders one: the app-data message is for folders that were
  // chosen and turn out to hold the app's data.
  const cfg = await main.invoke("tools:check", { name: "read_file", args: { path: path.join(main.paths.userData, "file-access.json") } });
  assert.equal(cfg.ok, false);
  assert.match(cfg.text, /outside the folders you may read/i);
});

// ---------- attaching a file: names, copies that race or fail ----------

test("importName keeps a long Office name's extension and cuts only its stem", () => {
  const stem = "Supplementary Table S1 - differentially abundant taxa between responders and non-responders in the melanoma immune checkpoint blockade cohort (stool metaproteomics), revised version 2";
  assert.ok(stem.length > 150);
  const name = fileAccess.importName(stem + ".xlsx");
  assert.match(name, /\.xlsx$/);
  assert.ok(name.length <= 120, "the whole name is at most 120 characters: " + name.length);
  assert.ok(name.startsWith("Supplementary Table S1"));
  // The cut never splits a surrogate pair (an emoji at the cut).
  const emoji = fileAccess.importName("a".repeat(114) + String.fromCodePoint(0x1f600) + "tail.docx");
  assert.match(emoji, /\.docx$/);
  assert.equal(emoji, emoji.toWellFormed());
  assert.equal(fileAccess.importName("x".repeat(300) + ".DOCM"), "x".repeat(115) + ".docm");
});

test("importName keeps only the last name of a path, whatever control characters hide the separators", () => {
  const nl = String.fromCharCode(10);
  const cr = String.fromCharCode(13);
  const ls = String.fromCharCode(0x2028);
  for (const bad of [
    "a" + nl + "/../../x.docx",
    nl + "/../../z.docx",
    "a" + nl + "..\\..\\y.docx",
    "a" + cr + "/../../w.docx",
    "a" + ls + "/../../v.docx",
    "a" + nl + "/b" + nl + "/../u.docx",
  ]) {
    const name = fileAccess.importName(bad);
    assert.ok(name, JSON.stringify(bad));
    assert.ok(!/[\\/]/.test(name), JSON.stringify(bad) + " -> " + JSON.stringify(name));
    assert.ok(!name.includes(".."), JSON.stringify(bad) + " -> " + JSON.stringify(name));
    assert.match(name, /\.docx$/);
  }
});

test("tools:import-file keeps a name that tries to leave the attachments folder inside it, and a second call returns", async (t) => {
  const file = sampleDocx(t, "plain.docx");
  const nl = String.fromCharCode(10);
  for (let i = 0; i < 2; i++) {
    const res = await main.invoke("tools:import-file", { path: file, name: "a" + nl + "/../../x.docx" });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(path.dirname(res.path), fileAccess.attachmentsDir(), "the copy is in the attachments folder");
  }
  assert.ok(!fs.existsSync(path.join(main.paths.userData, "x.docx")), "nothing was written above the folder");
});

test("a long Office file name is attached, with its extension", async (t) => {
  const file = sampleDocx(t, "short.docx");
  const long = "Supplementary Table S1 - " + "differentially abundant taxa ".repeat(6) + "revised.docx";
  assert.ok(long.length > 150);
  const res = await main.invoke("tools:import-file", { path: file, name: long });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.match(res.name, /\.docx$/);
  assert.ok(fs.readFileSync(res.path).equals(fs.readFileSync(file)));
});

test("imports of the same name at the same moment each get their own file, with their own content", async (t) => {
  const dir = tempFolder(t, "llmchat-race-");
  const docx = require("../docx");
  const files = [];
  for (let i = 0; i < 6; i++) {
    const f = path.join(dir, "src" + i + ".docx");
    fs.writeFileSync(f, docx.buildDocx("document number " + i));
    files.push(f);
  }
  const results = await Promise.all(files.map((f) => main.invoke("tools:import-file", { path: f, name: "report.docx" })));
  for (const r of results) assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(new Set(results.map((r) => r.path)).size, 6, "six different files");
  results.forEach((r, i) => {
    assert.ok(fs.readFileSync(r.path).equals(fs.readFileSync(files[i])), "attachment " + i + " holds the file it was made from");
  });
});

test("a copy that fails leaves nothing behind in the attachments folder, and old temporary files are cleared when it is listed", async (t) => {
  const file = sampleDocx(t, "deck.docx");
  fs.mkdirSync(fileAccess.attachmentsDir(), { recursive: true });
  const before = fs.readdirSync(fileAccess.attachmentsDir()).sort();
  const realRename = fs.promises.rename;
  fs.promises.rename = async function (from, to, ...rest) {
    if (String(from).endsWith(".tmp") && String(from).includes(fileAccess.attachmentsDir())) throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    return realRename.call(this, from, to, ...rest);
  };
  try {
    const res = await main.invoke("tools:import-file", { path: file, name: "deck.docx" });
    assert.equal(res.ok, false);
    assert.match(res.text, /could not be copied \(EPERM\)/);
  } finally {
    fs.promises.rename = realRename;
  }
  assert.deepEqual(fs.readdirSync(fileAccess.attachmentsDir()).sort(), before, "no .tmp file and no empty placeholder");

  // The disk filling up part way leaves nothing either.
  const realWrite = fs.promises.writeFile;
  fs.promises.writeFile = async function (p, ...rest) {
    if (String(p).endsWith(".tmp") && String(p).includes(fileAccess.attachmentsDir())) {
      await realWrite.call(this, p, "partial");
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    }
    return realWrite.call(this, p, ...rest);
  };
  try {
    const res = await main.invoke("tools:import-file", { path: file, name: "deck.docx" });
    assert.equal(res.ok, false);
    assert.match(res.text, /ENOSPC/);
  } finally {
    fs.promises.writeFile = realWrite;
  }
  assert.deepEqual(fs.readdirSync(fileAccess.attachmentsDir()).sort(), before);

  // A temporary file left by an older crash: not listed, and removed once it is a day old.
  const old = path.join(fileAccess.attachmentsDir(), "20200101-000000-crash.docx.tmp");
  const fresh = path.join(fileAccess.attachmentsDir(), "20200101-000000-now.docx.tmp");
  fs.writeFileSync(old, "x");
  fs.writeFileSync(fresh, "x");
  const longAgo = new Date(Date.now() - 3 * 86400000);
  fs.utimesSync(old, longAgo, longAgo);
  const listed = await main.invoke("tools:attachments");
  assert.ok(!listed.some((a) => a.name.endsWith(".tmp")), "temporary files are not listed");
  assert.equal(fs.existsSync(old), false, "the old one is removed");
  assert.equal(fs.existsSync(fresh), true, "one that may be in use is left");
  fs.rmSync(fresh);
});

// ---------- file-access.json that cannot be read ----------

test("a file-access.json that cannot be read is never overwritten by defaults", async (t) => {
  const four = [folder, path.join(folder, "b"), path.join(folder, "c"), path.join(folder, "d")];
  const good = { enabled: true, ask: true, roots: four, writable: [four[0], four[1]], web: false };
  const bad = configFile + ".bad";
  fs.rmSync(bad, { force: true });
  t.after(() => fs.rmSync(bad, { force: true }));

  // A read that fails for a reason other than "no file" (a scanner holds the file): the write is refused.
  setConfig(good);
  const realRead = fs.readFileSync;
  let failing = true;
  fs.readFileSync = function (p, ...rest) {
    if (failing && String(p) === configFile) throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
    return realRead.call(this, p, ...rest);
  };
  try {
    await assert.rejects(main.invoke("tools:set", { web: true }), /could not be read|EBUSY/);
    await assert.rejects(main.invoke("tools:remove-root", four[2]), /could not be read|EBUSY/);
    // Looking is still answered, with the defaults.
    assert.equal((await main.invoke("tools:get")).roots.length, 0);
    failing = false;
  } finally {
    fs.readFileSync = realRead;
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, "utf8")).roots, four, "the folders are still there");
  assert.equal((await main.invoke("tools:get")).roots.length, 4);

  // A file that is damaged: kept as file-access.json.bad, and the setting is saved on top of defaults.
  fs.writeFileSync(configFile, JSON.stringify(good).slice(0, 40));
  const s = await main.invoke("tools:set", { web: true });
  assert.equal(s.web, true);
  assert.equal(fs.readFileSync(bad, "utf8"), JSON.stringify(good).slice(0, 40), "the damaged file is kept");
  assert.equal(JSON.parse(fs.readFileSync(configFile, "utf8")).web, true);

  // No file at all (the first run) needs no copy.
  fs.rmSync(configFile, { force: true });
  fs.rmSync(bad, { force: true });
  await main.invoke("tools:set", { ask: false });
  assert.equal(fs.existsSync(bad), false);
  fs.rmSync(configFile, { force: true });
});

test("file-access.json is flushed to disk before it replaces the old one (a power cut cannot leave it empty)", async (t) => {
  const good = { enabled: true, ask: true, roots: [folder], writable: [folder], web: false };
  setConfig(good);
  const tmp = configFile + ".tmp";
  const events = [];
  const fdOf = new Map(); // descriptor -> the file it was opened on
  const real = { open: fs.openSync, fsync: fs.fsyncSync, close: fs.closeSync, rename: fs.renameSync };
  let failFlush = false;
  fs.openSync = function (p, ...rest) {
    const fd = real.open.call(this, p, ...rest);
    if (String(p) === tmp) { fdOf.set(fd, String(p)); events.push("open"); }
    return fd;
  };
  fs.fsyncSync = function (fd, ...rest) {
    if (fdOf.has(fd)) {
      events.push("fsync");
      if (failFlush) throw Object.assign(new Error("input/output error"), { code: "EIO" });
    }
    return real.fsync.call(this, fd, ...rest);
  };
  fs.closeSync = function (fd, ...rest) {
    if (fdOf.has(fd)) { events.push("close"); fdOf.delete(fd); }
    return real.close.call(this, fd, ...rest);
  };
  fs.renameSync = function (a, b, ...rest) {
    if (String(b) === configFile) events.push("rename");
    return real.rename.call(this, a, b, ...rest);
  };
  t.after(() => {
    fs.openSync = real.open; fs.fsyncSync = real.fsync; fs.closeSync = real.close; fs.renameSync = real.rename;
    fs.rmSync(tmp, { force: true });
  });

  await main.invoke("tools:set", { web: true });
  assert.deepEqual(events, ["open", "fsync", "close", "rename"], "the temporary file is flushed and closed, then renamed over the settings");
  assert.equal(JSON.parse(fs.readFileSync(configFile, "utf8")).web, true);
  assert.equal(fdOf.size, 0, "no descriptor is left open");

  // A flush that fails is a setting that was not saved: the old file is still the whole one, and
  // nothing is left open.
  events.length = 0;
  failFlush = true;
  await assert.rejects(main.invoke("tools:set", { web: false }), /input\/output error|EIO/);
  assert.deepEqual(events, ["open", "fsync", "close"], "closed even when the flush failed, and never renamed");
  assert.equal(JSON.parse(fs.readFileSync(configFile, "utf8")).web, true, "the old settings are untouched");
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, "utf8")).roots, [folder]);
});

// ---------- the list of replaced files ----------

test("Settings lists far more than 100 replaced files, so the first copy of each file is still there", async () => {
  const wt = require("../writetools");
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-many-")));
  try {
    const opts = { roots: [dir], denyDirs: [], backupDir: path.join(main.paths.userData, "backups"), mode: "run" };
    const names = [];
    for (let i = 0; i < 30; i++) {
      const p = path.join(dir, "f" + i + ".txt");
      fs.writeFileSync(p, "original " + i + "\n");
      names.push(p);
    }
    for (let round = 0; round < 4; round++) {
      for (let i = 0; i < 30; i++) {
        const r = await wt.runWriteTool("edit_file", { path: names[i], old_text: round === 0 ? "original " + i : "round " + (round - 1) + " of " + i, new_text: "round " + round + " of " + i }, opts);
        assert.equal(r.ok, true, r.text);
      }
    }
    const answer = await main.invoke("tools:backups");
    assert.deepEqual(Object.keys(answer).sort(), ["items", "truncated"], "the list and whether it was cut");
    assert.equal(answer.truncated, false);
    const mine = answer.items.filter((r) => names.includes(r.original));
    assert.equal(mine.length, 120, "all 120 copies are listed");
    for (let i = 0; i < 30; i++) {
      const first = mine.filter((r) => r.original === names[i]).pop(); // the oldest
      assert.equal(fs.readFileSync(first.id, "utf8"), "original " + i + "\n", "the original of f" + i + " can be restored");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The list is cut at 1000 copies, and Settings is told when it was: a list that stops without a
// word reads as the whole of them.
test("the list of replaced files says whether it was cut at 1000 copies", async () => {
  const dir = path.join(main.paths.userData, "backups");
  fs.mkdirSync(dir, { recursive: true });
  const index = path.join(path.dirname(dir), path.basename(dir) + ".index.jsonl");
  const original = path.join(os.tmpdir(), "llmchat-cut-original.txt");
  const writeRows = (count) => {
    let out = "";
    for (let i = 0; i < count; i++) {
      const copy = path.join(dir, "cut-" + i + ".txt");
      fs.writeFileSync(copy, "copy " + i);
      out += JSON.stringify({ t: 1000 + i, backup: copy, original, size: 6 }) + "\n";
    }
    fs.writeFileSync(index, out);
  };
  const keep = fs.existsSync(index) ? fs.readFileSync(index) : null;
  try {
    writeRows(1000);
    let answer = await main.invoke("tools:backups");
    assert.equal(answer.items.length, 1000);
    assert.equal(answer.truncated, false, "exactly 1000 copies are all of them");
    writeRows(1001);
    answer = await main.invoke("tools:backups");
    assert.equal(answer.items.length, 1000, "no more than 1000 are listed");
    assert.equal(answer.truncated, true, "and the list says there are more");
    assert.equal(path.basename(answer.items[0].id), "cut-1000.txt", "the newest first");
    assert.equal(path.basename(answer.items[999].id), "cut-1.txt", "the oldest one is the one left out");
    writeRows(3);
    answer = await main.invoke("tools:backups");
    assert.deepEqual([answer.items.length, answer.truncated], [3, false]);
  } finally {
    if (keep) fs.writeFileSync(index, keep); else fs.rmSync(index, { force: true });
    for (let i = 0; i < 1001; i++) fs.rmSync(path.join(dir, "cut-" + i + ".txt"), { force: true });
  }
});

// ---------- putting a file back does not race with the tools ----------

test("while a file is put back, a write is refused, and the restore counts as a run", async (t) => {
  const wt = require("../writetools");
  const dir = tempFolder(t, "llmchat-restore-");
  const p = path.join(dir, "notes.txt");
  fs.writeFileSync(p, "old version\n");
  const opts = { roots: [dir], denyDirs: [], backupDir: path.join(main.paths.userData, "backups"), mode: "run" };
  assert.equal((await wt.runWriteTool("write_file", { path: p, content: "short\n", overwrite: true }, opts)).ok, true);
  const row = (await main.invoke("tools:backups")).items.find((r) => r.original === p);
  assert.ok(row);
  setConfig({ enabled: true, ask: false, roots: [dir], writable: [dir] });

  // The restore's own copy takes a while (a big file, a slow disk).
  const realCopy = fs.promises.copyFile;
  let copying = null;
  fs.promises.copyFile = async function (from, to, ...rest) {
    if (String(to).includes(".restore-")) {
      copying = true;
      await sleep(400);
    }
    return realCopy.call(this, from, to, ...rest);
  };
  main.messageBox.answer = { response: 0 };
  let restore;
  try {
    restore = main.invoke("tools:restore-backup", row.id);
    await waitFor(() => copying === true);
    assert.equal(fileAccess.anyRunning(), true, "the app knows a restore is under way (quitting waits, updating waits)");
    const w = await main.invoke("tools:run", { name: "edit_file", args: { path: p, old_text: "short", new_text: "the model's new work" } });
    assert.equal(w.ok, false, JSON.stringify(w));
    assert.match(w.text, /putting back|put back|restor/i);
    const r = await restore;
    assert.equal(r.ok, true, JSON.stringify(r));
  } finally {
    fs.promises.copyFile = realCopy;
    main.messageBox.answer = { response: 1 };
  }
  assert.equal(fs.readFileSync(p, "utf8"), "old version\n");
  assert.equal(fileAccess.anyRunning(), false);
  // After it, writes run again.
  const again = await main.invoke("tools:run", { name: "edit_file", args: { path: p, old_text: "old version", new_text: "new work" } });
  assert.equal(again.ok, true, JSON.stringify(again));
});

test("a tool that starts while the restore dialog is open stops the restore", async (t) => {
  const wt = require("../writetools");
  const dir = tempFolder(t, "llmchat-restore2-");
  const p = path.join(dir, "notes.txt");
  fs.writeFileSync(p, "old version\n");
  const opts = { roots: [dir], denyDirs: [], backupDir: path.join(main.paths.userData, "backups"), mode: "run" };
  assert.equal((await wt.runWriteTool("write_file", { path: p, content: "short\n", overwrite: true }, opts)).ok, true);
  const row = (await main.invoke("tools:backups")).items.find((r) => r.original === p);
  setConfig({ enabled: true, ask: false, roots: [dir], writable: [dir] });
  let started = null;
  main.messageBox.answer = () => {
    started = main.invoke("tools:run", { name: "edit_file", args: { path: p, old_text: "short", new_text: "the model's new work" } });
    return { response: 0 };
  };
  try {
    const r = await main.invoke("tools:restore-backup", row.id);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.match(r.text, /tool/i);
    assert.equal((await started).ok, true);
  } finally {
    main.messageBox.answer = { response: 1 };
  }
  assert.equal(fs.readFileSync(p, "utf8"), "the model's new work\n", "the model's edit was not written over");
});

// ---------- tool calls in pieces: servers that number every call 0 ----------

test("parallel tool calls from a server that gives every call index 0 stay separate calls", () => {
  const acc = [];
  fileAccess.addOpenAICallDeltas(acc, [{ index: 0, id: "call_a", function: { name: "read_file", arguments: "{\"path\":\"a.txt\"}" } }]);
  fileAccess.addOpenAICallDeltas(acc, [{ index: 0, id: "call_b", function: { name: "read_file", arguments: "{\"path\":\"b.txt\"}" } }]);
  fileAccess.addOpenAICallDeltas(acc, [{ index: 0, id: "call_c", function: { name: "fetch_url", arguments: "{\"url\":" } }]);
  fileAccess.addOpenAICallDeltas(acc, [{ index: 0, function: { arguments: "\"http://x\"}" } }]);
  assert.deepEqual(fileAccess.finishCalls(acc).map((c) => [c.id, c.name, c.arguments]), [
    ["call_a", "read_file", "{\"path\":\"a.txt\"}"],
    ["call_b", "read_file", "{\"path\":\"b.txt\"}"],
    ["call_c", "fetch_url", "{\"url\":\"http://x\"}"],
  ]);
  // A server that repeats the same id on every piece of one call makes one call.
  const one = [];
  fileAccess.addOpenAICallDeltas(one, [{ index: 0, id: "x", function: { name: "read_file", arguments: "{\"pa" } }]);
  fileAccess.addOpenAICallDeltas(one, [{ index: 0, id: "x", function: { name: "read_file", arguments: "th\":\"q\"}" } }]);
  assert.deepEqual(fileAccess.finishCalls(one).map((c) => [c.id, c.name, c.arguments]), [["x", "read_file", "{\"path\":\"q\"}"]]);
  // Correct indices keep working, also when a later piece of the first call comes after the second began.
  const ok = [];
  fileAccess.addOpenAICallDeltas(ok, [{ index: 0, id: "a", function: { name: "read_file", arguments: "{\"path\":" } }, { index: 1, id: "b", function: { name: "find_files", arguments: "{\"pattern\":\"*\"}" } }]);
  fileAccess.addOpenAICallDeltas(ok, [{ index: 0, function: { arguments: "\"z\"}" } }]);
  assert.deepEqual(fileAccess.finishCalls(ok).map((c) => [c.id, c.name, c.arguments]), [
    ["a", "read_file", "{\"path\":\"z\"}"],
    ["b", "find_files", "{\"pattern\":\"*\"}"],
  ]);
});

// ---------- a page that reloads or crashes, and quitting ----------
// These come last: they stop everything that runs, and quitting changes main.js for good.

// A run that takes long: a search whose regular expression backtracks for seconds.
function slowSearch(t, runId) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-slow-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "a.txt"), "a".repeat(30) + "!\n");
  setConfig({ enabled: true, ask: true, roots: [dir] });
  const run = { result: null };
  run.promise = main.invoke("tools:run", { runId, name: "search_text", args: { query: "(a+)+$", regex: true } }).then((r) => { run.result = r; return r; });
  return run;
}

test("a reload or a crashed page stops the tool runs and the reply; a navigation the page starts itself does not", async (t) => {
  await main.ready;
  // will-navigate refuses a navigation the page starts (it has an initiator), after
  // did-start-navigation fired for it: the page stays, and so do its runs.
  const kept = slowSearch(t, "nav-1");
  await sleep(300);
  main.emitWebContents("did-start-navigation", { url: "file:///elsewhere.html", isMainFrame: true, isSameDocument: false, initiator: {} });
  main.emitWebContents("did-start-navigation", { url: "file:///index.html#x", isMainFrame: true, isSameDocument: true, initiator: null });
  main.emitWebContents("did-start-navigation", { url: "about:blank", isMainFrame: false, isSameDocument: false, initiator: null });
  await sleep(300);
  assert.equal(kept.result, null);
  await main.invoke("tools:cancel", "nav-1");
  assert.equal((await kept.promise).summary, "Stopped");

  const events = [
    ["did-start-navigation", { url: "file:///index.html", isMainFrame: true, isSameDocument: false, initiator: null }], // F5
    ["did-navigate", {}, "file:///index.html"],
    ["render-process-gone", {}, { reason: "crashed", exitCode: 1 }],
  ];
  for (const [name, ...args] of events) {
    const run = slowSearch(t, "nav-" + name);
    await sleep(300);
    main.emitWebContents(name, ...args);
    await waitFor(() => run.result !== null, 2000);
    assert.ok(run.result, name + ": the run goes on");
    // Interrupted, not stopped by the user (the page's own Stop).
    assert.deepEqual([run.result.summary, run.result.stopped, run.result.interrupted, run.result.text],
      ["Interrupted", false, true, fileAccess.INTERRUPTED_TEXT], name);
  }
  assert.equal(fileAccess.anyRunning(), false);
  // A check under way answers the same way, without a card.
  const check = main.invoke("tools:check", { runId: "chk-nav", name: "read_file", args: { path: "a.txt" } });
  main.emitWebContents("did-start-navigation", { url: "file:///index.html", isMainFrame: true, isSameDocument: false, initiator: null });
  const c = await check;
  assert.deepEqual([c.ok, c.summary, c.interrupted, c.card], [false, "Interrupted", true, undefined]);

  // The reply streaming when the page reloads is stopped too.
  const server = ollamaServer("slow");
  const url = await serve(t, server);
  const id = "reload-chat";
  await main.invoke("chat:start", { id, baseUrl: url, backend: "ollama", model: "m", messages: [{ role: "user", content: "hi" }], temperature: 0.7 });
  await waitFor(() => main.sent.some((e) => e.channel === "chat-token" && e.data.id === id));
  main.emitWebContents("did-start-navigation", { url: "file:///index.html", isMainFrame: true, isSameDocument: false, initiator: null });
  assert.ok(await waitFor(() => main.sent.some((e) => e.channel === "chat-done" && e.data.id === id), 1000), "the reply was not stopped");
});

test("quitting is not held back when nothing runs", async () => {
  await main.ready;
  assert.equal(fileAccess.anyRunning(), false);
  main.quit();
  assert.deepEqual(main.quitLog.slice(-1), ["quit"]);
});

test("quitting first stops the commands still running (with the programs they started), then goes ahead; the page keeps them as interrupted and starts nothing more (keep this test last: main.js stays quitting)", async (t) => {
  setConfig({ enabled: true, ask: false, roots: [folder], shell: true, askShell: false });
  // The page, its tool calls going to this main process.
  const h = await require("./helpers/page").load({
    tools: { enabled: true, ask: false, roots: [{ path: folder, exists: true, writable: false }], shell: true, askShell: false, shellName: "PowerShell" },
  });
  const api = h.run("window.api");
  api.checkTool = (req) => { h.log.checkTool.push(req); return main.invoke("tools:check", req); };
  api.runTool = (req) => { h.log.runTool.push(req); return main.invoke("tools:run", req); };
  api.cancelTool = (id) => { h.log.cancelTool.push(id); return main.invoke("tools:cancel", id); };
  await h.send("wait, then say hi");
  h.token("Waiting.");
  await h.done([
    { id: "c1", name: "run_command", arguments: JSON.stringify({ command: "sleep 30" }) },
    { id: "c2", name: "run_command", arguments: JSON.stringify({ command: "echo hi" }) },
  ]);
  const t0 = Date.now();
  await sleep(1000);
  assert.equal(h.log.runTool.length, 1);
  const before = main.quitLog.length;
  main.quit();
  assert.deepEqual(main.quitLog.slice(before), ["prevented"]);
  main.quit(); // pressed again while the tools stop: still held
  assert.deepEqual(main.quitLog.slice(before), ["prevented", "prevented"]);
  // Once they have stopped, main.js quits by itself, and this time the quit goes ahead.
  assert.ok(await waitFor(() => main.quitLog.length === before + 3, 6000), JSON.stringify(main.quitLog));
  assert.deepEqual(main.quitLog.slice(before), ["prevented", "prevented", "quit"]);
  assert.ok(Date.now() - t0 < 15000);
  await h.waitFor(() => !h.generating(), "the turn to end");

  // The command the quit stopped, and the one after it, are kept as interrupted (as after a
  // reload), not as stopped by the user. The second never ran, and no new request went to the
  // model.
  const { INTERRUPTED } = require("../fileaccess.js");
  const results = h.conv().messages.filter((m) => m.role === "tool").map((m) => [m.toolCallId, m.summary, m.ok, m.content]);
  assert.deepEqual(results, [["c1", "Interrupted", false, INTERRUPTED], ["c2", "Interrupted", false, INTERRUPTED]]);
  assert.deepEqual([h.log.runTool.length, h.log.startChat.length], [1, 1]);
  assert.match(h.doc.querySelectorAll(".fa-step")[0].className, /\bfa-err\b/);

  // From now on nothing starts: no check, no run, no request to the model.
  let r = await main.invoke("tools:run", { runId: "after-quit", name: "run_command", args: { command: "echo hi" } });
  assert.deepEqual([r.ok, r.summary, r.interrupted, r.closing], [false, "Interrupted", true, true]);
  r = await main.invoke("tools:check", { runId: "chk-after-quit", name: "read_file", args: { path: "notes.txt" } });
  assert.deepEqual([r.ok, r.summary, r.interrupted, r.card], [false, "Interrupted", true, undefined]);
  assert.equal(fileAccess.anyRunning(), false);
  const server = ollamaServer("done");
  const url = await serve(t, server);
  await main.invoke("chat:start", { id: "after-quit", baseUrl: url, backend: "ollama", model: "m", messages: [{ role: "user", content: "hi" }], temperature: 0.7 });
  await sleep(300);
  assert.equal(server.bodies.length, 0);
  main.quit();
  assert.deepEqual(main.quitLog.slice(-1), ["quit"]);
});

test("closing the window stops the runs (main.js forgets its window: only the quit comes after this)", async (t) => {
  const run = slowSearch(t, "close-1");
  await sleep(300);
  main.emitWindow("closed");
  await waitFor(() => run.result !== null, 2000);
  assert.ok(run.result, "the run goes on");
  assert.deepEqual([run.result.summary, run.result.interrupted], ["Interrupted", true]);
});

test("tools:import-file copies a PDF too, and a renamed program is not one", async (t) => {
  const dir = tempFolder(t, "llmchat-imp-");
  const pdf = path.join(dir, "paper.pdf");
  fs.writeFileSync(pdf, "%PDF-1.7\n1 0 obj\n<< >>\nendobj\n");
  let res = await main.invoke("tools:import-file", { path: pdf, name: "Some Paper.pdf" });
  assert.equal(res.ok, true, res.text);
  assert.match(res.name, /^Some Paper\.pdf$/);
  assert.ok(fs.existsSync(res.path) && res.path.endsWith("Some Paper.pdf"));
  assert.equal(fs.readFileSync(res.path, "latin1").startsWith("%PDF-"), true);

  const fake = path.join(dir, "fake.pdf");
  fs.writeFileSync(fake, "MZ this is a program, not a PDF");
  res = await main.invoke("tools:import-file", { path: fake, name: "fake.pdf" });
  assert.equal(res.ok, false);
  assert.match(res.text, /does not look like a Word, Excel, PowerPoint or PDF file/);
  // a ZIP renamed to .pdf is not one either, and a PDF renamed to .docx is not a Word file
  const zipAsPdf = path.join(dir, "z.pdf");
  fs.writeFileSync(zipAsPdf, Buffer.from("PK\x03\x04 not a pdf"));
  assert.equal((await main.invoke("tools:import-file", { path: zipAsPdf, name: "z.pdf" })).ok, false);
  const pdfAsDocx = path.join(dir, "p.docx");
  fs.writeFileSync(pdfAsDocx, "%PDF-1.7\n");
  assert.equal((await main.invoke("tools:import-file", { path: pdfAsDocx, name: "p.docx" })).ok, false);
});
