"use strict";
// Loads main.js under plain Node with a stand-in for the "electron" module, so the
// main-process logic (IPC handlers, server detection, streaming) can be tested
// without launching Electron.

const Module = require("module");
const path = require("path");
const os = require("os");
const fs = require("fs");

function loadMain() {
  const sent = [];            // every webContents.send(channel, data), in order
  const handlers = new Map(); // ipcMain.handle registrations
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "llmchat-test-"));

  class BrowserWindow {
    constructor() {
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
    static getAllWindows() { return []; }
  }

  const electron = {
    app: { getPath: () => userData, whenReady: () => Promise.resolve(), on() {}, quit() {} },
    BrowserWindow,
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
    invoke(channel, ...args) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error("no ipcMain handler registered for " + channel);
      return fn({}, ...args);
    },
    // main.js creates its window in app.whenReady().then(...); wait one turn for that.
    ready: new Promise((resolve) => setImmediate(resolve)),
  };
}

module.exports = { loadMain };
