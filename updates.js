"use strict";
// Upgrading the app from its own GitHub releases, with electron-updater. Each release carries
// the installer, its blockmap and latest.yml (.github/workflows/release.yml). The app reads
// latest.yml to find a newer version, downloads the installer, checks it against the SHA-512
// in latest.yml, and installs it when the app closes, or at once with "Restart and update".
//
// Nothing is checked or downloaded unless the user asks (Settings > Updates). Only the
// installed Windows app can upgrade itself; a copy run from the source folder updates with git.
// The page cannot choose what is fetched: it only says check, download or restart.

// electron-updater's errors can carry whole HTTP responses: one short line for the user.
function shortError(e) {
  const msg = String((e && e.message) || e || "unknown error");
  const network = msg.match(/net::ERR_[A-Z_]+|\b(?:ENOTFOUND|ENETUNREACH|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b/);
  if (network) return "GitHub could not be reached (" + network[0] + "). Check the internet connection.";
  if (/latest\.yml/i.test(msg) && /404/.test(msg)) {
    return "The newest release has no update information yet. Try again in a few minutes.";
  }
  if (/sha512 checksum mismatch/i.test(msg)) {
    return "The download did not match the release (checksum). Try again.";
  }
  const line = msg.split(/\r?\n/)[0].trim();
  return line.length > 200 ? line.slice(0, 200) + "..." : line;
}

const versionOf = (info) => (info && typeof info.version === "string" ? info.version : "");

// o: app (Electron's), load() giving electron-updater's autoUpdater (called on first use, so a
// source copy never loads it), send(state) to the page, isBusy() for a reply or tool still
// running, and platform.
function createUpdates(o) {
  const platform = o.platform || process.platform;
  const supported = !!o.app.isPackaged && platform === "win32";
  const why = supported ? "" : !o.app.isPackaged
    ? "This copy runs from its source folder, so it updates with git. The installed app updates here."
    : "Updating from the app works in the installed Windows app.";

  // phase: idle, checking, latest, available, downloading, ready or error.
  const s = { phase: "idle", version: "", percent: 0, error: "" };
  const state = () => Object.assign({ current: o.app.getVersion(), supported, why }, s);
  const set = (patch) => {
    Object.assign(s, patch);
    o.send(state());
  };

  let updater = null;
  let installing = false;
  function get() {
    if (updater) return updater;
    const u = o.load();
    u.autoDownload = false;        // only when the user presses Download
    u.autoInstallOnAppQuit = true; // a downloaded update is installed when the app closes
    u.on("update-available", (info) => set({ phase: "available", version: versionOf(info), error: "" }));
    u.on("update-not-available", () => set({ phase: "latest", version: "", error: "" }));
    u.on("download-progress", (p) => {
      const percent = Math.max(0, Math.min(100, Math.floor(Number(p && p.percent) || 0)));
      if (s.phase === "downloading" && percent !== s.percent) set({ percent });
    });
    u.on("update-downloaded", (info) => set({ phase: "ready", version: versionOf(info) || s.version, percent: 100, error: "" }));
    u.on("error", (e) => {
      installing = false;
      set({ phase: "error", error: shortError(e) });
    });
    updater = u;
    return u;
  }

  async function check() {
    if (!supported || s.phase === "checking" || s.phase === "downloading" || s.phase === "ready") return state();
    set({ phase: "checking", version: "", percent: 0, error: "" });
    try {
      const result = await get().checkForUpdates();
      // The events above have answered by now; this covers an updater that gave none.
      if (s.phase === "checking") {
        if (result && result.isUpdateAvailable) set({ phase: "available", version: versionOf(result.updateInfo) });
        else if (result) set({ phase: "latest" });
        else set({ phase: "error", error: "Updating is not available in this copy." });
      }
    } catch (e) {
      set({ phase: "error", error: shortError(e) });
    }
    return state();
  }

  async function download() {
    if (s.phase !== "available") return state();
    set({ phase: "downloading", percent: 0, error: "" });
    try {
      await get().downloadUpdate();
      if (s.phase === "downloading") set({ phase: "ready", percent: 100 });
    } catch (e) {
      set({ phase: "error", error: shortError(e) });
    }
    return state();
  }

  // Closes the app, runs the installer and starts the new version. Refused while a reply or a
  // tool is running, since the installer would cut it off.
  function install() {
    // Once only: a second quitAndInstall would make electron-updater run the installer twice.
    if (s.phase !== "ready" || installing) return state();
    if (o.isBusy()) return Object.assign(state(), { busy: true });
    installing = true;
    get().quitAndInstall();
    return state();
  }

  return { state, check, download, install };
}

module.exports = { createUpdates, shortError };
