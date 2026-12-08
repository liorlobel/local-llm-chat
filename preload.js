const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  detect: (preferredUrl) => ipcRenderer.invoke("app:detect", preferredUrl || ""),
  probe: (url) => ipcRenderer.invoke("app:probe", url || ""),
  startChat: (payload) => ipcRenderer.invoke("chat:start", payload),
  stopChat: (id) => ipcRenderer.invoke("chat:stop", id),
  onToken: (cb) => ipcRenderer.on("chat-token", (_e, d) => cb(d)),
  onDone: (cb) => ipcRenderer.on("chat-done", (_e, d) => cb(d)),
  onError: (cb) => ipcRenderer.on("chat-error", (_e, d) => cb(d)),
  exportChat: (payload) => ipcRenderer.invoke("export:chat", payload),
  onUI: (cb) => ipcRenderer.on("ui:event", (e, d) => cb(d)),
});