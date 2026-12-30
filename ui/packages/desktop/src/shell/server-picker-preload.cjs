// Sandboxed preload loaded ONLY by the main process's native server picker modal (UI-2163, UI-2164).
// Never attached to daemon windows or widget web views; tokens never cross this boundary.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld(
  "omfpServerPicker",
  Object.freeze({
    list: () => ipcRenderer.invoke("omfp:picker:list"),
    select: (id, mode) =>
      ipcRenderer.invoke("omfp:picker:select", String(id), mode === "window" || mode === "focus" ? mode : "switch"),
    add: (name, url) => ipcRenderer.invoke("omfp:picker:add", String(name), String(url)),
    remove: (id) => ipcRenderer.invoke("omfp:picker:remove", String(id)),
    onStatus: (listener) => {
      if (typeof listener !== "function") return;
      ipcRenderer.on("omfp:picker:status", (_event, probe) => listener(probe));
    },
    close: () => ipcRenderer.send("omfp:picker:close"),
  }),
);
