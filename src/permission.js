// src/permission.js — Thin facade wiring permission domain modules around shared state

const { BrowserWindow, globalShortcut } = require("electron");
const { execFile } = require("child_process");
const { isPassiveNotifyEntry } = require("./passive-notify-entry");
const {
  computeBubbleStackLayout,
  createPermissionPresentation,
} = require("./permission-presentation");
const { createRemoteApprovalCoordinator } = require("./permission-remote-approval");
const { createPermissionDecisionResolver } = require("./permission-decision-resolver");
const { createPermissionState, clampBubbleHeight } = require("./permission/state");
const {
  createWireResponders,
  sanitizeCodexPermissionDecision,
  buildCodexPermissionResponseBody,
  buildQwenCodePermissionResponseBody,
  buildZcodePermissionResponseBody,
  sanitizeAntigravityPermissionDecision,
  buildAntigravityPermissionResponseBody,
  buildElicitationUpdatedInput,
  remapIndexedElicitationAnswers,
  validateAndRemapIndexedElicitationAnswers,
} = require("./permission/wire-responders");
const { createMobileObservation } = require("./permission/mobile-observation");
const { createPermissionHotkeys } = require("./permission/hotkeys");
const {
  createOverflowQueue,
  collectVisibleWindowBounds,
  areBubbleBoundsSafe,
  stackHeightForSizes,
  computeQueueCommitDeadline,
  queueAgentLabel,
} = require("./permission/overflow-queue");
const { createPermissionAutomation } = require("./permission/automation");
const { createRemoteBridge } = require("./permission/remote-bridge");
const {
  createPassiveNotifications,
  computePassiveNotifyRemainingMs,
  computePermissionAutoCloseRemainingMs,
  shouldSuppressCodexNotifyBubble,
} = require("./permission/passive-notifications");

const isMac = process.platform === "darwin";

function captureFrontApp(cb) {
  if (!isMac) {
    cb(null);
    return;
  }
  execFile(
    "osascript",
    [
      "-e",
      'tell application "System Events" to get name of first application process whose frontmost is true',
    ],
    { timeout: 500 },
    (err, stdout) => {
      cb(err ? null : stdout.trim());
    }
  );
}

function restoreFrontApp(appName) {
  if (!isMac || !appName) return;
  execFile(
    "osascript",
    ["-e", `tell application "${appName.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}" to activate`],
    { timeout: 1000 },
    () => {}
  );
}

function requiredDependency(value, name, owner) {
  if (!value) throw new Error(`${owner} requires ${name}`);
  return value;
}

function registerPermissionIpc(options = {}) {
  const ipcMain = requiredDependency(options.ipcMain, "ipcMain", "registerPermissionIpc");
  const permission = requiredDependency(options.permission, "permission", "registerPermissionIpc");
  requiredDependency(
    permission.handleBubbleHeight,
    "permission.handleBubbleHeight",
    "registerPermissionIpc"
  );
  requiredDependency(permission.handleDecide, "permission.handleDecide", "registerPermissionIpc");
  const disposers = [];

  function on(channel, listener) {
    ipcMain.on(channel, listener);
    disposers.push(() => ipcMain.removeListener(channel, listener));
  }

  on("bubble-height", (event, height) => permission.handleBubbleHeight(event, height));
  on("permission-decide", (event, behavior) => permission.handleDecide(event, behavior));
  if (typeof permission.handleImeEditing === "function") {
    on("bubble-ime-editing", (event, editing) => permission.handleImeEditing(event, editing));
  }
  if (typeof permission.handleBubbleExpanded === "function") {
    on("permission-set-expanded", (event, expanded) =>
      permission.handleBubbleExpanded(event, expanded)
    );
  }
  if (typeof permission.handleCompositionActive === "function") {
    on("bubble-composition-active", (event, active) =>
      permission.handleCompositionActive(event, active)
    );
  }
  if (typeof permission.handleQueueDrawerOpen === "function") {
    on("permission-queue-open", (event) => permission.handleQueueDrawerOpen(event));
  }
  if (typeof permission.handleQueueDrawerClose === "function") {
    on("permission-queue-close", (event) => permission.handleQueueDrawerClose(event));
  }
  if (typeof permission.handleQueueSelect === "function") {
    on("permission-queue-select", (event, selection) =>
      permission.handleQueueSelect(event, selection)
    );
  }
  if (typeof permission.handleQueuePresentationAck === "function") {
    on("permission-queue-ack", (event, acknowledgement) =>
      permission.handleQueuePresentationAck(event, acknowledgement)
    );
  }

  return {
    dispose() {
      while (disposers.length) {
        const dispose = disposers.pop();
        dispose();
      }
    },
  };
}

function buildPermissionFocusEntry(perm) {
  if (!perm || typeof perm !== "object") return null;
  const sessionId = String(perm.sessionId || "");
  if (!sessionId) return null;
  const focusEntry = { id: sessionId, agentId: perm.agentId || null };
  if (perm.sourcePid) focusEntry.sourcePid = perm.sourcePid;
  if (perm.cwd) focusEntry.cwd = perm.cwd;
  if (perm.agentPid) focusEntry.agentPid = perm.agentPid;
  if (perm.pidChain) focusEntry.pidChain = perm.pidChain;
  if (perm.tmuxSocket) focusEntry.tmuxSocket = perm.tmuxSocket;
  if (perm.tmuxClient) focusEntry.tmuxClient = perm.tmuxClient;
  if (perm.orcaPaneKey) focusEntry.orcaPaneKey = perm.orcaPaneKey;
  if (perm.host) focusEntry.host = perm.host;
  if (perm.platform) focusEntry.platform = perm.platform;
  if (perm.model) focusEntry.model = perm.model;
  if (perm.codexOriginator) focusEntry.codexOriginator = perm.codexOriginator;
  if (perm.codexSource) focusEntry.codexSource = perm.codexSource;
  if (perm.codexProfileId) focusEntry.codexProfileId = perm.codexProfileId;
  if (typeof perm.codexClientEphemeral === "boolean")
    focusEntry.codexClientEphemeral = perm.codexClientEphemeral;
  // An approval can arrive before the session lifecycle event, so the fallback
  // entry needs the carrier and raw id to raise the app and select the session.
  if (perm.dshCarrier) {
    focusEntry.dshCarrier = perm.dshCarrier;
    if (perm.rawSessionId) focusEntry.rawSessionId = perm.rawSessionId;
  }
  return focusEntry;
}

function markMacTextInputBubble(bub, needsTextInput) {
  if (isMac && needsTextInput) bub.__clawdMacTextInputBubble = true;
}

function buildPermissionBubbleCodexDisplayFields(permEntry) {
  return {
    // Provenance for the renderer: lets the bubble relabel Codex MCP tool calls
    // (issue #445) and render remote Codex fallback notices.
    isCodex: permEntry.isCodex || false,
    displayToolName: permEntry.displayToolName || null,
    displayToolInput: permEntry.displayToolInput || null,
    displayHost: permEntry.host || null,
  };
}

module.exports = function initPermission(ctx) {
  const state = createPermissionState({
    ctx,
    BrowserWindow,
    globalShortcut,
    buildPermissionFocusEntry,
    markMacTextInputBubble,
    buildPermissionBubbleCodexDisplayFields,
    captureFrontApp,
    restoreFrontApp,
  });

  state.wire = createWireResponders(state);
  state.mobile = createMobileObservation(state);
  state.hotkeys = createPermissionHotkeys(state);
  state.overflow = createOverflowQueue(state);
  state.automation = createPermissionAutomation(state);
  state.remote = createRemoteBridge(state);
  state.passive = createPassiveNotifications(state);
  state.presentation = createPermissionPresentation(state);
  state.remoteApproval = createRemoteApprovalCoordinator(state);
  state.decisionResolver = createPermissionDecisionResolver(state);

  function handleImeEditing(event, editing) {
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    const perm = state.pendingPermissions.find((p) => p.bubble === senderWin);
    if (!perm || !perm.bubble || perm.bubble.isDestroyed()) return;
    perm.textInputActive = editing === true;
    state.hotkeys.syncPermissionShortcuts();
    if (!isMac) return;
    const wasEditing = perm.bubble.__clawdMacImeEditing === true;
    if (editing) perm.bubble.__clawdMacImeEditing = true;
    else delete perm.bubble.__clawdMacImeEditing;
    if (typeof ctx.reapplyMacVisibility === "function") ctx.reapplyMacVisibility();
    if (!editing && wasEditing) {
      if (typeof ctx.repositionFloatingBubbles === "function") {
        try {
          ctx.repositionFloatingBubbles();
        } catch {}
      } else {
        state.overflow.repositionBubbles();
        state.overflow.repositionDependentBubbles();
      }
      if (typeof ctx.syncImeEditingPetDodge === "function") {
        try {
          ctx.syncImeEditingPetDodge();
        } catch {}
      }
    }
  }
  state.handleImeEditing = handleImeEditing;

  function cleanup() {
    state.hotkeys.cleanup();
    // Clean up all pending permission requests without deciding on the user's
    // behalf. Each protocol gets its normal no-decision fallback: bodyless
    // replies for supported hooks, socket close for Claude/CodeBuddy, and no
    // bridge reply for opencode-family requests.
    for (const perm of [...state.pendingPermissions]) {
      if (perm._delayTimer) clearTimeout(perm._delayTimer);
      if (perm.autoExpireTimer) clearTimeout(perm.autoExpireTimer);
      if (isPassiveNotifyEntry(perm)) state.passive.dismissPassiveNotify(perm, "Clawd is quitting");
      else state.dismissInteractivePermissionWithoutDecision(perm, "Clawd is quitting");
    }
    state.overflow.destroyQueueWindow({ resetEpisode: true });
    state.permissionBubbleWindows.clear();
  }

  return {
    showPermissionBubble: state.presentation.showPermissionBubble,
    resolvePermissionEntry: state.decisionResolver.resolvePermissionEntry,
    permissionObservation: state.mobile.permissionObservation,
    sendPermissionResponse: state.wire.sendPermissionResponse,
    repositionBubbles: state.overflow.repositionBubbles,
    permLog: state.permLog,
    pendingPermissions: state.pendingPermissions,
    PASSTHROUGH_TOOLS: state.PASSTHROUGH_TOOLS,
    getVisibleBubbleBounds: state.overflow.getVisibleBubbleBounds,
    getPermissionPresentationWindows: state.overflow.getPermissionPresentationWindows,
    hasVisiblePermissionBubbles: state.overflow.hasVisiblePermissionBubbles,
    showPermissionSurfacesForPet: state.overflow.showPermissionSurfacesForPet,
    hidePermissionSurfacesForPet: state.overflow.hidePermissionSurfacesForPet,
    setPermissionSurfacesFullscreenSuppressed:
      state.overflow.setPermissionSurfacesFullscreenSuppressed,
    reconcilePermissionPresentation: state.presentation.reconcilePermissionPresentation,
    addPendingPermission: state.addPendingPermission,
    removePendingPermission: state.removePendingPermission,
    isPermissionEntryLive: state.automation.isPermissionEntryLive,
    canAutoResolvePendingPermission: state.automation.canAutoResolvePendingPermission,
    wouldAutoAllowPermission: state.automation.wouldAutoAllowPermission,
    beginSessionTrustConfirmation: state.beginSessionTrustConfirmation,
    endSessionTrustConfirmation: state.endSessionTrustConfirmation,
    syncPermissionBubbleContent: state.syncPermissionBubbleContent,
    maybeStartRemoteApproval: state.remoteApproval.maybeStartRemoteApproval,
    dismissPermissionForTerminal: state.dismissPermissionForTerminal,
    // Test seam: lets wire-level tests pin which provenance flags reach the
    // renderer (isHermes suppresses the go-to-terminal action — issue #689).
    buildPermissionBubblePayload: state.presentation.buildPermissionBubblePayload,
    handleBubbleHeight: state.handleBubbleHeight,
    handleBubbleExpanded: state.handleBubbleExpanded,
    handleCompositionActive: state.overflow.handleCompositionActive,
    handleQueueDrawerOpen: state.overflow.handleQueueDrawerOpen,
    handleQueueDrawerClose: state.overflow.handleQueueDrawerClose,
    handleQueueSelect: state.overflow.handleQueueSelect,
    handleQueuePresentationAck: state.overflow.handleQueuePresentationAck,
    handleDecide: state.decisionResolver.handleDecide,
    handleImeEditing,
    handleBubbleRendererGone: state.handleBubbleRendererGone,
    cleanup,
    showCodexNotifyBubble: state.passive.showCodexNotifyBubble,
    clearCodexNotifyBubbles: state.passive.clearCodexNotifyBubbles,
    showCodexRemoteFallbackNotice: state.passive.showCodexRemoteFallbackNotice,
    refreshCodexRemoteFallbackNotice: state.passive.refreshCodexRemoteFallbackNotice,
    dismissCodexRemoteFallbackNotice: state.passive.dismissCodexRemoteFallbackNotice,
    queueCodexRemoteFallbackForEntry: state.passive.queueCodexRemoteFallbackForEntry,
    showCodexUserInputBubble: state.passive.showCodexUserInputBubble,
    clearCodexUserInputBubbles: state.passive.clearCodexUserInputBubbles,
    showClaudeTurnAskBubble: state.passive.showClaudeTurnAskBubble,
    clearClaudeTurnAskBubbles: state.passive.clearClaudeTurnAskBubbles,
    showTaskDoneBubble: state.passive.showTaskDoneBubble,
    showKimiNotifyBubble: state.passive.showKimiNotifyBubble,
    clearKimiNotifyBubbles: state.passive.clearKimiNotifyBubbles,
    showKiroDesktopReminder: state.passive.showKiroDesktopReminder,
    removeKiroDesktopReminder: state.passive.removeKiroDesktopReminder,
    refreshPassiveNotifyAutoClose: state.passive.refreshPassiveNotifyAutoClose,
    refreshPermissionAutoCloseForPolicy: state.refreshPermissionAutoCloseForPolicy,
    dismissPermissionsByAgent: state.dismissPermissionsByAgent,
    dismissInteractivePermissionBubbles: state.dismissInteractivePermissionBubbles,
    dismissPermissionsForSession: state.dismissPermissionsForSession,
    dismissPermissionsForDnd: state.dismissPermissionsForDnd,
    dismissOpencodeFamilyPermissionResolvedExternally:
      state.dismissOpencodeFamilyPermissionResolvedExternally,
    syncPermissionShortcuts: state.hotkeys.syncPermissionShortcuts,
    replyOpencodeFamilyPermission: state.wire.replyOpencodeFamilyPermission,
    sendOpencodeV2Response: state.wire.sendOpencodeV2Response,
    sendOpencodeV2NoDecisionResponse: state.wire.sendOpencodeV2NoDecisionResponse,
  };
};

module.exports.registerPermissionIpc = registerPermissionIpc;

// Test-only exports — bypasses the initPermission factory so unit tests can
// hit the pure layout function without standing up Electron / ctx mocks.
module.exports.__test = {
  computeBubbleStackLayout,
  computePassiveNotifyRemainingMs,
  computePermissionAutoCloseRemainingMs,
  clampBubbleHeight,
  shouldSuppressCodexNotifyBubble,
  sanitizeCodexPermissionDecision,
  buildCodexPermissionResponseBody,
  buildQwenCodePermissionResponseBody,
  buildZcodePermissionResponseBody,
  sanitizeAntigravityPermissionDecision,
  buildAntigravityPermissionResponseBody,
  buildElicitationUpdatedInput,
  remapIndexedElicitationAnswers,
  validateAndRemapIndexedElicitationAnswers,
  collectVisibleWindowBounds,
  areBubbleBoundsSafe,
  stackHeightForSizes,
  computeQueueCommitDeadline,
  queueAgentLabel,
  buildPermissionFocusEntry,
};
