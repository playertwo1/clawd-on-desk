"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("resumeSessionAPI", {
  getConfig: () => ipcRenderer.invoke("resume-session-dialog:get-config"),
  submit: (sessionId) => ipcRenderer.send("resume-session-dialog:submit", sessionId),
  cancel: () => ipcRenderer.send("resume-session-dialog:cancel"),
});
