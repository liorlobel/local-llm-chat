"use strict";
// Chats going in and out of the app: the file "Export all chats" writes, and what "Import"
// does with a file (or a backup) it reads. Pure functions, no DOM and no disk: the page loads
// this file, and the tests load it from Node.
//
// Import never replaces anything. A chat that is already there is left alone, a chat that is
// not is added, and a chat with the same id but different content is added as a copy.
//
// A file is not trusted. Each chat it holds is rebuilt (sanitizeConversation) before it can
// reach the page or the store: fields keep their type, nothing is nested deeper than a chat
// ever is, and the approvals a user gives one chat (allow, filesAllowed) are never taken from a
// file, because they let the model read, write and fetch without asking. They are not written
// to exports either. The app's own backups are the exception (`trusted`).

(function () {
  const FORMAT = "local-llm-chat-export";
  const MAX_CHATS = 100000;
  // A chat nests about five levels deep (chat, message, tool call, ...). JSON.stringify gives up
  // at a few thousand, and one chat that cannot be written would stop every save.
  const MAX_DEPTH = 32;
  const TOO_DEEP = { tooDeep: true };
  // What the picker in Settings uses for its own entries, and the key that names the prototype.
  const RESERVED_PROJECT_IDS = new Set(["", "all", "none", "__proto__"]);
  // The most the chats may be, as the one text the page saves. A string cannot be longer than
  // about 512 MiB, and a write, a check and a copy each hold the text once more. An import that
  // would pass this is refused (data-ui.js); a test may lower it.
  const MAX_SIZE = 200 * 1048576;
  // Past this a value is not looked into by estimateSize: a chat of the page is not sanitized.
  const MAX_ESTIMATE_DEPTH = 64;

  const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
  const isNum = (x) => typeof x === "number" && Number.isFinite(x);
  const stripBom = (s) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);
  // A value of a file as text, without calling into it: String() of an object whose toString is
  // not a function (a file can hold {"toString":0}) throws, and one chat must not stop the rest.
  const safeStr = (s) => (typeof s === "string" ? s : typeof s === "number" || typeof s === "boolean" ? String(s) : "");

  // A chat without its approvals (the object itself if it has none). A chat that was parsed from
  // a file may also have an own "__proto__" key (JSON.parse makes one): copying it with
  // Object.assign would set the copy's prototype, which could then hold the approvals. So the
  // copy is built key by key, and that key is left out.
  function withoutApprovals(c) {
    if (!isObj(c)) return c;
    if (!("allow" in c || "filesAllowed" in c || Object.prototype.hasOwnProperty.call(c, "__proto__"))) return c;
    const o = {};
    for (const k of Object.keys(c)) if (k !== "allow" && k !== "filesAllowed" && k !== "__proto__") o[k] = c[k];
    return o;
  }

  // The text of an export: every chat and every saved prompt preset.
  // `projects` (name and system prompt of each project; chats name theirs by projectId) is optional.
  // The chats go out without their approvals: a file must not hand them to whoever reads it.
  function buildExport(conversations, presets, version, when, projects) {
    return JSON.stringify({
      format: FORMAT,
      version: 1,
      app: safeStr(version),
      exportedAt: new Date(when || Date.now()).toISOString(),
      conversations: Array.isArray(conversations) ? conversations.map(withoutApprovals) : [],
      presets: Array.isArray(presets) ? presets : [],
      projects: Array.isArray(projects) ? projects : [],
    });
  }

  // A copy of parsed JSON that keeps only what JSON.stringify would write (a number that is not
  // finite goes: it would be written as null), without the key that names the prototype.
  // Throws TOO_DEEP past MAX_DEPTH.
  function copyJson(v, depth) {
    if (depth > MAX_DEPTH) throw TOO_DEEP;
    if (v === null || typeof v === "string" || typeof v === "boolean") return v;
    if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
    if (Array.isArray(v)) return v.map((x) => { const y = copyJson(x, depth + 1); return y === undefined ? null : y; });
    if (isObj(v)) {
      const o = {};
      for (const k of Object.keys(v)) {
        if (k === "__proto__") continue;
        const y = copyJson(v[k], depth + 1);
        if (y !== undefined) o[k] = y;
      }
      return o;
    }
    return undefined;
  }

  // What a message's content is as text: a string stays, a number is written out, a list of
  // parts (another tool's export) gives its text, anything else is empty.
  function textOf(x) {
    if (typeof x === "string") return x;
    if (typeof x === "number" || typeof x === "boolean") return String(x);
    if (Array.isArray(x)) return x.map((p) => (typeof p === "string" ? p : isObj(p) && typeof p.text === "string" ? p.text : "")).filter(Boolean).join("\n");
    return "";
  }

  const STRING_FIELDS = ["reasoning", "error", "model", "name", "toolCallId", "summary"];
  const OBJECT_FIELDS = ["tokens", "speed"];
  const named = (x) => { if ("name" in x && typeof x.name !== "string") delete x.name; return x; };
  // The pictures the app attaches are held in the chat as a data URL, and only those are shown or
  // sent to a server (renderer.js has the same pattern): a link in a file would be fetched by
  // whoever shows it, so it does not come in.
  const DATA_IMAGE_RE = /^data:image\/(png|jpe?g|gif|webp|bmp);base64,/i;

  // One message of a chat that was copied by copyJson: null when it is not a message at all.
  function cleanMessage(m) {
    if (typeof m.role !== "string") return null;
    if ("content" in m) m.content = textOf(m.content);
    for (const k of STRING_FIELDS) if (k in m && typeof m[k] !== "string") delete m[k];
    for (const k of OBJECT_FIELDS) if (k in m && !isObj(m[k])) delete m[k];
    if ("ms" in m && !isNum(m.ms)) delete m.ms;
    if ("images" in m) {
      const x = Array.isArray(m.images) ? m.images.filter((im) => isObj(im) && typeof im.url === "string" && DATA_IMAGE_RE.test(im.url)).map(named) : [];
      if (x.length) m.images = x; else delete m.images;
    }
    if ("files" in m) {
      // An attached file keeps its path under `path` (with file: true); chats of 1.4.0 have it
      // under `file`. Either is kept: the readers (filePathOf in renderer.js, fileLines in
      // contextmeter.js) take both.
      const x = Array.isArray(m.files) ? m.files.filter((f) => isObj(f) && (typeof f.path === "string" || typeof f.file === "string")).map(named) : [];
      if (x.length) m.files = x; else delete m.files;
    }
    if ("toolCalls" in m) {
      const x = Array.isArray(m.toolCalls) ? m.toolCalls.filter((c) => isObj(c) && typeof c.id === "string" && c.id).map((c) => {
        c.name = safeStr(c.name);
        if (typeof c.arguments !== "string") c.arguments = JSON.stringify(c.arguments || {});
        return c;
      }) : [];
      if (x.length) m.toolCalls = x; else delete m.toolCalls;
    }
    return m;
  }

  // The approvals of a chat that comes from the app's own backup, in the shape the app writes
  // them (see remember() in fileaccess.js); anything else in them is dropped.
  function cleanApprovals(c) {
    if ("filesAllowed" in c && c.filesAllowed !== true) delete c.filesAllowed;
    if (!("allow" in c)) return;
    const a = c.allow;
    if (!isObj(a)) { delete c.allow; return; }
    const kept = {};
    if (a.read === true) kept.read = true;
    if (a.write === true) kept.write = true;
    if (isObj(a.web)) {
      const web = {};
      for (const host of Object.keys(a.web)) if (a.web[host] === true) web[host] = true;
      if (Object.keys(web).length) kept.web = web;
    }
    c.allow = kept;
  }

  // A chat of a file as the app keeps chats, or null when it is not a usable chat: it needs an
  // id (a finite number, or a text) and a list of messages that are objects with a role.
  // The result is a new object, so nothing in it is shared with the parsed file.
  function sanitizeConversation(c, opts) {
    if (!isObj(c)) return null;
    const idOk = isNum(c.id) || (typeof c.id === "string" && c.id.trim());
    if (!idOk || !Array.isArray(c.messages) || !c.messages.every(isObj)) return null;
    let out;
    try { out = copyJson(c, 0); }
    catch (e) { if (e === TOO_DEEP) return null; throw e; }
    const messages = [];
    for (const m of out.messages) {
      const x = cleanMessage(m);
      if (!x) return null;
      messages.push(x);
    }
    out.messages = messages;
    // A title or a message content that is absent stays absent here, but cleanConv in renderer.js
    // (what the page makes of a stored chat) gives the chat title: "" and the message content: "".
    // So a chat of another tool that has none of them is stored by an import without them, and
    // after a restart it is held with them: a second import of the same file then finds it
    // changed. Known and left as it is; changing it changes what the sanitizer writes.
    if ("title" in out) {
      if (typeof out.title === "number") out.title = String(out.title);
      else if (typeof out.title !== "string") delete out.title;
    }
    for (const k of ["system", "model", "projectId"]) if (k in out && typeof out[k] !== "string") delete out[k];
    // A date text (another tool's chat) becomes a time, as the page does when it loads a chat
    // (cleanConv in renderer.js); one that is no date is dropped.
    if ("createdAt" in out && !isNum(out.createdAt)) {
      const t = typeof out.createdAt === "string" ? Date.parse(out.createdAt) : NaN;
      if (Number.isFinite(t)) out.createdAt = t; else delete out.createdAt;
    }
    if ("usage" in out && !(isObj(out.usage) && isNum(out.usage.prompt) && isNum(out.usage.est))) delete out.usage;
    if (opts && opts.trusted) cleanApprovals(out);
    else { delete out.allow; delete out.filesAllowed; }
    return out;
  }

  const isPreset = (p) => isObj(p) && typeof p.name === "string" && typeof p.text === "string";

  // Reads the text of a file the user picked: an export of this app, a backup (a bare list of
  // chats, or of presets) or a single chat object. Anything that is not a chat, or is a chat
  // that cannot be read, is counted in `skipped`. `opts.trusted` is for the app's own backups:
  // their approvals are kept.
  function parseImport(text, opts) {
    let data;
    try { data = JSON.parse(stripBom(safeStr(text))); }
    catch (e) { return { ok: false, error: "This is not a JSON file." }; }
    let list = null;
    let presets = [];
    let projects = [];
    const bare = Array.isArray(data);
    if (bare) list = data;
    else if (isObj(data) && Array.isArray(data.conversations)) {
      list = data.conversations;
      if (Array.isArray(data.presets)) presets = data.presets;
      if (Array.isArray(data.projects)) projects = data.projects;
    } else if (isObj(data) && Array.isArray(data.messages)) list = [data];
    if (!list) return { ok: false, error: "No chats were found in this file." };
    if (list.length > MAX_CHATS) return { ok: false, error: "The file holds too many chats." };

    const conversations = [];
    const good = presets.filter(isPreset).map((p) => ({ name: p.name, text: p.text }));
    let skipped = 0;
    for (const c of list) {
      // Whatever a file holds, one chat that cannot be read is skipped and counted like any
      // other that is not a chat: it must not stop the rest of the file.
      let clean = null;
      try { clean = sanitizeConversation(c, opts); } catch (e) { clean = null; }
      if (clean) conversations.push(clean);
      // A bare list of {name, text} is the backup of the presets.
      else if (bare && isPreset(c)) good.push({ name: c.name, text: c.text });
      else skipped++;
    }
    if (!conversations.length && !good.length) return { ok: false, error: "No chats were found in this file." };
    const goodProjects = projects.filter((p) => isObj(p) && typeof p.id === "string" && p.id && typeof p.name === "string" && p.name.trim())
      .map((p) => ({ id: p.id, name: p.name.trim().slice(0, 60), system: typeof p.system === "string" ? p.system : "" }));
    return { ok: true, conversations, presets: good, projects: goodProjects, skipped };
  }

  // A chat as text, with its id as text, so that 5 and "5" do not look like a change. The
  // approvals are not part of what a chat says.
  const sig = (c) => {
    const o = Object.assign({}, c, { id: safeStr(c.id) });
    delete o.allow;
    delete o.filesAllowed;
    return JSON.stringify(o);
  };
  // The same without the id, for finding the copy an earlier import made of a chat.
  const body = (c) => {
    const o = Object.assign({}, c);
    delete o.id;
    delete o.allow;
    delete o.filesAllowed;
    return JSON.stringify(o);
  };
  const COPY_MARK = " (imported)";
  // A chat that is already here, in the form the sanitizer gives a chat of a file. The file's chat
  // went through it; the stored one was written by the app, which keeps some things the
  // sanitizer drops (a picture that is not a data URL of a known type, a usage with no estimate,
  // a message with a null content). When the two differ as they are, they are compared once more
  // after both have been through it, so that the app's own export read back is not a "change".
  // The stored chat is first written out and read back, as an export does it: a number that is
  // not finite is a null in the file, and the sanitizer would drop it instead (so a chat with a
  // NaN and something else it drops would still look changed). One that cannot be read is
  // compared as it is.
  function asImported(c) {
    try { return sanitizeConversation(JSON.parse(JSON.stringify(c)), { trusted: true }) || c; } catch (e) { return c; }
  }

  // Adds `incoming` to `existing` without touching what is there. `makeId` gives an unused id
  // for a copy. Returns the new list, in the order: the chats that were already there, then the
  // added ones (the page sorts as it likes), and the counts. The chats that come in lose their
  // approvals (see the top) unless `opts.trusted`. A changed chat is added as a copy once: if
  // the list already holds that copy (an earlier import of the same file), it counts as there.
  function mergeConversations(existing, incoming, makeId, opts) {
    const trusted = !!(opts && opts.trusted);
    const have = new Map();
    for (const c of existing) have.set(safeStr(c.id), c);
    const out = existing.slice();
    let copied = null; // what the copies in the list hold, found when the first one is needed
    let added = 0;
    let same = 0;
    let copies = 0;
    for (const raw of incoming) {
      const c = trusted ? raw : withoutApprovals(raw);
      const key = safeStr(c.id);
      const there = have.get(key);
      if (!there) {
        out.push(c);
        have.set(key, c);
        added++;
      } else if (sig(there) === sig(c) || sig(asImported(there)) === sig(c)) {
        same++;
      } else {
        const copy = Object.assign({}, c, { title: (safeStr(c.title) || "Chat") + COPY_MARK });
        if (!copied) copied = new Set(out.filter((x) => isObj(x) && typeof x.title === "string" && x.title.endsWith(COPY_MARK)).map(body));
        const text = body(copy);
        if (copied.has(text)) { same++; continue; }
        copied.add(text);
        copy.id = makeId();
        out.push(copy);
        have.set(safeStr(copy.id), copy);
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

  // Adds the projects of an import: one with the id of an existing project is that project
  // (whatever it is called now: it may have been renamed since the file was made), then one with
  // the name of an existing project (in any case); the others are added. `map` says which id
  // each incoming project now has, for the chats that name it (see remapProjects). Nothing that
  // exists is changed. A new project keeps its id unless that is one the picker in Settings uses
  // for itself ("all", "none"), which would hide the project, or names the prototype.
  function mergeProjects(existing, incoming, makeId) {
    const list = Array.isArray(existing) ? existing.slice() : [];
    const map = {};
    // defineProperty, so that no key of the file (such as "__proto__") is taken for the object's own.
    const mark = (from, to) => Object.defineProperty(map, from, { value: to, enumerable: true, writable: true, configurable: true });
    let added = 0;
    for (const p of Array.isArray(incoming) ? incoming : []) {
      const reserved = RESERVED_PROJECT_IDS.has(p.id);
      const same = (!reserved && list.find((x) => x.id === p.id)) || list.find((x) => x.name.toLowerCase() === p.name.toLowerCase());
      if (same) { mark(p.id, same.id); continue; }
      const free = !reserved && !list.some((x) => x.id === p.id);
      const id = free ? p.id : makeId();
      list.push({ id, name: p.name, system: p.system || "" });
      mark(p.id, id);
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

  // About how long a value is as text (what JSON.stringify makes of it), counted from its strings
  // and keys instead of making that text, which for chats with pictures is hundreds of MB. A
  // string counts its length, so text with many quotes or line breaks (written as two characters)
  // comes out a little short; a key counts its length and the punctuation.
  function estimateSize(v, depth) {
    const d = depth || 0;
    if (typeof v === "string") return v.length + 2;
    if (v === null || typeof v !== "object") return 8; // a number, true, false, null
    if (d > MAX_ESTIMATE_DEPTH) return 0;
    let n = 2;
    if (Array.isArray(v)) {
      for (const x of v) n += estimateSize(x, d + 1) + 1;
      return n;
    }
    for (const k of Object.keys(v)) n += k.length + 4 + estimateSize(v[k], d + 1);
    return n;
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

  const api = { FORMAT, MAX_SIZE, buildExport, parseImport, sanitizeConversation, mergeConversations, mergePresets, mergeProjects, remapProjects, estimateSize, summarize };
  if (typeof module === "object" && module.exports) module.exports = api;
  else window.DataIO = api;
})();
