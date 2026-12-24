// src/permission/automation.js — Permission automation policy evaluation, reminder/review holds, and auto-approval

const { isOpencodeFamilyEntry } = require("../../agents/opencode-family");
const { isPassiveNotifyEntry } = require("../passive-notify-entry");
const { reminderHolds } = require("../permission-reminder");
const { isPermissionReviewEnabled } = require("../permission-review");
const { reviewStampAllows } = require("../permission-review-command");
const {
  PERMISSION_AUTOMATION_MODE,
  INTERACTION_INTENT,
  AUTOMATION_ACTION,
  evaluatePermissionAutomation,
  isValidInteraction,
} = require("../permission-automation-policy");

const AUTO_APPROVE_ELICITATION_ANSWER = "You choose whatever is best.";

function createPermissionAutomation(state) {
  const { ctx, pendingPermissions, permLog, resolutionOptions } = state;

  function isPermissionEntryLive(permEntry) {
    if (!permEntry || !pendingPermissions.includes(permEntry)) return false;
    if (permEntry._delayedResolve === true) return false;
    if (permEntry._sessionTrustLifecycleCancelled === true) return false;
    if (isPassiveNotifyEntry(permEntry)) return false;

    if (isOpencodeFamilyEntry(permEntry)) return false;

    const res = permEntry.res;
    if (!res || typeof res !== "object") return false;
    if (res.destroyed === true) return false;
    if (res.writableEnded === true) return false;
    if (res.writableFinished === true) return false;
    return true;
  }

  function isInteractiveCodexSubagentEntry(permEntry) {
    return !!(
      permEntry &&
      permEntry.isCodex === true &&
      permEntry.codexInteractiveSubagent === true &&
      permEntry.headless !== true
    );
  }

  function isPermissionEntryHeadless(permEntry) {
    if (!permEntry || typeof permEntry !== "object") return false;
    if (permEntry.headless === true) return true;
    const session =
      ctx.sessions && typeof ctx.sessions.get === "function"
        ? ctx.sessions.get(permEntry.sessionId)
        : null;
    return !!(session && session.headless === true && !isInteractiveCodexSubagentEntry(permEntry));
  }

  function permissionReminderHolds(permEntry) {
    if (!isValidInteraction(permEntry && permEntry.interaction)) return false;
    const intent = permEntry.interaction.intent;
    if (intent !== INTERACTION_INTENT.TOOL_APPROVAL && intent !== INTERACTION_INTENT.UNKNOWN) {
      return false;
    }
    if (typeof permEntry._reminderHoldAtAccept === "boolean") {
      return permEntry._reminderHoldAtAccept;
    }
    const stampHolds = reminderHolds(permEntry.permissionReminder);
    let result;
    if (typeof ctx.isDestructiveReminderEnabled !== "function") {
      result = false;
    } else {
      try {
        result = ctx.isDestructiveReminderEnabled() === true ? stampHolds : false;
      } catch (err) {
        permLog(
          `destructive reminder: setting read failed (${err && err.message ? err.message : err}); falling back to the match`
        );
        result = stampHolds;
      }
    }
    permEntry._reminderHoldAtAccept = result;
    return result;
  }

  function permissionReviewHolds(permEntry) {
    if (!isValidInteraction(permEntry && permEntry.interaction)) return false;
    const intent = permEntry.interaction.intent;
    if (intent !== INTERACTION_INTENT.TOOL_APPROVAL && intent !== INTERACTION_INTENT.UNKNOWN) {
      return false;
    }
    if (typeof permEntry._reviewHoldAtAccept === "boolean") {
      return permEntry._reviewHoldAtAccept;
    }
    let enabled;
    try {
      enabled = isPermissionReviewEnabled(ctx);
    } catch (err) {
      permLog(
        `external review: setting read failed (${err && err.message ? err.message : err}); falling back to the stamp`
      );
      enabled = true;
    }
    const result = enabled ? !reviewStampAllows(permEntry.permissionReview) : false;
    permEntry._reviewHoldAtAccept = result;
    return result;
  }

  function canAutoResolvePendingPermission(permEntry, options = {}) {
    if (!isPermissionEntryLive(permEntry)) return false;
    if (ctx.doNotDisturb) return false;

    const agentId = typeof permEntry.agentId === "string" ? permEntry.agentId.trim() : "";
    if (!agentId) return false;
    if (typeof ctx.isAgentEnabled !== "function" || !ctx.isAgentEnabled(agentId)) {
      return false;
    }
    if (
      typeof ctx.isAgentPermissionsEnabled !== "function" ||
      !ctx.isAgentPermissionsEnabled(agentId)
    ) {
      return false;
    }
    if (
      (permEntry.subagentId || permEntry.subagentType) &&
      (typeof ctx.isAgentSubagentPermissionsEnabled !== "function" ||
        !ctx.isAgentSubagentPermissionsEnabled(agentId))
    ) {
      return false;
    }

    if (isPermissionEntryHeadless(permEntry)) return false;

    if (
      permEntry.isCodex &&
      !(
        permEntry.codexAutoManual === true &&
        typeof ctx.getCodexPermissionMode === "function" &&
        ctx.getCodexPermissionMode() === "auto"
      ) &&
      (typeof ctx.isCodexPermissionInterceptEnabled !== "function" ||
        !ctx.isCodexPermissionInterceptEnabled())
    ) {
      return false;
    }

    const identity = permEntry.sessionAutomationIdentity;
    if (!identity || identity.eligible !== true) return false;

    let mode = options.mode;
    if (mode === undefined) {
      mode =
        options.sessionOnly === true
          ? PERMISSION_AUTOMATION_MODE.OFF
          : typeof ctx.getPermissionAutomationMode === "function"
            ? ctx.getPermissionAutomationMode()
            : PERMISSION_AUTOMATION_MODE.OFF;
    }

    const reminderHold =
      options.ignoreReminderHold === true ? false : permissionReminderHolds(permEntry);
    const reviewHold = options.ignoreReviewHold === true ? false : permissionReviewHolds(permEntry);

    return (
      evaluatePermissionAutomation({
        mode,
        interaction: permEntry.interaction,
        entry: permEntry,
        reminderHold,
        reviewHold,
      }) === AUTOMATION_ACTION.AUTO_ALLOW
    );
  }

  function reminderIsWhyThisIsPending(permEntry) {
    if (!permissionReminderHolds(permEntry)) return false;
    let mode;
    if (typeof ctx.getEffectivePermissionAutomationMode === "function") {
      mode = ctx.getEffectivePermissionAutomationMode(permEntry, {
        sessionOnly: permEntry.remoteOnly === true,
      });
    } else if (typeof ctx.getPermissionAutomationMode === "function") {
      mode = ctx.getPermissionAutomationMode();
    } else {
      mode = PERMISSION_AUTOMATION_MODE.OFF;
    }
    const wouldAutoAllow =
      evaluatePermissionAutomation({
        mode,
        interaction: permEntry.interaction,
        entry: permEntry,
        reminderHold: false,
        reviewHold: false,
      }) === AUTOMATION_ACTION.AUTO_ALLOW;
    if (!wouldAutoAllow) return false;

    const hasSessionOverride =
      typeof ctx.hasSessionAutomationOverride === "function" &&
      ctx.hasSessionAutomationOverride(permEntry);
    const needsLiveGate = hasSessionOverride || isInteractiveCodexSubagentEntry(permEntry);
    if (!needsLiveGate) return true;

    return (
      canAutoResolvePendingPermission(permEntry, {
        mode,
        ignoreReminderHold: true,
        ignoreReviewHold: true,
      }) === true
    );
  }

  function reviewIsWhyThisIsPending(permEntry) {
    if (!permissionReviewHolds(permEntry)) return false;
    let mode;
    if (typeof ctx.getEffectivePermissionAutomationMode === "function") {
      mode = ctx.getEffectivePermissionAutomationMode(permEntry, {
        sessionOnly: permEntry.remoteOnly === true,
      });
    } else if (typeof ctx.getPermissionAutomationMode === "function") {
      mode = ctx.getPermissionAutomationMode();
    } else {
      mode = PERMISSION_AUTOMATION_MODE.OFF;
    }
    const wouldAutoAllow =
      evaluatePermissionAutomation({
        mode,
        interaction: permEntry.interaction,
        entry: permEntry,
        reminderHold: false,
        reviewHold: false,
      }) === AUTOMATION_ACTION.AUTO_ALLOW;
    if (!wouldAutoAllow) return false;

    const hasSessionOverride =
      typeof ctx.hasSessionAutomationOverride === "function" &&
      ctx.hasSessionAutomationOverride(permEntry);
    const needsLiveGate = hasSessionOverride || isInteractiveCodexSubagentEntry(permEntry);
    if (!needsLiveGate) return true;

    return (
      canAutoResolvePendingPermission(permEntry, {
        mode,
        ignoreReminderHold: true,
        ignoreReviewHold: true,
      }) === true
    );
  }

  function buildAutoApproveElicitationAnswers(toolInput) {
    const input = toolInput && typeof toolInput === "object" ? toolInput : {};
    const questions = Array.isArray(input.questions) ? input.questions : [];
    const answers = {};
    for (const question of questions) {
      if (!question || typeof question.question !== "string" || !question.question) continue;
      answers[question.question] = AUTO_APPROVE_ELICITATION_ANSWER;
    }
    return answers;
  }

  function wouldAutoAllowPermission(permEntry) {
    if (!permEntry || isPassiveNotifyEntry(permEntry)) return false;
    if (
      typeof ctx.getEffectivePermissionAutomationMode !== "function" &&
      typeof ctx.getPermissionAutomationMode !== "function"
    )
      return false;
    if (
      typeof ctx.hasSessionAutomationOverride === "function" &&
      ctx.hasSessionAutomationOverride(permEntry)
    )
      return false;
    if (isInteractiveCodexSubagentEntry(permEntry)) return false;
    const mode =
      typeof ctx.getEffectivePermissionAutomationMode === "function"
        ? ctx.getEffectivePermissionAutomationMode(permEntry, { sessionOnly: false })
        : ctx.getPermissionAutomationMode();
    return (
      evaluatePermissionAutomation({
        mode,
        interaction: permEntry.interaction,
        entry: permEntry,
        reminderHold: permissionReminderHolds(permEntry),
        reviewHold: permissionReviewHolds(permEntry),
      }) === AUTOMATION_ACTION.AUTO_ALLOW
    );
  }

  function maybeAutoApprovePermission(permEntry) {
    if (!permEntry) return false;
    if (isPassiveNotifyEntry(permEntry)) return false;
    const mode =
      typeof ctx.getEffectivePermissionAutomationMode === "function"
        ? ctx.getEffectivePermissionAutomationMode(permEntry, { sessionOnly: false })
        : typeof ctx.getPermissionAutomationMode === "function"
          ? ctx.getPermissionAutomationMode()
          : PERMISSION_AUTOMATION_MODE.OFF;
    const reminderHold = permissionReminderHolds(permEntry);
    const reviewHold = permissionReviewHolds(permEntry);
    const action = evaluatePermissionAutomation({
      mode,
      interaction: permEntry.interaction,
      entry: permEntry,
      reminderHold,
      reviewHold,
    });
    if (action === AUTOMATION_ACTION.DEFER) {
      if (reviewHold) {
        permLog(
          `external review: holding for a human mode=${mode} reason=${permEntry.permissionReview && permEntry.permissionReview.tag} tool=${permEntry.toolName || "(missing)"} session=${permEntry.sessionId} agent=${permEntry.agentId || "unknown"}`
        );
      } else if (reminderHold) {
        permLog(
          `destructive reminder: holding for a human mode=${mode} reason=${permEntry.permissionReminder.tag} tool=${permEntry.toolName || "(missing)"} session=${permEntry.sessionId} agent=${permEntry.agentId || "unknown"}`
        );
      } else if (!isValidInteraction(permEntry.interaction)) {
        permLog(
          `automation defer: invalid interaction tool=${permEntry.toolName} session=${permEntry.sessionId} agent=${permEntry.agentId || "unknown"}`
        );
      } else if (
        mode !== PERMISSION_AUTOMATION_MODE.OFF &&
        permEntry.interaction.intent === INTERACTION_INTENT.UNKNOWN
      ) {
        permLog(
          `automation defer: unknown interaction mode=${mode} tool=${permEntry.toolName || "(missing)"} session=${permEntry.sessionId} agent=${permEntry.agentId || "unknown"}`
        );
      }
      return false;
    }

    if (action === AUTOMATION_ACTION.AUTO_ALLOW) {
      const hasSessionOverride =
        typeof ctx.hasSessionAutomationOverride === "function" &&
        ctx.hasSessionAutomationOverride(permEntry);
      const needsLiveGate = hasSessionOverride || isInteractiveCodexSubagentEntry(permEntry);
      if (needsLiveGate && !canAutoResolvePendingPermission(permEntry, { mode })) return false;
    }

    if (action === AUTOMATION_ACTION.AUTO_ANSWER) {
      const wireInput = permEntry.elicitationWireInput || permEntry.toolInput;
      permEntry.resolvedUpdatedInput = state.wire.buildElicitationUpdatedInput(
        wireInput,
        buildAutoApproveElicitationAnswers(wireInput)
      );
    }

    permLog(
      `permission automation: mode=${mode} action=${action} intent=${permEntry.interaction.intent} tool=${permEntry.toolName} session=${permEntry.sessionId} agent=${permEntry.agentId || "claude-code"}`
    );
    state.decisionResolver.resolvePermissionEntry(
      permEntry,
      "allow",
      undefined,
      resolutionOptions("resolved", true)
    );
    return true;
  }

  return {
    isPermissionEntryLive,
    isInteractiveCodexSubagentEntry,
    isPermissionEntryHeadless,
    permissionReminderHolds,
    permissionReviewHolds,
    reminderIsWhyThisIsPending,
    reviewIsWhyThisIsPending,
    canAutoResolvePendingPermission,
    buildAutoApproveElicitationAnswers,
    wouldAutoAllowPermission,
    maybeAutoApprovePermission,
  };
}

module.exports = {
  createPermissionAutomation,
};
