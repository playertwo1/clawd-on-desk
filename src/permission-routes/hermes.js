"use strict";

const {
  INTERACTION_INTENT,
  classifyPermissionInteraction,
} = require("../permission-automation-policy");
const { preparePermissionReminder } = require("../permission-reminder");
const {
  buildToolInputFingerprint,
  normalizeHookToolUseId,
  prepareElicitationToolInput,
  preparePermissionDetail,
  truncateDeep,
} = require("../server-permission-utils");
const { runBlockingPermissionPipeline } = require("./pipeline");
const {
  buildHermesPermissionSessionOptions,
  buildTerminalIdentityFields,
  sendPermissionNoDecision,
} = require("./shared");

// ── Hermes Agent branch ──
// Blocking HTTP. Fallback is 204 (no-decision) so the Hermes plugin
// returns None and the tool executes via Hermes's native flow.
function handleHermesPermission(routeCtx) {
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
    shouldBypassHermesBubble,
  } = deps;

  const toolName =
    typeof data.tool_name === "string" && data.tool_name ? data.tool_name : "Unknown";
  const interaction = classifyPermissionInteraction({
    agentId: "hermes",
    eventKind: "permission",
    toolName,
  });
  const rawInput = data.tool_input && typeof data.tool_input === "object" ? data.tool_input : {};
  const toolInput = truncateDeep(rawInput);
  const permissionDetail = preparePermissionDetail(toolName, rawInput);
  const permissionReminder = preparePermissionReminder(toolName, rawInput);
  const sessionIdentity = resolvePermissionSession(data.session_id, "hermes:default");
  const sessionId = sessionIdentity.sessionId;
  const toolUseId = normalizeHookToolUseId(data.tool_use_id ?? data.toolUseId ?? data.toolUseID);
  const toolInputFingerprint = buildToolInputFingerprint(rawInput);

  const isElicitation = interaction.intent === INTERACTION_INTENT.HUMAN_QUESTION;
  let elicitation = null;
  let hermesSessionOptions = null;

  return runBlockingPermissionPipeline(routeCtx, {
    runPreReviewGates() {
      if (ctx.doNotDisturb) {
        recordRequestHookEvent.droppedByDnd();
        ctx.permLog(`hermes DND -> no decision, native fallback (tool=${toolName})`);
        sendPermissionNoDecision(res);
        return false;
      }

      if (isHeadlessPermissionRequest(ctx, sessionId, data, agentId)) {
        recordRequestHookEvent.accepted();
        ctx.permLog(
          `hermes headless session=${sessionId} -> no decision, native fallback (tool=${toolName})`
        );
        sendPermissionNoDecision(res);
        return false;
      }

      if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled("hermes")) {
        recordRequestHookEvent.droppedByDisabled();
        ctx.permLog(`hermes disabled -> no decision, native fallback (tool=${toolName})`);
        sendPermissionNoDecision(res);
        return false;
      }

      if (shouldBypassHermesBubble(ctx)) {
        recordRequestHookEvent.accepted();
        const reason = !arePermissionBubblesEnabled(ctx)
          ? "permission bubbles disabled"
          : "hermes bubbles disabled";
        ctx.permLog(`${reason} -> no decision, native fallback (tool=${toolName})`);
        sendPermissionNoDecision(res);
        return false;
      }

      if (isElicitation) {
        elicitation = prepareElicitationToolInput(rawInput);
        if (!elicitation.canAnswer) {
          recordRequestHookEvent.accepted();
          ctx.permLog(
            `HERMES ELICITATION unsupported shape (${elicitation.reason}) -> native fallback`
          );
          sendPermissionNoDecision(res);
          return false;
        }
      }

      hermesSessionOptions = {
        ...buildHermesPermissionSessionOptions(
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

    shouldRunReview: () => !isElicitation,

    getReviewOptions() {
      return {
        agentId: "hermes",
        sessionId,
        sessionAutomationIdentity,
        interaction,
        toolName,
        toolInput: rawInput,
        cwd: hermesSessionOptions.cwd || "",
        permissionReminder: permissionReminder.permissionReminder,
        authorizationChanged: () =>
          shouldBypassHermesBubble(ctx) ? "hermes-bubbles-disabled" : null,
        onCancelled: () => {
          if (!res.headersSent && !res.destroyed) sendPermissionNoDecision(res);
        },
      };
    },

    prepareEntry(permissionReview) {
      if (isElicitation) {
        const elicitationInput = elicitation.displayInput;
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
            toolInput: elicitationInput,
            elicitationDetailInput: elicitation.detailDisplayInput,
            detailTruncated: elicitation.detailTruncated,
            elicitationWireInput: elicitation.wireInput,
            toolUseId,
            toolInputFingerprint,
            resolvedSuggestion: null,
            createdAt: Date.now(),
            interaction,
            sessionAutomationIdentity,
            isElicitation: true,
            isHermes: true,
            agentId: "hermes",
            ...buildTerminalIdentityFields(hermesSessionOptions),
            editor: hermesSessionOptions.editor || null,
          },
          sessionId,
          sessionUpdateEvent: "Elicitation",
          sessionUpdateOptions: hermesSessionOptions,
          sessionUpdateOrder: "before-enqueue",
          beforeSessionUpdateLogMessage: `HERMES ELICITATION: tool=${toolName} session=${sessionId}`,
          abortLogMessage: "hermes abortHandler fired (elicitation)",
          bubbleLogPrefix: "hermes elicitation",
          bubbleRollbackReason: "hermes-elicitation-bubble-failed",
          onBubbleFailed: () => sendPermissionNoDecision(res),
          shouldStartRemoteApproval: () =>
            Array.isArray(elicitationInput.questions) && elicitationInput.questions.length > 0,
        };
      }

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
          isHermes: true,
          agentId: "hermes",
          ...buildTerminalIdentityFields(hermesSessionOptions),
          editor: hermesSessionOptions.editor || null,
        },
        sessionId,
        sessionUpdateOptions: hermesSessionOptions,
        sessionUpdateOrder: "before-enqueue",
        beforeSessionUpdateLogMessage: `HERMES PERMISSION: tool=${toolName} session=${sessionId}`,
        abortLogMessage: "hermes abortHandler fired",
        bubbleLogPrefix: "hermes",
        bubbleRollbackReason: "hermes-bubble-failed",
        onBubbleFailed: () => sendPermissionNoDecision(res),
        shouldStartRemoteApproval: false,
      };
    },
  });
}

module.exports = { handleHermesPermission };
