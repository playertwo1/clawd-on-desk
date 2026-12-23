"use strict";

const defaultFs = require("fs");
const defaultPath = require("path");
const {
  FeishuApprovalClient: DefaultFeishuApprovalClient,
  classifyFeishuSdkError: defaultClassifyFeishuSdkError,
  lookupOpenIdByEmail: defaultLookupOpenIdByEmail,
} = require("./feishu-approval-client");
const defaultFeishuApprovalSettings = require("./feishu-approval-settings");
const {
  createFeishuApprovalMigrationNudge: defaultCreateFeishuApprovalMigrationNudge,
} = require("./feishu-approval-migration-nudge");
const {
  saveFeishuApproverByEmail: defaultSaveFeishuApproverByEmail,
} = require("./settings-actions");
const { settleDrainWithin: defaultSettleDrainWithin } = require("./channel-runtime-helpers");

function createFeishuApprovalMain(deps = {}) {
  const settingsController = deps.settingsController;
  const getUserDataDir = deps.getUserDataDir;
  const getLang =
    typeof deps.getLang === "function"
      ? deps.getLang
      : () => (settingsController && settingsController.get("lang")) || "en";
  const translate = typeof deps.translate === "function" ? deps.translate : (key) => key;
  const permLog = typeof deps.permLog === "function" ? deps.permLog : () => {};
  const onLog = typeof deps.onLog === "function" ? deps.onLog : null;
  const broadcastSettingsWindow =
    typeof deps.broadcastSettingsWindow === "function" ? deps.broadcastSettingsWindow : () => {};
  const getSessionAutomationCoordinator =
    typeof deps.getSessionAutomationCoordinator === "function"
      ? deps.getSessionAutomationCoordinator
      : () => deps.sessionAutomationCoordinator || null;
  const isQuitting =
    typeof deps.isQuitting === "function" ? deps.isQuitting : () => !!deps.isQuitting;
  const getSettingsIpcRuntime =
    typeof deps.getSettingsIpcRuntime === "function"
      ? deps.getSettingsIpcRuntime
      : () => deps.settingsIpcRuntime || null;
  const getRemoteSshRuntime =
    typeof deps.getRemoteSshRuntime === "function"
      ? deps.getRemoteSshRuntime
      : () => deps.remoteSshRuntime || null;
  const settleDrainWithin =
    typeof deps.settleDrainWithin === "function"
      ? deps.settleDrainWithin
      : defaultSettleDrainWithin;
  const setTimeoutFn = typeof deps.setTimeout === "function" ? deps.setTimeout : setTimeout;
  const clearTimeoutFn = typeof deps.clearTimeout === "function" ? deps.clearTimeout : clearTimeout;
  const AbortControllerCtor = deps.AbortController || AbortController;
  const fs = deps.fs || defaultFs;
  const path = deps.path || defaultPath;
  const platform = deps.platform !== undefined ? deps.platform : process.platform;
  const FeishuApprovalClient = deps.FeishuApprovalClient || DefaultFeishuApprovalClient;
  const classifyFeishuSdkError = deps.classifyFeishuSdkError || defaultClassifyFeishuSdkError;
  const lookupOpenIdByEmail = deps.lookupOpenIdByEmail || defaultLookupOpenIdByEmail;
  const feishuApprovalSettings = deps.feishuApprovalSettings || defaultFeishuApprovalSettings;
  const saveFeishuApproverByEmail =
    deps.saveFeishuApproverByEmail || defaultSaveFeishuApproverByEmail;
  const createFeishuApprovalMigrationNudge =
    deps.createFeishuApprovalMigrationNudge || defaultCreateFeishuApprovalMigrationNudge;
  const getTray = typeof deps.getTray === "function" ? deps.getTray : () => null;
  const trayBalloonOwner = deps.trayBalloonOwner || null;
  const NotificationCtor = deps.Notification || null;
  const openSettings = typeof deps.openSettings === "function" ? deps.openSettings : () => {};
  const logError = typeof deps.logError === "function" ? deps.logError : console.error;
  const logWarn = typeof deps.logWarn === "function" ? deps.logWarn : console.warn;

  let feishuApprovalClient = null;
  const feishuApprovalCloseDrains = new Set();
  let feishuApprovalSyncPromise = Promise.resolve();
  let feishuApprovalConfigSignature = "";
  let feishuSessionAutomationRouteSignature = "";
  let feishuApprovalSecretsRevision = Number.isFinite(deps.initialSecretsRevision)
    ? deps.initialSecretsRevision
    : 0;
  let feishuApprovalMigrationNudge = deps.feishuApprovalMigrationNudge || null;

  function getFeishuApprovalClient() {
    return feishuApprovalClient &&
      typeof feishuApprovalClient.isConnected === "function" &&
      feishuApprovalClient.isConnected()
      ? feishuApprovalClient
      : null;
  }

  function getConfiguredFeishuApprovalClient() {
    return feishuApprovalClient &&
      typeof feishuApprovalClient.isEnabled === "function" &&
      feishuApprovalClient.isEnabled()
      ? feishuApprovalClient
      : null;
  }

  function getFeishuApprovalSecretsRevision() {
    return feishuApprovalSecretsRevision;
  }

  function feishuApprovalLog(level, message, meta = {}) {
    if (onLog) onLog(level, message, meta);
    const parts = [`feishu approval ${level}: ${message}`];
    if (meta && meta.text) parts.push(String(meta.text).trim());
    if (meta && meta.error) parts.push(String(meta.error).trim());
    for (const key of [
      "requestId",
      "messageId",
      "decision",
      "matched",
      "code",
      "stage",
      "httpStatus",
      "businessCode",
      "networkCode",
    ]) {
      const value = meta && meta[key];
      if (value !== undefined && value !== null && value !== "") {
        parts.push(`${key}=${String(value).trim()}`);
      }
    }
    const config = getFeishuApprovalPrefs();
    const secrets = getFeishuApprovalSecrets();
    const redactionSecrets = feishuApprovalSettings.redactionSecretsForFeishuApproval(
      config,
      secrets
    );
    for (const secret of redactionSecrets) {
      if (!secret) continue;
      for (let i = 0; i < parts.length; i += 1) {
        parts[i] = String(parts[i]).split(String(secret)).join("<redacted>");
      }
    }
    permLog(parts.filter(Boolean).join(" | "));
  }

  function getFeishuApprovalPrefs() {
    return feishuApprovalSettings.normalizeFeishuApproval(settingsController.get("feishuApproval"));
  }

  function getFeishuApprovalPaths() {
    const userDataDir = getUserDataDir();
    return {
      userDataDir,
      secretsEnvFilePath: feishuApprovalSettings.defaultSecretsEnvFilePath(userDataDir),
    };
  }

  function getFeishuApprovalSecrets() {
    const paths = getFeishuApprovalPaths();
    return feishuApprovalSettings.readSecretsEnvFile({
      fs,
      filePath: paths.secretsEnvFilePath,
    });
  }

  function getFeishuApprovalSecretInfo() {
    const paths = getFeishuApprovalPaths();
    return feishuApprovalSettings.readMaskedSecrets({
      fs,
      filePath: paths.secretsEnvFilePath,
    });
  }

  // Anything that changes the live connection must be in here. `platform` in
  // particular: switching Feishu <-> Lark has to tear the client down so the WS
  // reconnects to the new host and the cached REST client (and its token cache,
  // which is per-domain) is dropped with it. `lang` is deliberately absent — the
  // translator reads it dynamically, so a language switch must not bounce the
  // long connection.
  function buildFeishuApprovalBindingSignatureFields(
    config,
    secrets,
    revision = feishuApprovalSecretsRevision
  ) {
    return {
      enabled: config.enabled === true,
      platform: config.platform,
      credentialPlatform: secrets.credentialPlatform,
      idType: config.idType,
      approverId: config.approverId,
      approverSource: config.approverSource,
      approverBoundPlatform: config.approverBoundPlatform,
      approverBoundAppId: config.approverBoundAppId,
      appId: secrets.appId,
      secretsRevision: revision,
    };
  }

  function buildFeishuApprovalSignature(config, paths, secrets) {
    return JSON.stringify({
      ...buildFeishuApprovalBindingSignatureFields(config, secrets),
      secretsEnvFilePath: paths.secretsEnvFilePath,
      connectionTimeoutSeconds: config.connectionTimeoutSeconds,
    });
  }

  function buildFeishuSessionAutomationRouteSignature(
    config,
    secrets,
    revision = feishuApprovalSecretsRevision
  ) {
    return JSON.stringify(buildFeishuApprovalBindingSignatureFields(config, secrets, revision));
  }

  function prepareFeishuSessionAutomationRouteChange(nextRouteSignature) {
    const client = feishuApprovalClient;
    if (
      !client ||
      !feishuSessionAutomationRouteSignature ||
      nextRouteSignature === feishuSessionAutomationRouteSignature
    ) {
      return false;
    }
    if (typeof client.markSessionAutomationRouteStale === "function") {
      client.markSessionAutomationRouteStale();
    }
    const sessionAutomationCoordinator = getSessionAutomationCoordinator();
    if (sessionAutomationCoordinator) {
      sessionAutomationCoordinator.onRemoteClientRouteChange(client);
    }
    return true;
  }

  function getFeishuApprovalStatus() {
    const config = getFeishuApprovalPrefs();
    const secrets = getFeishuApprovalSecrets();
    const ready = feishuApprovalSettings.readiness(config, secrets);
    const credentialEvaluation = feishuApprovalSettings.evaluateFeishuApprovalConfiguration(
      config,
      secrets,
      {
        requireEnabled: false,
        requireApprover: false,
      }
    );
    const setupEvaluation = feishuApprovalSettings.evaluateFeishuApprovalConfiguration(
      config,
      secrets,
      {
        requireEnabled: false,
        requireApprover: true,
      }
    );
    const clientStatus =
      feishuApprovalClient && typeof feishuApprovalClient.getStatus === "function"
        ? feishuApprovalClient.getStatus()
        : { status: "stopped" };
    return {
      ...clientStatus,
      enabled: config.enabled === true,
      // The platform the runtime actually resolved, so the settings page renders
      // the right brand/guide and a mismatch is visible while troubleshooting.
      platform: config.platform,
      configured: ready.ready === true,
      reason: ready.reason || "",
      message: clientStatus.message || ready.message || "",
      credentialReady: credentialEvaluation.ok === true,
      credentialReason: credentialEvaluation.ok
        ? ""
        : credentialEvaluation.code || "invalid-config",
      configurationReady: setupEvaluation.ok === true,
      setupReason: setupEvaluation.ok ? "" : setupEvaluation.code || "invalid-config",
      connectionTimeoutSeconds: config.connectionTimeoutSeconds,
      // Two different questions, deliberately two fields:
      //   secretsStored     — is ANY secret on disk? (drives render gating only)
      //   secretsConfigured — are the two REQUIRED ones both present?
      // Conflating them lets a half-written env file (App ID but no App Secret,
      // or just a Verification Token) render as a complete setup.
      secretsStored: !!(
        secrets.appId ||
        secrets.appSecret ||
        secrets.verificationToken ||
        secrets.encryptKey
      ),
      secretsConfigured: !!(secrets.appId && secrets.appSecret),
    };
  }

  function broadcastFeishuApprovalStatus() {
    broadcastSettingsWindow("remoteApproval:status-changed", {
      channel: "feishu",
      status: getFeishuApprovalStatus(),
    });
  }

  function writeFeishuApprovalSecrets(secrets) {
    const paths = getFeishuApprovalPaths();
    const nextRouteSignature = buildFeishuSessionAutomationRouteSignature(
      getFeishuApprovalPrefs(),
      secrets && typeof secrets === "object" ? secrets : {},
      feishuApprovalSecretsRevision + 1
    );
    const result = feishuApprovalSettings.writeSecretsEnvFile({
      fs,
      path,
      filePath: paths.secretsEnvFilePath,
      secrets,
      platform,
    });
    if (result && result.status === "ok") {
      prepareFeishuSessionAutomationRouteChange(nextRouteSignature);
      feishuApprovalSecretsRevision += 1;
      queueFeishuApprovalSync("secrets");
      if (feishuApprovalMigrationNudge) {
        void feishuApprovalMigrationNudge.sync({ allowNotify: false });
      }
    }
    return result;
  }

  async function startFeishuApprovalClient(persisted = null) {
    const config = persisted && persisted.config ? persisted.config : getFeishuApprovalPrefs();
    const paths = getFeishuApprovalPaths();
    const secrets = persisted && persisted.secrets ? persisted.secrets : getFeishuApprovalSecrets();
    const ready = feishuApprovalSettings.readiness(config, secrets);
    if (!ready.ready) {
      if (feishuApprovalClient) stopFeishuApprovalClient();
      if (ready.reason !== "disabled") {
        feishuApprovalLog("info", ready.reason || "not configured", {
          error: ready.message || "",
        });
      }
      return false;
    }
    const signature = buildFeishuApprovalSignature(config, paths, secrets);
    const routeSignature = buildFeishuSessionAutomationRouteSignature(config, secrets);
    if (feishuApprovalClient && feishuApprovalConfigSignature === signature) {
      try {
        await feishuApprovalClient.start();
        return true;
      } catch (err) {
        feishuApprovalLog("warn", "start failed", classifyFeishuSdkError(err, "runtime-start"));
        return false;
      }
    }
    const handoffCardWork =
      feishuApprovalClient && feishuSessionAutomationRouteSignature === routeSignature
        ? feishuApprovalClient.sessionAutomationCardWork
        : null;
    prepareFeishuSessionAutomationRouteChange(routeSignature);
    stopFeishuApprovalClient({ routeChanging: false, preserveRouteSignature: !!handoffCardWork });
    feishuApprovalClient = new FeishuApprovalClient({
      appId: secrets.appId,
      appSecret: secrets.appSecret,
      verificationToken: secrets.verificationToken,
      encryptKey: secrets.encryptKey,
      approverId: config.approverId,
      idType: config.idType,
      platform: config.platform,
      connectionTimeoutSeconds: config.connectionTimeoutSeconds,
      getLang: () => getLang(),
      log: feishuApprovalLog,
      onStatusChange: () => broadcastFeishuApprovalStatus(),
      sessionAutomationCardWork: handoffCardWork,
      onSessionGrantRevoke: (grantId) => {
        const sessionAutomationCoordinator = getSessionAutomationCoordinator();
        return sessionAutomationCoordinator
          ? sessionAutomationCoordinator.revokeRemoteGrant({ grantId })
          : { status: "stale" };
      },
    });
    feishuApprovalConfigSignature = signature;
    feishuSessionAutomationRouteSignature = routeSignature;
    try {
      await feishuApprovalClient.start();
      feishuApprovalLog("info", "starting");
      return true;
    } catch (err) {
      feishuApprovalLog("warn", "start failed", classifyFeishuSdkError(err, "runtime-start"));
      return false;
    }
  }

  function stopFeishuApprovalClient(options = {}) {
    const client = feishuApprovalClient;
    if (options.routeChanging !== false) {
      prepareFeishuSessionAutomationRouteChange("");
    }
    feishuApprovalClient = null;
    feishuApprovalConfigSignature = "";
    if (options.preserveRouteSignature !== true) {
      feishuSessionAutomationRouteSignature = "";
    }
    if (client && typeof client.close === "function") {
      try {
        const closeResult = client.close();
        if (closeResult && typeof closeResult.then === "function") {
          const drain = Promise.resolve(closeResult);
          feishuApprovalCloseDrains.add(drain);
          void drain.then(
            () => feishuApprovalCloseDrains.delete(drain),
            () => feishuApprovalCloseDrains.delete(drain)
          );
        }
        return closeResult;
      } catch (err) {
        feishuApprovalLog("warn", "stop failed", classifyFeishuSdkError(err, "runtime-stop"));
      }
    }
  }

  function drainRemoteSshAndFeishuBeforeQuit() {
    const drains = [];
    const settingsIpcRuntime = getSettingsIpcRuntime();
    if (settingsIpcRuntime && typeof settingsIpcRuntime.dispose === "function") {
      try {
        settingsIpcRuntime.dispose();
      } catch (err) {
        logError("settings IPC shutdown failed:", err && err.message);
      }
    }
    const remoteSshRuntime = getRemoteSshRuntime();
    if (remoteSshRuntime && typeof remoteSshRuntime.shutdown === "function") {
      drains.push(
        Promise.resolve(remoteSshRuntime.shutdown({ timeoutMs: 5000 })).catch((err) =>
          logError("remote-ssh shutdown drain failed:", err && err.message)
        )
      );
    }
    stopFeishuApprovalClient();
    drains.push(
      ...Array.from(feishuApprovalCloseDrains, (drain) => settleDrainWithin(drain, 5000))
    );
    return Promise.allSettled(drains);
  }

  async function syncFeishuApproval(reason = "settings", persisted = null) {
    if (isQuitting()) {
      stopFeishuApprovalClient();
      return false;
    }
    const config = persisted && persisted.config ? persisted.config : getFeishuApprovalPrefs();
    const secrets = persisted && persisted.secrets ? persisted.secrets : getFeishuApprovalSecrets();
    const ready = feishuApprovalSettings.readiness(config, secrets);
    if (!ready.ready) {
      stopFeishuApprovalClient();
      return false;
    }
    const started = await startFeishuApprovalClient(persisted);
    if (started) feishuApprovalLog("debug", `sync ${reason}`);
    return started;
  }

  function queueFeishuApprovalSync(reason, persisted = null) {
    feishuApprovalSyncPromise = feishuApprovalSyncPromise
      .catch(() => {})
      .then(() => syncFeishuApproval(reason, persisted));
    return feishuApprovalSyncPromise;
  }

  // Brand-neutral: this channel now serves Feishu and Lark, and `message` is the
  // untranslated fallback shown when the renderer has no mapping for `code`.
  // Naming one brand here would tell half the users their working setup is wrong.
  function feishuApprovalUnavailableMessage(status) {
    if (status && status.message) return status.message;
    if (status && status.reason === "disabled") return "Remote approval is disabled";
    if (status && status.reason === "missing-secret")
      return "App ID and App Secret are not configured";
    if (status && status.reason === "invalid-config") return "Remote approval config is incomplete";
    return "Remote approval client is not running";
  }

  // The `code` field lets the renderer map failures to localized, actionable
  // toasts; `message` stays as the untranslated fallback.
  function feishuApprovalUnavailableResult(status) {
    return {
      status: "error",
      code: (status && status.reason) || "not-running",
      message: feishuApprovalUnavailableMessage(status),
    };
  }

  async function sendFeishuApprovalTest(persisted = null) {
    const persistedReady =
      persisted && persisted.config && persisted.secrets
        ? feishuApprovalSettings.readiness(persisted.config, persisted.secrets)
        : null;
    const beforeStatus = persistedReady
      ? {
          configured: persistedReady.ready === true,
          reason: persistedReady.reason || "",
          message: persistedReady.message || "",
        }
      : getFeishuApprovalStatus();
    if (beforeStatus.configured !== true) {
      return feishuApprovalUnavailableResult(beforeStatus);
    }
    await queueFeishuApprovalSync("test", persisted);
    const client = getConfiguredFeishuApprovalClient();
    if (!client || typeof client.requestApproval !== "function") {
      return feishuApprovalUnavailableResult(
        persistedReady ? beforeStatus : getFeishuApprovalStatus()
      );
    }
    if (typeof client.waitUntilConnected === "function") {
      const config = persisted && persisted.config ? persisted.config : getFeishuApprovalPrefs();
      const timeoutMs = Math.max(1, Number(config.connectionTimeoutSeconds) || 15) * 1000;
      const connected = await client.waitUntilConnected(timeoutMs);
      if (!connected) {
        return {
          ...feishuApprovalUnavailableResult(
            persistedReady ? beforeStatus : getFeishuApprovalStatus()
          ),
          code: "not-connected",
        };
      }
    }
    const controller = new AbortControllerCtor();
    const timer = setTimeoutFn(() => controller.abort(), 60 * 1000);
    try {
      // Title/detail go through the same dictionary the client uses for the
      // buttons, so the test card can no longer mix an English heading with
      // Chinese buttons.
      const decision = await client.requestApproval(
        {
          title: translate("feishuCardTestTitle"),
          detail: translate("feishuCardTestDetail"),
        },
        {
          signal: controller.signal,
          rejectOnSendError: true,
          abortOutcome: { decision: "no-decision" },
        }
      );
      if (decision === "allow" || decision === "deny") {
        return { status: "ok", decision };
      }
      return {
        status: "error",
        code: "no-button-response",
        message: "Test card did not receive a button response",
      };
    } catch (err) {
      feishuApprovalLog("warn", "test card send failed", classifyFeishuSdkError(err, "send-card"));
      return { status: "error", code: "card-send-failed" };
    } finally {
      clearTimeoutFn(timer);
    }
  }

  function initMigrationNudge() {
    feishuApprovalMigrationNudge = createFeishuApprovalMigrationNudge({
      getConfig: () => getFeishuApprovalPrefs(),
      getSecrets: () => getFeishuApprovalSecrets(),
      getLastSignature: () => settingsController.get("feishuApprovalMigrationLastNotified") || "",
      setLastSignature: (value) =>
        settingsController.applyUpdate("feishuApprovalMigrationLastNotified", value),
      showNotification: ({ onClick }) => {
        const title = translate("feishuApprovalMigrationNudgeTitle");
        const body = translate("feishuApprovalMigrationNudgeBody");
        try {
          const tray = getTray();
          if (
            platform === "win32" &&
            trayBalloonOwner &&
            trayBalloonOwner.show(tray, {
              iconType: "warning",
              title,
              content: body,
              onClick,
            })
          ) {
            return true;
          }
          if (
            NotificationCtor &&
            typeof NotificationCtor.isSupported === "function" &&
            NotificationCtor.isSupported()
          ) {
            const notification = new NotificationCtor({ title, body });
            notification.once("click", onClick);
            notification.show();
            return true;
          }
        } catch (err) {
          logWarn("Clawd: Feishu/Lark upgrade nudge failed:", err && err.message);
        }
        logWarn(`Clawd: ${body}`);
        return false;
      },
      openSettings: () => openSettings(),
    });
    return feishuApprovalMigrationNudge;
  }

  function syncMigrationNudge(options) {
    if (!feishuApprovalMigrationNudge) return;
    return feishuApprovalMigrationNudge.sync(options);
  }

  function onSettingsChanged() {
    prepareFeishuSessionAutomationRouteChange(
      buildFeishuSessionAutomationRouteSignature(
        getFeishuApprovalPrefs(),
        getFeishuApprovalSecrets()
      )
    );
    queueFeishuApprovalSync("settings");
    if (feishuApprovalMigrationNudge) {
      void feishuApprovalMigrationNudge.sync({ allowNotify: false });
    }
  }

  function handleSessionAutomationChanges(changes) {
    if (
      feishuApprovalClient &&
      typeof feishuApprovalClient.handleSessionAutomationChanges === "function"
    ) {
      try {
        feishuApprovalClient.handleSessionAutomationChanges(changes);
      } catch {}
    }
  }

  function saveApproverByEmail({ email, signal }) {
    return saveFeishuApproverByEmail(
      { email, signal },
      {
        getFeishuApprovalPrefs,
        getFeishuApprovalSecrets,
        getFeishuApprovalSecretsRevision: () => feishuApprovalSecretsRevision,
        lookupFeishuApproverByEmail: (params) =>
          lookupOpenIdByEmail({
            ...params,
            log: feishuApprovalLog,
          }),
        commitResolvedApprover: (payload) =>
          settingsController.applyCommand("feishuApproval.commitResolvedApprover", payload),
      }
    );
  }

  return {
    getFeishuApprovalClient,
    getConfiguredFeishuApprovalClient,
    getFeishuApprovalSecretsRevision,
    feishuApprovalLog,
    getFeishuApprovalPrefs,
    getFeishuApprovalPaths,
    getFeishuApprovalSecrets,
    getFeishuApprovalSecretInfo,
    buildFeishuApprovalBindingSignatureFields,
    buildFeishuApprovalSignature,
    buildFeishuSessionAutomationRouteSignature,
    prepareFeishuSessionAutomationRouteChange,
    getFeishuApprovalStatus,
    broadcastFeishuApprovalStatus,
    writeFeishuApprovalSecrets,
    startFeishuApprovalClient,
    stopFeishuApprovalClient,
    drainRemoteSshAndFeishuBeforeQuit,
    syncFeishuApproval,
    queueFeishuApprovalSync,
    feishuApprovalUnavailableMessage,
    feishuApprovalUnavailableResult,
    sendFeishuApprovalTest,
    initMigrationNudge,
    syncMigrationNudge,
    onSettingsChanged,
    handleSessionAutomationChanges,
    saveApproverByEmail,
  };
}

module.exports = {
  createFeishuApprovalMain,
};
