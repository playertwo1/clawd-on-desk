"use strict";

const {
  INTERACTION_INTENT,
  classifyPermissionInteraction,
  isValidInteraction,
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
  buildTerminalIdentityFields,
  buildZcodePermissionSessionOptions,
  sendPermissionNoDecision,
} = require("./shared");

// ── ZCode PermissionRequest branch ──
// ZCode's hook runner treats "{}"/no-decision (HTTP 204 here) as "show
// the native permission flow" and honors hookSpecificOutput decisions
// (minimal union derived from ZCode 3.5.x's strict output schema;
// end-to-end Allow/Deny verified on macOS ZCode 3.8.1). Keep every
// fallback 204/no-decision so Clawd never denies tools on cleanup or
// disabled bubble paths (same contract as qwen).
function handleZcodePermission(routeCtx) {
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
  const { applyTerminalSessionOptions, arePermissionBubblesEnabled, isHeadlessPermissionRequest } =
    deps;

  const toolName =
    typeof data.tool_name === "string" && data.tool_name ? data.tool_name : "Unknown";
  const interaction = classifyPermissionInteraction({
    agentId: "zcode",
    eventKind: "permission",
    toolName,
  });
  const rawInput = data.tool_input && typeof data.tool_input === "object" ? data.tool_input : {};
  const toolInput = truncateDeep(rawInput);
  const permissionDetail = preparePermissionDetail(toolName, rawInput);
  const permissionReminder = preparePermissionReminder(toolName, rawInput);
  const sessionIdentity = resolvePermissionSession(data.session_id, "zcode:default");
  const sessionId = sessionIdentity.sessionId;
  const toolUseId = normalizeHookToolUseId(data.tool_use_id ?? data.toolUseId ?? data.toolUseID);
  const toolInputFingerprint =
    typeof data.tool_input_fingerprint === "string" && data.tool_input_fingerprint
      ? data.tool_input_fingerprint
      : buildToolInputFingerprint(rawInput);
  const zcodeSessionOptions = {
    ...buildZcodePermissionSessionOptions(
      data,
      remoteProfile,
      wslSourced,
      applyTerminalSessionOptions
    ),
    sessionAutomationIdentity,
    ...trustedSessionFields(sessionIdentity),
  };

  let agentGateOff = false;
  let zcodeElicitation = null;

  return runBlockingPermissionPipeline(routeCtx, {
    runPreReviewGates() {
      if (ctx.doNotDisturb) {
        recordRequestHookEvent.droppedByDnd();
        ctx.permLog(`zcode DND -> no decision, native prompt fallback (tool=${toolName})`);
        sendPermissionNoDecision(res);
        return false;
      }

      if (isHeadlessPermissionRequest(ctx, sessionId, data, agentId)) {
        recordRequestHookEvent.accepted();
        ctx.permLog(
          `zcode headless session=${sessionId} -> no decision, native prompt fallback (tool=${toolName})`
        );
        sendPermissionNoDecision(res);
        return false;
      }

      if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled("zcode")) {
        recordRequestHookEvent.droppedByDisabled();
        ctx.permLog(`zcode disabled -> no decision, native prompt fallback (tool=${toolName})`);
        sendPermissionNoDecision(res);
        return false;
      }

      // No-capability interactions must not offer decisions anywhere. ZCode
      // exposes a real ExitPlanMode (needsApproval:true); without a reviewed
      // decision-tool contract it classifies as UNKNOWN with no
      // allow/answer/plan capability, so neither the local bubble nor a
      // remote card may show Allow/Deny — hand it back to ZCode's native UI.
      // Keep this guard before the global bubble-off remote-only path: that
      // path intentionally has no desktop window and otherwise relies on the
      // remote transport's broader legacy actionability predicate.
      if (
        !isValidInteraction(interaction) ||
        (interaction.capabilities.allowDeny !== true &&
          interaction.capabilities.answerQuestions !== true &&
          interaction.capabilities.planFeedback !== true)
      ) {
        recordRequestHookEvent.accepted();
        ctx.permLog(
          `zcode no-capability interaction (${interaction.intent}) -> no decision, native prompt fallback (tool=${toolName})`
        );
        // #1264: the hook short-circuits before its /state POST on this
        // path, so without this flash the pet stays fully silent while
        // ZCode waits on its native prompt. Same transient PermissionRequest
        // notification as the hook's fail-closed path: global ~5s flash,
        // no HUD row, auto-return, DND-safe.
        try {
          ctx.updateSession(sessionId, "notification", "PermissionRequest", zcodeSessionOptions);
        } catch (sessionErr) {
          ctx.permLog(
            `zcode updateSession failed: ${sessionErr && sessionErr.message} -> no decision`
          );
        }
        sendPermissionNoDecision(res);
        return false;
      }

      // Split the two off-switches: "permission bubbles disabled" only means
      // no desktop window — Telegram/Feishu remote approval must stay alive
      // (same contract as the CC and DSH branches). "zcode bubbles disabled"
      // (the per-agent gate) is the stronger opt-out that keeps Clawd fully
      // out of ZCode's loop, including remote channels.
      agentGateOff =
        typeof ctx.isAgentPermissionsEnabled === "function" &&
        !ctx.isAgentPermissionsEnabled("zcode");
      if (agentGateOff) {
        recordRequestHookEvent.accepted();
        ctx.permLog(
          `zcode bubbles disabled -> no decision, native prompt fallback (tool=${toolName})`
        );
        sendPermissionNoDecision(res);
        return false;
      }

      // ZCode 3.16.3 answers AskUserQuestion over this same transport: the
      // tool's input schema carries an optional `answers` record ("User
      // answers collected by the permission component") and an allow decision
      // with updatedInput is applied as a modify — the same contract the
      // Claude Code elicitation path implements. Validate the question shape
      // up front; unsupported shapes fall back to the native prompt with the
      // same pet flash as the no-capability drop (#1264).
      const isZcodeElicitation =
        interaction.intent === INTERACTION_INTENT.HUMAN_QUESTION &&
        interaction.capabilities.answerQuestions === true;
      zcodeElicitation = isZcodeElicitation ? prepareElicitationToolInput(rawInput) : null;
      if (zcodeElicitation && !zcodeElicitation.canAnswer) {
        recordRequestHookEvent.accepted();
        ctx.permLog(
          `zcode elicitation unsupported shape (${zcodeElicitation.reason}) -> no decision, native prompt fallback (tool=${toolName})`
        );
        try {
          ctx.updateSession(sessionId, "notification", "PermissionRequest", zcodeSessionOptions);
        } catch (sessionErr) {
          ctx.permLog(
            `zcode updateSession failed: ${sessionErr && sessionErr.message} -> no decision`
          );
        }
        sendPermissionNoDecision(res);
        return false;
      }
      return true;
    },

    reviewOptions: {
      agentId: "zcode",
      sessionId,
      sessionAutomationIdentity,
      interaction,
      toolName,
      toolInput: rawInput,
      cwd: zcodeSessionOptions.cwd || "",
      permissionReminder: permissionReminder.permissionReminder,
      authorizationChanged: () =>
        typeof ctx.isAgentPermissionsEnabled === "function" &&
        !ctx.isAgentPermissionsEnabled("zcode")
          ? "zcode-bubbles-disabled"
          : null,
      onCancelled: () => {
        if (!res.headersSent && !res.destroyed) sendPermissionNoDecision(res);
      },
    },

    tryRemoteOnly(permissionReview) {
      if (agentGateOff || arePermissionBubblesEnabled(ctx)) return null;
      recordRequestHookEvent.accepted();
      return {
        fields: {
          res,
          sessionId,
          toolName,
          // Answerable questions carry the same elicitation fields as the
          // local entry: the remote resolver keys submitted answers off
          // elicitationWireInput, so a truncated toolInput copy would
          // produce answer keys ZCode cannot match (#1264 review).
          ...(zcodeElicitation
            ? {
                toolInput: zcodeElicitation.displayInput,
                elicitationDetailInput: zcodeElicitation.detailDisplayInput,
                detailTruncated: zcodeElicitation.detailTruncated,
                elicitationWireInput: zcodeElicitation.wireInput,
                isElicitation: true,
              }
            : { toolInput }),
          toolUseId,
          toolInputFingerprint,
          agentId: "zcode",
          isZcode: true,
          interaction,
          sessionAutomationIdentity,
          cwd: zcodeSessionOptions.cwd || "",
          host: zcodeSessionOptions.host || null,
          model: zcodeSessionOptions.model || null,
          ...trustedSessionFields(sessionIdentity),
          ...(zcodeElicitation ? {} : permissionReminder),
          permissionReview,
        },
        onUnhandled: () => {
          ctx.permLog(
            `permission bubbles disabled, no remote approval available -> no decision, native prompt fallback (tool=${toolName})`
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
          toolInput: zcodeElicitation ? zcodeElicitation.displayInput : toolInput,
          ...(zcodeElicitation
            ? {
                elicitationDetailInput: zcodeElicitation.detailDisplayInput,
                detailTruncated: zcodeElicitation.detailTruncated,
                elicitationWireInput: zcodeElicitation.wireInput,
                isElicitation: true,
              }
            : {
                ...permissionDetail,
                ...permissionReminder,
              }),
          permissionReview,
          toolUseId,
          toolInputFingerprint,
          resolvedSuggestion: null,
          createdAt: Date.now(),
          interaction,
          sessionAutomationIdentity,
          agentId: "zcode",
          isZcode: true,
          ...buildTerminalIdentityFields(zcodeSessionOptions),
          host: zcodeSessionOptions.host || null,
          platform: zcodeSessionOptions.platform || null,
          model: zcodeSessionOptions.model || null,
        },
        sessionId,
        sessionUpdateOptions: zcodeSessionOptions,
        // Transactional enqueue: a throw from updateSession or a partial
        // bubble create must not leak a windowless pending entry — its close
        // handler only fires on client disconnect, i.e. after the 600s hook
        // timeout. The session update runs BEFORE the entry is queued so a
        // failure leaves nothing behind.
        sessionUpdateOrder: "before-enqueue-transactional",
        sessionUpdateRollbackReason: "zcode-update-session-failed",
        onSessionUpdateFailed: (sessionErr, rollback) => {
          ctx.permLog(
            `zcode updateSession failed: ${sessionErr && sessionErr.message} -> no decision`
          );
          rollback();
          sendPermissionNoDecision(res);
        },
        abortLogMessage: "abortHandler fired (zcode)",
        abortUseClientDisconnectedOptions: false,
        beforeShowLogMessage: () =>
          `zcode showing bubble: tool=${toolName} session=${sessionId} stack=${ctx.pendingPermissions.length}`,
        bubbleLogPrefix: "zcode",
        bubbleRollbackReason: "zcode-bubble-failed",
        onBubbleFailed: () => sendPermissionNoDecision(res),
      };
    },
  });
}

module.exports = { handleZcodePermission };
