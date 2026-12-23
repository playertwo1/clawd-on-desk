"use strict";

const defaultFs = require("fs");
const defaultPath = require("path");
const {
  createSlackNotifyClient: defaultCreateSlackNotifyClient,
} = require("./slack-notify-client");
const defaultSlackNotifySettings = require("./slack-notify-settings");

// --- Slack notifications (one-way) -----------------------------------------
// Webhook / chat.postMessage are stateless HTTP, so there is no client to
// restart on config change: the singleton reads current prefs+secrets lazily on
// each send, and writing secrets just changes what the next read sees.
function createSlackNotifyMain(deps = {}) {
  const settingsController = deps.settingsController;
  const getUserDataDir = deps.getUserDataDir;
  const getLang =
    typeof deps.getLang === "function"
      ? deps.getLang
      : () => (settingsController && settingsController.get("lang")) || "en";
  const permLog = typeof deps.permLog === "function" ? deps.permLog : () => {};
  const broadcastSettingsWindow =
    typeof deps.broadcastSettingsWindow === "function" ? deps.broadcastSettingsWindow : () => {};
  const fs = deps.fs || defaultFs;
  const path = deps.path || defaultPath;
  const platform = deps.platform !== undefined ? deps.platform : process.platform;
  const slackNotifySettings = deps.slackNotifySettings || defaultSlackNotifySettings;
  const createSlackNotifyClient = deps.createSlackNotifyClient || defaultCreateSlackNotifyClient;

  // One-way Slack notifier. Unlike Feishu there is no connection to restart.
  // Queued automatic sends re-read the destination and the per-event gates before
  // each attempt, so a preference or secret change is picked up without a
  // revision counter that would also discard real backlogs on every settings
  // click.
  let slackNotifyClient = null;

  function slackNotifyLog(level, message, meta = {}) {
    const parts = [`slack notify ${level}: ${message}`];
    if (meta && meta.errorClass) parts.push(`errorClass=${String(meta.errorClass).trim()}`);
    if (meta && meta.error) parts.push(String(meta.error).trim());
    if (meta && meta.id) parts.push(`id=${String(meta.id).trim()}`);
    const config = getSlackNotifyPrefs();
    const secrets = getSlackNotifySecrets();
    const redactionSecrets = slackNotifySettings.redactionSecretsForSlackNotify(config, secrets);
    for (const secret of redactionSecrets) {
      if (!secret) continue;
      for (let i = 0; i < parts.length; i += 1) {
        parts[i] = String(parts[i]).split(String(secret)).join("<redacted>");
      }
    }
    permLog(parts.filter(Boolean).join(" | "));
  }

  function getSlackNotifyPrefs() {
    return slackNotifySettings.normalizeSlackNotify(settingsController.get("slackNotify"));
  }

  // Canonical path only — no env-var override, mirroring the Feishu/Telegram
  // secret writers so a stray env var cannot redirect where the webhook lands.
  function getSlackNotifyPaths() {
    const userDataDir = getUserDataDir();
    return {
      userDataDir,
      secretsEnvFilePath: slackNotifySettings.defaultSecretsEnvFilePath(userDataDir),
    };
  }

  function getSlackNotifySecrets() {
    const paths = getSlackNotifyPaths();
    return slackNotifySettings.readSecretsEnvFile({ fs, filePath: paths.secretsEnvFilePath });
  }

  function getSlackNotifySecretInfo() {
    const paths = getSlackNotifyPaths();
    return slackNotifySettings.readMaskedSecrets({ fs, filePath: paths.secretsEnvFilePath });
  }

  function getSlackNotifyStatus() {
    const config = getSlackNotifyPrefs();
    const secrets = getSlackNotifySecrets();
    const ready = slackNotifySettings.readiness(config, secrets);
    // The UI needs these four apart, not collapsed: a stored-but-unusable
    // credential, a usable one with sending switched off, and a fully live
    // channel are three different things to say to the user.
    const state = slackNotifySettings.describeTransport(config, secrets);
    return {
      credentialsPresent: state.credentialsPresent,
      transportConfigured: !!state.transport,
      transportReason: state.reason || "",
      stored: state.stored,
      enabled: config.enabled === true,
      // `configured` remains as a compatibility alias, but means transport
      // readiness rather than the master switch. `ready` is the live state.
      configured: !!state.transport,
      ready: ready.ready === true,
      reason: ready.ready ? "ready" : ready.reason || "",
      message: ready.message || "",
      // From describeTransport, not readiness: readiness reports no transport
      // whenever sending is switched off, which would contradict
      // transportConfigured above and leave the card unable to name the
      // credential it is about to use.
      transport: state.transport,
      notifyOnDone: config.notifyOnDone === true,
      notifyOnError: config.notifyOnError === true,
      notifyOnPermission: config.notifyOnPermission === true,
      outputMode: config.outputMode,
      secretsStored: !!(secrets.webhookUrl || secrets.botToken),
      webhookConfigured: !!secrets.webhookUrl,
      botTokenConfigured: !!secrets.botToken,
    };
  }

  function broadcastSlackNotifyStatus() {
    broadcastSettingsWindow("remoteApproval:status-changed", {
      channel: "slack",
      status: getSlackNotifyStatus(),
    });
  }

  function writeSlackNotifySecrets(secrets) {
    const paths = getSlackNotifyPaths();
    const result = slackNotifySettings.writeSecretsEnvFile({
      fs,
      path,
      filePath: paths.secretsEnvFilePath,
      secrets,
      platform,
    });
    if (result && result.status === "ok") {
      broadcastSlackNotifyStatus();
    }
    return result;
  }

  function getSlackNotifyClient() {
    if (!slackNotifyClient) {
      slackNotifyClient = createSlackNotifyClient({
        getConfig: () => getSlackNotifyPrefs(),
        getSecrets: () => getSlackNotifySecrets(),
        getLang: () => getLang(),
        log: slackNotifyLog,
      });
    }
    return slackNotifyClient;
  }

  async function sendSlackNotifyTest() {
    const client = getSlackNotifyClient();
    if (!client || typeof client.sendTest !== "function") {
      return { status: "error", code: "not-running", message: "Slack notifier is not available" };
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
    slackNotifyLog,
    getSlackNotifyPrefs,
    getSlackNotifyPaths,
    getSlackNotifySecrets,
    getSlackNotifySecretInfo,
    getSlackNotifyStatus,
    broadcastSlackNotifyStatus,
    writeSlackNotifySecrets,
    getSlackNotifyClient,
    sendSlackNotifyTest,
  };
}

module.exports = {
  createSlackNotifyMain,
};
