"use strict";
// Projects (projects-ui.js): a name and a system prompt for a group of chats; the list shows one
// at a time; a new chat joins the project being shown; export and import carry them.

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./helpers/page");
const DataIO = require("../dataio.js");

const T = { timeout: 15000 };
const m = (role, content) => ({ role, content });
const conv = (id, title, extra) => Object.assign({ id, title, createdAt: id, messages: [m("user", "q" + id), m("assistant", "a" + id)] }, extra);

const $ = (h, id) => h.doc.getElementById(id);
async function set(h, id, value) {
  const f = $(h, id);
  f.value = value;
  (f.listeners && f.listeners.change ? f.listeners.change : []).forEach((fn) => fn({ target: f }));
  if (typeof f.dispatchEvent === "function") f.dispatchEvent({ type: "change", target: f });
  await h.settle();
}
const titles = (h) => h.doc.querySelectorAll(".conv-item .conv-title").map((e) => e.textContent);
const settingsOf = (h) => JSON.parse(h.run("JSON.stringify(settings)"));
async function withChats(list, projects) {
  const h = await load({ disk: { conversations: JSON.stringify(list) } });
  if (projects) { h.run("settings.projects = " + JSON.stringify(projects)); h.run("Projects.refresh()"); }
  await h.settle();
  return h;
}
const ALPHA = { id: "pa", name: "Alpha", system: "Answer as the Alpha team." };
const BETA = { id: "pb", name: "Beta", system: "" };

test("the picker lists All chats, the projects and No project, and filters the list", T, async () => {
  const h = await withChats([conv(3, "in beta", { projectId: "pb" }), conv(2, "in alpha", { projectId: "pa" }), conv(1, "loose")], [ALPHA, BETA]);
  const opts = $(h, "projectSel").querySelectorAll("option").map((o) => o.textContent);
  assert.deepEqual(opts, ["All chats", "Alpha", "Beta", "No project"]);
  assert.deepEqual(titles(h), ["in beta", "in alpha", "loose"]);
  await set(h, "projectSel", "pa");
  assert.deepEqual(titles(h), ["in alpha"]);
  await set(h, "projectSel", "none");
  assert.deepEqual(titles(h), ["loose"]);
  await set(h, "projectSel", "all");
  assert.equal(titles(h).length, 3);
  assert.equal(settingsOf(h).projectView, "all");
});

test("a chat of a deleted project counts as no project; a project that is gone resets the view", T, async () => {
  const h = await withChats([conv(2, "orphan", { projectId: "gone" }), conv(1, "loose")], [ALPHA]);
  await set(h, "projectSel", "none");
  assert.deepEqual(titles(h), ["orphan", "loose"]);
  h.run("settings.projectView = 'gone'");
  assert.equal(h.run("Projects.view()"), "all");
});

test("searching looks through every project, whatever is shown", T, async () => {
  const h = await withChats([conv(2, "needle in alpha", { projectId: "pa" }), conv(1, "haystack")], [ALPHA]);
  await set(h, "projectSel", "none");
  assert.deepEqual(titles(h), ["haystack"]);
  // the search box has no id: renderer.js makes it as input.searchbox
  const box = h.doc.querySelector(".searchbox");
  assert.ok(box, "the search box is there");
  box.value = "needle";
  box.dispatchEvent({ type: "input", target: box });
  await h.settle();
  assert.deepEqual(titles(h), ["needle in alpha"], "the chat of another project is found");
  box.value = "";
  box.dispatchEvent({ type: "input", target: box });
  await h.settle();
  assert.deepEqual(titles(h), ["haystack"], "and with the box empty the project filter is back");
});

test("at start-up the list shows the project that the picker shows", T, async () => {
  const chats = [conv(2, "in alpha", { projectId: "pa" }), conv(1, "loose")];
  const h = await load({
    disk: { conversations: JSON.stringify(chats) },
    storage: { "llmchat.settings.v1": JSON.stringify({ projects: [ALPHA], projectView: "pa" }) },
  });
  await h.settle();
  assert.equal($(h, "projectSel").value, "pa");
  assert.deepEqual(titles(h), ["in alpha"], "no other redraw has happened");
});

test("the dialog adds, renames and deletes projects", T, async () => {
  const h = await withChats([conv(1, "one")], null);
  h.doc.getElementById("projectEditBtn").click();
  await h.settle();
  assert.equal($(h, "projectOverlay").classList.contains("hidden"), false);
  $(h, "projectName").value = "  Thesis  ";
  $(h, "projectSystem").value = "Be formal.";
  $(h, "projectSave").click();
  await h.settle();
  const made = settingsOf(h).projects;
  assert.equal(made.length, 1);
  assert.equal(made[0].name, "Thesis");
  assert.equal(made[0].system, "Be formal.");
  assert.equal(settingsOf(h).projectView, made[0].id, "the new project is shown");
  assert.deepEqual($(h, "projectSel").querySelectorAll("option").map((o) => o.textContent), ["All chats", "Thesis", "No project"]);

  // the same name again is refused; an empty name too
  $(h, "projectPick").value = "";
  await set(h, "projectPick", "");
  $(h, "projectName").value = "thesis";
  $(h, "projectSave").click();
  await h.settle();
  assert.equal(settingsOf(h).projects.length, 1);
  $(h, "projectName").value = "";
  $(h, "projectSave").click();
  await h.settle();
  assert.equal(settingsOf(h).projects.length, 1);

  // rename the project that is shown
  await set(h, "projectPick", made[0].id);
  $(h, "projectName").value = "Thesis 2";
  $(h, "projectSave").click();
  await h.settle();
  assert.equal(settingsOf(h).projects[0].name, "Thesis 2");
  assert.equal(settingsOf(h).projects[0].id, made[0].id);

  // delete it: its chats are kept, with no project
  h.run("conversations[0].projectId = " + JSON.stringify(made[0].id));
  $(h, "projectDelete").click();
  await h.settle();
  assert.deepEqual(settingsOf(h).projects, []);
  assert.equal(h.run("conversations[0].projectId"), undefined);
  assert.equal(settingsOf(h).projectView, "all");
  assert.equal(h.run("conversations.length"), 1);
  $(h, "projectClose").click();
  assert.equal($(h, "projectOverlay").classList.contains("hidden"), true);
});

test("a new chat joins the project being shown, and the project's prompt is sent", T, async () => {
  const h = await withChats([], [ALPHA, BETA]);
  await set(h, "projectSel", "pa");
  await h.send("first question");
  assert.equal(h.run("currentConv().projectId"), "pa");
  assert.equal(h.lastStart().messages[0].role, "system");
  assert.match(h.lastStart().messages[0].content, /^Answer as the Alpha team\./);
  await h.done();
  assert.deepEqual(titles(h), ["first question"], "it shows under the project");

  // a project with an empty prompt falls back to the default one
  await set(h, "projectSel", "pb");
  h.run("newChat()");
  await h.send("second");
  assert.equal(h.run("currentConv().projectId"), "pb");
  assert.match(h.lastStart().messages[0].content, /helpful assistant/);
  await h.done();

  // the view "All" starts chats with no project
  await set(h, "projectSel", "all");
  h.run("newChat()");
  await h.send("third");
  assert.equal(h.run("currentConv().projectId"), undefined);
});

test("a chat's own prompt wins over its project's", T, async () => {
  const h = await withChats([conv(1, "mine", { projectId: "pa", system: "Chat prompt." })], [ALPHA]);
  h.doc.querySelectorAll(".conv-item")[0].click();
  await h.settle();
  const sent = JSON.parse(h.run("JSON.stringify(buildApiMessages(currentConv(), currentConv().messages.length, false))"));
  assert.equal(sent[0].content, "Chat prompt.");
});

test("the top bar moves the current chat between projects", T, async () => {
  const h = await withChats([conv(1, "movable")], [ALPHA, BETA]);
  h.doc.querySelectorAll(".conv-item")[0].click();
  await h.settle();
  const sel = $(h, "chatProject");
  assert.equal(sel.classList.contains("hidden"), false);
  assert.deepEqual(sel.querySelectorAll("option").map((o) => o.textContent), ["No project", "Project: Alpha", "Project: Beta"]);
  assert.equal(sel.value, "");
  await set(h, "chatProject", "pb");
  assert.equal(h.run("currentConv().projectId"), "pb");
  assert.match(h.run("buildApiMessages(currentConv(), 1, false)[0].content"), /helpful assistant/, "Beta has no prompt of its own");
  await set(h, "chatProject", "pa");
  assert.equal(h.run("buildApiMessages(currentConv(), 1, false)[0].content"), "Answer as the Alpha team.");
  await set(h, "chatProject", "");
  assert.equal(h.run("currentConv().projectId"), undefined);
});

test("the top bar's project box is hidden with no projects", T, async () => {
  const h = await withChats([conv(1, "x")], null);
  h.doc.querySelectorAll(".conv-item")[0].click();
  await h.settle();
  assert.equal($(h, "chatProject").classList.contains("hidden"), true);
});

// ---------------- export and import ----------------

test("an export carries the projects; an import joins them by name and moves its chats to the right ids", T, () => {
  const text = DataIO.buildExport([conv(1, "a", { projectId: "pa" })], [], "1", 0, [ALPHA]);
  const r = DataIO.parseImport(text);
  assert.deepEqual(r.projects, [ALPHA]);
  const mine = [{ id: "zzz", name: "alpha", system: "mine" }];
  const merged = DataIO.mergeProjects(mine, r.projects, () => "new1");
  assert.deepEqual(merged.list, mine, "the project with that name (any case) stays as it is");
  assert.deepEqual(merged.map, { pa: "zzz" });
  assert.equal(merged.added, 0);
  assert.equal(DataIO.remapProjects(r.conversations, merged.map, ["zzz"])[0].projectId, "zzz");

  const fresh = DataIO.mergeProjects([], r.projects, () => "new1");
  assert.deepEqual(fresh.list, [ALPHA]);
  assert.equal(fresh.added, 1);
  // the same id is the same project, even if it has been renamed since (dataio.js: re-importing
  // after a rename must not add a second copy); an id the picker uses for itself gets a new one
  const clash = DataIO.mergeProjects([{ id: "pa", name: "Other", system: "" }], r.projects, () => "new1");
  assert.deepEqual(clash.map, { pa: "pa" }, "same id, other name: the same project, renamed since");
  assert.equal(clash.added, 0);
  assert.deepEqual(clash.list, [{ id: "pa", name: "Other", system: "" }], "and nothing that exists is changed");
  assert.equal(DataIO.remapProjects(r.conversations, clash.map, ["pa"])[0].projectId, "pa");
  const reserved = DataIO.mergeProjects([], [{ id: "all", name: "Papers", system: "" }], () => "new1");
  assert.deepEqual(reserved.map, { all: "new1" }, "an id that Settings uses for its own entries: a new one");
});

test("a chat that names a project the file lacks keeps it only if it exists here", T, () => {
  const chats = [conv(1, "a", { projectId: "known" }), conv(2, "b", { projectId: "unknown" }), conv(3, "c")];
  const out = DataIO.remapProjects(chats, {}, ["known"]);
  assert.equal(out[0].projectId, "known");
  assert.equal(out[1].projectId, undefined);
  assert.equal(out[2].projectId, undefined);
  assert.equal(chats[1].projectId, "unknown", "the input is not changed");
});

test("an import from a file with projects adds them, joins the chats to them, and says so", T, async () => {
  const text = DataIO.buildExport([conv(5, "imported", { projectId: "pa" }), conv(6, "second", { projectId: "pa" })], [], "1", 0, [ALPHA]);
  const h = await load({ disk: { conversations: "[]", presets: "[]" }, pick: { picked: true, ok: true, name: "x.json", text } });
  h.doc.getElementById("settingsBtn").click();
  await h.settle();
  h.doc.getElementById("dataImport").click();
  await h.settle();
  await h.sleep(30);
  assert.deepEqual(settingsOf(h).projects, [ALPHA]);
  assert.equal(h.run("conversations.map((c) => c.projectId).join()"), "pa,pa");
  assert.deepEqual($(h, "projectSel").querySelectorAll("option").map((o) => o.textContent), ["All chats", "Alpha", "No project"]);
  assert.match(h.doc.getElementById("dataText").textContent + " " + (h.doc.querySelectorAll(".toast").map((t) => t.textContent).join(" ")), /2 chats added|1 project added/);
});
