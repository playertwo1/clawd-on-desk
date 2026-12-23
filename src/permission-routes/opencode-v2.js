"use strict";

const { classifyPermissionInteraction } = require("../permission-automation-policy");
const { preparePermissionReminder } = require("../permission-reminder");
const { preparePermissionDetail, truncateDeep } = require("../server-permission-utils");
const { runBlockingPermissionPipeline } = require("./pipeline");
const { sendPermissionNoDecision } = require("./shared");

// ── opencode v2 blocking sub-branch (issue #1039) ──
// The v2 plugin (hooks/opencode-plugin-v2/, `plugins` config key) no
// longer uses the reverse bridge: its permission evaluate hook blocks
// on this very request, and the decision IS the response body
// ({ decision: "allow" | "always" | "deny" }). Every "Clawd stays out"
// path answers 204 no-decision — the hook leaves the effect untouched
// and opencode's native ask UI takes over. DND therefore needs no
// special bridge routing here (unlike the v1 fire-and-forget flow):
// a 204 IS the no-decision fallback.
function handleOpencodeV2Permission(routeCtx) {
  const {
    ctx,
    res,
    data,
    agentId,
    hasPermissionEventDiscriminator,
    recordRequestHookEvent,
    sessionAutomationIdentity,
    resolvePermissionSession,
    trustedSessionFields,
    deps,
  } = routeCtx;
  const {
    arePermissionBubblesEnabled,
    isHeadlessPermissionRequest,
    mapOpencodeV2ShellResource,
    shouldBypassFamilyBubble,
  } = deps;

  if (hasPermissionEventDiscriminator) {
    // v2 has no lifecycle posts (the evaluate hook resolves inline).
    recordRequestHookEvent.accepted();
    ctx.permLog(`${agentId} v2 permission lifecycle no-op: unsupported event`);
    sendPermissionNoDecision(res);
    return;
  }

  const toolName =
    typeof data.tool_name === "string" && data.tool_name ? data.tool_name : "unknown";
  const interaction = classifyPermissionInteraction({
    agentId,
    eventKind: "permission",
    toolName,
  });

  if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled(agentId)) {
    recordRequestHookEvent.droppedByDisabled();
    ctx.permLog(`${agentId} disabled -> no decision, native prompt fallback (tool=${toolName})`);
    sendPermissionNoDecision(res);
    return;
  }

  const rawInput = data.tool_input && typeof data.tool_input === "object" ? data.tool_input : {};
  const toolInput = truncateDeep(rawInput);
  const viewInput = mapOpencodeV2ShellResource(toolName, rawInput);
  const permissionDetail = preparePermissionDetail(toolName, viewInput);
  const permissionReminder = preparePermissionReminder(toolName, viewInput);
  const sessionIdentity = resolvePermissionSession(data.session_id, "default");
  const sessionId = sessionIdentity.sessionId;
  const requestId = typeof data.request_id === "string" ? data.request_id : null;
  const alwaysCandidates = Array.isArray(data.always) ? data.always : [];
  const cwd = typeof data.cwd === "string" ? data.cwd : "";

  ctx.permLog(
    `${agentId} v2 perm (blocking): tool=${toolName} session=${sessionId} req=${requestId} always=${alwaysCandidates.length}`
  );

  return runBlockingPermissionPipeline(routeCtx, {
    runPreReviewGates() {
      if (ctx.doNotDisturb) {
        recordRequestHookEvent.droppedByDnd();
        ctx.permLog(
          `${agentId} v2 DND -> no decision, native prompt fallback — request=${requestId}`
        );
        sendPermissionNoDecision(res);
        return false;
      }

      if (isHeadlessPermissionRequest(ctx, sessionId, data, agentId)) {
        recordRequestHookEvent.accepted();
        ctx.permLog(
          `${agentId} v2 headless session=${sessionId} -> no decision, native prompt fallback — request=${requestId}`
        );
        sendPermissionNoDecision(res);
        return false;
      }

      // Per-family sub-gate (e.g. permissionsEnabled=false for opencode)
      // keeps Clawd fully out of the loop, including remote channels.
      if (shouldBypassFamilyBubble(ctx, agentId)) {
        recordRequestHookEvent.accepted();
        ctx.permLog(
          `${agentId} v2 bubble hidden (subGateBypass) -> no decision, native prompt fallback (tool=${toolName})`
        );
        sendPermissionNoDecision(res);
        return false;
      }
      return true;
    },

    reviewOptions: {
      agentId,
      sessionId,
      sessionAutomationIdentity,
      interaction,
      toolName,
      toolInput: rawInput,
      cwd,
      permissionReminder: permissionReminder.permissionReminder,
      // A v2 permission request blocks on its response: a request
      // whose authorization changed mid-review (DND, agent disabled)
      // gets the same no-decision the pre-review gate would have sent.
      // A disconnected client has nobody left to answer.
      authorizationChanged: () =>
        shouldBypassFamilyBubble(ctx, agentId) ? "family-bubbles-disabled" : null,
      onCancelled: () => {
        if (!res.headersSent && !res.destroyed) sendPermissionNoDecision(res);
      },
    },

    tryRemoteOnly(permissionReview) {
      // Global bubble switch only means "no desktop window": Telegram /
      // Feishu remote-only approval stays alive (same contract as zcode).
      if (arePermissionBubblesEnabled(ctx)) return null;
      recordRequestHookEvent.accepted();
      return {
        fields: {
          res,
          sessionId,
          toolName,
          toolInput,
          agentId,
          isOpencodeV2: true,
          interaction,
          sessionAutomationIdentity,
          cwd,
          ...trustedSessionFields(sessionIdentity),
          ...permissionReminder,
          permissionReview,
        },
        onUnhandled: () => {
          ctx.permLog(
            `${agentId} v2 permission bubbles disabled, no remote approval -> no decision, native prompt fallback (tool=${toolName})`
          );
          sendPermissionNoDecision(res);
        },
      };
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
          resolvedSuggestion: null,
          createdAt: Date.now(),
          interaction,
          sessionAutomationIdentity,
          agentId,
          isOpencodeV2: true,
          familyRequestId: requestId,
          familyAlwaysCandidates: alwaysCandidates,
          familyPatterns: [],
          // v2 runs inside the shared background service: the plugin sends
          // no process-tree fields, so terminal focus degrades gracefully.
          cwd,
          agentPid: Number.isInteger(data.agent_pid) ? data.agent_pid : null,
        },
        sessionId,
        sessionUpdateOptions: {
          agentId,
          sessionAutomationIdentity,
          ...trustedSessionFields(sessionIdentity),
        },
        abortLogMessage: "abortHandler fired (opencode-v2)",
        abortUseClientDisconnectedOptions: false,
        beforeShowLogMessage: () =>
          `${agentId} v2 showing bubble: tool=${toolName} session=${sessionId} stack=${ctx.pendingPermissions.length}`,
        bubbleLogPrefix: `${agentId} v2`,
        bubbleRollbackReason: "opencode-v2-bubble-failed",
        onBubbleFailed: () => sendPermissionNoDecision(res),
      };
    },
  });
}

module.exports = { handleOpencodeV2Permission };
