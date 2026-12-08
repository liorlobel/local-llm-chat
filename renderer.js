"use strict";
if (!window.api) {
  document.getElementById("statusText").textContent = "Start the app with: npm start (Electron required)";
  throw new Error("renderer running outside Electron");
}
const $ = (id) => document.getElementById(id);

/* ---------------- state ---------------- */
const LS = { convs: "llmchat.conversations.v1", settings: "llmchat.settings.v1", theme: "llmchat.theme", model: "llmchat.model" };
let conversations = [];
try { conversations = JSON.parse(localStorage.getItem(LS.convs)) || []; } catch (e) {}
let currentId = null;
let settings = { serverUrl: "", system: "You are a helpful assistant.", temperature: 0.7 };
try { Object.assign(settings, JSON.parse(localStorage.getItem(LS.settings)) || {}); } catch (e) {}
let models = [];
let model = localStorage.getItem(LS.model) || "";
let server = null;
let generating = false;
let streamId = null;
let streamMsg = null;
let renderQueued = false;
let searchQuery = "";
let renamingId = null;

const saveConvs = () => localStorage.setItem(LS.convs, JSON.stringify(conversations));
const saveSettings = () => localStorage.setItem(LS.settings, JSON.stringify(settings));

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

/* ---------------- markdown ---------------- */
function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function inline(s) {
  s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (mm, text, url) => {
    if (!/^https?:\/\//i.test(url)) return mm;
    return '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + text + "</a>";
  });
  return s;
}
function renderMarkdown(src) {
  const codeBlocks = [];
  const lines = String(src).split("\n");
  const kept = [];
  let inCode = false, buf = [], fenceLang = "";
  for (const line of lines) {
    const t = line.trim();
    if (t.slice(0, 3) === "```") {
      if (!inCode) { inCode = true; buf = []; fenceLang = t.slice(3).trim(); }
      else {
        inCode = false;
        codeBlocks.push({ lang: fenceLang, text: buf.join("\n") });
        kept.push("\u0000C" + (codeBlocks.length - 1) + "\u0000");
      }
      continue;
    }
    if (inCode) { buf.push(line); continue; }
    kept.push(line);
  }
  if (inCode) {
    codeBlocks.push({ lang: fenceLang, text: buf.join("\n") });
    kept.push("\u0000C" + (codeBlocks.length - 1) + "\u0000");
  }
  const blocks = [];
  let para = [], listTag = null, listItems = [];
  const flushPara = () => {
    if (para.length) { blocks.push("<p>" + para.map(inline).join("<br>") + "</p>"); para = []; }
  };
  const flushList = () => {
    if (listTag) {
      blocks.push("<" + listTag + ">" + listItems.map((x) => "<li>" + inline(x) + "</li>").join("") + "</" + listTag + ">");
      listTag = null; listItems = [];
    }
  };
  for (const raw of kept) {
    if (raw.indexOf("\u0000C") === 0) { flushPara(); flushList(); blocks.push(raw); continue; }
    if (!raw.trim()) { flushPara(); flushList(); continue; }
    let m = raw.match(/^(#{1,4})\s+(.*)$/);
    if (m) { flushPara(); flushList(); const n = m[1].length; blocks.push("<h" + n + ">" + inline(escapeHtml(m[2])) + "</h" + n + ">"); continue; }
    m = raw.match(/^\s*[-*]\s+(.*)$/);
    if (m) { flushPara(); if (listTag !== "ul") { flushList(); listTag = "ul"; } listItems.push(escapeHtml(m[1])); continue; }
    m = raw.match(/^\s*\d+[.)]\s+(.*)$/);
    if (m) { flushPara(); if (listTag !== "ol") { flushList(); listTag = "ol"; } listItems.push(escapeHtml(m[1])); continue; }
    flushList();
    para.push(escapeHtml(raw));
  }
  flushPara(); flushList();
  let html = blocks.join("\n");
  html = html.replace(/\u0000C(\d+)\u0000/g, (mm, i) => {
    const b = codeBlocks[+i];
    return '<div class="codeblock"><div class="codebar"><span>' + escapeHtml(b.lang || "code") +
      '</span><button class="copybtn" type="button">Copy</button></div><pre><code>' + escapeHtml(b.text) + "</code></pre></div>";
  });
  return html;
}

/* ---------------- rendering helpers ---------------- */
const messagesEl = $("messages");
const emptyStateEl = $("emptyState");
const inputEl = $("input");
const currentConv = () => conversations.find((c) => c.id === currentId) || null;
const isNearBottom = () => messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 90;
function scrollToEnd(force) { if (force || isNearBottom()) messagesEl.scrollTop = messagesEl.scrollHeight; }

function messageEl(msg, isStreaming) {
  const wrap = document.createElement("div");
  wrap.className = "msg " + msg.role + (isStreaming ? " streaming" : "");
  if (msg.role === "user") {
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.textContent = msg.content;
    wrap.appendChild(bubble);
  } else {
    const who = document.createElement("div");
    who.className = "who";
    who.textContent = "Assistant";
    const md = document.createElement("div");
    md.className = "md";
    md.innerHTML = renderMarkdown(msg.content || "");
    wrap.append(who, md);
    if (msg.error) {
      const err = document.createElement("div");
      err.className = "errbox";
      err.textContent = "Error: " + msg.error;
      wrap.appendChild(err);
    }
  }
  return wrap;
}

function updateEmptyHint() {
  const hint = $("emptyHint");
  if (!server) hint.textContent = "No local LLM server found. Start Ollama or LM Studio, or open Settings to set the server URL.";
  else if (!models.length) hint.textContent = "Connected to " + server.baseUrl + ", but no models were found. Check that a model is loaded.";
  else hint.textContent = "Connected to " + server.baseUrl + ". Type a message below to start.";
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
    md.innerHTML = renderMarkdown(streamMsg.content);
    if (near) scrollToEnd(true);
  });
}

function updateComposer() {
  $("sendBtn").classList.toggle("hidden", generating);
  $("stopBtn").classList.toggle("hidden", !generating);
  $("sendBtn").disabled = !server || !model;
  $("modelSelect").disabled = generating;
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
    const tt = document.createElement("span");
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
    item.title = "Double-click to rename";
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
  const sug = emptyStateEl.querySelector(".suggestions");
  if (!conv || !conv.messages.length) {
    messagesEl.innerHTML = "";
    messagesEl.classList.add("hidden");
    emptyStateEl.classList.remove("hidden");
    updateEmptyHint();
    buildSuggestions();
    updateScrollBtn();
    return;
  }
  emptyStateEl.classList.add("hidden");
  if (sug) sug.remove();
  messagesEl.classList.remove("hidden");
  const inner = document.createElement("div");
  inner.className = "msgs-inner";
  conv.messages.forEach((m, i) => {
    const el = messageEl(m, generating && i === conv.messages.length - 1);
    if (!generating) attachActions(el, conv, i, m);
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
}

function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
  return Promise.resolve();
}

function attachActions(el, conv, i, m) {
  const bar = document.createElement("div");
  bar.className = "msg-actions";
  const copyBtn = document.createElement("button");
  copyBtn.textContent = "Copy";
  copyBtn.addEventListener("click", () => {
    copyText(m.content || "");
    copyBtn.textContent = "Copied";
    setTimeout(() => { copyBtn.textContent = "Copy"; }, 1200);
  });
  bar.appendChild(copyBtn);
  if (m.role === "user") {
    const eb = document.createElement("button");
    eb.textContent = "Edit";
    eb.addEventListener("click", () => startEdit(el, i));
    bar.appendChild(eb);
  } else if (i === conv.messages.length - 1) {
    const rb = document.createElement("button");
    rb.textContent = "Regenerate";
    rb.addEventListener("click", regenerate);
    bar.appendChild(rb);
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
  box.append(ta, acts);
  bubble.replaceWith(box);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  const cancel = () => renderConversation();
  const save = () => {
    const v = ta.value.trim();
    if (!v) return;
    if (!server || !model) { toast("Connect a server first"); renderConversation(); return; }
    conv.messages.length = i;
    if (!conv.createdAt) conv.createdAt = Date.now();
    saveConvs();
    send(v);
  };
  saveBtn.addEventListener("click", save);
  cancelBtn.addEventListener("click", cancel);
  ta.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") cancel();
    else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
  });
}

function buildApiMessages(conv, upTo) {
  const out = [];
  if (settings.system && settings.system.trim()) out.push({ role: "system", content: settings.system.trim() });
  for (let j = 0; j < upTo; j++) {
    const m = conv.messages[j];
    if (m.role === "system") continue;
    if (m.role === "assistant" && !m.content) continue;
    out.push({ role: m.role, content: m.content });
  }
  return out;
}

async function startGeneration(conv) {
  streamMsg = { role: "assistant", content: "" };
  conv.messages.push(streamMsg);
  streamId = "gen-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
  generating = true;
  const apiMessages = buildApiMessages(conv, conv.messages.length - 1);
  updateComposer();
  renderConversation();
  scrollToEnd(true);
  try {
    await window.api.startChat({
      id: streamId,
      baseUrl: server.baseUrl,
      backend: server.backend,
      model: conv.model || model,
      messages: apiMessages,
      temperature: Number(settings.temperature),
    });
  } catch (e) {
    streamMsg.error = String((e && e.message) || e);
    finishStream();
  }
}

async function send(textOverride) {
  if (generating) return;
  const isOverride = typeof textOverride === "string";
  const text = (isOverride ? textOverride : inputEl.value).trim();
  if (!text) return;
  if (!server || !model) { openSettings(); return; }
  let conv = currentConv();
  if (!conv) {
    conv = { id: Date.now(), title: text.slice(0, 48), messages: [], model: model, createdAt: Date.now() };
    conversations.unshift(conv);
    currentId = conv.id;
  }
  if (!conv.createdAt) conv.createdAt = Date.now();
  conv.messages.push({ role: "user", content: text });
  saveConvs();
  if (!isOverride) { inputEl.value = ""; autoGrow(); }
  renderConvList();
  startGeneration(conv);
}

function regenerate() {
  if (generating) return;
  const conv = currentConv();
  if (!conv || !conv.messages.length) return;
  if (!server || !model) { openSettings(); return; }
  const last = conv.messages[conv.messages.length - 1];
  if (last.role === "assistant") {
    conv.messages.pop();
    if (!conv.messages.length || conv.messages[conv.messages.length - 1].role !== "user") {
      conv.messages.push(last);
      return;
    }
    saveConvs();
  }
  startGeneration(conv);
}

function finishStream() {
  generating = false;
  const conv = currentConv();
  if (conv && streamMsg && !streamMsg.content && !streamMsg.error) {
    conv.messages = conv.messages.filter((m) => m !== streamMsg);
  }
  streamMsg = null;
  streamId = null;
  updateComposer();
  saveConvs();
  renderConvList();
  renderConversation();
}

window.api.onToken((d) => {
  if (!generating || d.id !== streamId || !streamMsg) return;
  streamMsg.content += d.text;
  scheduleStreamRender();
});
window.api.onError((d) => {
  if (!generating || d.id !== streamId || !streamMsg) return;
  streamMsg.error = d.error;
  finishStream();
});
window.api.onDone((d) => {
  if (!generating || d.id !== streamId) return;
  finishStream();
});

$("sendBtn").addEventListener("click", () => send());
$("stopBtn").addEventListener("click", () => { if (generating && streamId) window.api.stopChat(streamId); });
inputEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && generating && streamId) window.api.stopChat(streamId);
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
  updateComposer();
}
$("modelSelect").addEventListener("change", () => {
  model = $("modelSelect").value;
  localStorage.setItem(LS.model, model);
  const conv = currentConv();
  if (conv) { conv.model = model; saveConvs(); }
});

function openSettings() {
  $("setServerUrl").value = settings.serverUrl || (server ? server.baseUrl : "");
  $("setSystem").value = settings.system || "";
  $("setTemp").value = String(settings.temperature);
  $("tempVal").textContent = String(settings.temperature);
  $("settingsOverlay").classList.remove("hidden");
}
function closeSettings() {
  settings.system = $("setSystem").value;
  settings.temperature = parseFloat($("setTemp").value);
  settings.serverUrl = $("setServerUrl").value.trim();
  saveSettings();
  $("settingsOverlay").classList.add("hidden");
}
$("settingsBtn").addEventListener("click", openSettings);
$("emptySettingsBtn").addEventListener("click", openSettings);
$("settingsDone").addEventListener("click", closeSettings);
$("settingsOverlay").addEventListener("click", (e) => { if (e.target === $("settingsOverlay")) closeSettings(); });
$("setTemp").addEventListener("input", () => { $("tempVal").textContent = $("setTemp").value; });
$("detectBtn").addEventListener("click", async () => {
  setStatus("wait", "Scanning...");
  const found = await window.api.detect("");
  if (found) { setServer(found); closeSettings(); } else setStatus("bad", "No server found");
});
$("connectBtn").addEventListener("click", async () => {
  const url = $("setServerUrl").value.trim();
  if (!url) return;
  setStatus("wait", "Connecting...");
  const found = await window.api.detect(url);
  if (found) { setServer(found); closeSettings(); } else setStatus("bad", "Could not connect to " + url);
});

messagesEl.addEventListener("click", (e) => {
  const btn = e.target.closest(".copybtn");
  if (!btn) return;
  const block = btn.closest(".codeblock");
  const pre = block && block.querySelector("pre");
  if (!pre) return;
  const text = pre.innerText;
  const done = () => { btn.textContent = "Copied"; setTimeout(() => { btn.textContent = "Copy"; }, 1200); };
  copyText(text).then(done, done);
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
  for (const m of conv.messages) {
    lines.push("## " + (m.role === "user" ? "You" : "Assistant"), "");
    lines.push(m.content && m.content.length ? m.content : "*(empty)*", "");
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
  const found = await window.api.detect("");
  if (found) setServer(found);
  else setStatus("bad", "No server found");
}
setupSearchBox();
setupScrollBtn();
boot();
