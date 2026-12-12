"use strict";
/* global copyText */
// Settings > Remote control: turn it on, choose how far it reaches, pair a phone with a code, and see
// or remove the devices that are paired (remote.js, in the main process, keeps all of it in
// remote.json). Nothing is kept here.
(function () {
  const api = window.api && window.api.remote;
  const card = document.getElementById("settingsCard");
  const doneRow = card && card.querySelector(".btnrow.end");
  if (!api || typeof api.get !== "function" || !card || !doneRow) return;

  const sec = document.createElement("div");
  sec.className = "upd-section";
  sec.id = "remoteSection";
  sec.innerHTML =
    '<div class="upd-title">Remote control</div>' +
    '<p class="upd-text">Use this app from your phone: see the chats, send a message, stop a reply, and allow or deny what the model wants to do. The chats and the tools stay on this PC; the phone is a second screen for this window, so this window and the model must be running. It is off until you turn it on, and it reaches only this PC, or your private network (Tailscale) if you choose that. It is never open to the internet.</p>' +
    '<label class="compress-label"><input id="remoteOn" type="checkbox" /> Allow remote control</label>' +
    '<div id="remoteBody">' +
    '<label class="rc-field">Reach <select id="remoteReach"><option value="local">This PC only (or behind tailscale serve)</option><option value="private">My private network (Tailscale)</option></select></label>' +
    '<label class="rc-field">Port <input id="remotePort" type="number" min="1024" max="65535" step="1" /></label>' +
    '<p class="upd-text" id="remoteNote"></p>' +
    '<div id="remoteUrls" class="rc-urls"></div>' +
    '<div class="rc-pair-opts">' +
    '<label class="compress-label"><input id="remoteTools" type="checkbox" checked /> A new device may allow or deny what the model wants to read, change or fetch</label>' +
    '<label class="compress-label"><input id="remoteCommands" type="checkbox" checked /> and may also allow commands to run on this PC</label>' +
    '</div>' +
    '<div class="btnrow"><button type="button" id="remotePair">Pair a device</button></div>' +
    '<div id="remotePairBox" class="rc-box hidden"></div>' +
    '<div id="remoteDevices" class="rc-devices"></div>' +
    '</div>';
  card.insertBefore(sec, doneRow);

  const $ = (id) => sec.querySelector("#" + id);
  let current = null;
  let tick = null;

  const when = (ms) => {
    if (!ms) return "never";
    const d = new Date(ms);
    return isNaN(d.getTime()) ? "" : d.toLocaleString();
  };
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };

  function abilities(tools, commands) {
    if (commands) return "chat; allow or deny reading, changing and fetching; allow commands";
    if (tools) return "chat; allow or deny reading, changing and fetching (not commands)";
    return "chat only (tool calls are answered on this PC)";
  }

  function paintUrls(s) {
    const box = $("remoteUrls");
    box.textContent = "";
    for (const url of s.urls || []) {
      const row = el("div", "rc-url");
      row.appendChild(el("code", "", url));
      const b = el("button", "", "Copy");
      b.type = "button";
      b.addEventListener("click", () => {
        try {
          if (typeof copyText === "function") copyText(url);
          else if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url);
          b.textContent = "Copied";
        } catch (e) { /* the address is shown to be typed */ }
      });
      row.appendChild(b);
      box.appendChild(row);
    }
  }

  function paintPairing(s) {
    const box = $("remotePairBox");
    box.textContent = "";
    if (!s.pairing) { box.classList.add("hidden"); return; }
    box.classList.remove("hidden");
    const left = Math.max(0, Math.round((s.pairing.expires - Date.now()) / 1000));
    box.appendChild(el("div", "rc-code", s.pairing.code));
    const where = (s.urls || []).filter((u) => !/127\.0\.0\.1/.test(u));
    box.appendChild(el("p", "upd-text", "On the phone, open " + (where.length ? where.join(" or ") : (s.urls || [])[0] || "the address above") + " and enter this code. It works once, for " + Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0") + " more minutes, and for five tries."));
    box.appendChild(el("p", "upd-text", "This device will be able to: " + abilities(s.pairing.tools, s.pairing.commands) + "."));
    const cancel = el("button", "", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", () => { api.cancelPair().then(paint, () => {}); });
    box.appendChild(cancel);
  }

  function paintDevices(s) {
    const box = $("remoteDevices");
    box.textContent = "";
    const list = s.devices || [];
    if (!list.length) { box.appendChild(el("p", "upd-text", "No device is paired.")); return; }
    for (const d of list) {
      const row = el("div", "rc-device");
      const info = el("div", "rc-device-info");
      info.appendChild(el("div", "rc-device-name", d.name + (d.online ? "  (connected)" : "")));
      info.appendChild(el("div", "upd-text", "Paired " + when(d.createdAt) + ", last seen " + when(d.lastSeen) + ". May: " + abilities(d.tools, d.commands) + "."));
      const rm = el("button", "", "Remove");
      rm.type = "button";
      rm.title = "This device is signed out at once and has to be paired again";
      rm.addEventListener("click", () => { api.revoke(d.id).then(paint, () => {}); });
      row.append(info, rm);
      box.appendChild(row);
    }
    if (list.length > 1) {
      const all = el("button", "", "Remove all");
      all.type = "button";
      all.addEventListener("click", () => { api.revokeAll().then(paint, () => {}); });
      box.appendChild(all);
    }
  }

  function paint(s) {
    if (!s || typeof s !== "object") return;
    current = s;
    $("remoteOn").checked = !!s.enabled;
    $("remoteBody").classList.toggle("hidden", !s.enabled);
    $("remoteReach").value = s.reach === "private" ? "private" : "local";
    if (document.activeElement !== $("remotePort")) $("remotePort").value = String(s.port || "");
    $("remoteCommands").disabled = !$("remoteTools").checked;
    let note = "";
    if (s.enabled && s.error) note = s.error;
    else if (s.enabled && !s.running) note = "Starting...";
    else if (s.enabled && s.reach === "private" && !(s.tailnet || []).length) note = "No Tailscale address (100.x.x.x) was found on this PC. Install Tailscale here and on the phone and sign in to both; the address appears here when it is up. Until then only this PC can reach it.";
    else if (s.enabled) note = (s.clients ? s.clients + " page" + (s.clients === 1 ? " is" : "s are") + " open. " : "") + (s.up ? "" : "The app window is not ready yet.");
    $("remoteNote").textContent = note;
    paintUrls(s);
    paintPairing(s);
    paintDevices(s);
    $("remotePair").disabled = !s.enabled || !s.running;
    // The code counts down.
    if (s.pairing && !tick) tick = setInterval(() => { if (current && current.pairing && current.pairing.expires > Date.now()) paintPairing(current); else { clearInterval(tick); tick = null; refresh(); } }, 1000);
    if (!s.pairing && tick) { clearInterval(tick); tick = null; }
  }

  async function refresh() {
    try { paint(await api.get()); } catch (e) { /* no main process: nothing to show */ }
  }
  async function change(patch) {
    try { paint(await api.set(patch)); } catch (e) { /* the box stays as it was */ }
  }

  $("remoteOn").addEventListener("change", () => change({ enabled: $("remoteOn").checked }));
  $("remoteReach").addEventListener("change", () => change({ reach: $("remoteReach").value }));
  $("remotePort").addEventListener("change", () => {
    const n = Number($("remotePort").value);
    if (Number.isInteger(n) && n >= 1024 && n <= 65535) change({ port: n });
    else if (current) $("remotePort").value = String(current.port);
  });
  $("remoteTools").addEventListener("change", () => { $("remoteCommands").disabled = !$("remoteTools").checked; });
  $("remotePair").addEventListener("click", async () => {
    try {
      const r = await api.pair({ tools: $("remoteTools").checked, commands: $("remoteTools").checked && $("remoteCommands").checked });
      if (r && r.ok === false) { $("remoteNote").textContent = r.error || "Could not start pairing."; return; }
      await refresh();
    } catch (e) { /* the note stays as it was */ }
  });

  if (typeof api.onState === "function") api.onState((s) => paint(s));
  const open = document.getElementById("settingsBtn");
  if (open) open.addEventListener("click", refresh);
  window.RemoteUI = { refresh };
  refresh();
})();
