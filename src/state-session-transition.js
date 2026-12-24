"use strict";

const { isTerminalWaitSession } = require("./approval-reminder-session");
const { mergeCodexClientEphemeral } = require("./codex-session-persistence");
const { normalizePlanProgress } = require("../hooks/codex-plan-progress");
const { getStatePriority } = require("./state-priority");
const { pushRecentEvent } = require("./state-session-events");
const {
  isDoneEvent,
  shouldHideActiveCodexEphemeral,
  AWAITING_ACTIVITY_AGENTS,
} = require("./state-session-snapshot");
const { normalizeOpencodeAttachUrl } = require("./opencode-attach-target");
const { normalizeTranscriptPath } = require("./transcript-path");
const {
  classifyPermissionInteraction,
  INTERACTION_INTENT,
} = require("./permission-automation-policy");
const { normalizeCodexTurnId } = require("./codex-turn-id");
const {
  cloneSubagentTracker,
  hasConfirmedSubagents,
  hasSubagentHoldEvidence,
  normalizeChildId,
} = require("./subagent-lifecycle");
const {
  handlePreservedClaudePhase,
  resolveClaudeStopGate,
  shouldDropQwenSelfSubmit,
  updateSubagentTrackerForEvent,
  reconcileKimiPermissionHolds,
} = require("./state-session-guards");

function buildCodexPermissionSessionRecord(
  kernel,
  sessionId,
  event,
  opts,
  existing,
  normalizedSessionAutomationIdentity,
  isPassiveUserInput
) {
  const {
    mergeSessionProcessMetadata,
    mergeOrcaPaneKey,
    mergeHerdrPane,
    resolveIncomingAgentId,
    normalizeLocalCodexProfileFields,
    normalizeGhosttyTerminalId,
    resolveIncomingSessionTitle,
    resolveContextUsageUpdate,
    resolvePidReachable,
  } = kernel;
  const {
    sourcePid = null,
    wtHwnd = null,
    cwd = null,
    editor = null,
    pidChain = null,
    tmuxSocket = null,
    tmuxClient = null,
    orcaPaneKey = null,
    herdrPaneId = null,
    herdrSocket = null,
    agentPid = null,
    agentId = null,
    profileId = "local",
    rawSessionId = null,
    host = null,
    wslDistro = null,
    claudeConfigDir = null,
    headless = false,
    platform = null,
    model = null,
    provider = null,
    codexOriginator = null,
    codexSource = null,
    codexProfileId = null,
    codexProfileLabel = null,
    ghosttyTerminalId = null,
    sessionTitle = null,
    sessionTitleFromPrompt = false,
    contextUsage = null,
    contextUsageOrigin = null,
    agentIdDefaulted = false,
    muteNotificationSound = false,
    transientPermissionEvent = false,
    replaceProcessMetadata = false,
  } = opts;

  const processMetadata = mergeSessionProcessMetadata(
    existing,
    { sourcePid, wtHwnd, editor, pidChain, agentPid },
    { replace: replaceProcessMetadata === true }
  );
  const srcAgentId = resolveIncomingAgentId(existing, agentId, agentIdDefaulted);
  const srcHost = host || (existing && existing.host) || null;
  const srcWslDistro = wslDistro || (existing && existing.wslDistro) || null;
  const srcOrcaPaneKey =
    processMetadata.identityChanged && !orcaPaneKey
      ? null
      : mergeOrcaPaneKey(orcaPaneKey, existing, event, { sourcePid, wtHwnd });
  const srcHerdr = mergeHerdrPane(
    herdrPaneId,
    herdrSocket,
    existing,
    event,
    { sourcePid, wtHwnd },
    processMetadata.identityChanged
  );
  const srcCodexProfile = normalizeLocalCodexProfileFields(
    {
      agentId: srcAgentId,
      profileId: (existing && existing.profileId) || profileId,
      host: srcHost,
      wslDistro: srcWslDistro,
      codexProfileId,
      codexProfileLabel,
    },
    existing
  );
  const titleInfo = resolveIncomingSessionTitle(
    existing,
    srcAgentId,
    sessionTitle,
    sessionTitleFromPrompt
  );
  const permissionContext = resolveContextUsageUpdate(existing, contextUsage, contextUsageOrigin);
  const storedState = existing && existing.state ? existing.state : "idle";
  const recentEvents =
    transientPermissionEvent === true
      ? Array.isArray(existing && existing.recentEvents)
        ? existing.recentEvents.slice()
        : []
      : pushRecentEvent(existing, storedState, event);

  return {
    ...(isPassiveUserInput ? existing : null),
    state: storedState,
    updatedAt: isPassiveUserInput && existing ? existing.updatedAt : Date.now(),
    displayHint: existing ? existing.displayHint : null,
    sourcePid: processMetadata.sourcePid,
    wtHwnd: processMetadata.wtHwnd,
    cwd: cwd || (existing && existing.cwd) || "",
    editor: processMetadata.editor,
    pidChain: processMetadata.pidChain,
    tmuxSocket: tmuxSocket || (existing && existing.tmuxSocket) || null,
    tmuxClient: tmuxClient || (existing && existing.tmuxClient) || null,
    orcaPaneKey: srcOrcaPaneKey,
    herdrPaneId: srcHerdr.herdrPaneId,
    herdrSocket: srcHerdr.herdrSocket,
    agentPid: processMetadata.agentPid,
    agentId: srcAgentId,
    profileId: (existing && existing.profileId) || profileId || "local",
    rawSessionId: (existing && existing.rawSessionId) || rawSessionId || sessionId,
    sessionAutomationIdentity:
      normalizedSessionAutomationIdentity ||
      (existing && existing.sessionAutomationIdentity) ||
      null,
    host: srcHost,
    wslDistro: srcWslDistro,
    claudeConfigDir: claudeConfigDir || (existing && existing.claudeConfigDir) || null,
    headless: headless || (existing && existing.headless) || false,
    platform: platform || (existing && existing.platform) || null,
    model: model || (existing && existing.model) || null,
    provider: provider || (existing && existing.provider) || null,
    codexOriginator: codexOriginator || (existing && existing.codexOriginator) || null,
    codexSource: codexSource || (existing && existing.codexSource) || null,
    ...srcCodexProfile,
    codexClientEphemeral: mergeCodexClientEphemeral(existing, opts),
    codebuddyClient:
      existing && typeof existing.codebuddyClient === "string" ? existing.codebuddyClient : null,
    ghosttyTerminalId:
      normalizeGhosttyTerminalId(ghosttyTerminalId) ||
      (existing && existing.ghosttyTerminalId) ||
      null,
    sessionTitle: titleInfo.title,
    sessionTitleFromPrompt: titleInfo.fromPrompt,
    contextUsage: permissionContext.contextUsage,
    contextUsageOrigin: permissionContext.contextUsageOrigin,
    planProgress:
      srcAgentId === "codex" && existing && existing.agentId === "codex"
        ? existing.planProgress || null
        : null,
    planProgressSource:
      srcAgentId === "codex" && existing && existing.agentId === "codex"
        ? existing.planProgressSource || null
        : null,
    recentEvents,
    pidReachable: resolvePidReachable(
      replaceProcessMetadata === true ? null : existing,
      processMetadata.agentPid,
      processMetadata.sourcePid
    ),
    resumeState: (existing && existing.resumeState) || null,
    muteNotificationSound: muteNotificationSound === true,
    subagentTracker: cloneSubagentTracker(existing),
    claudeBackgroundSubagentHoldAt:
      existing &&
      Number.isFinite(existing.claudeBackgroundSubagentHoldAt) &&
      existing.claudeBackgroundSubagentHoldAt > 0
        ? existing.claudeBackgroundSubagentHoldAt
        : null,
  };
}

function persistCodexPermissionFocus(
  kernel,
  sessionId,
  event,
  opts,
  normalizedSessionAutomationIdentity,
  isPassiveUserInput
) {
  const existing = kernel.sessions.get(sessionId);
  kernel.evictOldestSessionIfNeeded(sessionId);
  const record = buildCodexPermissionSessionRecord(
    kernel,
    sessionId,
    event,
    opts,
    existing,
    normalizedSessionAutomationIdentity,
    isPassiveUserInput
  );
  kernel.sessions.set(sessionId, record);
}

function handleTransientAttentionRequest(kernel, sessionId, event, opts, context) {
  const { ctx, setState, emitSessionSnapshot } = kernel;
  const { cancelCodexExitProbe } = kernel.codexLifecycle;
  const {
    openKimiPermissionGate,
    buildKimiGateDetail,
    kimiPermissionGateLedgers,
    startKimiPermissionPoll,
  } = kernel.kimiPermissions;
  const { sessionForPerm, permAgentId, normalizedSessionAutomationIdentity, recapOccurredAt } =
    context;
  const {
    sourcePid = null,
    wtHwnd = null,
    cwd = null,
    pidChain = null,
    tmuxSocket = null,
    tmuxClient = null,
    orcaPaneKey = null,
    herdrPaneId = null,
    agentPid = null,
    profileId = "local",
    rawSessionId = null,
    host = null,
    wslDistro = null,
    platform = null,
    model = null,
    provider = null,
    codexOriginator = null,
    codexSource = null,
    codexProfileId = null,
    ghosttyTerminalId = null,
    toolName = null,
    permissionAction = null,
    permissionCommand = null,
    permissionToolInput = null,
    permissionGateOpen = false,
    permissionGateId = null,
    hookSource = null,
    muteNotificationSound = false,
    transientPermissionEvent = false,
    subagentId = null,
    subagentType = null,
    sessionStartSource = null,
    recapBoundary = null,
    recapIsSubagent = false,
    recapDedupeId = null,
    toolUseId = null,
    recapSuppressed = false,
    replaceProcessMetadata = false,
  } = opts;

  const isPassiveUserInput =
    permAgentId === "codex" &&
    event === "CodexUserInputRequest" &&
    transientPermissionEvent === true;
  if (permAgentId === "codex" && !isPassiveUserInput) cancelCodexExitProbe(sessionId, event);
  const shouldStorePermissionAutomationIdentity = !!(
    normalizedSessionAutomationIdentity &&
    sessionForPerm &&
    permAgentId &&
    sessionForPerm.agentId === permAgentId
  );
  if (shouldStorePermissionAutomationIdentity) {
    sessionForPerm.sessionAutomationIdentity = normalizedSessionAutomationIdentity;
  }
  const clearedAwaitingActivity = !!(
    AWAITING_ACTIVITY_AGENTS.has(permAgentId) &&
    sessionForPerm &&
    sessionForPerm.agentId === permAgentId &&
    sessionForPerm.awaitingActivity === true
  );
  if (clearedAwaitingActivity) sessionForPerm.awaitingActivity = false;

  const recapPendingInput = {
    occurredAt: recapOccurredAt,
    sessionId,
    rawSessionId: (sessionForPerm && sessionForPerm.rawSessionId) || rawSessionId || sessionId,
    agentId: permAgentId,
    profileId: (sessionForPerm && sessionForPerm.profileId) || profileId || "local",
    codexProfileId: (sessionForPerm && sessionForPerm.codexProfileId) || codexProfileId || null,
    host: host || (sessionForPerm && sessionForPerm.host) || null,
    wslDistro: wslDistro || (sessionForPerm && sessionForPerm.wslDistro) || null,
    event,
    sessionStartSource,
    recapBoundary,
    recapIsSubagent,
    recapDedupeId,
    toolUseId,
    hookSource,
    recapSuppressed,
    subagentId,
    subagentType,
    completionCandidate: false,
  };

  if (
    event === "PermissionRequest" &&
    permAgentId === "kimi-cli" &&
    typeof ctx.isAgentPermissionsEnabled === "function" &&
    !ctx.isAgentPermissionsEnabled("kimi-cli")
  )
    return { recapPendingInput };

  const hasCodexPermissionMetadata = !!(
    sourcePid ||
    wtHwnd ||
    agentPid ||
    (pidChain && pidChain.length) ||
    cwd ||
    host ||
    wslDistro ||
    model ||
    provider ||
    codexOriginator ||
    codexSource ||
    Object.hasOwn(opts, "codexClientEphemeral") ||
    platform ||
    ghosttyTerminalId ||
    tmuxSocket ||
    tmuxClient ||
    orcaPaneKey ||
    herdrPaneId
  );
  const shouldPersistCodexPermissionFocus =
    permAgentId === "codex" &&
    (hasCodexPermissionMetadata || (replaceProcessMetadata === true && !!sessionForPerm));
  if (shouldPersistCodexPermissionFocus) {
    persistCodexPermissionFocus(
      kernel,
      sessionId,
      event,
      opts,
      normalizedSessionAutomationIdentity,
      isPassiveUserInput
    );
  }
  setState("notification", undefined, {
    muteNotificationSound: muteNotificationSound === true,
    notificationCue: true,
  });
  if (event === "PermissionRequest" && permAgentId === "kimi-cli") {
    if (permissionGateOpen === true) {
      openKimiPermissionGate(
        sessionId,
        permissionGateId,
        buildKimiGateDetail(toolName, permissionAction, permissionCommand, permissionToolInput)
      );
      const gates = kimiPermissionGateLedgers.get(sessionId);
      const headDetail =
        gates && gates.length
          ? gates[0].detail
          : buildKimiGateDetail(toolName, permissionAction, permissionCommand, permissionToolInput);
      startKimiPermissionPoll(sessionId, headDetail);
    } else {
      startKimiPermissionPoll(sessionId, {
        toolName,
        permissionAction,
        permissionCommand,
        permissionToolInput,
      });
    }
  }
  if (
    shouldStorePermissionAutomationIdentity ||
    (shouldPersistCodexPermissionFocus && normalizedSessionAutomationIdentity) ||
    clearedAwaitingActivity
  ) {
    emitSessionSnapshot();
  }
  return { recapPendingInput };
}

function resolveCodexPlanOwnership(kernel, sessionId, event, srcAgentId, existing, opts) {
  const { codexSessionTurnIds } = kernel.codexLifecycle;
  const {
    planProgress = undefined,
    planProgressTurnId = undefined,
    planProgressSource = null,
    turnId = null,
  } = opts;
  const normalizedPlanProgress =
    planProgress === undefined ? undefined : normalizePlanProgress(planProgress);
  const startsNewCodexTurn =
    srcAgentId === "codex" && (event === "UserPromptSubmit" || event === "event_msg:task_started");
  const normalizedCodexTurnId = srcAgentId === "codex" ? normalizeCodexTurnId(turnId) : null;
  const srcCodexTurnId =
    srcAgentId !== "codex"
      ? null
      : startsNewCodexTurn
        ? normalizedCodexTurnId
        : codexSessionTurnIds.get(sessionId) || normalizedCodexTurnId;
  const normalizedPlanProgressTurnId =
    planProgressTurnId === undefined
      ? normalizedCodexTurnId
      : normalizeCodexTurnId(planProgressTurnId);
  const planProgressTurnMatches =
    !!normalizedPlanProgressTurnId && normalizedPlanProgressTurnId === srcCodexTurnId;
  const incomingPlanSource = planProgressSource === "codex-official" ? "codex-official" : "jsonl";
  const acceptPlanProgress =
    normalizedPlanProgress !== undefined &&
    planProgressTurnMatches &&
    (incomingPlanSource === "codex-official" ||
      !existing ||
      existing.planProgressSource !== "codex-official");
  const srcPlanProgressSource =
    srcAgentId !== "codex" || startsNewCodexTurn
      ? null
      : acceptPlanProgress
        ? incomingPlanSource
        : (existing && existing.planProgressSource) || null;
  const srcPlanProgress =
    srcAgentId !== "codex"
      ? null
      : startsNewCodexTurn
        ? null
        : normalizedPlanProgress === undefined
          ? (existing && existing.planProgress) || null
          : acceptPlanProgress
            ? normalizedPlanProgress
            : (existing && existing.planProgress) || null;

  if (srcAgentId === "codex" && srcCodexTurnId) {
    codexSessionTurnIds.set(sessionId, srcCodexTurnId);
  } else if (srcAgentId !== "codex" || startsNewCodexTurn) {
    codexSessionTurnIds.delete(sessionId);
  }
  return { srcPlanProgress, srcPlanProgressSource };
}

function resolveIncomingSessionFields(
  kernel,
  sessionId,
  event,
  opts,
  existing,
  normalizedSessionAutomationIdentity
) {
  const {
    mergeSessionProcessMetadata,
    mergeOrcaPaneKey,
    mergeHerdrPane,
    resolveIncomingAgentId,
    normalizeLocalCodexProfileFields,
    normalizeGhosttyTerminalId,
    resolveIncomingSessionTitle,
    normalizeContextUsage,
    normalizeContextUsageOrigin,
    resolveContextUsageUpdate,
    normalizeAssistantOutput,
    normalizeToolName,
  } = kernel;
  const {
    sourcePid = null,
    wtHwnd = null,
    cwd = null,
    editor = null,
    pidChain = null,
    tmuxSocket = null,
    tmuxClient = null,
    orcaPaneKey = null,
    herdrPaneId = null,
    herdrSocket = null,
    agentPid = null,
    agentId = null,
    profileId = "local",
    host = null,
    wslDistro = null,
    claudeConfigDir = null,
    claudeEntrypoint = null,
    headless = false,
    platform = null,
    model = null,
    provider = null,
    codexOriginator = null,
    codexSource = null,
    codexProfileId = null,
    codexProfileLabel = null,
    dshCarrier = null,
    codebuddyClient = null,
    ghosttyTerminalId = null,
    sessionTitle = null,
    sessionTitleFromPrompt = false,
    contextUsage = null,
    contextUsageOrigin = null,
    assistantLastOutput = null,
    assistantLastOutputTruncated = false,
    toolName = null,
    transcriptPath = null,
    agentIdDefaulted = false,
    replaceProcessMetadata = false,
  } = opts;

  const processMetadata = mergeSessionProcessMetadata(
    existing,
    { sourcePid, wtHwnd, editor, pidChain, agentPid },
    { replace: replaceProcessMetadata === true }
  );
  const srcAgentId = resolveIncomingAgentId(existing, agentId, agentIdDefaulted);
  const srcHost = host || (existing && existing.host) || null;
  const srcWslDistro = wslDistro || (existing && existing.wslDistro) || null;
  const srcHeadless = headless || (existing && existing.headless) || false;
  const srcCodexProfile = normalizeLocalCodexProfileFields(
    {
      agentId: srcAgentId,
      profileId: (existing && existing.profileId) || profileId,
      host: srcHost,
      wslDistro: srcWslDistro,
      codexProfileId,
      codexProfileLabel,
    },
    existing
  );
  const titleInfo = resolveIncomingSessionTitle(
    existing,
    srcAgentId,
    sessionTitle,
    sessionTitleFromPrompt
  );
  const normalizedIncomingContextUsage = normalizeContextUsage(contextUsage);
  const effectiveContextUsageOrigin =
    normalizeContextUsageOrigin(contextUsageOrigin) ||
    (srcAgentId === "claude-code" &&
    normalizedIncomingContextUsage &&
    normalizedIncomingContextUsage.source === "claude"
      ? "claude-transcript"
      : null);
  const resolvedContextUsage = resolveContextUsageUpdate(
    existing,
    normalizedIncomingContextUsage,
    effectiveContextUsageOrigin
  );
  const incomingAssistantLastOutput = normalizeAssistantOutput(assistantLastOutput);
  const incomingToolName = normalizeToolName(toolName);

  return {
    srcPid: processMetadata.sourcePid,
    srcWtHwnd: processMetadata.wtHwnd,
    srcCwd: cwd || (existing && existing.cwd) || "",
    srcEditor: processMetadata.editor,
    srcPidChain: processMetadata.pidChain,
    srcTmuxSocket: tmuxSocket || (existing && existing.tmuxSocket) || null,
    srcTmuxClient: tmuxClient || (existing && existing.tmuxClient) || null,
    srcOrcaPaneKey:
      processMetadata.identityChanged && !orcaPaneKey
        ? null
        : mergeOrcaPaneKey(orcaPaneKey, existing, event, { sourcePid, wtHwnd }),
    srcHerdr: mergeHerdrPane(
      herdrPaneId,
      herdrSocket,
      existing,
      event,
      { sourcePid, wtHwnd },
      processMetadata.identityChanged
    ),
    srcAgentPid: processMetadata.agentPid,
    srcAgentId,
    srcSessionAutomationIdentity:
      normalizedSessionAutomationIdentity ||
      (existing && existing.sessionAutomationIdentity) ||
      null,
    srcHost,
    srcWslDistro,
    srcClaudeConfigDir: claudeConfigDir || (existing && existing.claudeConfigDir) || null,
    srcClaudeEntrypoint: claudeEntrypoint || (existing && existing.claudeEntrypoint) || null,
    srcHeadless,
    srcPlatform: platform || (existing && existing.platform) || null,
    srcModel: model || (existing && existing.model) || null,
    srcProvider: provider || (existing && existing.provider) || null,
    srcCodexOriginator: codexOriginator || (existing && existing.codexOriginator) || null,
    srcCodexSource: codexSource || (existing && existing.codexSource) || null,
    srcCodexProfile,
    srcDshCarrier: dshCarrier || null,
    srcCodebuddyClient:
      (typeof codebuddyClient === "string" && codebuddyClient.trim()) ||
      (existing && typeof existing.codebuddyClient === "string" ? existing.codebuddyClient : null),
    srcGhosttyTerminalId:
      normalizeGhosttyTerminalId(ghosttyTerminalId) ||
      (existing && existing.ghosttyTerminalId) ||
      null,
    srcSessionTitle: titleInfo.title,
    srcSessionTitleFromPrompt: titleInfo.fromPrompt,
    srcContextUsage: resolvedContextUsage.contextUsage,
    srcContextUsageOrigin: resolvedContextUsage.contextUsageOrigin,
    incomingAssistantLastOutput,
    srcAssistantLastOutput: incomingAssistantLastOutput,
    srcAssistantLastOutputTruncated: !!(
      incomingAssistantLastOutput && assistantLastOutputTruncated === true
    ),
    incomingToolName,
    srcToolName: incomingToolName || (existing && existing.lastToolName) || null,
    srcTranscriptPath:
      normalizeTranscriptPath(transcriptPath) || (existing && existing.transcriptPath) || null,
    srcResumeState:
      existing && existing.resumeState === "executing"
        ? "working"
        : (existing && existing.resumeState) || null,
  };
}

function handleSubagentStopTransition(
  kernel,
  sessionId,
  event,
  existing,
  base,
  subagentTracker,
  context
) {
  const {
    sessions,
    debugSession,
    cleanStaleSessions,
    resolveDisplayState,
    setState,
    getSvgOverride,
    pickDisplayHint,
    describeSession,
  } = kernel;
  const { updateCodexExitProbe } = kernel.codexLifecycle;
  const { deleteSessionWithCompletionCleanup } = kernel.completionGate;
  const { srcAgentId, displayHint, srcResumeState, typedSubagentHoldActive } = context;

  updateCodexExitProbe(sessionId, srcAgentId, event);
  if (!existing) {
    debugSession(`subagent-stop ignore sid=${sessionId} reason=no-session`);
    cleanStaleSessions();
    const displayState = resolveDisplayState();
    setState(displayState, getSvgOverride(displayState));
    return { clearRecap: true };
  }

  if (hasConfirmedSubagents(subagentTracker)) {
    const dh = pickDisplayHint("juggling", existing, displayHint);
    sessions.set(sessionId, {
      state: "juggling",
      updatedAt: Date.now(),
      displayHint: dh,
      ...base,
      resumeState: existing.resumeState || null,
    });
    debugSession(`subagent-stop hold ${describeSession(sessionId, sessions.get(sessionId))}`);
    cleanStaleSessions();
    const heldState = resolveDisplayState();
    setState(heldState, getSvgOverride(heldState));
    return { clearRecap: false };
  }

  if (existing.state === "juggling") {
    const resumeState = srcResumeState;
    if (resumeState) {
      const dh = pickDisplayHint(resumeState, existing, displayHint);
      sessions.set(sessionId, {
        state: resumeState,
        updatedAt: Date.now(),
        displayHint: dh,
        ...base,
        resumeState: null,
      });
      debugSession(`subagent-stop restore ${describeSession(sessionId, sessions.get(sessionId))}`);
    } else if (typedSubagentHoldActive) {
      sessions.set(sessionId, {
        state: "working",
        updatedAt: Date.now(),
        displayHint: pickDisplayHint("working", existing, displayHint),
        ...base,
        resumeState: null,
      });
      debugSession(
        `subagent-stop typed-hold ${describeSession(sessionId, sessions.get(sessionId))}`
      );
    } else {
      deleteSessionWithCompletionCleanup(sessionId, "subagent-stop-no-resume");
      debugSession(`subagent-stop delete sid=${sessionId} reason=no-resume`);
    }
  } else {
    const dh = pickDisplayHint(existing.state, existing, displayHint);
    sessions.set(sessionId, {
      state: existing.state,
      updatedAt: Date.now(),
      displayHint: dh,
      ...base,
      resumeState: null,
    });
    debugSession(`subagent-stop keep ${describeSession(sessionId, sessions.get(sessionId))}`);
  }

  cleanStaleSessions();
  const displayState = resolveDisplayState();
  setState(displayState, getSvgOverride(displayState));
  return { clearRecap: false };
}

function handleSessionEndTransition(kernel, sessionId, state, opts, fields) {
  const {
    ctx,
    sessions,
    codexSubagentPresentation,
    debugSession,
    describeSession,
    resolveDisplayState,
    setState,
    getSvgOverride,
    cleanStaleSessions,
  } = kernel;
  const { deferredCodexCompletionCues, playDeferredCodexCompletionCue, cancelCodexExitProbe } =
    kernel.codexLifecycle;
  const { deleteSessionWithCompletionCleanup } = kernel.completionGate;
  const { disposeKimiPermissionSession } = kernel.kimiPermissions;
  const { rawSessionId = null, subagentId = null, subagentType = null } = opts;
  const { srcAgentId, srcHeadless, srcCodexProfile } = fields;

  const endingSession = sessions.get(sessionId);
  const deferredCueSessions = [];
  if (srcAgentId === "codex" && srcHeadless) {
    const activeParents = [...deferredCodexCompletionCues].filter((id) =>
      codexSubagentPresentation.has(id)
    );
    codexSubagentPresentation.endChild(
      rawSessionId || endingSession?.rawSessionId || sessionId,
      srcCodexProfile.codexProfileId
    );
    for (const id of activeParents) {
      if (codexSubagentPresentation.has(id)) continue;
      deferredCodexCompletionCues.delete(id);
      deferredCueSessions.push(sessions.get(id));
    }
  }
  if (srcAgentId === "codex" && !srcHeadless && deferredCodexCompletionCues.has(sessionId)) {
    deferredCueSessions.push(endingSession);
  }
  deferredCodexCompletionCues.delete(sessionId);
  const endedDelegatedChildren =
    srcAgentId === "codex" && !srcHeadless ? codexSubagentPresentation.end(sessionId) : false;

  if (
    endingSession &&
    endingSession.agentId === "codex" &&
    (endingSession.profileId || "local") === "local" &&
    !endingSession.host &&
    !endingSession.wslDistro &&
    typeof ctx.hasReplyableCompletionMapping === "function" &&
    ctx.hasReplyableCompletionMapping(sessionId, endingSession) === true
  ) {
    debugSession(`session-end keep replyable ${describeSession(sessionId, endingSession)}`);
    if (endedDelegatedChildren) {
      const resolved = resolveDisplayState();
      setState(resolved, getSvgOverride(resolved));
    }
    deferredCueSessions.some(playDeferredCodexCompletionCue);
    return;
  }

  cancelCodexExitProbe(sessionId, "SessionEnd");
  if (!subagentId && !subagentType && typeof ctx.onSessionAutomationLifecycleEnd === "function") {
    ctx.onSessionAutomationLifecycleEnd({
      agentId: (endingSession && endingSession.agentId) || srcAgentId,
      sessionId,
      reason: "session-end",
    });
  }
  deleteSessionWithCompletionCleanup(sessionId, "session-end");
  debugSession(`session-end delete ${describeSession(sessionId, endingSession)}`);
  cleanStaleSessions();
  if (srcAgentId === "kimi-cli") disposeKimiPermissionSession(sessionId);
  if (!endingSession || !endingSession.headless) {
    if (state === "sweeping") {
      setState("sweeping");
      return;
    }
  }
  const displayState = resolveDisplayState();
  setState(displayState, getSvgOverride(displayState));
  deferredCueSessions.some(playDeferredCodexCompletionCue);
}

function storeActiveSessionState(
  kernel,
  sessionId,
  state,
  event,
  existing,
  base,
  subagentTracker,
  flags
) {
  const { sessions, themeConfig, pickDisplayHint, debugSession, describeSession } = kernel;
  const { SLEEP_SEQUENCE, ONESHOT_STATES } = themeConfig;
  const {
    displayHint,
    preservedState,
    srcResumeState,
    typedSubagentHoldActive,
    continuationDisplayHint,
    isSubagentStart,
    hadSubagentHoldBefore,
  } = flags;

  if (preservedState) {
    sessions.set(sessionId, {
      state: preservedState,
      updatedAt: Date.now(),
      displayHint: pickDisplayHint(preservedState, existing, displayHint),
      ...base,
      resumeState: srcResumeState,
    });
    return;
  }
  if (state === "attention" || state === "notification" || SLEEP_SEQUENCE.has(state)) {
    if (hasSubagentHoldEvidence(subagentTracker)) {
      sessions.set(sessionId, {
        state: "juggling",
        updatedAt: Date.now(),
        displayHint: pickDisplayHint("juggling", existing, displayHint),
        ...base,
        resumeState: (existing && existing.resumeState) || null,
      });
    } else if (typedSubagentHoldActive) {
      sessions.set(sessionId, {
        state: "working",
        updatedAt: Date.now(),
        displayHint: pickDisplayHint("working", existing, displayHint),
        ...base,
        resumeState: (existing && existing.resumeState) || null,
      });
    } else {
      sessions.set(sessionId, {
        state: "idle",
        updatedAt: Date.now(),
        displayHint: continuationDisplayHint,
        ...base,
        resumeState: null,
      });
    }
    return;
  }
  if (ONESHOT_STATES.has(state)) {
    if (hasSubagentHoldEvidence(subagentTracker)) {
      sessions.set(sessionId, {
        state: "juggling",
        updatedAt: Date.now(),
        displayHint: pickDisplayHint("juggling", existing, displayHint),
        ...base,
        resumeState: (existing && existing.resumeState) || null,
      });
    } else if (typedSubagentHoldActive) {
      sessions.set(sessionId, {
        state: "working",
        updatedAt: Date.now(),
        displayHint: pickDisplayHint("working", existing, displayHint),
        ...base,
        resumeState: (existing && existing.resumeState) || null,
      });
    } else if (existing) {
      Object.assign(existing, base);
      existing.state = "idle";
      existing.updatedAt = Date.now();
      existing.displayHint = continuationDisplayHint;
      existing.resumeState = null;
    } else {
      sessions.set(sessionId, {
        state: "idle",
        updatedAt: Date.now(),
        displayHint: null,
        ...base,
        resumeState: null,
      });
    }
    return;
  }
  if (isSubagentStart) {
    const dh = pickDisplayHint(state, existing, displayHint);
    const resumeState =
      !hadSubagentHoldBefore && existing && existing.state !== "juggling"
        ? existing.state === "executing"
          ? "working"
          : existing.state
        : srcResumeState;
    sessions.set(sessionId, {
      state,
      updatedAt: Date.now(),
      displayHint: dh,
      ...base,
      resumeState,
    });
    debugSession(`subagent-start store ${describeSession(sessionId, sessions.get(sessionId))}`);
  } else if (
    hasSubagentHoldEvidence(subagentTracker) &&
    (state === "working" ||
      state === "executing" ||
      state === "thinking" ||
      state === "idle" ||
      state === "juggling")
  ) {
    sessions.set(sessionId, {
      state: "juggling",
      updatedAt: Date.now(),
      displayHint: pickDisplayHint("juggling", existing, displayHint),
      ...base,
      resumeState: (existing && existing.resumeState) || null,
    });
    debugSession(
      `juggling-hold ${describeSession(sessionId, sessions.get(sessionId))} event=${event || "-"}`
    );
  } else if (typedSubagentHoldActive && state === "idle") {
    sessions.set(sessionId, {
      state: "working",
      updatedAt: Date.now(),
      displayHint: pickDisplayHint("working", existing, displayHint),
      ...base,
      resumeState: (existing && existing.resumeState) || null,
    });
  } else {
    const dh =
      state === "idle" ? continuationDisplayHint : pickDisplayHint(state, existing, displayHint);
    sessions.set(sessionId, {
      state,
      updatedAt: Date.now(),
      displayHint: dh,
      ...base,
      resumeState: null,
    });
  }
}

function dispatchSessionDisplayState(kernel, sessionId, state, event, context) {
  const {
    ctx,
    sessions,
    themeConfig,
    getPendingAttentionIds,
    resolveDisplayState,
    setState,
    getSvgOverride,
    codexSubagentPresentation,
    shouldMuteMiniPostCompletionNotification,
    isSettingsPreviewVisual,
    getCurrentState,
    getPetPresentationOptions,
    isPassivePetPresentation,
  } = kernel;
  const { deferredCodexCompletionCues } = kernel.codexLifecycle;
  const { hasConfirmedPermissionAnimationLock } = kernel.kimiPermissions;
  const { ONESHOT_STATES, STATE_PRIORITY } = themeConfig;
  const { srcAgentId, srcHeadless, completionVisual, suppressDuplicateCompletionVisual } = context;

  const fallbackDisplay = () => {
    const displayState = resolveDisplayState();
    setState(displayState, getSvgOverride(displayState));
  };

  if (ONESHOT_STATES.has(state)) {
    if (
      isTerminalWaitSession(sessions.get(sessionId)) &&
      state !== "notification" &&
      event !== "agentStop" &&
      getPendingAttentionIds().has(sessionId)
    ) {
      return fallbackDisplay();
    }
    if (
      srcAgentId === "codex" &&
      state === "attention" &&
      codexSubagentPresentation.has(sessionId)
    ) {
      if (!suppressDuplicateCompletionVisual) deferredCodexCompletionCues.add(sessionId);
      return fallbackDisplay();
    }
    if (srcAgentId === "codex" && srcHeadless && state === "sweeping") return fallbackDisplay();
    if (hasConfirmedPermissionAnimationLock() && state !== "notification") return;
    if (
      event === "Notification" &&
      state === "notification" &&
      shouldMuteMiniPostCompletionNotification(state, event, sessions.get(sessionId))
    ) {
      return fallbackDisplay();
    }
    if (
      event === "Notification" &&
      (state === "notification" || state === "attention") &&
      srcAgentId &&
      typeof ctx.isAgentNotificationHookEnabled === "function" &&
      !ctx.isAgentNotificationHookEnabled(srcAgentId)
    ) {
      return fallbackDisplay();
    }
    if (suppressDuplicateCompletionVisual) return fallbackDisplay();
    setState(state, state === "attention" && event === "Stop" ? completionVisual : null, {
      notificationCue: state === "notification",
      codexCompactionCue:
        srcAgentId === "codex" &&
        state === "sweeping" &&
        (event === "PreCompact" ||
          event === "PostCompact" ||
          event === "event_msg:context_compacted"),
      restartAnimation:
        srcAgentId === "codex" &&
        state === "sweeping" &&
        (event === "PostCompact" || event === "event_msg:context_compacted"),
    });
    return;
  }

  const currentState = getCurrentState();
  if (
    srcAgentId === "codex" &&
    srcHeadless &&
    codexSubagentPresentation.hasAny() &&
    (isSettingsPreviewVisual() ||
      (ONESHOT_STATES.has(currentState) &&
        getStatePriority(currentState, STATE_PRIORITY) >
          getStatePriority("juggling", STATE_PRIORITY)))
  )
    return;
  if (
    shouldHideActiveCodexEphemeral(
      sessionId,
      sessions.get(sessionId),
      getPetPresentationOptions()
    ) &&
    isPassivePetPresentation() &&
    resolveDisplayState() === "idle"
  )
    return;
  fallbackDisplay();
}

function buildSessionBaseRecord(kernel, sessionId, state, event, opts, existing, fields, extras) {
  const {
    resolveAwaitingInputSinceStop,
    hasLivePendingPermissionForSession,
    isAckPreservingHousekeepingEvent,
  } = kernel;
  const { SESSION_START_EVENTS } = kernel.constants;
  const {
    profileId = "local",
    rawSessionId = null,
    opencodeAttachUrl = undefined,
    hookSource = null,
    muteNotificationSound = false,
  } = opts;
  const {
    srcPlanProgress,
    srcPlanProgressSource,
    recentEvents,
    pidReachable,
    claudeBackgroundSubagentHoldAt,
    subagentTracker,
  } = extras;

  const attachSource =
    fields.srcAgentId === "opencode" &&
    hookSource === "opencode-plugin" &&
    !fields.srcHost &&
    !fields.srcWslDistro &&
    !fields.srcHeadless &&
    profileId === "local"
      ? hookSource
      : null;
  const attachUrl = attachSource
    ? normalizeOpencodeAttachUrl(
        opencodeAttachUrl === undefined &&
          existing &&
          existing.opencodeAttachSource === attachSource
          ? existing.opencodeAttachUrl
          : opencodeAttachUrl
      )
    : null;
  const base = {
    opencodeAttachUrl: attachUrl,
    opencodeAttachSource: attachSource,
    sourcePid: fields.srcPid,
    wtHwnd: fields.srcWtHwnd,
    cwd: fields.srcCwd,
    editor: fields.srcEditor,
    pidChain: fields.srcPidChain,
    tmuxSocket: fields.srcTmuxSocket,
    tmuxClient: fields.srcTmuxClient,
    orcaPaneKey: fields.srcOrcaPaneKey,
    herdrPaneId: fields.srcHerdr.herdrPaneId,
    herdrSocket: fields.srcHerdr.herdrSocket,
    agentPid: fields.srcAgentPid,
    agentId: fields.srcAgentId,
    profileId: (existing && existing.profileId) || profileId || "local",
    rawSessionId: (existing && existing.rawSessionId) || rawSessionId || sessionId,
    sessionAutomationIdentity: fields.srcSessionAutomationIdentity,
    host: fields.srcHost,
    wslDistro: fields.srcWslDistro,
    claudeConfigDir: fields.srcClaudeConfigDir,
    claudeEntrypoint: fields.srcClaudeEntrypoint,
    headless: fields.srcHeadless,
    platform: fields.srcPlatform,
    model: fields.srcModel,
    provider: fields.srcProvider,
    codexOriginator: fields.srcCodexOriginator,
    codexSource: fields.srcCodexSource,
    ...fields.srcCodexProfile,
    codexClientEphemeral: mergeCodexClientEphemeral(existing, opts),
    codebuddyClient: fields.srcCodebuddyClient,
    dshCarrier: fields.srcDshCarrier,
    ghosttyTerminalId: fields.srcGhosttyTerminalId,
    sessionTitle: fields.srcSessionTitle,
    sessionTitleFromPrompt: fields.srcSessionTitleFromPrompt,
    contextUsage: fields.srcContextUsage,
    contextUsageOrigin: fields.srcContextUsageOrigin,
    planProgress: srcPlanProgress,
    planProgressSource: srcPlanProgressSource,
    metadataUpdatedAt:
      existing && Number.isFinite(existing.metadataUpdatedAt) ? existing.metadataUpdatedAt : null,
    assistantLastOutput: fields.srcAssistantLastOutput,
    assistantLastOutputTruncated: fields.srcAssistantLastOutputTruncated,
    lastToolName: fields.srcToolName,
    transcriptPath: fields.srcTranscriptPath,
    recentEvents,
    pidReachable,
    lastToolBoundaryAt:
      event === "PostToolUse" || event === "PostToolUseFailure"
        ? Date.now()
        : existing && Number.isFinite(existing.lastToolBoundaryAt)
          ? existing.lastToolBoundaryAt
          : null,
    lastStopAt:
      event === "Stop"
        ? Date.now()
        : existing && Number.isFinite(existing.lastStopAt)
          ? existing.lastStopAt
          : null,
    awaitingInputSinceStop: resolveAwaitingInputSinceStop(existing, event),
    muteNotificationSound: state === "notification" && muteNotificationSound === true,
    claudeBackgroundSubagentHoldAt,
    subagentTracker,
  };
  if (AWAITING_ACTIVITY_AGENTS.has(fields.srcAgentId)) {
    base.awaitingActivity =
      SESSION_START_EVENTS.has(event) &&
      !hasLivePendingPermissionForSession(sessionId, fields.srcAgentId);
  }
  if (
    existing &&
    existing.requiresCompletionAck === true &&
    isAckPreservingHousekeepingEvent(fields.srcAgentId, fields.srcHost, event)
  ) {
    base.requiresCompletionAck = true;
  }
  return base;
}

function commitLifecycleSessionTransition(
  kernel,
  sessionId,
  state,
  event,
  opts,
  existing,
  fields,
  base,
  subagentTracker,
  flags,
  recapState
) {
  const {
    evictOldestSessionIfNeeded,
    completionVisualForHint,
    pickDisplayHint,
    cleanStaleSessions,
    shouldSuppressDuplicateCompletionVisual,
  } = kernel;
  const { SESSION_END_EVENTS } = kernel.constants;
  const { updateCodexExitProbe } = kernel.codexLifecycle;
  const { isClaudeElicitationCompletionTool, scheduleClaudeTranscriptCompletionProbe } =
    kernel.completionGate;
  const { displayHint = undefined, sessionStartSource = null } = opts;
  const {
    isSubagentStop,
    isSubagentScopedSessionEnd,
    normalizedSubagentId,
    typedSubagentHoldActive,
    preservedState,
    isSubagentStart,
    hadSubagentHoldBefore,
    duplicateCompletionVisualAtEntry,
    completionVisual,
    phase,
  } = flags;

  if (!SESSION_END_EVENTS.has(event)) evictOldestSessionIfNeeded(sessionId);
  if (isSubagentStop || isSubagentScopedSessionEnd) {
    const res = handleSubagentStopTransition(
      kernel,
      sessionId,
      event,
      existing,
      base,
      subagentTracker,
      {
        srcAgentId: fields.srcAgentId,
        displayHint,
        srcResumeState: fields.srcResumeState,
        typedSubagentHoldActive,
      }
    );
    if (res.clearRecap) recapState.recapPendingInput = null;
    return;
  }

  const continuationDisplayHint =
    fields.srcAgentId === "claude-code" &&
    !normalizedSubagentId &&
    completionVisualForHint(existing && existing.displayHint) &&
    (["PostToolUseFailure", "Notification", "Elicitation", "PreCompact", "WorktreeCreate"].includes(
      event
    ) ||
      (event === "SessionStart" && sessionStartSource === "compact"))
      ? pickDisplayHint("working", existing, displayHint)
      : null;

  if (SESSION_END_EVENTS.has(event)) {
    handleSessionEndTransition(kernel, sessionId, state, opts, fields);
    return;
  }

  storeActiveSessionState(kernel, sessionId, state, event, existing, base, subagentTracker, {
    displayHint,
    preservedState,
    srcResumeState: fields.srcResumeState,
    typedSubagentHoldActive,
    continuationDisplayHint,
    isSubagentStart,
    hadSubagentHoldBefore,
  });
  cleanStaleSessions();
  updateCodexExitProbe(sessionId, fields.srcAgentId, event);
  if (
    fields.srcAgentId === "claude-code" &&
    event === "PostToolUse" &&
    isClaudeElicitationCompletionTool(fields.srcToolName) &&
    fields.srcTranscriptPath
  ) {
    scheduleClaudeTranscriptCompletionProbe(
      sessionId,
      fields.srcTranscriptPath,
      phase.thinking === true
    );
  }
  reconcileKimiPermissionHolds(kernel, sessionId, event, fields.srcAgentId, opts);
  const suppressDuplicateCompletionVisual =
    duplicateCompletionVisualAtEntry ||
    shouldSuppressDuplicateCompletionVisual(existing, state, event);
  dispatchSessionDisplayState(kernel, sessionId, state, event, {
    srcAgentId: fields.srcAgentId,
    srcHeadless: fields.srcHeadless,
    completionVisual,
    suppressDuplicateCompletionVisual,
  });
}

function buildRecapPendingInput(
  sessionId,
  event,
  opts,
  existing,
  fields,
  normalizedSubagentId,
  recentEvents,
  duplicateCompletionVisualAtEntry,
  recapOccurredAt
) {
  const {
    profileId = "local",
    rawSessionId = null,
    subagentType = null,
    sessionStartSource = null,
    recapBoundary = null,
    recapIsSubagent = false,
    recapDedupeId = null,
    toolUseId = null,
    hookSource = null,
    recapSuppressed = false,
  } = opts;
  const recapSnapshotEvent =
    event && recentEvents.length > 0 ? recentEvents[recentEvents.length - 1] : null;
  if (!event || (duplicateCompletionVisualAtEntry && isDoneEvent(event))) return null;
  return {
    occurredAt: recapOccurredAt,
    sessionId,
    rawSessionId: (existing && existing.rawSessionId) || rawSessionId || sessionId,
    agentId: fields.srcAgentId,
    profileId: (existing && existing.profileId) || profileId || "local",
    codexProfileId: fields.srcCodexProfile.codexProfileId || null,
    host: fields.srcHost,
    wslDistro: fields.srcWslDistro,
    event,
    snapshotEventAt: recapSnapshotEvent && recapSnapshotEvent.at,
    sessionStartSource,
    recapBoundary,
    recapIsSubagent,
    recapDedupeId,
    toolUseId,
    hookSource,
    recapSuppressed,
    subagentId: normalizedSubagentId,
    subagentType,
    completionCandidate: !duplicateCompletionVisualAtEntry && isDoneEvent(event),
  };
}

function runSessionLifecycleTransition(kernel, sessionId, state, event, opts, phase, recapState) {
  const {
    sessions,
    shouldSuppressDuplicateCompletionVisual,
    completionVisualForHint,
    shouldDropAntigravityPostStopToolUse,
    debugSession,
    describeSession,
    formatStdinDiag,
    resolvePidReachable,
    shouldKeepExistingCompletionEventTail,
    markCompletionTailPresented,
    codexSubagentPresentation,
  } = kernel;
  const { SESSION_END_EVENTS } = kernel.constants;
  const { observeCodexCompaction, deferredCodexCompletionCues } = kernel.codexLifecycle;
  const {
    displayHint = undefined,
    preserveState = false,
    hookSource = null,
    backgroundTasksCount = 0,
    backgroundSubagentsCount,
    sessionCronsCount = 0,
    stopHookActive = false,
    stdinDiag = null,
    subagentId = null,
    subagentLifecycleSource = null,
    sessionStartSource = null,
    replaceProcessMetadata = false,
  } = opts;

  const existing = sessions.get(sessionId);
  if (existing && existing.startupRecovered === true) {
    delete existing.startupRecovered;
    delete existing.recoveryEventAt;
    delete existing.recoveryValidUntil;
  }
  const fields = resolveIncomingSessionFields(
    kernel,
    sessionId,
    event,
    opts,
    existing,
    recapState.normalizedSessionAutomationIdentity
  );
  if (
    observeCodexCompaction(sessionId, state, event, fields.srcAgentId, fields.srcHeadless, opts) ===
    false
  )
    return false;
  if (existing) {
    delete existing.codexWorkingTimeoutAt;
    delete existing.codexWorkingTimeoutActivityAt;
  }
  const { srcPlanProgress, srcPlanProgressSource } = resolveCodexPlanOwnership(
    kernel,
    sessionId,
    event,
    fields.srcAgentId,
    existing,
    opts
  );
  const isSubagentStart = event === "SubagentStart" || event === "subagentStart";
  const isSubagentStop = event === "SubagentStop" || event === "subagentStop";
  const normalizedSubagentId = normalizeChildId(subagentId);
  const isSubagentScopedSessionEnd = SESSION_END_EVENTS.has(event) && !!normalizedSubagentId;
  const isSyntheticSubagentStart = !!(
    isSubagentStart &&
    (["synthetic-tool", "synthetic-task"].includes(subagentLifecycleSource) ||
      ["Agent", "Task"].includes(fields.incomingToolName))
  );
  let preservedState =
    preserveState && existing ? (phase.thinking ? "thinking" : existing.state) : null;
  const duplicateCompletionVisualAtEntry = shouldSuppressDuplicateCompletionVisual(
    existing,
    state,
    event
  );
  const isClaudeMainStop =
    event === "Stop" &&
    state === "attention" &&
    fields.srcAgentId === "claude-code" &&
    !normalizedSubagentId;
  const completionVisual = isClaudeMainStop
    ? completionVisualForHint(existing && existing.displayHint)
    : null;

  const stopGate = resolveClaudeStopGate(kernel, sessionId, state, event, {
    opts,
    existing,
    isClaudeMainStop,
    duplicateCompletionVisualAtEntry,
    backgroundTasksCount,
    backgroundSubagentsCount,
    sessionCronsCount,
    stopHookActive,
    incomingAssistantLastOutput: fields.incomingAssistantLastOutput,
    assistantLastOutputTruncated: opts.assistantLastOutputTruncated === true,
    srcHeadless: fields.srcHeadless,
    recapOccurredAt: recapState.recapOccurredAt,
  });
  state = stopGate.state;
  event = stopGate.event;

  if (shouldDropQwenSelfSubmit(kernel, sessionId, existing, event, fields.srcAgentId)) return;
  if (shouldDropAntigravityPostStopToolUse(existing, state, event, fields.srcAgentId)) {
    debugSession(`antigravity trailing PostToolUse drop sid=${sessionId}`);
    return;
  }

  debugSession(
    `event ${describeSession(sessionId, existing)} -> incoming=${state}/${event || "-"} hint=${displayHint || "-"} source=${hookSource || "-"}${formatStdinDiag(stdinDiag)}`
  );
  const pidReachable = resolvePidReachable(
    replaceProcessMetadata === true ? null : existing,
    fields.srcAgentPid,
    fields.srcPid
  );
  const recentEvents =
    shouldKeepExistingCompletionEventTail(existing, state, event) &&
    Array.isArray(existing.recentEvents)
      ? duplicateCompletionVisualAtEntry
        ? existing.recentEvents.slice()
        : markCompletionTailPresented(existing.recentEvents)
      : pushRecentEvent(existing, preservedState || state, event);
  const pendingRecap = buildRecapPendingInput(
    sessionId,
    event,
    opts,
    existing,
    fields,
    normalizedSubagentId,
    recentEvents,
    duplicateCompletionVisualAtEntry,
    recapState.recapOccurredAt
  );
  if (pendingRecap) recapState.recapPendingInput = pendingRecap;

  const subagentTracker = cloneSubagentTracker(existing);
  if (
    fields.srcAgentId === "codex" &&
    !fields.srcHeadless &&
    ["UserPromptSubmit", "event_msg:task_started", "SessionStart"].includes(event)
  ) {
    codexSubagentPresentation.resume(sessionId);
    deferredCodexCompletionCues.delete(sessionId);
  }
  const hadSubagentHoldBefore = hasSubagentHoldEvidence(subagentTracker);
  const claudeBackgroundSubagentHoldAt = updateSubagentTrackerForEvent(kernel, subagentTracker, {
    event,
    preserveState,
    normalizedSubagentId,
    sessionStartSource,
    isSubagentStart,
    isSubagentStop,
    isSubagentScopedSessionEnd,
    isSyntheticSubagentStart,
    isClaudeMainStop,
    typedSubagentSnapshotIsZero: stopGate.typedSubagentSnapshotIsZero,
    duplicateCompletionVisualAtEntry,
    claudeBackgroundSubagentHoldAt: stopGate.claudeBackgroundSubagentHoldAt,
  });
  const base = buildSessionBaseRecord(kernel, sessionId, state, event, opts, existing, fields, {
    srcPlanProgress,
    srcPlanProgressSource,
    recentEvents,
    pidReachable,
    claudeBackgroundSubagentHoldAt,
    subagentTracker,
  });
  const typedSubagentHoldActive =
    Number.isFinite(claudeBackgroundSubagentHoldAt) && claudeBackgroundSubagentHoldAt > 0;
  if (preservedState && phase.thinking) {
    if (hasSubagentHoldEvidence(subagentTracker)) preservedState = "juggling";
    else if (typedSubagentHoldActive) preservedState = "working";
  }

  commitLifecycleSessionTransition(
    kernel,
    sessionId,
    state,
    event,
    opts,
    existing,
    fields,
    base,
    subagentTracker,
    {
      isSubagentStop,
      isSubagentScopedSessionEnd,
      normalizedSubagentId,
      typedSubagentHoldActive,
      preservedState,
      isSubagentStart,
      hadSubagentHoldBefore,
      duplicateCompletionVisualAtEntry,
      completionVisual,
      phase,
    },
    recapState
  );
}

function createSessionUpdater(kernel) {
  const {
    ctx,
    sessions,
    observeClaudeToolPhase,
    isLocalClaudeExecutionSource,
    endStartupRecovery,
    resolveIncomingAgentId,
    normalizeSessionAutomationIdentity,
    reconcileAckFlag,
    emitSessionSnapshot,
  } = kernel;
  const { COMPLETION_CANCEL_EVENTS } = kernel.constants;
  const { codexProcessExitRecovery } = kernel.codexLifecycle;
  const {
    cancelCompletionDebounce,
    cancelClaudeTranscriptCompletionProbe,
    claudeTranscriptCompletionProbes,
  } = kernel.completionGate;
  const { recordAcceptedRecapEvent } = kernel.recapBridge;

  return function updateSession(sessionId, state, event, opts = {}) {
    const phase = opts.claudeToolPhaseDecision || observeClaudeToolPhase(sessionId, event, opts);
    if (!phase.accept) return false;
    codexProcessExitRecovery.delete(sessionId);
    if (phase.preservePhase && !phase.errorCue) {
      return handlePreservedClaudePhase(kernel, sessionId, event, opts, phase);
    }
    if (phase.errorCue) opts = { ...opts, preserveState: true };
    if (phase.thinking && !phase.errorCue && event !== "SubagentStart") state = "thinking";
    if (
      state === "working" &&
      event === "PreToolUse" &&
      phase.freshStart === true &&
      !ctx.doNotDisturb &&
      isLocalClaudeExecutionSource(sessions.get(sessionId), opts) &&
      classifyPermissionInteraction({ agentId: "claude-code", toolName: opts.toolName }).intent ===
        INTERACTION_INTENT.TOOL_APPROVAL
    ) {
      state = "executing";
    }
    const suppliedRecapOccurredAt = opts && opts.recapOccurredAt;
    const recapOccurredAt =
      Number.isSafeInteger(suppliedRecapOccurredAt) && suppliedRecapOccurredAt >= 0
        ? suppliedRecapOccurredAt
        : Date.now();
    const recapState = {
      recapOccurredAt,
      recapPendingInput: null,
      normalizedSessionAutomationIdentity: null,
    };
    try {
      endStartupRecovery();
      if (event !== "Stop" && COMPLETION_CANCEL_EVENTS.has(event))
        cancelCompletionDebounce(sessionId, event);
      if (event === "Stop" || (COMPLETION_CANCEL_EVENTS.has(event) && event !== "PostToolBatch")) {
        cancelClaudeTranscriptCompletionProbe(sessionId, event);
      }
      if (phase.thinking) {
        const probe = claudeTranscriptCompletionProbes.get(sessionId);
        if (probe) probe.allowThinking = true;
      }
      const sessionForPerm = sessions.get(sessionId);
      const permAgentId = resolveIncomingAgentId(
        sessionForPerm,
        opts.agentId ?? null,
        opts.agentIdDefaulted ?? false
      );
      recapState.normalizedSessionAutomationIdentity = normalizeSessionAutomationIdentity(
        opts.sessionAutomationIdentity ?? null
      );

      if (event === "PermissionRequest" || event === "CodexUserInputRequest") {
        const res = handleTransientAttentionRequest(kernel, sessionId, event, opts, {
          sessionForPerm,
          permAgentId,
          normalizedSessionAutomationIdentity: recapState.normalizedSessionAutomationIdentity,
          recapOccurredAt,
        });
        recapState.recapPendingInput = res.recapPendingInput;
        return;
      }
      return runSessionLifecycleTransition(
        kernel,
        sessionId,
        state,
        event,
        opts,
        phase,
        recapState
      );
    } finally {
      try {
        const entry = sessions.get(sessionId);
        const srcAgentId = (opts && opts.agentId) || (entry && entry.agentId) || null;
        const srcHost = (opts && opts.host) || (entry && entry.host) || null;
        reconcileAckFlag(sessionId, srcAgentId, srcHost, event);
      } catch (err) {
        console.warn("reconcileAckFlag threw:", err);
      }
      const recapSnapshot = emitSessionSnapshot().snapshot;
      if (recapState.recapPendingInput)
        recordAcceptedRecapEvent(recapState.recapPendingInput, recapSnapshot);
    }
  };
}

module.exports = { createSessionUpdater };
