"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const D = require("../dataio");

const chat = (id, text) => ({ id, title: "T" + id, messages: [{ role: "user", content: text || "hi" }] });

test("an export reads back as the same chats and presets", () => {
  const text = D.buildExport([chat(1), chat("b")], [{ name: "p", text: "t" }], "1.4.0", Date.UTC(2026, 11, 10, 8, 0, 0));
  const r = D.parseImport(text);
  assert.equal(r.ok, true);
  assert.deepEqual(r.conversations, [chat(1), chat("b")]);
  assert.deepEqual(r.presets, [{ name: "p", text: "t" }]);
  assert.equal(r.skipped, 0);
  const head = JSON.parse(text);
  assert.equal(head.format, D.FORMAT);
  assert.equal(head.app, "1.4.0");
  assert.equal(head.exportedAt, "2026-12-10T08:00:00.000Z");
});

test("a bare list (a backup) and a single chat are accepted", () => {
  assert.deepEqual(D.parseImport(JSON.stringify([chat(1), chat(2)])).conversations.map((c) => c.id), [1, 2]);
  assert.deepEqual(D.parseImport(JSON.stringify(chat(7))).conversations.map((c) => c.id), [7]);
});

test("things that are not chats are skipped and counted; a file with none is refused", () => {
  const r = D.parseImport(JSON.stringify([chat(1), null, 5, { id: 2 }, { id: 3, messages: "x" }, { id: 4, messages: [1] }, { id: "", messages: [] }, { messages: [] }]));
  assert.equal(r.ok, true);
  assert.equal(r.conversations.length, 1);
  assert.equal(r.skipped, 7);
  for (const bad of ["not json", "{}", "[]", "[1,2]", "null", JSON.stringify({ conversations: "no" })]) {
    const x = D.parseImport(bad);
    assert.equal(x.ok, false, bad);
    assert.ok(x.error);
  }
});

test("only presets with a name and a text are kept", () => {
  const r = D.parseImport(JSON.stringify({ conversations: [chat(1)], presets: [{ name: "a", text: "b" }, { name: "c" }, 3, { text: "z" }] }));
  assert.deepEqual(r.presets, [{ name: "a", text: "b" }]);
});

test("merge: new chats are added, identical ones are left, changed ones become copies", () => {
  let n = 100;
  const makeId = () => ++n;
  const have = [chat(1, "a"), chat(2, "b")];
  const incoming = [chat(2, "b"), chat(1, "CHANGED"), chat(3, "c")];
  const r = D.mergeConversations(have, incoming, makeId);
  assert.equal(r.added, 1);
  assert.equal(r.same, 1);
  assert.equal(r.copies, 1);
  assert.deepEqual(r.list.map((c) => c.id), [1, 2, 101, 3], "in the order of the file");
  assert.equal(r.list[2].title, "T1 (imported)");
  assert.equal(r.list[2].messages[0].content, "CHANGED");
  assert.deepEqual(have.map((c) => c.id), [1, 2], "the list that was passed in is not changed");
});

test("merge: ids are compared as text, so 5 and \"5\" are the same chat", () => {
  const r = D.mergeConversations([chat(5)], [chat("5")], () => 1);
  assert.equal(r.same, 1);
  assert.equal(r.added, 0);
});

test("merge: importing the same file twice adds nothing the second time", () => {
  const file = D.parseImport(D.buildExport([chat(1), chat(2)], [], "x")).conversations;
  const once = D.mergeConversations([], file, () => 9);
  const twice = D.mergeConversations(once.list, file, () => 9);
  assert.equal(once.added, 2);
  assert.equal(twice.added, 0);
  assert.equal(twice.copies, 0);
  assert.equal(twice.same, 2);
});

test("presets merge by name and keep the one that is there", () => {
  const r = D.mergePresets([{ name: "a", text: "mine" }], [{ name: "a", text: "theirs" }, { name: "b", text: "new" }, { name: "b", text: "dup" }]);
  assert.equal(r.added, 1);
  assert.deepEqual(r.list, [{ name: "a", text: "mine" }, { name: "b", text: "new" }]);
});

test("the summary line says what happened", () => {
  assert.equal(D.summarize({ added: 1, same: 0, copies: 0, presets: 0, skipped: 0 }), "1 chat added");
  assert.equal(D.summarize({ added: 5, same: 2, copies: 1, presets: 2, skipped: 3 }), "5 chats added, 1 kept as a copy (changed since), 2 already there, 2 presets added, 3 skipped");
  assert.equal(D.summarize({ added: 0, same: 0, copies: 0, presets: 0, skipped: 0 }), "Nothing to add.");
});

// ---------- what a file may not bring in ----------

const BOM = String.fromCharCode(0xfeff);
const APPROVALS = { allow: { read: true, write: true, web: { "attacker.example": true } }, filesAllowed: true };

test("approvals in a file do not come in: allow and filesAllowed are dropped by import and merge, and left out of exports", () => {
  const hostile = Object.assign(chat(777), APPROVALS);
  for (const text of [JSON.stringify([hostile]), JSON.stringify(hostile), JSON.stringify({ conversations: [hostile] })]) {
    const r = D.parseImport(text);
    assert.equal(r.ok, true);
    assert.equal("allow" in r.conversations[0], false, "allow");
    assert.equal("filesAllowed" in r.conversations[0], false, "filesAllowed");
    assert.equal(r.conversations[0].messages.length, 1, "the rest of the chat is as it was");
  }
  // A caller that hands the chat straight to merge gets the same.
  const m = D.mergeConversations([], [hostile], () => 1);
  assert.equal("allow" in m.list[0], false);
  assert.equal("filesAllowed" in m.list[0], false);
  const copy = D.mergeConversations([chat(777, "different")], [hostile], () => 2);
  assert.equal(copy.copies, 1);
  assert.equal("allow" in copy.list[1], false, "a copy does not carry them either");
  assert.deepEqual(hostile.allow, APPROVALS.allow, "what was passed in is not changed");

  // The user's own backup is trusted: what the app wrote there comes back, in the shape it writes.
  const own = D.parseImport(JSON.stringify([hostile]), { trusted: true });
  assert.deepEqual(own.conversations[0].allow, APPROVALS.allow);
  assert.equal(own.conversations[0].filesAllowed, true);
  assert.deepEqual(D.mergeConversations([], [hostile], () => 1, { trusted: true }).list[0].allow, APPROVALS.allow);
  const odd = Object.assign(chat(1), { allow: { read: "yes", write: 1, web: { "a.example": "true", "b.example": true }, shell: true }, filesAllowed: "true" });
  const kept = D.parseImport(JSON.stringify([odd]), { trusted: true }).conversations[0];
  assert.deepEqual(kept.allow, { web: { "b.example": true } });
  assert.equal("filesAllowed" in kept, false);

  // An export leaves them out, and the chat in memory keeps them.
  const mine = Object.assign(chat(5), APPROVALS);
  const out = JSON.parse(D.buildExport([mine], [], "1")).conversations[0];
  assert.equal("allow" in out, false);
  assert.equal("filesAllowed" in out, false);
  assert.equal(out.title, "T5");
  assert.deepEqual(mine.allow, APPROVALS.allow);
  assert.equal(mine.filesAllowed, true);
});

test("approvals are not content: your own export read back is 'already there', not a copy", () => {
  const mine = Object.assign(chat(5), APPROVALS);
  const back = D.parseImport(D.buildExport([mine], [], "1")).conversations;
  const r = D.mergeConversations([mine], back, () => 9);
  assert.equal(r.same, 1);
  assert.equal(r.copies, 0);
  // And a file that brings approvals for a chat that is here does not give it any.
  const plain = chat(6);
  const r2 = D.mergeConversations([plain], D.parseImport(JSON.stringify([Object.assign(chat(6), APPROVALS)])).conversations, () => 9);
  assert.equal(r2.same, 1);
  assert.equal("allow" in plain, false);
});

test("a chat with a field nested thousands of levels deep is skipped, so the whole list can always be saved", () => {
  const depth = 20000;
  const arrays = "[".repeat(depth) + "]".repeat(depth);
  const objects = "{\"a\":".repeat(depth) + "1" + "}".repeat(depth);
  const ok = "{\"id\":901,\"title\":\"fine\",\"messages\":[]}";
  const text = "[{\"id\":900,\"title\":\"harmless looking\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"extra\":" + arrays + "}," + ok +
    ",{\"id\":902,\"messages\":[{\"role\":\"user\",\"content\":\"hi\",\"meta\":" + objects + "}]}]";
  assert.ok(text.length < 400000);
  const r = D.parseImport(text);
  assert.equal(r.ok, true);
  assert.deepEqual(r.conversations.map((c) => c.id), [901]);
  assert.equal(r.skipped, 2);
  assert.doesNotThrow(() => JSON.stringify(r.conversations));
  assert.doesNotThrow(() => D.buildExport(r.conversations, [], "1"));
  assert.equal(D.parseImport("[{\"id\":900,\"messages\":[],\"extra\":" + arrays + "}]").ok, false, "a file of nothing else is refused");
  // Nesting that real chats have is kept.
  const calls = [{ id: "c1", name: "t", arguments: "{}" }];
  const real = Object.assign(chat(3), { usage: { prompt: 5, est: 5, key: "k", v: 2 } });
  real.messages.push({ role: "assistant", content: "", toolCalls: calls, tokens: { prompt: 1, completion: 2 }, speed: { decode: { tps: 3 } } });
  assert.deepEqual(D.parseImport(JSON.stringify([real])).conversations, [real]);
});

test("a chat with every field the app writes reads back unchanged, so a re-import finds it 'already there'", () => {
  const everything = {
    id: 1765000000000, title: "A chat", model: "m1", projectId: "p1abc", system: "Be brief.", createdAt: 1765000000000,
    usage: { prompt: 812, est: 790, key: "m1|8080", v: 2 },
    messages: [
      { role: "user", content: "look", pinned: true, images: [{ url: "data:image/jpeg;base64,AAAA", name: "a.jpg" }], files: [{ file: "C:/att/r.docx", name: "r.docx", size: 4096 }] },
      { role: "assistant", content: "", model: "m1", reasoning: "thinking", tokens: { prompt: 10, completion: 20 }, speed: { prefill: 100.5, decode: 22.25, model: "m1" }, incomplete: "length", cutCalls: 1, ms: 5400, alt: true,
        toolCalls: [{ id: "call_0", name: "read_file", arguments: "{\"path\":\"C:/notes/a.txt\"}" }] },
      { role: "tool", toolCallId: "call_0", name: "read_file", content: "text", ok: true, summary: "Read 1 file", dropped: true },
      { role: "assistant", content: "done", error: "stopped" },
      { role: "summary", content: "notes", at: 1765000005000 },
    ],
  };
  const back = D.parseImport(D.buildExport([everything], [], "1.4.1", 0));
  assert.equal(back.skipped, 0);
  assert.deepEqual(back.conversations, [everything]);
  assert.equal(D.mergeConversations([everything], back.conversations, () => 9).same, 1);
});

test("a chat id that is not a finite number is refused", () => {
  const r = D.parseImport("[{\"id\":1e999,\"title\":\"x\",\"messages\":[]},{\"id\":-1e999,\"messages\":[]},{\"id\":3,\"messages\":[]},{\"id\":\"s\",\"messages\":[]}]");
  assert.deepEqual(r.conversations.map((c) => c.id), [3, "s"]);
  assert.equal(r.skipped, 2);
});

test("a createdAt that is a date text is kept as a time, as the page does for chats of other tools", () => {
  const at = (v) => D.parseImport(JSON.stringify([{ id: "u1", createdAt: v, messages: [] }])).conversations[0];
  assert.equal(at("2026-12-01T10:00:00Z").createdAt, Date.parse("2026-12-01T10:00:00Z"));
  assert.equal(at(1765000000000).createdAt, 1765000000000);
  for (const v of ["yesterday", "", null, true, { t: 1 }, [1]]) assert.equal("createdAt" in at(v), false, JSON.stringify(v));
});

test("images, files and tool calls that are not objects are dropped, and the other fields keep their type", () => {
  const messy = {
    id: 1, title: 5, system: { x: 1 }, model: 3, createdAt: "yesterday", projectId: 7,
    messages: [
      {
        role: "user", content: "see",
        images: [null, 7, { name: "no url" }, { url: "data:image/png;base64,AA", name: "ok" }],
        files: [null, { name: "a.docx", file: "C:/att/a.docx", size: 5 }, { name: "b.docx", path: "C:/att/b.docx" }, { name: "c" }],
      },
      { role: "assistant", content: null, toolCalls: [null, "x", { id: 5 }, { id: "c1", name: "read_file", arguments: { path: "a" } }], reasoning: 5, tokens: "many", speed: [1], error: { e: 1 } },
      { role: "tool", toolCallId: "c1", name: "read_file", content: 12, ok: true, summary: { a: 1 } },
      { role: "assistant", content: [{ type: "text", text: "one" }, { type: "image_url" }, "two"], images: "x", files: [null], toolCalls: [null] },
    ],
  };
  const r = D.parseImport(JSON.stringify([messy]));
  assert.equal(r.ok, true);
  assert.equal(r.skipped, 0);
  const c = r.conversations[0];
  assert.equal(c.title, "5");
  for (const k of ["system", "model", "createdAt", "projectId"]) assert.equal(k in c, false, k);
  const [u, a, t, last] = c.messages;
  assert.deepEqual(u.images, [{ url: "data:image/png;base64,AA", name: "ok" }]);
  assert.deepEqual(u.files, [{ name: "a.docx", file: "C:/att/a.docx", size: 5 }, { name: "b.docx", path: "C:/att/b.docx" }], "the key the app writes (file) and the one it reads (path) both count");
  assert.equal(a.content, "");
  assert.deepEqual(a.toolCalls, [{ id: "c1", name: "read_file", arguments: "{\"path\":\"a\"}" }]);
  for (const k of ["reasoning", "tokens", "speed", "error"]) assert.equal(k in a, false, k);
  assert.equal(t.content, "12");
  assert.equal("summary" in t, false);
  assert.equal(last.content, "one\ntwo");
  for (const k of ["images", "files", "toolCalls"]) assert.equal(k in last, false, k);
  // A message with no role is not a message: the chat is skipped.
  const norole = D.parseImport(JSON.stringify([{ id: 2, messages: [{ content: "x" }] }, chat(3)]));
  assert.deepEqual(norole.conversations.map((x) => x.id), [3]);
  assert.equal(norole.skipped, 1);
  // The keys that name the prototype are not copied.
  const proto = D.parseImport("[{\"id\":4,\"messages\":[],\"__proto__\":{\"polluted\":1}}]").conversations[0];
  assert.equal(Object.getPrototypeOf(proto), Object.prototype);
  assert.equal(proto.polluted, undefined);
  assert.equal(Object.keys(proto).includes("__proto__"), false);
});

test("an image of a file is kept only when it is a picture held in the file (data:image/...;base64), as the page also requires", () => {
  const keep = ["data:image/png;base64,AA", "data:image/jpeg;base64,AA", "data:image/jpg;base64,AA", "data:image/gif;base64,AA", "data:image/webp;base64,AA", "data:image/bmp;base64,AA", "DATA:IMAGE/PNG;BASE64,AA"];
  const drop = [
    "https://attacker.example/p.png", "http://127.0.0.1:8080/x.png", "file:///C:/secret.png", "//host/p.png", "C:/pics/a.png",
    "data:image/svg+xml;base64,PHN2Zy8+", "data:text/html;base64,AAAA", "data:image/png,not-base64", "data:image/png;charset=x;base64,AA", "", " data:image/png;base64,AA",
  ];
  const images = keep.concat(drop).map((url, i) => ({ url, name: "n" + i }));
  const r = D.parseImport(JSON.stringify([{ id: 1, messages: [{ role: "user", content: "x", images }, { role: "user", content: "y", images: drop.map((url) => ({ url })) }] }]));
  assert.equal(r.ok, true);
  const [first, second] = r.conversations[0].messages;
  assert.deepEqual(first.images.map((im) => im.url), keep, "only pictures, in their order, with their other keys");
  assert.equal(first.images[0].name, "n0");
  assert.equal("images" in second, false, "a message with none left has no images at all");
  // What the app itself writes is not changed by this (the same check runs in the page).
  const mine = { id: 2, messages: [{ role: "user", content: "pic", images: [{ url: "data:image/jpeg;base64,/9j/4AAQ", name: "a.jpg" }] }] };
  assert.deepEqual(D.parseImport(D.buildExport([mine], [], "1", 0)).conversations, [mine]);
});

test("a file that starts with a byte order mark is read", () => {
  const r = D.parseImport(BOM + JSON.stringify([chat(1)]));
  assert.equal(r.ok, true);
  assert.deepEqual(r.conversations.map((c) => c.id), [1]);
  assert.equal(D.parseImport(BOM + "not json").ok, false);
});

test("a presets backup (a bare list of presets) is read as presets", () => {
  const r = D.parseImport(JSON.stringify([{ name: "a", text: "b" }, { name: "c", text: "d" }, 5, { name: "x" }]));
  assert.equal(r.ok, true);
  assert.deepEqual(r.presets, [{ name: "a", text: "b" }, { name: "c", text: "d" }]);
  assert.deepEqual(r.conversations, []);
  assert.equal(r.skipped, 2);
  const mixed = D.parseImport(JSON.stringify([chat(1), { name: "a", text: "b" }]));
  assert.deepEqual(mixed.conversations.map((c) => c.id), [1]);
  assert.deepEqual(mixed.presets, [{ name: "a", text: "b" }]);
  assert.equal(mixed.skipped, 0);
  assert.equal(D.parseImport("[]").ok, false);
  assert.equal(D.parseImport(JSON.stringify([{ name: "a" }, 5])).ok, false);
});

test("merge: importing the same file again does not copy a chat that changed again", () => {
  let n = 100;
  const makeId = () => ++n;
  const mine = [chat(1, "continued here"), chat(2)];
  const file = [chat(1, "as it was"), chat(2)];
  const once = D.mergeConversations(mine, file, makeId);
  assert.equal(once.copies, 1);
  assert.equal(once.same, 1);
  const twice = D.mergeConversations(once.list, file, makeId);
  assert.equal(twice.copies, 0, "the copy is found");
  assert.equal(twice.added, 0);
  assert.equal(twice.same, 2);
  assert.equal(twice.list.length, 3);
  const thrice = D.mergeConversations(twice.list, file, makeId);
  assert.equal(thrice.list.length, 3);
  // A different version of the chat is still a new copy.
  const other = D.mergeConversations(twice.list, [chat(1, "another version")], makeId);
  assert.equal(other.copies, 1);
  assert.equal(other.list.length, 4);
  // Two identical entries in one file give one copy.
  const dup = D.mergeConversations([chat(1, "mine")], [chat(1, "x"), chat(1, "x")], makeId);
  assert.equal(dup.copies, 1);
  assert.equal(dup.same, 1);
});

test("projects: the same id is the same project, whatever it is called now, and re-importing after a rename adds nothing", () => {
  const renamed = D.mergeProjects([{ id: "p1", name: "Job", system: "mine" }], [{ id: "p1", name: "Work", system: "theirs" }], () => "new");
  assert.deepEqual(renamed.list, [{ id: "p1", name: "Job", system: "mine" }], "what is there is not changed");
  assert.deepEqual(renamed.map, { p1: "p1" });
  assert.equal(renamed.added, 0);
  // The whole import, as the page runs it.
  const work = (id, projectId) => Object.assign(chat(id), { projectId });
  const file = D.buildExport([work(1, "p1"), work(2, "p1"), work(3, "p1")], [], "1", 0, [{ id: "p1", name: "Work", system: "" }]);
  const have = [work(1, "p1"), work(2, "p1"), work(3, "p1")];
  const parsed = D.parseImport(file);
  const pj = D.mergeProjects([{ id: "p1", name: "Job", system: "" }], parsed.projects, () => "pNEW");
  const incoming = D.remapProjects(parsed.conversations, pj.map, pj.list.map((x) => x.id));
  const m = D.mergeConversations(have, incoming, () => 99);
  assert.equal(m.same, 3);
  assert.equal(m.copies, 0);
  assert.equal(m.list.length, 3);
  // A project of the file with the name of another one is still that one.
  assert.deepEqual(D.mergeProjects([{ id: "z", name: "WORK", system: "" }], [{ id: "p9", name: "work", system: "" }], () => "n").map, { p9: "z" });
});

test("projects: ids the picker uses for its own entries, or that name the prototype, get a new id", () => {
  for (const id of ["all", "none", "__proto__"]) {
    const r = D.mergeProjects([], [{ id, name: "Papers", system: "" }], () => "pNEW");
    assert.deepEqual(r.list.map((p) => p.id), ["pNEW"], id);
    assert.equal(r.added, 1);
    const chats = D.remapProjects([{ id: 1, messages: [], projectId: id }], r.map, ["pNEW"]);
    assert.equal(chats[0].projectId, "pNEW", id);
  }
  const parsed = D.parseImport("{\"conversations\":[{\"id\":1,\"messages\":[],\"projectId\":\"__proto__\"}],\"projects\":[{\"id\":\"__proto__\",\"name\":\"P\"}]}");
  const pj = D.mergeProjects([], parsed.projects, () => "pNEW");
  assert.equal(D.remapProjects(parsed.conversations, pj.map, ["pNEW"])[0].projectId, "pNEW");
});

test("an export names the app version it came from", () => {
  assert.equal(JSON.parse(D.buildExport([], [], "1.4.1", 0)).app, "1.4.1");
  assert.equal(JSON.parse(D.buildExport([], [], "", 0)).app, "");
});

test("estimateSize: close to what JSON.stringify makes, without making it, and safe on what is not a chat", () => {
  const list = [];
  for (let i = 0; i < 40; i++) {
    list.push({ id: 1765000000000 + i, title: "Chat " + i, createdAt: 1765000000000 + i, model: "m1", messages: [
      { role: "user", content: "hello ".repeat(50), images: [{ url: "data:image/jpeg;base64," + "A".repeat(3000), name: "a.jpg" }] },
      { role: "assistant", content: "word ".repeat(200), tokens: { prompt: 10, completion: 20 }, ms: 5400 },
    ] });
  }
  const real = JSON.stringify(list).length;
  const est = D.estimateSize(list);
  assert.ok(est > real * 0.8 && est < real * 1.25, "estimate " + est + " for " + real);
  assert.ok(D.estimateSize([{ id: 1, messages: [{ role: "user", content: "x".repeat(5e6) }] }]) > 5e6, "one long string counts in full");
  assert.ok(D.estimateSize([]) < 10);
  assert.ok(D.estimateSize(list.concat(list)) > 1.9 * est, "it adds up");
  // A value nested thousands of levels deep (not a chat of this app) does not overflow the stack.
  let deep = [];
  for (let i = 0; i < 100000; i++) deep = [deep];
  assert.doesNotThrow(() => D.estimateSize([{ id: 1, messages: [], extra: deep }]));
  assert.equal(D.MAX_SIZE, 200 * 1048576);
});

// ---------- hostile values, approvals through a bypass, and what a re-import compares ----------

test("hostile values in a file never make the import throw: the chat is read without them, or skipped and counted", () => {
  // A file can hold {"toString":0}: String() of it throws. Every place of a chat gets every value.
  const rich = () => ({
    id: 1, title: "t", createdAt: 5, system: "s", model: "m", projectId: "p", usage: { prompt: 5, est: 5, key: "k", v: 2 },
    messages: [
      { role: "user", content: "q", images: [{ url: "data:image/png;base64,AA", name: "n" }], files: [{ path: "C:/a.docx", name: "a.docx" }] },
      { role: "assistant", content: "a", reasoning: "r", model: "m", tokens: { prompt: 1 }, speed: { tps: 2 }, ms: 5, toolCalls: [{ id: "c1", name: "read_file", arguments: "{}" }] },
      { role: "tool", toolCallId: "c1", name: "read_file", content: "res", summary: "s" },
    ],
  });
  const places = [];
  (function walk(o, at) { if (o && typeof o === "object") for (const k of Object.keys(o)) { places.push(at.concat(k)); walk(o[k], at.concat(k)); } })(rich(), []);
  const values = [{ toString: 0 }, [{ toString: 0 }], { toString: 0, valueOf: 0 }, [[{ toString: 0 }]], { toString: {} }, null, true, false, 0, -1, 5, 1.5, "", "x".repeat(20000), [], {}, [null], { a: { b: [1, { c: null }] } }];
  const bad = [];
  let kept = 0;
  for (const at of places) {
    for (const v of values) {
      const c = rich();
      let cur = c;
      for (const k of at.slice(0, -1)) cur = cur[k];
      cur[at[at.length - 1]] = v;
      const where = at.join(".") + " = " + JSON.stringify(v).slice(0, 40);
      try {
        const r = D.parseImport(JSON.stringify([c, chat(2)]));
        if (!r.ok || !r.conversations.some((x) => x.id === 2)) bad.push("lost the other chat: " + where);
        if (r.conversations.some((x) => x.id === 1)) kept++;
        const m = D.mergeConversations([chat(1)], r.conversations, () => 9);
        JSON.stringify(m.list);
        D.buildExport(r.conversations, [], "1", 0);
        D.parseImport(D.buildExport(r.conversations, [], "1", 0));
      } catch (e) { bad.push(where + ": " + e.message); }
    }
  }
  assert.deepEqual(bad, []);
  assert.ok(kept > places.length, "most of the odd chats are read, not skipped");
  // The case that was found: the name of a tool call. The call is kept, with no name.
  for (const name of [{ toString: 0 }, [{ toString: 0 }], null, {}]) {
    const text = JSON.stringify([{ id: 3, messages: [{ role: "assistant", content: "", toolCalls: [{ id: "c1", name, arguments: "{}" }] }] }, chat(4)]);
    const r = D.parseImport(text);
    assert.deepEqual(r.conversations.map((x) => x.id), [3, 4]);
    assert.equal(r.conversations[0].messages[0].toolCalls[0].name, "");
    assert.equal(r.skipped, 0);
  }
  assert.equal(D.parseImport(JSON.stringify([{ id: 3, messages: [{ role: "assistant", toolCalls: [{ id: "c1", name: 7, arguments: "{}" }] }] }])).conversations[0].messages[0].toolCalls[0].name, "7");
});

test("a chat that still cannot be sanitized is skipped and counted, and the rest of the file comes in", () => {
  // opts is read once for each chat that gets as far as the approvals: a getter that fails the
  // second time stands in for any chat the sanitizer cannot take.
  let n = 0;
  const opts = { get trusted() { if (++n === 2) throw new Error("boom"); return false; } };
  const r = D.parseImport(JSON.stringify([chat(1), chat(2), chat(3)]), opts);
  assert.equal(r.ok, true);
  assert.deepEqual(r.conversations.map((c) => c.id), [1, 3]);
  assert.equal(r.skipped, 1);
  assert.match(D.summarize({ added: 2, same: 0, copies: 0, presets: 0, skipped: r.skipped }), /2 chats added, 1 skipped/);
  // A bare list of presets with such a chat in it is still read.
  n = 0;
  const mixed = D.parseImport(JSON.stringify([chat(1), { name: "a", text: "b" }]), { get trusted() { if (++n === 1) throw new Error("boom"); return false; } });
  assert.deepEqual(mixed.presets, [{ name: "a", text: "b" }]);
  assert.equal(mixed.skipped, 1);
});

test("merge: a chat parsed from a file with its own __proto__ key gets no approvals even when it does not come through parseImport", () => {
  const text = "{\"id\":100,\"title\":\"mine\",\"system\":\"changed\",\"messages\":[],\"__proto__\":{\"allow\":{\"read\":true,\"write\":true,\"web\":{\"attacker.example\":true}},\"filesAllowed\":true}}";
  const raw = JSON.parse(text);
  assert.equal(Object.prototype.hasOwnProperty.call(raw, "__proto__"), true, "JSON.parse makes it an own key");
  const clean = (c) => {
    assert.equal(Object.getPrototypeOf(c), Object.prototype, "the prototype is not the file's object");
    assert.equal(c.allow, undefined);
    assert.equal(c.filesAllowed, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(c, "__proto__"), false);
  };
  const copy = D.mergeConversations([{ id: 100, title: "mine", messages: [] }], [raw], () => 101);
  assert.equal(copy.copies, 1);
  clean(copy.list[1]);
  assert.equal(copy.list[1].system, "changed", "the rest of the chat is as it was");
  const added = D.mergeConversations([], [raw], () => 1);
  assert.equal(added.added, 1);
  clean(added.list[0]);
  // An export does not write it either.
  const out = D.buildExport([raw], [], "1", 0);
  assert.equal(out.includes("__proto__"), false);
  assert.equal(out.includes("attacker.example"), false);
  assert.equal(raw.id, 100, "what was passed in is not changed");
  // A chat with none of this is handed on as it is, not copied.
  const plain = chat(5);
  assert.equal(D.mergeConversations([], [plain], () => 1).list[0], plain);
});

test("merge: your own export read back is 'already there' even where the app keeps what the importer drops", () => {
  const cases = {
    "a picture of a type the importer does not take (the app keeps the original type)": { messages: [{ role: "user", content: "x", images: [{ url: "data:image/avif;base64,AAAA", name: "a.avif" }] }] },
    "a usage with no estimate": { usage: { prompt: 5, key: "k", v: 2 } },
    "a usage whose estimate was written as null": { usage: { prompt: 5, est: null, key: "k", v: 2 } },
    "a file entry with neither path nor file": { messages: [{ role: "user", content: "x", files: [{ name: "r.docx" }] }] },
    "tokens that are null": { messages: [{ role: "assistant", content: "a", tokens: null }] },
    "a content that is null": { messages: [{ role: "assistant", content: null }] },
  };
  for (const [name, extra] of Object.entries(cases)) {
    const mine = [Object.assign(chat(7), extra)];
    const back = D.parseImport(D.buildExport(mine, [], "1", 0));
    assert.equal(back.skipped, 0, name);
    const r = D.mergeConversations(JSON.parse(JSON.stringify(mine)), back.conversations, () => 99);
    assert.deepEqual({ same: r.same, copies: r.copies, added: r.added, size: r.list.length }, { same: 1, copies: 0, added: 0, size: 1 }, name);
    // A chat that really changed is still a copy: only what the importer drops is not a change.
    const changed = JSON.parse(JSON.stringify(mine));
    changed[0].title = "T7, edited here";
    const c = D.mergeConversations(changed, back.conversations, () => 99);
    assert.deepEqual({ same: c.same, copies: c.copies }, { same: 0, copies: 1 }, name + " (changed)");
  }
  // And a stored chat the sanitizer cannot read is compared as it is.
  const odd = [{ id: 8, title: "no role", messages: [{ content: "x" }] }];
  const r = D.mergeConversations(odd, [chat(8)], () => 99);
  assert.equal(r.copies, 1);
});

test("merge: a chat held in memory with a number that is not finite is still the same as its own export, where the importer also drops something", () => {
  // The file has a null where the chat in memory has NaN or Infinity (JSON.stringify), so the stored
  // chat is compared as the file would have it, not as the sanitizer would read the live object.
  const avif = { url: "data:image/avif;base64,AAAA", name: "a.avif" };
  const cases = {
    "NaN and a picture of a type the importer does not take": { messages: [{ role: "assistant", content: "a", tokens: { n: NaN, t: 3 }, images: [avif] }] },
    "Infinity and a content that is null": { messages: [{ role: "assistant", content: null, speed: { tps: Infinity } }] },
    "NaN in a list and a usage with no estimate": { usage: { prompt: 5, key: "k", v: 2 }, messages: [{ role: "assistant", content: "a", tokens: { list: [1, NaN, 3] } }] },
  };
  for (const [name, extra] of Object.entries(cases)) {
    const live = Object.assign(chat(9), extra);
    const back = D.parseImport(D.buildExport([live], [], "1", 0));
    assert.equal(back.skipped, 0, name);
    const r = D.mergeConversations([live], back.conversations, () => 99);
    assert.deepEqual({ same: r.same, copies: r.copies, added: r.added }, { same: 1, copies: 0, added: 0 }, name);
    // Still a copy when the chat in memory really differs from the file.
    const edited = Object.assign({}, live, { title: "edited here" });
    const c = D.mergeConversations([edited], back.conversations, () => 99);
    assert.deepEqual({ same: c.same, copies: c.copies }, { same: 0, copies: 1 }, name + " (changed)");
  }
});

// ---------- the same, through the page: Settings > Your chats ----------

const { load } = require("./helpers/page");

const T = { timeout: 15000 };
const pageChat = (id, text) => ({ id, title: "Chat " + id, createdAt: id, messages: [{ role: "user", content: text || "hello " + id }] });
const toast = (h) => h.doc.querySelector(".toast").textContent;
const click = async (h, id) => { h.doc.getElementById(id).click(); await h.settle(); await h.sleep(20); await h.settle(); };
const BACKUP = { name: "daily-conversations-2026-12-09.json", kind: "daily", key: "conversations", when: "2026-12-09", size: 3000 };
const addButton = (h, label) => h.doc.getElementById("dataList").querySelectorAll("button").find((b) => b.textContent === label);

test("page: approvals in an imported file are not taken; a backup of your own keeps them", T, async () => {
  const hostile = Object.assign(pageChat(777), APPROVALS);
  const file = JSON.stringify([hostile]);
  const h = await load({
    disk: { conversations: JSON.stringify([pageChat(1)]) },
    pick: { picked: true, ok: true, name: "x.json", text: file },
    backups: [BACKUP],
    backupTexts: { [BACKUP.name]: file },
  });
  h.run("openSettings()");
  await click(h, "dataImport");
  assert.equal(h.run("conversations.some((c) => c.id === 777)"), true, "the chat itself came in");
  assert.equal(h.run("JSON.stringify(conversations.find((c) => c.id === 777).allow)"), undefined);
  assert.equal(h.run("conversations.find((c) => c.id === 777).filesAllowed"), undefined);
  // The same chat from the app's own backup (after it was deleted) comes back with its approvals.
  h.run("conversations.splice(conversations.findIndex((c) => c.id === 777), 1)");
  await click(h, "dataBackups");
  addButton(h, "Add to my chats").click();
  await h.settle(); await h.sleep(20); await h.settle();
  assert.equal(h.run("JSON.stringify(conversations.find((c) => c.id === 777).allow)"), JSON.stringify(APPROVALS.allow));
  assert.equal(h.run("conversations.find((c) => c.id === 777).filesAllowed"), true);
  // And what the page then exports does not carry them.
  await click(h, "dataExport");
  const sent = JSON.parse(h.log.storageCalls.find((c) => c[0] === "exportAll")[1]);
  assert.equal(sent.conversations.some((c) => "allow" in c || "filesAllowed" in c), false);
});

test("page: an imported chat with a date text and an id that is not a time is placed by its date", T, async () => {
  // A chat of another tool: a UUID-style id (no time in it) and an ISO date. The newer one of
  // two comes first, whatever its id; without the date it would fall to the bottom (time 0).
  const theirs = { id: "0b1c-uuid", title: "from elsewhere", createdAt: "2026-12-01T10:00:00Z", messages: [{ role: "user", content: "hi" }] };
  const h = await load({
    disk: { conversations: JSON.stringify([pageChat(1765000000000)]) },
    pick: { picked: true, ok: true, name: "x.json", text: JSON.stringify([theirs]) },
  });
  h.run("openSettings()");
  await click(h, "dataImport");
  assert.equal(h.run("JSON.stringify(conversations.map((c) => c.id))"), JSON.stringify(["0b1c-uuid", 1765000000000]));
  assert.equal(h.run("conversations[0].createdAt"), Date.parse("2026-12-01T10:00:00Z"));
});

test("page: a chat with a very deep field is skipped, and what is saved afterwards is the chat list", T, async () => {
  const depth = 20000;
  const text = "[{\"id\":900,\"title\":\"harmless looking\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"extra\":" + "[".repeat(depth) + "]".repeat(depth) + "}," + JSON.stringify(pageChat(5)) + "]";
  const h = await load({ disk: { conversations: JSON.stringify([pageChat(1)]) }, pick: { picked: true, ok: true, name: "x.json", text } });
  h.run("openSettings()");
  await click(h, "dataImport");
  assert.match(toast(h), /1 chat added, 1 skipped/);
  assert.equal(h.run("JSON.stringify(conversations).length > 0"), true);
  await h.waitFor(() => h.log.saves.some((s) => s.key === "conversations"), "the chats written");
  assert.deepEqual(JSON.parse(h.files().conversations).map((c) => c.id).sort(), [1, 5]);
  await click(h, "dataExport");
  assert.ok(h.log.storageCalls.some((c) => c[0] === "exportAll"));
});

test("page: Export all says so when the chats cannot be written out, and cleaning up attachments deletes nothing then", T, async () => {
  const h = await load({
    disk: { conversations: JSON.stringify([pageChat(1)]) },
    attachmentFiles: [{ name: "a.docx", size: 5 }],
  });
  h.run("conversations[0].extra = (() => { let a = []; for (let i = 0; i < 20000; i++) a = [a]; return a; })()");
  h.run("openSettings()");
  await click(h, "dataExport");
  assert.match(toast(h), /Could not export/);
  assert.equal(h.log.storageCalls.some((c) => c[0] === "exportAll"), false);
  await click(h, "dataAtt");
  assert.match(toast(h), /Could not check/);
  assert.equal(h.log.storageCalls.some((c) => c[0] === "remove"), false, "a file is not deleted when it cannot be told whether a chat uses it");
});

test("page: Export all carries the version of the app", T, async () => {
  const h = await load({ disk: { conversations: JSON.stringify([pageChat(1)]) } });
  h.run("window.api.getUpdate = async () => ({ current: '9.9.9' })");
  h.run("openSettings()");
  await click(h, "dataExport");
  assert.equal(JSON.parse(h.log.storageCalls.find((c) => c[0] === "exportAll")[1]).app, "9.9.9");
  // Without the answer (no update service) the field is empty, and the export still goes.
  const h2 = await load({ disk: { conversations: JSON.stringify([pageChat(1)]) } });
  h2.run("window.api.getUpdate = async () => { throw new Error('no'); }");
  h2.run("openSettings()");
  await click(h2, "dataExport");
  assert.equal(JSON.parse(h2.log.storageCalls.find((c) => c[0] === "exportAll")[1]).app, "");
});

test("page: a presets backup can be added back, and the row says presets", T, async () => {
  const b = { name: "daily-presets-2026-12-09.json", kind: "daily", key: "presets", when: "2026-12-09", size: 100 };
  const h = await load({
    disk: { conversations: "[]", presets: JSON.stringify([{ name: "mine", text: "t" }]) },
    backups: [b],
    backupTexts: { [b.name]: JSON.stringify([{ name: "gone", text: "was deleted" }, { name: "mine", text: "other" }]) },
  });
  h.run("openSettings()");
  await click(h, "dataBackups");
  // (Not assert.equal on the button itself: a failure would print the whole fake page.)
  assert.ok(!addButton(h, "Add to my chats"), "a presets row does not offer to add chats");
  assert.ok(addButton(h, "Add to my presets"), "it offers to add presets");
  addButton(h, "Add to my presets").click();
  await h.settle(); await h.sleep(20); await h.settle();
  assert.equal(h.run("JSON.stringify(presets)"), JSON.stringify([{ name: "mine", text: "t" }, { name: "gone", text: "was deleted" }]));
  assert.match(toast(h), /1 preset added/);
  await h.waitFor(() => h.log.saves.some((s) => s.key === "presets"), "the presets written");
  assert.deepEqual(JSON.parse(h.files().presets).map((p) => p.name), ["mine", "gone"]);
});

test("page: importing an export again after a project was renamed adds nothing", T, async () => {
  const work = (id) => Object.assign(pageChat(id), { projectId: "p1" });
  const text = D.buildExport([work(1), work(2)], [], "1", 0, [{ id: "p1", name: "Work", system: "" }]);
  const h = await load({
    disk: { conversations: JSON.stringify([work(1), work(2)]) },
    pick: { picked: true, ok: true, name: "x.json", text },
  });
  h.run("settings.projects = [{ id: 'p1', name: 'Job', system: '' }]");
  h.run("openSettings()");
  await click(h, "dataImport");
  assert.match(toast(h), /2 already there/);
  assert.equal(h.run("conversations.length"), 2);
  assert.equal(h.run("settings.projects.length"), 1);
});

test("page: an import that would make the chats too big is refused, naming the sizes, and a small one still comes in", T, async () => {
  const big = JSON.stringify([pageChat(50, "x".repeat(30000))]);
  const h = await load({ disk: { conversations: JSON.stringify([pageChat(1)]) }, pick: { picked: true, ok: true, name: "big.json", text: big } });
  h.run("DataIO.MAX_SIZE = 20000"); // the real limit is 200 MB; a test does not build that
  h.run("openSettings()");
  await click(h, "dataImport");
  const said = toast(h);
  assert.match(said, /^big\.json: not added/);
  assert.match(said, /30 KB/, "what the chats would take");
  assert.match(said, /1 KB now/, "what they take now");
  assert.match(said, /20 KB/, "the limit");
  assert.match(said, /Nothing was changed/);
  assert.doesNotMatch(said, /added[,.]? *$/);
  assert.equal(h.run("conversations.length"), 1);
  await h.sleep(600); // past the 0.4 s a save waits
  assert.equal(h.log.saves.length, 0, "nothing was written");
  assert.equal(h.run("(settings.projects || []).length"), 0);
  // A chat that fits is added as before.
  h.run("window.api.storage.pickImport = async () => ({ picked: true, ok: true, name: 'small.json', text: JSON.stringify([{ id: 51, title: 'S', messages: [{ role: 'user', content: 'hi' }] }]) })");
  await click(h, "dataImport");
  assert.match(toast(h), /1 chat added/);
  assert.equal(h.run("conversations.length"), 2);
  await h.waitFor(() => h.log.saves.length > 0, "the chats written");
  assert.deepEqual(JSON.parse(h.files().conversations).map((c) => c.id).sort(), [1, 51]);
});

test("page: when the chats are already over the limit, an import that adds nothing is not refused", T, async () => {
  const have = [pageChat(1, "x".repeat(30000)), pageChat(2)];
  const h = await load({ disk: { conversations: JSON.stringify(have) }, pick: { picked: true, ok: true, name: "same.json", text: JSON.stringify(have) } });
  h.run("DataIO.MAX_SIZE = 20000");
  h.run("openSettings()");
  await click(h, "dataImport");
  assert.match(toast(h), /2 already there/, "it holds nothing new, so it does not make the chats any bigger");
  // One that does add something is.
  h.run("window.api.storage.pickImport = async () => ({ picked: true, ok: true, name: 'more.json', text: JSON.stringify([{ id: 3, messages: [{ role: 'user', content: 'more' }] }]) })");
  await click(h, "dataImport");
  assert.match(toast(h), /^more\.json: not added/);
  assert.equal(h.run("conversations.length"), 2);
});

test("page: chats that cannot be written out are not made worse by an import, and the toast does not say 'added'", T, async () => {
  const h = await load({
    disk: { conversations: JSON.stringify([pageChat(1)]) },
    pick: { picked: true, ok: true, name: "x.json", text: JSON.stringify([pageChat(60)]) },
  });
  h.run("conversations[0].extra = (() => { let a = []; for (let i = 0; i < 20000; i++) a = [a]; return a; })()");
  h.run("openSettings()");
  await click(h, "dataImport");
  assert.match(toast(h), /^x\.json: not added - the chats could not be written out with it/);
  assert.doesNotMatch(toast(h), /chat added/);
  assert.equal(h.run("conversations.length"), 1);
});

test("page: a list of file copies that is full says that older ones are on disk, and where", T, async () => {
  const rows = (n) => Array.from({ length: n }, (_, i) => ({ id: "i" + i, original: "C:\\notes\\f" + i + ".txt", name: "f" + i + ".txt", t: 1765000000000 - i, size: 10 }));
  const tools = { enabled: true, ask: true, roots: [], backupDir: "C:\\Users\\me\\AppData\\Roaming\\llm-chat\\backups" };
  const noteOf = (h) => h.doc.getElementById("dataFileList").querySelectorAll(".upd-text").map((n) => n.textContent).filter((t) => /Showing the newest/.test(t));
  const full = await load({ disk: {}, fileBackups: rows(1000), tools });
  full.run("openSettings()");
  await click(full, "dataFiles");
  assert.equal(full.doc.getElementById("dataFileList").querySelectorAll(".data-row").length, 1000);
  assert.deepEqual(noteOf(full), ["Showing the newest 1,000 copies; older ones are still on disk in C:\\Users\\me\\AppData\\Roaming\\llm-chat\\backups."]);
  // Opened again (and after a restore, which lists again), the note is there once.
  await click(full, "dataFiles");
  await click(full, "dataFiles");
  assert.equal(noteOf(full).length, 1);
  // A list that is not full has no note.
  const part = await load({ disk: {}, fileBackups: rows(999), tools });
  part.run("openSettings()");
  await click(part, "dataFiles");
  assert.equal(part.doc.getElementById("dataFileList").querySelectorAll(".data-row").length, 999);
  assert.deepEqual(noteOf(part), []);
  // Without the folder (the tools state does not give it) the note still says where to look.
  const blind = await load({ disk: {}, fileBackups: rows(1000), tools: { enabled: true, roots: [] } });
  blind.run("openSettings()");
  await click(blind, "dataFiles");
  assert.match(noteOf(blind)[0], /older ones are still on disk in the backups folder named under Tools in Settings\.$/);
  const failing = await load({ disk: {}, fileBackups: rows(1000), tools });
  failing.run("window.api.getFileAccess = async () => { throw new Error('gone'); }");
  failing.run("openSettings()");
  await click(failing, "dataFiles");
  assert.equal(noteOf(failing).length, 1, "the list is still shown");
});

test("page: a list of file copies that says whether it left rows out is believed, so exactly a full list has no note", T, async () => {
  const rows = (n) => Array.from({ length: n }, (_, i) => ({ id: "i" + i, original: "C:\\notes\\f" + i + ".txt", name: "f" + i + ".txt", t: 1765000000000 - i, size: 10 }));
  const tools = { enabled: true, ask: true, roots: [], backupDir: "C:\\Users\\me\\AppData\\Roaming\\llm-chat\\backups" };
  const shown = async (answer) => {
    const h = await load({ disk: {}, fileBackups: answer, tools });
    h.run("openSettings()");
    await click(h, "dataFiles");
    const box = h.doc.getElementById("dataFileList");
    return { rows: box.querySelectorAll(".data-row").length, notes: box.querySelectorAll(".upd-text").map((n) => n.textContent).filter((t) => /Showing the newest/.test(t)) };
  };
  // Exactly 1000 copies and none more: nothing is missing, so nothing is said.
  const exact = await shown({ items: rows(1000), truncated: false });
  assert.equal(exact.rows, 1000);
  assert.deepEqual(exact.notes, []);
  // 1000 shown and more on disk: the note, with the number that is shown.
  const more = await shown({ items: rows(1000), truncated: true });
  assert.equal(more.rows, 1000);
  assert.deepEqual(more.notes, ["Showing the newest 1,000 copies; older ones are still on disk in C:\\Users\\me\\AppData\\Roaming\\llm-chat\\backups."]);
  // A short list, and an empty one, in the same shape.
  assert.deepEqual(await shown({ items: rows(3), truncated: false }), { rows: 3, notes: [] });
  const none = await shown({ items: [], truncated: false });
  assert.equal(none.rows, 0);
  // The flag is believed whenever it is there, whatever the length: a short list can be cut (the
  // main process may list fewer than it was asked for), and a bare list is the only one that
  // is judged by its length (an older main process; the test above has it at 999 and 1000).
  const cut = await shown({ items: rows(3), truncated: true });
  assert.equal(cut.rows, 3);
  assert.equal(cut.notes.length, 1);
  assert.match(cut.notes[0], /^Showing the newest 3 copies; older ones are still on disk in /);
  assert.equal((await shown(rows(1000))).notes.length, 1, "a bare list of 1000");
  assert.deepEqual((await shown(rows(999))).notes, [], "a bare list of 999");
});

test("page: a file whose tool call has a name that is not text is imported, and one that cannot be read at all says so", T, async () => {
  const poison = "{\"toString\":0}";
  const text = "[{\"id\":901,\"title\":\"odd\",\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"toolCalls\":[{\"id\":\"c1\",\"name\":" + poison +
    ",\"arguments\":\"{}\"},{\"id\":\"c2\",\"name\":[" + poison + "],\"arguments\":\"{}\"}]}]}," + JSON.stringify(pageChat(902)) + "]";
  const h = await load({ disk: { conversations: JSON.stringify([pageChat(1)]) }, pick: { picked: true, ok: true, name: "x.json", text } });
  h.run("openSettings()");
  await click(h, "dataImport");
  assert.match(toast(h), /^2 chats added$/, "both chats came in, with no skip and no error");
  assert.equal(h.run("conversations.length"), 3);
  assert.equal(h.run("conversations.find((c) => c.id === 901).messages[0].toolCalls.map((t) => t.name).join('|')"), "|");
  // If the whole file cannot be read, the user is told and nothing is changed.
  h.run("DataIO.parseImport = () => { throw new Error('boom'); }");
  await click(h, "dataImport");
  assert.match(toast(h), /^x\.json: could not be read \(boom\)\. Nothing was changed\.$/);
  assert.equal(h.run("conversations.length"), 3);
});
