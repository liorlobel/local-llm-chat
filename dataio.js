"use strict";
// Chats going in and out of the app: the file "Export all chats" writes, and what "Import"
// does with a file (or a backup) it reads. Pure functions, no DOM and no disk: the page loads
// this file, and the tests load it from Node.
//
// Import never replaces anything. A chat that is already there is left alone, a chat that is
// not is added, and a chat with the same id but different content is added as a copy.

(function () {
  const FORMAT = "local-llm-chat-export";
  const MAX_CHATS = 100000;

  const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

  // The text of an export: every chat and every saved prompt preset.
  // `projects` (name and prompt of each project; chats name theirs by projectId) is optional.
  function buildExport(conversations, presets, version, when, projects) {
    return JSON.stringify({
      format: FORMAT,
      version: 1,
      app: String(version || ""),
      exportedAt: new Date(when || Date.now()).toISOString(),
      conversations: Array.isArray(conversations) ? conversations : [],
      presets: Array.isArray(presets) ? presets : [],
      projects: Array.isArray(projects) ? projects : [],
    });
  }

  // Reads the text of a file the user picked: an export of this app, a backup (a bare list of
  // chats) or a single chat object. Anything that is not a chat is counted in `skipped`.
  function parseImport(text) {
    let data;
    try { data = JSON.parse(String(text)); }
    catch (e) { return { ok: false, error: "This is not a JSON file." }; }
    let list = null;
    let presets = [];
    let projects = [];
    if (Array.isArray(data)) list = data;
    else if (isObj(data) && Array.isArray(data.conversations)) {
      list = data.conversations;
      if (Array.isArray(data.presets)) presets = data.presets;
      if (Array.isArray(data.projects)) projects = data.projects;
    } else if (isObj(data) && Array.isArray(data.messages)) list = [data];
    if (!list) return { ok: false, error: "No chats were found in this file." };
    if (list.length > MAX_CHATS) return { ok: false, error: "The file holds too many chats." };

    const conversations = [];
    let skipped = 0;
    for (const c of list) {
      const idOk = typeof c === "object" && c !== null && (typeof c.id === "number" || (typeof c.id === "string" && c.id.trim()));
      if (!idOk || !Array.isArray(c.messages) || !c.messages.every(isObj)) { skipped++; continue; }
      conversations.push(c);
    }
    const good = presets.filter((p) => isObj(p) && typeof p.name === "string" && typeof p.text === "string");
    if (!conversations.length && !good.length) return { ok: false, error: "No chats were found in this file." };
    const goodProjects = projects.filter((p) => isObj(p) && typeof p.id === "string" && p.id && typeof p.name === "string" && p.name.trim())
      .map((p) => ({ id: p.id, name: p.name.trim().slice(0, 60), system: typeof p.system === "string" ? p.system : "" }));
    return { ok: true, conversations, presets: good, projects: goodProjects, skipped };
  }

  // A chat as text, with its id as text, so that 5 and "5" do not look like a change.
  const sig = (c) => JSON.stringify(Object.assign({}, c, { id: String(c.id) }));

  // Adds `incoming` to `existing` without touching what is there. `makeId` gives an unused id
  // for a copy. Returns the new list, in the order: the chats that were already there, then the
  // added ones (the page sorts as it likes), and the counts.
  function mergeConversations(existing, incoming, makeId) {
    const have = new Map();
    for (const c of existing) have.set(String(c.id), c);
    const out = existing.slice();
    let added = 0;
    let same = 0;
    let copies = 0;
    for (const c of incoming) {
      const key = String(c.id);
      const there = have.get(key);
      if (!there) {
        out.push(c);
        have.set(key, c);
        added++;
      } else if (sig(there) === sig(c)) {
        same++;
      } else {
        const copy = Object.assign({}, c, { id: makeId(), title: String(c.title || "Chat") + " (imported)" });
        out.push(copy);
        have.set(String(copy.id), copy);
        copies++;
      }
    }
    return { list: out, added, same, copies };
  }

  // Presets are matched by name; one that exists is kept as it is.
  function mergePresets(existing, incoming) {
    const names = new Set(existing.map((p) => p.name));
    const out = existing.slice();
    let added = 0;
    for (const p of incoming) {
      if (names.has(p.name)) continue;
      names.add(p.name);
      out.push({ name: p.name, text: p.text });
      added++;
    }
    return { list: out, added };
  }

  // Adds the projects of an import: one with the name of an existing project (in any case) is
  // that project, the others are added. `map` says which id each incoming project now has, for
  // the chats that name it (see remapProjects). Nothing that exists is changed.
  function mergeProjects(existing, incoming, makeId) {
    const list = Array.isArray(existing) ? existing.slice() : [];
    const map = {};
    let added = 0;
    for (const p of Array.isArray(incoming) ? incoming : []) {
      const same = list.find((x) => x.name.toLowerCase() === p.name.toLowerCase());
      if (same) { map[p.id] = same.id; continue; }
      const free = !list.some((x) => x.id === p.id);
      const id = free ? p.id : makeId();
      list.push({ id, name: p.name, system: p.system || "" });
      map[p.id] = id;
      added++;
    }
    return { list, map, added };
  }

  // The chats of an import, with their projectId changed to the id the project has here; a chat
  // that names a project the file does not carry is put in no project.
  function remapProjects(conversations, map, known) {
    return conversations.map((c) => {
      if (!isObj(c) || typeof c.projectId !== "string") return c;
      const to = Object.prototype.hasOwnProperty.call(map, c.projectId) ? map[c.projectId] : (known && known.includes(c.projectId) ? c.projectId : null);
      if (to === c.projectId) return c;
      const copy = Object.assign({}, c);
      if (to) copy.projectId = to; else delete copy.projectId;
      return copy;
    });
  }

  // One line for the toast after an import.
  function summarize(r) {
    const parts = [];
    if (r.added) parts.push(r.added + (r.added === 1 ? " chat" : " chats") + " added");
    if (r.copies) parts.push(r.copies + " kept as a copy (changed since)");
    if (r.same) parts.push(r.same + " already there");
    if (r.presets) parts.push(r.presets + (r.presets === 1 ? " preset" : " presets") + " added");
    if (r.projects) parts.push(r.projects + (r.projects === 1 ? " project" : " projects") + " added");
    if (r.skipped) parts.push(r.skipped + " skipped");
    return parts.length ? parts.join(", ") : "Nothing to add.";
  }

  const api = { FORMAT, buildExport, parseImport, mergeConversations, mergePresets, mergeProjects, remapProjects, summarize };
  if (typeof module === "object" && module.exports) module.exports = api;
  else window.DataIO = api;
})();
