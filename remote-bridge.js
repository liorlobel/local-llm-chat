"use strict";
/* global conversations, currentConv, currentId, generating, streamMsg, server, model, send, stopReply, regenerate, newChat, renderConvList, renderConversation, modelLabel, shortHost, fileNameOf, promptModal, renamingId */
// Remote control, this window's end of it (remote.js is the main process's). While a paired phone is
// connected, this publishes what the phone shows (the chat list, the open chat, the status and the
// approval card that waits) and carries out what it sends: open a chat, new chat, send, Stop,
// regenerate, and Allow or Deny for the card that is open.
//
// This window stays the only holder of the chats and the only one that runs a turn, so a phone can
// never overwrite a chat, and a tool call is only ever run by this page's own turn. Commands go
// through the same functions the buttons on this page call.
//
// What goes out: "full" (everything the phone shows) and "patch" (only what changed: the messages
// from the first one that differs, and whatever else changed). A phone that misses one asks again
// (the "snapshot" command). Nothing is published while no phone is connected.
(function () {
  const api = window.api && window.api.remote;
  if (!api || typeof api.onCommand !== "function" || typeof api.publish !== "function") return;

  const FLUSH_MS = 150;       // updates are sent at most this often
  const CHATS_MAX = 300;      // chats in the list
  const TEXT_MAX = 200000;    // characters of one message
  const THINK_MAX = 50000;
  const TOTAL_MAX = 3000000;  // characters of all the messages sent: older ones are left out (first)
  const STEPS_MAX = 40;
  const TITLE_MAX = 120;
  const STEP_COST = 1500;     // characters a tool step is counted as in the budget

  let watching = 0;           // phones connected
  let rev = 0;
  let timer = null;
  let sent = null;            // what the phones have: { chat, first, sigs, list, status, ask, title }
  const stamps = new WeakMap(); // message -> { c, r, h }: the text it had and its signature

  const str = (v) => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));
  const clip = (s, n) => (s.length > n ? s.slice(0, n) : s);
  const guard = (fn, fallback) => { try { return fn(); } catch (e) { return fallback; } };
  // What this computer is called in what a phone is told ("Mac" on a Mac, else "PC"). Read when a message is made, not when this
  // file loads, because platform.js may set it after (and a page without platform.js says PC, as ever).
  const host = () => { const P = window.Platform; return P && typeof P.host === "function" ? P.host() : "PC"; };
  const say = (s) => (host() === "PC" ? s : s.replace(/\bPC\b/g, host()));
  const ok = () => ({ ok: true });
  // Every refusal goes out through here, so every one of them names the computer the way the person at it knows it.
  const no = (error) => ({ ok: false, error: say(error) });

  // A short signature of a text: 32-bit FNV-1a.
  function hash(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return h >>> 0;
  }

  // What tells whether a message changed: its role, text, thinking, error, marks and steps. The hash of
  // the text is kept with the message and made again only when the text is another one.
  // fresh: the message belongs to the turn that is going on, where its steps may still change; an earlier
  // turn's steps are final, so what was worked out for them stays (finding a call's result is not free).
  function sigOf(m, fresh) {
    if (!m || typeof m !== "object" || m.role === "tool") return "";
    const c = str(m.content);
    const r = str(m.reasoning);
    let st = stamps.get(m);
    if (!st || st.c !== c || st.r !== r) { st = { c, r, h: hash(c) + ":" + hash(r), steps: undefined }; stamps.set(m, st); }
    let steps = "";
    if (Array.isArray(m.toolCalls) && m.toolCalls.length && window.FileAccess && window.FileAccess.steps) {
      if (st.steps === undefined || fresh) st.steps = guard(() => window.FileAccess.steps(m).map((x) => x.id + x.state + x.note).join(","), "");
      steps = st.steps;
    }
    const live = typeof generating !== "undefined" && generating && m === streamMsg ? 1 : 0;
    return [m.role, c.length, r.length, st.h, str(m.error).length, str(m.incomplete), m.alt ? 1 : 0, m.ms || 0, live, steps].join("|");
  }

  function fileLabel(f) {
    if (typeof f === "string") return f;
    return guard(() => (typeof fileNameOf === "function" ? fileNameOf(f) : str(f && f.name)), "file");
  }

  function messageView(m, i) {
    const text = str(m.content);
    const v = { i, role: m.role === "user" || m.role === "assistant" || m.role === "summary" ? m.role : "other", text: clip(text, TEXT_MAX) };
    if (text.length > TEXT_MAX) v.cut = text.length - TEXT_MAX;
    const think = str(m.reasoning);
    if (think) v.thinking = clip(think, THINK_MAX);
    if (m.error) v.error = clip(str(m.error), 2000);
    if (m.role === "assistant" && m.model) v.model = clip(guard(() => (typeof modelLabel === "function" ? modelLabel(m.model) : str(m.model)), str(m.model)), 120);
    if (m.alt) v.alt = true;
    if (m.incomplete) v.incomplete = str(m.incomplete);
    if (Array.isArray(m.images) && m.images.length) v.images = m.images.length;
    if (Array.isArray(m.files) && m.files.length) v.files = m.files.slice(0, 10).map((f) => clip(str(fileLabel(f)), 200));
    if (typeof m.ms === "number" && m.ms > 0) v.ms = m.ms;
    if (typeof generating !== "undefined" && generating && m === streamMsg) v.live = true;
    if (m.role === "assistant" && Array.isArray(m.toolCalls) && m.toolCalls.length && window.FileAccess && window.FileAccess.steps) {
      v.steps = guard(() => window.FileAccess.steps(m).slice(0, STEPS_MAX), []);
    }
    return v;
  }

  // The first message index that is sent: older ones are left out when the chat is very long.
  function firstShown(conv) {
    let total = 0;
    let first = conv.messages.length;
    for (let i = conv.messages.length - 1; i >= 0; i--) {
      const m = conv.messages[i];
      if (m && m.role !== "tool") {
        total += Math.min(str(m.content).length, TEXT_MAX) + Math.min(str(m.reasoning).length, THINK_MAX);
        if (Array.isArray(m.toolCalls)) total += Math.min(m.toolCalls.length, STEPS_MAX) * STEP_COST;
      }
      if (total > TOTAL_MAX) break;
      first = i;
    }
    return first;
  }
  function sigsOf(conv) {
    let turn = conv.messages.length - 1;
    while (turn > 0 && !(conv.messages[turn] && conv.messages[turn].role === "user")) turn--;
    return conv.messages.map((m, i) => sigOf(m, i >= turn));
  }

  function chatView(conv, first, from) {
    const messages = [];
    for (let i = Math.max(first, from); i < conv.messages.length; i++) {
      const m = conv.messages[i];
      if (!m || typeof m !== "object" || m.role === "tool") continue;
      messages.push(messageView(m, i));
    }
    return messages;
  }

  function listView() {
    const out = [];
    for (const c of conversations) {
      if (!c || typeof c !== "object") continue;
      out.push({ id: c.id, title: clip(str(c.title) || "New chat", 120), n: Array.isArray(c.messages) ? c.messages.length : 0, at: typeof c.createdAt === "number" ? c.createdAt : 0 });
      if (out.length >= CHATS_MAX) break;
    }
    return out;
  }

  function statusView() {
    return {
      connected: !!(server && model), // what Send needs
      server: server ? guard(() => shortHost(server.baseUrl), "") : "",
      model: model ? guard(() => modelLabel(model), str(model)) : "",
      generating: !!generating,
    };
  }

  function askView() {
    if (!window.FileAccess || typeof window.FileAccess.pendingAsk !== "function") return null;
    return guard(() => window.FileAccess.pendingAsk(), null);
  }

  // ---------- what is published ----------

  function full() {
    const conv = currentConv();
    const view = { kind: "full", rev: ++rev, status: statusView(), chats: listView(), current: conv ? conv.id : null, chat: null, ask: askView() };
    sent = { chat: conv ? conv.id : null, first: 0, sigs: [], list: JSON.stringify(view.chats), status: JSON.stringify(view.status), ask: JSON.stringify(view.ask), title: "" };
    if (conv && Array.isArray(conv.messages)) {
      const first = firstShown(conv);
      view.chat = { id: conv.id, title: clip(str(conv.title), TITLE_MAX), model: clip(str(conv.model), 120), first, total: conv.messages.length, messages: chatView(conv, first, 0) };
      sent.first = first;
      sent.sigs = sigsOf(conv);
      sent.title = clip(str(conv.title), TITLE_MAX);
    }
    return view;
  }

  // Only what differs from what the phones have; null when nothing does.
  function patch() {
    const conv = currentConv();
    const id = conv ? conv.id : null;
    if (!sent || id !== sent.chat) return full();
    const out = { kind: "patch", rev: 0 };
    let any = false;
    const status = JSON.stringify(statusView());
    if (status !== sent.status) { out.status = JSON.parse(status); sent.status = status; any = true; }
    const list = JSON.stringify(listView());
    if (list !== sent.list) { out.chats = JSON.parse(list); sent.list = list; any = true; }
    const ask = askView();
    const askText = JSON.stringify(ask);
    if (askText !== sent.ask) { out.ask = ask; sent.ask = askText; any = true; }
    if (conv && Array.isArray(conv.messages)) {
      const first = firstShown(conv);
      if (first !== sent.first) return full();
      const sigs = sigsOf(conv);
      let from = -1;
      const n = Math.max(sigs.length, sent.sigs.length);
      for (let k = first; k < n; k++) if (sigs[k] !== sent.sigs[k]) { from = k; break; }
      const title = clip(str(conv.title), TITLE_MAX);
      if (from >= 0 || title !== sent.title) {
        out.chat = { id: conv.id, title, total: conv.messages.length };
        if (from >= 0) { out.chat.from = from; out.chat.messages = chatView(conv, first, from); }
        sent.sigs = sigs;
        sent.title = title;
        any = true;
      }
    }
    if (!any) return null;
    out.rev = ++rev;
    return out;
  }

  let needFull = false;
  function flush() {
    timer = null;
    if (!watching) return;
    const view = needFull || !sent ? full() : patch();
    needFull = false;
    if (view) guard(() => api.publish(view));
  }
  // Called wherever what a phone sees may have changed (renderer.js, fileaccess.js): cheap, and only
  // while a phone is connected.
  function changed() {
    // The turn a phone started is over (generating goes off after its last tool round): the limit on what its calls may
    // do ends with it, so that the next turn, typed on the PC, is the PC's own.
    // (changed() is also called while the message is being added, before generating goes on: that is not the end.)
    if (limitSet) { if (generating) limitLive = true; else if (limitLive) dropLimit(); }
    if (!watching || timer) return;
    timer = setTimeout(flush, FLUSH_MS);
  }
  let limitSet = false;
  let limitLive = false; // the turn has been seen running
  function setLimit(perm) {
    // Fail closed: a command with no word of what the device may do is run as a chat-only device's.
    const p = perm && typeof perm === "object" ? perm : {};
    if (window.FileAccess && typeof window.FileAccess.limitTurn === "function") window.FileAccess.limitTurn({ tools: p.tools === true, commands: p.commands === true });
    limitSet = true;
    limitLive = false;
  }
  // Starts a turn for a phone under its limit. The limit ends with the turn: dropped at once if the turn did not start (or the
  // start threw), otherwise marked live, so that the first change that finds generating off again (the turn ending, also by a
  // failure that comes a moment later) drops it.
  function startLimited(perm, start) {
    setLimit(perm);
    try { start(); } catch (e) { dropLimit(); throw e; }
    if (generating) limitLive = true; else dropLimit();
  }
  function dropLimit() {
    limitSet = false;
    limitLive = false;
    if (window.FileAccess && typeof window.FileAccess.limitTurn === "function") window.FileAccess.limitTurn(null);
  }
  function now() {
    if (timer) clearTimeout(timer);
    timer = null;
    needFull = true;
    flush();
  }

  // ---------- what a phone may ask for ----------

  // Something open on the PC that a change of chat, or a new message, would pull the ground from under: a message being
  // edited, a chat being renamed, the Prompt window (its text is saved into the chat it was opened for), Settings.
  // switching: the command changes the open chat.
  function deskBusy(switching) {
    const shown = (el) => !!el && !(el.classList && el.classList.contains("hidden"));
    if (document.querySelector(".edit-box")) return "A message is being edited on the PC. Finish or cancel that there first.";
    if (!switching) return "";
    if (renamingId) return "A chat is being renamed on the PC. Finish that there first.";
    if (shown(promptModal) || shown(document.getElementById("settingsOverlay"))) return "Settings or the Prompt window is open on the PC. Close it there first.";
    return "";
  }
  // The phone says which chat it is looking at; a command meant for that chat is not run on another one.
  function wrongChat(m) {
    if (m.chat === undefined) return false;
    return String(m.chat === null ? "" : m.chat) !== String(currentId === null || currentId === undefined ? "" : currentId);
  }
  const CHAT_CHANGED = "The chat open on the PC is not the one you are looking at. Look at it again, then try again.";

  const handlers = {
    snapshot() { needFull = true; changed(); return ok(); },
    select(m) {
      if (generating) return no("A reply is being written. Wait for it to finish, or press Stop.");
      const busy = deskBusy(true);
      if (busy) return no(busy);
      const conv = conversations.find((c) => c && typeof c === "object" && String(c.id) === String(m.chat));
      if (!conv) return no("That chat is not there any more.");
      currentId = conv.id;
      renderConvList();
      renderConversation();
      return ok();
    },
    new() {
      if (generating) return no("A reply is being written. Wait for it to finish, or press Stop.");
      const busy = deskBusy(true);
      if (busy) return no(busy);
      // newChat() puts the keyboard focus in the message box; whatever the person at the PC was typing in keeps it.
      const was = typeof document !== "undefined" ? document.activeElement : null;
      newChat();
      if (was && was !== document.body && typeof was.focus === "function") guard(() => was.focus());
      return ok();
    },
    send(m) {
      if (generating) return no("A reply is already being written.");
      if (!server || !model) return no("No model is connected on the PC.");
      const text = str(m.text).trim();
      if (!text) return no("There is nothing to send.");
      if (wrongChat(m)) return no(CHAT_CHANGED);
      const busy = deskBusy(false);
      if (busy) return no(busy);
      // The turn runs under what this device may do (the PC's own turns are not limited).
      // The same path the Send button takes, with this text in place of the message box's.
      startLimited(m.perm, () => Promise.resolve(send(text)).catch(() => { if (!generating) dropLimit(); }));
      return ok();
    },
    stop() {
      if (!generating) return no("Nothing is being written.");
      stopReply();
      return ok();
    },
    regenerate(m) {
      if (generating) return no("A reply is being written. Wait for it to finish, or press Stop.");
      const conv = currentConv();
      if (!conv || !conv.messages.length) return no("There is no reply to write again.");
      if (!server || !model) return no("No model is connected on the PC.");
      if (wrongChat(m)) return no(CHAT_CHANGED);
      const busy = deskBusy(false);
      if (busy) return no(busy);
      startLimited(m.perm, regenerate);
      return ok();
    },
    answer(m) {
      if (!window.FileAccess || typeof window.FileAccess.answerAsk !== "function") return no("Tools are not available.");
      // answerAsk speaks in the page's own words ("Answer it on the PC"): the phone is told the name of this computer.
      const r = window.FileAccess.answerAsk(m.callId, m.choice, m.kind);
      return r && r.error ? Object.assign({}, r, { error: say(String(r.error)) }) : r;
    },
  };

  api.onCommand((msg) => {
    if (!msg || typeof msg !== "object") return;
    let r;
    if (typeof msg.by === "number" && Date.now() > msg.by) {
      // The phone was told it did not work (or will be); carrying it out now would be a surprise.
      guard(() => api.reply({ id: msg.id, ok: false, error: "That came too late and was not carried out. Try again." }));
      return;
    }
    try {
      const h = Object.prototype.hasOwnProperty.call(handlers, msg.cmd) ? handlers[msg.cmd] : null;
      r = h ? h(msg) : no("That command is not known.");
    } catch (e) { r = no(String((e && e.message) || e)); }
    guard(() => api.reply({ id: msg.id, ok: !!(r && r.ok), error: r && r.error ? String(r.error) : "" }));
  });

  api.onClients((d) => {
    const n = d && Number.isInteger(d.n) && d.n > 0 ? d.n : 0;
    const more = n > watching;
    watching = n;
    // A new phone: everyone gets the whole view once. Many connections in a burst make one view (a closing page does not).
    if (more) { needFull = true; changed(); }
    else if (n === 0) { if (timer) clearTimeout(timer); timer = null; sent = null; }
  });

  window.Remote = { changed, snapshot: now, watching: () => watching };
  if (typeof api.ready === "function") guard(() => api.ready());
})();
