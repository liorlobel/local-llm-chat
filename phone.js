"use strict";
// The remote control page: a second screen for the app on the PC. It shows what the window there
// shows (the chats, the open chat, the approval card that waits) and sends it commands (open a chat,
// new chat, send, Stop, Allow or Deny). The chats never live here, and nothing is run here: the app on
// the PC does it, so two screens cannot overwrite each other's chats.
//
// What the computer is called in the text ("PC", or "Mac" when the app says it runs on one) is the app's to say: it
// is in the session and hello answers. Until it has said, and when it never does, every word here is "PC".
//
// The page is served by remote.js. Every request carries the cookie of the paired device; the
// commands also carry X-LLMChat, which a page of another site cannot send.
(function () {
  const $ = (id) => document.getElementById(id);
  const HEADERS = { "Content-Type": "application/json", "X-LLMChat": "1" };
  const ASK_WAIT_MS = 700;  // a new card's buttons wait this long, so a tap aimed at the page behind it cannot hit them
  const RETRY_MS = 3000;
  const QUIET_MS = 60 * 1000;      // the app sends something every 20 s; this long with nothing and the connection is taken as dead
  const WATCH_MS = 10 * 1000;
  const ERROR_PAUSE_MS = 15 * 1000; // after "too large to show", the whole view is not asked for again at once
  const REQUEST_MS = 20 * 1000;     // a request that has not been answered by then is given up (the app itself answers within 15 s)

  let es = null;            // the live connection
  let retryTimer = null;
  let S = null;             // what the app shows: { rev, status, chats, current, chat, ask }
  let me = { name: "", tools: false, commands: false };
  let up = true;            // the app's window is there
  let online = false;       // the live connection is open
  let resyncing = false;
  let resyncAfter = 0;      // no new request for the whole view before this time
  let viewError = "";       // what the app said when it could not send the chat
  let lastHeard = 0;        // when anything last came from the app
  let watchTimer = null;
  let rechecking = false;   // a check of the session is on its way (only one at a time)
  let dirtyFrom = Infinity; // messages from this index on are drawn again
  let shownChat = null;     // the chat the message list shows
  let forceBottom = false;
  let ask = { id: "", at: 0, answering: false };
  let listKey = "";
  let toastTimer = null;
  let host = "PC";          // what the app's computer is called in the text, as the app said
  const rows = new Map();   // message index -> its element

  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const parse = (s) => { try { return JSON.parse(s); } catch (e) { return null; } };

  // The computer's name in a text written with "PC" in it. Read when the text is made, so that the name the app gave later is used.
  const say = (t) => (host === "PC" ? t : t.replace(/\bPC\b/g, host));
  // What the app said its computer is (a word it does not know is left out, so that nothing odd is put on the page).
  function setHost(h) {
    if (h !== "Mac" && h !== "PC" && h !== "computer") return;
    host = h;
    for (const id of ["hostWord1", "hostWord2"]) { const e = $(id); if (e) e.textContent = host; }
  }

  function toast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
  }

  function deviceName() {
    const ua = navigator.userAgent || "";
    // iPadOS says it is a Mac: a "Mac" with a screen that takes more than one touch at a time is an iPad.
    const ipad = /Macintosh/.test(ua) && (navigator.maxTouchPoints || 0) > 1;
    const os = /iPhone|iPad/.test(ua) ? "iPhone/iPad" : ipad ? "iPad" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "Device";
    const br = /Firefox|FxiOS/.test(ua) ? "Firefox" : /Edg\//.test(ua) ? "Edge" : /Chrome|CriOS/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "browser";
    return os + " " + br;
  }

  // A request that hangs (a phone that changed network) ends after a while, so that nothing waits on it for good.
  function timed(url, init) {
    if (typeof AbortController !== "function") return fetch(url, init);
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), REQUEST_MS);
    return fetch(url, Object.assign({ signal: ac.signal }, init)).finally(() => clearTimeout(t));
  }

  async function post(path, body) {
    const r = await timed(path, { method: "POST", headers: HEADERS, credentials: "same-origin", body: JSON.stringify(body || {}) });
    let j = null;
    try { j = await r.json(); } catch (e) { /* not JSON */ }
    return { status: r.status, ok: r.ok && !(j && j.ok === false), body: j || {} };
  }

  // A command for the app. false when it did not work (the reason is shown).
  async function cmd(body) {
    try {
      const r = await post("/api/cmd", body);
      if (r.status === 401) { showPair("This device is no longer paired. Pair it again."); return false; }
      if (!r.ok) { toast(r.body.error || "That did not work."); return false; }
      return true;
    } catch (e) {
      toast(say("There is no connection to the PC."));
      return false;
    }
  }

  // ---------- pairing ----------

  function showPair(msg) {
    if (es) { es.close(); es = null; }
    clearTimeout(retryTimer);
    online = false;
    S = null;
    $("chatView").hidden = true;
    $("pairView").hidden = false;
    $("pairErr").textContent = msg || "";
  }

  async function pair(e) {
    e.preventDefault();
    const code = $("pairCode").value.trim();
    if (!code) return;
    $("pairBtn").disabled = true;
    $("pairErr").textContent = "";
    try {
      const r = await post("/api/pair", { code, name: deviceName() });
      if (r.ok) { me = r.body.device || me; $("pairCode").value = ""; enter(); }
      else $("pairErr").textContent = r.body.error || "That did not work.";
    } catch (err) {
      $("pairErr").textContent = say("Cannot reach the app. Is the PC on, and is remote control on?");
    }
    $("pairBtn").disabled = false;
  }

  async function boot() {
    let s = null;
    try { s = await (await timed("/api/session", { credentials: "same-origin", cache: "no-store" })).json(); } catch (e) { s = null; }
    if (s) setHost(s.host);
    if (s && s.paired) { me = s.device || me; up = s.up !== false; enter(); }
    else showPair(s ? "" : say("Cannot reach the app. Is the PC on, and is remote control on?"));
  }

  function enter() {
    $("pairView").hidden = true;
    $("chatView").hidden = false;
    $("deviceName").textContent = me.name || "";
    syncDrawer();
    connect();
    paint(); // "Connecting..." until the first answer
  }

  // ---------- the live connection ----------

  function connect() {
    if (es) { es.close(); es = null; }
    clearTimeout(retryTimer);
    lastHeard = Date.now();
    es = new EventSource("/api/events");
    // (A connection that is made again is a new start: an answer that was on its way on the old one may be lost.)
    es.onopen = () => { online = true; lastHeard = Date.now(); ask.answering = false; paint(); };
    es.addEventListener("ping", () => { lastHeard = Date.now(); });
    es.addEventListener("hello", (e) => {
      lastHeard = Date.now();
      const h = parse(e.data);
      if (!h) return;
      up = h.up !== false;
      setHost(h.host);
      if (h.device) me = h.device;
      paint();
    });
    es.addEventListener("view", (e) => { lastHeard = Date.now(); const v = parse(e.data); if (v) applyView(v); });
    es.addEventListener("app", (e) => { lastHeard = Date.now(); const a = parse(e.data); if (a) { up = a.up !== false; paint(); } });
    es.onerror = () => { lost(); };
    if (!watchTimer && typeof setInterval === "function") watchTimer = setInterval(watch, WATCH_MS);
  }

  // The connection broke (or went quiet): show it, and try again.
  function lost() {
    online = false;
    if (es) { es.close(); es = null; }
    paint();
    clearTimeout(retryTimer);
    retryTimer = setTimeout(recheck, RETRY_MS);
  }

  // A phone that changed network or slept can keep a connection that nothing will ever come through again, with no
  // error. The app sends a ping every 20 s, so a long quiet means it is dead.
  function watch() {
    if (es && online && Date.now() - lastHeard > QUIET_MS) lost();
  }

  // The connection broke: is this device still paired? Then connect again.
  async function recheck() {
    if (rechecking || (es && online)) return; // one at a time, and not when the connection is up
    rechecking = true;
    let s = null;
    try { s = await (await timed("/api/session", { credentials: "same-origin", cache: "no-store" })).json(); } catch (e) { s = null; }
    rechecking = false;
    if (s) setHost(s.host);
    if (es && online) return; // it came back by another way while this waited
    if (s && !s.paired) { showPair("This device is no longer paired. Pair it again."); return; }
    if (s) { up = s.up !== false; connect(); } else { clearTimeout(retryTimer); retryTimer = setTimeout(recheck, RETRY_MS); }
  }

  function resync() {
    if (resyncing || Date.now() < resyncAfter) return;
    resyncing = true;
    cmd({ cmd: "snapshot" }).then(() => { setTimeout(() => { resyncing = false; }, 1000); }, () => { resyncing = false; });
  }

  // One view from the app: all of it ("full"), or what changed since the one before ("patch": the
  // messages from the first that differs, and whatever else changed). A patch that does not follow the
  // last view is not applied; the whole view is asked for.
  function applyView(v) {
    if (v.kind === "error") {
      // It would only be asked for again by the next change: wait, and say it where it stays.
      viewError = v.error || "That chat cannot be shown.";
      resyncAfter = Date.now() + ERROR_PAUSE_MS;
      toast(viewError);
      paint();
      return;
    }
    if (v.kind === "full") {
      viewError = "";
      resyncAfter = 0;
      S = { rev: v.rev, status: v.status || {}, chats: v.chats || [], current: v.current === undefined ? null : v.current, chat: v.chat || null, ask: v.ask || null };
      dirtyFrom = 0;
      paint();
      return;
    }
    if (v.kind !== "patch" || !S || v.rev !== S.rev + 1) { resync(); return; }
    if (v.chat && (!S.chat || S.chat.id !== v.chat.id)) { resync(); return; }
    S.rev = v.rev;
    if (v.status) S.status = v.status;
    if (v.chats) S.chats = v.chats;
    if ("ask" in v) S.ask = v.ask || null;
    if (v.chat) {
      if (typeof v.chat.title === "string") S.chat.title = v.chat.title;
      S.chat.total = v.chat.total;
      if (Number.isInteger(v.chat.from)) {
        S.chat.messages = S.chat.messages.filter((m) => m.i < v.chat.from).concat(v.chat.messages || []);
        dirtyFrom = Math.min(dirtyFrom, v.chat.from);
      }
    }
    paint();
  }

  // ---------- drawing ----------

  function paint() {
    paintHeader();
    paintChats();
    paintMessages();
    paintAsk();
    paintComposer();
  }

  function paintHeader() {
    const st = (S && S.status) || {};
    const chat = S && S.chat;
    $("title").textContent = chat ? chat.title || "New chat" : "New chat";
    let sub = "";
    let banner = "";
    if (!online) banner = say("Connecting to the PC...");
    else if (!up) banner = say("The app window is closed on the PC. Open it there.");
    else if (S && !st.connected) banner = say("No model is connected on the PC.");
    else if (viewError) banner = say(viewError + " What you see may be out of date. Open another chat, or look at it on the PC.");
    if (st.connected) sub = [st.model, st.server].filter(Boolean).join(" - ");
    $("sub").textContent = sub;
    $("banner").hidden = !banner;
    $("banner").textContent = banner;
  }

  function paintChats() {
    const gen = !!(S && S.status && S.status.generating);
    const q = $("filter").value.trim().toLowerCase();
    const list = (S && S.chats) || [];
    const key = JSON.stringify([list, S && S.current, gen, q]);
    if (key === listKey) return;
    listKey = key;
    const box = $("chats");
    box.textContent = "";
    for (const c of list) {
      if (q && String(c.title).toLowerCase().indexOf(q) === -1) continue;
      const b = el("button", "chat-row" + (c.id === (S && S.current) ? " on" : ""));
      b.type = "button";
      b.appendChild(document.createTextNode(c.title || "New chat"));
      b.appendChild(el("small", "", c.n + (c.n === 1 ? " message" : " messages")));
      b.dir = "auto";
      b.addEventListener("click", async () => {
        if (gen) { toast("A reply is being written. Wait for it to finish, or press Stop."); return; }
        setDrawer(false);
        await cmd({ cmd: "select", id: c.id });
      });
      box.appendChild(b);
    }
    if (!box.firstChild) box.appendChild(el("p", "empty", q ? "No chats match." : "No chats yet."));
  }

  function attachments(wrap, m) {
    const bits = [];
    if (m.images) bits.push(m.images + (m.images === 1 ? " image" : " images") + " (not shown here)");
    if (m.files && m.files.length) bits.push(m.files.join(", "));
    if (bits.length) wrap.appendChild(el("div", "attach", bits.join("; ")));
  }

  function renderBody(md, text) {
    try { md.innerHTML = renderMarkdown(text); } catch (e) { md.textContent = text; }
  }

  function messageEl(m) {
    const wrap = el("div", "msg " + m.role + (m.alt ? " alt" : "") + (m.live ? " live" : ""));
    if (m.role === "user") {
      const bubble = el("div", "bubble", m.text);
      bubble.dir = "auto";
      const col = el("div", "");
      col.appendChild(bubble);
      attachments(col, m);
      wrap.appendChild(col);
      return wrap;
    }
    if (m.role === "summary") {
      const d = el("details", "think");
      d.appendChild(el("summary", "", "Earlier messages were summarized"));
      const pre = el("pre", "", m.text);
      pre.dir = "auto";
      d.appendChild(pre);
      wrap.appendChild(d);
      return wrap;
    }
    wrap.appendChild(el("div", "who", m.model || "Assistant"));
    if (m.thinking) {
      const d = el("details", "think");
      if (m.live && !m.text) d.open = true;
      d.appendChild(el("summary", "", "Thinking"));
      const pre = el("pre", "", m.thinking);
      pre.dir = "auto";
      d.appendChild(pre);
      wrap.appendChild(d);
    }
    if (m.text) {
      const md = el("div", "md");
      md.dir = "auto";
      renderBody(md, m.text);
      wrap.appendChild(md);
    }
    if (m.cut) wrap.appendChild(el("div", "note", say("The rest of this long message (" + m.cut.toLocaleString() + " characters) is on the PC.")));
    if (m.steps && m.steps.length) {
      const box = el("div", "steps");
      for (const s of m.steps) {
        const row = el("div", "step " + s.state);
        row.appendChild(el("i", ""));
        const d = el("span", "", s.desc);
        d.dir = "auto";
        row.appendChild(d);
        if (s.note) row.appendChild(el("em", "", s.note));
        box.appendChild(row);
      }
      wrap.appendChild(box);
    }
    if (m.error) wrap.appendChild(el("div", "note err", m.error));
    if (m.incomplete && !m.live) wrap.appendChild(el("div", "note", m.incomplete === "length" ? "The reply was cut off at the model's length limit." : "The reply may be incomplete: the connection ended."));
    return wrap;
  }

  function paintMessages() {
    const box = $("msgs");
    const msgs = S && S.chat ? S.chat.messages : [];
    const id = S && S.chat ? S.chat.id : null;
    if (id !== shownChat) { box.textContent = ""; rows.clear(); dirtyFrom = 0; shownChat = id; forceBottom = true; }
    if (dirtyFrom === Infinity) return;
    const near = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
    for (const [i, node] of [...rows]) if (i >= dirtyFrom) { node.remove(); rows.delete(i); }
    const empty = box.querySelector(".empty");
    if (empty) empty.remove();
    for (const m of msgs) {
      if (m.i < dirtyFrom) continue;
      const node = messageEl(m);
      box.appendChild(node);
      rows.set(m.i, node);
    }
    dirtyFrom = Infinity;
    if (!rows.size) box.appendChild(el("p", "empty", S ? "Start a new chat, or open one from the list." : "Waiting for the app..."));
    if (near || forceBottom) box.scrollTop = box.scrollHeight;
    forceBottom = false;
  }

  // What the PC checks again: a read, write, web or library card needs the tools permission, any other (a command) the stronger one.
  const needsCommands = (a) => ["read", "write", "web", "library"].indexOf(a.kind) < 0;
  const mayAnswer = (a) => !a.pcOnly && (needsCommands(a) ? !!me.commands : !!me.tools);

  function askButtons() {
    const a = S && S.ask;
    const box = $("ask");
    if (!a || box.hidden) return;
    const ready = Date.now() - ask.at >= ASK_WAIT_MS;
    // A card that was answered stays shut until the app says it is closed (or the answer failed): a redraw does not reopen it.
    for (const b of box.querySelectorAll(".btns button")) b.disabled = !mayAnswer(a) || !ready || ask.answering;
  }

  function paintAsk() {
    const box = $("ask");
    const a = S && S.ask;
    if (!a) { box.hidden = true; box.textContent = ""; ask = { id: "", at: 0, answering: false }; return; }
    if (ask.id === a.callId && !box.hidden) { askButtons(); return; }
    ask = { id: a.callId, at: Date.now(), answering: false };
    box.hidden = false;
    box.textContent = "";
    const q = el("h2", "", a.question || "Allow this?");
    q.dir = "auto";
    box.appendChild(q);
    if (a.rows && a.rows.length) {
      const grid = el("div", "rows");
      for (const r of a.rows) { grid.appendChild(el("b", "", r[0])); grid.appendChild(el("span", "", r[1])); }
      box.appendChild(grid);
    }
    for (const b of a.blocks || []) {
      if (b.cap) box.appendChild(el("div", "cap", b.cap));
      if (b.text) box.appendChild(el("pre", "", b.text));
    }
    for (const w of a.warnings || []) box.appendChild(el("div", "warn", w));
    if (a.args) {
      const d = el("details", "think");
      d.appendChild(el("summary", "", "Arguments as sent"));
      d.appendChild(el("pre", "", a.args));
      box.appendChild(d);
    }
    const row = el("div", "btns");
    const allow = el("button", "allow", a.kind === "shell" ? "Run" : "Allow");
    const deny = el("button", "deny", "Deny");
    allow.type = deny.type = "button";
    allow.disabled = deny.disabled = true;
    for (const [b, choice] of [[allow, "once"], [deny, "deny"]]) {
      b.addEventListener("click", async () => {
        if (ask.id !== a.callId) return;
        ask.answering = true;
        askButtons();
        const ok = await cmd({ cmd: "answer", callId: a.callId, choice });
        if (!ok && ask.id === a.callId) { ask.answering = false; askButtons(); }
      });
    }
    row.append(allow, deny);
    box.appendChild(row);
    if (a.pcOnly) box.appendChild(el("div", "why", say("A device that may not allow this started the reply, so only the PC can answer this one.")));
    else if (!mayAnswer(a)) box.appendChild(el("div", "why", say("This device may not " + (needsCommands(a) ? "run commands" : "allow this") + ". Answer on the PC, or pair this device again with that allowed.")));
    setTimeout(askButtons, ASK_WAIT_MS + 20);
  }

  function paintComposer() {
    const st = (S && S.status) || {};
    const gen = !!st.generating;
    $("stopBtn").hidden = !gen;
    $("sendBtn").hidden = gen;
    $("sendBtn").disabled = !(online && up && st.connected);
  }

  // ---------- what is typed and tapped ----------

  const wide = () => !!(window.matchMedia && window.matchMedia("(min-width: 900px)").matches);
  function setDrawer(on) {
    $("chatView").classList.toggle("drawer", !!on);
    syncDrawer();
  }
  // A drawer that is shut is not reachable by the keyboard or a screen reader (on a wide screen it is a column and always open).
  function syncDrawer() {
    const shut = !wide() && !$("chatView").classList.contains("drawer");
    const side = $("side");
    side.inert = shut;
    side.setAttribute("aria-hidden", shut ? "true" : "false");
  }

  function grow() {
    const box = $("input");
    box.style.height = "auto";
    box.style.height = Math.min(box.scrollHeight + 2, Math.round(window.innerHeight * 0.4)) + "px";
  }

  async function send(e) {
    if (e) e.preventDefault();
    const box = $("input");
    const text = box.value.trim();
    if (!text || $("sendBtn").disabled) return;
    box.value = "";
    grow();
    forceBottom = true;
    // The chat this was written for: the app does not send it into another one if the PC has moved on.
    const body = { cmd: "send", text };
    if (S && S.current !== undefined) body.chat = S.current;
    if (!(await cmd(body))) {
      // What was typed meanwhile is kept, after the text that did not go.
      box.value = box.value ? text + "\n" + box.value : text;
      forceBottom = false;
      grow();
    }
  }

  async function copyText(text) {
    // The clipboard API, where the page may use it (only on https or this computer); otherwise the old way.
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) { /* not allowed here: try the other way */ }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      if (typeof ta.focus === "function") ta.focus();
      ta.select();
      if (typeof ta.setSelectionRange === "function") ta.setSelectionRange(0, text.length); // iOS needs this
      const ok = document.execCommand("copy");
      ta.remove();
      return !!ok;
    } catch (e) { return false; }
  }

  $("pairForm").addEventListener("submit", pair);
  $("composer").addEventListener("submit", send);
  $("input").addEventListener("input", grow);
  // A phone's Enter makes a new line; Ctrl+Enter (a keyboard) sends.
  $("input").addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) send(e); });
  $("stopBtn").addEventListener("click", () => { cmd({ cmd: "stop" }); });
  $("newBtn").addEventListener("click", async () => {
    if (S && S.status && S.status.generating) { toast("A reply is being written. Wait for it to finish, or press Stop."); return; }
    setDrawer(false);
    await cmd({ cmd: "new" });
  });
  $("menuBtn").addEventListener("click", () => setDrawer(true));
  $("scrim").addEventListener("click", () => setDrawer(false));
  $("filter").addEventListener("input", () => { listKey = ""; paintChats(); });
  $("forgetBtn").addEventListener("click", async () => {
    try { await post("/api/forget", {}); } catch (e) { /* signed out here anyway */ }
    showPair("");
  });
  $("msgs").addEventListener("click", async (e) => {
    const b = e.target && e.target.closest ? e.target.closest(".copybtn") : null;
    if (!b) return;
    const pre = b.closest(".codeblock") && b.closest(".codeblock").querySelector("pre");
    if (!pre) return;
    if (await copyText(pre.textContent)) { b.textContent = "Copied"; setTimeout(() => { b.textContent = "Copy"; }, 1500); }
    else toast("Could not copy. Press and hold the text to select it.");
  });
  // A page that was in the background may have lost its connection without being told: when it comes back, a
  // connection that is down is made again, and one that has been quiet too long is not trusted.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden || $("chatView").hidden) return;
    if (online && Date.now() - lastHeard > QUIET_MS) lost();
    else if (!online) { clearTimeout(retryTimer); recheck(); }
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") setDrawer(false); });
  if (window.matchMedia) { const mq = window.matchMedia("(min-width: 900px)"); if (mq && mq.addEventListener) mq.addEventListener("change", syncDrawer); }

  boot();
})();
