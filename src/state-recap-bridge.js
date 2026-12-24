// src/state-recap-bridge.js — Canonical recap event filtering, pending Claude start pairing, and persistence

const { DEFAULT_CODEX_PROFILE_ID } = require("./codex-profiles");
const { hasReusableDefaultIdentity, mapRecapMetrics } = require("./recap-metrics");
const { NOOP_RECAP_SINK, recordCanonicalRecapEvent } = require("./recap-sink");

const MAX_PENDING_CLAUDE_RECAP_STARTS = 256;

function resolveRecapScope(input) {
  if (input && input.profileId && input.profileId !== "local") return "remote";
  if (input && input.wslDistro) return "wsl";
  return "local";
}

function resolveRecapScopeId(input) {
  const scope = resolveRecapScope(input);
  if (scope === "remote") return input.profileId;
  if (scope === "wsl") return input.wslDistro || "wsl";
  // The journal HMACs the ephemeral scope/session/dedupe identifiers before
  // persisting them. Keep the legacy default scope exactly as before, but
  // isolate additional local Codex profiles sharing upstream raw IDs.
  if (
    input &&
    input.agentId === "codex" &&
    input.codexProfileId &&
    input.codexProfileId !== DEFAULT_CODEX_PROFILE_ID
  ) {
    return `codex-profile:${input.codexProfileId}`;
  }
  return "local";
}

function findSnapshotSession(snapshot, sessionId) {
  const entries = snapshot && Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
  return entries.find((entry) => entry && entry.id === sessionId) || null;
}

function claudeRecapStartKey(input) {
  if (!input || input.agentId !== "claude-code" || hasReusableDefaultIdentity(input.rawSessionId))
    return null;
  return `${resolveRecapScope(input)}\0${resolveRecapScopeId(input)}\0${input.rawSessionId}`;
}

function createRecapBridgeController(kernel) {
  const { ctx } = kernel;
  const recapSink =
    ctx.recapSink && typeof ctx.recapSink.record === "function" ? ctx.recapSink : NOOP_RECAP_SINK;
  const pendingClaudeRecapStarts = new Map();

  function prunePendingClaudeRecapStarts() {
    while (pendingClaudeRecapStarts.size > MAX_PENDING_CLAUDE_RECAP_STARTS) {
      pendingClaudeRecapStarts.delete(pendingClaudeRecapStarts.keys().next().value);
    }
  }

  function captureRecapRecordingToken() {
    return recapSink && typeof recapSink.captureRecordingToken === "function"
      ? recapSink.captureRecordingToken()
      : undefined;
  }

  function hasCurrentRecapRecordingToken(input) {
    // Minimal/testing sinks without recording controls retain their old contract.
    return (
      input.recapRecordingToken === undefined ||
      !!(
        recapSink &&
        typeof recapSink.isRecordingTokenCurrent === "function" &&
        recapSink.isRecordingTokenCurrent(input.recapRecordingToken)
      )
    );
  }

  function persistRecapMetrics(input, metrics) {
    if (!hasCurrentRecapRecordingToken(input)) return false;
    let dedupeId = null;
    if (metrics.includes("session-start")) {
      dedupeId = `session-start:${input.rawSessionId}`;
    } else if (metrics.includes("tool-call") && input.toolUseId) {
      dedupeId = `tool-call:${input.toolUseId}`;
    } else if (metrics.includes("turn-complete")) {
      dedupeId = input.recapDedupeId ? `turn-complete:${input.recapDedupeId}` : null;
    }
    return recordCanonicalRecapEvent(
      recapSink,
      {
        occurredAt: input.occurredAt,
        agentId: input.agentId,
        scope: resolveRecapScope(input),
        metrics,
      },
      {
        scopeId: resolveRecapScopeId(input),
        sessionId: input.rawSessionId || input.sessionId,
        dedupeId,
        sessionStartPartial: hasReusableDefaultIdentity(input.rawSessionId),
      }
    );
  }

  function recordAcceptedRecapEvent(input, snapshot) {
    if (!input || !input.agentId || !input.event) return false;
    if (input.recapSuppressed === true) return false;
    if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled(input.agentId))
      return false;
    // Remote Codex ordinary lifecycle does not yet have the local monitor's
    // replay fence + authoritative line timestamp. Keep it out until that
    // contract exists instead of stamping receipt time onto historical work.
    if (
      input.agentId === "codex" &&
      input.profileId &&
      input.profileId !== "local" &&
      input.hookSource !== "codex-official"
    )
      return false;

    prunePendingClaudeRecapStarts();
    const pendingKey = claudeRecapStartKey(input);
    const isFreshClaudeStart = !!(
      pendingKey &&
      input.event === "SessionStart" &&
      (input.sessionStartSource === "startup" || input.sessionStartSource === "clear") &&
      input.recapIsSubagent !== true &&
      !input.subagentId &&
      !input.subagentType
    );
    if (isFreshClaudeStart) {
      const pending = pendingClaudeRecapStarts.get(pendingKey);
      if (!pending || !hasCurrentRecapRecordingToken(pending.input)) {
        pendingClaudeRecapStarts.set(pendingKey, {
          input: { ...input, recapRecordingToken: captureRecapRecordingToken() },
        });
      }
      prunePendingClaudeRecapStarts();
      return false;
    }
    const pendingStart = pendingKey && pendingClaudeRecapStarts.get(pendingKey);
    if (pendingStart && input.event === "SessionEnd") pendingClaudeRecapStarts.delete(pendingKey);
    const confirmsPendingStart = !!(
      pendingStart &&
      input.event !== "SessionStart" &&
      input.event !== "SessionEnd"
    );

    let completionAccepted = false;
    if (input.completionCandidate === true) {
      const entry = findSnapshotSession(snapshot, input.sessionId);
      const lastEvent = entry && entry.lastEvent;
      completionAccepted = !!(
        entry &&
        entry.badge === "done" &&
        lastEvent &&
        lastEvent.rawEvent === input.event &&
        Number.isSafeInteger(input.snapshotEventAt) &&
        lastEvent.at === input.snapshotEventAt
      );
    }
    const metrics = mapRecapMetrics({ ...input, completionAccepted });
    if (!metrics) return false;

    try {
      if (confirmsPendingStart) {
        pendingClaudeRecapStarts.delete(pendingKey);
        persistRecapMetrics(pendingStart.input, ["activity", "session-start"]);
      }
      return persistRecapMetrics(input, metrics);
    } catch (err) {
      console.warn("recap event rejected:", err && err.message ? err.message : "invalid event");
      return false;
    }
  }

  function recordRecapEventOnly(input) {
    // This narrow path is for a boundary that already passed source/replay
    // arbitration but arrived too late to re-drive session state (currently a
    // Codex WebSearch discovered after its official Stop). Never invent receipt
    // time here: callers must carry the trusted source timestamp.
    if (!input || !Number.isSafeInteger(input.occurredAt) || input.occurredAt < 0) return false;
    return recordAcceptedRecapEvent(input, kernel.getLastSessionSnapshot());
  }

  function cleanup() {
    pendingClaudeRecapStarts.clear();
  }

  return {
    captureRecapRecordingToken,
    recordAcceptedRecapEvent,
    recordRecapEventOnly,
    cleanup,
  };
}

module.exports = { createRecapBridgeController };
