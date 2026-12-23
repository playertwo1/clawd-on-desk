"use strict";

const defaultFs = require("fs");
const defaultPath = require("path");
const defaultCrypto = require("crypto");
const defaultTelegramApprovalSettings = require("./telegram-approval-settings");
const {
  sanitizeTelegramApprovalLogMeta: defaultSanitizeTelegramApprovalLogMeta,
} = require("./telegram-approval-log-meta");
const {
  buildTelegramApprovalStatus: defaultBuildTelegramApprovalStatus,
  isNativeTelegramApprovalSelected: defaultIsNativeTelegramApprovalSelected,
  buildTelegramStatusDiagnostic: defaultBuildTelegramStatusDiagnostic,
  formatTelegramStatusDiagnostic: defaultFormatTelegramStatusDiagnostic,
} = require("./telegram-approval-runtime-status");
const {
  createTelegramMigrationController: defaultCreateTelegramMigrationController,
} = require("./telegram-migration-controller");
const {
  createTelegramMigrationNudge: defaultCreateTelegramMigrationNudge,
} = require("./telegram-migration-nudge");
const { isPassiveNotifyEntry: defaultIsPassiveNotifyEntry } = require("./passive-notify-entry");
const { applySettingsUpdateOrThrow } = require("./channel-runtime-helpers");

function createTelegramApprovalMain(deps = {}) {
  const settingsController = deps.settingsController;
  const getUserDataDir = deps.getUserDataDir;
  const getLang =
    typeof deps.getLang === "function"
      ? deps.getLang
      : () => (settingsController && settingsController.get("lang")) || "en";
  const getRawLang = typeof deps.getRawLang === "function" ? deps.getRawLang : () => getLang();
  const t = typeof deps.t === "function" ? deps.t : (key) => key;
  const translate = typeof deps.translate === "function" ? deps.translate : (key) => key;
  const permLog = typeof deps.permLog === "function" ? deps.permLog : () => {};
  const broadcastSettingsWindow =
    typeof deps.broadcastSettingsWindow === "function" ? deps.broadcastSettingsWindow : () => {};
  const getState = typeof deps.getState === "function" ? deps.getState : () => null;
  const getSessions = typeof deps.getSessions === "function" ? deps.getSessions : () => new Map();
  const getPendingPermissions =
    typeof deps.getPendingPermissions === "function" ? deps.getPendingPermissions : () => [];
  const focusDashboardSession =
    typeof deps.focusDashboardSession === "function" ? deps.focusDashboardSession : () => {};
  const getSessionAutomationCoordinator =
    typeof deps.getSessionAutomationCoordinator === "function"
      ? deps.getSessionAutomationCoordinator
      : () => deps.sessionAutomationCoordinator || null;
  const clipboard = deps.clipboard;
  const NotificationCtor = deps.Notification || null;
  const getTray = typeof deps.getTray === "function" ? deps.getTray : () => null;
  const trayBalloonOwner = deps.trayBalloonOwner || null;
  const openSettings = typeof deps.openSettings === "function" ? deps.openSettings : () => {};
  const sessionFactory = deps.sessionFactory;
  const fs = deps.fs || defaultFs;
  const path = deps.path || defaultPath;
  const crypto = deps.crypto || defaultCrypto;
  const platform = deps.platform !== undefined ? deps.platform : process.platform;
  const setTimeoutFn = typeof deps.setTimeout === "function" ? deps.setTimeout : setTimeout;
  const clearTimeoutFn = typeof deps.clearTimeout === "function" ? deps.clearTimeout : clearTimeout;
  const AbortControllerCtor = deps.AbortController || AbortController;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const logWarn = typeof deps.logWarn === "function" ? deps.logWarn : console.warn;

  const telegramApprovalSettings = deps.telegramApprovalSettings || defaultTelegramApprovalSettings;
  const sanitizeTelegramApprovalLogMeta =
    deps.sanitizeTelegramApprovalLogMeta || defaultSanitizeTelegramApprovalLogMeta;
  const buildTelegramApprovalStatus =
    deps.buildTelegramApprovalStatus || defaultBuildTelegramApprovalStatus;
  const isNativeTelegramApprovalSelected =
    deps.isNativeTelegramApprovalSelected || defaultIsNativeTelegramApprovalSelected;
  const buildTelegramStatusDiagnostic =
    deps.buildTelegramStatusDiagnostic || defaultBuildTelegramStatusDiagnostic;
  const formatTelegramStatusDiagnostic =
    deps.formatTelegramStatusDiagnostic || defaultFormatTelegramStatusDiagnostic;
  const createTelegramMigrationController =
    deps.createTelegramMigrationController || defaultCreateTelegramMigrationController;
  const createTelegramMigrationNudge =
    deps.createTelegramMigrationNudge || defaultCreateTelegramMigrationNudge;
  const isPassiveNotifyEntry = deps.isPassiveNotifyEntry || defaultIsPassiveNotifyEntry;

  let telegramApprovalIdentitySignature = "";
  let telegramDirectSendGateEnabled = null;
  let _telegramMigrationController = null;
  let telegramMigrationNudge = null;
  let telegramNativeRunner = null;
  let telegramCompanion = null;
  let telegramDirectSend = null;
  let suppressTelegramMigrationReconcile = 0;

  function getMigrationController() {
    return _telegramMigrationController;
  }

  function getTelegramApprovalClient() {
    const controller = _telegramMigrationController;
    if (controller && typeof controller.getSnapshot === "function") {
      const snap = controller.getSnapshot() || {};
      if (isNativeTelegramApprovalSelected(snap)) {
        if (
          snap.state === "NATIVE_ACTIVE" &&
          telegramNativeRunner &&
          typeof telegramNativeRunner.isPolling === "function" &&
          telegramNativeRunner.isPolling() &&
          typeof telegramNativeRunner.requestApproval === "function"
        ) {
          return telegramNativeRunner;
        }
        return null;
      }
    }
    return null;
  }

  // Completion notifications are native-only.
  function getTelegramCompanionClient() {
    const controller = _telegramMigrationController;
    if (controller && typeof controller.getSnapshot === "function") {
      const snap = controller.getSnapshot() || {};
      if (
        snap.state === "NATIVE_ACTIVE" &&
        telegramNativeRunner &&
        typeof telegramNativeRunner.sendNotification === "function"
      ) {
        return telegramNativeRunner;
      }
    }
    return null;
  }

  function telegramApprovalLog(level, message, meta = {}) {
    const diagnosticMeta = sanitizeTelegramApprovalLogMeta(meta);
    const parts = [`telegram approval ${level}: ${message}`];
    if (meta && meta.text) parts.push(String(meta.text).trim());
    if (meta && meta.error) parts.push(String(meta.error).trim());
    for (const key of [
      "errorClass",
      "errorCode",
      "delayMs",
      "id",
      "sessionId",
      "messageId",
      "status",
      "reason",
      "fallbackReason",
    ]) {
      const value = meta && meta[key];
      if (value !== undefined && value !== null && value !== "") {
        parts.push(`${key}=${String(value).trim()}`);
      }
    }
    for (const key of ["outcome", "mode", "proxy"]) {
      const value = diagnosticMeta[key];
      if (value) parts.push(`${key}=${value}`);
    }
    permLog(parts.filter(Boolean).join(" | "));
  }

  function getTelegramApprovalPrefs() {
    return telegramApprovalSettings.normalizeTelegramApproval(settingsController.get("tgApproval"));
  }

  function getTelegramSessionAutomationRoute() {
    const config = getTelegramApprovalPrefs();
    const token = getTelegramApprovalTokenStatus();
    const migration = getTelegramMigrationPrefs();
    const key = config && config.targetSessionKey;
    const match = typeof key === "string" ? key.match(/^telegram:(-?\d+)/) : null;
    return {
      transport: typeof migration.transport === "string" ? migration.transport : "off",
      allowedUserId: (config && config.allowedTgUserId) || "",
      chatId: match ? match[1] : "",
      tokenStored: !!(token && token.tokenStored),
      tokenFileMtimeMs: (token && token.tokenFileMtimeMs) || 0,
      tokenFileDigest: telegramTokenFileDigest(getTelegramApprovalPaths().tokenEnvFilePath),
    };
  }

  function syncTelegramSessionAutomationRoute(route = getTelegramSessionAutomationRoute()) {
    if (
      telegramNativeRunner &&
      typeof telegramNativeRunner.syncSessionAutomationRoute === "function"
    ) {
      telegramNativeRunner.syncSessionAutomationRoute(route);
    }
  }

  function getTelegramMigrationPrefs() {
    const raw = settingsController.get("tgMigration");
    return raw && typeof raw === "object" ? raw : {};
  }

  function readTelegramMigrationPrefsForController() {
    const raw = { ...getTelegramMigrationPrefs() };
    if (typeof raw.legacyEnabled !== "boolean") {
      raw.legacyEnabled = getTelegramApprovalPrefs().enabled === true;
    }
    return raw;
  }

  function hasCompleteTelegramApprovalConfig(config, tokenInfo) {
    return !!(
      tokenInfo &&
      tokenInfo.tokenStored === true &&
      config &&
      config.allowedTgUserId &&
      config.targetSessionKey
    );
  }

  function buildTelegramApprovalIdentitySignature(config) {
    const normalized = telegramApprovalSettings.normalizeTelegramApproval(config);
    return JSON.stringify({
      allowedTgUserId: normalized.allowedTgUserId,
      targetSessionKey: normalized.targetSessionKey,
    });
  }

  async function setTelegramApprovalEnabledForMigration(enabled) {
    const current = getTelegramApprovalPrefs();
    if (current.enabled === enabled) return;
    suppressTelegramMigrationReconcile += 1;
    try {
      await applySettingsUpdateOrThrow(
        settingsController,
        "tgApproval",
        { ...current, enabled },
        "tgApproval"
      );
    } finally {
      suppressTelegramMigrationReconcile = Math.max(0, suppressTelegramMigrationReconcile - 1);
    }
  }

  async function persistTelegramMigrationPatch(patch) {
    const cur = getTelegramMigrationPrefs();
    // Disable the retired v0.8 flag before publishing the native/off transport
    // decision. If either write fails, the controller never exposes the target
    // state in memory; this ordering also prevents a partial write from reviving
    // legacy behavior in an older build.
    if (patch && (patch.transport === "native" || patch.transport === "off")) {
      await setTelegramApprovalEnabledForMigration(false);
    }
    await applySettingsUpdateOrThrow(
      settingsController,
      "tgMigration",
      { ...cur, ...patch },
      "tgMigration"
    );
  }

  // Canonical paths only — no env-var override. The Settings "Save token" button,
  // native token store, and tokenStatus all share this single location so a
  // malicious or accidental env override cannot redirect the writer.
  function getTelegramApprovalPaths() {
    const userDataDir = getUserDataDir();
    return {
      userDataDir,
      tokenEnvFilePath: telegramApprovalSettings.defaultTokenEnvFilePath(userDataDir),
    };
  }

  function getTelegramApprovalTokenStatus() {
    const paths = getTelegramApprovalPaths();
    return telegramApprovalSettings.tokenStatus({
      fs,
      filePath: paths.tokenEnvFilePath,
    });
  }

  function getTelegramApprovalTokenInfo() {
    const paths = getTelegramApprovalPaths();
    const status = telegramApprovalSettings.tokenStatus({
      fs,
      filePath: paths.tokenEnvFilePath,
    });
    if (!status.tokenStored) return { configured: false, masked: "" };
    return {
      configured: true,
      masked: telegramApprovalSettings.readMaskedBotToken({
        fs,
        filePath: paths.tokenEnvFilePath,
      }),
    };
  }

  function getTelegramApprovalStatus() {
    const config = getTelegramApprovalPrefs();
    const token = getTelegramApprovalTokenStatus();
    const migrationSnapshot =
      _telegramMigrationController && typeof _telegramMigrationController.getSnapshot === "function"
        ? _telegramMigrationController.getSnapshot()
        : null;
    const nativePolling =
      telegramNativeRunner &&
      typeof telegramNativeRunner.isPolling === "function" &&
      telegramNativeRunner.isPolling();
    return buildTelegramApprovalStatus({
      config,
      token,
      migrationSnapshot,
      nativePolling,
    });
  }

  function getPendingTelegramApprovalCount() {
    const pendingPermissions = getPendingPermissions();
    return pendingPermissions.filter((entry) => entry && !isPassiveNotifyEntry(entry)).length;
  }

  function getTelegramNativeRunnerStatus() {
    if (telegramNativeRunner && typeof telegramNativeRunner.getStatus === "function") {
      try {
        return telegramNativeRunner.getStatus();
      } catch {}
    }
    return {
      polling: !!(
        telegramNativeRunner &&
        typeof telegramNativeRunner.isPolling === "function" &&
        telegramNativeRunner.isPolling()
      ),
      pendingApprovalCount:
        telegramNativeRunner && telegramNativeRunner._pendingApprovals
          ? telegramNativeRunner._pendingApprovals.size
          : 0,
      lastError: null,
    };
  }

  function buildTelegramStatusCommandText(options = {}) {
    const config = getTelegramApprovalPrefs();
    const token = getTelegramApprovalTokenStatus();
    const migrationSnapshot =
      _telegramMigrationController && typeof _telegramMigrationController.getSnapshot === "function"
        ? _telegramMigrationController.getSnapshot()
        : null;
    const nativeRunnerStatus = getTelegramNativeRunnerStatus();
    const nativePolling = nativeRunnerStatus && nativeRunnerStatus.polling === true;
    const approvalStatus = buildTelegramApprovalStatus({
      config,
      token,
      migrationSnapshot,
      nativePolling,
    });
    const state = getState();
    const sessionSnapshot =
      state && typeof state.buildSessionSnapshot === "function"
        ? state.buildSessionSnapshot()
        : null;
    const diagnostic = buildTelegramStatusDiagnostic({
      config,
      token,
      approvalStatus,
      migrationSnapshot,
      nativeRunnerStatus,
      nativePolling,
      pendingApprovalCount: getPendingTelegramApprovalCount(),
      sessionSnapshot,
      now: now(),
      all: options && options.all === true,
    });
    return formatTelegramStatusDiagnostic(diagnostic, {
      all: options && options.all === true,
      lang: getLang(),
    });
  }

  function handleTelegramNativeCommand({ command } = {}) {
    if (command !== "status") return null;
    return buildTelegramStatusCommandText({ all: true });
  }

  function telegramTokenFileDigest(filePath) {
    try {
      return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
    } catch {
      return "";
    }
  }

  function invalidateTelegramDirectSendMappings(reason, options = {}) {
    if (!telegramDirectSend || typeof telegramDirectSend.invalidateMappings !== "function") return;
    telegramDirectSend.invalidateMappings(options);
    try {
      telegramApprovalLog("debug", "direct-send mappings invalidated", { reason });
    } catch {}
  }

  function writeTelegramApprovalToken(token) {
    const paths = getTelegramApprovalPaths();
    const beforeDigest = telegramTokenFileDigest(paths.tokenEnvFilePath);
    // Tighten active grants before mutating the credential. The temporary route
    // also invalidates trust cards issued against the old token even if the
    // replacement ultimately fails and leaves identical file metadata behind.
    syncTelegramSessionAutomationRoute({
      ...getTelegramSessionAutomationRoute(),
      credentialWritePending: true,
    });
    let result;
    try {
      result = telegramApprovalSettings.writeTokenEnvFile({
        fs,
        path,
        filePath: paths.tokenEnvFilePath,
        token,
        platform,
      });
    } finally {
      syncTelegramSessionAutomationRoute();
    }
    if (result && result.status === "ok") {
      const identityChanged = beforeDigest !== telegramTokenFileDigest(paths.tokenEnvFilePath);
      if (identityChanged) {
        invalidateTelegramDirectSendMappings("token_changed");
        if (telegramNativeRunner && typeof telegramNativeRunner.resetOffset === "function") {
          telegramNativeRunner.resetOffset();
        }
      }
      if (
        _telegramMigrationController &&
        typeof _telegramMigrationController.reconcileConfiguration === "function"
      ) {
        void _telegramMigrationController.reconcileConfiguration({ identityChanged });
      }
    }
    return result;
  }

  async function initTelegramMigrationController() {
    if (_telegramMigrationController) return _telegramMigrationController;
    const paths = getTelegramApprovalPaths();

    // Native handle. The token remains in the canonical userData env file;
    // neither migration state nor Settings snapshots receive its value.
    const envFileTokenStore =
      deps.envFileTokenStore || require("./telegram-token-store").envFileTokenStore;
    const telegramDirectSendMod =
      !deps.createClipboardFallbackDeliveryAdapter || !deps.createTelegramDirectSend
        ? require("./telegram-direct-send")
        : null;
    const createClipboardFallbackDeliveryAdapter =
      deps.createClipboardFallbackDeliveryAdapter ||
      telegramDirectSendMod.createClipboardFallbackDeliveryAdapter;
    const createTelegramDirectSend =
      deps.createTelegramDirectSend || telegramDirectSendMod.createTelegramDirectSend;
    const createWindowsConsoleInputDeliveryAdapter =
      deps.createWindowsConsoleInputDeliveryAdapter ||
      require("./windows-console-input").createWindowsConsoleInputDeliveryAdapter;
    const createCodexQueueDeliveryAdapter =
      deps.createCodexQueueDeliveryAdapter ||
      require("./codex-queue-delivery").createCodexQueueDeliveryAdapter;
    const deriveCodexHomeFromTranscriptPath =
      deps.deriveCodexHomeFromTranscriptPath ||
      require("./codex-thread-id").deriveCodexHomeFromTranscriptPath;
    const codexOriginatorMod =
      !deps.isCodexCliOriginator || !deps.isCodexDesktopOriginator
        ? require("../hooks/codex-originator")
        : null;
    const isCodexCliOriginator =
      deps.isCodexCliOriginator || codexOriginatorMod.isCodexCliOriginator;
    const isCodexDesktopOriginator =
      deps.isCodexDesktopOriginator || codexOriginatorMod.isCodexDesktopOriginator;
    const createTelegramNativeRunner =
      deps.createTelegramNativeRunner ||
      require("./telegram-native-runner").createTelegramNativeRunner;
    const createTelegramFetchTransport =
      deps.createTelegramFetchTransport ||
      require("./telegram-fetch-transport").createTelegramFetchTransport;
    const createTelegramCompanion =
      deps.createTelegramCompanion || require("./telegram-companion").createTelegramCompanion;

    const tokenStore = envFileTokenStore({ filePath: paths.tokenEnvFilePath });
    const getTelegramDirectSendSnapshot = () => {
      const state = getState();
      const snapshot =
        state && typeof state.buildSessionSnapshot === "function"
          ? state.buildSessionSnapshot()
          : { sessions: [] };
      const snapshotSessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
      const sessions = getSessions();
      return {
        ...snapshot,
        sessions: snapshotSessions.map((entry) => {
          const runtimeEntry =
            entry && entry.id && sessions ? sessions.get(String(entry.id)) : null;
          return {
            ...entry,
            agentPid: (runtimeEntry && runtimeEntry.agentPid) || null,
            // Direct Send keeps this main-process-only. It is derived from the
            // authoritative rollout path and never enters the shared UI snapshot.
            codexHome: deriveCodexHomeFromTranscriptPath(
              runtimeEntry && runtimeEntry.transcriptPath,
              platform
            ),
          };
        }),
      };
    };
    const windowsConsoleDeliveryAdapter = createWindowsConsoleInputDeliveryAdapter();
    const codexQueueDeliveryAdapter = createCodexQueueDeliveryAdapter({
      osPlatform: platform,
      log: telegramApprovalLog,
    });
    telegramDirectSend = createTelegramDirectSend({
      getSessionSnapshot: getTelegramDirectSendSnapshot,
      getPendingPermissions: () => getPendingPermissions(),
      focusSession: (sessionId, options) => focusDashboardSession(sessionId, options),
      deliveryAdapter: windowsConsoleDeliveryAdapter,
      getDeliveryAdapter: ({ entry } = {}) => {
        if (!entry || entry.agentId !== "codex") return windowsConsoleDeliveryAdapter;
        const originator = entry.codexOriginator || entry.originator;
        if (isCodexDesktopOriginator(originator)) return codexQueueDeliveryAdapter;
        if (isCodexCliOriginator(originator) && entry.codexHome) return codexQueueDeliveryAdapter;
        // A CLI session without store provenance keeps the established Windows
        // Console path. On other hosts that adapter fails into clipboard fallback.
        if (isCodexCliOriginator(originator)) return windowsConsoleDeliveryAdapter;
        // An unknown originator must not inherit a known Codex delivery path.
        // The queue adapter rejects it through canDeliver(), which sends this
        // reply to the clipboard fallback without injecting OS input.
        return codexQueueDeliveryAdapter;
      },
      fallbackAdapter: createClipboardFallbackDeliveryAdapter({ clipboard }),
      isEnabled: () => {
        const snap =
          _telegramMigrationController &&
          typeof _telegramMigrationController.getSnapshot === "function"
            ? _telegramMigrationController.getSnapshot()
            : null;
        return !!(
          snap &&
          snap.state === "NATIVE_ACTIVE" &&
          telegramNativeRunner &&
          typeof telegramNativeRunner.isPolling === "function" &&
          telegramNativeRunner.isPolling() &&
          getTelegramApprovalPrefs().r3DirectSendEnabled === true
        );
      },
      getRouteGeneration: () =>
        telegramNativeRunner && typeof telegramNativeRunner.getRouteGeneration === "function"
          ? telegramNativeRunner.getRouteGeneration()
          : null,
      osPlatform: platform,
      getLang: () => getRawLang(),
      log: telegramApprovalLog,
    });
    const nativeRunner = createTelegramNativeRunner({
      tokenStore,
      // issue #359: route the bot's HTTP through Electron's Chromium net stack so
      // it follows the OS system proxy (and PAC/SOCKS), instead of Node's global
      // fetch which ignores system/env proxy. Dedicated in-memory session.
      transport: createTelegramFetchTransport({
        tokenStore,
        sessionFactory,
        log: telegramApprovalLog,
      }),
      getDispatch: () => _telegramMigrationController && _telegramMigrationController.dispatch,
      getChatId: () => {
        const cfg = getTelegramApprovalPrefs();
        const key = cfg && cfg.targetSessionKey;
        // targetSessionKey is "telegram:<chat>:..." — extract chat id.
        const m = typeof key === "string" ? key.match(/^telegram:(-?\d+)/) : null;
        return m ? m[1] : "";
      },
      getAllowedUserId: () => {
        const cfg = getTelegramApprovalPrefs();
        return (cfg && cfg.allowedTgUserId) || "";
      },
      isCommandEnabled: () => {
        const snap =
          _telegramMigrationController &&
          typeof _telegramMigrationController.getSnapshot === "function"
            ? _telegramMigrationController.getSnapshot()
            : null;
        return !!(snap && snap.state === "NATIVE_ACTIVE");
      },
      onCommand: (payload) => handleTelegramNativeCommand(payload),
      isTextMessageEnabled: () => {
        const snap =
          _telegramMigrationController &&
          typeof _telegramMigrationController.getSnapshot === "function"
            ? _telegramMigrationController.getSnapshot()
            : null;
        return !!(
          snap &&
          snap.state === "NATIVE_ACTIVE" &&
          telegramNativeRunner &&
          typeof telegramNativeRunner.isPolling === "function" &&
          telegramNativeRunner.isPolling() &&
          getTelegramApprovalPrefs().r3DirectSendEnabled === true
        );
      },
      onTextMessage: (payload) =>
        telegramDirectSend && telegramDirectSend.handleTextMessage(payload),
      getLang: () => getLang(),
      log: telegramApprovalLog,
      onSessionGrantRevoke: (grantId) => {
        const sessionAutomationCoordinator = getSessionAutomationCoordinator();
        return sessionAutomationCoordinator
          ? sessionAutomationCoordinator.revokeRemoteGrant({ grantId })
          : { status: "stale" };
      },
      onSessionAutomationRouteChange: (client) => {
        const sessionAutomationCoordinator = getSessionAutomationCoordinator();
        if (sessionAutomationCoordinator) {
          sessionAutomationCoordinator.onRemoteClientRouteChange(client);
        }
      },
    });
    nativeRunner.syncSessionAutomationRoute(getTelegramSessionAutomationRoute());
    telegramNativeRunner = nativeRunner;

    // R1a: completion notifications ride the existing snapshot fanout. The
    // companion holds its own dedupe state (the snapshot carries no prev) and
    // only sends while native is the active owner + the user left the toggle on.
    telegramCompanion = createTelegramCompanion({
      getClient: () => getTelegramCompanionClient(),
      getLang: () => getLang(),
      getCompletionOutputMode: () => getTelegramApprovalPrefs().completionOutputMode || "off",
      getNotifyOnComplete: () => {
        const prefs = getTelegramApprovalPrefs();
        // Direct replies need a Telegram message to bind to even when the user
        // keeps assistant output disabled. Treat the explicit reply opt-in as a
        // bare completion-ping opt-in without changing the stored legacy flag.
        return prefs.notifyOnComplete === true || prefs.r3DirectSendEnabled === true;
      },
      // Native-active client present. The companion still advances its dedupe map
      // while native is inactive, and internally decides whether to send a bare
      // ping or require assistant output based on tgApproval prefs.
      isEnabled: () => !!getTelegramCompanionClient(),
      getNotificationContext: (entry) =>
        telegramDirectSend &&
        typeof telegramDirectSend.createCompletionNotificationContext === "function"
          ? telegramDirectSend.createCompletionNotificationContext(entry)
          : null,
      isNotificationRouteCurrent: (context) =>
        telegramDirectSend &&
        typeof telegramDirectSend.isCompletionNotificationRouteCurrent === "function"
          ? telegramDirectSend.isCompletionNotificationRouteCurrent(context)
          : false,
      onNotificationSent: ({ entry, messageId, chatId, notificationContext }) => {
        if (
          telegramDirectSend &&
          typeof telegramDirectSend.registerCompletionNotification === "function"
        ) {
          // The notification context freezes the live agent PID when completion
          // is observed. Keep this lookup only as a compatibility fallback for
          // callers that do not provide that context; registration always
          // prefers the earlier frozen identity so a reused session id cannot be
          // rebound while Telegram delivery is in flight.
          const sessions = getSessions();
          const runtimeEntry =
            entry && entry.id && sessions ? sessions.get(String(entry.id)) : null;
          telegramDirectSend.registerCompletionNotification({
            messageId,
            chatId,
            sessionId: entry && entry.id,
            agentId: entry && entry.agentId,
            sourcePid: entry && entry.sourcePid,
            agentPid: (runtimeEntry && runtimeEntry.agentPid) || (entry && entry.agentPid),
            editor: entry && entry.editor,
            wtHwnd: entry && entry.wtHwnd,
            orcaPaneKey: entry && entry.orcaPaneKey,
            notificationContext,
          });
        }
      },
      log: telegramApprovalLog,
    });

    // Seed before publishing the controller. If Settings changes the recipient
    // while init awaits native startup, the subscription below must recognize
    // that first edit as an identity change and queue reconciliation behind init.
    telegramApprovalIdentitySignature = buildTelegramApprovalIdentitySignature(
      getTelegramApprovalPrefs()
    );
    telegramDirectSendGateEnabled = getTelegramApprovalPrefs().r3DirectSendEnabled === true;
    _telegramMigrationController = createTelegramMigrationController({
      native: nativeRunner,
      readPrefs: () => readTelegramMigrationPrefsForController(),
      writePrefs: (patch) => persistTelegramMigrationPatch(patch),
      readFiles: () => {
        const cfg = getTelegramApprovalPrefs();
        const tokenInfo = getTelegramApprovalTokenStatus();
        const configComplete = hasCompleteTelegramApprovalConfig(cfg, tokenInfo);
        return {
          nativeConfigComplete: configComplete,
        };
      },
      onSnapshotChanged: ({ revision }) => {
        syncTelegramSessionAutomationRoute();
        broadcastSettingsWindow("remoteApproval:status-changed", {
          channel: "telegram",
          revision,
        });
        // State changes may clear a previously persisted warning after the user
        // activates native transport or explicitly turns Telegram approval off.
        // Only the post-window startup check below is allowed to display a nudge.
        if (telegramMigrationNudge) {
          void telegramMigrationNudge.sync({ allowNotify: false });
        }
      },
      log: telegramApprovalLog,
    });

    telegramMigrationNudge = createTelegramMigrationNudge({
      getSnapshot: () => _telegramMigrationController.getSnapshot(),
      getLastSignature: () => settingsController.get("telegramMigrationLastNotified") || "",
      setLastSignature: (value) =>
        settingsController.applyUpdate("telegramMigrationLastNotified", value),
      showNotification: ({ kind, onClick }) => {
        const title = t("telegramMigrationNudgeTitle");
        const body = t(
          kind === "legacy"
            ? "telegramMigrationNudgeLegacyBody"
            : "telegramMigrationNudgeNativeBody"
        );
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
          logWarn("Clawd: Telegram migration nudge failed:", err && err.message);
        }
        logWarn(`Clawd: ${body}`);
        return false;
      },
      openSettings: () => openSettings(),
    });

    await _telegramMigrationController.init();
    // Re-read after init so the baseline always matches the committed Settings
    // snapshot, including an edit that raced with native startup.
    telegramApprovalIdentitySignature = buildTelegramApprovalIdentitySignature(
      getTelegramApprovalPrefs()
    );
    telegramDirectSendGateEnabled = getTelegramApprovalPrefs().r3DirectSendEnabled === true;
    return _telegramMigrationController;
  }

  function telegramApprovalUnavailableMessage(status) {
    if (status && status.message) return status.message;
    if (status && status.reason === "disabled") return translate("telegramApprovalDisabledMessage");
    if (status && status.reason === "missing-token")
      return translate("telegramApprovalMissingTokenMessage");
    if (status && status.reason === "invalid-config")
      return translate("telegramApprovalIncompleteConfigMessage");
    if (status && status.reason === "native-inactive")
      return translate("telegramApprovalNativeInactiveMessage");
    if (status && status.reason === "native-testing")
      return translate("telegramApprovalNativeTestingMessage");
    if (status && status.transport === "native")
      return translate("telegramApprovalNativeInactiveMessage");
    return translate("telegramApprovalNativeInactiveMessage");
  }

  async function sendTelegramApprovalTest() {
    const beforeStatus = getTelegramApprovalStatus();
    if (beforeStatus.configured !== true) {
      return { status: "error", message: telegramApprovalUnavailableMessage(beforeStatus) };
    }
    const client = getTelegramApprovalClient();
    if (!client || typeof client.requestApproval !== "function") {
      return {
        status: "error",
        message: telegramApprovalUnavailableMessage(getTelegramApprovalStatus()),
      };
    }
    const controller = new AbortControllerCtor();
    const timer = setTimeoutFn(() => controller.abort(), 60 * 1000);
    try {
      const decision = await client.requestApproval(
        {
          title: translate("telegramSettingsTestTitle"),
          detail: translate("telegramSettingsTestDetail"),
        },
        { signal: controller.signal }
      );
      if (decision === "allow" || decision === "deny") {
        return { status: "ok", decision };
      }
      if (decision && (decision.action === "allow" || decision.action === "deny")) {
        return { status: "ok", decision: decision.action };
      }
      return { status: "error", message: translate("telegramApprovalNoButtonResponseMessage") };
    } finally {
      clearTimeoutFn(timer);
    }
  }

  function onSettingsChanged(value) {
    syncTelegramSessionAutomationRoute();
    if (suppressTelegramMigrationReconcile > 0) return;
    const normalized = telegramApprovalSettings.normalizeTelegramApproval(value);
    const nextDirectSendEnabled = normalized.r3DirectSendEnabled === true;
    const directSendGateChanged =
      telegramDirectSendGateEnabled !== null &&
      nextDirectSendEnabled !== telegramDirectSendGateEnabled;
    telegramDirectSendGateEnabled = nextDirectSendEnabled;
    if (directSendGateChanged) {
      invalidateTelegramDirectSendMappings("direct_send_toggle_changed", {
        notificationRouteChanged: false,
      });
    }
    const nextSignature = buildTelegramApprovalIdentitySignature(value);
    const identityChanged =
      telegramApprovalIdentitySignature !== "" &&
      nextSignature !== telegramApprovalIdentitySignature;
    telegramApprovalIdentitySignature = nextSignature;
    if (!identityChanged) return;
    invalidateTelegramDirectSendMappings("recipient_changed");
    if (
      _telegramMigrationController &&
      typeof _telegramMigrationController.reconcileConfiguration === "function"
    ) {
      void _telegramMigrationController.reconcileConfiguration({ identityChanged: true });
    }
  }

  function onSessionSnapshot(snapshot) {
    if (!telegramCompanion) return;
    try {
      const sessions = getSessions();
      const telegramSnapshot = {
        ...snapshot,
        sessions: Array.isArray(snapshot && snapshot.sessions)
          ? snapshot.sessions.map((entry) => {
              const runtimeEntry =
                entry && entry.id && sessions ? sessions.get(String(entry.id)) : null;
              return {
                ...entry,
                agentPid: (runtimeEntry && runtimeEntry.agentPid) || null,
              };
            })
          : [],
      };
      telegramCompanion.onSnapshot(telegramSnapshot);
    } catch {}
  }

  function hasReplyableCompletionMapping(sessionId, session) {
    return !!(
      telegramDirectSend &&
      typeof telegramDirectSend.hasReplyableCompletionMapping === "function" &&
      telegramDirectSend.hasReplyableCompletionMapping(sessionId, session)
    );
  }

  function handleSessionAutomationChanges(changes) {
    if (
      telegramNativeRunner &&
      typeof telegramNativeRunner.handleSessionAutomationChanges === "function"
    ) {
      try {
        telegramNativeRunner.handleSessionAutomationChanges(changes);
      } catch {}
    }
  }

  function syncStartupMigrationNudge() {
    if (!_telegramMigrationController || !telegramMigrationNudge) return;
    return telegramMigrationNudge.sync({ allowNotify: true });
  }

  function dispose() {
    if (
      _telegramMigrationController &&
      typeof _telegramMigrationController.dispose === "function"
    ) {
      return _telegramMigrationController.dispose();
    }
  }

  return {
    getMigrationController,
    getTelegramApprovalClient,
    getTelegramCompanionClient,
    telegramApprovalLog,
    getTelegramApprovalPrefs,
    getTelegramSessionAutomationRoute,
    syncTelegramSessionAutomationRoute,
    getTelegramMigrationPrefs,
    readTelegramMigrationPrefsForController,
    hasCompleteTelegramApprovalConfig,
    buildTelegramApprovalIdentitySignature,
    setTelegramApprovalEnabledForMigration,
    persistTelegramMigrationPatch,
    getTelegramApprovalPaths,
    getTelegramApprovalTokenStatus,
    getTelegramApprovalTokenInfo,
    getTelegramApprovalStatus,
    getPendingTelegramApprovalCount,
    getTelegramNativeRunnerStatus,
    buildTelegramStatusCommandText,
    handleTelegramNativeCommand,
    telegramTokenFileDigest,
    invalidateTelegramDirectSendMappings,
    writeTelegramApprovalToken,
    initTelegramMigrationController,
    telegramApprovalUnavailableMessage,
    sendTelegramApprovalTest,
    onSettingsChanged,
    onSessionSnapshot,
    hasReplyableCompletionMapping,
    handleSessionAutomationChanges,
    syncStartupMigrationNudge,
    dispose,
  };
}

module.exports = {
  createTelegramApprovalMain,
};
