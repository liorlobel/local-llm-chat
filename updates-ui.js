"use strict";
// Settings > Updates: shows what the main process (updates.js) knows about newer versions and
// asks it to check, download or restart. Nothing happens unless a button is pressed.
/* global generating, storeSettings */
(function () {
  const card = document.getElementById("settingsCard");
  const doneRow = card && card.querySelector(".btnrow.end");
  const api = window.api;
  if (!card || !doneRow || !api || !api.getUpdate) return;

  const section = document.createElement("div");
  section.className = "upd-section";
  section.innerHTML =
    '<div class="upd-title">Updates</div>' +
    '<p class="upd-text" id="updText"></p>' +
    '<div class="btnrow">' +
    '<button type="button" id="updCheck" class="hidden">Check for updates</button>' +
    '<button type="button" id="updDownload" class="hidden">Download</button>' +
    '<button type="button" id="updInstall" class="hidden">Restart and update</button>' +
    "</div>";
  card.insertBefore(section, doneRow); // just above Done, after the Tools section

  const byId = (id) => section.querySelector("#" + id);
  const text = byId("updText");
  const checkBtn = byId("updCheck");
  const downloadBtn = byId("updDownload");
  const installBtn = byId("updInstall");

  const lines = {
    idle: () => "",
    checking: () => "Checking...",
    latest: () => "This is the latest version.",
    available: (s) => "Version " + s.version + " is available.",
    downloading: (s) => "Downloading version " + s.version + ": " + s.percent + "%",
    ready: (s) => "Version " + s.version + " is ready. It installs when you close the app.",
    error: (s) => "Could not update: " + s.error,
  };

  function show(s) {
    if (!s) return;
    const detail = s.supported ? (lines[s.phase] || lines.idle)(s) : s.why;
    text.textContent = ("Version " + s.current + ". " + detail).trim();
    checkBtn.classList.toggle("hidden", !s.supported || ["available", "downloading", "ready"].includes(s.phase));
    checkBtn.disabled = s.phase === "checking";
    downloadBtn.classList.toggle("hidden", !s.supported || s.phase !== "available");
    installBtn.classList.toggle("hidden", !s.supported || s.phase !== "ready");
  }

  const busyLine = "A reply or a tool is still running. Wait for it, or press Stop, then restart.";
  checkBtn.addEventListener("click", () => { api.checkUpdate().then(show); });
  downloadBtn.addEventListener("click", () => { api.downloadUpdate().then(show); });
  installBtn.addEventListener("click", async () => {
    // A reply or an approval card in progress would be cut off by the restart.
    if (typeof generating !== "undefined" && generating) { text.textContent = busyLine; return; }
    // This button is inside Settings: keep what was typed there before the app closes.
    if (typeof storeSettings === "function") storeSettings();
    const s = await api.installUpdate();
    if (s && s.busy) text.textContent = busyLine;
  });

  api.onUpdate(show);
  // Also called each time Settings opens, so an old "still running" line does not stay.
  window.refreshUpdates = () => api.getUpdate().then(show);
  window.refreshUpdates();
})();
