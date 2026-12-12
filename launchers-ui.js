"use strict";
// The "Models" button in the top bar: load, switch and unload the local model by running the
// launcher scripts listed in launchers.json (launchers.js does the work in the main process; this
// only shows it). Settings > Local models opens that file.
/* global setServer, clearServer, setStatus, toast, server, generating, settings, saveSettings */
(function () {
  const api = window.api && window.api.launchers;
  const bar = document.getElementById("topbar");
  if (!api || !bar) return;

  const btn = document.createElement("button");
  btn.id = "loadBtn";
  btn.type = "button";
  btn.className = "hidden";
  btn.title = "Load, switch or unload a local model";
  const note = document.createElement("span");
  note.id = "loadNote";
  const menu = document.createElement("div");
  menu.id = "loadMenu";
  menu.className = "hidden";
  bar.append(note, btn, menu);

  let st = null;                       // the last status from the main process
  // Whether this is a Mac, where the model sits in memory and not on a graphics card: the page's
  // Platform when there is one (read now: a test sets it after the load), else what the status says.
  const isMac = () => { const P = window.Platform || null; return P ? !!P.isMac : !!(st && st.platform === "darwin"); };
  let settingsText = null;             // the two paragraphs of Settings > Local models whose words differ on a Mac
  const startedAt = Date.now();        // idle time counts from here until the first chat
  let checking = false;                // an idle check is under way

  // Loading a model counts as activity, like a chat: idle time runs from the moment it is there
  // (chatActivityAt, which renderer.js sets for a message and a reply). Without this, "Load X
  // again" after a long rest would find the model idle at the next tick and unload it again.
  const touch = () => { window.chatActivityAt = Date.now(); };

  // The model that was unloaded last (by hand or for being idle): the menu offers it first,
  // when nothing is loaded, so that it comes back with one click after a game.
  const remember = (was) => {
    if (!was || !was.id) return;
    settings.lastUnloaded = { id: was.id, name: was.name || was.id };
    saveSettings();
  };
  const idleMinutes = () => { const n = Number(settings.idleUnloadMin); return Number.isFinite(n) && n > 0 ? Math.min(n, 1440) : 0; };

  // Unloads the loaded model when nothing was chatted for the minutes set in Settings. Only a
  // model this app can load again (it is one of the launchers), never while a reply is being
  // written, and only when no load or unload is under way. `now` is for the tests.
  async function idleCheck(now) {
    const mins = idleMinutes();
    if (!mins || checking || (typeof generating !== "undefined" && generating)) return false;
    const last = Math.max(startedAt, Number(window.chatActivityAt) || 0);
    if ((now === undefined ? Date.now() : now) - last < mins * 60000) return false;
    checking = true;
    try {
      const s = await refresh();
      if (!s || !s.supported || s.phase !== "idle" || !s.running || !s.running.ours || !s.running.id) return false;
      // The status just read may have counted a server that came up meanwhile as activity (refresh),
      // so the time is looked at again.
      if ((now === undefined ? Date.now() : now) - Math.max(startedAt, Number(window.chatActivityAt) || 0) < mins * 60000) return false;
      const was = { id: s.running.id, name: s.running.name };
      const r = await api.stop({ auto: true });
      if (!r || !r.ok || r.already) return false;
      remember(was);
      return true;
    } finally { checking = false; }
  }

  const busyPhase = (p) => p === "stopping" || p === "starting" || p === "loading";
  const portOf = (url) => { try { return Number(new URL(url).port) || 80; } catch (e) { return 0; } };
  // Whether the address is this computer: the launchers load models here, not on another machine.
  const isLocal = (url) => {
    // 127.x.y.z with numbers only: a name such as 127.example.com is a DNS name, not this computer.
    try { const h = new URL(url).hostname; return h === "localhost" || h === "[::1]" || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h); } catch (e) { return false; }
  };

  function setNote(text, kind) {
    const first = String(text || "").split(/\r?\n/).filter(Boolean);
    note.textContent = first.slice(0, 3).join("  ");
    note.title = String(text || "");
    note.className = kind || "";
    note.onclick = kind === "bad" ? () => setNote("") : null;      // a failure stays until it is clicked away
  }

  function paintButton() {
    const show = !!st && st.supported && (st.launchers.length > 0 || !!st.error);
    btn.classList.toggle("hidden", !show);
    const busy = !!st && busyPhase(st.phase);
    btn.disabled = busy;
    btn.textContent = busy ? st.message : "Models ▾";
    paintSettingsText();
  }

  // The Settings text is built with the Windows words; a Mac gets its own: the kinds of script it runs, and memory where Windows says graphics card.
  function paintSettingsText() {
    if (!settingsText || !isMac()) return;
    settingsText.intro.textContent = "The Models button in the top bar loads, switches and unloads a model by running the launcher scripts listed in launchers.json. On a Mac a launcher is a shell script (.sh, .zsh or .command), a PowerShell script (.ps1, needs PowerShell 7), a Python script (.py) or any program that is marked as executable (chmod +x); ~/ means your home folder.";
    settingsText.idle.textContent = "Frees the memory by itself, for another app for example. Only a model this app can load again is unloaded, and never while a reply is being written. Chatting with the same server from another program does not count as activity here; a model started outside this app (by a script or in Terminal) counts from the moment it appears.";
  }

  let seenPid;                         // pid of the server last reported running (0: none; undefined: no status yet)
  async function refresh() {
    try { st = await api.status(); } catch (e) { st = null; }
    // A server that was not there at the last status (started from the tray, a script, a game's
    // launcher) counts as activity, like a load made here: the model must not be found idle, and
    // unloaded, because the app had been left alone before it was there.
    const pid = st && st.running ? st.running.pid : 0;
    if (pid && seenPid !== undefined && pid !== seenPid) touch();
    if (st) seenPid = pid;
    paintButton();
    return st;
  }

  // After a load, an unload or a failure: connect to what is on the port now, or let go of what is gone.
  async function resync(port) {
    const found = port ? await window.api.probe("http://127.0.0.1:" + port) : null;
    if (found) setServer(found);
    // Only a server on this computer is gone with the one the launcher ran: a remote server
    // that happens to use the same port number is untouched.
    else if (server && isLocal(server.baseUrl) && (!port || portOf(server.baseUrl) === port)) clearServer();
    else setStatus(server ? "ok" : "bad", server ? new URL(server.baseUrl).host : "No server");   // drop "Starting..."
    // The model may have changed: the boxes of Settings > Model settings follow it.
    if (window.refreshSampling) window.refreshSampling();
  }

  function row(label, right, onClick, disabled, mark) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "lm-row" + (mark ? " " + mark : "");
    const l = document.createElement("span");
    l.textContent = label;
    const r = document.createElement("span");
    r.className = "lm-right";
    r.textContent = right || "";
    b.append(l, r);
    b.disabled = !!disabled;
    if (onClick) b.addEventListener("click", onClick);
    return b;
  }

  function closeMenu() { menu.classList.add("hidden"); }

  function paintMenu() {
    menu.textContent = "";
    if (!st) return;
    const writing = typeof generating !== "undefined" && generating;
    const run = st.running;
    if (st.error) { const p = document.createElement("div"); p.className = "lm-text bad"; p.textContent = st.error; menu.appendChild(p); }
    const back = settings.lastUnloaded;
    if (!run && back && st.launchers.some((l) => l.id === back.id)) {
      menu.appendChild(row("Load " + back.name + " again", "unloaded earlier", () => pick(back.id), writing, "on"));
    }
    for (const l of st.launchers) {
      const loaded = !!run && run.id === l.id;
      menu.appendChild(row(l.name, loaded ? "loaded" : (run ? "switch" : "load"), () => pick(l.id), loaded || writing, loaded ? "on" : ""));
    }
    if (run && run.ours) {
      const free = row((isMac() ? "Free the memory: unload " : "Free the GPU: unload ") + (run.name || "the loaded model"), "", unload, writing);
      free.title = (isMac() ? "Takes the model out of memory, for another app for example." : "Takes the model off the graphics card, for a game for example.") + " It comes back from this menu with one click.";
      menu.appendChild(free);
    } else if (run) {
      const p = document.createElement("div");
      p.className = "lm-text";
      p.textContent = "Port " + st.port + " is used by " + (run.image || "another program") + ".";
      menu.appendChild(p);
    }
    if (writing) {
      const p = document.createElement("div");
      p.className = "lm-text";
      p.textContent = "Wait for the reply to finish, or press Stop, to change the model.";
      menu.appendChild(p);
    }
    for (const w of st.warnings || []) { const p = document.createElement("div"); p.className = "lm-text"; p.textContent = "launchers.json: " + w; menu.appendChild(p); }
    const sep = document.createElement("div");
    sep.className = "lm-sep";
    menu.append(sep, row("Edit the list...", "", async () => { closeMenu(); const r = await api.openFile(); if (r && !r.ok) toast(r.error); }));
  }

  async function pick(id) {
    closeMenu();
    setNote("");
    const r = await api.start(id);
    if (r.ok) touch();
    if (r.ok && r.already) { toast("That model is already loaded"); resync(st && st.port); return; }
    if (!r.ok && !r.cancelled) setNote(r.error, "bad");
    refresh();
  }

  async function unload() {
    closeMenu();
    setNote("");
    const was = st && st.running ? { id: st.running.id, name: st.running.name } : null;
    const r = await api.stop();
    if (r.ok && !r.already) remember(was);
    if (!r.ok && !r.cancelled) setNote(r.error, "bad");
    refresh();
  }

  btn.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (!menu.classList.contains("hidden")) { closeMenu(); return; }
    await refresh();
    paintMenu();
    menu.classList.remove("hidden");
  });
  document.addEventListener("click", (e) => { if (!menu.contains(e.target) && e.target !== btn) closeMenu(); });
  // Esc closes the menu and nothing else. renderer.js's own Esc handler (which stops the reply
  // when no dialog is open) runs after this one, as this listens on the way down, and leaves the
  // key alone when it is marked as handled.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || menu.classList.contains("hidden") || e.isComposing || e.keyCode === 229) return; // the Esc of an input method is not ours
    closeMenu();
    e.preventDefault();
  }, true);

  // Switching to a launcher for another part of the page (Compare): resolves true once that model
  // is loaded and connected, false when the user said Cancel, or the load failed.
  let waiter = null;
  const settle = (ok) => { if (waiter) { const w = waiter; waiter = null; w(ok); } };
  async function switchTo(id) {
    if (waiter) return false;
    const r = await api.start(id);
    if (r.ok || r.already) touch();
    if (r.already) return true;
    if (!r.ok) { if (!r.cancelled) setNote(r.error, "bad"); refresh(); return false; }
    return new Promise((resolve) => { waiter = resolve; });
  }
  async function list() {
    await refresh();
    return st && st.supported ? st.launchers.map((l) => ({ id: l.id, name: l.name, loaded: !!(st.running && st.running.id === l.id) })) : [];
  }

  api.onState(async (e) => {
    if (busyPhase(e.phase)) {
      setNote("");
      setStatus("wait", e.message);
      st = Object.assign(st || { supported: true, launchers: [{}], warnings: [] }, { phase: e.phase, message: e.message });
      paintButton();
      return;
    }
    if (e.phase === "ready") { setNote(""); touch(); await resync(e.port); toast(e.message); settle(true); }
    else if (e.phase === "unloaded") { setNote(""); await resync(e.port); toast(e.message); }
    else if (e.phase === "failed") { setNote(e.message, "bad"); await resync(e.port); settle(false); }
    await refresh();
  });

  // Settings > Local models: the way to the file, also when there are no launchers yet.
  const card = document.getElementById("settingsCard");
  const doneRow = card && card.querySelector(".btnrow.end");
  if (card && doneRow) {
    const sec = document.createElement("div");
    sec.className = "upd-section";
    sec.innerHTML =
      '<div class="upd-title">Local models</div>' +
      '<p class="upd-text" id="launchIntro">The Models button in the top bar loads, switches and unloads a model by running the launcher scripts listed in launchers.json.</p>' +
      '<label class="idle-row">Unload the model after <input type="number" id="idleMin" min="0" max="1440" step="5" /> minutes without chatting (0 = never)</label>' +
      '<p class="upd-text" id="launchIdle">Frees the graphics card by itself, for a game for example. Only a model this app can load again is unloaded, and never while a reply is being written. Chatting with the same server from another program does not count as activity here; a model started outside this app (by the tray or a script) counts from the moment it appears.</p>' +
      '<div class="btnrow"><button type="button" id="launchEdit">Edit launchers.json</button></div>';
    card.insertBefore(sec, doneRow);
    settingsText = { intro: sec.querySelector("#launchIntro"), idle: sec.querySelector("#launchIdle") };
    const idleBox = sec.querySelector("#idleMin");
    idleBox.value = String(idleMinutes());
    idleBox.addEventListener("change", () => {
      const n = parseInt(idleBox.value, 10);
      settings.idleUnloadMin = Number.isFinite(n) && n > 0 ? Math.min(n, 1440) : 0;
      idleBox.value = String(settings.idleUnloadMin);
      saveSettings();
    });
    sec.querySelector("#launchEdit").addEventListener("click", async () => {
      const r = await api.openFile();
      if (r && !r.ok) toast(r.error);
      refresh();
    });
  }

  setInterval(() => { idleCheck(); }, 30000);
  window.idleCheck = idleCheck;
  window.Launchers = { list, switchTo };
  refresh();
})();
