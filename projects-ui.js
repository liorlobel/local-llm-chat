"use strict";
// Projects: a name and a system prompt for a group of chats. The list above the chats shows one
// project at a time (or all chats, or the ones in no project); a chat's own prompt wins over its
// project's, which wins over the default one (buildApiMessages in renderer.js asks systemFor).
// The projects live in the settings (settings.projects); a chat names its project by projectId.
/* global settings, saveSettings, conversations, currentConv, renderConvList, saveConvs, toast, generating */
(function () {
  const sidebar = document.getElementById("sidebar");
  const convList = document.getElementById("convList");
  const topbar = document.getElementById("topbar");
  if (!sidebar || !convList) return;

  const all = () => {
    if (!Array.isArray(settings.projects)) settings.projects = [];
    settings.projects = settings.projects.filter((p) => p && typeof p.id === "string" && typeof p.name === "string");
    return settings.projects;
  };
  const byId = (id) => all().find((p) => p.id === id) || null;
  const view = () => {
    const v = settings.projectView;
    return v === "none" || (typeof v === "string" && byId(v)) ? v : "all";
  };

  // ---------- what the rest of the page asks ----------

  // The chat's project, or null (a project that was deleted counts as none).
  const projectOf = (conv) => (conv && typeof conv.projectId === "string" ? byId(conv.projectId) : null);
  const systemFor = (conv) => { const p = projectOf(conv); return p && typeof p.system === "string" ? p.system.trim() : ""; };
  // Whether the list shows this chat now.
  function inView(conv) {
    const v = view();
    if (v === "all") return true;
    return v === "none" ? !projectOf(conv) : !!conv && conv.projectId === v;
  }
  // A new chat started while a project is shown belongs to it.
  const newChatFields = () => (view() !== "all" && view() !== "none" ? { projectId: view() } : {});

  // ---------- the list's project picker ----------

  const bar = document.createElement("div");
  bar.id = "projectBar";
  const sel = document.createElement("select");
  sel.id = "projectSel";
  sel.title = "Show the chats of one project";
  const edit = document.createElement("button");
  edit.id = "projectEditBtn";
  edit.type = "button";
  edit.textContent = "Projects...";
  edit.title = "Add a project, or change the selected one";
  bar.append(sel, edit);
  sidebar.insertBefore(bar, convList);

  function option(value, text) {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = text;
    return o;
  }

  function paintPicker() {
    sel.innerHTML = "";
    sel.appendChild(option("all", "All chats"));
    for (const p of all()) sel.appendChild(option(p.id, p.name));
    sel.appendChild(option("none", "No project"));
    sel.value = view();
  }

  sel.addEventListener("change", () => {
    settings.projectView = sel.value;
    saveSettings();
    renderConvList();
  });

  // ---------- the chat's own project, in the top bar ----------

  const chatSel = document.createElement("select");
  chatSel.id = "chatProject";
  chatSel.title = "The project this chat belongs to (its system prompt applies)";
  if (topbar) topbar.appendChild(chatSel);

  function paintChatSelect() {
    const conv = currentConv();
    const projects = all();
    chatSel.classList.toggle("hidden", !conv || !projects.length);
    if (!conv) return;
    chatSel.innerHTML = "";
    chatSel.appendChild(option("", "No project"));
    for (const p of projects) chatSel.appendChild(option(p.id, "Project: " + p.name));
    const mine = projectOf(conv);
    chatSel.value = mine ? mine.id : "";
  }

  chatSel.addEventListener("change", () => {
    const conv = currentConv();
    if (!conv) return;
    if (chatSel.value) conv.projectId = chatSel.value; else delete conv.projectId;
    saveConvs();
    renderConvList();
    if (window.ContextMeter) window.ContextMeter.update();
  });

  // ---------- the dialog ----------

  const overlay = document.createElement("div");
  overlay.id = "projectOverlay";
  overlay.className = "hidden";
  overlay.innerHTML =
    '<div id="projectCard">' +
    "<h2>Projects</h2>" +
    '<label>Project <select id="projectPick"></select></label>' +
    '<label>Name <input type="text" id="projectName" /></label>' +
    '<label>System prompt for the chats in this project<textarea id="projectSystem" rows="6"></textarea></label>' +
    '<p class="upd-text">A chat\'s own prompt (the Prompt button) wins over this one, and this one over the default prompt in Settings.</p>' +
    '<div class="btnrow">' +
    '<button type="button" id="projectSave">Save</button>' +
    '<button type="button" id="projectDelete">Delete project</button>' +
    '<button type="button" id="projectClose">Close</button>' +
    "</div></div>";
  document.body.appendChild(overlay);
  const q = (id) => overlay.querySelector("#" + id);
  let editing = null; // the project in the form, or null for a new one

  function fillPick(selectId) {
    const pick = q("projectPick");
    pick.innerHTML = "";
    pick.appendChild(option("", "New project..."));
    for (const p of all()) pick.appendChild(option(p.id, p.name));
    pick.value = selectId || "";
    editing = selectId ? byId(selectId) : null;
    q("projectName").value = editing ? editing.name : "";
    q("projectSystem").value = editing ? editing.system || "" : "";
    q("projectDelete").disabled = !editing;
  }

  function openDialog() {
    const v = view();
    fillPick(v !== "all" && v !== "none" ? v : "");
    overlay.classList.remove("hidden");
    q("projectName").focus();
  }
  function closeDialog() {
    if (overlay.classList.contains("hidden")) return false;
    overlay.classList.add("hidden");
    return true;
  }

  const newId = () => "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

  q("projectPick").addEventListener("change", () => fillPick(q("projectPick").value));
  q("projectSave").addEventListener("click", () => {
    const name = q("projectName").value.trim().slice(0, 60);
    if (!name) { toast("Give the project a name"); return; }
    if (all().some((p) => p !== editing && p.name.toLowerCase() === name.toLowerCase())) { toast("There is a project with that name"); return; }
    const system = q("projectSystem").value;
    if (editing) { editing.name = name; editing.system = system; }
    else { editing = { id: newId(), name, system }; all().push(editing); }
    settings.projectView = editing.id;
    saveSettings();
    refresh();
    fillPick(editing.id);
    toast("Project saved");
  });
  q("projectDelete").addEventListener("click", () => {
    if (!editing) return;
    if (!window.confirm("Delete the project " + editing.name + "?\n\nIts chats are kept, and move to No project.")) return;
    const gone = editing.id;
    settings.projects = all().filter((p) => p.id !== gone);
    for (const c of conversations) if (c.projectId === gone) delete c.projectId;
    if (settings.projectView === gone) settings.projectView = "all";
    saveSettings();
    saveConvs();
    refresh();
    fillPick("");
  });
  q("projectClose").addEventListener("click", closeDialog);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) closeDialog(); });
  edit.addEventListener("click", () => { if (!(typeof generating !== "undefined" && generating)) openDialog(); });

  function refresh() {
    paintPicker();
    paintChatSelect();
    renderConvList();
  }

  window.closeProjectDialog = closeDialog; // Esc closes it first (closeOverlay in renderer.js)
  window.Projects = { systemFor, inView, newChatFields, projectOf, refresh, paintChatSelect, list: all, view };
  // renderer.js drew the list before this script was loaded, without the filter: draw it again,
  // so that it agrees with the picker (which shows the project last viewed).
  refresh();
})();
