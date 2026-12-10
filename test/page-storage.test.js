"use strict";
// Where the page keeps its chats: files through api.storage when there is one (migrating from
// localStorage on the first start), localStorage when there is not, and Settings > Your chats
// (export, import, backups).

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers/page");
const { makeEvent } = require("./helpers/fakedom");

const T = { timeout: 15000 };
const chat = (id, text) => ({ id, title: "Chat " + id, createdAt: id, messages: [{ role: "user", content: text || "hello " + id }] });
const LS = "llmchat.conversations.v1";
const PS = "llmchat.presets.v1";
const toast = (h) => h.doc.querySelector(".toast").textContent;
const click = async (h, id) => { h.doc.getElementById(id).click(); await h.settle(); await h.sleep(20); await h.settle(); };

test("with no api.storage the chats stay in localStorage, as before", T, async () => {
  const h = await load({ storage: { [LS]: JSON.stringify([chat(1)]) } });
  assert.equal(h.run("conversations.length"), 1);
  await h.send("a message");
  assert.equal(JSON.parse(h.run("localStorage.getItem('" + LS + "')")).length, 2);
});

test("the first start with files migrates the chats from localStorage and leaves them there", T, async () => {
  const stored = JSON.stringify([chat(1), chat(2)]);
  const h = await load({ storage: { [LS]: stored, [PS]: JSON.stringify([{ name: "p", text: "t" }]) }, disk: {} });
  await h.settle();
  assert.equal(h.run("conversations.length"), 2);
  assert.equal(h.log.saves.filter((s) => s.key === "conversations").length, 1, "written at once, not first when something changes");
  assert.deepEqual(JSON.parse(h.files().conversations).map((c) => c.id), [1, 2]);
  assert.deepEqual(JSON.parse(h.files().presets), [{ name: "p", text: "t" }]);
  assert.equal(h.run("localStorage.getItem('" + LS + "')"), stored, "the old copy is left for an older version");
});

test("a new profile with files writes nothing until something changes", T, async () => {
  const h = await load({ disk: {} });
  await h.settle();
  assert.equal(h.log.saves.length, 0);
  assert.equal(h.run("conversations.length"), 0);
});

test("when the files exist they are what the page shows, not localStorage", T, async () => {
  const h = await load({ storage: { [LS]: JSON.stringify([chat(9, "old")]) }, disk: { conversations: JSON.stringify([chat(1), chat(2)]) } });
  assert.equal(h.run("JSON.stringify(conversations.map((c) => c.id))"), "[1,2]");
  assert.equal(h.log.saves.length, 0, "nothing to migrate");
});

test("changes made together are written once, a little later, and not to localStorage", T, async () => {
  const h = await load({ disk: { conversations: JSON.stringify([chat(1)]) } });
  await h.send("first");
  h.run("saveConvs(); saveConvs(); saveConvs();");
  assert.equal(h.log.saves.length, 0, "not at once");
  await h.waitFor(() => h.log.saves.length > 0, "the write");
  await h.sleep(600);
  assert.equal(h.log.saves.length, 1);
  const written = JSON.parse(h.log.saves[0].text);
  assert.ok(written.some((c) => c.messages.some((m) => m.content === "first")));
  assert.equal(h.run("localStorage.getItem('" + LS + "')"), null);
});

test("closing the window writes what is waiting, at once and only once", T, async () => {
  const h = await load({ disk: { conversations: JSON.stringify([chat(1)]) } });
  await h.send("last words");
  assert.equal(h.log.saves.length, 0);
  h.fireWindow("beforeunload");
  assert.equal(h.log.syncSaves.length, 1);
  assert.ok(h.log.syncSaves[0].text.includes("last words"));
  await h.sleep(600);
  assert.equal(h.log.saves.length, 0, "the timer was cleared");
  h.fireWindow("beforeunload");
  assert.equal(h.log.syncSaves.length, 1, "nothing waiting, nothing written");
});

test("a failed write is said, and the chat stays on screen", T, async () => {
  const h = await load({ disk: { conversations: JSON.stringify([chat(1)]) }, saveFails: "disk full" });
  await h.send("hello");
  await h.waitFor(() => h.log.saves.length > 0, "the write");
  await h.settle();
  assert.match(toast(h), /Could not save the chats: disk full/);
  assert.ok(h.run("currentConv().messages.length") >= 1);
});

test("a notice from the main process (a damaged file was set aside) is shown", T, async () => {
  const h = await load({ disk: { notice: "The saved conversations file could not be read. It was kept as x.json." } });
  await h.sleep(900);
  assert.match(toast(h), /could not be read.*x\.json/);
});

test("presets are written to their own file", T, async () => {
  const h = await load({ disk: { conversations: "[]", presets: "[]" } });
  h.run("presets.push({ name: 'a', text: 'b' }); savePresets();");
  await h.settle();
  assert.deepEqual(h.log.saves.map((s) => s.key), ["presets"]);
  assert.deepEqual(JSON.parse(h.files().presets), [{ name: "a", text: "b" }]);
});

test("Settings > Your chats: the count, and Export all hands over every chat and preset", T, async () => {
  const h = await load({ disk: { conversations: JSON.stringify([chat(1), chat(2)]), presets: JSON.stringify([{ name: "p", text: "t" }]) } });
  h.run("openSettings()");
  assert.match(h.doc.getElementById("dataText").textContent, /^2 chats are kept in files/);
  await click(h, "dataExport");
  const call = h.log.storageCalls.find((c) => c[0] === "exportAll");
  const sent = JSON.parse(call[1]);
  assert.equal(sent.format, "local-llm-chat-export");
  assert.deepEqual(sent.conversations.map((c) => c.id), [1, 2]);
  assert.deepEqual(sent.presets, [{ name: "p", text: "t" }]);
  assert.match(toast(h), /Saved C:\\x\\all\.json/);
});

test("Import adds chats and presets, saves them, and says what it did", T, async () => {
  const file = JSON.stringify({ format: "local-llm-chat-export", conversations: [chat(1), chat(3, "three"), chat(1, "changed")], presets: [{ name: "n", text: "t" }] });
  const h = await load({ disk: { conversations: JSON.stringify([chat(1), chat(2)]), presets: "[]" }, pick: { picked: true, ok: true, name: "x.json", text: file } });
  await click(h, "dataImport");
  const ids = h.run("conversations.map((c) => String(c.id))");
  assert.equal(ids.length, 4);
  assert.ok(ids.includes("3"));
  assert.equal(h.run("conversations.filter((c) => c.title === 'Chat 1 (imported)').length"), 1);
  assert.match(toast(h), /1 chat added, 1 kept as a copy \(changed since\), 1 already there, 1 preset added/);
  await h.waitFor(() => h.log.saves.some((s) => s.key === "conversations"), "the chats written");
  assert.equal(JSON.parse(h.files().conversations).length, 4);
  assert.deepEqual(JSON.parse(h.files().presets), [{ name: "n", text: "t" }]);
  assert.match(h.doc.getElementById("dataText").textContent, /^4 chats are kept/);
});

test("Import: a cancelled dialog, an unreadable file and a file with no chats change nothing", T, async () => {
  for (const pick of [{ picked: false }, { picked: true, ok: false, error: "too big" }, { picked: true, ok: true, name: "bad.json", text: "[1,2]" }]) {
    const h = await load({ disk: { conversations: JSON.stringify([chat(1)]) }, pick });
    await click(h, "dataImport");
    assert.equal(h.run("conversations.length"), 1);
    assert.equal(h.log.saves.length, 0);
  }
  const h = await load({ disk: { conversations: JSON.stringify([chat(1)]) }, pick: { picked: true, ok: true, name: "bad.json", text: "{}" } });
  await click(h, "dataImport");
  assert.match(toast(h), /bad\.json: No chats were found/);
});

test("Backups lists the copies; adding one brings back a deleted chat and replaces nothing", T, async () => {
  const text = JSON.stringify([chat(1), chat(2, "was deleted")]);
  const h = await load({
    disk: { conversations: JSON.stringify([chat(1)]) },
    backups: [{ name: "daily-conversations-2026-12-09.json", kind: "daily", key: "conversations", when: "2026-12-09", size: 3000 }],
    backupTexts: { "daily-conversations-2026-12-09.json": text },
  });
  h.run("openSettings()");
  await click(h, "dataBackups");
  const list = h.doc.getElementById("dataList");
  assert.ok(!list.classList.contains("hidden"));
  assert.match(list.textContent, /2026-12-09 - chats, daily, 3 KB/);
  const add = list.querySelectorAll("button").find((b) => b.textContent === "Add to my chats");
  add.click();
  await h.settle(); await h.sleep(20); await h.settle();
  assert.equal(h.run("JSON.stringify(conversations.map((c) => c.id).sort())"), "[1,2]");
  assert.match(toast(h), /1 chat added, 1 already there/);
  // The list closes with the next click, and again when Settings is reopened.
  await click(h, "dataBackups");
  assert.ok(list.classList.contains("hidden"));
});

test("Backups: with none yet the list says so", T, async () => {
  const h = await load({ disk: {} });
  await click(h, "dataBackups");
  assert.match(h.doc.getElementById("dataList").textContent, /No backups yet/);
});

// ---------- damaged or foreign chats must not stop the page (F254, F027) ----------

const POISON = '{"toString":0}'; // an object that cannot be turned into text
const oneMsg = '[{"role":"user","content":"x"}]';

test("a stored chat whose title or createdAt cannot be turned into text does not stop the list or the start-up", T, async () => {
  const file = "[" + [
    '{"id":3,"title":"chat 3","createdAt":3,"messages":' + oneMsg + "}",
    '{"id":2,"title":' + POISON + ',"createdAt":2,"messages":' + oneMsg + "}",
    '{"id":1,"title":"chat 1","createdAt":' + POISON + ',"messages":' + oneMsg + "}",
  ].join(",") + "]";
  const h = await load({ disk: { conversations: file } });
  await h.settle();
  assert.equal(h.doc.querySelectorAll(".conv-item").length, 3, "every chat has a row");
  assert.ok(h.run("server"), "the server was looked for, which comes after the list is drawn");
  assert.match(h.doc.getElementById("statusText").textContent, /127\.0\.0\.1/);
});

test("a chat with a field of the wrong type does not break the list, the search or opening it", T, async () => {
  const h = await load({ disk: { conversations: JSON.stringify([chat(1)]) } });
  const bad = [
    { id: 11, title: 2024, createdAt: 5, messages: [{ role: "user", content: [{ type: "text", text: "hello parts" }] }] },
    { id: 12, title: "numeric system", createdAt: 6, system: 5, messages: [{ role: "user", content: "plain" }] },
    JSON.parse('{"id":13,"title":' + POISON + ',"createdAt":' + POISON + ',"messages":[{"role":"user","content":' + POISON + "}]}"),
  ];
  h.run("conversations.unshift(...JSON.parse(" + JSON.stringify(JSON.stringify(bad)) + "))");
  h.run("renderConvList()");
  assert.equal(h.doc.querySelectorAll(".conv-item").length, 4, "one row for each chat, the odd ones too");
  const search = async (q) => {
    const sb = h.doc.querySelector(".searchbox");
    sb.value = q;
    sb.dispatchEvent(makeEvent("input"));
    await h.settle();
    return h.doc.querySelectorAll(".conv-item").length;
  };
  assert.equal(await search("hello parts"), 1, "the text of a content made of parts is searched");
  assert.equal(await search("numeric"), 1);
  assert.equal(await search("hello 1"), 1, "the others are still searched after the odd ones");
  await search("");
  for (const i of [0, 1, 2]) {
    h.doc.querySelectorAll(".conv-item")[i].click();
    await h.settle();
    assert.equal(h.run("currentId"), 11 + i, "the chat opens");
  }
});

// ---------- saving (F137, F126, F219, F129) ----------

test("chats too large to turn into text are said, not lost in silence", T, async () => {
  const h = await load({ disk: { conversations: JSON.stringify([chat(1)]) } });
  h.run("conversations[0].big = { toJSON() { throw new RangeError('Invalid string length'); } }");
  h.run("saveConvs()");
  await h.waitFor(() => h.doc.querySelector(".toast") && /Could not save the chats/.test(h.doc.querySelector(".toast").textContent), "the message");
  assert.match(toast(h), /too large|too big|more than/);
  assert.equal(h.log.saves.length, 0);
});

test("a write that failed is written again when the window closes", T, async () => {
  const h = await load({ disk: { conversations: JSON.stringify([chat(1)]) }, saveFails: "EBUSY: resource busy or locked" });
  await h.send("last reply");
  await h.waitFor(() => h.log.saves.length > 0, "the first try");
  await h.settle();
  assert.match(toast(h), /EBUSY/);
  h.fireWindow("beforeunload");
  assert.equal(h.log.syncSaves.length, 1, "what failed is not forgotten");
  assert.ok(h.log.syncSaves[0].text.includes("last reply"));
});

test("a write that failed is tried again by itself until it works", T, async () => {
  const opts = { disk: { conversations: JSON.stringify([chat(1)]) }, saveFails: "EBUSY: resource busy or locked" };
  const h = await load(opts);
  h.run("SAVE_RETRY_MS = 30");
  await h.send("kept in the end");
  await h.waitFor(() => h.log.saves.length > 0, "the first try");
  opts.saveFails = "";
  await h.waitFor(() => h.files().conversations.includes("kept in the end"), "the retry");
});

test("a reply that is still being written is saved as it grows, and when the window closes", T, async () => {
  const h = await load({ disk: { conversations: JSON.stringify([chat(1)]) } });
  await h.send("write an essay");
  await h.waitFor(() => h.log.saves.length > 0, "the first write (the empty reply)");
  for (let i = 0; i < 20; i++) h.token("word ");
  h.fireWindow("beforeunload");
  assert.equal(h.log.syncSaves.length, 1, "the text so far is written at once");
  assert.ok(h.log.syncSaves[0].text.includes("word word word"));
});

test("a reply that is still being written is saved every few seconds", T, async () => {
  const h = await load({ disk: { conversations: JSON.stringify([chat(1)]) } });
  h.run("STREAM_SAVE_MS = 40");
  await h.send("write an essay");
  await h.waitFor(() => h.log.saves.length > 0, "the first write (the empty reply)");
  const before = h.log.saves.length;
  h.token("partial words");
  await h.waitFor(() => h.log.saves.length > before && h.log.saves[h.log.saves.length - 1].text.includes("partial words"), "a write with the text so far");
});

const openFirst = async (h) => { h.doc.querySelectorAll(".conv-item")[0].click(); await h.settle(); };
const openPrompt = async (h) => { h.doc.getElementById("promptBtn").click(); await h.settle(); };

test("a preset that could not be written is not announced as saved", T, async () => {
  const bad = await load({ disk: { conversations: JSON.stringify([chat(1)]), presets: "[]" }, saveFails: "ENOSPC: no space left on device" });
  await openFirst(bad);
  await openPrompt(bad);
  bad.doc.getElementById("promptText").value = "You are a reviewer.";
  bad.doc.getElementById("presetName").value = "Reviewer";
  bad.doc.getElementById("presetSave").click();
  await bad.settle(); await bad.sleep(20); await bad.settle();
  assert.match(toast(bad), /ENOSPC/);
  assert.doesNotMatch(toast(bad), /Preset saved/);
  const good = await load({ disk: { conversations: JSON.stringify([chat(1)]), presets: "[]" } });
  await openFirst(good);
  await openPrompt(good);
  good.doc.getElementById("promptText").value = "You are a reviewer.";
  good.doc.getElementById("presetName").value = "Reviewer";
  good.doc.getElementById("presetSave").click();
  await good.settle(); await good.sleep(20); await good.settle();
  assert.match(toast(good), /Preset saved: Reviewer/);
  assert.deepEqual(JSON.parse(good.files().presets), [{ name: "Reviewer", text: "You are a reviewer." }]);
});

// ---------- a file that is there but could not be read (F001) ----------

const UNREADABLE = "Could not read conversations.json: EBUSY: resource busy or locked. Nothing will be saved to it until the app is restarted.";

test("chats that could not be read are not replaced on screen by the old copy in localStorage", T, async () => {
  const h = await load({
    storage: { [LS]: JSON.stringify([chat(9, "old copy")]) },
    disk: { conversations: null, unreadable: ["conversations"], notice: UNREADABLE },
  });
  await h.settle();
  assert.equal(h.run("conversations.length"), 0, "the old copy is not shown as if it were the chats");
  assert.equal(h.doc.querySelectorAll(".conv-item").length, 0);
  assert.equal(h.log.saves.length, 0, "and it is not moved over the file that could not be read");
  await h.sleep(900);
  assert.match(toast(h), /Could not read conversations\.json/);
  await h.sleep(2600);
  assert.ok(h.doc.querySelector(".toast").classList.contains("show"), "the notice stays longer than a toast usually does");
});

test("presets that could not be read are not replaced by the old copy in localStorage either", T, async () => {
  const h = await load({
    storage: { [PS]: JSON.stringify([{ name: "old", text: "t" }]) },
    disk: { conversations: "[]", presets: null, unreadable: ["presets"] },
  });
  await h.settle();
  assert.equal(h.run("presets.length"), 0);
  assert.equal(h.log.saves.filter((s) => s.key === "presets").length, 0, "nothing is written over the file");
  // A file that is simply not there yet still takes the old copy over, as before.
  const fresh = await load({ storage: { [PS]: JSON.stringify([{ name: "old", text: "t" }]) }, disk: { conversations: "[]", presets: null } });
  await fresh.settle();
  assert.equal(fresh.run("presets.length"), 1);
  assert.deepEqual(JSON.parse(fresh.files().presets), [{ name: "old", text: "t" }]);
});

test("a write that the store refuses until the next start is said once, not tried again and again", T, async () => {
  const h = await load({
    disk: { conversations: null, unreadable: ["conversations"] },
    saveFails: "conversations.json could not be read when the app started (EBUSY), so it is not being written over. Restart the app.",
  });
  h.run("SAVE_RETRY_MS = 20");
  await h.send("hello");
  await h.waitFor(() => h.log.saves.length > 0, "the first try");
  await h.sleep(300);
  assert.equal(h.log.saves.length, 1, "no second try: it would be refused again");
  assert.match(toast(h), /Restart the app/);
});

// ---------- a stored chat with no usable id (F256) ----------

test("a stored chat whose id is not a number or text gets one, so it can be opened and deleted", T, async () => {
  const msgs = [{ role: "user", content: "x" }];
  const file = JSON.stringify([
    { id: null, title: "null id", createdAt: 6, messages: msgs },
    chat(2),
    { id: "", title: "empty id", createdAt: 5, messages: msgs },
    { id: { a: 1 }, title: "object id", createdAt: 4, messages: msgs },
    { title: "missing id", createdAt: 3, messages: msgs },
    { id: "abc", title: "text id", createdAt: 2, messages: msgs },
    { id: 0, title: "zero id", createdAt: 1, messages: msgs },
  ]);
  const h = await load({ disk: { conversations: file } });
  await h.settle();
  assert.equal(h.run("currentConv()"), null, "nothing is open at the start");
  assert.equal(h.doc.querySelectorAll(".conv-item.active").length, 0, "and no row is marked as the open one");
  const ids = h.run("conversations.map((c) => c.id)");
  assert.equal(ids.length, 7, "no chat is lost");
  assert.ok(ids.every((id) => (typeof id === "number" && Number.isFinite(id)) || (typeof id === "string" && id !== "")), "every id is usable: " + JSON.stringify(ids));
  assert.equal(new Set(ids.map((id) => typeof id + ":" + id)).size, 7, "and different");
  assert.deepEqual([ids[1], ids[5], ids[6]], [2, "abc", 0], "the ids that were fine are kept");
  // The chat that had no id opens like any other, and can be deleted.
  h.doc.querySelectorAll(".conv-item")[0].click();
  await h.settle();
  assert.equal(h.run("currentConv().title"), "null id");
  h.doc.querySelectorAll(".conv-item")[0].querySelectorAll("button").find((b) => b.className === "conv-del").click();
  await h.settle();
  assert.equal(h.run("conversations.length"), 6);
  assert.equal(h.run("currentConv()"), null);
  // Whatever the list holds, nothing is "open" while no chat is picked.
  h.run("conversations[0].id = null; currentId = null;");
  assert.equal(h.run("currentConv()"), null);
});

// ---------- stored chats of any shape, second pass (F254) ----------

const chatFile = (...chats) => JSON.stringify(chats);
const toastsOf = (h) => h.doc.querySelectorAll(".toast");
const sawToast = (h) => (toastsOf(h).length ? toastsOf(h)[0].textContent : "");

test("tool calls that are not objects, and ids, names and summaries that are not text, do not stop opening, the meter, the export or sending", T, async () => {
  const P = JSON.parse(POISON);
  const okCall = { id: "1", name: "read_file", arguments: "{}" };
  const msgs = [
    { role: "user", content: "read it" },
    { role: "assistant", content: "ok", toolCalls: [null, 5, "x", [], okCall, { id: 7, name: P, arguments: "{}" }, { id: P, name: 12, arguments: "{}" }] },
    { role: "tool", toolCallId: "1", name: "read_file", content: "result", summary: P, ok: true },
    { role: "tool", toolCallId: P, name: P, content: "result 2", summary: "s", ok: true },
    { role: "assistant", content: "only nulls", toolCalls: [null] },
    { role: "user", content: "last" },
  ];
  const h = await load({ disk: { conversations: chatFile({ id: 1, title: "odd", createdAt: 1, messages: msgs }) } });
  await h.settle();
  assert.doesNotThrow(() => h.doc.querySelectorAll(".conv-item")[0].click(), "the row opens the chat");
  await h.settle();
  assert.match(h.doc.getElementById("ctxMeter").textContent, /^Context ~/, "the meter was worked out");
  // What is kept is made of text, and only of objects.
  const kept = h.conv().messages;
  assert.deepEqual(kept[1].toolCalls, [okCall, { id: "7", name: "", arguments: "{}" }, { id: "", name: "12", arguments: "{}" }]);
  assert.equal(kept[4].toolCalls, undefined, "a list of nothing but nulls is no list of calls");
  assert.equal(kept[2].summary, undefined);
  assert.deepEqual([kept[3].toolCallId, kept[3].name], [undefined, undefined]);
  // Ctrl+E: the export is offered, with a line for each call that is left.
  h.run("window.api.exportChat = async (x) => { (globalThis.exported = globalThis.exported || []).push(x); return { saved: true, path: 'x.md' }; }");
  h.doc.dispatchEvent(makeEvent("keydown", { key: "e", ctrlKey: true }));
  await h.settle();
  const exported = JSON.parse(h.run("JSON.stringify(globalThis.exported || [])"));
  assert.equal(exported.length, 1);
  assert.match(exported[0].content, /Read \?/);
  assert.match(toast(h), /Exported to x\.md/);
  // And the next message goes out.
  await h.send("next question");
  assert.equal(h.log.startChat.length, 1, "the request went to the server");
  assert.equal(h.generating(), true);
  assert.ok(!h.conv().messages.some((x) => x.error), "no error on the new reply");
});

test("a failed export is said, not lost as an unhandled rejection", T, async () => {
  const h = await load({ disk: { conversations: chatFile(chat(1)) } });
  await openFirst(h);
  h.run("window.api.exportChat = async () => { throw new Error('the disk went away'); }");
  h.doc.dispatchEvent(makeEvent("keydown", { key: "e", ctrlKey: true }));
  await h.settle();
  assert.match(toast(h), /Export failed: the disk went away/);
  h.run("convToMarkdown = () => { throw new Error('cannot be turned into text'); }");
  h.doc.dispatchEvent(makeEvent("keydown", { key: "e", ctrlKey: true }));
  await h.settle();
  assert.match(toast(h), /Export failed: cannot be turned into text/, "a throw while the text is made is said too");
});

test("two stored chats with the same id are both kept, the later under a new id: its row opens it, and deleting it keeps the other", T, async () => {
  const h = await load({ disk: { conversations: chatFile(chat(3, "text of FIRST"), chat(3, "text of SECOND"), chat(1, "third")) } });
  await h.settle();
  const ids = h.run("conversations.map((c) => c.id)");
  assert.equal(ids.length, 3, "no chat is dropped or merged");
  assert.deepEqual([ids[0], ids[2]], [3, 1], "the first of them keeps its id");
  assert.ok(typeof ids[1] === "number" && ids[1] !== 3 && ids[1] !== 1, "the repeat has a new one: " + ids[1]);
  const rows = () => h.doc.querySelectorAll(".conv-item");
  rows()[1].click();
  await h.settle();
  const shown = h.doc.getElementById("messages").textContent;
  assert.match(shown, /text of SECOND/);
  assert.doesNotMatch(shown, /text of FIRST/, "the row opens its own chat, not the first one with that id");
  rows()[1].querySelectorAll("button").find((b) => b.className === "conv-del").click();
  await h.settle();
  assert.deepEqual(JSON.parse(h.run("JSON.stringify(conversations.map((c) => c.messages[0].content))")), ["text of FIRST", "third"], "only the one chat went");
});

test("what the repair of stored chats changed is said once, with a count; chats that needed nothing say nothing", T, async () => {
  const clean = await load({ disk: { conversations: chatFile(chat(1), chat(2)) } });
  await clean.settle();
  assert.equal(toastsOf(clean).length, 0, "nothing was repaired, nothing is said");

  const file = chatFile(
    { id: 1, title: 7, createdAt: 1, messages: [{ role: "user", content: "x" }] },    // a title that is no text
    "a stray string",                                                                   // not a chat at all
    chat(2),
    { id: 2, title: "same id", createdAt: 3, messages: [{ role: "user", content: "y" }] }, // an id used before
    { id: 3, title: "no list", createdAt: 4, messages: "one string" },                  // messages that are no list
    chat(4)
  );
  const h = await load({ disk: { conversations: file } });
  await h.settle();
  assert.equal(h.run("conversations.length"), 5, "only the stray string went");
  assert.equal(toastsOf(h).length, 1, "one toast");
  assert.ok(toastsOf(h)[0].classList.contains("show"), "shown from the start");
  assert.match(sawToast(h), /^4 chats were repaired when loading/);
  assert.match(sawToast(h), /Settings > Your chats > Backups/);
  // One chat is "1 chat was"; with no files (localStorage only) there are no backups to point to.
  const one = await load({ storage: { [LS]: chatFile({ id: 1, title: 7, messages: [] }) } });
  await one.settle();
  assert.match(sawToast(one), /^1 chat was repaired when loading/);
  assert.doesNotMatch(sawToast(one), /Backups/);
  // A notice from the main process and the repair share the one toast.
  const both = await load({ disk: { conversations: chatFile({ id: 1, title: 7, messages: [] }), notice: "A damaged file was set aside as x.json." } });
  await both.sleep(900);
  assert.match(sawToast(both), /A damaged file was set aside as x\.json\. 1 chat was repaired/);
  assert.equal(toastsOf(both).length, 1);
});

test("a stored field nested deeper than a chat ever is, is left out and counted, so that saving still works", T, async () => {
  const depth = 100000;
  const deepText = '{"a":'.repeat(depth) + "1" + "}".repeat(depth);
  const shallow = '{"a":{"b":{"c":[1,2,{"d":"kept"}]}}}';
  const file = '[{"id":1,"title":"deep one","createdAt":1,"note":' + deepText + ',"keep":' + shallow + ',"messages":' +
    '[{"role":"user","content":"hi","extra":' + deepText + ',"also":' + shallow + "}]}]";
  const h = await load({ disk: { conversations: file } });
  await h.settle();
  assert.equal(h.run("conversations[0].note"), undefined, "the deep field is left out");
  assert.equal(h.run("conversations[0].messages[0].extra"), undefined, "in a message too");
  assert.equal(h.run("JSON.stringify(conversations[0].keep)"), shallow, "a field that nests as chats do is kept");
  assert.equal(h.run("JSON.stringify(conversations[0].messages[0].also)"), shallow);
  assert.match(sawToast(h), /^1 chat was repaired/, "and said");
  await h.send("a new message");
  await h.waitFor(() => h.log.saves.length > 0, "a write");
  assert.ok(h.files().conversations.includes("a new message"), "the chats are written, the new message in them");
  assert.doesNotMatch(sawToast(h), /Could not save/);
});

test("a title of megabytes is shown cut in the row and its tooltip; the stored title and the rename box keep all of it", T, async () => {
  const big = "x".repeat(1000000);
  const pair = String.fromCodePoint(0x1f600); // two UTF-16 units
  const h = await load({ disk: { conversations: chatFile({ id: 1, title: big, createdAt: 1, messages: [] }, { id: 2, title: "a short one", createdAt: 2, messages: [] },
    { id: 3, title: "y".repeat(199) + pair + "tail", createdAt: 3, messages: [] }) } });
  await h.settle();
  const rows = () => h.doc.querySelectorAll(".conv-item");
  const titleOf = (i) => rows()[i].querySelectorAll(".conv-title")[0].textContent;
  assert.ok(titleOf(0).length <= 210, "the row shows about 200 characters, not " + titleOf(0).length);
  assert.ok(titleOf(0).startsWith("xxxx"));
  assert.ok(rows()[0].title.length <= 260, "the tooltip too: " + rows()[0].title.length);
  assert.equal(titleOf(1), "a short one", "a short title is whole");
  const body = titleOf(2).replace(/\.\.\.$/, "");
  const last = body.charCodeAt(body.length - 1);
  assert.ok(!(last >= 0xd800 && last <= 0xdbff), "the cut is not between the two halves of a character");
  assert.equal(h.run("conversations[0].title.length"), 1000000, "the stored title is whole");
  rows()[0].dispatchEvent(makeEvent("dblclick"));
  assert.equal(h.doc.querySelectorAll(".rename-input")[0].value.length, 1000000, "the rename box starts from all of it");
});

// ---------- saving: the wait of a change, the retry of a failed write (F219) ----------

test("a reply that ends soon after it began streaming is written 0.4 s later, not when the slow timer of its tokens fires", T, async () => {
  const h = await load({ disk: { conversations: JSON.stringify([chat(1)]) } });
  await h.send("a short question");
  await h.waitFor(() => h.log.saves.length > 0, "the first write");
  h.token("The answer"); // asks for a write 4 s ahead
  await h.done();       // the reply ends; its write is asked for 0.4 s ahead
  const ended = Date.now();
  await h.waitFor(() => h.log.saves.some((s) => s.text.includes("The answer") && !s.text.includes('"incomplete"')), "the finished reply", 2500);
  const lag = Date.now() - ended;
  assert.ok(lag < 1800, "written " + lag + " ms after the reply ended");
});

test("a rename or a delete while a reply streams is not left waiting for the reply's slow timer either", T, async () => {
  const h = await load({ disk: { conversations: JSON.stringify([chat(1), chat(2)]) } });
  h.run("STREAM_SAVE_MS = 4000");
  await openFirst(h);
  await h.send("question");
  await h.waitFor(() => h.log.saves.length > 0, "the first write");
  h.token("partial");
  const before = h.log.saves.length;
  h.run("saveConvs()"); // what an edit asks for
  await h.waitFor(() => h.log.saves.length > before, "the write that was asked for", 2000);
});

test("an edit after a failed write is written 0.4 s later, not when the retry timer fires", T, async () => {
  const opts = { disk: { conversations: JSON.stringify([chat(1)]) }, saveFails: "EBUSY: resource busy or locked" };
  const h = await load(opts);
  await h.send("first");
  await h.waitFor(() => h.log.saves.length > 0, "the first try");
  await h.settle();
  assert.match(toast(h), /EBUSY/);
  assert.ok(h.run("saveTimer !== null"), "a retry waits (5 s)");
  opts.saveFails = ""; // the disk is back
  h.token("answer one");
  await h.done();      // a change of the person's: it asks for a write 0.4 s ahead
  await h.waitFor(() => h.files().conversations.includes("answer one"), "the edit written", 2500);
});

test("a reply's periodic save does not pull the retry of a failed write forward: a failing disk is not tried at every token", T, async () => {
  const opts = { disk: { conversations: JSON.stringify([chat(1)]) }, saveFails: "EBUSY: resource busy or locked" };
  const h = await load(opts);
  h.run("SAVE_RETRY_MS = 700; STREAM_SAVE_MS = 20");
  await h.send("q");
  await h.waitFor(() => h.log.saves.length > 0, "the first try");
  await h.settle();
  const tried = h.log.saves.length;
  for (let i = 0; i < 5; i++) { h.token("word "); await h.sleep(30); }
  assert.equal(h.log.saves.length, tried, "no write until the retry is due");
  opts.saveFails = "";
  await h.waitFor(() => h.log.saves.length > tried && h.files().conversations.includes("word word"), "the retry, which still comes", 3000);
});

// ---------- a reply saved while it streams is known as unfinished after a restart (F219, F049) ----------

test("a reply saved while it streams is marked as cut off in the file only: after a restart it shows its note; a finished reply has no mark", T, async () => {
  const h = await load({ disk: { conversations: JSON.stringify([chat(1)]) } });
  await h.send("write an essay");
  await h.waitFor(() => h.log.saves.length > 0, "the first write (the empty reply)");
  h.token("half an ans");
  assert.equal(h.run("streamMsg.incomplete"), undefined, "the live reply carries no mark");
  assert.equal(h.doc.querySelectorAll(".cutoff").length, 0, "and the page shows no note while it streams");
  h.fireWindow("beforeunload"); // the window is closed in the middle of the reply
  const closing = JSON.parse(h.log.syncSaves[0].text)[0].messages;
  assert.equal(closing[closing.length - 1].content, "half an ans");
  assert.equal(closing[closing.length - 1].incomplete, "closed", "the saved copy says it is not finished");
  assert.equal(h.run("streamMsg.incomplete"), undefined, "the mark was only in the copy");

  // The next start finds the half reply, with its note.
  const again = await load({ disk: { conversations: h.files().conversations } });
  await again.settle();
  await openFirst(again);
  const last = again.conv().messages.slice(-1)[0];
  assert.deepEqual([last.content, last.incomplete], ["half an ans", "closed"]);
  assert.equal(again.doc.querySelectorAll(".cutoff").length, 1);
  assert.match(again.doc.querySelectorAll(".cutoff")[0].textContent, /may be incomplete/);

  // The first page goes on instead: the reply ends, and its save carries no mark.
  h.token(" and the rest");
  await h.done();
  await h.waitFor(() => h.files().conversations.includes("and the rest"), "the finished reply");
  const finished = JSON.parse(h.files().conversations)[0].messages.slice(-1)[0];
  assert.equal(finished.content, "half an ans and the rest");
  assert.equal(finished.incomplete, undefined);
  assert.equal(h.doc.querySelectorAll(".cutoff").length, 0);
});

// ---------- tests for what mutation showed to be unguarded (F254, F219, F137, F127, F178) ----------

test("closing the window writes the chats when the last write is still under way, or the retries have run out", T, async () => {
  // A write that has not been answered yet.
  const held = await load({ disk: { conversations: JSON.stringify([chat(1)]) } });
  held.run("window.api.storage.save = () => new Promise(() => {})");
  await held.send("on its way");
  await held.waitFor(() => held.run("saveTimer === null && savedVersion < saveVersion"), "the write under way");
  held.fireWindow("beforeunload");
  assert.equal(held.log.syncSaves.length, 1, "written at once, the answer is not waited for");
  assert.ok(held.log.syncSaves[0].text.includes("on its way"));

  // Seven failures: the retries are used up, no timer is left to write it again.
  const failing = await load({ disk: { conversations: JSON.stringify([chat(1)]) }, saveFails: "EBUSY: resource busy or locked" });
  failing.run("SAVE_RETRY_MS = 2");
  await failing.send("kept in the end");
  await failing.waitFor(() => failing.log.saves.length >= 7, "seven tries", 5000);
  await failing.sleep(100);
  assert.equal(failing.log.saves.length, 7, "and no eighth");
  assert.equal(failing.run("saveTimer"), null, "no timer is pending");
  failing.fireWindow("beforeunload");
  assert.equal(failing.log.syncSaves.length, 1, "closing is the last try");
  assert.ok(failing.log.syncSaves[0].text.includes("kept in the end"));
});

test("a chat row that cannot be drawn, and a message that cannot be drawn, leave the rest of the list and the chat", T, async () => {
  const msgs = [{ role: "user", content: "GOOD ONE" }, { role: "assistant", content: "BAD" }, { role: "user", content: "GOOD TWO" }];
  const h = await load({ disk: { conversations: chatFile({ id: 1, title: "one", createdAt: 1, messages: msgs }, { id: 2, title: "two", createdAt: 2, messages: [] }, { id: 3, title: "three", createdAt: 3, messages: [] }) } });
  await h.settle();
  // The row of the chat made at 2 cannot be drawn (timeAgo throws for it).
  h.run("const realTimeAgo = timeAgo; timeAgo = (ts) => { if (ts === 2) throw new Error('row broke'); return realTimeAgo(ts); }; renderConvList();");
  const rows = h.doc.querySelectorAll(".conv-item");
  assert.equal(rows.length, 3, "a row for every chat");
  assert.deepEqual(rows.map((r) => r.querySelectorAll(".conv-title")[0].textContent), ["one", "(a chat that cannot be shown)", "three"]);
  // Its x still deletes it, and only it.
  rows[1].querySelectorAll("button").find((b) => b.className === "conv-del").click();
  await h.settle();
  assert.deepEqual(JSON.parse(h.run("JSON.stringify(conversations.map((c) => c.id))")), [1, 3]);
  // One message of a chat cannot be drawn (messageEl throws for it).
  h.run("const realEl = messageEl; messageEl = (m, s) => { if (m.content === 'BAD') throw new Error('message broke'); return realEl(m, s); };");
  h.doc.querySelectorAll(".conv-item").find((r) => /one/.test(r.textContent)).click();
  await h.settle();
  const shown = h.doc.getElementById("messages").textContent;
  assert.match(shown, /GOOD ONE/);
  assert.match(shown, /\(this message cannot be shown\)/);
  assert.match(shown, /GOOD TWO/, "the messages after it are drawn");
});

test("Import that fails while it merges changes nothing and says so", T, async () => {
  const file = JSON.stringify({ format: "local-llm-chat-export", conversations: [chat(5, "five")], presets: [] });
  const h = await load({ disk: { conversations: JSON.stringify([chat(1)]), presets: "[]" }, pick: { picked: true, ok: true, name: "x.json", text: file } });
  h.run("DataIO.mergeConversations = () => { throw new Error('merge exploded'); }");
  await click(h, "dataImport");
  assert.match(toast(h), /could not be added \(merge exploded\)\. Nothing was changed\./);
  assert.equal(h.run("conversations.length"), 1);
  assert.equal(h.log.saves.length, 0);
});
