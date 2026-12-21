"use strict";

const {
  INTERACTION_INTENT,
  classifyPermissionInteraction,
  isDecisionInteraction,
} = require("../permission-automation-policy");
const { preparePermissionReminder } = require("../permission-reminder");
const {
  buildToolInputFingerprint,
  normalizeHookToolUseId,
  normalizePermissionSuggestions,
  prepareElicitationToolInput,
  preparePermissionDetail,
  truncateDeep,
} = require("../server-permission-utils");
const { runBlockingPermissionPipeline } = require("./pipeline");

// ── Claude Code / CodeBuddy branch ──
// DND: destroy connection — do NOT send deny on the user's behalf.
// CC falls back to its built-in chat permission prompt so the user
// decides themselves. Spike 2026-04-07 confirmed: CC shows Allow/
// Deny in chat, no hang, no timeout. Same pattern as opencode
// silent drop (95cbfc7).
function handleClaudeCodePermission(routeCtx) {
  const {
    ctx,
    res,
    data,
    agentId,
    hookIdentity,
    recordRequestHookEvent,
    sessionAutomationIdentity,
    resolvePermissionSession,
    trustedSessionFields,
    deps,
  } = routeCtx;
  const { arePermissionBubblesEnabled, shouldBypassCCBubble, shouldBypassCCSubagentBubble } = deps;

  const ccAgentId = agentId;
  const toolName = typeof data.tool_name === "string" ? data.tool_name : "Unknown";
  const interaction = classifyPermissionInteraction({
    agentId: ccAgentId,
    eventKind: "permission",
    toolName,
  });

  if (ctx.doNotDisturb) {
    recordRequestHookEvent.droppedByDnd();
    ctx.permLog("CC DND → destroy connection, CC chat fallback");
    res.destroy();
    return;
  }

  // Agent gate: mirror DND — destroy the connection so CC (or
  // codebuddy, since they share this path) falls back to its built-in
  // chat prompt. Any non-opencode agent_id passing through here
  // gets the same treatment.
  if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled(ccAgentId)) {
    recordRequestHookEvent.droppedByDisabled();
    ctx.permLog(`${ccAgentId} disabled → destroy connection, chat fallback`);
    res.destroy();
    return;
  }

  const hasExactToolInput =
    data.tool_input !== null &&
    typeof data.tool_input === "object" &&
    !Array.isArray(data.tool_input);
  const rawInput = hasExactToolInput ? data.tool_input : {};
  const toolInput = truncateDeep(rawInput);
  // Claude Code's PermissionRequest contract needs updatedInput when an
  // interactive built-in such as ExitPlanMode is allowed. Keep the exact
  // parsed request object separate from the truncated display copy so an
  // approval can never echo normalized, clipped, or otherwise unseen data.
  const planReviewWireInput =
    interaction.intent === INTERACTION_INTENT.PLAN_REVIEW && hasExactToolInput ? rawInput : null;
  const permissionDetail = preparePermissionDetail(toolName, rawInput);
  const permissionReminder = preparePermissionReminder(toolName, rawInput);
  const toolUseId = normalizeHookToolUseId(data.tool_use_id ?? data.toolUseId ?? data.toolUseID);
  const toolInputFingerprint = buildToolInputFingerprint(rawInput);
  const sessionIdentity = resolvePermissionSession(data.session_id, "default");
  const sessionId = sessionIdentity.sessionId;
  // Tag the permEntry with the source agent. Clawd's HTTP permission
  // path is shared between Claude Code and codebuddy (both set
  // capabilities.permissionApproval=true and POST here). Stamping lets
  // dismissPermissionsByAgent() clean up the right ones when the user
  // disables an agent mid-flight.
  const permAgentId = agentId;
  // CC subagent origin (#451): stamped on the permEntry so the settings
  // side effect can dismiss exactly the subagent bubbles when the
  // sub-gate flips off, without touching main-thread ones.
  const subagentId = hookIdentity.source === "subagent" ? hookIdentity.subagentId : null;
  const subagentType = hookIdentity.source === "subagent" ? hookIdentity.subagentType : null;
  const rawSuggestions = Array.isArray(data.permission_suggestions)
    ? data.permission_suggestions
    : [];
  const suggestions = normalizePermissionSuggestions(rawSuggestions);
  const existingSession = ctx.sessions.get(sessionId);

  return runBlockingPermissionPipeline(routeCtx, {
    runPreReviewGates() {
      if (existingSession && existingSession.headless) {
        recordRequestHookEvent.accepted();
        ctx.permLog(`SKIPPED: headless session=${sessionId}`);
        ctx.sendPermissionResponse(res, "deny", "Non-interactive session; auto-denied");
        return false;
      }

      if (ctx.PASSTHROUGH_TOOLS.has(toolName)) {
        recordRequestHookEvent.accepted();
        ctx.permLog(`PASSTHROUGH: tool=${toolName} session=${sessionId}`);
        ctx.sendPermissionResponse(res, "allow");
        return false;
      }

      if (shouldBypassCCSubagentBubble(ctx, interaction, permAgentId, hookIdentity)) {
        recordRequestHookEvent.accepted();
        ctx.permLog(
          `${permAgentId} subagent bubbles disabled → destroy connection, chat fallback (tool=${toolName} subagent=${subagentType || subagentId})`
        );
        res.destroy();
        return false;
      }

      // The per-agent permission gate is a pre-review native fallback. The
      // global bubble switch is deliberately not folded in here: when it is
      // the only switch that is off, a configured remote-only reviewer still
      // needs the request and the review result.
      const ccAgentGateOff =
        !isDecisionInteraction(interaction) &&
        typeof ctx.isAgentPermissionsEnabled === "function" &&
        !ctx.isAgentPermissionsEnabled(permAgentId);
      if (ccAgentGateOff) {
        recordRequestHookEvent.accepted();
        ctx.permLog(
          `${permAgentId} bubbles disabled → destroy connection, chat fallback before external review (tool=${toolName})`
        );
        res.destroy();
        return false;
      }
      return true;
    },

    reviewOptions: {
      agentId: permAgentId,
      sessionId,
      sessionAutomationIdentity,
      interaction,
      toolName,
      toolInput: rawInput,
      cwd:
        existingSession && typeof existingSession.cwd === "string"
          ? existingSession.cwd
          : typeof data.cwd === "string"
            ? data.cwd
            : "",
      permissionReminder: permissionReminder.permissionReminder,
      authorizationChanged: () => {
        if (
          !isDecisionInteraction(interaction) &&
          typeof ctx.isAgentPermissionsEnabled === "function" &&
          !ctx.isAgentPermissionsEnabled(permAgentId)
        ) {
          return "agent-bubbles-disabled";
        }
        if (shouldBypassCCSubagentBubble(ctx, interaction, permAgentId, hookIdentity)) {
          return "subagent-bubbles-disabled";
        }
        return null;
      },
      // The Claude/CodeBuddy fallback is the native chat prompt: destroy
      // the connection so no decision is forged, then stop.
      onCancelled: () => {
        if (!res.headersSent && !res.destroyed) {
          try {
            res.destroy();
          } catch {}
        }
      },
    },

    tryRemoteOnly(permissionReview) {
      if (!shouldBypassCCBubble(ctx, interaction, permAgentId)) return null;
      recordRequestHookEvent.accepted();
      // "Permission bubbles disabled" (the global/local toggle) only means
      // no desktop window — it must not also drop Telegram remote approval.
      // "<agent> bubbles disabled" is the per-agent gate (isAgentPermissionsEnabled),
      // a stronger opt-out that keeps Clawd fully out of that agent's loop —
      // including remote channels — so it is checked first and falls straight
      // back to the native chat prompt even when the global toggle is also off.
      const agentGateOff =
        typeof ctx.isAgentPermissionsEnabled === "function" &&
        !ctx.isAgentPermissionsEnabled(permAgentId);
      if (!agentGateOff && !arePermissionBubblesEnabled(ctx)) {
        return {
          fields: {
            res,
            sessionId,
            toolName,
            toolInput,
            toolUseId,
            toolInputFingerprint,
            agentId: permAgentId,
            subagentId,
            subagentType,
            suggestions,
            interaction,
            sessionAutomationIdentity,
            ...trustedSessionFields(sessionIdentity),
            ...permissionReminder,
            permissionReview,
          },
          onUnhandled: () => {
            ctx.permLog(
              `permission bubbles disabled, no remote approval available → destroy connection, chat fallback (tool=${toolName})`
            );
            res.destroy();
          },
        };
      }
      return {
        onUnhandled: () => {
          const reason = agentGateOff
            ? `${permAgentId} bubbles disabled`
            : "permission bubbles disabled";
          ctx.permLog(`${reason} → destroy connection, chat fallback (tool=${toolName})`);
          res.destroy();
        },
      };
    },

    prepareEntry(permissionReview) {
      // CodeBuddy shares the transport route but its rich elicitation/plan
      // response contract is not verified. Do not create a Claude-shaped entry;
      // dropping the connection reuses the route's existing native fallback
      // primitive while keeping the new decision branch explicit.
      if (permAgentId === "codebuddy" && isDecisionInteraction(interaction)) {
        recordRequestHookEvent.accepted();
        ctx.permLog(
          `codebuddy decision -> native fallback before entry (intent=${interaction.intent} tool=${toolName})`
        );
        res.destroy();
        return null;
      }

      // Elicitation (AskUserQuestion) — show notification bubble, not permission bubble.
      // User clicks "Go to Terminal" → deny → Claude Code falls back to terminal.
      if (interaction.intent === INTERACTION_INTENT.HUMAN_QUESTION) {
        const elicitation = prepareElicitationToolInput(rawInput);
        if (!elicitation.canAnswer) {
          recordRequestHookEvent.accepted();
          ctx.permLog(`ELICITATION unsupported shape (${elicitation.reason}) -> native fallback`);
          res.destroy();
          return null;
        }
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
            agentId: permAgentId,
            subagentId,
            subagentType,
          },
          sessionId,
          sessionUpdateEvent: "Elicitation",
          sessionUpdateOptions: {
            agentId: permAgentId,
            sessionAutomationIdentity,
            ...trustedSessionFields(sessionIdentity),
          },
          sessionUpdateOrder: "before-enqueue",
          beforeSessionUpdateLogMessage: `ELICITATION: tool=${toolName} session=${sessionId}`,
          abortLogMessage: "abortHandler fired (elicitation)",
          bubbleFailedLogMessage: (errMsg) =>
            `elicitation bubble failed: ${errMsg} -> terminal fallback`,
          bubbleRollbackReason: "elicitation-bubble-failed",
          onBubbleFailed: () => {
            ctx.sendPermissionResponse(
              res,
              "deny",
              "Elicitation bubble unavailable; answer in terminal",
              "Elicitation"
            );
          },
          shouldStartRemoteApproval: () =>
            Array.isArray(elicitationInput.questions) && elicitationInput.questions.length > 0,
        };
      }

      return {
        permEntry: {
          res,
          abortHandler: null,
          suggestions,
          sessionId,
          ...trustedSessionFields(sessionIdentity),
          bubble: null,
          hideTimer: null,
          toolName,
          toolInput,
          planReviewWireInput,
          ...permissionDetail,
          ...permissionReminder,
          permissionReview,
          toolUseId,
          toolInputFingerprint,
          resolvedSuggestion: null,
          createdAt: Date.now(),
          interaction,
          sessionAutomationIdentity,
          agentId: permAgentId,
          subagentId,
          subagentType,
        },
        sessionId,
        sessionUpdateOptions: {
          agentId: permAgentId,
          sessionAutomationIdentity,
          ...trustedSessionFields(sessionIdentity),
        },
        abortLogMessage: "abortHandler fired",
        beforeShowLogMessage: () =>
          `showing bubble: tool=${toolName} session=${sessionId} suggestions=${suggestions.length} stack=${ctx.pendingPermissions.length}`,
        bubbleFailedLogMessage: (errMsg) =>
          `bubble failed: ${errMsg} -> drop connection, chat fallback`,
        bubbleRollbackReason: "bubble-failed",
        onBubbleFailed: () => {
          try {
            res.destroy();
          } catch {}
        },
      };
    },
  });
}

module.exports = { handleClaudeCodePermission };
