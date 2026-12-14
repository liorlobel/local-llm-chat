const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("api", {
  // The system the app runs on ("win32", "darwin", "linux"), so that the page can word and key itself
  // for it (platform.js). A page that does not find it is a Windows page.
  platform: process.platform,
  detect: (preferredUrl) => ipcRenderer.invoke("app:detect", preferredUrl || ""),
  probe: (url) => ipcRenderer.invoke("app:probe", url || ""),
  // CONTEXT: the window, in tokens, the server gives a model (0 when it does not say).
  contextWindow: (q) => ipcRenderer.invoke("app:context", q),
  startChat: (payload) => ipcRenderer.invoke("chat:start", payload),
  stopChat: (id) => ipcRenderer.invoke("chat:stop", id),
  // INTERRUPT: hand words to a reply that is going on. It is not stopped; it carries the words
  // into the request this turn makes next. onInterrupt shows what went through in this window.
  interruptChat: (id, text) => ipcRenderer.invoke("chat:interrupt", id, text),
  onInterrupt: (cb) => ipcRenderer.on("chat-interrupt", (_e, d) => cb(d)),
  onToken: (cb) => ipcRenderer.on("chat-token", (_e, d) => cb(d)),
  onDone: (cb) => ipcRenderer.on("chat-done", (_e, d) => cb(d)),
  onError: (cb) => ipcRenderer.on("chat-error", (_e, d) => cb(d)),
  exportChat: (payload) => ipcRenderer.invoke("export:chat", payload),
  onUI: (cb) => ipcRenderer.on("ui:event", (e, d) => cb(d)),
  // The look the page has now ("light", "dark" or "system"), for the native parts of the window to follow on a Mac.
  setTheme: (mode) => ipcRenderer.invoke("app:set-theme", mode),
  // FILE-ACCESS: the model's tools (fileaccess-main.js): settings, the approval card's
  // look-ahead, runs and Stop. Folders are added only through the native picker that
  // addFileRoot opens in the main process.
  getFileAccess: () => ipcRenderer.invoke("tools:get"),
  setFileAccess: (patch) => ipcRenderer.invoke("tools:set", patch),
  addFileRoot: () => ipcRenderer.invoke("tools:add-root"),
  removeFileRoot: (folder) => ipcRenderer.invoke("tools:remove-root", folder),
  checkTool: (req) => ipcRenderer.invoke("tools:check", req),
  runTool: (req) => ipcRenderer.invoke("tools:run", req),
  cancelTool: (runId) => ipcRenderer.invoke("tools:cancel", runId),
  // Attaching a Word/Excel/PowerPoint file: the main process copies it into the app's
  // attachments folder and answers with its path, which the model then reads with read_docx
  // (and the xlsx/pptx readers when they arrive).
  importFile: (req) => ipcRenderer.invoke("tools:import-file", req),
  // The full path of a dropped or pasted file. File.path is gone from Electron's File, so
  // this is how the page learns where a file came from; it returns "" for a file with no
  // path (some pasted items), which the import refuses with a clear error.
  pathForFile: (file) => webUtils.getPathForFile(file),
  onNotice: (cb) => ipcRenderer.on("chat-notice", (_e, d) => cb(d)),
  // Upgrading the app (updates.js): its state, and check, download, restart.
  getUpdate: () => ipcRenderer.invoke("update:get"),
  checkUpdate: () => ipcRenderer.invoke("update:check"),
  downloadUpdate: () => ipcRenderer.invoke("update:download"),
  installUpdate: () => ipcRenderer.invoke("update:install"),
  // A Mac does not install an update itself: this opens the release page in the browser (the page cannot name another).
  openUpdatePage: () => ipcRenderer.invoke("update:open-page"),
  onUpdate: (cb) => ipcRenderer.on("update:state", (_e, d) => cb(d)),
  // Settings > Your chats, the files the tools replaced (copies made before each change) and
  // the Office files attached to messages. The page names a copy by the id the list gave it.
  fileBackups: {
    list: () => ipcRenderer.invoke("tools:backups"),
    restore: (id) => ipcRenderer.invoke("tools:restore-backup", id),
    show: (id) => ipcRenderer.invoke("tools:show-backup", id),
  },
  attachments: {
    list: () => ipcRenderer.invoke("tools:attachments"),
    remove: (names) => ipcRenderer.invoke("tools:delete-attachments", names),
  },
  // Where the chats are kept (store.js): read once at start, written after each change, plus
  // export, import and the backups list for Settings > Your data.
  storage: {
    load: () => ipcRenderer.sendSync("storage:load"),
    save: (key, text) => ipcRenderer.invoke("storage:save", key, text),
    saveSync: (key, text) => ipcRenderer.sendSync("storage:save-sync", key, text),
    backups: () => ipcRenderer.invoke("storage:backups"),
    readBackup: (name) => ipcRenderer.invoke("storage:read-backup", name),
    openFolder: () => ipcRenderer.invoke("storage:open-folder"),
    exportAll: (text) => ipcRenderer.invoke("storage:export-all", text),
    pickImport: () => ipcRenderer.invoke("storage:pick-import"),
  },
  // Loading models from the chat (launchers.js): what is loaded and what can be, and the
  // progress of a load or unload. Only a launcher's id goes to the main process; the script
  // it runs comes from launchers.json.
  launchers: {
    status: () => ipcRenderer.invoke("launchers:status"),
    start: (id) => ipcRenderer.invoke("launchers:start", id),
    stop: (opts) => ipcRenderer.invoke("launchers:stop", opts),
    openFile: () => ipcRenderer.invoke("launchers:open-file"),
    onState: (cb) => ipcRenderer.on("launcher:state", (_e, d) => cb(d)),
  },
  // The model this app was set up around (bundledmodel.js): what it needs and whether it is here,
  // the download that gets it into a folder the user chooses, and the progress of that download.
  // The model is not in the app (53 GB); only the recipe is. Nothing downloads unless asked.
  model: {
    inspect: (dir) => ipcRenderer.invoke("model:inspect", dir ? { dir } : {}),
    download: (opts) => ipcRenderer.invoke("model:download", opts || {}),
    pickDir: () => ipcRenderer.invoke("model:pick-dir"),
    onState: (cb) => ipcRenderer.on("model:state", (_e, d) => cb(d)),
  },
  // The status icon in the system tray (indicator.js): its settings for Settings > Local models.
  // The page can only switch the documented options; what the icon does is the main process's.
  // The key combination that brings the window up from anywhere (hotkey.js).
  hotkey: {
    get: () => ipcRenderer.invoke("hotkey:get"),
    set: (accelerator) => ipcRenderer.invoke("hotkey:set", accelerator),
  },
  // Remote control (remote.js): its Settings, and the page's end of the bridge to a paired phone (remote-bridge.js).
  remote: {
    get: () => ipcRenderer.invoke("remote:get"),
    set: (patch) => ipcRenderer.invoke("remote:set", patch),
    pair: (o) => ipcRenderer.invoke("remote:pair", o),
    cancelPair: () => ipcRenderer.invoke("remote:cancel-pair"),
    revoke: (id) => ipcRenderer.invoke("remote:revoke", id),
    revokeAll: () => ipcRenderer.invoke("remote:revoke-all"),
    onState: (cb) => ipcRenderer.on("remote:state", (_e, d) => cb(d)),
    ready: () => ipcRenderer.send("remote:ready"),
    publish: (view) => ipcRenderer.send("remote:publish", view),
    reply: (r) => ipcRenderer.send("remote:reply", r),
    onCommand: (cb) => ipcRenderer.on("remote:cmd", (_e, d) => cb(d)),
    onClients: (cb) => ipcRenderer.on("remote:clients", (_e, d) => cb(d)),
  },
  indicator: {
    get: () => ipcRenderer.invoke("indicator:get"),
    set: (patch) => ipcRenderer.invoke("indicator:set", patch),
    login: (on) => ipcRenderer.invoke("indicator:login", on),
  },
});