// src/state-completion-gate.js — Stop completion debounce, Claude transcript completion probe, and completion promotion

const { normalizeTranscriptPath } = require("./transcript-path");
const { pushRecentEvent } = require("./state-session-events");
const { clearSubagentTracker, cloneSubagentTracker } = require("./subagent-lifecycle");
const {
  readTranscriptTailEntries: readClaudeTranscriptTailEntries,
  extractLastAssistantTextFromEntries: extractLastClaudeAssistantTextFromEntries,
} = require("../hooks/clawd-hook");

const CLAUDE_ELICITATION_COMPLETION_PROBE_DELAY_MS = 2000;
const CLAUDE_ELICITATION_COMPLETION_PROBE_INTERVAL_MS = 3000;
const CLAUDE_ELICITATION_COMPLETION_PROBE_MAX_MS = 5 * 60 * 1000;
const CLAUDE_ELICITATION_COMPLETION_TOOLS = new Set(["AskUserQuestion"]);

function isClaudeElicitationCompletionTool(toolName) {
  return CLAUDE_ELICITATION_COMPLETION_TOOLS.has(toolName);
}

function hasClaudeBackgroundSubagentCompletionHold(sessionOrTracker) {
  // Only the authoritative typed-count marker may block completion producers.
  return !!(
    sessionOrTracker &&
    Number.isFinite(sessionOrTracker.claudeBackgroundSubagentHoldAt) &&
    sessionOrTracker.claudeBackgroundSubagentHoldAt > 0
  );
}

function createCompletionGateController(kernel) {
  const {
    ctx,
    sessions,
    sessionStateEnteredAt,
    claudeToolPhases,
    codexSubagentPresentation,
    qoderSubagentPresentation,
  } = kernel;

  // #406 Stop completion debounce: sessionId -> record holding one exact Stop
  // as "working" until a quiet window confirms the turn really ended.
  const pendingCompletionDebounces = new Map();
  const claudeTranscriptCompletionProbes = new Map();

  function scheduleCompletionDebounce(sessionId, debounceMs, payload = {}) {
    const existing = pendingCompletionDebounces.get(sessionId);
    if (existing && existing.timer) clearTimeout(existing.timer);
    const text = kernel.normalizeAssistantOutput(payload && payload.text);
    const record = {
      timer: null,
      recapRecordingToken: kernel.recapBridge.captureRecapRecordingToken(),
      occurredAt:
        Number.isSafeInteger(payload.occurredAt) && payload.occurredAt >= 0
          ? payload.occurredAt
          : Date.now(),
      assistantLastOutput: text,
      assistantLastOutputTruncated: !!(text && payload && payload.truncated === true),
    };
    record.timer = setTimeout(() => {
      if (pendingCompletionDebounces.get(sessionId) !== record) return;
      pendingCompletionDebounces.delete(sessionId);
      promoteCompletion(sessionId, {
        recapRecordingToken: record.recapRecordingToken,
        occurredAt: record.occurredAt,
        text: record.assistantLastOutput,
        truncated: record.assistantLastOutputTruncated,
      });
    }, debounceMs);
    pendingCompletionDebounces.set(sessionId, record);
  }

  function cancelCompletionDebounce(sessionId, reason) {
    const record = pendingCompletionDebounces.get(sessionId);
    if (!record) return;
    if (record.timer) clearTimeout(record.timer);
    pendingCompletionDebounces.delete(sessionId);
    kernel.debugSession(`stop-debounce cancel sid=${sessionId} by=${reason || "-"}`);
  }

  function clearAllCompletionDebounces() {
    for (const record of pendingCompletionDebounces.values()) {
      if (record && record.timer) clearTimeout(record.timer);
    }
    pendingCompletionDebounces.clear();
  }

  function cancelClaudeTranscriptCompletionProbe(sessionId, reason) {
    const existing = claudeTranscriptCompletionProbes.get(sessionId);
    if (!existing) return;
    clearTimeout(existing.timer);
    claudeTranscriptCompletionProbes.delete(sessionId);
    kernel.debugSession(`claude-transcript-stop-probe cancel sid=${sessionId} by=${reason || "-"}`);
  }

  function clearAllClaudeTranscriptCompletionProbes() {
    for (const { timer } of claudeTranscriptCompletionProbes.values()) clearTimeout(timer);
    claudeTranscriptCompletionProbes.clear();
  }

  function deleteSessionWithCompletionCleanup(sessionId, reason) {
    kernel.codexLifecycle.cleanupSession(sessionId, reason, sessions.get(sessionId));
    codexSubagentPresentation.delete(sessionId);
    qoderSubagentPresentation.delete(sessionId);
    cancelCompletionDebounce(sessionId, reason);
    cancelClaudeTranscriptCompletionProbe(sessionId, reason);
    sessionStateEnteredAt.delete(sessionId);
    const removed = sessions.delete(sessionId);
    if (removed && typeof ctx.onSessionDeleted === "function")
      ctx.onSessionDeleted(sessionId, reason);
    return removed;
  }

  function scheduleClaudeTranscriptCompletionProbe(
    sessionId,
    transcriptPath,
    allowThinking = false
  ) {
    const safePath = normalizeTranscriptPath(transcriptPath);
    if (!safePath) return;

    cancelClaudeTranscriptCompletionProbe(sessionId, "reschedule");

    const startedAt = Date.now();
    const probe = {
      timer: null,
      transcriptPath: safePath,
      startedAt,
      allowThinking,
      recapRecordingToken: kernel.recapBridge.captureRecapRecordingToken(),
    };

    const runProbe = () => {
      const session = sessions.get(sessionId);
      if (
        !session ||
        session.agentId !== "claude-code" ||
        (session.state !== "working" && !(probe.allowThinking && session.state === "thinking"))
      ) {
        claudeTranscriptCompletionProbes.delete(sessionId);
        return;
      }
      if (Date.now() - startedAt > CLAUDE_ELICITATION_COMPLETION_PROBE_MAX_MS) {
        claudeTranscriptCompletionProbes.delete(sessionId);
        kernel.debugSession(`claude-transcript-stop-probe expire sid=${sessionId}`);
        return;
      }
      if (hasClaudeBackgroundSubagentCompletionHold(session)) {
        probe.timer = setTimeout(runProbe, CLAUDE_ELICITATION_COMPLETION_PROBE_INTERVAL_MS);
        claudeTranscriptCompletionProbes.set(sessionId, probe);
        return;
      }

      const assistantOutput = extractLastClaudeAssistantTextFromEntries(
        readClaudeTranscriptTailEntries(safePath),
        session.rawSessionId || sessionId,
        { rejectToolUse: true }
      );
      if (assistantOutput && assistantOutput.text) {
        claudeTranscriptCompletionProbes.delete(sessionId);
        session.assistantLastOutput = kernel.normalizeAssistantOutput(assistantOutput.text);
        session.assistantLastOutputTruncated = assistantOutput.truncated === true;
        kernel.debugSession(`claude-transcript-stop-probe promote sid=${sessionId}`);
        promoteCompletion(sessionId, {
          recapRecordingToken: probe.recapRecordingToken,
          occurredAt: Date.now(),
          text: session.assistantLastOutput,
          truncated: session.assistantLastOutputTruncated,
        });
        return;
      }

      probe.timer = setTimeout(runProbe, CLAUDE_ELICITATION_COMPLETION_PROBE_INTERVAL_MS);
      claudeTranscriptCompletionProbes.set(sessionId, probe);
    };

    probe.timer = setTimeout(runProbe, CLAUDE_ELICITATION_COMPLETION_PROBE_DELAY_MS);
    claudeTranscriptCompletionProbes.set(sessionId, probe);
    kernel.debugSession(`claude-transcript-stop-probe schedule sid=${sessionId}`);
  }

  function promoteCompletion(sessionId, completionPayload = undefined) {
    const session = sessions.get(sessionId);
    if (!session) return false;
    if (hasClaudeBackgroundSubagentCompletionHold(session)) {
      kernel.debugSession(`completion-promote hold sid=${sessionId} reason=background-subagent`);
      return false;
    }
    const suppliedOccurredAt = completionPayload && completionPayload.occurredAt;
    const completionOccurredAt =
      Number.isSafeInteger(suppliedOccurredAt) && suppliedOccurredAt >= 0
        ? suppliedOccurredAt
        : Date.now();
    if (completionPayload !== undefined) {
      const text = kernel.normalizeAssistantOutput(completionPayload && completionPayload.text);
      session.assistantLastOutput = text;
      session.assistantLastOutputTruncated = !!(
        text &&
        completionPayload &&
        completionPayload.truncated === true
      );
    }
    const completionVisual =
      session.agentId === "claude-code"
        ? kernel.completionVisualForHint(session.displayHint)
        : null;
    session.subagentTracker = clearSubagentTracker(cloneSubagentTracker(session));
    session.recentEvents = pushRecentEvent(session, "attention", "Stop");
    if (session.agentId === "claude-code") {
      claudeToolPhases.observe({ sessionId, event: "Stop" });
    }
    const completionSnapshotEvent = session.recentEvents[session.recentEvents.length - 1] || null;
    session.state = "idle";
    session.updatedAt = Date.now();
    session.displayHint = null;
    session.awaitingInputSinceStop = true;
    const recapSnapshot = kernel.emitSessionSnapshot({ force: true }).snapshot;
    kernel.recapBridge.recordAcceptedRecapEvent(
      {
        occurredAt: completionOccurredAt,
        recapRecordingToken: completionPayload && completionPayload.recapRecordingToken,
        sessionId,
        rawSessionId: session.rawSessionId || sessionId,
        agentId: session.agentId,
        profileId: session.profileId || "local",
        codexProfileId: session.codexProfileId || null,
        host: session.host || null,
        wslDistro: session.wslDistro || null,
        event: "Stop",
        snapshotEventAt: completionSnapshotEvent && completionSnapshotEvent.at,
        recapDedupeId: completionPayload && completionPayload.recapDedupeId,
        completionCandidate: true,
      },
      recapSnapshot
    );
    if (kernel.kimiPermissions.hasConfirmedPermissionAnimationLock()) {
      const display = kernel.resolveDisplayState();
      kernel.setState(display, kernel.getSvgOverride(display));
      return true;
    }
    kernel.setState("attention", completionVisual);
    return true;
  }

  function cleanup() {
    clearAllCompletionDebounces();
    clearAllClaudeTranscriptCompletionProbes();
  }

  return {
    claudeTranscriptCompletionProbes,
    scheduleCompletionDebounce,
    cancelCompletionDebounce,
    clearAllCompletionDebounces,
    cancelClaudeTranscriptCompletionProbe,
    clearAllClaudeTranscriptCompletionProbes,
    deleteSessionWithCompletionCleanup,
    isClaudeElicitationCompletionTool,
    hasClaudeBackgroundSubagentCompletionHold,
    scheduleClaudeTranscriptCompletionProbe,
    promoteCompletion,
    cleanup,
  };
}

module.exports = {
  isClaudeElicitationCompletionTool,
  hasClaudeBackgroundSubagentCompletionHold,
  createCompletionGateController,
};
