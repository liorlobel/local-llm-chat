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
