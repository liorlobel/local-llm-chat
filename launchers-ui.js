"use strict";
// The "Models" button in the top bar: load, switch and unload the local model by running the
// launcher scripts listed in launchers.json (launchers.js does the work in the main process; this
// only shows it). Settings > Local models opens that file.
/* global setServer, clearServer, setStatus, toast, server, generating */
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

  const busyPhase = (p) => p === "stopping" || p === "starting" || p === "loading";
  const portOf = (url) => { try { return Number(new URL(url).port) || 80; } catch (e) { return 0; } };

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
  }

  async function refresh() {
    try { st = await api.status(); } catch (e) { st = null; }
    paintButton();
    return st;
  }

  // After a load, an unload or a failure: connect to what is on the port now, or let go of what is gone.
  async function resync(port) {
    const found = port ? await window.api.probe("http://127.0.0.1:" + port) : null;
    if (found) setServer(found);
    else if (server && (!port || portOf(server.baseUrl) === port)) clearServer();
    else setStatus(server ? "ok" : "bad", server ? new URL(server.baseUrl).host : "No server");   // drop "Starting..."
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
    for (const l of st.launchers) {
      const loaded = !!run && run.id === l.id;
      menu.appendChild(row(l.name, loaded ? "loaded" : (run ? "switch" : "load"), () => pick(l.id), loaded || writing, loaded ? "on" : ""));
    }
    if (run && run.ours) {
      menu.appendChild(row("Unload " + (run.name || "the loaded model"), "", unload, writing));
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
    if (r.ok && r.already) { toast("That model is already loaded"); resync(st && st.port); return; }
    if (!r.ok && !r.cancelled) setNote(r.error, "bad");
    refresh();
  }

  async function unload() {
    closeMenu();
    setNote("");
    const r = await api.stop();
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
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeMenu(); });

  api.onState(async (e) => {
    if (busyPhase(e.phase)) {
      setNote("");
      setStatus("wait", e.message);
      st = Object.assign(st || { supported: true, launchers: [{}], warnings: [] }, { phase: e.phase, message: e.message });
      paintButton();
      return;
    }
    if (e.phase === "ready") { setNote(""); await resync(e.port); toast(e.message); }
    else if (e.phase === "unloaded") { setNote(""); await resync(e.port); toast(e.message); }
    else if (e.phase === "failed") { setNote(e.message, "bad"); await resync(e.port); }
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
      '<p class="upd-text">The Models button in the top bar loads, switches and unloads a model by running the launcher scripts listed in launchers.json.</p>' +
      '<div class="btnrow"><button type="button" id="launchEdit">Edit launchers.json</button></div>';
    card.insertBefore(sec, doneRow);
    sec.querySelector("#launchEdit").addEventListener("click", async () => {
      const r = await api.openFile();
      if (r && !r.ok) toast(r.error);
      refresh();
    });
  }

  refresh();
})();
