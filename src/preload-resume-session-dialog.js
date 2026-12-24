"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("resumeSessionDialog", {
  ready() {
    ipcRenderer.send("resume-session-dialog:ready");
  },
  onState(callback) {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("resume-session-dialog:state", listener);
    return () => ipcRenderer.removeListener("resume-session-dialog:state", listener);
  },
  submit(value) {
    ipcRenderer.send("resume-session-dialog:result", typeof value === "string" ? value : null);
  },
});
