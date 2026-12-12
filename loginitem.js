"use strict";
// "Open at login": what main.js hands to Electron's login-item calls, and how it reads the answer.
// On Windows the entry carries an argument (--hidden) that makes the app start in the tray, and is read
// back only with the same arguments. On a Mac, Electron 45 ignores arguments (args and path are for
// Windows) and registers the app with the system's login items (SMAppService); what comes back is a
// status instead: 'enabled', 'requires-approval' (the user must allow it in System Settings), 'not-registered'
// or 'not-found'. The app therefore opens VISIBLE at login on a Mac: a hidden start with no menu-bar item
// would leave the app out of reach.

// The argument of the login item on Windows and Linux: the app starts hidden, in the tray.
const LOGIN_ARGS = ["--hidden"];

const MOVE_FIRST = "Move Local LLM Chat to the Applications folder first.";
const APPROVE = "Allow it in System Settings > General > Login Items.";

// What setLoginItemSettings gets.
function loginSettingsFor(platform, enabled) {
  if (platform === "darwin") return { openAtLogin: !!enabled };
  return { openAtLogin: !!enabled, args: LOGIN_ARGS.slice() };
}

// What getLoginItemSettings gets: the arguments the entry was written with (Windows), nothing on a Mac.
function loginQueryFor(platform) {
  return platform === "darwin" ? {} : { args: LOGIN_ARGS.slice() };
}

// What getLoginItemSettings answered, as { enabled, status }. The status is a Mac thing; elsewhere "".
function readLogin(platform, settings) {
  const s = settings && typeof settings === "object" ? settings : {};
  const enabled = !!s.openAtLogin;
  if (platform !== "darwin") return { enabled, status: "" };
  return { enabled, status: typeof s.status === "string" && s.status ? s.status : enabled ? "enabled" : "not-registered" };
}

// A Mac's login item belongs to the copy in /Applications (a copy run from the disk image or from Downloads is
// moved around by the system, and its registration does not hold). The sentence to show when turning it on has to
// wait; "" otherwise. inApplications is undefined when it cannot be told, which is not a reason to refuse.
function moveFirst(platform, enabled, inApplications) {
  return platform === "darwin" && enabled === true && inApplications === false ? MOVE_FIRST : "";
}

// The sentence to show while the system waits for the user's approval; "" otherwise.
function approvalText(platform, status) {
  return platform === "darwin" && status === "requires-approval" ? APPROVE : "";
}

module.exports = { LOGIN_ARGS, MOVE_FIRST, APPROVE, loginSettingsFor, loginQueryFor, readLogin, moveFirst, approvalText };
