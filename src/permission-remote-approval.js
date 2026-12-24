// src/permission-remote-approval.js — Remote approval dispatch and decision handling

const { INTERACTION_INTENT, isValidInteraction } = require("./permission-automation-policy");

function dispatchRemoteApprovalClient(
  state,
  permEntry,
  { name, client },
  payload,
  dispatchState,
  handleRemoteApprovalDecision
) {
  const { ctx, permLog } = state;
  const { compactRemoteApprovalText, isRemoteApprovalDecision } = state.remote;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  if (controller) dispatchState.controllers.push(controller);
  let request;
  try {
    if (
      isValidInteraction(permEntry.interaction) &&
      permEntry.interaction.intent === INTERACTION_INTENT.HUMAN_QUESTION &&
      permEntry.interaction.capabilities.answerQuestions
    ) {
      if (typeof client.requestElicitation !== "function") return;
      request = client.requestElicitation(payload, {
        ...(controller ? { signal: controller.signal } : {}),
        onDelivered: dispatchState.onRemoteCardDelivered,
      });
    } else {
      const clientPayload = {
        ...payload,
        canOfferSessionTrust:
          typeof ctx.canOfferRemoteSessionTrust === "function" &&
          ctx.canOfferRemoteSessionTrust(permEntry, { name, client }) === true,
      };
      request = client.requestApproval(clientPayload, {
        ...(controller ? { signal: controller.signal } : {}),
        onDelivered: dispatchState.onRemoteCardDelivered,
      });
    }
    dispatchState.remoteRequests.push({
      name,
      client,
      controller,
      signal: controller ? controller.signal : null,
    });
    permEntry.remoteApprovalRequests = dispatchState.remoteRequests;
    dispatchState.started = true;
  } catch (err) {
    permLog(
      `${name} remote approval failed: ${compactRemoteApprovalText(err && err.message ? err.message : err, 200)}`
    );
    return;
  }
  Promise.resolve(request)
    .then((decision) => {
      if (!isRemoteApprovalDecision(decision)) {
        if (decision)
          permLog(
            `${name} remote approval ignored decision=${compactRemoteApprovalText(decision, 40)}`
          );
        dispatchState.settledWithoutDecision += 1;
        dispatchState.maybeFallBackRemoteOnlyEntry();
        return;
      }
      // A decision can pass the shape check above yet still be unusable
      // (e.g. "suggestion:9" for an entry with no such suggestion). That is
      // just as settled-without-a-decision as an invalid payload.
      if (
        handleRemoteApprovalDecision(permEntry, decision, name, client, () => {
          dispatchState.settledWithoutDecision += 1;
          dispatchState.maybeFallBackRemoteOnlyEntry();
        }) === false
      ) {
        dispatchState.settledWithoutDecision += 1;
        dispatchState.maybeFallBackRemoteOnlyEntry();
      }
    })
    .catch((err) => {
      permLog(
        `${name} remote approval failed: ${compactRemoteApprovalText(err && err.message ? err.message : err, 200)}`
      );
      dispatchState.settledWithoutDecision += 1;
      dispatchState.maybeFallBackRemoteOnlyEntry();
    })
    .finally(() => {
      if (!controller || !Array.isArray(permEntry.remoteApprovalAbortControllers)) return;
      const idx = permEntry.remoteApprovalAbortControllers.indexOf(controller);
      if (idx !== -1) permEntry.remoteApprovalAbortControllers.splice(idx, 1);
    });
}

function runMaybeStartRemoteApproval(state, permEntry, handleRemoteApprovalDecision) {
  const { ctx, pendingPermissions, permLog, resolutionOptions } = state;
  const {
    isRemoteApprovalActionable,
    getRemoteApprovalClients,
    buildRemoteElicitationPayload,
    buildRemoteApprovalPayload,
    announceSlackPermission,
  } = state.remote;
  const { resolvePermissionEntry } = state.decisionResolver;

  if (!isRemoteApprovalActionable(permEntry)) return false;
  if (pendingPermissions.indexOf(permEntry) === -1) return false;
  const clients = getRemoteApprovalClients();
  if (!clients.length) return false;

  const payload =
    isValidInteraction(permEntry.interaction) &&
    permEntry.interaction.intent === INTERACTION_INTENT.HUMAN_QUESTION
      ? buildRemoteElicitationPayload(permEntry)
      : buildRemoteApprovalPayload(permEntry);
  if (!payload) return false;

  // Remote-only entries (bubble === null, from tryRemoteOnlyApproval when the
  // desktop bubble is disabled) have no other UI waiting on the decision — if
  // every remote client settles without ever producing one (send failure,
  // invalid payload, client disconnect), the entry would otherwise sit in
  // pendingPermissions holding the HTTP connection open until the hook's own
  // timeout. Track settlements and fall back once none are left. The fallback
  // is "no-decision" (drop the socket → the agent re-prompts in its own UI),
  // NOT an explicit deny: nobody actually said no — answering deny here would
  // decide on the user's behalf over a transient Telegram/Feishu failure.
  const dispatchState = {
    controllers: [],
    remoteRequests: [],
    started: false,
    settledWithoutDecision: 0,
    onRemoteCardDelivered() {
      // Starting requestApproval/requestElicitation only means the client began
      // an async send. Slack may announce a remote-only request only after the
      // client confirms that its actionable card obtained a message id. Re-check
      // relevance here because the request may have resolved or DND may have
      // been enabled while the send was in flight.
      if (permEntry.remoteOnly !== true) return;
      if (ctx.doNotDisturb) return;
      if (!pendingPermissions.includes(permEntry)) return;
      announceSlackPermission(permEntry);
    },
    maybeFallBackRemoteOnlyEntry() {
      if (!permEntry.remoteOnly) return;
      if (dispatchState.settledWithoutDecision < dispatchState.remoteRequests.length) return;
      if (pendingPermissions.indexOf(permEntry) === -1) return;
      permLog(
        `remote-only approval: all remote requests settled without a decision, falling back (tool=${permEntry.toolName} session=${permEntry.sessionId})`
      );
      resolvePermissionEntry(
        permEntry,
        "no-decision",
        "Remote approval unavailable; no client returned a decision",
        resolutionOptions("cancelled", false)
      );
    },
  };

  for (const clientEntry of clients) {
    dispatchRemoteApprovalClient(
      state,
      permEntry,
      clientEntry,
      payload,
      dispatchState,
      handleRemoteApprovalDecision
    );
  }
  if (!dispatchState.started) return false;
  permEntry.remoteApprovalRequests = dispatchState.remoteRequests;
  if (dispatchState.controllers.length) {
    permEntry.remoteApprovalAbortControllers = dispatchState.controllers;
    permEntry.remoteApprovalAbortController = dispatchState.controllers[0];
  }
  return dispatchState.started;
}

function handleRemoteSessionTrustDecision(
  state,
  permEntry,
  decision,
  sourceName,
  sourceClient,
  discardUnusedSessionTrustHandle,
  onSessionTrustSettledWithoutDecision
) {
  const { ctx, pendingPermissions, permLog } = state;
  const { compactRemoteApprovalText } = state.remote;
  let reportedUnresolved = false;
  const reportUnresolved = () => {
    if (reportedUnresolved || pendingPermissions.indexOf(permEntry) === -1) return;
    reportedUnresolved = true;
    if (typeof onSessionTrustSettledWithoutDecision === "function") {
      onSessionTrustSettledWithoutDecision();
    }
  };
  Promise.resolve(
    ctx.requestRemoteSessionTrust(permEntry, {
      clientName: sourceName,
      client: sourceClient,
      cardHandle: decision.cardHandle,
    })
  )
    .then((result) => {
      const status = result && result.status;
      if (status !== "applied" && status !== "equivalent") {
        discardUnusedSessionTrustHandle("session-trust-unavailable");
        reportUnresolved();
      }
    })
    .catch((err) => {
      permLog(
        `${sourceName || "remote"} session trust failed: ${compactRemoteApprovalText(err && err.message ? err.message : err, 200)}`
      );
      discardUnusedSessionTrustHandle("session-trust-failed");
      reportUnresolved();
    });
  return true;
}

function handleRemoteTerminalDecision(state, permEntry, source, sourceName) {
  const { ctx, resolutionOptions, buildPermissionFocusEntry, dismissPermissionForTerminal } = state;
  const { setRemoteResolutionOutcome } = state.remote;
  const { resolvePermissionEntry } = state.decisionResolver;
  setRemoteResolutionOutcome(
    permEntry,
    {
      decision: "terminal",
      actionLabel: "前往终端",
      source,
    },
    sourceName
  );
  if (
    isValidInteraction(permEntry.interaction) &&
    permEntry.interaction.intent === INTERACTION_INTENT.HUMAN_QUESTION
  ) {
    if (permEntry.isHermes || permEntry.isDsh) {
      // Hermes treats an explicit deny as "clarification cancelled"; only a
      // no-decision (204) falls back to its native terminal prompt, which is
      // what "go to terminal" means here.
      resolvePermissionEntry(
        permEntry,
        "no-decision",
        "Go to terminal from remote approval",
        resolutionOptions("handed_to_terminal", false)
      );
      ctx.focusTerminalForSession(permEntry.sessionId, {
        fallbackEntry: buildPermissionFocusEntry(permEntry),
      });
      return true;
    }
    resolvePermissionEntry(
      permEntry,
      "deny",
      "User answered in terminal",
      resolutionOptions("handed_to_terminal", false)
    );
    return true;
  }
  if (
    permEntry.isCodex ||
    permEntry.isQwenCode ||
    permEntry.isAntigravity ||
    permEntry.isZcode ||
    permEntry.isDsh
  ) {
    resolvePermissionEntry(
      permEntry,
      "no-decision",
      "Go to terminal from remote approval",
      resolutionOptions("handed_to_terminal", false)
    );
    ctx.focusTerminalForSession(permEntry.sessionId, {
      fallbackEntry: buildPermissionFocusEntry(permEntry),
    });
  } else {
    dismissPermissionForTerminal(permEntry);
  }
  return true;
}

function handleRemoteElicitationDecision(state, permEntry, decision, source, sourceName) {
  const { permLog, resolutionOptions } = state;
  const { validateAndRemapIndexedElicitationAnswers, buildElicitationUpdatedInput } = state.wire;
  const { setRemoteResolutionOutcome } = state.remote;
  const { resolvePermissionEntry } = state.decisionResolver;
  const wireInput = permEntry.elicitationWireInput || permEntry.toolInput;
  const validatedAnswers = validateAndRemapIndexedElicitationAnswers(wireInput, decision.answers);
  if (!validatedAnswers.ok) {
    permLog(
      `${sourceName || "remote"} remote approval ignored incomplete elicitation: ${validatedAnswers.reason}`
    );
    return false;
  }
  permEntry.resolvedUpdatedInput = buildElicitationUpdatedInput(
    wireInput,
    validatedAnswers.answers
  );
  setRemoteResolutionOutcome(
    permEntry,
    {
      decision: "elicitation-submit",
      actionLabel: "提交输入",
      source,
    },
    sourceName
  );
  resolvePermissionEntry(permEntry, "allow", undefined, resolutionOptions("resolved", true));
  return true;
}

function handleRemoteSuggestionDecision(state, permEntry, decision, source, sourceName) {
  const { permLog, resolutionOptions } = state;
  const { applyRemotePermissionSuggestion, compactRemoteApprovalText, setRemoteResolutionOutcome } =
    state.remote;
  const { resolvePermissionEntry } = state.decisionResolver;
  const label = applyRemotePermissionSuggestion(permEntry, decision);
  if (!label) {
    permLog(
      `${sourceName || "remote"} remote approval ignored invalid suggestion decision=${compactRemoteApprovalText(decision, 40)}`
    );
    return false;
  }
  setRemoteResolutionOutcome(
    permEntry,
    {
      decision,
      actionLabel: label,
      source,
    },
    sourceName
  );
  resolvePermissionEntry(permEntry, "allow", undefined, resolutionOptions("resolved", true));
  return true;
}

// Returns false only when the decision passed isRemoteApprovalDecision but
// could not actually be applied (an invalid suggestion index) and the entry is
// still pending — the caller counts that as "settled without a decision" so a
// remote-only entry can still fall back instead of hanging until the hook's
// timeout. Every consumed/already-resolved path returns true.
function runHandleRemoteApprovalDecision(
  state,
  permEntry,
  decision,
  sourceName,
  sourceClient,
  onSessionTrustSettledWithoutDecision
) {
  const { ctx, pendingPermissions, resolutionOptions } = state;
  const {
    remoteDecisionSource,
    normalizeRemoteApprovalDecision,
    setRemoteResolutionOutcome,
    remoteApprovalDecisionLabel,
  } = state.remote;
  const { resolvePermissionEntry } = state.decisionResolver;

  const isSessionTrustDecision = !!(
    decision &&
    typeof decision === "object" &&
    decision.action === "session-trust"
  );
  const discardUnusedSessionTrustHandle = (reason) => {
    if (
      !isSessionTrustDecision ||
      !sourceClient ||
      typeof sourceClient.discardSessionTrustCardHandle !== "function"
    ) {
      return false;
    }
    try {
      return sourceClient.discardSessionTrustCardHandle(decision.cardHandle, { reason }) === true;
    } catch {
      return false;
    }
  };
  if (pendingPermissions.indexOf(permEntry) === -1) {
    discardUnusedSessionTrustHandle("permission-resolved");
    return true;
  }
  const source = remoteDecisionSource(sourceName);
  if (isSessionTrustDecision && typeof ctx.requestRemoteSessionTrust === "function") {
    return handleRemoteSessionTrustDecision(
      state,
      permEntry,
      decision,
      sourceName,
      sourceClient,
      discardUnusedSessionTrustHandle,
      onSessionTrustSettledWithoutDecision
    );
  }
  if (isSessionTrustDecision) discardUnusedSessionTrustHandle("session-trust-unavailable");
  const normalizedLegacy = normalizeRemoteApprovalDecision(decision);
  if (normalizedLegacy) {
    decision =
      normalizedLegacy.action === "suggestion"
        ? `suggestion:${normalizedLegacy.index}`
        : normalizedLegacy.action;
  }
  if (decision === "terminal") {
    return handleRemoteTerminalDecision(state, permEntry, source, sourceName);
  }
  if (
    isValidInteraction(permEntry.interaction) &&
    permEntry.interaction.intent === INTERACTION_INTENT.HUMAN_QUESTION &&
    permEntry.interaction.capabilities.answerQuestions &&
    decision &&
    typeof decision === "object" &&
    decision.type === "elicitation-submit"
  ) {
    return handleRemoteElicitationDecision(state, permEntry, decision, source, sourceName);
  }
  if (typeof decision === "string" && decision.startsWith("suggestion:")) {
    return handleRemoteSuggestionDecision(state, permEntry, decision, source, sourceName);
  }
  setRemoteResolutionOutcome(
    permEntry,
    {
      decision,
      actionLabel: remoteApprovalDecisionLabel(decision),
      source,
    },
    sourceName
  );
  resolvePermissionEntry(permEntry, decision, undefined, resolutionOptions("resolved", true));
  return true;
}

function createRemoteApprovalCoordinator(state) {
  function handleRemoteApprovalDecision(
    permEntry,
    decision,
    sourceName,
    sourceClient,
    onSessionTrustSettledWithoutDecision
  ) {
    return runHandleRemoteApprovalDecision(
      state,
      permEntry,
      decision,
      sourceName,
      sourceClient,
      onSessionTrustSettledWithoutDecision
    );
  }
  function maybeStartRemoteApproval(permEntry) {
    return runMaybeStartRemoteApproval(state, permEntry, handleRemoteApprovalDecision);
  }
  return {
    maybeStartRemoteApproval,
    handleRemoteApprovalDecision,
  };
}

module.exports = {
  createRemoteApprovalCoordinator,
};
