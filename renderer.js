"use strict";
if (!window.api) {
  document.getElementById("statusText").textContent = "Start the app with: npm start (Electron required)";
  throw new Error("renderer running outside Electron");
}
const $ = (id) => document.getElementById(id);

/* ---------------- state ---------------- */
const LS = { convs: "llmchat.conversations.v1", settings: "llmchat.settings.v1", theme: "llmchat.theme", model: "llmchat.model" };
// Where the chats are kept: files in the app's data folder (store.js, reached through
// api.storage) with daily backups, not localStorage, which has a fixed size and no copies.
// disk is null where there is no api.storage (a plain page, the tests) or the folder cannot
// be used; the chats are then kept in localStorage as before. The first start after the
// upgrade finds no file and moves the chats from localStorage over; what is left there is not
// removed, so an older version of the app still finds its chats.
const disk = (() => {
  try {
    const d = window.api.storage ? window.api.storage.load() : null;
    return d && !d.error ? d : null;
  } catch (e) { return null; }
})();
let conversations = [];
let migrating = false;
if (disk && disk.conversations !== null) {
  try { const l = JSON.parse(disk.conversations); if (Array.isArray(l)) conversations = l; } catch (e) {}
} else {
  try { conversations = JSON.parse(localStorage.getItem(LS.convs)) || []; } catch (e) {}
  migrating = !!disk && conversations.length > 0;
}
let currentId = null;
let settings = { serverUrl: "", system: "You are a helpful assistant.", temperature: 0.7, contextLength: 0, autoSummary: true };
let storedSettings = {};
try { storedSettings = JSON.parse(localStorage.getItem(LS.settings)) || {}; } catch (e) {}
Object.assign(settings, storedSettings);
// 1.2.3 reads "compress", and with it on it deletes messages from long chats. The switch has
// another name here and "compress" is kept off, so that a 1.2.3 copy started later on the same
// profile does not do that. Someone who switched it off in 1.2.3 stays switched off.
if (storedSettings.compress === false && !("autoSummary" in storedSettings)) settings.autoSummary = false;
settings.compress = false;
let models = [];
let model = localStorage.getItem(LS.model) || "";
let server = null;
let generating = false;
let streamId = null;
let streamMsg = null;
let stoppedStreamId = null; // FILE-ACCESS: the stream the user pressed Stop on (see onDone)
let requestOpts;            // CONTEXT: how the last request was made, to make it again (askAgain)
let renderQueued = false;
let searchQuery = "";
let renamingId = null;

let saveTimer = null;
function writeConvs() {
  saveTimer = null;
  if (!disk) {
    try { localStorage.setItem(LS.convs, JSON.stringify(conversations)); }
    catch (e) { toast("Storage is full - remove some attached images or old chats"); }
    return;
  }
  window.api.storage.save("conversations", JSON.stringify(conversations)).then(
    (r) => { if (!r || !r.ok) toast("Could not save the chats: " + ((r && r.error) || "no answer")); },
    () => toast("Could not save the chats")
  );
}
// Changes made close together (a reply being written, a rename) are written once, within 0.4 s.
const saveConvs = () => {
  if (!disk) { writeConvs(); return; }
  if (saveTimer === null) saveTimer = setTimeout(writeConvs, 400);
};
// The window is closing or reloading: what has not been written yet is written now, and waited for.
function flushConvs() {
  if (saveTimer === null || !disk) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  try { window.api.storage.saveSync("conversations", JSON.stringify(conversations)); } catch (e) { /* nothing more to do */ }
}
if (typeof window.addEventListener === "function") window.addEventListener("beforeunload", flushConvs);
if (migrating) writeConvs();
if (disk && disk.notice) setTimeout(() => toast(disk.notice), 800);
const saveSettings = () => localStorage.setItem(LS.settings, JSON.stringify(settings));
// Written at once, not first when Settings is closed (see above). Full storage must not stop
// the app from starting.
if (storedSettings.compress !== false) { try { saveSettings(); } catch (e) {} }

/* ---------------- theme ---------------- */
function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem(LS.theme, theme);
  $("themeBtn").textContent = theme === "dark" ? "Dark" : "Light";
}
(function initTheme() {
  const saved = localStorage.getItem(LS.theme);
  if (saved === "dark" || saved === "light") { applyTheme(saved); return; }
  const light = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches;
  applyTheme(light ? "light" : "dark");
})();
$("themeBtn").addEventListener("click", () => {
  applyTheme(document.documentElement.getAttribute("data-theme") === "light" ? "dark" : "light");
});

/* Markdown rendering lives in markdown.js (loaded before this file); it provides renderMarkdown(). */

/* ---------------- rendering helpers ---------------- */
const messagesEl = $("messages");
const emptyStateEl = $("emptyState");
const inputEl = $("input");
const currentConv = () => conversations.find((c) => c.id === currentId) || null;
// CONTEXT: 7 s, 1:05 or 1:02:03.
function clock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return s + " s";
  const two = (n) => String(n).padStart(2, "0");
  const m = Math.floor(s / 60);
  return m < 60 ? m + ":" + two(s % 60) : Math.floor(m / 60) + ":" + two(m % 60) + ":" + two(s % 60);
}
// CONTEXT: a summary marker (contextmeter.js) stands in a request for everything above it.
function lastSummary(messages, upTo) {
  for (let j = upTo - 1; j >= 0; j--) if (messages[j].role === "summary") return j;
  return -1;
}
const SUMMARY_INTRO = "Summary of the earlier part of this conversation (those messages are not repeated here):";
const isNearBottom = () => messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 90;
function scrollToEnd(force) { if (force || isNearBottom()) messagesEl.scrollTop = messagesEl.scrollHeight; }

function messageEl(msg, isStreaming) {
  const wrap = document.createElement("div");
  wrap.className = "msg " + msg.role + (isStreaming ? " streaming" : "") + (msg.pinned ? " pinned" : "");
  if (msg.role === "user") {
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.textContent = msg.content;
    wrap.appendChild(bubble);
    // PHASE3-IMAGES: thumbnails for attached images; click opens a lightbox.
    if (Array.isArray(msg.images) && msg.images.length) {
      const strip = document.createElement("div");
      strip.className = "msg-images";
      for (const im of msg.images) {
        const img = document.createElement("img");
        img.src = im.url;
        img.alt = im.name || "attached image";
        img.title = im.name || "attached image";
        img.addEventListener("click", () => openImagePreview(im.url));
        strip.appendChild(img);
      }
      wrap.appendChild(strip);
    }
  } else if (msg.role === "tool") {
    // FILE-ACCESS: a tool result is shown in the step of the reply that asked for it.
    wrap.classList.add("hidden");
  } else if (msg.role === "summary") {
    summaryEl(wrap, msg);
  } else {
    const who = document.createElement("div");
    who.className = "who";
    who.textContent = "Assistant";
    // COMPARE: the model's name where two answers to one prompt stand together.
    if (msg.alt) { wrap.classList.add("alt"); who.textContent = "Assistant (" + (msg.model || "another model") + ") - to compare"; }
    else if (msg.model) {
      const c = currentConv();
      const at = c ? c.messages.indexOf(msg) : -1;
      if (at >= 0 && c.messages.slice(at + 1).some((x) => x.alt && x.role === "assistant")) who.textContent = "Assistant (" + msg.model + ")";
    }
    const md = document.createElement("div");
    md.className = "md";
    md.innerHTML = renderMarkdown(msg.content || "");
    wrap.append(who);
    // REASONING: what a thinking model worked out before answering, folded away once it answers.
    if (msg.reasoning) wrap.appendChild(reasoningEl(msg, !!isStreaming && !msg.content));
    wrap.append(md);
    if (msg.error) {
      const err = document.createElement("div");
      err.className = "errbox";
      err.textContent = "Error: " + msg.error;
      wrap.appendChild(err);
    }
    // TOKENS: what the server said about this reply (prefill and decoded tokens).
    if (msg.tokens && (msg.tokens.prompt || msg.tokens.completion)) {
      const meter = document.createElement("div");
      meter.className = "token-meter";
      const p = Number(msg.tokens.prompt) || 0;
      const c = Number(msg.tokens.completion) || 0;
      const total = p + c;
      meter.textContent = p + " prompt + " + c + " generated = " + total.toLocaleString("en-US") + " tokens";
      meter.title = "Prefill: the prompt the server processed before answering (" + p.toLocaleString("en-US") +
        " tokens).\nDecoding: what the model wrote (" + c.toLocaleString("en-US") + " tokens).";
      wrap.appendChild(meter);
    }
    // SPEED: how fast the server prefilled and decoded this reply, and a warning when decoding
    // fell far below what the chat's earlier replies had (speed.js).
    if (msg.speed && window.Speed && window.Speed.describe(msg.speed)) {
      const sp = document.createElement("div");
      sp.className = "token-meter speed-meter";
      sp.textContent = window.Speed.describe(msg.speed);
      wrap.appendChild(sp);
      const conv = currentConv();
      const slow = conv ? window.Speed.slowdown(conv.messages, msg) : null;
      if (slow) {
        const warn = document.createElement("div");
        warn.className = "speed-warn";
        warn.textContent = slow.text;
        wrap.appendChild(warn);
      }
    }
    // FILE-ACCESS: the tools this reply called, with their results.
    if (Array.isArray(msg.toolCalls) && msg.toolCalls.length) {
      wrap.classList.add("has-tools");
      if (!msg.content) wrap.classList.add("tools-only");
      if (window.FileAccess) wrap.appendChild(window.FileAccess.renderSteps(msg));
    }
    // CONTEXT: how long the turn that ended with this reply ran.
    if (msg.ms >= 1000) {
      const took = document.createElement("div");
      took.className = "turn-time";
      took.textContent = "Took " + clock(msg.ms);
      wrap.appendChild(took);
    }
  }
  return wrap;
}

// CONTEXT: the line where a summary starts to stand in for what is above, with the summary
// behind "Show summary" and "Undo" to send the messages themselves again. Only the latest
// summary is sent (it takes in the ones before it), so only its line has Undo.
function summaryEl(wrap, msg) {
  const chat = currentConv();
  const latest = !!chat && chat.messages[lastSummary(chat.messages, chat.messages.length)] === msg;
  const head = document.createElement("div");
  head.className = "summary-head";
  const text = document.createElement("span");
  text.textContent = latest ? "The model gets a summary of the messages above" : "An earlier summary, taken into the one further down";
  const show = document.createElement("button");
  show.type = "button";
  show.textContent = "Show summary";
  const undo = document.createElement("button");
  undo.type = "button";
  undo.textContent = "Undo";
  undo.title = "Send the messages themselves again";
  const body = document.createElement("div");
  body.className = "md summary-body hidden";
  body.innerHTML = renderMarkdown(msg.content || "");
  show.addEventListener("click", () => {
    const hidden = body.classList.toggle("hidden");
    show.textContent = hidden ? "Show summary" : "Hide summary";
  });
  undo.addEventListener("click", () => {
    const conv = currentConv();
    if (!conv || generating) return;
    conv.messages = conv.messages.filter((m) => m !== msg);
    delete conv.usage;
    saveConvs();
    renderConversation();
  });
  head.append(text, show);
  if (latest) head.appendChild(undo);
  wrap.append(head, body);
}

function updateEmptyHint() {
  const hint = $("emptyHint");
  if (!server) hint.textContent = "No local LLM server found. Start Ollama or LM Studio, or open Settings to set the server URL.";
  else if (!models.length) hint.textContent = "Connected to " + server.baseUrl + ", but no models were found. Check that a model is loaded.";
  else hint.textContent = "Connected to " + server.baseUrl + ". Type a message below to start.";
}

// REASONING: the "Thinking" block of a reply. open: shown unfolded (while the model is still
// thinking and has not started to answer).
function reasoningEl(msg, open) {
  const det = document.createElement("details");
  det.className = "reasoning";
  det.open = !!open;
  const sum = document.createElement("summary");
  sum.textContent = "Thinking";
  const body = document.createElement("div");
  body.className = "reasoning-text";
  body.textContent = msg.reasoning || "";
  det.append(sum, body);
  return det;
}

function scheduleStreamRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    const inner = messagesEl.querySelector(".msgs-inner");
    if (!inner || !streamMsg) return;
    const el = inner.lastElementChild;
    const md = el && el.querySelector(".md");
    if (!md) return;
    const near = isNearBottom();
    if (streamMsg.reasoning) {
      let det = el.querySelector(".reasoning");
      if (!det) { det = reasoningEl(streamMsg, !streamMsg.content); md.parentNode.insertBefore(det, md); }
      det.querySelector(".reasoning-text").textContent = streamMsg.reasoning;
      // The answer has begun: fold the thinking away, once.
      if (streamMsg.content && det.open && !det.classList.contains("folded")) { det.open = false; det.classList.add("folded"); }
    }
    md.innerHTML = renderMarkdown(streamMsg.content);
    if (near) scrollToEnd(true);
  });
}

function updateComposer() {
  $("sendBtn").classList.toggle("hidden", generating);
  $("stopBtn").classList.toggle("hidden", !generating);
  $("sendBtn").disabled = !server || !model;
  $("modelSelect").disabled = generating;
  if (window.ContextMeter) window.ContextMeter.update();
}

/* === PART2-FOLLOWS (setup-7 appends below this line) === */

/* PHASE1-PART2 */
function timeAgo(ts) {
  if (!ts) return "";
  const d = new Date(ts), now = new Date();
  if (d.toDateString() === now.toDateString()) return "Today " + d.toTimeString().slice(0, 5);
  if (d.toDateString() === new Date(now.getTime() - 86400000).toDateString()) return "Yesterday";
  return d.toLocaleDateString();
}
function convMatches(conv, q) {
  if (!q) return true;
  if ((conv.title || "").toLowerCase().indexOf(q) !== -1) return true;
  return conv.messages.some((m) => (m.content || "").toLowerCase().indexOf(q) !== -1);
}

function renderConvList() {
  const list = $("convList");
  list.innerHTML = "";
  const q = searchQuery.trim().toLowerCase();
  let shown = 0;
  for (const conv of conversations) {
    if (!convMatches(conv, q)) continue;
    // PROJECTS: the list shows one project at a time, except while searching.
    if (!q && window.Projects && !window.Projects.inView(conv)) continue;
    shown++;
    const item = document.createElement("div");
    item.className = "conv-item" + (conv.id === currentId ? " active" : "");
    if (renamingId === conv.id) {
      const inp = document.createElement("input");
      inp.className = "rename-input";
      inp.value = conv.title || "";
      let done = false;
      const commit = () => {
        if (done) return;
        done = true;
        renamingId = null;
        const v = inp.value.trim();
        if (v) { conv.title = v; saveConvs(); }
        renderConvList();
      };
      inp.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter") commit();
        else if (e.key === "Escape") { done = true; renamingId = null; renderConvList(); }
      });
      inp.addEventListener("blur", commit);
      inp.addEventListener("click", (e) => e.stopPropagation());
      item.appendChild(inp);
      list.appendChild(item);
      setTimeout(() => { inp.focus(); inp.select(); }, 0);
      continue;
    }
    const tw = document.createElement("div");
    tw.className = "conv-main";
    const tt = document.createElement("span");
    tt.className = "conv-title"; // one line, cut with an ellipsis (see styles.css)
    tt.textContent = conv.title || "New chat";
    tw.appendChild(tt);
    const tm = timeAgo(conv.createdAt);
    if (tm) { const s = document.createElement("span"); s.className = "conv-time"; s.textContent = tm; tw.appendChild(s); }
    const del = document.createElement("button");
    del.className = "conv-del";
    del.textContent = "x";
    del.style.cssText = "border:none;background:none;color:inherit;opacity:.5;cursor:pointer;font-size:14px;padding:0 2px;";
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      if (generating) return;
      conversations = conversations.filter((c) => c.id !== conv.id);
      if (currentId === conv.id) currentId = null;
      saveConvs(); renderConvList(); renderConversation();
    });
    // The full title is in the tooltip, since the row may show only part of it.
    item.title = (conv.title || "New chat") + "\nDouble-click to rename";
    item.addEventListener("dblclick", () => { if (!generating) { renamingId = conv.id; renderConvList(); } });
    item.addEventListener("click", () => {
      if (generating || renamingId) return;
      currentId = conv.id;
      renderConvList(); renderConversation(); inputEl.focus();
    });
    item.append(tw, del);
    list.appendChild(item);
  }
  if (!shown) {
    const e2 = document.createElement("div");
    e2.className = "conv-time";
    e2.style.cssText = "padding:12px;text-align:center;";
    e2.textContent = q ? "No chats match." : "No chats yet.";
    list.appendChild(e2);
  }
}

function renderConversation() {
  const conv = currentConv();
  refreshPromptBtn(); // PHASE3-PRESETS: the topbar badge follows the chat's prompt
  const sug = emptyStateEl.querySelector(".suggestions");
  if (!conv || !conv.messages.length) {
    messagesEl.innerHTML = "";
    messagesEl.classList.add("hidden");
    emptyStateEl.classList.remove("hidden");
    updateEmptyHint();
    buildSuggestions();
    updateScrollBtn();
    if (window.ContextMeter) window.ContextMeter.update();
    return;
  }
  emptyStateEl.classList.add("hidden");
  if (sug) sug.remove();
  messagesEl.classList.remove("hidden");
  const inner = document.createElement("div");
  inner.className = "msgs-inner";
  conv.messages.forEach((m, i) => {
    const el = messageEl(m, generating && m === streamMsg);
    if (!generating && m.role !== "summary") attachActions(el, conv, i, m);
    inner.appendChild(el);
  });
  messagesEl.innerHTML = "";
  messagesEl.appendChild(inner);
  if (conv.model && models.indexOf(conv.model) !== -1 && conv.model !== model) {
    model = conv.model;
    $("modelSelect").value = model;
  }
  scrollToEnd(true);
  updateScrollBtn();
  if (window.ContextMeter) window.ContextMeter.update();
  if (window.Projects) window.Projects.paintChatSelect(); // PROJECTS: the top bar shows this chat's project
}

function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
  return Promise.reject(new Error("Clipboard is not available"));
}

// Shows on a Copy button whether the clipboard write worked, then restores its label.
function showCopyResult(btn, writing) {
  const flash = (label) => {
    btn.textContent = label;
    setTimeout(() => { btn.textContent = "Copy"; }, 1200);
  };
  writing.then(() => flash("Copied"), () => flash("Copy failed"));
}

// FILE-ACCESS: tool results are not shown, so the last message shown may not be the last one.
function lastShownIndex(conv) {
  let k = conv.messages.length - 1;
  while (k > 0 && (conv.messages[k].role === "tool" || conv.messages[k].role === "summary" || conv.messages[k].alt)) k--;
  return k;
}

function attachActions(el, conv, i, m) {
  const bar = document.createElement("div");
  bar.className = "msg-actions";
  // FILE-ACCESS: a reply that only called tools has no text to copy.
  if (m.content) {
    const copyBtn = document.createElement("button");
    copyBtn.textContent = "Copy";
    copyBtn.addEventListener("click", () => showCopyResult(copyBtn, copyText(m.content || "")));
    bar.appendChild(copyBtn);
  }
  // PINNED: a pinned message is still sent word for word after the chat above it is summarized.
  if (m.content && !m.alt && (m.role === "user" || m.role === "assistant")) {
    const pin = document.createElement("button");
    const label = () => (m.pinned ? "Unpin" : "Pin");
    pin.textContent = label();
    pin.title = "A pinned message is still sent to the model as it is, after the older messages are summarized";
    pin.addEventListener("click", () => {
      if (m.pinned) delete m.pinned; else m.pinned = true;
      pin.textContent = label();
      el.classList.toggle("pinned", !!m.pinned);
      saveConvs();
      if (window.ContextMeter) window.ContextMeter.update();
    });
    bar.appendChild(pin);
  }
  if (m.role === "user") {
    const eb = document.createElement("button");
    eb.textContent = "Edit";
    eb.addEventListener("click", () => startEdit(el, i));
    bar.appendChild(eb);
  } else if (m.alt) {
    if (window.Compare) window.Compare.addAltButtons(bar, conv, i);
  } else if (i === lastShownIndex(conv)) {
    const rb = document.createElement("button");
    rb.textContent = "Regenerate";
    rb.addEventListener("click", regenerate);
    bar.appendChild(rb);
    if (window.Compare) window.Compare.addCompareButton(bar, conv, i);
  }
  el.appendChild(bar);
}

function startEdit(el, i) {
  const conv = currentConv();
  if (!conv || generating) return;
  const bubble = el.querySelector(".bubble");
  if (!bubble) return;
  const bar = el.querySelector(".msg-actions");
  if (bar) bar.style.display = "none";
  const box = document.createElement("div");
  box.className = "edit-box";
  const ta = document.createElement("textarea");
  ta.value = conv.messages[i].content || "";
  const acts = document.createElement("div");
  acts.className = "edit-actions";
  const saveBtn = document.createElement("button");
  saveBtn.textContent = "Save and resend";
  const cancelBtn = document.createElement("button");
  cancelBtn.textContent = "Cancel";
  acts.append(saveBtn, cancelBtn);
  // KEEP-FILES: the images and Office files of this message stay with it when it is sent again,
  // unless the box is unticked.
  const had = conv.messages[i];
  const keepImages = Array.isArray(had.images) ? had.images : [];
  const keepFiles = Array.isArray(had.files) ? had.files : [];
  let keepBox = null;
  if (keepImages.length || keepFiles.length) {
    const lab = document.createElement("label");
    lab.className = "edit-keep";
    keepBox = document.createElement("input");
    keepBox.type = "checkbox";
    keepBox.checked = true;
    const what = [keepImages.length ? keepImages.length + (keepImages.length === 1 ? " image" : " images") : "",
      keepFiles.length ? keepFiles.length + (keepFiles.length === 1 ? " file" : " files") : ""].filter(Boolean).join(" and ");
    lab.append(keepBox, document.createTextNode(" Keep the " + what + " with this message"));
    box.append(ta, lab, acts);
  } else box.append(ta, acts);
  bubble.replaceWith(box);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  const cancel = () => renderConversation();
  const save = () => {
    const v = ta.value.trim();
    if (!v) return;
    if (!server || !model) { toast("Connect a server first"); renderConversation(); return; }
    const keep = keepBox && !keepBox.checked ? null : { images: keepImages, files: keepFiles };
    conv.messages.length = i;
    delete conv.usage; // CONTEXT: the server's count was of what is gone now
    if (!conv.createdAt) conv.createdAt = Date.now();
    saveConvs();
    send(v, keep);
  };
  saveBtn.addEventListener("click", save);
  cancelBtn.addEventListener("click", cancel);
  ta.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") cancel();
    else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
  });
}

// FILE-ACCESS: opts.keepToolHistory keeps the tool calls and results in a request that offers
// no tools, and opts.finalNote is added as a last user message (the answer that ends a turn
// that used the tools as often as it may).
function buildApiMessages(conv, upTo, withTools, opts) {
  const out = [];
  const keepTools = !!(withTools || (opts && opts.keepToolHistory));
  // PHASE3-PRESETS: a chat's own prompt wins over the global default.
  // PROJECTS: then the prompt of the chat's project, then the default one.
  let sysText = conv && conv.system && conv.system.trim() ? conv.system.trim()
    : (window.Projects && window.Projects.systemFor(conv)) || (settings.system || "").trim();
  // CONTEXT: the latest summary goes with the system prompt, in place of what is above it.
  const mark = conv ? lastSummary(conv.messages, upTo) : -1;
  if (mark >= 0) sysText = [sysText, SUMMARY_INTRO + "\n" + conv.messages[mark].content].filter(Boolean).join("\n\n");
  // FILE-ACCESS: with the tools on, the system prompt also says what they can reach. This
  // stays last: the main process takes it off again by finding it there.
  if (withTools && window.FileAccess) sysText = [sysText, window.FileAccess.systemNote()].filter(Boolean).join("\n\n");
  if (sysText) out.push({ role: "system", content: sysText });
  // PINNED: what the user pinned above the summary is sent as it was written (text only).
  const pinned = [];
  for (let j = 0; j < mark; j++) {
    const p = conv.messages[j];
    if (p.pinned === true && (p.role === "user" || p.role === "assistant") && p.content) pinned.push({ role: p.role, content: p.content });
  }
  // Some servers need the first message after the system prompt to be the user's.
  if (pinned.length && pinned[0].role === "assistant") pinned.unshift({ role: "user", content: "(Earlier in this conversation, kept word for word:)" });
  out.push(...pinned);
  for (let j = mark + 1; j < upTo; j++) {
    const m = conv.messages[j];
    if (m.role === "system") continue;
    // COMPARE: another model's answer to the same prompt is shown in the chat, never sent.
    if (m.alt) continue;
    // FILE-ACCESS: tool calls and their results, in the server's format (or left out).
    if (m.role === "tool" || (Array.isArray(m.toolCalls) && m.toolCalls.length)) {
      const x = window.FileAccess ? window.FileAccess.serializeMessage(conv.messages, j, upTo, keepTools, server && server.backend) : null;
      if (x) out.push(x);
      continue;
    }
    if (m.role === "assistant" && !m.content) continue;
    // ATTACHED-FILES: an Office file joined to this message is not sent with it (no backend
    // takes a .docx); its path goes in the text, so the model reads it with its tools.
    const fileNote = (Array.isArray(m.files) && m.files.length)
      ? m.files.map((f) => "Attached file: " + f.path + " (" + f.name + ") - read it with the file tools (read_docx, read_xlsx or read_pptx).").join("\n")
      : "";
    const text = [m.content, fileNote].filter(Boolean).join("\n\n");
    // PHASE3-IMAGES: serialize attachments per backend format.
    if (Array.isArray(m.images) && m.images.length) {
      if (server && server.backend === "ollama") {
        out.push({ role: m.role, content: text, images: m.images.map((im) => String(im.url).split(",")[1] || "") });
      } else {
        const parts = [];
        if (text) parts.push({ type: "text", text });
        for (const im of m.images) parts.push({ type: "image_url", image_url: { url: im.url } });
        out.push({ role: m.role, content: parts });
      }
    } else {
      out.push({ role: m.role, content: text });
    }
  }
  if (opts && typeof opts.finalNote === "string" && opts.finalNote) out.push({ role: "user", content: opts.finalNote });
  return joinSameSide(out);
}

// A reply stopped before any text is left out above, which puts two user messages in a row.
// Some chat templates refuse a conversation whose turns do not alternate, so two messages in a
// row from the same side are sent as one. Messages that carry tool calls or results are never
// joined.
function joinSameSide(list) {
  const out = [];
  for (const m of list) {
    const prev = out[out.length - 1];
    const plain = (x) => (x.role === "user" || x.role === "assistant") && !x.tool_calls && !x.tool_call_id;
    if (prev && prev.role === m.role && plain(prev) && plain(m)) out[out.length - 1] = joinTwoMessages(prev, m);
    else out.push(m);
  }
  return out;
}

function joinTwoMessages(a, b) {
  const joined = { role: a.role };
  if (typeof a.content === "string" && typeof b.content === "string") {
    joined.content = [a.content, b.content].filter(Boolean).join("\n\n");
  } else {
    // OpenAI-style parts (text and images): a plain string becomes a text part.
    const parts = (x) => (Array.isArray(x.content) ? x.content : x.content ? [{ type: "text", text: String(x.content) }] : []);
    joined.content = parts(a).concat(parts(b));
  }
  // Ollama keeps a message's images beside its text.
  if (Array.isArray(a.images) || Array.isArray(b.images)) joined.images = (a.images || []).concat(b.images || []);
  return joined;
}

async function startGeneration(conv, opts) {
  generating = true;
  requestOpts = opts;
  // CONTEXT: past most of the window, the older messages are summarized first (Stop ends the
  // turn there).
  const compressing = window.ContextMeter && window.ContextMeter.beforeRequest(conv);
  if (compressing) {
    streamMsg = null;
    streamId = null;
    updateComposer();
    renderConversation();
    if (!(await compressing)) { finishStream(); return; }
  }
  // The chat's own model, unless the connected server does not offer it (another server, or
  // the model was removed): then the one shown in the picker.
  // COMPARE: opts.compare = { upTo, model } asks another model the prompt that ends at upTo; its
  // answer is kept next to the first one and is not part of what later requests carry.
  const cmp = opts && opts.compare ? opts.compare : null;
  const useModel = cmp && cmp.model ? cmp.model : conv.model && models.indexOf(conv.model) !== -1 ? conv.model : model;
  streamMsg = { role: "assistant", content: "", model: useModel };
  if (cmp) streamMsg.alt = true;
  conv.messages.push(streamMsg);
  streamId = "gen-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
  // FILE-ACCESS: the tools are offered when any are on (opts.noTools: not this time;
  // opts.keepToolHistory and opts.finalNote: see buildApiMessages).
  const useTools = !!(window.FileAccess && window.FileAccess.toolsOn(opts));
  const keepToolHistory = !!(opts && opts.keepToolHistory);
  const apiMessages = buildApiMessages(conv, cmp ? cmp.upTo : conv.messages.length - 1, useTools, opts);
  if (window.ContextMeter) window.ContextMeter.requestSent(streamId, apiMessages);
  updateComposer();
  renderConversation();
  scrollToEnd(true);
  try {
    await window.api.startChat({
      id: streamId,
      baseUrl: server.baseUrl,
      backend: server.backend,
      model: useModel,
      messages: apiMessages,
      temperature: Number(settings.temperature),
      // SAMPLING: this model's own top-p, top-k, min-p, presence penalty and thinking choice
      // (nothing is sent for a setting left empty).
      sampling: window.Sampling ? window.Sampling.forModel(useModel).sampling : undefined,
      thinking: window.Sampling ? window.Sampling.forModel(useModel).thinking : undefined,
      // PHASE3-CTX: 0 means "use the server's default context window".
      contextLength: Number(settings.contextLength) || 0,
      useTools,
      keepToolHistory,
    });
  } catch (e) {
    streamMsg.error = String((e && e.message) || e);
    finishStream();
  }
}

// keep: images and files an edited message had (startEdit), sent again with its new text.
async function send(textOverride, keep) {
  if (generating) return;
  const isOverride = typeof textOverride === "string";
  const text = (isOverride ? textOverride : inputEl.value).trim();
  if (!text && !hasAttachments()) return;
  if (!server || !model) { openSettings(); return; }
  let conv = currentConv();
  if (!conv) {
    conv = { id: Date.now(), title: (text || "Image chat").slice(0, 48), messages: [], model: model, createdAt: Date.now() };
    if (window.Projects) Object.assign(conv, window.Projects.newChatFields()); // PROJECTS: a new chat joins the project being shown
    conversations.unshift(conv);
    currentId = conv.id;
  }
  if (!conv.createdAt) conv.createdAt = Date.now();
  const pending = isOverride ? [] : takeAttachments();
  const pendingImages = isOverride ? ((keep && keep.images) || []).slice() : pending.filter((a) => !a.file);
  const pendingFiles = isOverride ? ((keep && keep.files) || []).slice() : pending.filter((a) => a.file);
  const msg = { role: "user", content: text };
  if (pendingImages.length) msg.images = pendingImages;
  if (pendingFiles.length) msg.files = pendingFiles;
  conv.messages.push(msg);
  window.chatActivityAt = Date.now(); // for the idle unload (launchers-ui.js)
  saveConvs();
  if (!isOverride) { inputEl.value = ""; autoGrow(); renderAttachChips(); }
  renderConvList();
  startGeneration(conv);
}

function regenerate() {
  if (generating) return;
  const conv = currentConv();
  if (!conv || !conv.messages.length) return;
  if (!server || !model) { openSettings(); return; }
  const last = conv.messages[conv.messages.length - 1];
  if (last.role !== "user") {
    // FILE-ACCESS: the whole last reply goes, tool steps included, back to the user's message.
    let k = conv.messages.length;
    while (k > 0 && conv.messages[k - 1].role !== "user") k--;
    if (k === 0) return;
    conv.messages.length = k;
    delete conv.usage;
    saveConvs();
  }
  startGeneration(conv);
}

function finishStream() {
  const ms = window.ContextMeter ? window.ContextMeter.turnMs() : 0;
  generating = false;
  const conv = currentConv();
  if (conv && streamMsg && !streamMsg.content && !streamMsg.error && !streamMsg.reasoning) {
    conv.messages = conv.messages.filter((m) => m !== streamMsg);
  }
  // CONTEXT: the running time goes under the turn's last reply.
  if (conv && ms >= 1000) {
    for (let k = conv.messages.length - 1; k >= 0 && conv.messages[k].role !== "user"; k--) {
      if (conv.messages[k].role === "assistant") { conv.messages[k].ms = ms; break; }
    }
  }
  streamMsg = null;
  streamId = null;
  window.chatActivityAt = Date.now(); // for the idle unload (launchers-ui.js)
  updateComposer();
  saveConvs();
  renderConvList();
  renderConversation();
}

// CONTEXT: the events of a summary being written belong to contextmeter.js.
const summaryEvent = (type, d) => !!(window.ContextMeter && window.ContextMeter.streamEvent(type, d));
window.api.onToken((d) => {
  if (summaryEvent("token", d)) return;
  if (!generating || d.id !== streamId || !streamMsg) return;
  if (d.kind === "reasoning") streamMsg.reasoning = (streamMsg.reasoning || "") + d.text;
  else streamMsg.content += d.text;
  scheduleStreamRender();
});
window.api.onError((d) => {
  if (summaryEvent("error", d)) return;
  if (!generating || d.id !== streamId || !streamMsg) return;
  // CONTEXT: refused as longer than the window: the older messages are summarized and the
  // request is made again. Not for a reply the user pressed Stop on (its refusal was already
  // on its way), nor one that had begun to answer.
  const retryable = d.id !== stoppedStreamId && !streamMsg.content && window.ContextMeter;
  const over = retryable ? window.ContextMeter.refused(currentConv(), d) : null;
  if (over && over.retry) { askAgain(over.retry, d.error); return; }
  streamMsg.error = over && over.hint ? d.error + " " + over.hint : d.error;
  finishStream();
  // CONTEXT: the server may be back with another window (restarted with a smaller one).
  if (window.ContextMeter) window.ContextMeter.refreshWindow();
});

// CONTEXT: the refused reply is taken out while the summary is written. Then the request is
// made again, or, if there is no summary, the refusal is shown where it was.
async function askAgain(retry, error) {
  const conv = currentConv();
  const reply = streamMsg;
  conv.messages.splice(conv.messages.indexOf(reply), 1);
  streamMsg = null;
  streamId = null;
  updateComposer();
  renderConversation();
  const result = await retry;
  if (result === "done") { startGeneration(conv, requestOpts); return; }
  if (result !== "stopped") { reply.error = error; conv.messages.push(reply); }
  finishStream();
}
window.api.onDone((d) => {
  if (summaryEvent("done", d)) return;
  if (!generating || d.id !== streamId) return;
  if (window.ContextMeter) window.ContextMeter.replyEnded(currentConv(), d);
  // TOKENS: the server's counts for this reply (undefined when it did not say).
  if (d.usage && streamMsg) {
    streamMsg.tokens = { prompt: Number(d.usage.prompt) || 0, completion: Number(d.usage.completion) || 0 };
  }
  // SPEED: the server's figures for this reply, with the model that made it.
  if (d.speed && streamMsg && typeof d.speed === "object") {
    streamMsg.speed = Object.assign({}, d.speed, { model: streamMsg.model || model });
  }
  // FILE-ACCESS: a reply that calls tools does not end the turn, unless the user pressed Stop
  // on it: the reply can end in the main process before Stop gets there, and then its calls
  // come anyway. They are not run; the turn ends as if Stop had cut the reply.
  if (d.id !== stoppedStreamId && Array.isArray(d.toolCalls) && d.toolCalls.length && streamMsg && window.FileAccess) {
    window.FileAccess.continueWithTools(d.toolCalls);
    return;
  }
  finishStream();
  // PHASE3-NOTIFY: ping when the reply finished while the window was away.
  if (!document.hasFocus()) notifyDone();
});

$("sendBtn").addEventListener("click", () => send());
// FILE-ACCESS: while tools run there is no stream; Stop and Esc end the tool steps. With
// neither a stream nor tool steps, nothing can end the turn any more, so Stop ends it here.
function stopReply() {
  if (!generating) return;
  if (window.ContextMeter && window.ContextMeter.stop()) return;
  if (window.FileAccess && window.FileAccess.stop()) return;
  if (streamId) {
    stoppedStreamId = streamId;
    window.api.stopChat(streamId);
  } else finishStream();
}
$("stopBtn").addEventListener("click", stopReply);
inputEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
});
// Esc closes the dialog or overlay that is open (the image viewer, the Prompt dialog,
// Settings) and does nothing else; only with none open does it stop the reply. Fields that
// use Esc themselves (editing a message, renaming a chat, the search box) keep the key, and
// so does a keyboard that is composing text (an IME).
function closeOverlay() {
  if (window.closeProjectDialog && window.closeProjectDialog()) return true;
  if (window.ContextMeter && window.ContextMeter.closePanel()) return true;
  const viewers = document.querySelectorAll(".img-overlay");
  if (viewers.length) { viewers[viewers.length - 1].remove(); return true; }
  if (promptModal && !promptModal.classList.contains("hidden")) { closePromptModal(); return true; }
  if (!$("settingsOverlay").classList.contains("hidden")) { closeSettings(); return true; }
  return false;
}
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
  if (closeOverlay()) return;
  stopReply();
});
function autoGrow() {
  inputEl.style.height = "auto";
  inputEl.style.height = Math.min(inputEl.scrollHeight, 200) + "px";
}
inputEl.addEventListener("input", autoGrow);

function newChat() {
  if (generating) return;
  currentId = null;
  renamingId = null;
  renderConvList();
  renderConversation();
  inputEl.focus();
}
$("newChatBtn").addEventListener("click", newChat);

function setStatus(kind, text) {
  $("statusDot").className = "dot " + kind;
  $("statusText").textContent = text;
}
function shortHost(url) { try { return new URL(url).host; } catch (e) { return url; } }
function fillModelSelect() {
  const sel = $("modelSelect");
  sel.innerHTML = "";
  for (const m of models) {
    const o = document.createElement("option");
    o.value = m;
    o.textContent = m;
    sel.appendChild(o);
  }
  const conv = currentConv();
  if (conv && conv.model && models.indexOf(conv.model) !== -1) model = conv.model;
  if (model) sel.value = model;
  $("serverLabel").textContent = server ? server.baseUrl + "  |  " + server.backend : "";
}
function setServer(found) {
  server = found;
  models = found.models || [];
  if (!models.includes(model)) model = models[0] || "";
  fillModelSelect();
  setStatus("ok", shortHost(found.baseUrl));
  updateEmptyHint();
  if (window.ContextMeter) window.ContextMeter.serverChanged(); // asks for its window again
  updateComposer();
}
// The server went away (its model was unloaded from here): nothing is connected until one is loaded.
function clearServer() {
  server = null;
  models = [];
  fillModelSelect();
  setStatus("bad", "No server");
  updateEmptyHint();
  if (window.ContextMeter) window.ContextMeter.serverChanged();
  updateComposer();
}
$("modelSelect").addEventListener("change", () => {
  model = $("modelSelect").value;
  localStorage.setItem(LS.model, model);
  const conv = currentConv();
  if (conv) { conv.model = model; saveConvs(); }
  if (window.ContextMeter) window.ContextMeter.update();
});

function openSettings() {
  $("setServerUrl").value = settings.serverUrl || (server ? server.baseUrl : "");
  $("setSystem").value = settings.system || "";
  $("setTemp").value = String(settings.temperature);
  $("tempVal").textContent = String(settings.temperature);
  $("setCtx").value = String(settings.contextLength || 0);
  $("setCompress").checked = settings.autoSummary !== false;
  $("settingsOverlay").classList.remove("hidden");
  if (window.refreshUpdates) window.refreshUpdates(); // Settings > Updates (updates-ui.js)
  if (window.refreshData) window.refreshData();       // Settings > Your chats (data-ui.js)
  if (window.refreshSampling) window.refreshSampling(); // Settings > this model's sampling (sampling-ui.js)
}
// The dialog's fields are stored when it closes, and before "Restart and update" in it.
function storeSettings() {
  settings.system = $("setSystem").value;
  settings.temperature = parseFloat($("setTemp").value);
  const ctxN = parseInt($("setCtx").value, 10);
  settings.contextLength = Number.isFinite(ctxN) && ctxN > 0 ? Math.min(ctxN, 400000) : 0;
  settings.autoSummary = $("setCompress").checked;
  settings.serverUrl = $("setServerUrl").value.trim();
  saveSettings();
}
function closeSettings() {
  storeSettings();
  $("settingsOverlay").classList.add("hidden");
  // A failed Connect/Auto-detect leaves its message in the status line. If a server is
  // still connected, go back to showing that once the dialog is closed.
  if (server) setStatus("ok", shortHost(server.baseUrl));
  if (window.ContextMeter) window.ContextMeter.update();
}
// Adopt a server found from the settings dialog. The URL field is updated first so that
// closeSettings() stores the address actually in use (normalised by the main process).
function useServerFromSettings(found) {
  $("setServerUrl").value = found.baseUrl;
  setServer(found);
  closeSettings();
}
$("settingsBtn").addEventListener("click", openSettings);
$("emptySettingsBtn").addEventListener("click", openSettings);
$("settingsDone").addEventListener("click", closeSettings);
$("settingsOverlay").addEventListener("click", (e) => { if (e.target === $("settingsOverlay")) closeSettings(); });
$("setTemp").addEventListener("input", () => { $("tempVal").textContent = $("setTemp").value; });
$("detectBtn").addEventListener("click", async () => {
  setStatus("wait", "Scanning...");
  const found = await window.api.detect("");
  if (found) useServerFromSettings(found); else setStatus("bad", "No server found");
});
$("connectBtn").addEventListener("click", async () => {
  const url = $("setServerUrl").value.trim();
  if (!url) return;
  setStatus("wait", "Connecting...");
  // Probe this URL only. Falling back to the default ports here would report success
  // while connected to a different server from the one that was asked for.
  const found = await window.api.probe(url);
  if (found) useServerFromSettings(found); else setStatus("bad", "Could not connect to " + url);
});

messagesEl.addEventListener("click", (e) => {
  const btn = e.target.closest(".copybtn");
  if (!btn) return;
  const block = btn.closest(".codeblock");
  const pre = block && block.querySelector("pre");
  if (!pre) return;
  showCopyResult(btn, copyText(pre.innerText));
});

let toastTimer = null;
function toast(msg) {
  let t = document.querySelector(".toast");
  if (!t) { t = document.createElement("div"); t.className = "toast"; document.body.appendChild(t); }
  t.textContent = msg;
  t.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 2200);
}

function convToMarkdown(conv) {
  const lines = ["# " + (conv.title || "Chat"), "", "*Exported from Local LLM Chat - " + new Date().toLocaleString() + "*", ""];
  let prevRole = "";
  for (const m of conv.messages) {
    // FILE-ACCESS: tool results are summed up under the reply that asked for them, and the
    // replies of one turn (split by tool calls) share one heading, as in the chat.
    if (m.role === "tool") continue;
    if (m.role === "summary") {
      lines.push("*(From here on, the model got a summary of the messages above.)*", "");
      prevRole = "";
      continue;
    }
    const calls = Array.isArray(m.toolCalls) && m.toolCalls.length ? m.toolCalls : null;
    if (!(m.role === "assistant" && prevRole === "assistant")) lines.push("## " + (m.role === "user" ? "You" : "Assistant"), "");
    prevRole = m.role;
    if (m.content || !calls) lines.push(m.content && m.content.length ? m.content : "*(empty)*", "");
    if (calls && window.FileAccess) lines.push(...window.FileAccess.exportLines(m, conv), "");
    if (Array.isArray(m.images) && m.images.length) lines.push("*(images attached: " + m.images.length + ")*", "");
    // ATTACHED-FILES: an Office file joined to the message, by its path.
    if (Array.isArray(m.files) && m.files.length) {
      for (const f of m.files) lines.push("*(attached file: " + (f.name || f.path) + " - " + f.path + ")*", "");
    }
  }
  return lines.join("\n");
}
async function exportCurrentChat() {
  const conv = currentConv();
  if (!conv || !conv.messages.length) { toast("Nothing to export"); return; }
  const name = (conv.title || "chat").replace(/[\\/:*?"<>|]/g, "").slice(0, 60) + ".md";
  const res = await window.api.exportChat({ defaultName: name, content: convToMarkdown(conv) });
  if (res && res.saved) toast("Exported to " + res.path);
  else if (res && res.error) toast("Export failed: " + res.error);
}

const SUGGESTIONS = [
  "Explain a concept in simple terms",
  "Write and explain a code snippet",
  "Help me draft a short email",
  "Brainstorm ideas for a weekend project",
];
function buildSuggestions() {
  if (emptyStateEl.querySelector(".suggestions")) return;
  const wrap = document.createElement("div");
  wrap.className = "suggestions";
  for (const s of SUGGESTIONS) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "suggestion-card";
    card.textContent = s;
    card.addEventListener("click", () => { inputEl.value = s; inputEl.focus(); autoGrow(); });
    wrap.appendChild(card);
  }
  emptyStateEl.appendChild(wrap);
}

let scrollBtn = null;
function updateScrollBtn() {
  if (!scrollBtn) return;
  const conv = currentConv();
  const show = !!(conv && conv.messages.length && !isNearBottom());
  scrollBtn.classList.toggle("hidden", !show);
}
function setupScrollBtn() {
  scrollBtn = document.createElement("button");
  scrollBtn.className = "scroll-bottom hidden";
  scrollBtn.addEventListener("click", () => scrollToEnd(true));
  document.body.appendChild(scrollBtn);
  messagesEl.addEventListener("scroll", updateScrollBtn);
}

function focusSearch() {
  const sb = document.querySelector(".searchbox");
  if (sb) { sb.focus(); sb.select(); }
}
function setupSearchBox() {
  const sb = document.createElement("input");
  sb.className = "searchbox";
  sb.placeholder = "Search chats (Ctrl+K)";
  sb.addEventListener("input", () => { searchQuery = sb.value; renderConvList(); });
  sb.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") { sb.value = ""; searchQuery = ""; renderConvList(); sb.blur(); }
  });
  const convList = $("convList");
  convList.parentNode.insertBefore(sb, convList);
}
window.api.onUI((d) => {
  if (!d) return;
  if (d.cmd === "newChat") newChat();
  else if (d.cmd === "export") exportCurrentChat();
  else if (d.cmd === "search") focusSearch();
});
document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey)) return;
  const k = (e.key || "").toLowerCase();
  if (k === "k") { e.preventDefault(); focusSearch(); }
  else if (k === "n") { e.preventDefault(); newChat(); }
  else if (k === "e") { e.preventDefault(); exportCurrentChat(); }
});

async function boot() {
  renderConvList();
  renderConversation();
  autoGrow();
  updateComposer();
  setStatus("wait", "Looking for a local server...");
  // The server chosen in Settings first, then the default local ports.
  const found = await window.api.detect(settings.serverUrl || "");
  if (found) setServer(found);
  else setStatus("bad", "No server found");
}
setupSearchBox();
setupScrollBtn();
boot();

/* PHASE2-HIGHLIGHT */
// Applies the tokenizer to every code block the markdown renderer produced.
// A MutationObserver means no existing function is edited; work is batched
// while a reply is still streaming (generating) and applied at once when idle.
(function () {
  const DEBOUNCE_MS = 120;
  let pending = [];
  let timer = null;

  function flush() {
    timer = null;
    const list = pending;
    pending = [];
    for (const el of list) {
      if (!el.isConnected || el.getAttribute("data-hl")) continue;
      const code = el.querySelector("pre code") || el.querySelector("pre");
      const label = el.querySelector(".codebar span");
      if (!code || typeof Highlight === "undefined" || !Highlight.highlight) continue;
      el.setAttribute("data-hl", "1");
      try {
        code.innerHTML = Highlight.highlight(code.textContent, label ? label.textContent : "");
      } catch (e) { /* a tokeniser bug must never eat the message */ }
    }
  }

  function schedule(el) {
    if (pending.indexOf(el) === -1) pending.push(el);
    if (timer) return;
    const streaming = typeof generating !== "undefined" && generating;
    if (streaming) timer = setTimeout(flush, DEBOUNCE_MS);
    else flush();
  }

  const observer = new MutationObserver((records) => {
    for (const rec of records) {
      for (const node of rec.addedNodes) {
        if (!node || node.nodeType !== 1) continue;
        if (node.classList && node.classList.contains("codeblock") && !node.getAttribute("data-hl")) schedule(node);
        const inner = node.querySelectorAll ? node.querySelectorAll(".codeblock:not([data-hl])") : [];
        for (const el of inner) schedule(el);
      }
    }
  });

  function start() {
    const root = document.getElementById("messages");
    if (root) observer.observe(root, { childList: true, subtree: true });
    document.querySelectorAll(".codeblock:not([data-hl])").forEach(schedule);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
/* PHASE2-ARTIFACTS */
// Side panel for code blocks. An "Open" button is injected into every codebar
// as blocks appear; the panel shows the code highlighted, offers Copy and
// Save As... (reusing the tested export:chat IPC), and for HTML/SVG artifacts
// a static live preview in a sandboxed iframe. Scripts never run there:
// sandbox="" plus the app CSP keeping script-src 'self'.
(function () {
  const EXT = {
    js: "js", javascript: "js", node: "js", jsx: "jsx", ts: "ts", typescript: "ts", tsx: "tsx",
    py: "py", python: "py", python3: "py", py3: "py",
    json: "json", jsonc: "json", json5: "json",
    sh: "sh", bash: "sh", shell: "sh", zsh: "sh", console: "sh",
    html: "html", htm: "html", xml: "xml", svg: "svg",
    css: "css", scss: "css", less: "css", sql: "sql", md: "md", markdown: "md",
  };

  let panel = null;
  let codeEl = null;
  let frameEl = null;
  let titleEl = null;
  let metaEl = null;
  let previewBtn = null;
  let current = null;

  function langOf(label) {
    return String(label == null ? "" : label).toLowerCase().trim();
  }

  function build() {
    panel = document.createElement("aside");
    panel.id = "artifactPanel";
    panel.className = "artifact-panel hidden";
    panel.innerHTML =
      '<div class="artifact-head">' +
      '<span class="artifact-title"></span>' +
      '<span class="artifact-meta"></span>' +
      '<span class="artifact-space"></span>' +
      '<button type="button" class="artifact-btn" data-act="preview" hidden>Preview</button>' +
      '<button type="button" class="artifact-btn" data-act="copy">Copy</button>' +
      '<button type="button" class="artifact-btn" data-act="save">Save As...</button>' +
      '<button type="button" class="artifact-btn" data-act="close" title="Close">x</button>' +
      "</div>" +
      '<div class="artifact-body">' +
      '<pre class="artifact-pre"><code></code></pre>' +
      '<iframe class="artifact-frame" sandbox="" hidden></iframe>' +
      "</div>";
    document.body.appendChild(panel);
    codeEl = panel.querySelector(".artifact-pre code");
    frameEl = panel.querySelector(".artifact-frame");
    titleEl = panel.querySelector(".artifact-title");
    metaEl = panel.querySelector(".artifact-meta");
    previewBtn = panel.querySelector('[data-act="preview"]');
    panel.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-act]");
      if (!btn || !current) return;
      const act = btn.getAttribute("data-act");
      if (act === "close") closePanel();
      else if (act === "copy") showCopyResult(btn, copyText(current.content));
      else if (act === "save") saveArtifact(btn);
      else if (act === "preview") setMode(frameEl.hidden);
    });
  }

  function saveArtifact(btn) {
    const label = btn.textContent;
    const name = "snippet." + (EXT[current.lang] || "txt");
    const restore = (text) => {
      btn.textContent = text;
      setTimeout(() => { btn.textContent = label; }, 1400);
    };
    window.api.exportChat({ defaultName: name, content: current.content })
      .then((res) => restore(res && res.saved ? "Saved" : "Failed"))
      .catch(() => restore("Failed"));
  }

  function setMode(preview) {
    if (!current) return;
    if (preview) {
      frameEl.srcdoc = current.content;
      frameEl.hidden = false;
    } else {
      frameEl.srcdoc = "";
      frameEl.hidden = true;
    }
    codeEl.parentElement.hidden = preview;
    previewBtn.textContent = preview ? "Source" : "Preview";
  }

  function openPanel(artifact) {
    if (!panel) build();
    current = artifact;
    const lang = artifact.lang;
    titleEl.textContent = lang || "code";
    const lines = artifact.content.split("\n").length;
    metaEl.textContent = lines + (lines === 1 ? " line, " : " lines, ") + artifact.content.length + " chars";
    previewBtn.hidden = !(lang === "html" || lang === "svg");
    setMode(false);
    if (typeof Highlight !== "undefined" && Highlight.highlight) {
      try {
        codeEl.innerHTML = Highlight.highlight(artifact.content, lang);
        return;
      } catch (e) { /* fall through to plain text */ }
    }
    codeEl.textContent = artifact.content;
  }

  function closePanel() {
    if (!panel) return;
    setMode(false);
    panel.classList.add("hidden");
    current = null;
  }

  // Inject an "Open" button into every codebar as code blocks appear.
  function injectButtons() {
    const bars = document.querySelectorAll(".codebar:not([data-artbtn])");
    for (const bar of bars) {
      bar.setAttribute("data-artbtn", "1");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "copybtn artifact-openbtn";
      btn.textContent = "Open";
      btn.addEventListener("click", () => {
        const block = bar.closest(".codeblock");
        const code = block && block.querySelector("pre code");
        if (!code) return;
        const label = bar.querySelector("span");
        openPanel({ lang: langOf(label ? label.textContent : ""), content: code.textContent });
      });
    }
  }

  const observer = new MutationObserver(injectButtons);
  function start() {
    const root = document.getElementById("messages");
    if (root) observer.observe(root, { childList: true, subtree: true });
    injectButtons();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();

/* PHASE3-IMAGES */
// Image attachments: "Attach" button, Ctrl+V paste, or drag-drop onto the window.
// Files are downscaled to <=1024 px JPEG before touching localStorage, max 4 per
// message. buildApiMessages (patched above) serializes per backend: Ollama wants
// bare base64 in images[], OpenAI-compatible wants image_url data URIs. A vision
// model is required (llava, qwen2-vl, ...); anything else errors server-side and
// the error surfaces in the chat.
let attachments = [];
const ATT_MAX = 4;
const ATT_DIM = 1024;

function hasAttachments() { return attachments.length > 0; }
function takeAttachments() { const list = attachments; attachments = []; renderAttachChips(); return list; }

function renderAttachChips() {
  const row = document.getElementById("attachRow");
  if (!row) return;
  row.innerHTML = "";
  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i];
    const chip = document.createElement("span");
    chip.className = "attach-chip";
    if (att.file) {
      // An Office file: no thumbnail, just the name and its size.
      const nm = document.createElement("span");
      nm.className = "chip-name";
      const kb = Math.max(1, Math.round((att.size || 0) / 1024));
      nm.textContent = att.name + " (" + kb + " KB)";
      chip.appendChild(nm);
    } else {
      const thumb = document.createElement("img");
      thumb.src = att.url;
      thumb.alt = att.name || "image";
      const nm = document.createElement("span");
      nm.className = "chip-name";
      nm.textContent = att.name || "image";
      chip.append(thumb, nm);
    }
    const x = document.createElement("button");
    x.type = "button";
    x.className = "chip-x";
    x.textContent = "x";
    x.title = "Remove";
    x.addEventListener("click", () => { attachments.splice(i, 1); renderAttachChips(); });
    chip.appendChild(x);
    row.appendChild(chip);
  }
  row.classList.toggle("show", attachments.length > 0);
}

function downscale(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onerror = () => reject(new Error("Could not read " + (file.name || "file")));
    fr.onload = () => {
      const raw = String(fr.result);
      const img = new Image();
      const keep = () => {
        if (raw.length > 2000000) { reject(new Error((file.name || "image") + " is too large to attach")); return; }
        resolve({ url: raw, name: file.name || "image" });
      };
      img.onerror = keep;
      img.onload = () => {
        const w = img.naturalWidth || 0;
        const h = img.naturalHeight || 0;
        if (!w || !h) { keep(); return; }
        const scale = Math.min(1, ATT_DIM / Math.max(w, h));
        const cw = Math.max(1, Math.round(w * scale));
        const ch = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement("canvas");
        canvas.width = cw;
        canvas.height = ch;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, cw, ch);
        ctx.drawImage(img, 0, 0, cw, ch);
        let url = raw;
        try { url = canvas.toDataURL("image/jpeg", 0.85); } catch (e) { url = raw; }
        resolve({ url: url, name: file.name || "image" });
      };
      img.src = raw;
    };
    fr.readAsDataURL(file);
  });
}

// Office files (Word, Excel, PowerPoint) join the attachments as file chips: the main process
// copies each into the app's attachments folder and answers with its path, which goes to the
// model as text (see buildApiMessages) so the read tools can open it.
const OFFICE_RE = /\.(docx|xlsx|pptx|docm|xlsm|pptm)$/i;
const isOfficeFile = (name) => OFFICE_RE.test(String(name || ""));
const isOfficeType = (type) => type === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  || type === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  || type === "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  || type === "application/vnd.ms-word.document.macroEnabled.12"
  || type === "application/vnd.ms-excel.sheet.macroEnabled.12"
  || type === "application/vnd.ms-powerpoint.presentation.macroEnabled.12";
const OFFICE_MAX = 8;
const OFFICE_MAX_BYTES = 200 * 1024 * 1024;

async function importOfficeFile(f) {
  if (f.size > OFFICE_MAX_BYTES) throw new Error((f.name || "file") + " is over 200 MB");
  const name = f.name || "attachment";
  // File.path is gone from Electron's File: the full path comes from webUtils through the
  // preload. A file with no path at all (some pasted items) cannot be copied.
  let path = "";
  try { path = (window.api && window.api.pathForFile) ? String(window.api.pathForFile(f) || "") : ""; } catch (e) { path = ""; }
  if (!path && f.path) path = String(f.path); // older Electron, where File.path still exists
  if (!path) throw new Error("The path of " + name + " is not known; save it to a folder first, then attach it");
  const res = window.api && window.api.importFile ? await window.api.importFile({ path, name }) : null;
  if (!res || !res.ok) throw new Error((res && res.text) || "The file could not be attached");
  return { file: res.path, name: res.name || name, size: f.size };
}

async function addFiles(fileList) {
  const files = Array.prototype.slice.call(fileList || []);
  const ok = [];
  const docs = [];
  for (const f of files) {
    if (!f) continue;
    if (isOfficeFile(f.name) || isOfficeType(f.type)) {
      if (attachments.length + ok.length + docs.length >= OFFICE_MAX) { toast("Up to " + OFFICE_MAX + " files per message"); break; }
      docs.push(f);
      continue;
    }
    if (!f.type || f.type.indexOf("image/") !== 0 || f.type === "image/svg+xml") {
      toast("Only image and Office files can be attached");
      continue;
    }
    if (f.size > 20 * 1024 * 1024) { toast((f.name || "image") + " is over 20 MB"); continue; }
    if (attachments.length + ok.length >= ATT_MAX) { toast("Up to " + ATT_MAX + " images per message"); break; }
    ok.push(f);
  }
  for (const f of ok) {
    try {
      const att = await downscale(f);
      if (attachments.length < ATT_MAX) attachments.push(att);
    } catch (e) { toast(String((e && e.message) || e)); }
  }
  for (const f of docs) {
    try {
      const att = await importOfficeFile(f);
      attachments.push(att);
    } catch (e) { toast(String((e && e.message) || e)); }
  }
  renderAttachChips();
  if (inputEl) inputEl.focus();
}

function openImagePreview(url) {
  const ov = document.createElement("div");
  ov.className = "img-overlay";
  const img = document.createElement("img");
  img.src = url;
  img.alt = "Attached image";
  ov.appendChild(img);
  ov.addEventListener("click", () => ov.remove());
  document.body.appendChild(ov);
}

function isImageFile(type) {
  return !!type && type.indexOf("image/") === 0 && type !== "image/svg+xml";
}

document.addEventListener("paste", (e) => {
  const data = e.clipboardData;
  if (!data || !data.items) return;
  const files = [];
  for (const it of data.items) {
    if (it.kind !== "file") continue;
    const f = it.getAsFile();
    if (!f) continue;
    const image = it.type && it.type.indexOf("image/") === 0 && it.type !== "image/svg+xml";
    if (image || isOfficeFile(f.name) || isOfficeType(it.type)) files.push(f);
  }
  if (files.length) { e.preventDefault(); addFiles(files); }
});

function injectAttachUI() {
  const composer = document.getElementById("composer");
  const sendBtn = document.getElementById("sendBtn");
  if (!composer || !sendBtn || document.getElementById("attachBtn")) return;
  const row = document.createElement("div");
  row.id = "attachRow";
  const btn = document.createElement("button");
  btn.id = "attachBtn";
  btn.type = "button";
  btn.className = "attach-btn";
  // A paperclip, drawn as an inline SVG so it follows the text colour (currentColor)
  // and needs no image file.
  btn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>';
  btn.title = "Attach images or Office files - or press Ctrl+V, or drop files here";
  btn.setAttribute("aria-label", "Attach images or Office files");
  const picker = document.createElement("input");
  picker.type = "file";
  picker.accept = "image/png,image/jpeg,image/webp,image/gif,image/bmp,.docx,.xlsx,.pptx,.docm,.xlsm,.pptm";
  picker.multiple = true;
  picker.style.display = "none";
  picker.addEventListener("change", () => { addFiles(picker.files); picker.value = ""; });
  btn.addEventListener("click", () => picker.click());
  composer.insertBefore(btn, sendBtn);
  composer.appendChild(row);
  composer.appendChild(picker);

  const hasFiles = (e) => e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], "Files") !== -1;
  document.addEventListener("dragover", (e) => { if (hasFiles(e)) { e.preventDefault(); composer.classList.add("dragover"); } });
  document.addEventListener("dragleave", (e) => { if (!e.relatedTarget) composer.classList.remove("dragover"); });
  document.addEventListener("drop", (e) => {
    composer.classList.remove("dragover");
    if (hasFiles(e)) { e.preventDefault(); addFiles(e.dataTransfer.files); }
  });
}
injectAttachUI();


/* PHASE3-NOTIFY */
// Best-effort desktop notification when a reply finishes while the window is not
// focused. Electron's renderer Notification works on Windows without a prompt;
// the guards keep this harmless on any permission state or platform.
function notifyDone() {
  try {
    if (typeof Notification === "undefined") return;
    const fire = () => { try { new Notification("Local LLM Chat", { body: "Reply finished." }); } catch (e) { /* ignore */ } };
    if (Notification.permission === "granted") { fire(); return; }
    if (Notification.permission === "denied") return;
    if (typeof Notification.requestPermission === "function") {
      Notification.requestPermission().then((p) => { if (p === "granted") fire(); });
    }
  } catch (e) { /* notifications are best-effort */ }
}


/* PHASE3-PRESETS */
// Per-chat system prompt with reusable presets. A chat's own prompt wins over the
// global default (buildApiMessages, patched above). Everything lives in this block:
// a "Prompt" button in the topbar, a small modal, presets in localStorage. No IPC,
// no index.html changes.
const PRESET_LS = "llmchat.presets.v1";
let presets = [];
try {
  const pr = JSON.parse(disk && disk.presets !== null ? disk.presets : localStorage.getItem(PRESET_LS));
  if (Array.isArray(pr)) presets = pr.filter((x) => x && typeof x.name === "string" && typeof x.text === "string");
} catch (e) {}
const savePresets = () => {
  if (disk) window.api.storage.save("presets", JSON.stringify(presets));
  else localStorage.setItem(PRESET_LS, JSON.stringify(presets));
};
if (disk && disk.presets === null && presets.length) savePresets();

let promptModal = null;

function chatHasCustomPrompt() {
  const conv = currentConv();
  return !!(conv && conv.system && conv.system.trim());
}

function refreshPromptBtn() {
  const btn = document.getElementById("promptBtn");
  if (btn) btn.classList.toggle("active", chatHasCustomPrompt());
}

function fillPresetSel(selectedName) {
  const sel = document.getElementById("presetSel");
  sel.innerHTML = "";
  const opt0 = document.createElement("option");
  opt0.value = "";
  opt0.textContent = "Presets...";
  sel.appendChild(opt0);
  for (const pr of presets) {
    const o = document.createElement("option");
    o.value = pr.name;
    o.textContent = pr.name;
    sel.appendChild(o);
  }
  if (selectedName) sel.value = selectedName;
}

function loadPreset() {
  const sel = document.getElementById("presetSel");
  const pr = presets.find((x) => x.name === sel.value);
  if (!pr) { toast("Pick a preset first"); return; }
  document.getElementById("promptText").value = pr.text;
  document.getElementById("presetName").value = pr.name;
}

function savePreset() {
  const text = document.getElementById("promptText").value.trim();
  const name = document.getElementById("presetName").value.trim() || text.split("\n")[0].slice(0, 32);
  if (!name) { toast("Nothing to save"); return; }
  const entry = { name: name, text: text };
  const idx = presets.findIndex((x) => x.name === name);
  if (idx !== -1) presets[idx] = entry; else presets.push(entry);
  savePresets();
  fillPresetSel(name);
  toast("Preset saved: " + name);
}

function deletePreset() {
  const sel = document.getElementById("presetSel");
  const idx = presets.findIndex((x) => x.name === sel.value);
  if (idx === -1) { toast("Pick a preset first"); return; }
  presets.splice(idx, 1);
  savePresets();
  fillPresetSel("");
}

function buildPromptModal() {
  const ov = document.createElement("div");
  ov.id = "promptOverlay";
  ov.className = "hidden";
  ov.innerHTML =
    '<div class="prompt-card">' +
    "<h3>Chat prompt</h3>" +
    '<p class="prompt-hint">System prompt for this chat only. Empty = use the global default from Settings.</p>' +
    '<textarea id="promptText" rows="5" placeholder="You are a helpful assistant."></textarea>' +
    '<div class="prompt-row">' +
    '<select id="presetSel"></select>' +
    '<button type="button" id="presetLoad">Load</button>' +
    '<input id="presetName" type="text" placeholder="Preset name" />' +
    '<button type="button" id="presetSave">Save</button>' +
    '<button type="button" id="presetDel">Delete</button>' +
    "</div>" +
    '<div class="prompt-row end">' +
    '<button type="button" id="promptClear">Use global default</button>' +
    '<button type="button" id="promptDone">Done</button>' +
    "</div>" +
    "</div>";
  document.body.appendChild(ov);
  ov.addEventListener("click", (e) => { if (e.target === ov) closePromptModal(); });
  ov.querySelector("#presetLoad").addEventListener("click", loadPreset);
  ov.querySelector("#presetSave").addEventListener("click", savePreset);
  ov.querySelector("#presetDel").addEventListener("click", deletePreset);
  ov.querySelector("#promptClear").addEventListener("click", () => {
    document.getElementById("promptText").value = "";
  });
  ov.querySelector("#promptDone").addEventListener("click", closePromptModal);
  return ov;
}

function openPromptModal() {
  if (!currentConv()) { toast("Start or open a chat first"); return; }
  if (!promptModal) promptModal = buildPromptModal();
  const conv = currentConv();
  promptModal.querySelector("#promptText").value = conv.system || "";
  promptModal.querySelector("#presetName").value = "";
  fillPresetSel("");
  promptModal.classList.remove("hidden");
  promptModal.querySelector("#promptText").focus();
}

function closePromptModal() {
  if (!promptModal) return;
  const conv = currentConv();
  const text = promptModal.querySelector("#promptText").value.trim();
  if (conv) {
    conv.system = text;
    saveConvs();
  }
  refreshPromptBtn();
  promptModal.classList.add("hidden");
}

function injectPromptBtn() {
  const topbar = document.getElementById("topbar");
  const sel = document.getElementById("modelSelect");
  if (!topbar || !sel || document.getElementById("promptBtn")) return;
  const btn = document.createElement("button");
  btn.id = "promptBtn";
  btn.type = "button";
  btn.textContent = "Prompt";
  btn.title = "System prompt and presets for this chat";
  btn.addEventListener("click", openPromptModal);
  topbar.appendChild(btn);
}

// Esc closes the dialog too: see closeOverlay, next to Stop.

injectPromptBtn();
