"use strict";

const {
  INTERACTION_INTENT,
  classifyPermissionInteraction,
} = require("../permission-automation-policy");
const { preparePermissionReminder } = require("../permission-reminder");
const { buildToolInputFingerprint, normalizeHookToolUseId } = require("../server-permission-utils");
const { runBlockingPermissionPipeline } = require("./pipeline");
const {
  buildDshPermissionSessionOptions,
  normalizeDshReason,
  sendPermissionNoDecision,
} = require("./shared");

// ── DeepSeek Harness branch ──
// Blocking HTTP. The in-process DSH plugin awaits this response inside
// approval/request. A 204 means no Clawd decision; the plugin calls
// next() so DSH's downstream web answerer remains authoritative.
function handleDeepSeekHarnessPermission(routeCtx) {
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
    shouldBypassDshBubble,
  } = deps;

  const toolName =
    typeof data.tool_name === "string" && data.tool_name.trim() ? data.tool_name.trim() : "unknown";
  const interaction = classifyPermissionInteraction({
    agentId: "deepseek-harness",
    eventKind: "permission",
    toolName,
  });
  const sessionIdentity = resolvePermissionSession(data.session_id, "deepseek-harness:default");
  const sessionId = sessionIdentity.sessionId;

  // ask_user_question is intentionally DSH-native. This guard is
  // defense-in-depth for stale/foreign bridge builds that still POST it.
  if (
    interaction.intent === INTERACTION_INTENT.HUMAN_QUESTION ||
    interaction.intent !== INTERACTION_INTENT.TOOL_APPROVAL
  ) {
    recordRequestHookEvent.droppedUnsupported();
    ctx.permLog(`dsh unsupported interaction -> native fallback (tool=${toolName})`);
    sendPermissionNoDecision(res);
    return;
  }

  let agentGateOff = false;
  let rawInput;
  let toolInput;
  let toolUseId;
  let toolInputFingerprint;
  let permissionReminder;
  let sessionOptions;

  return runBlockingPermissionPipeline(routeCtx, {
    runPreReviewGates() {
      if (ctx.doNotDisturb) {
        recordRequestHookEvent.droppedByDnd();
        ctx.permLog(`dsh DND -> no decision, native fallback (tool=${toolName})`);
        sendPermissionNoDecision(res);
        return false;
      }
      if (isHeadlessPermissionRequest(ctx, sessionId, data, agentId)) {
        recordRequestHookEvent.accepted();
        ctx.permLog(`dsh headless session=${sessionId} -> no decision, native fallback`);
        sendPermissionNoDecision(res);
        return false;
      }
      if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled(agentId)) {
        recordRequestHookEvent.droppedByDisabled();
        sendPermissionNoDecision(res);
        return false;
      }

      agentGateOff =
        typeof ctx.isAgentPermissionsEnabled === "function" &&
        !ctx.isAgentPermissionsEnabled(agentId);
      // ApprovalRequest intentionally does not expose tool arguments. Ignore
      // any foreign/stale bridge payload that tries to supply them. The
      // public human-readable reason is bounded again at this trust boundary
      // and is display-only; it never participates in automation/fingerprints.
      rawInput = {};
      const reason = normalizeDshReason(data.reason);
      toolInput = reason ? { description: reason } : {};
      toolUseId = normalizeHookToolUseId(data.tool_use_id ?? data.toolUseId ?? data.toolUseID);
      toolInputFingerprint = buildToolInputFingerprint(rawInput);
      // DSH exposes no tool arguments, so there is nothing in rawInput to scan.
      // The view is still derived so that every accepted request carries one.
      permissionReminder = preparePermissionReminder(toolName, rawInput);
      sessionOptions = {
        ...buildDshPermissionSessionOptions(
          data,
          remoteProfile,
          wslSourced,
          applyTerminalSessionOptions
        ),
        sessionAutomationIdentity,
        ...trustedSessionFields(sessionIdentity),
      };
      return true;
    },

    shouldRunReview: () => !agentGateOff,

    // Optional external review (#995). DSH's ApprovalRequest carries no
    // tool arguments, so the command receives an empty toolInput; that
    // limitation is documented with the setting.
    getReviewOptions() {
      return {
        agentId,
        sessionId,
        sessionAutomationIdentity,
        interaction,
        toolName,
        toolInput: rawInput,
        cwd: sessionOptions.cwd || (typeof data.cwd === "string" ? data.cwd : "") || "",
        permissionReminder: permissionReminder.permissionReminder,
        authorizationChanged: () =>
          typeof ctx.isAgentPermissionsEnabled === "function" &&
          !ctx.isAgentPermissionsEnabled(agentId)
            ? "dsh-bubbles-disabled"
            : null,
        onCancelled: () => {
          if (!res.headersSent && !res.destroyed) sendPermissionNoDecision(res);
        },
      };
    },

    tryRemoteOnly(permissionReview) {
      if (!shouldBypassDshBubble(ctx)) return null;
      recordRequestHookEvent.accepted();
      const onUnhandled = () => {
        ctx.permLog(
          `dsh ${agentGateOff ? "agent gate" : "local bubble"} disabled -> native fallback`
        );
        sendPermissionNoDecision(res);
      };
      if (!agentGateOff && !arePermissionBubblesEnabled(ctx)) {
        return {
          fields: {
            res,
            sessionId,
            toolName,
            toolInput,
            toolUseId,
            toolInputFingerprint,
            agentId,
            suggestions: [],
            interaction,
            sessionAutomationIdentity,
            isDsh: true,
            ...sessionOptions,
            ...permissionReminder,
            permissionReview,
          },
          onUnhandled,
        };
      }
      return { onUnhandled };
    },

    prepareEntry(permissionReview) {
      return {
        permEntry: {
          res,
          abortHandler: null,
          suggestions: [],
          sessionId,
          ...sessionOptions,
          bubble: null,
          hideTimer: null,
          toolName,
          toolInput,
          toolUseId,
          toolInputFingerprint,
          ...permissionReminder,
          permissionReview,
          resolvedSuggestion: null,
          createdAt: Date.now(),
          interaction,
          sessionAutomationIdentity,
          isDsh: true,
          agentId,
        },
        sessionId,
        sessionUpdateOptions: sessionOptions,
        // Keep enqueue transactional: an updateSession failure must not leave a
        // windowless pending request after the DSH plugin receives its native
        // fallback response.
        sessionUpdateOrder: "before-enqueue-transactional",
        sessionUpdateRollbackReason: "dsh-update-session-failed",
        onSessionUpdateFailed: (sessionErr, rollback) => {
          ctx.permLog(
            `dsh updateSession failed: ${sessionErr && sessionErr.message} -> native fallback`
          );
          rollback();
          sendPermissionNoDecision(res);
        },
        abortLogMessage: "dsh abortHandler fired",
        bubbleFailedLogMessage: (errMsg) => `dsh bubble failed: ${errMsg} -> native fallback`,
        bubbleRollbackReason: "dsh-bubble-failed",
        onBubbleFailed: () => sendPermissionNoDecision(res),
      };
    },
  });
}

module.exports = { handleDeepSeekHarnessPermission };
