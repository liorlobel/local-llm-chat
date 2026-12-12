"use strict";
// The chat export handler and the application menu. The native save dialog is
// replaced by a stand-in that records its options and answers as the test tells it.
// The tests in this file run in order and share one main process, so the folder
// remembered by one export is visible to the next.

const test = require("node:test");
const { withPlatform, PC_PLATFORM } = require("./helpers/fake-platform");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { loadMain } = require("./helpers/electron-stub");

// (The menu is built when main.js loads, so it is loaded as a PC: on a Mac host the Mac menu has tests of its own.)
const main = withPlatform(PC_PLATFORM, () => loadMain());
const lastAsked = () => main.saveDialog.calls[main.saveDialog.calls.length - 1];
const exportsDir = path.join(main.paths.home, "exports");
fs.mkdirSync(exportsDir);

test("the first export dialog opens in Downloads, with the suggested file name", async () => {
  await main.ready;
  main.saveDialog.answer = { canceled: true };
  assert.deepEqual(await main.invoke("export:chat", { defaultName: "My chat.md", content: "x" }), { saved: false });

  assert.equal(lastAsked().defaultPath, path.join(main.paths.downloads, "My chat.md"));
  assert.ok(path.isAbsolute(lastAsked().defaultPath));
  assert.equal(lastAsked().title, "Export chat");
  assert.deepEqual(lastAsked().filters, [{ name: "Markdown", extensions: ["md"] }]);
  assert.deepEqual(fs.readdirSync(main.paths.downloads), [], "cancelling writes nothing");
});

test("export writes the content to the chosen file", async () => {
  const target = path.join(exportsDir, "first.md");
  main.saveDialog.answer = { canceled: false, filePath: target };
  const content = "# Title\n\n## You\n\nhello éè 日本\n";
  assert.deepEqual(await main.invoke("export:chat", { defaultName: "first.md", content }), { saved: true, path: target });
  assert.equal(fs.readFileSync(target, "utf8"), content);
});

test("the next export dialog opens in the folder of the last export", async () => {
  main.saveDialog.answer = { canceled: true };
  await main.invoke("export:chat", { defaultName: "second.md", content: "x" });
  assert.equal(lastAsked().defaultPath, path.join(exportsDir, "second.md"));
});

test("only a file name is taken from the page", async () => {
  main.saveDialog.answer = { canceled: true };
  const cases = [
    ["../../somewhere/else.md", "else.md"],
    ["/etc/passwd", "passwd"],
    ["", "chat.md"],
    ["..", "chat.md"],
    [undefined, "chat.md"],
  ];
  for (const [given, expected] of cases) {
    await main.invoke("export:chat", { defaultName: given, content: "x" });
    assert.equal(lastAsked().defaultPath, path.join(exportsDir, expected), "defaultName " + JSON.stringify(given));
  }
  await main.invoke("export:chat", undefined);
  assert.equal(lastAsked().defaultPath, path.join(exportsDir, "chat.md"), "no payload at all");
});

test("a failed write is reported and does not change the remembered folder", async () => {
  main.saveDialog.answer = { canceled: false, filePath: path.join(main.paths.home, "no-such-folder", "x.md") };
  const res = await main.invoke("export:chat", { defaultName: "x.md", content: "x" });
  assert.equal(res.saved, false);
  assert.match(res.error, /ENOENT/);

  main.saveDialog.answer = { canceled: true };
  await main.invoke("export:chat", { defaultName: "after.md", content: "x" });
  assert.equal(lastAsked().defaultPath, path.join(exportsDir, "after.md"));
});

test("the application menu sends its commands to the window", async () => {
  const template = main.menuTemplate();
  assert.ok(Array.isArray(template), "Menu.setApplicationMenu was called with a built template");
  assert.deepEqual(template.map((m) => m.label), ["&File", "&Edit", "&View"]);

  const items = template.flatMap((m) => m.submenu);
  const expected = [
    ["New Chat", "CmdOrCtrl+N", "newChat"],
    ["Export Chat", "CmdOrCtrl+E", "export"],
    ["Search Chats", "CmdOrCtrl+K", "search"],
  ];
  for (const [label, accelerator, cmd] of expected) {
    const item = items.find((i) => i.label === label);
    assert.ok(item, "menu item " + label);
    assert.equal(item.accelerator, accelerator);
    const before = main.sent.length;
    item.click();
    assert.deepEqual(main.sent.slice(before), [{ channel: "ui:event", data: { cmd } }]);
  }
});
