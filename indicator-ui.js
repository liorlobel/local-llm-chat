"use strict";
// Settings > Local models > Status icon: the options of the icon in the system tray (indicator.js
// does the work in the main process; this only shows the options and sends the change). Nothing
// is saved here: the main process keeps them in indicator.json.
//
// On a Mac the same section says "menu bar" for "system tray", leaves out the graphics rows (an
// element with data-os="win32" is hidden there) and has the words of MAC_TEXT in the elements that
// carry data-os-text. The text of those elements is the Windows text until a Mac asks for the other.
(function () {
  const api = window.api && window.api.indicator;
  const card = document.getElementById("settingsCard");
  const doneRow = card && card.querySelector(".btnrow.end");
  if (!api || !card || !doneRow) return;

  // The words that differ on a Mac, by the data-os-text of the element that holds them.
  const MAC_TEXT = {
    title: "Status icon in the menu bar",
    tray: "Show the status icon in the menu bar",
    login: "Open at login (installed app only)",
    notices: "Show desktop notices (model loaded, server stopped)",
    legend: "The icon: a ring = stopped, a half-filled ring = loading, a green disc = ready (a white dot while it answers), a red triangle = something else uses the port. Click it for the models of launchers.json. Desktop notices need the signed app and your permission (System Settings > Notifications); the newest one is also the first line of the icon's menu.",
  };
  const APPROVE = "Approve it in System Settings > General > Login Items.";
  // Read when it is needed: the page's Platform can be set after this file has run (as a test does).
  const isMac = (s) => { const P = window.Platform || null; return P ? !!P.isMac : !!(s && s.platform === "darwin"); };

  const sec = document.createElement("div");
  sec.className = "upd-section";
  sec.id = "indicatorSection";
  sec.innerHTML =
    '<div class="upd-title" data-os-text="title">Status icon in the system tray</div>' +
    '<p class="upd-text" id="indStatus"></p>' +
    '<label class="idle-row"><input type="checkbox" id="indTray" /> <span data-os-text="tray">Show the status icon in the system tray</span></label>' +
    '<label class="idle-row" data-os="win32"><input type="checkbox" id="indKeep" /> Keep running in the tray when the window is closed</label>' +
    '<label class="idle-row"><input type="checkbox" id="indLogin" /> <span data-os-text="login">Start with Windows, hidden in the tray (installed app only)</span></label>' +
    '<p class="upd-text hidden" id="indLoginNote"></p>' +
    '<label class="idle-row"><input type="checkbox" id="indNotices" /> <span data-os-text="notices">Show desktop notices (model loaded, server stopped, memory warning)</span></label>' +
    '<p class="upd-text hidden" id="indLast"></p>' +
    '<label class="idle-row" data-os="win32"><input type="checkbox" id="indGpu" /> Move new apps to the Intel GPU while the model runs</label>' +
    '<label class="idle-row" data-os="win32">When the model is stopped, new apps may use <select id="indIdle">' +
    '<option value="Nvidia">the NVIDIA GPU</option><option value="Auto">the GPU Windows picks</option></select></label>' +
    '<p class="upd-text" data-os="win32">This changes NVIDIA\'s global "Preferred graphics processor" (as NVIDIA Control Panel does) while the icon is shown, so that the card\'s memory is the model\'s. Only apps started after a change are affected; the model itself is not. It is off until you tick it.</p>' +
    '<label class="idle-row" data-os="win32">Warn when GPU memory rises by <input type="number" id="indVram" min="0" max="100000" step="100" /> MB while the model is ready (0 = off)</label>' +
    '<p class="upd-text" data-os-text="legend">The icon: grey ring = stopped, amber = loading, green = ready (a white dot while it answers), red = something else uses the port. Click it for the models of launchers.json. It stays off while the separate LLM Tray program runs.</p>';
  card.insertBefore(sec, doneRow);

  const $ = (id) => sec.querySelector("#" + id);
  let current = null;

  function show(s) {
    if (!s || !s.settings) return;
    current = s;
    const c = s.settings;
    $("indTray").checked = !!c.tray;
    $("indKeep").checked = !!c.keepRunning;
    $("indNotices").checked = !!c.notices;
    $("indGpu").checked = !!c.gpuRouting;
    $("indIdle").value = c.gpuIdle;
    $("indIdle").disabled = !c.gpuRouting;
    $("indVram").value = String(c.vramWarnMiB);
    $("indLogin").checked = !!s.loginItem;
    $("indLogin").disabled = !s.packaged;
    $("indKeep").disabled = !c.tray;
    $("indGpu").disabled = !s.supported;
    const mac = isMac(s);
    for (const el of sec.querySelectorAll('[data-os="win32"]')) el.classList.toggle("hidden", mac);
    if (mac) for (const el of sec.querySelectorAll("[data-os-text]")) el.textContent = MAC_TEXT[el.getAttribute("data-os-text")];
    const approve = mac ? s.loginMessage || (s.loginItemStatus === "requires-approval" ? APPROVE : "") : "";
    $("indLoginNote").textContent = approve;
    $("indLoginNote").classList.toggle("hidden", !approve);
    const last = mac && s.lastNotice ? "Last notice: " + s.lastNotice : "";
    $("indLast").textContent = last;
    $("indLast").classList.toggle("hidden", !last);
    let text;
    if (!s.supported) text = mac ? "The status icon is not available on this system." : "The icon is for Windows.";
    else if (!c.tray) text = "The icon is off.";
    else if (s.blockedBy) text = "The separate LLM Tray program is running, so the icon here is off. Close it to use this one.";
    else if (!s.hasLaunchers) text = "No model is listed in launchers.json yet, so there is no icon. Use Edit launchers.json above to add one.";
    else if (s.shown && s.state === "other") text = "The icon is shown. " + (s.text ? s.text.charAt(0).toUpperCase() + s.text.slice(1) : "Another program uses the port") + ".";
    else if (s.shown) text = "The icon is shown. The model server is " + (s.text || "stopped") + ".";
    else text = "The icon is not shown.";
    $("indStatus").textContent = text;
  }

  async function send(patch) {
    try { show(await api.set(patch)); } catch (e) { /* the main process refused: the boxes stay as they were */ }
  }
  async function refresh() {
    try { show(await api.get()); } catch (e) { /* no main process: nothing to show */ }
  }

  $("indTray").addEventListener("change", () => send({ tray: $("indTray").checked }));
  $("indKeep").addEventListener("change", () => send({ keepRunning: $("indKeep").checked }));
  $("indNotices").addEventListener("change", () => send({ notices: $("indNotices").checked }));
  $("indGpu").addEventListener("change", () => send({ gpuRouting: $("indGpu").checked }));
  $("indIdle").addEventListener("change", () => send({ gpuIdle: $("indIdle").value }));
  $("indVram").addEventListener("change", () => {
    const n = parseInt($("indVram").value, 10);
    send({ vramWarnMiB: Number.isFinite(n) && n > 0 ? Math.min(n, 100000) : 0 });
  });
  $("indLogin").addEventListener("change", async () => {
    try { show(await api.login($("indLogin").checked)); } catch (e) { /* as above */ }
  });

  // The state changes while the window is open (the icon appears, the model loads): read it again
  // each time Settings opens.
  const open = document.getElementById("settingsBtn");
  if (open) open.addEventListener("click", refresh);
  window.Indicator = { refresh, current: () => current };
  refresh();
})();
