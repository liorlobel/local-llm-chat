"use strict";
// Upgrading the app from its own GitHub releases, with electron-updater. Each release carries
// the installer, its blockmap and latest.yml (.github/workflows/release.yml). The app reads
// latest.yml to find a newer version, downloads the installer, checks it against the SHA-512
// in latest.yml, and installs it when the app closes, or at once with "Restart and update".
//
// Nothing is checked or downloaded unless the user asks (Settings > Updates). Only the
// installed Windows app can upgrade itself; a copy run from the source folder updates with git.
// The page cannot choose what is fetched: it only says check, download or restart.
//
// On a Mac the update is manual (mode "manual"): electron-updater's Mac updater hands the downloaded app to
// Squirrel.Mac, which refuses it unless the new and the running app have the same Developer ID signature, and
// a build signed ad hoc has none. So a Mac only checks (it reads latest-mac.yml from the release), says that a
// newer version exists, and the page opens the release page; nothing is downloaded or installed by the app.
// A build with a Developer ID can switch to updating itself by changing MAC_AUTO_UPDATE.
const MAC_AUTO_UPDATE = false;

// electron-updater's errors can carry whole HTTP responses: one short line for the user.
function shortError(e) {
  const msg = String((e && e.message) || e || "unknown error");
  const code = e && typeof e.code === "string" ? e.code : "";
  const network = msg.match(/net::ERR_[A-Z_]+|\b(?:ENOTFOUND|ENETUNREACH|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b/);
  if (network) return "GitHub could not be reached (" + network[0] + "). Check the internet connection.";
  if (/latest\.yml/i.test(msg) && /404/.test(msg)) {
    return "The newest release has no update information yet. Try again in a few minutes.";
  }
  if (/sha512 checksum mismatch/i.test(msg)) {
    return "The download did not match the release (checksum). Try again.";
  }
  // macOS: the same release has latest-mac.yml and a zip for the Mac (electron-updater gives the zip's error as a
  // code, not in the text), and the system checks the signature of what it installs.
  if (/latest-mac\.yml/i.test(msg) && (/404/.test(msg) || /cannot find/i.test(msg))) {
    return "The newest release has no update information yet. Try again in a few minutes.";
  }
  if (code === "ERR_UPDATER_ZIP_FILE_NOT_FOUND" || /ERR_UPDATER_ZIP_FILE_NOT_FOUND|ZIP file not provided/.test(msg)) {
    return "The newest release has no download for this Mac yet. Try again in a few minutes.";
  }
  if (/code signature|did not pass validation/i.test(msg)) {
    return "This build is not signed with a developer certificate, so macOS cannot update it in place. Download the new version from the releases page and drag it to Applications.";
  }
  if (/read-only volume|translocat/i.test(msg)) {
    return "macOS runs this copy from a protected place (the disk image or Downloads), so it cannot update it. Drag the app to Applications, open it from there and try again.";
  }
  const line = msg.split(/\r?\n/)[0].trim();
  return line.length > 200 ? line.slice(0, 200) + "..." : line;
}

const versionOf = (info) => (info && typeof info.version === "string" ? info.version : "");

// o: app (Electron's), load() giving electron-updater's autoUpdater (called on first use, so a
// source copy never loads it), send(state) to the page, isBusy() for a reply or tool still
// running, platform, and beforeInstall(): called right before the app closes to install (not
// in manual mode, which never installs).
function createUpdates(o) {
  const platform = o.platform || process.platform;
  const supported = !!o.app.isPackaged && (platform === "win32" || platform === "darwin");
  // "auto": check, download, restart. "manual": check only; the page opens the release page.
  const mode = platform === "darwin" && !MAC_AUTO_UPDATE ? "manual" : "auto";
  const why = supported ? "" : !o.app.isPackaged
    ? "This copy runs from its source folder, so it updates with git. The installed app updates here."
    : "Updating from the app works in the installed Windows app.";

  // phase: idle, checking, latest, available, downloading, ready or error.
  const s = { phase: "idle", version: "", percent: 0, error: "" };
  const state = () => Object.assign({ current: o.app.getVersion(), supported, why, platform, mode }, s);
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
    u.autoInstallOnAppQuit = mode === "auto"; // a downloaded update is installed when the app closes (never in manual mode: Squirrel would start)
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
    if (s.phase !== "available" || mode === "manual") return state();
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
    if (s.phase !== "ready" || installing || mode === "manual") return state();
    if (o.isBusy()) return Object.assign(state(), { busy: true });
    if (typeof o.beforeInstall === "function") o.beforeInstall();
    installing = true;
    get().quitAndInstall();
    return state();
  }

  return { state, check, download, install };
}

module.exports = { createUpdates, shortError };
