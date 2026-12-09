"use strict";
// Settings > Your chats: where they are kept, Export all, Import, and the daily backups.
// Importing (a file, or a backup) only ever adds: see dataio.js.
/* global conversations, presets, attachments, settings, saveSettings, savePresets, saveConvs, renderConvList, renderConversation, currentConv, toast, DataIO */
(function () {
  const card = document.getElementById("settingsCard");
  const doneRow = card && card.querySelector(".btnrow.end");
  const api = window.api;
  if (!card || !doneRow || !api || !api.storage || !window.DataIO) return;

  const section = document.createElement("div");
  section.className = "upd-section data-section";
  section.innerHTML =
    '<div class="upd-title">Your chats</div>' +
    '<p class="upd-text" id="dataText"></p>' +
    '<div class="btnrow">' +
    '<button type="button" id="dataExport">Export all chats...</button>' +
    '<button type="button" id="dataImport">Import chats...</button>' +
    '<button type="button" id="dataBackups">Backups...</button>' +
    "</div>" +
    '<div id="dataList" class="data-list hidden"></div>' +
    '<p class="upd-text" id="dataFilesText">Before the model replaces or edits one of your files, a copy is saved (for 30 days).</p>' +
    '<div class="btnrow">' +
    '<button type="button" id="dataFiles">Replaced files...</button>' +
    '<button type="button" id="dataAtt">Clean up attachments...</button>' +
    "</div>" +
    '<div id="dataFileList" class="data-list hidden"></div>';
  card.insertBefore(section, doneRow);

  const byId = (id) => section.querySelector("#" + id);
  const text = byId("dataText");
  const list = byId("dataList");
  const say = (msg) => { if (typeof toast === "function") toast(msg); else text.textContent = msg; };

  const bytes = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB");
  const count = (n, one, many) => n + " " + (n === 1 ? one : many);

  function refresh() {
    text.textContent = count(conversations.length, "chat is", "chats are") +
      " kept in files in the app's data folder. A copy is made each day (the last 14 are kept), and importing never replaces a chat.";
  }

  // Adds what a file or a backup holds, saves, and shows the result.
  function takeIn(textOfFile, label) {
    const r = DataIO.parseImport(textOfFile);
    if (!r.ok) { say(label + ": " + r.error); return; }
    let id = Date.now();
    const used = new Set(conversations.map((c) => String(c.id)));
    const makeId = () => { while (used.has(String(id))) id++; used.add(String(id)); return id; };
    // Projects: the file's projects join by name, and its chats follow to the ids they have here.
    const known = Array.isArray(settings.projects) ? settings.projects : [];
    const pj = DataIO.mergeProjects(known, r.projects, () => "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
    if (pj.added) { settings.projects = pj.list; saveSettings(); }
    const incoming = DataIO.remapProjects(r.conversations, pj.map, pj.list.map((x) => x.id));
    const m = DataIO.mergeConversations(conversations, incoming, makeId);
    const p = DataIO.mergePresets(presets, r.presets);
    // Newest first, as the sidebar shows them; the order of chats with no date is kept.
    const when = (c) => Number(c.createdAt) || Number(c.id) || 0;
    const sorted = m.list.map((c, i) => ({ c, i })).sort((a, b) => when(b.c) - when(a.c) || a.i - b.i).map((x) => x.c);
    conversations.splice(0, conversations.length, ...sorted);
    presets.splice(0, presets.length, ...p.list);
    if (m.added || m.copies) saveConvs();
    if (p.added) savePresets();
    if (window.Projects) window.Projects.refresh();
    renderConvList();
    if (typeof currentConv === "function" && currentConv()) renderConversation();
    refresh();
    say(DataIO.summarize({ added: m.added, same: m.same, copies: m.copies, presets: p.added, projects: pj.added, skipped: r.skipped }));
  }

  byId("dataExport").addEventListener("click", async () => {
    const res = await api.storage.exportAll(DataIO.buildExport(conversations, presets, "", Date.now(), settings.projects));
    if (res && res.saved) say("Saved " + res.path);
    else if (res && res.error) say("Could not save: " + res.error);
  });

  byId("dataImport").addEventListener("click", async () => {
    const res = await api.storage.pickImport();
    if (!res || !res.picked) return;
    if (!res.ok) { say("Could not read the file: " + res.error); return; }
    takeIn(res.text, res.name);
  });

  async function showBackups() {
    const items = await api.storage.backups();
    list.innerHTML = "";
    if (!items.length) {
      const none = document.createElement("div");
      none.className = "upd-text";
      none.textContent = "No backups yet. The first is made the next time a chat changes.";
      list.appendChild(none);
    }
    for (const b of items) {
      const row = document.createElement("div");
      row.className = "data-row";
      const what = document.createElement("span");
      what.className = "data-what";
      const kind = b.kind === "shrink" ? "before a big cut" : "daily";
      what.textContent = b.when + " - " + (b.key === "presets" ? "presets" : "chats") + ", " + kind + ", " + bytes(b.size);
      const add = document.createElement("button");
      add.type = "button";
      add.textContent = "Add to my chats";
      add.title = "Adds the chats that are not here now. Nothing is replaced.";
      add.addEventListener("click", async () => {
        const r = await api.storage.readBackup(b.name);
        if (!r.ok) { say("Could not read the backup: " + r.error); return; }
        takeIn(r.text, b.name);
      });
      row.append(what, add);
      list.appendChild(row);
    }
    const open = document.createElement("button");
    open.type = "button";
    open.textContent = "Open the backups folder";
    open.addEventListener("click", () => { api.storage.openFolder(); });
    list.appendChild(open);
    list.classList.remove("hidden");
  }

  byId("dataBackups").addEventListener("click", () => {
    if (!list.classList.contains("hidden")) { list.classList.add("hidden"); return; }
    showBackups();
  });

  // ----- the files the model replaced or edited: put one back -----

  const fileList = byId("dataFileList");
  const when = (t) => new Date(t).toLocaleString();

  async function showFiles() {
    const items = api.fileBackups ? await api.fileBackups.list() : [];
    fileList.innerHTML = "";
    if (!items.length) {
      const none = document.createElement("div");
      none.className = "upd-text";
      none.textContent = "No file has been replaced or edited yet. (Copies made before this version are not listed.)";
      fileList.appendChild(none);
    }
    for (const b of items) {
      const row = document.createElement("div");
      row.className = "data-row";
      const what = document.createElement("span");
      what.className = "data-what";
      what.textContent = when(b.t) + " - " + b.name + ", " + bytes(b.size);
      what.title = b.original;
      const restore = document.createElement("button");
      restore.type = "button";
      restore.textContent = "Restore";
      restore.title = "Put this copy back as " + b.original;
      restore.addEventListener("click", async () => {
        const r = await api.fileBackups.restore(b.id);
        if (r.cancelled) return;
        if (!r.ok) { say(r.text || "Could not restore the file."); return; }
        say("Put back " + r.restored + (r.previous ? ". The version it replaced is saved as another backup." : "."));
        showFiles();
      });
      const show = document.createElement("button");
      show.type = "button";
      show.textContent = "Show";
      show.addEventListener("click", () => { api.fileBackups.show(b.id); });
      row.append(what, restore, show);
      fileList.appendChild(row);
    }
    fileList.classList.remove("hidden");
  }

  byId("dataFiles").addEventListener("click", () => {
    if (!fileList.classList.contains("hidden")) { fileList.classList.add("hidden"); return; }
    showFiles();
  });

  // ----- Office files attached to messages stay in a folder; the ones no chat uses can go -----

  byId("dataAtt").addEventListener("click", async () => {
    const files = api.attachments ? await api.attachments.list() : [];
    if (!files.length) { say("No Office files have been attached."); return; }
    const blob = JSON.stringify(conversations) + (typeof attachments !== "undefined" ? JSON.stringify(attachments) : "");
    const unused = files.filter((f) => !blob.includes(f.name));
    const all = files.reduce((s, f) => s + f.size, 0);
    if (!unused.length) { say(count(files.length, "attached file", "attached files") + " (" + bytes(all) + "), all used by a chat."); return; }
    const r = await api.attachments.remove(unused.map((f) => f.name));
    if (r.cancelled) return;
    if (!r.ok) { say("Could not delete: " + (r.text || "unknown error")); return; }
    say("Deleted " + count(r.deleted, "attached file", "attached files") + " (" + bytes(r.freed) + ").");
  });

  window.refreshData = () => { list.classList.add("hidden"); fileList.classList.add("hidden"); refresh(); };
  refresh();
})();
