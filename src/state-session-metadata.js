"use strict";

const { normalizePlanProgress } = require("../hooks/codex-plan-progress");
const { normalizeCodexTurnId } = require("./codex-turn-id");
const { normalizeOpencodeAttachUrl } = require("./opencode-attach-target");
const { normalizeTitle } = require("./state-session-snapshot");

function applyCodexPlanProgressMetadata(deps, id, session, opts) {
  const { codexSessionTurnIds } = deps;
  const hasPlanProgress = Object.prototype.hasOwnProperty.call(opts, "planProgress");
  const hasPlanProgressTurnId = Object.prototype.hasOwnProperty.call(opts, "planProgressTurnId");
  if (!hasPlanProgress || !hasPlanProgressTurnId || session.agentId !== "codex") return false;

  const incomingPlanProgress = normalizePlanProgress(opts.planProgress);
  const incomingPlanProgressTurnId = normalizeCodexTurnId(opts.planProgressTurnId);
  const currentCodexTurnId = codexSessionTurnIds.get(id) || null;
  const planTurnMatches =
    !!incomingPlanProgressTurnId &&
    (!currentCodexTurnId || currentCodexTurnId === incomingPlanProgressTurnId);
  const incomingPlanSource =
    opts.planProgressSource === "codex-official" ? "codex-official" : "jsonl";
  if (
    !planTurnMatches ||
    (incomingPlanSource !== "codex-official" && session.planProgressSource === "codex-official")
  ) {
    return false;
  }

  let applied = false;
  if (!currentCodexTurnId && incomingPlanProgressTurnId) {
    codexSessionTurnIds.set(id, incomingPlanProgressTurnId);
    applied = true;
  }
  if (session.planProgressSource !== incomingPlanSource) {
    session.planProgressSource = incomingPlanSource;
    applied = true;
  }
  if (JSON.stringify(session.planProgress || null) !== JSON.stringify(incomingPlanProgress)) {
    session.planProgress = incomingPlanProgress;
    applied = true;
  }
  return applied;
}

function applyContextUsageMetadata(deps, session, incomingContextUsage, opts) {
  const { resolveContextUsageUpdate, normalizeContextUsageOrigin } = deps;
  if (opts.clearContextUsage === true) {
    if (session.contextUsage || session.contextUsageOrigin) {
      session.contextUsage = null;
      session.contextUsageOrigin = null;
      session.metadataUpdatedAt = Date.now();
      return true;
    }
    return false;
  }
  if (!incomingContextUsage) return false;

  const resolved = resolveContextUsageUpdate(
    session,
    incomingContextUsage,
    opts.contextUsageOrigin
  );
  const usageChanged =
    JSON.stringify(resolved.contextUsage) !== JSON.stringify(session.contextUsage);
  const originChanged =
    resolved.contextUsageOrigin !== normalizeContextUsageOrigin(session.contextUsageOrigin);
  if (!usageChanged && !originChanged) return false;

  session.contextUsage = resolved.contextUsage;
  session.contextUsageOrigin = resolved.contextUsageOrigin;
  // Freshness stamp for telemetry arbitration (separate from updatedAt).
  session.metadataUpdatedAt = Date.now();
  return true;
}

function updateSessionMetadata(deps, sessionId, opts = {}) {
  const { sessions, debugSession, normalizeContextUsage, emitSessionSnapshot } = deps;
  const id = typeof sessionId === "string" ? sessionId : "";
  if (!id) return false;
  const session = sessions.get(id);
  if (!session) {
    debugSession(`metadata-only drop sid=${id} reason=no-session`);
    return false;
  }
  const expectedAgentId = typeof opts.expectedAgentId === "string" ? opts.expectedAgentId : null;
  if (expectedAgentId && session.agentId !== expectedAgentId) {
    debugSession(
      `metadata-only drop sid=${id} reason=agent-mismatch expected=${expectedAgentId} actual=${session.agentId}`
    );
    return false;
  }

  const incomingContextUsage = normalizeContextUsage(opts.contextUsage);
  const hasPlanProgress = Object.prototype.hasOwnProperty.call(opts, "planProgress");
  const incomingTitle =
    typeof opts.sessionTitle === "string" ? normalizeTitle(opts.sessionTitle) : null;
  const incomingModel = typeof opts.model === "string" ? opts.model.trim() : "";
  const clearContextUsage = opts.clearContextUsage === true;
  const hasAttachUpdate =
    Object.hasOwn(opts, "opencodeAttachUrl") &&
    opts.opencodeAttachSource === "opencode-plugin" &&
    session.agentId === "opencode" &&
    (session.profileId || "local") === "local" &&
    !session.host &&
    !session.wslDistro &&
    !session.headless;
  if (
    !incomingContextUsage &&
    !clearContextUsage &&
    !incomingTitle &&
    !incomingModel &&
    !hasPlanProgress &&
    !hasAttachUpdate
  )
    return false;

  let applied = false;
  if (applyCodexPlanProgressMetadata(deps, id, session, opts)) applied = true;
  if (hasAttachUpdate) {
    const url = normalizeOpencodeAttachUrl(opts.opencodeAttachUrl);
    if (
      session.opencodeAttachUrl !== url ||
      session.opencodeAttachSource !== opts.opencodeAttachSource
    ) {
      session.opencodeAttachUrl = url;
      session.opencodeAttachSource = opts.opencodeAttachSource;
      applied = true;
    }
  }
  if (applyContextUsageMetadata(deps, session, incomingContextUsage, opts)) applied = true;
  if (incomingTitle) {
    if (incomingTitle !== session.sessionTitle) {
      session.sessionTitle = incomingTitle;
      applied = true;
    }
    session.sessionTitleFromPrompt = false;
  }
  if (incomingModel && incomingModel !== session.model) {
    session.model = incomingModel;
    applied = true;
  }
  if (applied) emitSessionSnapshot();
  return true;
}

module.exports = { updateSessionMetadata };
