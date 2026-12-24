// src/permission-decision-resolver.js — Permission resolution and IPC decision dispatch

const { isOpencodeFamilyEntry } = require("../agents/opencode-family");
const { isPassiveNotifyEntry, isNativeQuestionNotify } = require("./passive-notify-entry");
const { validateQuestionAnswers } = require("./agent-question-wire");
const { INTERACTION_INTENT, isValidInteraction } = require("./permission-automation-policy");

function applyPreResolveWireGuards(state, permEntry, behavior, message) {
  const { permLog } = state;
  const { isZcodeElicitationUpdatedInput } = state.wire;
  let planReviewUpdatedInput = null;
  let focusPlanReviewFallback = false;
  if (
    behavior === "allow" &&
    permEntry.isZcode &&
    permEntry.isElicitation === true &&
    !isZcodeElicitationUpdatedInput(permEntry.resolvedUpdatedInput)
  ) {
    // #1264: an elicitation answer that fails the wire shape check must not
    // degrade to a bare allow — the question tool would run with no answers
    // (e.g. a wire input over the 64 KiB answer budget passes the ingress
    // budgets but not this one). Hand the question back to ZCode's native
    // prompt instead, exactly like the Claude plan-review guard below.
    permLog("zcode elicitation allow without a wire-shaped answer -> no-decision native fallback");
    behavior = "no-decision";
    message = "ZCode question answer did not fit the wire contract";
  }
  if (
    behavior === "allow" &&
    permEntry.agentId === "claude-code" &&
    isValidInteraction(permEntry.interaction) &&
    permEntry.interaction.intent === INTERACTION_INTENT.PLAN_REVIEW
  ) {
    const wireInput = permEntry.planReviewWireInput;
    if (!wireInput || typeof wireInput !== "object" || Array.isArray(wireInput)) {
      // Never approve a display/truncated copy. Dropping the hook response is
      // Claude Code's documented non-blocking fallback to its native prompt.
      permLog("plan-review allow missing exact tool_input -> no-decision native fallback");
      behavior = "no-decision";
      message = "Exact ExitPlanMode tool_input unavailable";
      focusPlanReviewFallback = true;
    } else {
      planReviewUpdatedInput = wireInput;
    }
  }
  return { behavior, message, planReviewUpdatedInput, focusPlanReviewFallback };
}

function sendOpencodeFamilyResolution(state, permEntry, behavior, message, res) {
  const {
    sendNoDecisionResponse,
    sendOpencodeV2NoDecisionResponse,
    sendOpencodeV2Response,
    replyOpencodeFamilyPermission,
  } = state.wire;
  // opencode-family: decisions go back via the plugin's reverse bridge
  // (Bun.serve or node:http on a random localhost port). The plugin then calls
  // the host's in-process Hono route. Plugin sent us a fire-and-forget POST — no HTTP
  // response to complete on this connection.
  if (permEntry.isFamilyQuestion) {
    if (!res || res.writableEnded || res.destroyed) return true;
    sendNoDecisionResponse(res, "question native fallback", "question");
    return true;
  }
  if (permEntry.isOpencodeV2) {
    // opencode v2 (issue #1039): the plugin's evaluate hook is BLOCKING on
    // this very HTTP response — the decision is the response body. 204 keeps
    // the effect untouched so the native ask UI takes over.
    if (behavior === "no-decision") {
      sendOpencodeV2NoDecisionResponse(res, message || "no-decision");
      return true;
    }
    const decision =
      behavior === "deny" ? "deny" : permEntry.familyAlwaysPicked ? "always" : "allow";
    sendOpencodeV2Response(res, decision, message);
    return true;
  }
  if (isOpencodeFamilyEntry(permEntry)) {
    // Autoclose: silent drop — same DND semantics. The host falls back to its
    // built-in terminal or Desktop prompt so the user can answer natively.
    if (behavior === "no-decision") return true;
    let reply;
    if (behavior === "deny") reply = "reject";
    else if (permEntry.familyAlwaysPicked) reply = "always";
    else reply = "once";
    replyOpencodeFamilyPermission({
      agentId: permEntry.agentId,
      bridgeUrl: permEntry.familyBridgeUrl,
      bridgeToken: permEntry.familyBridgeToken,
      requestId: permEntry.familyRequestId,
      reply,
      toolName: permEntry.toolName,
    });
    return true;
  }
  return false;
}

function sendSpecializedAgentResolution(state, permEntry, behavior, message, res) {
  const {
    sendCodexNoDecisionResponse,
    sendCodexPermissionResponse,
    sendQwenCodeNoDecisionResponse,
    sendQwenCodePermissionResponse,
    sendZcodeNoDecisionResponse,
    sendZcodePermissionResponse,
    sendCopilotNoDecisionResponse,
    sendCopilotPermissionResponse,
    sendAntigravityNoDecisionResponse,
    sendAntigravityPermissionResponse,
    sendHermesNoDecisionResponse,
    sendHermesPermissionResponse,
    sendDshNoDecisionResponse,
    sendDshPermissionResponse,
  } = state.wire;
  const resolvedBehavior = behavior === "deny" ? "deny" : "allow";

  if (permEntry.isCodex) {
    if (behavior === "no-decision") sendCodexNoDecisionResponse(res, message || "fallback");
    else sendCodexPermissionResponse(res, { behavior: resolvedBehavior, message });
    return true;
  }
  if (permEntry.isQwenCode) {
    if (behavior === "no-decision") sendQwenCodeNoDecisionResponse(res, message || "fallback");
    else sendQwenCodePermissionResponse(res, { behavior: resolvedBehavior, message });
    return true;
  }
  if (permEntry.isZcode) {
    if (behavior === "no-decision") {
      sendZcodeNoDecisionResponse(res, message || "fallback");
    } else {
      // #1264: an AskUserQuestion answer travels as updatedInput
      // ({questions, answers}); buildZcodePermissionResponseBody only puts
      // shapes it can vouch for on the wire, so a stale or malformed field
      // degrades to a plain allow.
      sendZcodePermissionResponse(res, {
        behavior: resolvedBehavior,
        message,
        ...(behavior === "allow" && permEntry.resolvedUpdatedInput
          ? { updatedInput: permEntry.resolvedUpdatedInput }
          : {}),
      });
    }
    return true;
  }
  if (permEntry.isCopilotCli) {
    if (behavior === "no-decision") sendCopilotNoDecisionResponse(res, message || "fallback");
    else sendCopilotPermissionResponse(res, { behavior: resolvedBehavior, message });
    return true;
  }
  if (permEntry.isAntigravity) {
    if (behavior === "no-decision") sendAntigravityNoDecisionResponse(res, message || "fallback");
    else sendAntigravityPermissionResponse(res, { behavior: resolvedBehavior, message });
    return true;
  }
  if (permEntry.isHermes) {
    if (behavior === "no-decision") {
      sendHermesNoDecisionResponse(res, message || "fallback");
    } else if (permEntry.isElicitation && behavior === "allow" && permEntry.resolvedUpdatedInput) {
      sendHermesPermissionResponse(res, {
        decision: "allow",
        answers: permEntry.resolvedUpdatedInput.answers || {},
      });
    } else {
      sendHermesPermissionResponse(res, {
        decision: resolvedBehavior,
        message: message || undefined,
      });
    }
    return true;
  }
  // DeepSeek Harness bridge waits on this HTTP response inside its public
  // approval/request waterfall. Only ordinary approval decisions travel here;
  // ask_user_question remains owned by DSH's native provider.
  if (permEntry.isDsh) {
    if (behavior === "no-decision") sendDshNoDecisionResponse(res, message || "fallback");
    else sendDshPermissionResponse(res, { decision: resolvedBehavior });
    return true;
  }
  return false;
}

function sendDefaultPermissionResolution(
  state,
  permEntry,
  behavior,
  message,
  res,
  planReviewUpdatedInput,
  focusPlanReviewFallback
) {
  const { ctx, buildPermissionFocusEntry } = state;
  const { sendPermissionResponse } = state.wire;
  if (permEntry.isElicitation) {
    if (behavior === "no-decision") {
      // Autoclose: drop the socket so CC stops waiting, then refocus the
      // terminal — same UX as the deny path but without sending a decision.
      try {
        res.destroy();
      } catch {}
      ctx.focusTerminalForSession(permEntry.sessionId);
      return;
    }
    if (behavior === "allow" && permEntry.resolvedUpdatedInput) {
      sendPermissionResponse(res, {
        behavior: "allow",
        updatedInput: permEntry.resolvedUpdatedInput,
      });
    } else {
      sendPermissionResponse(res, "deny", message, "Elicitation");
      ctx.focusTerminalForSession(permEntry.sessionId);
    }
    return;
  }

  if (behavior === "no-decision") {
    // Claude Code / CodeBuddy autoclose path: destroy the socket so the
    // hook's curl sees a connection failure, which is a non-blocking error
    // per the hooks doc — CC falls back to its built-in chat prompt rather
    // than treating it as an explicit deny.
    try {
      res.destroy();
    } catch {}
    if (focusPlanReviewFallback && typeof ctx.focusTerminalForSession === "function") {
      ctx.focusTerminalForSession(permEntry.sessionId, {
        fallbackEntry: buildPermissionFocusEntry(permEntry),
      });
    }
    return;
  }

  const decision = { behavior: behavior === "deny" ? "deny" : "allow" };
  if (behavior === "deny" && message) decision.message = message;
  if (planReviewUpdatedInput) decision.updatedInput = planReviewUpdatedInput;
  if (permEntry.resolvedSuggestion) {
    decision.updatedPermissions = [permEntry.resolvedSuggestion];
  }

  sendPermissionResponse(res, decision);
}

function runResolvePermissionEntry(
  state,
  permEntry,
  behavior,
  message,
  options = {},
  resolvePermissionEntry
) {
  const {
    pendingPermissions,
    detachPendingPermission,
    observationDisposition,
    notifyPermissionResolved,
    hidePermissionBubbleSafely,
  } = state;
  const { dismissPassiveNotify } = state.passive;
  const { remoteApprovalDecisionLabel, cancelRemoteApproval } = state.remote;
  const { repositionBubbles, repositionDependentBubbles } = state.overflow;
  const { syncPermissionShortcuts } = state.hotkeys;

  // Codex notify bubbles have no HTTP connection — route to dedicated cleanup
  if (isPassiveNotifyEntry(permEntry)) {
    dismissPassiveNotify(permEntry, `resolve:${behavior || "unknown"}`);
    return;
  }
  const idx = pendingPermissions.indexOf(permEntry);
  if (idx === -1) return;

  const guarded = applyPreResolveWireGuards(state, permEntry, behavior, message);
  behavior = guarded.behavior;
  message = guarded.message;

  const remoteOutcome = permEntry.remoteApprovalResolution || {
    decision: behavior === "deny" ? "deny" : behavior === "no-decision" ? "no-decision" : "allow",
    actionLabel: remoteApprovalDecisionLabel(
      behavior === "deny" || behavior === "no-decision" ? behavior : "allow"
    ),
    source: "desktop",
  };
  cancelRemoteApproval(permEntry, {
    outcome: remoteOutcome,
    skipClientName: permEntry.remoteApprovalSkipClientName,
  });

  // Minimum display time: if bubble just appeared and dismiss is automatic
  // (client disconnect / terminal answer), delay so user can see it briefly
  const MIN_BUBBLE_DISPLAY_MS = 2000;
  const age = Date.now() - (permEntry.createdAt || 0);
  const isAutoResolve = message === "Client disconnected";
  if (
    isAutoResolve &&
    permEntry.bubble &&
    age < MIN_BUBBLE_DISPLAY_MS &&
    !permEntry._delayedResolve
  ) {
    permEntry._delayedResolve = true;
    permEntry._delayTimer = setTimeout(
      () => resolvePermissionEntry(permEntry, behavior, message, options),
      MIN_BUBBLE_DISPLAY_MS - age
    );
    return;
  }

  const disposition =
    options && options.disposition && typeof options.disposition === "object"
      ? options.disposition
      : { reason: "cancelled", decided: false };
  if (
    !detachPendingPermission(
      permEntry,
      observationDisposition(disposition.reason, disposition.decided, "resolved")
    )
  )
    return;
  notifyPermissionResolved(permEntry, "resolved", behavior);

  if (permEntry.autoCloseTimer) {
    clearTimeout(permEntry.autoCloseTimer);
    permEntry.autoCloseTimer = null;
  }

  const { res, abortHandler } = permEntry;
  if (res && abortHandler) res.removeListener("close", abortHandler);

  // Hide this bubble (fade out + destroy)
  hidePermissionBubbleSafely(permEntry);

  // Reposition remaining bubbles to fill the gap
  repositionBubbles();
  repositionDependentBubbles();
  syncPermissionShortcuts();

  if (sendOpencodeFamilyResolution(state, permEntry, behavior, message, res)) return;

  // Guard: client may have disconnected
  if (!res || res.writableEnded || res.destroyed) return;

  if (sendSpecializedAgentResolution(state, permEntry, behavior, message, res)) return;

  sendDefaultPermissionResolution(
    state,
    permEntry,
    behavior,
    message,
    res,
    guarded.planReviewUpdatedInput,
    guarded.focusPlanReviewFallback
  );
}

function submitDesktopElicitationAnswers(
  state,
  perm,
  behavior,
  logPrefix,
  resolvedDecisionOptions,
  resolvePermissionEntry
) {
  const { permLog, resolutionOptions } = state;
  const { validateAndRemapIndexedElicitationAnswers, buildElicitationUpdatedInput } = state.wire;
  const wireInput = perm.elicitationWireInput || perm.toolInput;
  const validatedAnswers = validateAndRemapIndexedElicitationAnswers(wireInput, behavior.answers);
  if (!validatedAnswers.ok) {
    permLog(`${logPrefix}: ${validatedAnswers.reason}`);
    resolvePermissionEntry(
      perm,
      "no-decision",
      validatedAnswers.reason,
      resolutionOptions("cancelled", false)
    );
    return;
  }
  perm.resolvedUpdatedInput = buildElicitationUpdatedInput(wireInput, validatedAnswers.answers);
  resolvePermissionEntry(perm, "allow", undefined, resolvedDecisionOptions);
}

function isDesktopElicitationSubmit(perm, behavior) {
  return !!(
    isValidInteraction(perm.interaction) &&
    perm.interaction.intent === INTERACTION_INTENT.HUMAN_QUESTION &&
    perm.interaction.capabilities.answerQuestions &&
    behavior &&
    typeof behavior === "object" &&
    behavior.type === "elicitation-submit"
  );
}

function handlePassiveOrMetaDecision(state, perm, behavior, resolvePermissionEntry) {
  const {
    ctx,
    buildPermissionFocusEntry,
    canFocusNativeQuestion,
    permLog,
    endSessionTrustConfirmation,
    syncPermissionBubbleContent,
  } = state;
  const { dismissPassiveNotify } = state.passive;
  if (perm.isKiroDesktopNotify) {
    dismissPassiveNotify(perm, "ipc-decide");
    if (behavior === "kiro-desktop-focus") {
      ctx.focusTerminalForSession(perm.sessionId, {
        fallbackEntry: buildPermissionFocusEntry(perm),
      });
    }
    return true;
  }
  if (isNativeQuestionNotify(perm)) {
    dismissPassiveNotify(perm, "ipc-decide");
    // "codex-user-input-focus" is the renderer's generic native-question focus
    // action (name kept for compatibility); it covers the Claude card too.
    if (behavior === "codex-user-input-focus" && canFocusNativeQuestion(perm)) {
      ctx.focusTerminalForSession(perm.sessionId, {
        fallbackEntry: buildPermissionFocusEntry(perm),
      });
    }
    return true;
  }
  if (perm.isFamilyQuestion) {
    if (perm.questionAwaitingDelivery && behavior !== "deny-and-focus") return true;
    const answers =
      !perm.questionDeliveryUnconfirmed && behavior && behavior.type === "elicitation-submit"
        ? validateQuestionAnswers(perm.familyQuestionWire, behavior.answers)
        : null;
    if (answers && typeof perm.submitQuestionAnswers === "function") {
      perm.submitQuestionAnswers(answers);
      return true;
    }
    resolvePermissionEntry(perm, "no-decision", "Question native fallback");
    if (behavior === "deny-and-focus") ctx.focusTerminalForSession(perm.sessionId);
    return true;
  }
  if (perm.isCodexNotify || perm.isKimiNotify) {
    dismissPassiveNotify(perm, "ipc-decide");
    // Kimi Code's cue is a heads-up that its terminal is blocking on a native
    // approve/reject prompt, so "Got it" doubles as "take me there": focus the
    // originating terminal after dismissing. Codex's passive notify is
    // informational-only, so it stays a plain acknowledge.
    if (perm.isKimiNotify) {
      ctx.focusTerminalForSession(perm.sessionId, {
        fallbackEntry: buildPermissionFocusEntry(perm),
      });
    }
    return true;
  }
  if (behavior === "session-trust") {
    if (typeof ctx.requestSessionTrust === "function") {
      Promise.resolve(ctx.requestSessionTrust(perm)).catch((err) => {
        permLog(`session trust request failed: ${err && err.message ? err.message : err}`);
        perm.sessionTrustError =
          typeof ctx.translate === "function"
            ? ctx.translate("sessionAutomationFailedRetry")
            : "Session automation failed. Please try again.";
        endSessionTrustConfirmation(perm, { rearm: true });
        syncPermissionBubbleContent(perm);
      });
    }
    return true;
  }
  return false;
}

function handleSimpleAgentDecision(
  state,
  perm,
  behavior,
  label,
  resolvedDecisionOptions,
  unsupportedActionOptions,
  resolvePermissionEntry,
  focusOnDenyAndFocus = true
) {
  const { ctx, buildPermissionFocusEntry } = state;
  if (behavior === "allow" || behavior === "deny") {
    resolvePermissionEntry(perm, behavior, undefined, resolvedDecisionOptions);
    return true;
  }
  resolvePermissionEntry(
    perm,
    "no-decision",
    `Unsupported ${label} bubble action: ${String(behavior)}`,
    unsupportedActionOptions
  );
  if (focusOnDenyAndFocus && behavior === "deny-and-focus") {
    ctx.focusTerminalForSession(perm.sessionId, { fallbackEntry: buildPermissionFocusEntry(perm) });
  }
  return true;
}

function handleAgentSpecificDecision(
  state,
  perm,
  behavior,
  resolvedDecisionOptions,
  unsupportedActionOptions,
  resolvePermissionEntry
) {
  const { ctx, buildPermissionFocusEntry } = state;
  if (perm.isCodex) {
    // Codex is blocking on the hook socket. UI actions that mean "handle it
    // elsewhere" must answer no-decision immediately instead of leaving the
    // hook parked until its long timeout.
    return handleSimpleAgentDecision(
      state,
      perm,
      behavior,
      "Codex",
      resolvedDecisionOptions,
      unsupportedActionOptions,
      resolvePermissionEntry
    );
  }
  if (perm.isQwenCode) {
    return handleSimpleAgentDecision(
      state,
      perm,
      behavior,
      "Qwen",
      resolvedDecisionOptions,
      unsupportedActionOptions,
      resolvePermissionEntry
    );
  }
  if (perm.isZcode) {
    if (behavior === "allow" || behavior === "deny") {
      resolvePermissionEntry(perm, behavior);
      return true;
    }
    // ZCode's AskUserQuestion answer contract (#1264): the bubble/remote
    // submit indexed answers, and the wire allow carries them as updatedInput
    // ({questions, answers}) — ZCode 3.16.3 applies that as a modify, exactly
    // like the Claude Code elicitation path.
    if (isDesktopElicitationSubmit(perm, behavior)) {
      submitDesktopElicitationAnswers(
        state,
        perm,
        behavior,
        "desktop zcode elicitation rejected",
        resolvedDecisionOptions,
        resolvePermissionEntry
      );
      return true;
    }
    resolvePermissionEntry(
      perm,
      "no-decision",
      `Unsupported ZCode bubble action: ${String(behavior)}`
    );
    if (behavior === "deny-and-focus") {
      ctx.focusTerminalForSession(perm.sessionId, {
        fallbackEntry: buildPermissionFocusEntry(perm),
      });
    }
    return true;
  }
  if (perm.isCopilotCli) {
    // Mirror Codex/Qwen: any non-allow/deny UI action (deny-and-focus,
    // suggestion picker, family-always) is unsupported for Copilot's
    // simple {behavior, message} wire format. Resolve as no-decision so
    // the hook returns empty stdout and Copilot's native menu owns the
    // call rather than the bubble parking until timeout.
    return handleSimpleAgentDecision(
      state,
      perm,
      behavior,
      "Copilot",
      resolvedDecisionOptions,
      unsupportedActionOptions,
      resolvePermissionEntry
    );
  }
  if (perm.isAntigravity && behavior !== "allow" && behavior !== "deny") {
    return handleSimpleAgentDecision(
      state,
      perm,
      behavior,
      "Antigravity",
      resolvedDecisionOptions,
      unsupportedActionOptions,
      resolvePermissionEntry
    );
  }
  if (perm.isDsh) {
    return handleSimpleAgentDecision(
      state,
      perm,
      behavior,
      "DSH",
      resolvedDecisionOptions,
      unsupportedActionOptions,
      resolvePermissionEntry,
      false
    );
  }
  if (perm.isHermes) {
    if (behavior === "allow" || behavior === "deny") {
      resolvePermissionEntry(perm, behavior, undefined, resolvedDecisionOptions);
      return true;
    }
    if (isDesktopElicitationSubmit(perm, behavior)) {
      submitDesktopElicitationAnswers(
        state,
        perm,
        behavior,
        "desktop Hermes elicitation rejected",
        resolvedDecisionOptions,
        resolvePermissionEntry
      );
      return true;
    }
    // Hermes' opt-in permission gate has no native approval prompt. The plugin
    // maps no-decision to a retryable block, while clarify elicitation maps it
    // to Hermes' native clarification UI. This branch backstops unknown/legacy
    // actions without fabricating allow or deny.
    return handleSimpleAgentDecision(
      state,
      perm,
      behavior,
      "Hermes",
      resolvedDecisionOptions,
      unsupportedActionOptions,
      resolvePermissionEntry
    );
  }
  return false;
}

function handleDefaultBubbleDecision(
  state,
  perm,
  behavior,
  resolvedDecisionOptions,
  resolvePermissionEntry
) {
  const { dismissPermissionForTerminal, permLog, resolutionOptions } = state;
  const { PLAN_FEEDBACK_MAX_LENGTH } = state.constants;
  const { applyPermissionSuggestion } = state.remote;
  if (isDesktopElicitationSubmit(perm, behavior)) {
    submitDesktopElicitationAnswers(
      state,
      perm,
      behavior,
      "desktop elicitation rejected",
      resolvedDecisionOptions,
      resolvePermissionEntry
    );
    return;
  }
  // Plan feedback: "Tell Claude what to change" textarea submitted from the
  // ExitPlanMode bubble. Sends deny + reason so CC feeds the feedback to
  // Claude as a system message for plan revision.
  if (
    isValidInteraction(perm.interaction) &&
    perm.interaction.intent === INTERACTION_INTENT.PLAN_REVIEW &&
    perm.interaction.capabilities.planFeedback &&
    behavior &&
    typeof behavior === "object" &&
    behavior.type === "plan-feedback"
  ) {
    const feedback = typeof behavior.feedback === "string" ? behavior.feedback.trim() : "";
    if (!feedback) {
      // Empty feedback → treat as "go to terminal"
      dismissPermissionForTerminal(perm);
      return;
    }
    if (feedback.length > PLAN_FEEDBACK_MAX_LENGTH) {
      permLog(`desktop plan feedback rejected: exceeds ${PLAN_FEEDBACK_MAX_LENGTH} characters`);
      resolvePermissionEntry(
        perm,
        "no-decision",
        "Plan feedback is too long",
        resolutionOptions("cancelled", false)
      );
      return;
    }
    resolvePermissionEntry(perm, "deny", feedback, resolvedDecisionOptions);
    return;
  }
  // opencode-family "Always" button — map to reply="always" via resolvePermissionEntry
  if (behavior === "family-always") {
    perm.familyAlwaysPicked = true;
    resolvePermissionEntry(perm, "allow", undefined, resolvedDecisionOptions);
    return;
  }
  // "suggestion:N" — user picked a permission suggestion
  if (typeof behavior === "string" && behavior.startsWith("suggestion:")) {
    const idx = parseInt(behavior.split(":")[1], 10);
    if (!applyPermissionSuggestion(perm, idx)) {
      resolvePermissionEntry(
        perm,
        "deny",
        "Invalid suggestion index",
        resolutionOptions("resolved", true)
      );
      return;
    }
    resolvePermissionEntry(perm, "allow", undefined, resolvedDecisionOptions);
  } else if (behavior === "deny-and-focus") {
    dismissPermissionForTerminal(perm);
  } else {
    resolvePermissionEntry(
      perm,
      behavior === "allow" ? "allow" : "deny",
      undefined,
      resolvedDecisionOptions
    );
  }
}

function runHandleDecide(state, event, behavior, resolvePermissionEntry) {
  const { BrowserWindow, pendingPermissions, permLog, resolutionOptions } = state;
  // Identify which permission this bubble belongs to via sender webContents
  const senderWin = BrowserWindow.fromWebContents(event.sender);
  const perm = pendingPermissions.find((p) => p.bubble === senderWin);
  permLog(`IPC permission-decide: behavior=${behavior} matched=${!!perm}`);
  if (!perm) return;
  const resolvedDecisionOptions = resolutionOptions("resolved", true);
  const unsupportedActionOptions =
    behavior === "deny-and-focus"
      ? resolutionOptions("handed_to_terminal", false)
      : resolutionOptions("cancelled", false);
  if (handlePassiveOrMetaDecision(state, perm, behavior, resolvePermissionEntry)) return;
  if (
    handleAgentSpecificDecision(
      state,
      perm,
      behavior,
      resolvedDecisionOptions,
      unsupportedActionOptions,
      resolvePermissionEntry
    )
  )
    return;
  handleDefaultBubbleDecision(
    state,
    perm,
    behavior,
    resolvedDecisionOptions,
    resolvePermissionEntry
  );
}

function createPermissionDecisionResolver(state) {
  function resolvePermissionEntry(permEntry, behavior, message, options = {}) {
    return runResolvePermissionEntry(
      state,
      permEntry,
      behavior,
      message,
      options,
      resolvePermissionEntry
    );
  }
  function handleDecide(event, behavior) {
    return runHandleDecide(state, event, behavior, resolvePermissionEntry);
  }
  return {
    resolvePermissionEntry,
    handleDecide,
  };
}

module.exports = {
  createPermissionDecisionResolver,
};
