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
  buildQwenCodePermissionSessionOptions,
  buildTerminalIdentityFields,
  sendPermissionNoDecision,
} = require("./shared");

// ── Qwen Code PermissionRequest branch ──
// Qwen command hooks treat empty/no-decision output as "show native
// permission prompt". Keep every fallback as 204/no-decision so Clawd
// never denies tools on cleanup or disabled bubble paths.
function handleQwenCodePermission(routeCtx) {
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
    shouldBypassQwenCodeBubble,
  } = deps;

  const toolName =
    typeof data.tool_name === "string" && data.tool_name ? data.tool_name : "Unknown";
  const interaction = classifyPermissionInteraction({
    agentId: "qwen-code",
    eventKind: "permission",
    toolName,
  });
  const rawInput = data.tool_input && typeof data.tool_input === "object" ? data.tool_input : {};
  const toolInput = truncateDeep(rawInput);
  const permissionDetail = preparePermissionDetail(toolName, rawInput);
  const permissionReminder = preparePermissionReminder(toolName, rawInput);
  const sessionIdentity = resolvePermissionSession(data.session_id, "qwen-code:default");
  const sessionId = sessionIdentity.sessionId;
  const toolUseId = normalizeHookToolUseId(data.tool_use_id ?? data.toolUseId ?? data.toolUseID);
  const toolInputFingerprint =
    typeof data.tool_input_fingerprint === "string" && data.tool_input_fingerprint
      ? data.tool_input_fingerprint
      : buildToolInputFingerprint(rawInput);
  const qwenSessionOptions = {
    ...buildQwenCodePermissionSessionOptions(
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
        ctx.permLog(`qwen DND -> no decision, native prompt fallback (tool=${toolName})`);
        sendPermissionNoDecision(res);
        return false;
      }

      if (isHeadlessPermissionRequest(ctx, sessionId, data, agentId)) {
        recordRequestHookEvent.accepted();
        ctx.permLog(
          `qwen headless session=${sessionId} -> no decision, native prompt fallback (tool=${toolName})`
        );
        sendPermissionNoDecision(res);
        return false;
      }

      if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled("qwen-code")) {
        recordRequestHookEvent.droppedByDisabled();
        ctx.permLog(`qwen disabled -> no decision, native prompt fallback (tool=${toolName})`);
        sendPermissionNoDecision(res);
        return false;
      }

      if (shouldBypassQwenCodeBubble(ctx)) {
        recordRequestHookEvent.accepted();
        const reason = !arePermissionBubblesEnabled(ctx)
          ? "permission bubbles disabled"
          : "qwen bubbles disabled";
        ctx.permLog(`${reason} -> no decision, native prompt fallback (tool=${toolName})`);
        sendPermissionNoDecision(res);
        return false;
      }
      return true;
    },

    reviewOptions: {
      agentId: "qwen-code",
      sessionId,
      sessionAutomationIdentity,
      interaction,
      toolName,
      toolInput: rawInput,
      cwd: qwenSessionOptions.cwd || "",
      permissionReminder: permissionReminder.permissionReminder,
      authorizationChanged: () =>
        shouldBypassQwenCodeBubble(ctx) ? "qwen-bubbles-disabled" : null,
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
          agentId: "qwen-code",
          isQwenCode: true,
          ...buildTerminalIdentityFields(qwenSessionOptions),
          host: qwenSessionOptions.host || null,
          platform: qwenSessionOptions.platform || null,
          model: qwenSessionOptions.model || null,
        },
        sessionId,
        sessionUpdateOptions: qwenSessionOptions,
        abortLogMessage: "abortHandler fired (qwen)",
        beforeShowLogMessage: () =>
          `qwen showing bubble: tool=${toolName} session=${sessionId} stack=${ctx.pendingPermissions.length}`,
        bubbleLogPrefix: "qwen",
        bubbleRollbackReason: "qwen-bubble-failed",
        onBubbleFailed: () => sendPermissionNoDecision(res),
      };
    },
  });
}

module.exports = { handleQwenCodePermission };
