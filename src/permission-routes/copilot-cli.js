"use strict";

const { classifyPermissionInteraction } = require("../permission-automation-policy");
const { preparePermissionReminder } = require("../permission-reminder");
const {
  buildToolInputFingerprint,
  normalizeHookToolUseId,
  preparePermissionDetail,
  truncateDeep,
} = require("../server-permission-utils");
const { runBlockingPermissionPipeline } = require("./pipeline");
const {
  buildCopilotPermissionSessionOptions,
  buildTerminalIdentityFields,
  sendPermissionNoDecision,
} = require("./shared");

// ── Copilot CLI PermissionRequest branch ──
// Copilot command hooks treat empty stdout + exit 0 as "no decision,
// continue native flow" (Phase 0 §3, locked). Every Clawd path here
// either resolves through the bubble or returns 204 so the hook
// emits empty stdout and lets Copilot's native menu run. We must
// NOT route Copilot through the Claude/CodeBuddy branch,
// which would emit hookSpecificOutput JSON that Copilot can't parse.
//
// Telegram remote approval is intentionally excluded in v1
// (plan §6, Phase 6 lifecycle table). Track follow-up after a
// safe human-readable summary format is designed for Copilot's
// tool-specific toolInput shapes (edit's full diff is the
// worst-case carrier and shouldn't be telegrammed verbatim).
function handleCopilotCliPermission(routeCtx) {
  const {
    ctx,
    res,
    data,
    agentId,
    remoteProfile,
    wslSourced,
    recordRequestHookEvent,
    sessionAutomationIdentity,
    resolvePermissionSession,
    trustedSessionFields,
    deps,
  } = routeCtx;
  const {
    applyTerminalSessionOptions,
    arePermissionBubblesEnabled,
    isHeadlessPermissionRequest,
    shouldBypassCopilotBubble,
  } = deps;

  const toolName =
    typeof data.tool_name === "string" && data.tool_name ? data.tool_name : "Unknown";
  const interaction = classifyPermissionInteraction({
    agentId: "copilot-cli",
    eventKind: "permission",
    toolName,
  });
  const rawInput = data.tool_input && typeof data.tool_input === "object" ? data.tool_input : {};
  const toolInput = truncateDeep(rawInput);
  const permissionDetail = preparePermissionDetail(toolName, rawInput);
  const permissionReminder = preparePermissionReminder(toolName, rawInput);
  const sessionIdentity = resolvePermissionSession(data.session_id, "copilot-cli:default");
  const sessionId = sessionIdentity.sessionId;
  const toolUseId = normalizeHookToolUseId(data.tool_use_id ?? data.toolUseId ?? data.toolUseID);
  const toolInputFingerprint =
    typeof data.tool_input_fingerprint === "string" && data.tool_input_fingerprint
      ? data.tool_input_fingerprint
      : buildToolInputFingerprint(rawInput);
  const copilotSessionOptions = {
    ...buildCopilotPermissionSessionOptions(
      data,
      remoteProfile,
      wslSourced,
      applyTerminalSessionOptions
    ),
    sessionAutomationIdentity,
    ...trustedSessionFields(sessionIdentity),
  };

  return runBlockingPermissionPipeline(routeCtx, {
    runPreReviewGates() {
      if (ctx.doNotDisturb) {
        recordRequestHookEvent.droppedByDnd();
        ctx.permLog(`copilot DND -> no decision, native prompt fallback (tool=${toolName})`);
        sendPermissionNoDecision(res);
        return false;
      }

      if (isHeadlessPermissionRequest(ctx, sessionId, data, agentId)) {
        recordRequestHookEvent.accepted();
        ctx.permLog(
          `copilot headless session=${sessionId} -> no decision, native prompt fallback (tool=${toolName})`
        );
        sendPermissionNoDecision(res);
        return false;
      }

      if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled("copilot-cli")) {
        recordRequestHookEvent.droppedByDisabled();
        ctx.permLog(`copilot disabled -> no decision, native prompt fallback (tool=${toolName})`);
        sendPermissionNoDecision(res);
        return false;
      }

      if (shouldBypassCopilotBubble(ctx)) {
        recordRequestHookEvent.accepted();
        const reason = !arePermissionBubblesEnabled(ctx)
          ? "permission bubbles disabled"
          : "copilot bubbles disabled";
        ctx.permLog(`${reason} -> no decision, native prompt fallback (tool=${toolName})`);
        sendPermissionNoDecision(res);
        return false;
      }
      return true;
    },

    reviewOptions: {
      agentId: "copilot-cli",
      sessionId,
      sessionAutomationIdentity,
      interaction,
      toolName,
      toolInput: rawInput,
      cwd: copilotSessionOptions.cwd || "",
      permissionReminder: permissionReminder.permissionReminder,
      authorizationChanged: () =>
        shouldBypassCopilotBubble(ctx) ? "copilot-bubbles-disabled" : null,
      onCancelled: () => {
        if (!res.headersSent && !res.destroyed) sendPermissionNoDecision(res);
      },
    },

    prepareEntry(permissionReview) {
      return {
        permEntry: {
          res,
          abortHandler: null,
          suggestions: [],
          sessionId,
          ...trustedSessionFields(sessionIdentity),
          bubble: null,
          hideTimer: null,
          toolName,
          toolInput,
          ...permissionDetail,
          ...permissionReminder,
          permissionReview,
          toolUseId,
          toolInputFingerprint,
          resolvedSuggestion: null,
          createdAt: Date.now(),
          interaction,
          sessionAutomationIdentity,
          agentId: "copilot-cli",
          isCopilotCli: true,
          ...buildTerminalIdentityFields(copilotSessionOptions),
          host: copilotSessionOptions.host || null,
        },
        sessionId,
        sessionUpdateOptions: copilotSessionOptions,
        // Closed connection => no-decision (NOT deny). Phase 0 §4.2:
        // Copilot deadlocks if the hook gets killed; a defensive deny
        // here would also surprise users by overriding native flow on
        // transient errors. Native fallback is always safer.
        abortLogMessage: "abortHandler fired (copilot)",
        beforeShowLogMessage: () =>
          `copilot showing bubble: tool=${toolName} session=${sessionId} stack=${ctx.pendingPermissions.length}`,
        bubbleLogPrefix: "copilot",
        bubbleRollbackReason: "copilot-bubble-failed",
        onBubbleFailed: () => sendPermissionNoDecision(res),
        // v1: no startRemoteApproval. Telegram remote approval requires
        // a Copilot-aware safe summary formatter (see Phase 7 follow-up).
        shouldStartRemoteApproval: false,
      };
    },
  });
}

module.exports = { handleCopilotCliPermission };
