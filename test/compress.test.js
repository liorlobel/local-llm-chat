"use strict";
// CONTEXT: the context meter, the running time and compression (contextmeter.js). Compressing
// puts a summary marker into the chat: requests carry the summary instead of what is above it,
// and the chat keeps every message. The main process reports the server's window size and
// its token count for each reply.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

const { loadMain } = require("./helpers/electron-stub");
const { waitFor, listen, close } = require("./helpers/mock-servers");
const { load } = require("./helpers/page");

const T = { timeout: 15000 };
const main = loadMain();

// ---------------- the main process ----------------

// A server with the GET routes of one kind of backend, and `chat` for POSTs.
async function serve(t, routes, chat) {
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.method === "POST" && chat) {
      server.bodies.push(JSON.parse(body));
      return chat(JSON.parse(body), res);
    }
    const found = routes[req.url];
    res.writeHead(found ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(found || { error: "not found" }));
  });
  server.bodies = [];
  const port = await listen(server);
  t.after(() => close(server));
  server.url = "http://127.0.0.1:" + port;
  return server;
}

async function done(server, backend, extra) {
  await main.ready;
  const id = "ctx-" + Math.random().toString(36).slice(2);
  const mine = () => main.sent.filter((e) => e.data && e.data.id === id);
  await main.invoke("chat:start", Object.assign({
    id, baseUrl: server.url, backend, model: "m", temperature: 0.5, messages: [{ role: "user", content: "hi" }],
  }, extra));
  await waitFor(() => mine().some((e) => e.channel === "chat-done" || e.channel === "chat-error"));
  assert.deepEqual(mine().filter((e) => e.channel === "chat-error"), []);
  return mine().find((e) => e.channel === "chat-done").data;
}

const sse = (res, chunks) => {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const c of chunks) res.write("data: " + JSON.stringify(c) + "\n\n");
  res.end("data: [DONE]\n\n");
};

test("the window size of each kind of server, or 0", T, async (t) => {
  await main.ready;
  const ask = async (url, backend, model) => {
    const said = await main.invoke("app:context", { baseUrl: url, backend, model });
    // With tools on and no Context length set, only Ollama is asked for a length.
    assert.equal(said.withTools, backend === "ollama" ? 16384 : 0);
    return said.tokens;
  };
  const llama = await serve(t, { "/props": { default_generation_settings: { n_ctx: 131072 } } });
  assert.equal(await ask(llama.url, "openai", "m"), 131072);
  const lmStudio = await serve(t, { "/api/v0/models": { data: [{ id: "m", loaded_context_length: 8192, max_context_length: 99999 }] } });
  assert.equal(await ask(lmStudio.url, "openai", "m"), 8192);
  const vllm = await serve(t, { "/v1/models": { data: [{ id: "m", max_model_len: 32768 }] } });
  assert.equal(await ask(vllm.url, "openai", "m"), 32768);
  const ollama = await serve(t, { "/api/ps": { models: [{ name: "m:latest", context_length: 4096 }] } });
  assert.equal(await ask(ollama.url, "ollama", "m:latest"), 4096);
  assert.equal(await ask(ollama.url, "ollama", "not-loaded"), 0);
  const silent = await serve(t, {});
  assert.equal(await ask(silent.url, "openai", "m"), 0);
  assert.equal(await ask("not a url", "openai", "m"), 0);
});

test("chat-done says when the reply did not end by itself", T, async (t) => {
  const content = { choices: [{ delta: { content: "The user asked" } }] };
  const stream = (chunks, end) => serve(t, {}, (body, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const c of chunks) res.write("data: " + JSON.stringify(c) + "\n\n");
    if (end !== null) res.end(end);
  });
  const ending = (reason) => ({ choices: [{ delta: {}, finish_reason: reason }] });
  const marked = async (server, backend) => (await done(server, backend || "openai")).incomplete;
  assert.equal(await marked(await stream([content, ending("length")], "data: [DONE]\n\n")), "length");
  assert.equal(await marked(await stream([content], "")), "closed");
  assert.equal(await marked(await stream([content, ending("stop")], "")), undefined);
  assert.equal(await marked(await stream([content], "data: [DONE]")), undefined, "no newline after the end marker");
  const ollama = await serve(t, {}, (body, res) => {
    res.writeHead(200);
    res.end(JSON.stringify({ message: { content: "x" }, done: true, done_reason: "length" }) + "\n");
  });
  assert.equal(await marked(ollama, "ollama"), "length");

  const open = await stream([content], null);
  const id = "ctx-stopped";
  await main.invoke("chat:start", { id, baseUrl: open.url, backend: "openai", model: "m", temperature: 0.5, messages: [] });
  await waitFor(() => main.sent.some((e) => e.channel === "chat-token" && e.data.id === id));
  await main.invoke("chat:stop", id);
  await waitFor(() => main.sent.some((e) => e.channel === "chat-done" && e.data.id === id));
  assert.equal(main.sent.find((e) => e.channel === "chat-done" && e.data.id === id).data.incomplete, "stopped");
});

test("the server's count of the request comes with chat-done", T, async (t) => {
  const openai = await serve(t, {}, (body, res) => sse(res, [
    { choices: [{ delta: { content: "hello" } }] },
    { choices: [], usage: { prompt_tokens: 123, completion_tokens: 4 } },
  ]));
  assert.deepEqual((await done(openai, "openai")).usage, { prompt: 123, completion: 4 });
  assert.deepEqual(openai.bodies[0].stream_options, { include_usage: true });

  const ollama = await serve(t, {}, (body, res) => {
    res.writeHead(200);
    res.write(JSON.stringify({ message: { content: "hello" }, done: false }) + "\n");
    res.end(JSON.stringify({ message: { content: "" }, done: true, prompt_eval_count: 77 }) + "\n");
  });
  assert.deepEqual((await done(ollama, "ollama")).usage, { prompt: 77, completion: 0 });
  assert.equal(ollama.bodies[0].stream_options, undefined);
});

test("a server that refuses stream_options is asked again without it", T, async (t) => {
  for (const status of [400, 422]) {
    const strict = await serve(t, {}, (body, res) => {
      if (body.stream_options) {
        res.writeHead(status);
        return res.end("unknown parameter: stream_options");
      }
      sse(res, [{ choices: [{ delta: { content: "hello" } }] }]);
    });
    const d = await done(strict, "openai");
    assert.equal(d.usage, undefined);
    assert.equal(strict.bodies.length, 2);
  }
});

// ---------------- the page ----------------

const long = (tag, words) => tag + " " + "word ".repeat(words);
async function exchange(h, question, answer) {
  await h.send(question);
  h.token(answer);
  await h.done();
}
const isSummary = (p) => p.id.startsWith("sum-");
const summaries = (h) => h.log.startChat.filter(isSummary);
const chats = (h) => h.log.startChat.filter((p) => !isSummary(p));
async function answerSummary(h, text) {
  const id = summaries(h).slice(-1)[0].id;
  h.cbs.token({ id, text });
  h.cbs.done({ id });
  await h.settle();
}
const roles = (h) => h.conv().messages.map((m) => m.role);
const text = (h, id) => h.doc.getElementById(id).textContent;
const button = (h, label) => h.doc.querySelectorAll("button").find((b) => b.textContent === label);

test("Compress now keeps every message and sends a summary instead of the older ones", T, async () => {
  const h = await load({ window: 100000 });
  for (let i = 1; i <= 3; i++) await exchange(h, long("question" + i, 60), long("answer" + i, 60));
  const before = h.conv().messages.map((m) => m.content);

  h.doc.getElementById("ctxMeter").click();
  await h.settle();
  assert.equal(h.doc.getElementById("ctxCompress").disabled, false);
  h.doc.getElementById("ctxCompress").click();
  await h.settle();
  assert.equal(h.generating(), true);
  assert.match(text(h, "runTimer"), /^Summarizing older messages - /);
  const asked = summaries(h)[0];
  assert.equal(asked.useTools, false);
  assert.match(asked.messages[1].content, /question1[\s\S]*answer2/);
  assert.ok(!asked.messages[1].content.includes("question3"), "the newest exchange stays as it is");

  await answerSummary(h, "They asked two things.");
  assert.equal(h.generating(), false);
  assert.deepEqual(roles(h), ["user", "assistant", "user", "assistant", "summary", "user", "assistant"]);
  assert.deepEqual(h.conv().messages.filter((m) => m.role !== "summary").map((m) => m.content), before);

  await h.send("question4");
  const sent = chats(h).slice(-1)[0].messages;
  assert.match(sent[0].content, /Summary of the earlier part[^\n]*\nThey asked two things\./);
  assert.ok(sent[0].content.indexOf("They asked two things.") < sent[0].content.indexOf("[Tools]"), "the tools note stays last");
  const rest = JSON.stringify(sent.slice(1));
  assert.ok(!rest.includes("question1") && !rest.includes("answer2"));
  assert.ok(rest.includes("question3") && rest.includes("answer3") && rest.includes("question4"));
});

test("a second compression folds the first summary in", T, async () => {
  const h = await load({ window: 100000 });
  for (let i = 1; i <= 2; i++) await exchange(h, long("question" + i, 60), long("answer" + i, 60));
  h.run("window.ContextMeter.compressNow()");
  await h.settle();
  await answerSummary(h, "First notes.");
  await exchange(h, long("question3", 60), long("answer3", 60));
  h.run("window.ContextMeter.compressNow()");
  await h.settle();
  assert.match(summaries(h)[1].messages[1].content, /Summary of what came before:\nFirst notes\.[\s\S]*question2/);
});

test("past 80% of the window, a send summarizes the older part first", T, async () => {
  const h = await load({ window: 4000 });
  await exchange(h, long("question1", 1000), "short answer one");
  await exchange(h, long("question2", 700), long("answer2", 700));
  assert.equal(summaries(h).length, 0);
  await h.send(long("question3", 700));
  assert.equal(summaries(h).length, 1);
  assert.equal(chats(h).length, 2, "the reply waits for the summary");
  await answerSummary(h, "Short.");
  assert.equal(chats(h).length, 3);
  const sent = JSON.stringify(chats(h)[2].messages.slice(1));
  assert.ok(!sent.includes("question1"));
  assert.ok(sent.includes("question2") && sent.includes("question3"));
  h.token("answer3");
  await h.done();
  assert.deepEqual(roles(h), ["user", "assistant", "summary", "user", "assistant", "user", "assistant"]);
});

test("automatic compression can be switched off", T, async () => {
  const h = await load({ window: 2000, storage: { "llmchat.settings.v1": JSON.stringify({ compress: false }) } });
  await exchange(h, long("question1", 1000), "a");
  await exchange(h, long("question2", 1000), "b");
  await h.send(long("question3", 1000));
  assert.equal(summaries(h).length, 0);
});

// 1.2.3 deletes messages when its "compress" setting is on; this version must leave it off.
test("the setting 1.2.3 reads is left off, and the choice is kept under another name", T, async () => {
  const saved = (h) => JSON.parse(h.run("localStorage.getItem(LS.settings)"));
  const from = async (s) => load({ window: 2000, storage: s ? { "llmchat.settings.v1": JSON.stringify(s) } : {} });

  // a fresh profile, and one last saved by 1.2.3 with compression on: on here, off for 1.2.3
  for (const before of [null, { compress: true, temperature: 0.2 }]) {
    const h = await from(before);
    assert.equal(saved(h).compress, false, "written at start-up, before Settings is ever opened");
    assert.equal(saved(h).autoSummary, true);
    if (before) assert.equal(saved(h).temperature, 0.2);
    h.run("openSettings(); closeSettings()");
    assert.equal(saved(h).compress, false);
    assert.equal(saved(h).autoSummary, true);
  }

  // switched off in 1.2.3: still off here
  const off = await from({ compress: false });
  off.run("openSettings(); closeSettings()");
  assert.equal(saved(off).autoSummary, false);
  assert.equal(saved(off).compress, false);

  // switching it back on here does not switch 1.2.3's on
  off.run("openSettings(); document.getElementById('setCompress').checked = true; closeSettings()");
  assert.equal(saved(off).autoSummary, true);
  assert.equal(saved(off).compress, false);

  // the choice survives another start
  const again = await from({ compress: false, autoSummary: true });
  assert.equal(again.run("settings.autoSummary"), true);
});

test("Stop while summarizing ends the turn and leaves the chat as it was", T, async () => {
  const h = await load({ window: 4000 });
  await exchange(h, long("question1", 1000), "answer1");
  await exchange(h, long("question2", 1000), "answer2");
  await h.send(long("question3", 1000));
  const id = summaries(h)[0].id;
  await h.stop();
  assert.deepEqual(h.log.stopChat, [id]);
  assert.equal(h.generating(), false);
  assert.equal(chats(h).length, 2, "no reply is asked for");
  assert.deepEqual(roles(h), ["user", "assistant", "user", "assistant", "user"]);
  h.cbs.done({ id }); // what the main process sends for the stopped request
  await h.settle();
  assert.equal(h.generating(), false);
  assert.ok(!h.conv().messages.some((m) => m.role === "summary"));
});

test("a failed summary sends the chat whole", T, async () => {
  const h = await load({ window: 4000 });
  await exchange(h, long("question1", 1000), "answer1");
  await exchange(h, long("question2", 1000), "answer2");
  await h.send(long("question3", 1000));
  h.cbs.error({ id: summaries(h)[0].id, error: "HTTP 500" });
  await h.settle();
  assert.equal(chats(h).length, 3);
  assert.ok(JSON.stringify(chats(h)[2].messages).includes("question1"));
  assert.ok(!h.conv().messages.some((m) => m.role === "summary"));
});

test("Undo and Regenerate drop the summary; export keeps every message", T, async () => {
  const h = await load({ window: 100000 });
  await exchange(h, long("only question", 80), long("only answer", 80));
  const compress = async () => {
    h.run("window.ContextMeter.compressNow()");
    await h.settle();
    await answerSummary(h, "Notes.");
  };
  await compress(); // one exchange: all of it is summarized, the line comes last
  assert.deepEqual(roles(h), ["user", "assistant", "summary"]);
  const markdown = h.run("convToMarkdown(currentConv())");
  assert.match(markdown, /only question[\s\S]*only answer[\s\S]*the model got a summary of the messages above/);

  button(h, "Undo").click();
  await h.settle();
  assert.deepEqual(roles(h), ["user", "assistant"]);

  await compress();
  const regenerate = button(h, "Regenerate");
  assert.ok(regenerate.closest(".msg.assistant"), "Regenerate stays on the reply");
  regenerate.click();
  await h.settle();
  const sent = chats(h).slice(-1)[0].messages;
  assert.ok(!sent[0].content.includes("Notes."));
  assert.ok(JSON.stringify(sent).includes("only question"));
  assert.ok(!h.conv().messages.some((m) => m.role === "summary"));
});

test("the meter shows the server's count, or an estimate", T, async () => {
  const h = await load({ window: 100000 });
  assert.ok(h.doc.getElementById("ctxMeter").classList.contains("hidden"), "no chat, no meter");
  await h.send("hi");
  h.token("hello");
  h.cbs.done({ id: h.run("streamId"), usage: { prompt: 5000 } });
  await h.settle();
  assert.match(text(h, "ctxMeter"), /^Context 5\.0k \/ 100k \(5%\)$/);
  assert.equal(h.log.contextWindow[0].model, "m1");

  const unknown = await load();
  await exchange(unknown, "hi", "hello");
  assert.match(text(unknown, "ctxMeter"), /^Context ~\d+ tokens$/);
});

test("a count far below what was sent is not believed", T, async () => {
  const h = await load({ window: 100000 });
  await h.send(long("question", 2000));
  h.token("ok");
  h.cbs.done({ id: h.run("streamId"), usage: { prompt: 3 } }); // a cached or cut prompt
  await h.settle();
  assert.match(text(h, "ctxMeter"), /^Context ~/);
});

test("the running time shows while a turn runs, and stays under its reply", T, async () => {
  const h = await load();
  const timer = h.doc.getElementById("runTimer");
  assert.ok(timer.classList.contains("hidden"));
  await h.send("hi");
  assert.ok(!timer.classList.contains("hidden"));
  assert.match(timer.textContent, /^Working - 0 s$/);
  h.token("a long reply");
  await h.sleep(1100);
  assert.match(timer.textContent, /^Writing - 1 s$/);
  await h.done();
  assert.ok(timer.classList.contains("hidden"));
  assert.ok(h.conv().messages[1].ms >= 1000);
  assert.match(h.doc.querySelector(".turn-time").textContent, /^Took 1 s$/);
});

test("while a tool waits for an answer, the time says so; Esc closes the meter first", T, async () => {
  const h = await load();
  await h.send("list my notes");
  await h.done([{ id: "c1", name: "list_directory", arguments: JSON.stringify({ path: "C:\\notes" }) }]);
  assert.match(text(h, "runTimer"), /^Waiting for your answer - 0 s/);
  h.doc.getElementById("ctxMeter").click();
  await h.settle();
  assert.ok(h.doc.getElementById("ctxPanel"));
  assert.equal(h.doc.getElementById("ctxCompress").disabled, true, "not while a turn runs");
  await h.escape();
  assert.equal(h.doc.getElementById("ctxPanel"), null);
  assert.equal(h.generating(), true, "the first Esc only closes the panel");
  await h.stop();
  assert.equal(h.generating(), false);
});

const compressWith = async (h, notes) => {
  h.run("window.ContextMeter.compressNow()");
  await h.settle();
  await answerSummary(h, notes);
};
const NO_AUTO = { "llmchat.settings.v1": JSON.stringify({ compress: false }) };
const asked = (p) => p.messages[1].content;
const inside = (p) => asked(p).slice(asked(p).indexOf("<conversation>\n") + 15, asked(p).lastIndexOf("\n</conversation>"));
const halves = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

test("a part longer than the window is summarized in passes, and none of it is left out", T, async () => {
  const h = await load({ window: 4000, storage: NO_AUTO });
  const numbers = Array.from({ length: 4000 }, (_, i) => "n" + i).join(" ");
  await exchange(h, numbers, "answer-one");
  for (const n of [2, 3, 4]) await exchange(h, long("question" + n, 600), "answer-" + n);
  h.run("window.ContextMeter.compressNow()");
  await h.settle();
  let passes = 0;
  while (h.generating()) {
    passes++;
    assert.match(text(h, "runTimer"), new RegExp("^Summarizing older messages \\(" + passes + " of \\d+\\) - "));
    await answerSummary(h, "Notes " + passes + ".");
  }
  const all = summaries(h);
  assert.equal(all.length, passes);
  assert.ok(passes >= 3);
  assert.ok(all.every((p) => asked(p).length < 2400 * 4), "each pass fits the window");
  assert.ok(!asked(all[0]).includes("<notes>"));
  assert.match(asked(all[1]), /<notes>\nNotes 1\.\n<\/notes>/);
  // The parts put together again are the older messages, whole.
  const seen = all.map(inside).join("\n\n").split("\n\n(continued) ").join("");
  assert.ok(seen.includes("User: " + numbers));
  assert.ok(seen.includes(long("question3", 600).trim()) && seen.includes("answer-3"));
  assert.ok(!seen.includes("question4"));
  assert.equal(h.conv().messages.find((m) => m.role === "summary").content, "Notes " + passes + ".");
});

test("Stop between passes ends the whole summary", T, async () => {
  const h = await load({ window: 4000, storage: NO_AUTO });
  await exchange(h, long("question1", 3000), "answer1");
  await exchange(h, "question2", "answer2");
  h.run("window.ContextMeter.compressNow()");
  await h.settle();
  await answerSummary(h, "Notes 1.");
  assert.equal(summaries(h).length, 2);
  await h.stop();
  assert.equal(h.generating(), false);
  assert.equal(summaries(h).length, 2);
  assert.ok(!roles(h).includes("summary"));
});

test("no request is left with half a character", T, async () => {
  const h = await load({ window: 4000, storage: NO_AUTO });
  await exchange(h, "x" + "😀".repeat(6000), "answer1");
  h.run("currentConv().messages.push({ role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'write_file', arguments: 'x' + '😀'.repeat(2000) }] })");
  await exchange(h, "question2", "answer2");
  h.run("window.ContextMeter.compressNow()");
  await h.settle();
  while (h.generating()) await answerSummary(h, "Notes.");
  assert.ok(summaries(h).length > 1);
  for (const p of summaries(h)) assert.ok(!halves.test(asked(p)));
});

test("a summary that did not end by itself is not used", T, async () => {
  const h = await load({ window: 100000 });
  for (const n of [1, 2]) await exchange(h, long("question" + n, 60), long("answer" + n, 60));
  for (const [how, said] of [["length", /ran out of room/], ["closed", /connection closed/]]) {
    h.run("window.ContextMeter.compressNow()");
    await h.settle();
    const id = summaries(h).slice(-1)[0].id;
    h.cbs.token({ id, text: "The user asked" });
    h.cbs.done({ id, incomplete: how });
    await h.settle();
    assert.equal(h.generating(), false);
    assert.ok(!roles(h).includes("summary"));
    assert.match(h.doc.querySelector(".toast").textContent, said);
  }
});

test("Compress now does not take the newest exchange along when there is an older one", T, async () => {
  const h = await load({ window: 100000 });
  await exchange(h, "hi", "Hello! How can I help?");
  await exchange(h, long("write a parser", 30), long("code", 300));
  h.doc.getElementById("ctxMeter").click();
  await h.settle();
  assert.equal(h.doc.getElementById("ctxCompress").disabled, true);
  h.run("window.ContextMeter.compressNow()");
  await h.settle();
  assert.equal(summaries(h).length, 0);
  assert.equal(h.generating(), false);
});

test("Compress now leaves a question that has no answer", T, async () => {
  const h = await load({ window: 100000 });
  await h.send(long("here is a long log", 500));
  h.cbs.error({ id: h.run("streamId"), error: "HTTP 400: too long" });
  await h.settle();
  h.run("window.ContextMeter.compressNow()");
  await h.settle();
  assert.equal(summaries(h).length, 0);
});

test("only the latest summary line has Undo", T, async () => {
  const h = await load({ window: 100000 });
  for (const n of [1, 2]) await exchange(h, long("question" + n, 60), long("answer" + n, 60));
  await compressWith(h, "First.");
  await exchange(h, long("question3", 60), long("answer3", 60));
  await compressWith(h, "Second.");
  const undos = () => h.doc.querySelectorAll(".summary-head").map((head) => head.querySelectorAll("button").some((b) => b.textContent === "Undo"));
  assert.deepEqual(undos(), [false, true]);
  button(h, "Undo").click();
  await h.settle();
  assert.deepEqual(undos(), [true]);
});

test("the server's count is dropped when messages are taken back", T, async () => {
  const h = await load({ window: 100000 });
  const counted = async () => {
    h.token("hello");
    h.cbs.done({ id: h.run("streamId"), usage: { prompt: 5000 } });
    await h.settle();
    assert.ok(h.conv().usage);
  };
  await h.send("hi");
  await counted();
  button(h, "Regenerate").click();
  await h.settle();
  assert.equal(h.conv().usage, undefined);
  await counted();
  button(h, "Edit").click();
  await h.settle();
  button(h, "Save and resend").click();
  await h.settle();
  assert.equal(h.conv().usage, undefined);
});

test("the window is asked for again after Connect and after a failed reply", T, async () => {
  const opts = { window: 4096 };
  const h = await load(opts);
  await exchange(h, "hi", "hello");
  assert.match(text(h, "ctxMeter"), / \/ 4\.1k /);
  opts.window = 131072;
  h.doc.getElementById("setServerUrl").value = "http://127.0.0.1:8080";
  h.doc.getElementById("connectBtn").click();
  await h.settle();
  assert.match(text(h, "ctxMeter"), / \/ 131k /);
  opts.window = 8192;
  await h.send("again");
  h.cbs.error({ id: h.run("streamId"), error: "HTTP 400" });
  await h.settle();
  assert.match(text(h, "ctxMeter"), / \/ 8\.2k /);
});

test("Ollama with tools on is measured against the length a reply asks for", T, async () => {
  const server = { baseUrl: "http://127.0.0.1:11434", backend: "ollama", models: ["m1"] };
  const on = await load({ server, window: 4096, toolsWindow: 16384 });
  await exchange(on, long("question1", 1000), "answer1");
  await exchange(on, long("question2", 1000), "answer2");
  assert.match(text(on, "ctxMeter"), / \/ 16k /);
  await exchange(on, long("question3", 1000), "answer3");
  assert.equal(summaries(on).length, 0, "about a quarter full");
  on.run("window.ContextMeter.compressNow()");
  await on.settle();
  assert.equal(summaries(on)[0].contextLength, 16384);

  const off = await load({ server, window: 4096, toolsWindow: 16384, tools: { enabled: false, ask: true, roots: [] } });
  await exchange(off, "hi", "hello");
  assert.match(text(off, "ctxMeter"), / \/ 4\.1k /);
});

// Answers every request of the summary that is running with `notes`.
async function answerAll(h, notes) {
  while (h.generating()) await answerSummary(h, notes);
}
const whole = (h) => summaries(h).map(inside).join("\n\n").split("\n\n(continued) ").join("");
const TOO_LONG = "HTTP 400: the request exceeds the available context size (16384 tokens), try increasing it";

test("a summary is judged against what it replaces: call arguments and pictures count", T, async () => {
  const h = await load({ window: 16000, storage: NO_AUTO });
  await exchange(h, "write the table", "ok");
  h.run("currentConv().messages.splice(1, 1," +
    "{ role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'write_file', arguments: 'x '.repeat(24000) }] }," +
    "{ role: 'tool', name: 'write_file', toolCallId: 'c', content: 'Wrote the file.' }," +
    "{ role: 'assistant', content: 'Done.' })");
  h.run("currentConv().messages[0].images = [1, 2, 3, 4].map((i) => ({ url: 'data:image/png;base64,AA==', name: i + '.png' }))");
  await exchange(h, "thanks", "welcome");
  h.run("window.ContextMeter.compressNow()");
  await h.settle();
  await answerAll(h, long("notes", 400));
  assert.ok(roles(h).includes("summary"));
  assert.ok(whole(h).includes("x ".repeat(24000)), "the arguments went in whole");
});

test("text that holds more tokens than it looks goes in more passes", T, async () => {
  const h = await load({ window: 16384, storage: NO_AUTO });
  const table = Array.from({ length: 2500 }, (_, i) => i + "," + (i * 7919 % 100000) + ".5").join("\n"); // about 35,000 characters
  await exchange(h, table, "read");
  await exchange(h, "next", "ok");
  h.run("window.ContextMeter.compressNow()");
  await h.settle();
  await answerAll(h, "Notes.");
  assert.ok(summaries(h).length >= 3, "a digit counts as a token");
  assert.ok(summaries(h).every((p) => inside(p).length < 14000));
  assert.ok(whole(h).includes("User: " + table));
  assert.ok(summaries(h).every((p) => p.noTruncate === true));
  assert.equal(chats(h)[0].noTruncate, undefined);
});

test("a pass the server finds too long is cut smaller and sent again", T, async () => {
  for (const refuse of [(id, h) => h.cbs.error({ id, error: TOO_LONG }), (id, h) => h.cbs.done({ id, incomplete: "length" })]) {
    const h = await load({ window: 100000 });
    const essay = long("essay", 8000).trim();
    await exchange(h, essay, "read");
    await exchange(h, "next", "ok");
    h.run("window.ContextMeter.compressNow()");
    await h.settle();
    refuse(summaries(h)[0].id, h);
    await h.settle();
    assert.equal(h.generating(), true);
    assert.ok(inside(summaries(h)[1]).length < inside(summaries(h)[0]).length * 0.7);
    await answerAll(h, "Notes.");
    assert.ok(roles(h).includes("summary"));
    const accepted = summaries(h).slice(1).map(inside).join("\n\n").split("\n\n(continued) ").join("");
    assert.ok(accepted.includes("User: " + essay));
  }
});

test("a server that keeps refusing is given up on after two smaller tries", T, async () => {
  const h = await load({ window: 100000 });
  await exchange(h, long("essay", 8000), "read");
  await exchange(h, "next", "ok");
  h.run("window.ContextMeter.compressNow()");
  await h.settle();
  while (h.generating() && summaries(h).length < 8) {
    h.cbs.error({ id: summaries(h).slice(-1)[0].id, error: TOO_LONG });
    await h.settle();
  }
  assert.equal(summaries(h).length, 3);
  assert.ok(!roles(h).includes("summary"));
  assert.match(h.doc.querySelector(".toast").textContent, /Could not summarize/);
});

test("a small window is asked for a shorter summary", T, async () => {
  const h = await load({ window: 2048, storage: NO_AUTO });
  await exchange(h, long("question1", 100), "answer1");
  await exchange(h, "question2", "answer2");
  h.run("window.ContextMeter.compressNow()");
  await h.settle();
  assert.match(asked(summaries(h)[0]), /at most about 154 words/);
});

test("a failed automatic summary is not asked for again before every step of a tool turn", T, async () => {
  const h = await load({
    window: 4000,
    tools: { enabled: true, ask: false, roots: [{ path: "C:\\notes", exists: true, writable: false }] },
    autoRun: () => ({ ok: true, text: "a.txt", summary: "1 file" }),
  });
  await exchange(h, long("question1", 1000), "answer1");
  await exchange(h, long("question2", 1000), "answer2");
  await h.send(long("question3", 1000));
  h.cbs.error({ id: summaries(h)[0].id, error: "HTTP 500" });
  await h.settle();
  for (const id of ["c1", "c2", "c3"]) {
    await h.done([{ id, name: "list_directory", arguments: JSON.stringify({ path: "C:\\notes" }) }]);
    await h.waitFor(() => chats(h).slice(-1)[0].messages.some((m) => m.tool_call_id === id), "the reply after " + id);
  }
  assert.equal(summaries(h).length, 1);
  // The next turn tries again, and so does Regenerate.
  h.token("done");
  await h.done();
  button(h, "Regenerate").click();
  await h.settle();
  assert.equal(summaries(h).length, 2);
  h.cbs.error({ id: summaries(h)[1].id, error: "HTTP 500" });
  await h.settle();
  h.token("done again");
  await h.done();
  await h.send("question4");
  assert.equal(summaries(h).length, 3);
});

test("Compress now leaves a question whose answer is only blank lines", T, async () => {
  const h = await load({ window: 100000 });
  await exchange(h, long("here is a long log", 500), "\n\n");
  h.run("window.ContextMeter.compressNow()");
  await h.settle();
  assert.equal(summaries(h).length, 0);
});

test("Ollama is told not to cut a summary request", T, async (t) => {
  const ollama = await serve(t, {}, (body, res) => {
    res.writeHead(200);
    res.end(JSON.stringify({ message: { content: "x" }, done: true }) + "\n");
  });
  await done(ollama, "ollama", { noTruncate: true });
  await done(ollama, "ollama");
  assert.deepEqual([ollama.bodies[0].truncate, ollama.bodies[0].shift], [false, false]);
  assert.deepEqual([ollama.bodies[1].truncate, ollama.bodies[1].shift], [undefined, undefined]);
});

const marks = (h) => roles(h).filter((r) => r === "summary").length;
async function compressAnswered(h, notes) {
  h.run("window.ContextMeter.compressNow()");
  await h.settle();
  await answerAll(h, notes);
}
const pictures = "currentConv().messages[0].images = [1, 2, 3, 4].map((i) => ({ url: 'data:image/png;base64,AA==', name: i + '.png' }))";

test("pictures, call arguments and the summary before all count as replaced", T, async () => {
  const seen = await load({ window: 100000 });
  await exchange(seen, "look at these", "ok");
  seen.run(pictures);
  await exchange(seen, "thanks", "welcome");
  await compressAnswered(seen, long("notes", 100));
  assert.equal(marks(seen), 1, "pictures count");

  const called = await load({ window: 100000 });
  await exchange(called, "write it", "ok");
  called.run("currentConv().messages[1].toolCalls = [{ id: 'c', name: 'write_file', arguments: 'x '.repeat(4000) }]");
  await exchange(called, "thanks", "welcome");
  await compressAnswered(called, long("notes", 400));
  assert.equal(marks(called), 1, "arguments count");

  const again = await load({ window: 100000 });
  await exchange(again, long("question1", 300), long("answer1", 300));
  await exchange(again, long("question2", 60), long("answer2", 60));
  await compressAnswered(again, long("first", 300));
  await exchange(again, "more", "sure");
  await compressAnswered(again, long("second", 300));
  assert.equal(marks(again), 2, "the summary before counts");
});

test("a summary no shorter than what it replaces is not used", T, async () => {
  const h = await load({ window: 100000 });
  await exchange(h, long("question1", 60), long("answer1", 60));
  await exchange(h, long("question2", 60), long("answer2", 60));
  await compressAnswered(h, long("notes", 400));
  assert.equal(marks(h), 0);
  assert.match(h.doc.querySelector(".toast").textContent, /no shorter/);
});

test("capitals and signs are counted as more than small letters", T, async () => {
  for (const text of ["ACGT".repeat(10000), "{;".repeat(15000)]) {
    const h = await load({ window: 16384, storage: NO_AUTO });
    await exchange(h, text, "read");
    await exchange(h, "next", "ok");
    await compressAnswered(h, "Notes.");
    assert.ok(summaries(h).length >= 2);
    assert.ok(whole(h).includes("User: " + text));
  }
});

test("a refused pass in the middle is cut in two, keeping the notes and the later parts", T, async () => {
  const h = await load({ window: 4000, storage: NO_AUTO });
  const lines = Array.from({ length: 700 }, (_, i) => "line " + i + " of the essay about the gut").join("\n");
  await exchange(h, lines, "read");
  await exchange(h, "next", "ok");
  h.run("window.ContextMeter.compressNow()");
  await h.settle();
  const planned = Number(/\(1 of (\d+)\)/.exec(text(h, "runTimer"))[1]);
  await answerSummary(h, "Notes 1.");
  h.cbs.error({ id: summaries(h)[1].id, error: TOO_LONG });
  await h.settle();
  assert.match(asked(summaries(h)[2]), /<notes>\nNotes 1\.\n<\/notes>/);
  const total = Number(/\(2 of (\d+)\)/.exec(text(h, "runTimer"))[1]);
  assert.ok(total > planned && total <= 2 * planned, planned + " parts became " + total);
  await answerAll(h, "Notes 2.");
  const accepted = summaries(h).filter((_, i) => i !== 1);
  assert.equal(accepted.length, total);
  assert.ok(accepted.every((p, i) => inside(p).length > 300 || i === accepted.length - 1), "no scraps");
  assert.ok(accepted.map(inside).join("\n\n").split("\n\n(continued) ").join("").includes("User: " + lines));
});

test("a large window is asked for at most 600 words", T, async () => {
  const h = await load({ window: 100000 });
  await exchange(h, long("question1", 60), long("answer1", 60));
  await exchange(h, long("question2", 60), long("answer2", 60));
  h.run("window.ContextMeter.compressNow()");
  await h.settle();
  assert.match(asked(summaries(h)[0]), /at most about 600 words/);
});
