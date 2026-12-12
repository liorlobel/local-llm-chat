"use strict";
// The application menu, as a template for each platform (main.js passes the one for the platform it
// runs on to Menu.buildFromTemplate). Windows and Linux get the menu the app always had. On a Mac the
// first menu is the application menu, whose title macOS replaces with the app's name, so the Windows
// template there would put New Chat, Export and Quit under the app's name and leave out About, Hide,
// Cmd+, (Settings), Cmd+W, the Window menu and Help.
//
// ctx: sendUI(cmd) sends a command to the page (its ui:event), zoom { in, out, reset } change the text
// size, appName is the name shown on a Mac, openExternal(url) opens a link in the browser.

const REPO_URL = "https://github.com/liorlobel/local-llm-chat";

// win32 and linux: the template the app had before there was a Mac one. Do not edit it for a Mac.
function windowsTemplate(ctx) {
  return [
    {
      label: "&File",
      submenu: [
        { label: "New Chat", accelerator: "CmdOrCtrl+N", click: () => ctx.sendUI("newChat") },
        { label: "Export Chat", accelerator: "CmdOrCtrl+E", click: () => ctx.sendUI("export") },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "&Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "&View",
      submenu: [
        { label: "Search Chats", accelerator: "CmdOrCtrl+K", click: () => ctx.sendUI("search") },
        { label: "Find in Chat", accelerator: "CmdOrCtrl+F", click: () => ctx.sendUI("find") },
        { type: "separator" },
        { role: "reload", accelerator: "F5" },
        { role: "toggleDevTools" },
        { role: "togglefullscreen" },
        { type: "separator" },
        // The keys are read in createWindow (zoom.js), so that they work as the page's own too.
        { label: "Bigger Text", accelerator: "CmdOrCtrl+Plus", registerAccelerator: false, click: () => ctx.zoom.in() },
        { label: "Smaller Text", accelerator: "CmdOrCtrl+-", registerAccelerator: false, click: () => ctx.zoom.out() },
        { label: "Normal Text Size", accelerator: "CmdOrCtrl+0", registerAccelerator: false, click: () => ctx.zoom.reset() },
      ],
    },
  ];
}

// macOS. The menu owns the keys that mean something here (Cmd+N, +E, +K, +F, +, and the text size), and
// roles give the standard items their native look and keys. Two things differ from the Windows menu on
// purpose: the zoom items have no registerAccelerator:false (Electron supports that flag on Windows and
// Linux only, so the menu is what takes Cmd+Plus (which is Cmd+Shift+=), Cmd+- and Cmd+0, and the page reads only
// the key the menu does not take, Cmd+= with no Shift: main.js), and reload is the role's own Cmd+R (F5 is a
// media key on a Mac keyboard).
function macTemplate(ctx) {
  return [
    {
      label: ctx.appName,
      submenu: [
        { role: "about" },
        { type: "separator" },
        { label: "Settings...", accelerator: "CmdOrCtrl+,", click: () => ctx.sendUI("settings") },
        { label: "Check for Updates...", click: () => ctx.sendUI("checkUpdates") },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "File",
      submenu: [
        { label: "New Chat", accelerator: "CmdOrCtrl+N", click: () => ctx.sendUI("newChat") },
        { label: "Export Chat", accelerator: "CmdOrCtrl+E", click: () => ctx.sendUI("export") },
        { type: "separator" },
        { role: "close" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "pasteAndMatchStyle" },
        { role: "delete" },
        { role: "selectAll" },
        { type: "separator" },
        // The user's own switches for what macOS does to typed text (smart quotes, dashes): the roles
        // only flip that setting, the page cannot set it for them.
        {
          label: "Substitutions",
          submenu: [
            { role: "showSubstitutions" },
            { role: "toggleSmartQuotes" },
            { role: "toggleSmartDashes" },
            { role: "toggleTextReplacement" },
          ],
        },
        { label: "Speech", submenu: [{ role: "startSpeaking" }, { role: "stopSpeaking" }] },
      ],
    },
    {
      label: "View",
      submenu: [
        { label: "Search Chats", accelerator: "CmdOrCtrl+K", click: () => ctx.sendUI("search") },
        { label: "Find in Chat", accelerator: "CmdOrCtrl+F", click: () => ctx.sendUI("find") },
        { label: "Models", click: () => ctx.sendUI("models") },
        { type: "separator" },
        { role: "reload" },
        { role: "toggleDevTools" },
        { role: "togglefullscreen" },
        { type: "separator" },
        { label: "Bigger Text", accelerator: "CmdOrCtrl+Plus", click: () => ctx.zoom.in() },
        { label: "Smaller Text", accelerator: "CmdOrCtrl+-", click: () => ctx.zoom.out() },
        { label: "Normal Text Size", accelerator: "CmdOrCtrl+0", click: () => ctx.zoom.reset() },
      ],
    },
    { role: "windowMenu" },
    { role: "help", submenu: [{ label: "Local LLM Chat on GitHub", click: () => ctx.openExternal(REPO_URL) }] },
  ];
}

function buildMenuTemplate(platform, ctx) {
  return platform === "darwin" ? macTemplate(ctx) : windowsTemplate(ctx);
}

// macOS: a right click has no menu unless one is made (Windows' own context menu is the page's, and a Mac's is not).
// params is Electron's context-menu parameters. Text that can be edited gets the editing commands, selected text
// Copy, and a link Copy Link (never Open: the page shows links and does not follow them). ctx.copyText(text) puts
// text on the clipboard. An empty list means no menu.
function contextMenuTemplate(params, ctx) {
  const p = params || {};
  const items = [];
  if (p.isEditable) {
    items.push({ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "pasteAndMatchStyle" }, { role: "selectAll" });
  } else if (p.selectionText) {
    items.push({ role: "copy" });
  }
  if (typeof p.linkURL === "string" && p.linkURL) {
    if (items.length) items.push({ type: "separator" });
    items.push({ label: "Copy Link", click: () => ctx.copyText(p.linkURL) });
  }
  return items;
}

module.exports = { buildMenuTemplate, contextMenuTemplate, REPO_URL };
