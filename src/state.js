"use strict";

let screen = null;
try {
  ({ screen } = require("electron"));
} catch {
  screen = null;
}

const { createStateKernel } = require("./state-kernel");
const { createProcessDetector } = require("./state-process-detector");
const { createKimiPermissionsController } = require("./state-kimi-permissions");
const { createCodexLifecycleController } = require("./state-codex-lifecycle");
const { createCompletionGateController } = require("./state-completion-gate");
const { createRecapBridgeController } = require("./state-recap-bridge");
const { createWakePollController } = require("./state-wake-poll");
const { createDndController } = require("./state-dnd");
const { createQuotaFacadeController } = require("./state-quota-facade");
const { createDisplayController } = require("./state-display");
const { createSessionUpdater } = require("./state-session-transition");

module.exports = function initState(ctx) {
  const kernel = createStateKernel(ctx);

  const getCursor =
    ctx.getCursorScreenPoint || (screen ? () => screen.getCursorScreenPoint() : null);
  const kill = ctx.processKill || process.kill.bind(process);

  kernel.processDetector = createProcessDetector(kernel, { kill });
  kernel.kimiPermissions = createKimiPermissionsController(kernel);
  kernel.codexLifecycle = createCodexLifecycleController(kernel);
  kernel.completionGate = createCompletionGateController(kernel);
  kernel.recapBridge = createRecapBridgeController(kernel);
  kernel.wakePoll = createWakePollController(kernel, { getCursor });
  kernel.dnd = createDndController(kernel);
  kernel.quotaFacade = createQuotaFacadeController(kernel);
  kernel.display = createDisplayController(kernel);

  const updateSession = createSessionUpdater(kernel);

  function cleanup() {
    kernel.codexLifecycle.cleanup();
    kernel.quotaFacade.flush();
    kernel.recapBridge.cleanup();
    kernel.completionGate.cleanup();
    kernel.wakePoll.cleanup();
    kernel.kimiPermissions.cleanup();
    kernel.cleanupKernelState();
  }

  return {
    refreshPendingAttention: kernel.refreshPendingAttention,
    // Preserve the existing permission refresh API while callers migrate.
    refreshCodexPendingAttention: kernel.refreshPendingAttention,
    hasPendingReminderAttention: kernel.hasPendingReminderAttention,
    getReminderReselectionOptions: kernel.getReminderReselectionOptions,
    updateCodexSubagentActivity: kernel.codexLifecycle.updateCodexSubagentActivity,
    clearCodexSubagentActivities: kernel.codexLifecycle.clearCodexSubagentActivities,
    updateQoderSubagentActivity: kernel.updateQoderSubagentActivity,
    hasActiveQoderSubagents: kernel.qoderSubagentPresentation.hasAny,
    hasActiveCodexSubagents: kernel.codexSubagentPresentation.hasAny,
    setState: kernel.setState,
    applyState: kernel.applyState,
    updateSession,
    observeClaudeToolPhase: kernel.observeClaudeToolPhase,
    recordRecapEventOnly: kernel.recapBridge.recordRecapEventOnly,
    restoreSessionFromLease: kernel.restoreSessionFromLease,
    resolveDisplayState: kernel.resolveDisplayState,
    resolveVisualBinding: kernel.resolveVisualBinding,
    setUpdateVisualState: kernel.setUpdateVisualState,
    shouldDropForDnd: kernel.dnd.shouldDropForDnd,
    enableDoNotDisturb: kernel.dnd.enableDoNotDisturb,
    disableDoNotDisturb: kernel.dnd.disableDoNotDisturb,
    applyDndSleepState: kernel.dnd.applyDndSleepState,
    // Read-only, unmerged account windows for source-specific alert deduplication.
    getAccountQuotaSnapshot: () =>
      kernel.quotaFacade.getAccountQuotaSnapshot({ mergeSources: false }),
    startStaleCleanup: kernel.startStaleCleanup,
    stopStaleCleanup: kernel.stopStaleCleanup,
    startWakePoll: kernel.wakePoll.startWakePoll,
    stopWakePoll: kernel.wakePoll.stopWakePoll,
    getSvgOverride: kernel.getSvgOverride,
    getPetPresentationSessions: kernel.getPetPresentationSessions,
    refreshPetPresentation: kernel.refreshPetPresentation,
    cleanStaleSessions: kernel.cleanStaleSessions,
    startStartupRecovery: kernel.startStartupRecovery,
    endStartupRecovery: kernel.endStartupRecovery,
    refreshTheme: kernel.refreshTheme,
    detectRunningAgentProcesses: kernel.processDetector.detectRunningAgentProcesses,
    buildSessionSnapshot: kernel.buildSessionSnapshot,
    emitSessionSnapshot: kernel.emitSessionSnapshot,
    broadcastSessionSnapshot: kernel.broadcastSessionSnapshot,
    getLastSessionSnapshot: kernel.getLastSessionSnapshot,
    getActiveSessionAliasKeys: kernel.getActiveSessionAliasKeys,
    dismissSession: kernel.dismissSession,
    formatStdinDiag: kernel.formatStdinDiag,
    updateSessionFocusMetadata: kernel.updateSessionFocusMetadata,
    touchSessionActivity: kernel.touchSessionActivity,
    acceptCodexLiveProcessProgress: kernel.codexLifecycle.acceptCodexLiveProcessProgress,
    canRestoreCodexProcessExit: kernel.codexLifecycle.canRestoreCodexProcessExit,
    hasRecoverableCodexProcessExit: kernel.codexLifecycle.hasRecoverableCodexProcessExit,
    listRecoverableCodexRawSessionIds: kernel.codexLifecycle.listRecoverableCodexRawSessionIds,
    forgetCodexProcessExit: kernel.codexLifecycle.forgetCodexProcessExit,
    retainCodexInitializationForRecovery:
      kernel.codexLifecycle.retainCodexInitializationForRecovery,
    updateSessionMetadata: kernel.updateSessionMetadata,
    updateCodexInitializationMetadata: kernel.codexLifecycle.updateCodexInitializationMetadata,
    hasCodexCompactionHold: kernel.codexLifecycle.hasCodexCompactionHold,
    releaseCodexCompactionOnTerminal: kernel.codexLifecycle.releaseCodexCompactionOnTerminal,
    clearClaudeStatuslineAuthority: kernel.quotaFacade.clearClaudeStatuslineAuthority,
    updateAccountQuota: kernel.quotaFacade.updateAccountQuota,
    clearLocalClaudeQuota: kernel.quotaFacade.clearLocalClaudeQuota,
    commitLocalDeepseekQuota: kernel.quotaFacade.commitLocalDeepseekQuota,
    clearLocalDeepseekQuota: kernel.quotaFacade.clearLocalDeepseekQuota,
    commitLocalKimiQuota: kernel.quotaFacade.commitLocalKimiQuota,
    clearLocalKimiQuota: kernel.quotaFacade.clearLocalKimiQuota,
    getQuotaSourceCount: kernel.quotaFacade.getQuotaSourceCount,
    clearPermissionNotification: kernel.clearPermissionNotification,
    promoteCompletion: kernel.completionGate.promoteCompletion,
    ackSessionCompletion: kernel.ackSessionCompletion,
    clearSessionsByAgent: kernel.clearSessionsByAgent,
    disposeAllKimiPermissionState: kernel.kimiPermissions.disposeAllKimiPermissionState,
    deriveSessionBadge: kernel.deriveSessionBadge,
    getCurrentState: kernel.getCurrentState,
    getDisplayRevision: kernel.getDisplayRevision,
    getCurrentSvg: kernel.getCurrentSvg,
    getCurrentHitBox: kernel.getCurrentHitBox,
    resolveHitBoxForSvg: kernel.resolveHitBoxForSvg,
    getStartupRecoveryActive: kernel.getStartupRecoveryActive,
    isSettingsPreviewVisual: kernel.isSettingsPreviewVisual,
    sessions: kernel.sessions,
    STATE_PRIORITY: kernel.constants.STATE_PRIORITY,
    ONESHOT_STATES: kernel.constants.ONESHOT_STATES,
    SLEEP_SEQUENCE: kernel.constants.SLEEP_SEQUENCE,
    get STATE_SVGS() {
      return kernel.themeConfig.STATE_SVGS;
    },
    get HIT_BOXES() {
      return kernel.themeConfig.HIT_BOXES;
    },
    get FILE_HIT_BOXES() {
      return kernel.themeConfig.FILE_HIT_BOXES;
    },
    get WIDE_SVGS() {
      return kernel.themeConfig.WIDE_SVGS;
    },
    cleanup,
  };
};
