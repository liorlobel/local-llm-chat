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

  // Adds what a file or a backup holds, saves, and shows the result. `trusted` is for the app's
  // own backups (the approvals the user gave a chat come back with it); a file never has them.
  function takeIn(textOfFile, label, trusted) {
    const opts = { trusted: trusted === true };
    // parseImport skips (and counts) a chat it cannot read; this is for the day it fails for a
    // whole file, so that the click does not end in an error nobody sees.
    let r;
    try { r = DataIO.parseImport(textOfFile, opts); }
    catch (e) { say(label + ": could not be read (" + ((e && e.message) || e) + "). Nothing was changed."); return; }
    if (!r.ok) { say(label + ": " + r.error); return; }
    let m, p, pj;
    try {
      let id = Date.now();
      const used = new Set(conversations.map((c) => String(c.id)));
      const makeId = () => { while (used.has(String(id))) id++; used.add(String(id)); return id; };
      // Projects: the file's projects join by id, then by name, and its chats follow to the ids
      // they have here.
      const known = Array.isArray(settings.projects) ? settings.projects : [];
      pj = DataIO.mergeProjects(known, r.projects, () => "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
      const incoming = DataIO.remapProjects(r.conversations, pj.map, pj.list.map((x) => x.id));
      m = DataIO.mergeConversations(conversations, incoming, makeId, opts);
      p = DataIO.mergePresets(presets, r.presets);
    } catch (e) {
      say(label + ": could not be added (" + ((e && e.message) || e) + "). Nothing was changed.");
      return;
    }
    // All the chats are saved as one piece of text, and a string has a longest length: a list that
    // grows past what can be written would fail every save from then on. So it is checked here,
    // before anything is changed, and the toast does not say "added" for chats that cannot be kept.
    const was = DataIO.estimateSize(conversations);
    const grown = DataIO.estimateSize(m.list);
    if (grown > DataIO.MAX_SIZE && grown > was) {
      say(label + ": not added - your chats would take " + bytes(grown) + " (" + bytes(was) + " now), more than the " +
        bytes(DataIO.MAX_SIZE) + " that can be saved safely. Nothing was changed.");
      return;
    }
    try { JSON.stringify(m.list); } // what the save will do; it throws for a value it cannot write
    catch (e) {
      say(label + ": not added - the chats could not be written out with it (" + ((e && e.message) || e) + "). Nothing was changed.");
      return;
    }
    if (pj.added) { settings.projects = pj.list; saveSettings(); }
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

  // The version of the app, for the file an export writes ("" when it cannot be had).
  async function appVersion() {
    try {
      const u = typeof api.getUpdate === "function" ? await api.getUpdate() : null;
      return u && typeof u.current === "string" ? u.current : "";
    } catch (e) { return ""; }
  }

  byId("dataExport").addEventListener("click", async () => {
    let out;
    try { out = DataIO.buildExport(conversations, presets, await appVersion(), Date.now(), settings.projects); }
    catch (e) { say("Could not export: " + ((e && e.message) || e)); return; }
    const res = await api.storage.exportAll(out);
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
      const ofPresets = b.key === "presets";
      add.textContent = ofPresets ? "Add to my presets" : "Add to my chats";
      add.title = ofPresets ? "Adds the presets that are not here now. Nothing is replaced." : "Adds the chats that are not here now. Nothing is replaced.";
      add.addEventListener("click", async () => {
        const r = await api.storage.readBackup(b.name);
        if (!r.ok) { say("Could not read the backup: " + r.error); return; }
        takeIn(r.text, b.name, true); // the app's own copy: what the user allowed in a chat stays allowed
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
  // How many copies the main process lists at most (BACKUP_LIST_MAX in fileaccess-main.js).
  const FILE_LIST_MAX = 1000;

  async function showFiles() {
    const answer = api.fileBackups ? await api.fileBackups.list() : [];
    // The main process (tools:backups in fileaccess-main.js) answers { items, truncated }: it
    // asks for one row more than it returns, so "truncated" is true only when copies were really
    // left out, and it is believed whenever it is there. A bare list (what an older main process
    // answers) cannot tell, so only then does a list that is as long as the most it returns
    // count as cut.
    const bare = Array.isArray(answer);
    const items = bare ? answer : (answer && Array.isArray(answer.items) ? answer.items : []);
    // The list cannot be paged: a cut one says that there are older copies, and where they are
    // (the folder of the file copies, not the "backups folder" of the chats above). Asked before
    // the rows are made, so that two calls close together cannot each add the note.
    const full = bare ? items.length >= FILE_LIST_MAX : !!(answer && answer.truncated);
    let where = "";
    if (full) {
      try {
        const st = typeof api.getFileAccess === "function" ? await api.getFileAccess() : null;
        where = st && typeof st.backupDir === "string" ? st.backupDir : "";
      } catch (e) { /* the note then says where to look */ }
    }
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
    if (full) {
      const more = document.createElement("div");
      more.className = "upd-text";
      more.textContent = "Showing the newest " + items.length.toLocaleString("en-US") + " copies; older ones are still on disk in " +
        (where || "the backups folder named under Tools in Settings") + ".";
      fileList.appendChild(more);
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
    let blob;
    try { blob = JSON.stringify(conversations) + (typeof attachments !== "undefined" ? JSON.stringify(attachments) : ""); }
    catch (e) { say("Could not check which files the chats use (" + ((e && e.message) || e) + "), so none were deleted."); return; }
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
