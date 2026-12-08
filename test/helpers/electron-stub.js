"use strict";
// Loads main.js under plain Node with a stand-in for the "electron" module, so the
// main-process logic (IPC handlers, server detection, streaming, menu, export) can be
// tested without launching Electron.

const Module = require("module");
const path = require("path");
const os = require("os");
const fs = require("fs");

function loadMain() {
  const sent = [];            // every webContents.send(channel, data), in order
  const handlers = new Map(); // ipcMain.handle registrations

  // app.getPath(name): separate temporary folders, so tests can tell them apart.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-test-"));
  const paths = {};
  for (const name of ["userData", "downloads", "home"]) {
    paths[name] = path.join(root, name);
    fs.mkdirSync(paths[name]);
  }

  let window = null;
  class BrowserWindow {
    constructor() {
      window = this;
      this.webContents = {
        setWindowOpenHandler() {},
        on() {},
        // JSON round trip: IPC hands the renderer a copy, never a shared object.
        send: (channel, data) => sent.push({ channel, data: JSON.parse(JSON.stringify(data)) }),
      };
    }
    maximize() {}
    loadFile() {}
    on() {}
    isDestroyed() { return false; }
    isMaximized() { return false; }
    getBounds() { return { x: 0, y: 0, width: 1100, height: 750 }; }
    static getAllWindows() { return window ? [window] : []; }
    static getFocusedWindow() { return window; }
    static fromWebContents(webContents) { return window && window.webContents === webContents ? window : null; }
  }

  // The application menu is kept as the template it was built from.
  let applicationMenu = null;
  const Menu = {
    buildFromTemplate: (template) => ({ template }),
    setApplicationMenu: (menu) => { applicationMenu = menu; },
    getApplicationMenu: () => applicationMenu,
  };

  // The native save dialog: records what it was asked and answers with whatever the
  // test put in saveDialog.answer (by default the user cancels).
  const saveDialog = { calls: [], answer: { canceled: true } };
  const dialog = {
    showSaveDialog: async (...args) => {
      saveDialog.calls.push(args[args.length - 1]);
      return typeof saveDialog.answer === "function" ? saveDialog.answer(args[args.length - 1]) : saveDialog.answer;
    },
  };

  const electron = {
    app: {
      getPath: (name) => {
        if (!paths[name]) throw new Error("app.getPath: no stand-in for " + name);
        return paths[name];
      },
      whenReady: () => Promise.resolve(),
      on() {},
      quit() {},
    },
    BrowserWindow,
    Menu,
    dialog,
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    shell: { openExternal() {} },
  };

  const realLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === "electron" ? electron : realLoad.call(this, request, ...rest);
  };
  try {
    require(path.join(__dirname, "..", "..", "main.js"));
  } finally {
    Module._load = realLoad;
  }

  return {
    sent,
    paths,
    saveDialog,
    // The template passed to Menu.setApplicationMenu(Menu.buildFromTemplate(...)).
    menuTemplate: () => (applicationMenu ? applicationMenu.template : null),
    invoke(channel, ...args) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error("no ipcMain handler registered for " + channel);
      return fn({ sender: window ? window.webContents : null }, ...args);
    },
    // main.js creates its window in app.whenReady().then(...); wait one turn for that.
    ready: new Promise((resolve) => setImmediate(resolve)),
  };
}

module.exports = { loadMain };
