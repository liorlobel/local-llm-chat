"use strict";
// Where the page keeps its chats: files through api.storage when there is one (migrating from
// localStorage on the first start), localStorage when there is not, and Settings > Your chats
// (export, import, backups).

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers/page");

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
