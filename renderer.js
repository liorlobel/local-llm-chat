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

/* ---------------- rendering ---------------- */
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

function renderConvList() {
  const list = $("convList");
  list.innerHTML = "";
  for (const conv of conversations) {
    const item = document.createElement("div");
    item.className = "conv-item" + (conv.id === currentId ? " active" : "");
    const title = document.createElement("span");
    title.className = "conv-title";
    title.textContent = conv.title || "New chat";
    const del = document.createElement("button");
    del.className = "conv-del";
    del.textContent = "x";
    del.title = "Delete chat";
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      if (generating) return;
      conversations = conversations.filter((c) => c.id !== conv.id);
      if (currentId === conv.id) currentId = null;
      saveConvs(); renderConvList(); renderConversation();
    });
    item.append(title, del);
    item.addEventListener("click", () => {
      if (generating) return;
      currentId = conv.id;
      renderConvList(); renderConversation(); inputEl.focus();
    });
    list.appendChild(item);
  }
}

function renderConversation() {
  const conv = currentConv();
  if (!conv || conv.messages.length === 0) {
    messagesEl.innerHTML = "";
    messagesEl.classList.add("hidden");
    emptyStateEl.classList.remove("hidden");
    updateEmptyHint();
    return;
  }
  emptyStateEl.classList.add("hidden");
  messagesEl.classList.remove("hidden");
  const inner = document.createElement("div");
  inner.className = "msgs-inner";
  conv.messages.forEach((m, i) => inner.appendChild(messageEl(m, generating && i === conv.messages.length - 1)));
  messagesEl.innerHTML = "";
  messagesEl.appendChild(inner);
  scrollToEnd(true);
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

/* ---------------- sending ---------------- */
async function send() {
  if (generating) return;
  const text = inputEl.value.trim();
  if (!text) return;
  if (!server || !model) { openSettings(); return; }
  let conv = currentConv();
  if (!conv) {
    conv = { id: Date.now(), title: text.slice(0, 48), messages: [] };
    conversations.unshift(conv);
    currentId = conv.id;
  }
  conv.messages.push({ role: "user", content: text });
  saveConvs(); renderConvList();
  inputEl.value = ""; autoGrow();
  const assistantMsg = { role: "assistant", content: "" };
  conv.messages.push(assistantMsg);
  streamMsg = assistantMsg;
  streamId = "gen-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
  generating = true;
  updateComposer(); renderConversation(); scrollToEnd(true);
  const apiMessages = [];
  if (settings.system && settings.system.trim()) apiMessages.push({ role: "system", content: settings.system.trim() });
  for (const m of conv.messages) {
    if (m === assistantMsg) break;
    apiMessages.push({ role: m.role, content: m.content });
  }
  try {
    await window.api.startChat({
      id: streamId, baseUrl: server.baseUrl, backend: server.backend,
      model: model, messages: apiMessages, temperature: Number(settings.temperature),
    });
  } catch (e) {
    assistantMsg.error = String((e && e.message) || e);
    finishStream();
  }
}

function finishStream() {
  generating = false;
  const conv = currentConv();
  if (conv && streamMsg && !streamMsg.content && !streamMsg.error) {
    conv.messages = conv.messages.filter((m) => m !== streamMsg);
  }
  streamMsg = null; streamId = null;
  updateComposer(); saveConvs(); renderConvList(); renderConversation();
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

$("sendBtn").addEventListener("click", send);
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

/* ---------------- sidebar ---------------- */
$("newChatBtn").addEventListener("click", () => {
  if (generating) return;
  currentId = null;
  renderConvList(); renderConversation(); inputEl.focus();
});

/* ---------------- server and models ---------------- */
function setStatus(kind, text) {
  $("statusDot").className = "dot " + kind;
  $("statusText").textContent = text;
}
function shortHost(url) { try { return new URL(url).host; } catch (e) { return url; } }
function fillModelSelect() {
  const sel = $("modelSelect");
  sel.innerHTML = "";
  for (const m of models) {
    const opt = document.createElement("option");
    opt.value = m; opt.textContent = m;
    sel.appendChild(opt);
  }
  if (model) sel.value = model;
  $("serverLabel").textContent = server ? server.baseUrl + "  |  " + server.backend : "";
}
function setServer(found) {
  server = found;
  models = found.models || [];
  if (!models.includes(model)) model = models[0] || "";
  fillModelSelect();
  setStatus("ok", shortHost(found.baseUrl));
  updateEmptyHint(); updateComposer();
}
$("modelSelect").addEventListener("change", () => {
  model = $("modelSelect").value;
  localStorage.setItem(LS.model, model);
});

/* ---------------- settings ---------------- */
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
  // A failed Connect/Auto-detect leaves its message in the status line. If a server is
  // still connected, go back to showing that once the dialog is closed.
  if (server) setStatus("ok", shortHost(server.baseUrl));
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

/* ---------------- copy buttons ---------------- */
messagesEl.addEventListener("click", (e) => {
  const btn = e.target.closest(".copybtn");
  if (!btn) return;
  const block = btn.closest(".codeblock");
  const pre = block && block.querySelector("pre");
  if (!pre) return;
  const text = pre.innerText;
  const done = () => { btn.textContent = "Copied"; setTimeout(() => { btn.textContent = "Copy"; }, 1200); };
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, done);
  else done();
});

/* ---------------- boot ---------------- */
(function boot() {
  renderConvList(); renderConversation(); autoGrow(); updateComposer();
  setStatus("wait", "Looking for servers...");
  (async () => {
    const found = await window.api.detect(settings.serverUrl || "");
    if (found) setServer(found);
    else { setStatus("bad", "No server found"); updateEmptyHint(); updateComposer(); }
  })();
})();