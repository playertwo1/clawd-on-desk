// src/permission/state.js — Shared permission state container and core lifecycle helpers

const { execFile } = require("child_process");
const { createTranslator } = require("../i18n");
const { isOpencodeFamilyEntry } = require("../../agents/opencode-family");
const { isPassiveNotifyEntry, isNativeQuestionNotify } = require("../passive-notify-entry");
const { DEFAULT_CODEX_PROFILE_ID } = require("../codex-profiles");
const { normalizeOpencodeFamilyBridgeUrl } = require("../opencode-family-bridge-url");
const {
  normalizeExternalFamilyPermissionIdentity,
  opencodeFamilyBridgeTokensEqual,
} = require("../opencode-family-permission-identity");
const { isValidInteraction, isDecisionInteraction } = require("../permission-automation-policy");
const { getPolicy, computePermissionAutoCloseRemainingMs } = require("./passive-notifications");

const isMac = process.platform === "darwin";
const isLinux = process.platform === "linux";
const isWin = process.platform === "win32";

const RESTORE_FOCUS_DELAY_MS = 300;
const MAC_FLOATING_TOPMOST_DELAY_MS = 120;
const WIN_TOPMOST_LEVEL = "pop-up-menu";
const LINUX_WINDOW_TYPE = "toolbar";
const BUBBLE_HEIGHT_RESERVE = 24;
const BUBBLE_BASE_WIDTH = 340;
const BUBBLE_EXPANDED_BASE_WIDTH = 500;
const BUBBLE_EXPANDED_PREFERRED_HEIGHT = 620;
const BUBBLE_EXPANDED_WORK_AREA_RATIO = 0.6;
const BUBBLE_EXPANDED_CHROME_FALLBACK = 190;
const BUBBLE_EXPANDED_DETAIL_LINE_FALLBACK = 18;
const BUBBLE_EXPANDED_MIN_DETAIL_LINES = 5;
const BUBBLE_MAX_WORK_AREA_WIDTH_RATIO = 0.9;
const OVERFLOW_EXIT_SLACK_BASE = 30;
const QUEUE_COMPACT_BASE_HEIGHT = 64;
const QUEUE_DRAWER_PREFERRED_HEIGHT = 620;
const QUEUE_COMMIT_TIMEOUT_MS = 1500;
const QUEUE_SUMMARY_MAX = 120;
const PLAN_FEEDBACK_MAX_LENGTH = 4000;
const REMOTE_RICH_APPROVAL_AGENT_IDS = new Set(["claude-code", "codebuddy"]);

const PERMISSION_CONSTANTS = Object.freeze({
  RESTORE_FOCUS_DELAY_MS,
  MAC_FLOATING_TOPMOST_DELAY_MS,
  WIN_TOPMOST_LEVEL,
  LINUX_WINDOW_TYPE,
  BUBBLE_HEIGHT_RESERVE,
  BUBBLE_BASE_WIDTH,
  BUBBLE_EXPANDED_BASE_WIDTH,
  BUBBLE_EXPANDED_PREFERRED_HEIGHT,
  BUBBLE_EXPANDED_WORK_AREA_RATIO,
  BUBBLE_EXPANDED_CHROME_FALLBACK,
  BUBBLE_EXPANDED_DETAIL_LINE_FALLBACK,
  BUBBLE_EXPANDED_MIN_DETAIL_LINES,
  BUBBLE_MAX_WORK_AREA_WIDTH_RATIO,
  OVERFLOW_EXIT_SLACK_BASE,
  QUEUE_COMPACT_BASE_HEIGHT,
  QUEUE_DRAWER_PREFERRED_HEIGHT,
  QUEUE_COMMIT_TIMEOUT_MS,
  QUEUE_SUMMARY_MAX,
  PLAN_FEEDBACK_MAX_LENGTH,
  REMOTE_RICH_APPROVAL_AGENT_IDS,
});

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

function clampBubbleHeight(naturalHeight, workAreaHeight, reserve = BUBBLE_HEIGHT_RESERVE) {
  const roundedHeight = Math.ceil(Number(naturalHeight));
  if (!Number.isFinite(roundedHeight) || roundedHeight <= 0) return 0;

  const areaHeight = Math.floor(Number(workAreaHeight));
  if (!Number.isFinite(areaHeight) || areaHeight <= 0) return roundedHeight;

  const edgeReserve = Math.max(0, Math.floor(Number(reserve) || 0));
  const maxHeight = Math.max(1, areaHeight - edgeReserve);
  return Math.min(roundedHeight, maxHeight);
}

function deferMacFloatingVisibility(ctx, win) {
  if (!isMac || !win || win.isDestroyed()) return;
  const deferUntil = Date.now() + MAC_FLOATING_TOPMOST_DELAY_MS;
  win.__clawdMacDeferredVisibilityUntil = deferUntil;
  setTimeout(() => {
    if (!win || win.isDestroyed()) return;
    if (win.__clawdMacDeferredVisibilityUntil === deferUntil) {
      delete win.__clawdMacDeferredVisibilityUntil;
    }
    if (typeof ctx.reapplyMacVisibility === "function") ctx.reapplyMacVisibility();
  }, MAC_FLOATING_TOPMOST_DELAY_MS);
}

function canFocusNativeQuestion(perm) {
  return (
    !perm.host &&
    !(
      perm.isCodexUserInputNotify &&
      perm.codexProfileId &&
      perm.codexProfileId !== DEFAULT_CODEX_PROFILE_ID
    )
  );
}

function observationDisposition(reason, decided, changeReason) {
  return Object.freeze({ reason, decided: decided === true, changeReason });
}

function resolutionOptions(reason, decided) {
  return Object.freeze({
    disposition: Object.freeze({ reason, decided: decided === true }),
  });
}

function boundedPermissionIdentityForLog(value) {
  if (typeof value !== "string") return "(invalid)";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally strips control characters from untrusted log values
  const clean = value.replace(/[\u0000-\u001F\u007F-\u009F]/g, " ").trim();
  if (!clean) return "(empty)";
  return clean.length > 120 ? `${clean.slice(0, 119)}…` : clean;
}

function createPermissionState({
  ctx,
  BrowserWindow,
  globalShortcut,
  buildPermissionFocusEntry,
  markMacTextInputBubble,
  buildPermissionBubbleCodexDisplayFields,
  handleImeEditing,
  captureFrontApp: captureFrontAppOverride,
  restoreFrontApp: restoreFrontAppOverride,
}) {
  const t = createTranslator(() => ctx.lang);
  const pendingPermissions = [];
  const presentationByEntry = new WeakMap();
  const mobilePermissionProjection = new Map();
  const mobilePermissionSubscribers = new Set();
  const permissionBubbleWindows = new Set();
  const positionedPermissionWindows = new WeakSet();
  const overflowPresentation = {
    mode: "normal",
    revision: 0,
    nextEntryOrdinal: 1,
    visibleEntryIds: new Set(),
    selectedEntryBySession: new Map(),
    selectedGlobalEntryId: null,
    queueWindow: null,
    queueReady: false,
    queueDrawerOpen: false,
    queueDrawerCommittedOpen: false,
    queueDrawerMeasuredHeight: 0,
    queuePresentedRevision: 0,
    queuePendingCommit: null,
    queueCommitDeadlineTimer: null,
    queueAttemptedInOverflowEpisode: false,
    queueExpectedDestroy: false,
    queueLastSignature: "",
    queueLastPayload: null,
    queueBounds: null,
    queueCommittedBounds: null,
    petHidden: !!ctx.petHidden,
    petHiddenCutoffOrdinal: null,
    fullscreenSuppressed: false,
    reconciling: false,
    reconcileAgain: false,
  };

  const PASSTHROUGH_TOOLS = new Set([
    "TaskCreate",
    "TaskUpdate",
    "TaskGet",
    "TaskList",
    "TaskStop",
    "TaskOutput",
  ]);

  const state = {
    ctx,
    t,
    BrowserWindow,
    globalShortcut,
    isMac: process.platform === "darwin",
    isWin: process.platform === "win32",
    isLinux: process.platform === "linux",
    constants: PERMISSION_CONSTANTS,
    PASSTHROUGH_TOOLS,
    pendingPermissions,
    expandedPermissionEntry: null,
    presentationByEntry,
    mobilePermissionProjection,
    mobilePermissionSubscribers,
    mobilePermissionObservationEnabled: false,
    permissionBubbleWindows,
    positionedPermissionWindows,
    overflowPresentation,
    getPolicy,
    clampBubbleHeight,
    deferMacFloatingVisibility,
    canFocusNativeQuestion,
    buildPermissionFocusEntry,
    markMacTextInputBubble,
    buildPermissionBubbleCodexDisplayFields,
    captureFrontApp: captureFrontAppOverride || captureFrontApp,
    restoreFrontApp: restoreFrontAppOverride || restoreFrontApp,
    observationDisposition,
    resolutionOptions,
    handleImeEditing,
    // Subsystem references attached by initPermission
    wire: null,
    mobile: null,
    hotkeys: null,
    overflow: null,
    automation: null,
    remote: null,
    passive: null,
    presentation: null,
    remoteApproval: null,
    decisionResolver: null,
  };

  function permLog(msg) {
    if (!ctx.permDebugLog) return;
    const { rotatedAppend } = require("../log-rotate");
    rotatedAppend(ctx.permDebugLog, `[${new Date().toISOString()}] ${msg}\n`);
  }

  function clearExpandedPermissionEntryIf(entry) {
    if (state.expandedPermissionEntry === entry) state.expandedPermissionEntry = null;
  }

  function notifyPermissionsChanged(reason) {
    if (
      state.expandedPermissionEntry &&
      !pendingPermissions.includes(state.expandedPermissionEntry)
    ) {
      state.expandedPermissionEntry = null;
    }
    if (typeof ctx.syncImeEditingPetDodge === "function") {
      try {
        ctx.syncImeEditingPetDodge();
      } catch (err) {
        permLog(`syncImeEditingPetDodge failed: ${err && err.message ? err.message : err}`);
      }
    }
    if (typeof ctx.onPermissionsChanged !== "function") return;
    try {
      ctx.onPermissionsChanged(reason);
    } catch (err) {
      permLog(`onPermissionsChanged failed: ${err && err.message ? err.message : err}`);
    }
  }

  function notifyPermissionResolved(permEntry, reason, behavior = "no-decision") {
    if (!permEntry || isPassiveNotifyEntry(permEntry)) return;
    if (typeof ctx.onPermissionResolved !== "function") return;
    const hasPendingForSession = pendingPermissions.some(
      (entry) => entry && entry.sessionId === permEntry.sessionId && !isPassiveNotifyEntry(entry)
    );
    try {
      ctx.onPermissionResolved(permEntry, {
        reason: reason || "resolved",
        hasPendingForSession,
        behavior: behavior === "allow" || behavior === "deny" ? behavior : "no-decision",
      });
    } catch (err) {
      permLog(`onPermissionResolved failed: ${err && err.message ? err.message : err}`);
    }
  }

  function addPendingPermission(permEntry, reason = "added") {
    pendingPermissions.push(permEntry);
    notifyPermissionsChanged(reason);
    return permEntry;
  }

  function detachPendingPermission(entry, disposition) {
    const idx = pendingPermissions.indexOf(entry);
    if (idx === -1) return false;
    pendingPermissions.splice(idx, 1);
    state.mobile.retractMobilePermissionEntry(entry, disposition);

    notifyPermissionsChanged(
      disposition && disposition.changeReason ? disposition.changeReason : "removed"
    );
    return true;
  }

  function removePendingPermission(permEntry, reason = "removed") {
    return detachPendingPermission(permEntry, observationDisposition("cancelled", false, reason));
  }

  function hidePermissionBubbleSafely(permEntry) {
    const bub = permEntry && permEntry.bubble;
    if (!bub) return false;

    let bubbleDestroyed = false;
    try {
      bubbleDestroyed = typeof bub.isDestroyed === "function" && bub.isDestroyed();
    } catch (err) {
      permLog(
        `permission bubble state check failed: ${err && err.message ? err.message : String(err)}`
      );
      bubbleDestroyed = true;
    }
    if (bubbleDestroyed) return false;

    try {
      const bubbleContents = bub.webContents;
      if (
        bubbleContents &&
        typeof bubbleContents.send === "function" &&
        (typeof bubbleContents.isDestroyed !== "function" || !bubbleContents.isDestroyed())
      ) {
        bubbleContents.send("permission-hide");
      }
    } catch (err) {
      permLog(`permission bubble hide failed: ${err && err.message ? err.message : String(err)}`);
    }

    if (permEntry.hideTimer) clearTimeout(permEntry.hideTimer);
    permEntry.hideTimer = setTimeout(() => {
      try {
        if (
          bub &&
          (typeof bub.isDestroyed !== "function" || !bub.isDestroyed()) &&
          typeof bub.destroy === "function"
        ) {
          bub.destroy();
        }
      } catch (err) {
        permLog(
          `permission bubble destroy failed: ${err && err.message ? err.message : String(err)}`
        );
      }
    }, 250);
    return true;
  }

  function dismissPermissionWithoutDecision(permEntry, message) {
    if (!permEntry) return;
    const idx = pendingPermissions.indexOf(permEntry);
    if (idx === -1) return;
    permLog(
      `auto-close dismiss: tool=${permEntry.toolName} session=${permEntry.sessionId} agent=${permEntry.agentId || "claude-code"}`
    );
    state.decisionResolver.resolvePermissionEntry(
      permEntry,
      "no-decision",
      message || "Auto-closed",
      resolutionOptions("timeout", false)
    );
  }

  function armPermissionAutoCloseTimer(permEntry) {
    if (!permEntry || isPassiveNotifyEntry(permEntry)) return;
    if (permEntry.autoCloseTimer) {
      clearTimeout(permEntry.autoCloseTimer);
      permEntry.autoCloseTimer = null;
    }
    if (!pendingPermissions.includes(permEntry)) return;
    if (permEntry.trustConfirming === true || isDecisionInteraction(permEntry.interaction)) return;
    const policy = getPolicy(ctx, "permission");
    if (!policy.enabled || !(policy.autoCloseMs > 0)) return;
    const remaining = computePermissionAutoCloseRemainingMs(
      permEntry,
      policy.autoCloseMs,
      Date.now()
    );
    if (remaining === 0) {
      dismissPermissionWithoutDecision(permEntry, "Auto-closed before timer armed");
      return;
    }
    permEntry.autoCloseTimer = setTimeout(() => {
      permEntry.autoCloseTimer = null;
      dismissPermissionWithoutDecision(permEntry, "Auto-closed after configured timeout");
    }, remaining);
  }

  function refreshPermissionAutoCloseForPolicy() {
    for (const perm of [...pendingPermissions]) {
      armPermissionAutoCloseTimer(perm);
    }
  }

  function handlePermissionBubbleFailure(permEntry, reason) {
    permEntry._bubbleFatalHandled = true;
    if (isPassiveNotifyEntry(permEntry)) {
      permLog(
        `passive notification bubble failed; dismissing: ${reason} tool=${permEntry.toolName} session=${permEntry.sessionId} agent=${permEntry.agentId || "unknown"}`
      );
      state.passive.dismissPassiveNotify(permEntry, `bubble-failed:${reason}`);
      return true;
    }
    permLog(
      `permission bubble failed; returning no-decision: ${reason} tool=${permEntry.toolName} session=${permEntry.sessionId} agent=${permEntry.agentId || "unknown"}`
    );
    state.passive.queueCodexRemoteFallbackForEntry(permEntry);
    state.decisionResolver.resolvePermissionEntry(
      permEntry,
      "no-decision",
      reason,
      resolutionOptions("cancelled", false)
    );
    return true;
  }

  function syncPermissionBubbleContent(permEntry) {
    const bub = permEntry && permEntry.bubble;
    if (!bub || bub.isDestroyed() || !permEntry.bubbleReady) return false;
    bub.webContents.send(
      "permission-show",
      state.presentation.buildPermissionBubblePayload(permEntry)
    );
    return true;
  }

  function sendPermissionPresentation(permEntry) {
    const bub = permEntry && permEntry.bubble;
    if (!bub || bub.isDestroyed() || !permEntry.bubbleReady) return false;
    state.overflow.ensureBubblePresentationState(permEntry);
    bub.webContents.send("permission-presentation", {
      expanded: permEntry.expanded === true,
      measurementEpoch: permEntry.measurementEpoch,
    });
    return true;
  }

  function beginSessionTrustConfirmation(permEntry) {
    if (!state.automation.isPermissionEntryLive(permEntry) || permEntry.trustConfirming === true)
      return false;
    permEntry.trustConfirming = true;
    permEntry.autoClosePauseStartedAt = Date.now();
    if (permEntry.autoCloseTimer) {
      clearTimeout(permEntry.autoCloseTimer);
      permEntry.autoCloseTimer = null;
    }
    return true;
  }

  function endSessionTrustConfirmation(permEntry, options = {}) {
    if (!permEntry) return false;
    const now = Date.now();
    if (Number.isFinite(permEntry.autoClosePauseStartedAt)) {
      const elapsed = Math.max(0, now - permEntry.autoClosePauseStartedAt);
      permEntry.autoClosePausedTotalMs =
        Math.max(0, Number(permEntry.autoClosePausedTotalMs) || 0) + elapsed;
    }
    permEntry.autoClosePauseStartedAt = null;
    permEntry.trustConfirming = false;
    if (options.rearm === true) armPermissionAutoCloseTimer(permEntry);
    return true;
  }

  function dismissPermissionForTerminal(perm) {
    if (!perm) return;
    if (perm.remoteOnly) {
      state.decisionResolver.resolvePermissionEntry(
        perm,
        "no-decision",
        "Go to terminal from remote approval",
        resolutionOptions("handed_to_terminal", false)
      );
      ctx.focusTerminalForSession(perm.sessionId, {
        fallbackEntry: buildPermissionFocusEntry(perm),
      });
      return;
    }
    const remoteOutcome = perm.remoteApprovalResolution || {
      decision: "terminal",
      actionLabel: "前往终端",
      source: "desktop",
    };
    state.remote.cancelRemoteApproval(perm, {
      outcome: remoteOutcome,
      skipClientName: perm.remoteApprovalSkipClientName,
    });
    if (
      detachPendingPermission(
        perm,
        observationDisposition("handed_to_terminal", false, "deny-and-focus")
      )
    ) {
      notifyPermissionResolved(perm, "deny-and-focus");
    }
    const { res, abortHandler } = perm;
    if (res && abortHandler) {
      try {
        res.removeListener("close", abortHandler);
      } catch {}
    }
    if (res && !res.writableEnded && !res.destroyed) {
      try {
        res.destroy();
      } catch {}
    }
    hidePermissionBubbleSafely(perm);
    state.overflow.repositionBubbles();
    state.overflow.repositionDependentBubbles();
    state.hotkeys.syncPermissionShortcuts();
    ctx.focusTerminalForSession(perm.sessionId, { fallbackEntry: buildPermissionFocusEntry(perm) });
  }

  function dismissInteractivePermissionWithoutDecision(perm, reason) {
    detachPendingPermission(perm, observationDisposition("suppressed", false, "dismissed"));
    state.remote.cancelRemoteApproval(perm);
    if (perm._delayTimer) {
      clearTimeout(perm._delayTimer);
      perm._delayTimer = null;
    }
    if (perm.autoCloseTimer) {
      clearTimeout(perm.autoCloseTimer);
      perm.autoCloseTimer = null;
    }
    if (perm.abortHandler && perm.res) {
      try {
        perm.res.removeListener("close", perm.abortHandler);
      } catch {}
    }
    hidePermissionBubbleSafely(perm);
    if (perm.isFamilyQuestion) {
      state.wire.sendNoDecisionResponse(perm.res, reason || "question-dismissed", "question");
    } else if (perm.isCodex) {
      state.wire.sendCodexNoDecisionResponse(perm.res, reason || "permission-dismissed");
    } else if (perm.isQwenCode) {
      state.wire.sendQwenCodeNoDecisionResponse(perm.res, reason || "permission-dismissed");
    } else if (perm.isOpencodeV2) {
      state.wire.sendOpencodeV2NoDecisionResponse(perm.res, reason || "permission-dismissed");
    } else if (perm.isZcode) {
      state.wire.sendZcodeNoDecisionResponse(perm.res, reason || "permission-dismissed");
    } else if (perm.isCopilotCli) {
      state.wire.sendCopilotNoDecisionResponse(perm.res, reason || "permission-dismissed");
    } else if (perm.isAntigravity) {
      state.wire.sendAntigravityNoDecisionResponse(perm.res, reason || "permission-dismissed");
    } else if (perm.isHermes) {
      state.wire.sendHermesNoDecisionResponse(perm.res, reason || "permission-dismissed");
    } else if (perm.isDsh) {
      state.wire.sendDshNoDecisionResponse(perm.res, reason || "permission-dismissed");
    } else if (!isOpencodeFamilyEntry(perm) && perm.res && !perm.res.destroyed) {
      try {
        perm.res.destroy();
      } catch {}
    }
  }

  function dismissOpencodeFamilyPermissionResolvedExternally(identity) {
    const normalized = normalizeExternalFamilyPermissionIdentity(identity);
    if (!normalized) {
      permLog("opencode-family external resolve no-op: invalid identity");
      return 0;
    }

    const matches = pendingPermissions.filter((entry) => {
      if (!isOpencodeFamilyEntry(entry) || entry.agentId !== normalized.agentId) return false;
      if (entry.familyRequestId !== normalized.requestId) return false;
      if (entry.sessionId !== normalized.sessionId) return false;
      const entryBridgeUrl = normalizeOpencodeFamilyBridgeUrl(entry.familyBridgeUrl);
      if (!entryBridgeUrl || entryBridgeUrl !== normalized.bridgeUrl) return false;
      return opencodeFamilyBridgeTokensEqual(entry.familyBridgeToken, normalized.bridgeToken);
    });

    if (matches.length === 0) {
      permLog(
        `opencode-family external resolve no-op: agent=${normalized.agentId} request=${boundedPermissionIdentityForLog(normalized.requestId)}`
      );
      return 0;
    }

    const externalDisposition = observationDisposition(
      "handed_to_terminal",
      true,
      "resolved-externally"
    );
    for (const entry of matches) {
      const index = pendingPermissions.indexOf(entry);
      if (index === -1) continue;
      pendingPermissions.splice(index, 1);
      state.mobile.retractMobilePermissionEntry(entry, externalDisposition);
    }
    notifyPermissionsChanged("resolved-externally");

    for (const entry of matches) {
      state.remote.cancelRemoteApproval(entry, { reason: "resolved-externally" });
      if (entry._delayTimer) {
        clearTimeout(entry._delayTimer);
        entry._delayTimer = null;
      }
      if (entry.autoCloseTimer) {
        clearTimeout(entry.autoCloseTimer);
        entry.autoCloseTimer = null;
      }
      if (entry.autoExpireTimer) {
        clearTimeout(entry.autoExpireTimer);
        entry.autoExpireTimer = null;
      }
      if (entry.abortHandler && entry.res) {
        try {
          entry.res.removeListener("close", entry.abortHandler);
        } catch {}
      }
      hidePermissionBubbleSafely(entry);
      notifyPermissionResolved(entry, "resolved-externally");
    }

    state.overflow.repositionBubbles();
    state.overflow.repositionDependentBubbles();
    state.hotkeys.syncPermissionShortcuts();
    permLog(
      `opencode-family external resolve matched: agent=${normalized.agentId} request=${boundedPermissionIdentityForLog(normalized.requestId)} count=${matches.length}`
    );
    return matches.length;
  }

  function dismissPermissionsByAgent(agentId, options = {}) {
    if (!agentId) return 0;
    const subagentOnly = !!(options && options.subagentOnly);
    const matchesScope = (p) =>
      !subagentOnly || (p.subagentId && !isDecisionInteraction(p.interaction));
    const toDismiss = pendingPermissions.filter(
      (p) => p && p.agentId === agentId && matchesScope(p)
    );
    if (toDismiss.length === 0) return 0;
    const reason = subagentOnly
      ? `dismiss-by-agent-subagent:${agentId}`
      : `dismiss-by-agent:${agentId}`;
    for (const perm of toDismiss) {
      if (isPassiveNotifyEntry(perm)) {
        state.passive.dismissPassiveNotify(perm, reason);
        continue;
      }
      dismissInteractivePermissionWithoutDecision(perm, reason);
    }
    state.overflow.repositionBubbles();
    state.overflow.repositionDependentBubbles();
    state.hotkeys.syncPermissionShortcuts();
    permLog(
      `dismissPermissionsByAgent(${agentId}${subagentOnly ? ", subagent-only" : ""}): cleared ${toDismiss.length}`
    );
    return toDismiss.length;
  }

  function dismissPermissionsForSession(sessionId, reason = "session-dismissed") {
    const id = typeof sessionId === "string" ? sessionId : "";
    if (!id) return 0;
    const toDismiss = pendingPermissions.filter((p) => p && p.sessionId === id);
    if (toDismiss.length === 0) return 0;
    for (const perm of toDismiss) {
      if (isPassiveNotifyEntry(perm)) {
        state.passive.dismissPassiveNotify(perm, reason);
        continue;
      }
      dismissInteractivePermissionWithoutDecision(perm, reason);
    }
    state.overflow.repositionBubbles();
    state.overflow.repositionDependentBubbles();
    state.hotkeys.syncPermissionShortcuts();
    permLog(`dismissPermissionsForSession(${id}): cleared ${toDismiss.length}`);
    return toDismiss.length;
  }

  function dismissInteractivePermissionBubbles() {
    const toDismiss = pendingPermissions.filter((p) => p && !isPassiveNotifyEntry(p));
    if (toDismiss.length === 0) return 0;
    for (const perm of toDismiss) {
      dismissInteractivePermissionWithoutDecision(perm, "interactive-bubbles-dismissed");
    }
    state.overflow.repositionBubbles();
    state.overflow.repositionDependentBubbles();
    state.hotkeys.syncPermissionShortcuts();
    permLog(`dismissInteractivePermissionBubbles(): cleared ${toDismiss.length}`);
    return toDismiss.length;
  }

  function dismissPermissionsForDnd() {
    const toDismiss = pendingPermissions.filter(Boolean);
    if (toDismiss.length === 0) return 0;
    for (const perm of toDismiss) {
      if (isPassiveNotifyEntry(perm)) {
        state.passive.dismissPassiveNotify(perm, "dnd-enabled");
        continue;
      }
      dismissInteractivePermissionWithoutDecision(perm, "dnd-enabled");
    }
    state.overflow.repositionBubbles();
    state.overflow.repositionDependentBubbles();
    state.hotkeys.syncPermissionShortcuts();
    permLog(`dismissPermissionsForDnd(): cleared ${toDismiss.length}`);
    return toDismiss.length;
  }

  function handleBubbleHeight(event, measurement) {
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    const perm = pendingPermissions.find((p) => p.bubble === senderWin);
    if (!perm) return;
    state.overflow.ensureBubblePresentationState(perm);
    const legacyHeight = typeof measurement === "number" ? measurement : null;
    const height = legacyHeight !== null ? legacyHeight : Number(measurement && measurement.height);
    const bubbleState = legacyHeight !== null ? "compact" : measurement && measurement.state;
    const epoch = legacyHeight !== null ? 0 : Number(measurement && measurement.measurementEpoch);
    if (!(height > 0)) return;
    if (bubbleState !== (perm.expanded ? "expanded" : "compact")) return;
    if (!Number.isInteger(epoch) || epoch !== perm.measurementEpoch) return;

    if (bubbleState === "expanded") {
      perm.expandedMeasuredHeight = Math.ceil(height);
      const chromeHeight = Number(measurement && measurement.chromeHeight);
      const detailLineHeight = Number(measurement && measurement.detailLineHeight);
      if (chromeHeight > 0) perm.expandedChromeHeight = Math.ceil(chromeHeight);
      if (detailLineHeight > 0) perm.expandedDetailLineHeight = Math.ceil(detailLineHeight);
      if (!perm.expandedHeightBudgetMeasured) {
        perm.expandedHeightBudgetMeasured = true;
      }
    } else {
      perm.compactMeasuredHeight = Math.ceil(height);
      perm.measuredHeight = perm.compactMeasuredHeight;
    }
    let requestWindowVisible = true;
    try {
      if (perm.bubble && typeof perm.bubble.isVisible === "function") {
        requestWindowVisible = perm.bubble.isVisible();
      }
    } catch {
      requestWindowVisible = false;
    }
    if (requestWindowVisible) state.remote.announceSlackPermission(perm);
    state.overflow.repositionBubbles();
    state.overflow.repositionDependentBubbles();
  }

  function restoreActiveControlAfterExplicitExpansion(perm, senderWin) {
    const capabilities = isValidInteraction(perm && perm.interaction)
      ? perm.interaction.capabilities
      : {};
    if (capabilities.answerQuestions !== true && capabilities.planFeedback !== true) return;
    try {
      senderWin.focus();
    } catch {}
    try {
      senderWin.webContents.send("permission-restore-active-control");
    } catch {}
  }

  function handleBubbleExpanded(event, expanded) {
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    const perm = pendingPermissions.find((entry) => entry.bubble === senderWin);
    if (!perm) return false;
    if (perm.isKiroDesktopNotify) return false;
    if (isNativeQuestionNotify(perm)) {
      if (expanded === true) {
        state.passive.dismissPassiveNotify(perm, "expand-focus");
        if (canFocusNativeQuestion(perm)) {
          ctx.focusTerminalForSession(perm.sessionId, {
            fallbackEntry: buildPermissionFocusEntry(perm),
          });
        }
      }
      return false;
    }
    state.overflow.ensureBubblePresentationState(perm);
    const wantsExpanded = expanded === true;
    if (wantsExpanded === perm.expanded) {
      sendPermissionPresentation(perm);
      if (wantsExpanded) restoreActiveControlAfterExplicitExpansion(perm, senderWin);
      return true;
    }

    if (wantsExpanded) {
      const previous = state.expandedPermissionEntry;
      if (previous && previous !== perm) {
        state.overflow.ensureBubblePresentationState(previous);
        if (previous.compositionActive) {
          sendPermissionPresentation(previous);
          sendPermissionPresentation(perm);
          return false;
        }
        previous.expanded = false;
        previous.measurementEpoch += 1;
        sendPermissionPresentation(previous);
      }
      perm.expanded = true;
      perm.measurementEpoch += 1;
      perm.expandedHeightBudget = 0;
      perm.expandedBudgetKey = "";
      perm.expandedHeightBudgetMeasured = false;
      state.expandedPermissionEntry = perm;
      state.overflow.repositionBubbles();
      sendPermissionPresentation(perm);

      restoreActiveControlAfterExplicitExpansion(perm, senderWin);
    } else {
      perm.expanded = false;
      perm.measurementEpoch += 1;
      if (state.expandedPermissionEntry === perm) state.expandedPermissionEntry = null;
      sendPermissionPresentation(perm);
      state.overflow.repositionBubbles();
    }
    state.overflow.repositionDependentBubbles();
    state.hotkeys.syncPermissionShortcuts();
    return true;
  }

  function handleBubbleRendererGone(bubble) {
    if (!bubble || !bubble.__clawdMacImeEditing) return;
    delete bubble.__clawdMacImeEditing;
    if (typeof ctx.reapplyMacVisibility === "function") ctx.reapplyMacVisibility();
  }

  Object.assign(state, {
    permLog,
    clearExpandedPermissionEntryIf,
    notifyPermissionsChanged,
    notifyPermissionResolved,
    addPendingPermission,
    removePendingPermission,
    detachPendingPermission,
    hidePermissionBubbleSafely,
    dismissPermissionWithoutDecision,
    armPermissionAutoCloseTimer,
    refreshPermissionAutoCloseForPolicy,
    handlePermissionBubbleFailure,
    syncPermissionBubbleContent,
    sendPermissionPresentation,
    beginSessionTrustConfirmation,
    endSessionTrustConfirmation,
    dismissPermissionForTerminal,
    dismissInteractivePermissionWithoutDecision,
    dismissOpencodeFamilyPermissionResolvedExternally,
    dismissPermissionsByAgent,
    dismissPermissionsForSession,
    dismissInteractivePermissionBubbles,
    dismissPermissionsForDnd,
    handleBubbleHeight,
    handleBubbleExpanded,
    handleBubbleRendererGone,
  });

  return state;
}

module.exports = {
  PERMISSION_CONSTANTS,
  isMac,
  isWin,
  isLinux,
  captureFrontApp,
  restoreFrontApp,
  clampBubbleHeight,
  deferMacFloatingVisibility,
  canFocusNativeQuestion,
  observationDisposition,
  resolutionOptions,
  createPermissionState,
};
