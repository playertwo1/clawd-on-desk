"use strict";

const defaultFs = require("fs");
const { createNtfyNotifyClient: defaultCreateNtfyNotifyClient } = require("./ntfy-notify-client");
const defaultNtfyNotifySettings = require("./ntfy-notify-settings");

function createNtfyNotifyMain(deps = {}) {
  const settingsController = deps.settingsController;
  const getUserDataDir = deps.getUserDataDir;
  const safeStorage = deps.safeStorage;
  const getLang =
    typeof deps.getLang === "function"
      ? deps.getLang
      : () => (settingsController && settingsController.get("lang")) || "en";
  const permLog = typeof deps.permLog === "function" ? deps.permLog : () => {};
  const broadcastSettingsWindow =
    typeof deps.broadcastSettingsWindow === "function" ? deps.broadcastSettingsWindow : () => {};
  const fs = deps.fs || defaultFs;
  const ntfyNotifySettings = deps.ntfyNotifySettings || defaultNtfyNotifySettings;
  const createNtfyNotifyClient = deps.createNtfyNotifyClient || defaultCreateNtfyNotifyClient;

  let ntfyNotifyClient = null;
  let ntfyTokenStore = null;

  function getNtfyNotifyPrefs() {
    return ntfyNotifySettings.normalizeNtfyNotify(settingsController.get("ntfyNotify"));
  }

  function getNtfyTokenStore() {
    if (!ntfyTokenStore) {
      ntfyTokenStore = ntfyNotifySettings.createNtfyTokenStore({
        safeStorage,
        fs,
        userDataDir: getUserDataDir(),
      });
    }
    return ntfyTokenStore;
  }

  function getNtfyNotifyToken() {
    return getNtfyTokenStore().readToken();
  }

  function getNtfyNotifyTokenInfo() {
    return getNtfyTokenStore().readMaskedToken();
  }

  function ntfyNotifyLog(level, message, meta = {}) {
    const parts = [`ntfy notify ${level}: ${message}`];
    if (meta && meta.errorClass) parts.push(`errorClass=${String(meta.errorClass).trim()}`);
    if (meta && meta.status) parts.push(`status=${Number(meta.status)}`);
    if (meta && meta.error) parts.push(String(meta.error).trim());
    const token = getNtfyNotifyToken();
    const secrets = ntfyNotifySettings.redactionSecretsForNtfy(token);
    for (const secret of secrets) {
      for (let i = 0; i < parts.length; i += 1) {
        parts[i] = String(parts[i]).split(secret).join("<redacted>");
      }
    }
    permLog(parts.filter(Boolean).join(" | "));
  }

  function getNtfyNotifyStatus() {
    const config = getNtfyNotifyPrefs();
    const ready = ntfyNotifySettings.readiness(config);
    const tokenInfo = getNtfyNotifyTokenInfo();
    const clientErr = ntfyNotifyClient ? ntfyNotifyClient.getLastError() : null;
    return {
      enabled: config.enabled === true,
      ready: ready.ready === true,
      reason: ready.ready ? "ready" : ready.reason || "",
      message: ready.message || "",
      serverUrl: config.serverUrl,
      topic: config.topic,
      insecureHttp: ntfyNotifySettings.isInsecureHttpUrl(config.serverUrl),
      notifyOnDone: config.notifyOnDone === true,
      notifyOnError: config.notifyOnError === true,
      outputMode: config.outputMode,
      tokenConfigured: tokenInfo.configured === true,
      lastError: clientErr || null,
    };
  }

  function broadcastNtfyNotifyStatus() {
    broadcastSettingsWindow("remoteApproval:status-changed", {
      channel: "ntfy",
      status: getNtfyNotifyStatus(),
    });
  }

  function writeNtfyNotifyToken(token) {
    const result = getNtfyTokenStore().writeToken(token);
    if (result && result.status === "ok") {
      broadcastNtfyNotifyStatus();
    }
    return result;
  }

  function getNtfyNotifyClient() {
    if (!ntfyNotifyClient) {
      ntfyNotifyClient = createNtfyNotifyClient({
        getConfig: () => getNtfyNotifyPrefs(),
        getToken: () => getNtfyNotifyToken(),
        getLang: () => getLang(),
        log: ntfyNotifyLog,
        onStatusChange: () => broadcastNtfyNotifyStatus(),
      });
    }
    return ntfyNotifyClient;
  }

  async function sendNtfyNotifyTest() {
    const client = getNtfyNotifyClient();
    if (!client || typeof client.sendTest !== "function") {
      return { status: "error", code: "not-running", message: "ntfy notifier is not available" };
    }
    try {
      return await client.sendTest();
    } catch (err) {
      return {
        status: "error",
        code: "threw",
        message: err && err.message ? err.message : String(err),
      };
    }
  }

  return {
    getNtfyNotifyPrefs,
    getNtfyTokenStore,
    getNtfyNotifyToken,
    getNtfyNotifyTokenInfo,
    ntfyNotifyLog,
    getNtfyNotifyStatus,
    broadcastNtfyNotifyStatus,
    writeNtfyNotifyToken,
    getNtfyNotifyClient,
    sendNtfyNotifyTest,
  };
}

module.exports = {
  createNtfyNotifyMain,
};
