"use strict";

const { getClaudeStopDisposition } = require("../hooks/claude-stop-disposition");
const { clearSubagentTracker, hasSubagentHoldEvidence } = require("./subagent-lifecycle");

const KIMI_HOLD_CLEAR_EVENTS = new Set([
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "StopFailure",
  "UserPromptSubmit",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
  "Notification",
  "PermissionResult",
  "Interrupt",
]);

function handlePreservedClaudePhase(deps, sessionId, event, opts, phase) {
  const {
    sessions,
    recordAcceptedRecapEvent,
    getLastSessionSnapshot,
    isClaudeElicitationCompletionTool,
    scheduleClaudeTranscriptCompletionProbe,
    updateSessionMetadata,
  } = deps;
  const existing = sessions.get(sessionId);
  const syntheticToolStart =
    event === "SubagentStart" && opts.subagentLifecycleSource === "synthetic-tool";
  if (phase.countToolCall && existing && (event === "PreToolUse" || syntheticToolStart)) {
    recordAcceptedRecapEvent(
      {
        occurredAt:
          Number.isSafeInteger(opts.recapOccurredAt) && opts.recapOccurredAt >= 0
            ? opts.recapOccurredAt
            : Date.now(),
        agentId: "claude-code",
        sessionId,
        rawSessionId: existing.rawSessionId || sessionId,
        profileId: existing.profileId || "local",
        host: existing.host || null,
        wslDistro: existing.wslDistro || null,
        event: "PreToolUse",
        toolUseId: opts.toolUseId,
        recapSuppressed: opts.recapSuppressed,
        recapIsSubagent: opts.recapIsSubagent,
        subagentId: opts.subagentId,
        subagentType: opts.subagentType,
      },
      getLastSessionSnapshot()
    );
  }
  if (
    phase.reason === "settled-tool-tail" &&
    event === "PostToolUse" &&
    existing &&
    existing.state === "thinking" &&
    isClaudeElicitationCompletionTool(opts.toolName || (existing && existing.lastToolName))
  ) {
    scheduleClaudeTranscriptCompletionProbe(
      sessionId,
      opts.transcriptPath || (existing && existing.transcriptPath),
      existing && existing.state === "thinking"
    );
  }
  return updateSessionMetadata(sessionId, {
    expectedAgentId: "claude-code",
    contextUsage: opts.contextUsage,
    contextUsageOrigin: opts.contextUsageOrigin,
    sessionTitle: opts.sessionTitleFromPrompt ? null : opts.sessionTitle,
    model: opts.model,
  });
}

function resolveClaudeStopGate(deps, sessionId, state, event, context) {
  const { cancelCompletionDebounce, debugSession, scheduleCompletionDebounce } = deps;
  const {
    opts,
    existing,
    isClaudeMainStop,
    duplicateCompletionVisualAtEntry,
    backgroundTasksCount,
    backgroundSubagentsCount,
    sessionCronsCount,
    stopHookActive,
    incomingAssistantLastOutput,
    assistantLastOutputTruncated,
    srcHeadless,
    recapOccurredAt,
  } = context;

  const typedSubagentSnapshotKnown =
    Object.prototype.hasOwnProperty.call(opts, "backgroundSubagentsCount") &&
    Number.isSafeInteger(backgroundSubagentsCount) &&
    backgroundSubagentsCount >= 0;
  const incomingTypedSubagentCount = typedSubagentSnapshotKnown ? backgroundSubagentsCount : 0;
  const typedSubagentSnapshotIsZero =
    typedSubagentSnapshotKnown && incomingTypedSubagentCount === 0;
  const existingTypedSubagentHold = !!(
    existing &&
    Number.isFinite(existing.claudeBackgroundSubagentHoldAt) &&
    existing.claudeBackgroundSubagentHoldAt > 0
  );
  const effectiveTypedSubagentHold =
    incomingTypedSubagentCount > 0 || (existingTypedSubagentHold && !typedSubagentSnapshotKnown);

  let claudeBackgroundSubagentHoldAt = existingTypedSubagentHold
    ? existing.claudeBackgroundSubagentHoldAt
    : null;
  if (isClaudeMainStop && duplicateCompletionVisualAtEntry) {
    claudeBackgroundSubagentHoldAt = null;
  } else if (isClaudeMainStop && incomingTypedSubagentCount > 0) {
    claudeBackgroundSubagentHoldAt = Math.max(1, Date.now());
  } else if (isClaudeMainStop && typedSubagentSnapshotIsZero) {
    claudeBackgroundSubagentHoldAt = null;
  }

  let nextState = state;
  let nextEvent = event;
  if (!duplicateCompletionVisualAtEntry && isClaudeMainStop) {
    cancelCompletionDebounce(sessionId, "stop-superseded");
    const disposition = getClaudeStopDisposition({
      backgroundTasksCount,
      backgroundSubagentsCount: typedSubagentSnapshotKnown ? incomingTypedSubagentCount : undefined,
      sessionCronsCount,
      stopHookActive,
      hasFinalAssistantText: !!incomingAssistantLastOutput,
      headless: srcHeadless,
    });
    const hardLiveWork = disposition.kind === "hold" || effectiveTypedSubagentHold;
    const debounceMs = hardLiveWork ? 0 : disposition.debounceMs;
    if (hardLiveWork || debounceMs > 0) {
      nextState = "working";
      nextEvent = null;
      if (hardLiveWork) {
        debugSession(
          `stop-gate sid=${sessionId} bg=${backgroundTasksCount} subagents=${typedSubagentSnapshotKnown ? incomingTypedSubagentCount : "unknown"} crons=${sessionCronsCount} active=${stopHookActive} action=hold-working`
        );
      } else {
        if (backgroundTasksCount > 0) {
          debugSession(
            `stop-gate sid=${sessionId} bg=${backgroundTasksCount} crons=${sessionCronsCount} active=${stopHookActive} action=debounce-working`
          );
        }
        scheduleCompletionDebounce(sessionId, debounceMs, {
          occurredAt: recapOccurredAt,
          text: incomingAssistantLastOutput,
          truncated: assistantLastOutputTruncated === true,
        });
      }
    }
  }

  return {
    state: nextState,
    event: nextEvent,
    typedSubagentSnapshotIsZero,
    claudeBackgroundSubagentHoldAt,
  };
}

function shouldDropQwenSelfSubmit(deps, sessionId, existing, event, srcAgentId) {
  const { getQwenSelfSubmitWindowMs, isQwenSelfSubmitFilterEnabled, debugSession } = deps;
  if (
    event === "UserPromptSubmit" &&
    srcAgentId === "qwen-code" &&
    existing &&
    Number.isFinite(existing.lastToolBoundaryAt) &&
    Date.now() - existing.lastToolBoundaryAt < getQwenSelfSubmitWindowMs() &&
    !(Number.isFinite(existing.lastStopAt) && existing.lastStopAt >= existing.lastToolBoundaryAt) &&
    isQwenSelfSubmitFilterEnabled()
  ) {
    debugSession(
      `qwen self-submit drop sid=${sessionId} elapsed=${Date.now() - existing.lastToolBoundaryAt}ms`
    );
    return true;
  }
  return false;
}

function updateSubagentTrackerForEvent(deps, subagentTracker, context) {
  const { SESSION_END_EVENTS } = deps;
  const {
    event,
    preserveState,
    normalizedSubagentId,
    sessionStartSource,
    isSubagentStart,
    isSubagentStop,
    isSubagentScopedSessionEnd,
    isSyntheticSubagentStart,
    isClaudeMainStop,
    typedSubagentSnapshotIsZero,
    duplicateCompletionVisualAtEntry,
  } = context;
  let { claudeBackgroundSubagentHoldAt } = context;

  if (event && preserveState !== true) subagentTracker.recoveredFloor = false;
  if (
    event === "SessionStart" &&
    !normalizedSubagentId &&
    (sessionStartSource === "startup" || sessionStartSource === "clear")
  ) {
    clearSubagentTracker(subagentTracker);
    claudeBackgroundSubagentHoldAt = null;
  }
  if (event === "UserPromptSubmit" && !normalizedSubagentId) {
    subagentTracker.legacyFloor = false;
    subagentTracker.recoveredFloor = false;
  }
  if (isSubagentStart) {
    subagentTracker.recoveredFloor = false;
    if (isSyntheticSubagentStart) {
      subagentTracker.legacyFloor = true;
      if (normalizedSubagentId) subagentTracker.confirmedIds.add(normalizedSubagentId);
    } else if (normalizedSubagentId) {
      subagentTracker.confirmedIds.add(normalizedSubagentId);
    } else {
      subagentTracker.legacyFloor = true;
    }
  } else if (isSubagentStop || isSubagentScopedSessionEnd) {
    subagentTracker.recoveredFloor = false;
    if (normalizedSubagentId) subagentTracker.confirmedIds.delete(normalizedSubagentId);
    subagentTracker.legacyFloor = false;
  } else if (normalizedSubagentId && !SESSION_END_EVENTS.has(event)) {
    subagentTracker.confirmedIds.add(normalizedSubagentId);
  }
  if (
    (isSubagentStop || isSubagentScopedSessionEnd) &&
    typedSubagentSnapshotIsZero &&
    !hasSubagentHoldEvidence(subagentTracker)
  ) {
    claudeBackgroundSubagentHoldAt = null;
  }
  if (
    (event === "Stop" && !normalizedSubagentId) ||
    (isClaudeMainStop && typedSubagentSnapshotIsZero) ||
    (isClaudeMainStop && duplicateCompletionVisualAtEntry)
  ) {
    clearSubagentTracker(subagentTracker);
  }
  return claudeBackgroundSubagentHoldAt;
}

function reconcileKimiPermissionHolds(deps, sessionId, event, srcAgentId, opts) {
  if (srcAgentId !== "kimi-cli") return;
  const {
    kimiPermissionGateLedgers,
    kimiPermissionHolds,
    closeKimiPermissionGate,
    stopKimiPermissionPoll,
    schedulePermissionSuspect,
    disposeKimiPermissionSession,
    cancelPermissionSuspect,
    openKimiPermissionGate,
    buildKimiGateDetail,
  } = deps;
  const {
    permissionGated = false,
    permissionGateId = null,
    permissionGateOpen = false,
    permissionSuspect = false,
    toolName = null,
    permissionAction = null,
    permissionCommand = null,
    permissionToolInput = null,
  } = opts;

  if (KIMI_HOLD_CLEAR_EVENTS.has(event)) {
    if (event === "PostToolUse" || event === "PostToolUseFailure") {
      if (permissionGated === true) closeKimiPermissionGate(sessionId, permissionGateId);
      stopKimiPermissionPoll(sessionId);
      const pendingGates = kimiPermissionGateLedgers.get(sessionId);
      if (pendingGates && pendingGates.length) {
        schedulePermissionSuspect(sessionId, pendingGates[0].detail);
      }
    } else {
      disposeKimiPermissionSession(sessionId);
    }
  }

  if (event === "PreToolUse") {
    const pendingGates = kimiPermissionGateLedgers.get(sessionId);
    const preservePendingGateCue =
      permissionGateOpen !== true && pendingGates && pendingGates.length > 0;
    if (!preservePendingGateCue) {
      if (kimiPermissionHolds.has(sessionId)) stopKimiPermissionPoll(sessionId);
      else cancelPermissionSuspect(sessionId);
    }
  }

  if (permissionSuspect === true && event === "PreToolUse") {
    if (permissionGateOpen === true) {
      openKimiPermissionGate(
        sessionId,
        permissionGateId,
        buildKimiGateDetail(toolName, permissionAction, permissionCommand, permissionToolInput)
      );
    }
    const gates = kimiPermissionGateLedgers.get(sessionId);
    const headDetail =
      gates && gates.length
        ? gates[0].detail
        : buildKimiGateDetail(toolName, permissionAction, permissionCommand, permissionToolInput);
    schedulePermissionSuspect(sessionId, headDetail);
  }
}

module.exports = {
  handlePreservedClaudePhase,
  resolveClaudeStopGate,
  shouldDropQwenSelfSubmit,
  updateSubagentTrackerForEvent,
  reconcileKimiPermissionHolds,
};
