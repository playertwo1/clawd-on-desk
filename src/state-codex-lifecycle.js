// src/state-codex-lifecycle.js — Codex compaction holds, process-exit recovery, exit probes, live progress, and subagent cues

const { mergeCodexClientEphemeral } = require("./codex-session-persistence");
const { getStaleSessionDecision, isWorkingLikeState } = require("./state-stale-cleanup");
const { deriveSessionBadge } = require("./state-session-snapshot");
const { normalizeTranscriptPath } = require("./transcript-path");
const { normalizeCodexTurnId } = require("./codex-turn-id");
const { DEFAULT_CODEX_PROFILE_ID } = require("./codex-profiles");
const { TERMINAL_EVENTS: CODEX_TERMINAL_EVENTS } = require("./codex-turn-fence");

const CODEX_COMPACTION_HOLD_MS = 10 * 60 * 1000;
const CODEX_PROCESS_RECOVERY_TTL_MS = 10 * 60 * 1000;
const CODEX_PROCESS_RECOVERY_LIMIT = 200;
const CODEX_LIVE_PROCESS_FRESH_MS = 30000;
const CODEX_EXIT_PROBE_DELAYS_MS = [1000, 3000, 8000, 15000];

const CODEX_INITIALIZATION_RECOVERY_KEYS = [
  "agentId",
  "profileId",
  "hookSource",
  "sourcePid",
  "agentPid",
  "wtHwnd",
  "editor",
  "pidChain",
  "cwd",
  "tmuxSocket",
  "tmuxClient",
  "orcaPaneKey",
  "ghosttyTerminalId",
  "sessionAutomationIdentity",
  "provider",
  "codexOriginator",
  "codexSource",
  "codexClientEphemeral",
  "sessionTitle",
  "sessionTitleFromPrompt",
  "model",
  "contextUsage",
  "contextUsageOrigin",
];

function isLocalInteractiveCodex(session) {
  return (
    !!session &&
    session.agentId === "codex" &&
    (session.profileId || "local") === "local" &&
    !session.host &&
    !session.wslDistro &&
    String(session.platform || "")
      .trim()
      .toLowerCase() !== "wsl" &&
    !session.headless
  );
}

function isCodexLiveProgressTarget(session, transcriptPath) {
  return (
    isLocalInteractiveCodex(session) &&
    !session.requiresCompletionAck &&
    normalizeTranscriptPath(session.transcriptPath) === transcriptPath
  );
}

function normalizeCodexLiveProgressInput(opts = {}) {
  if (opts.activityState !== "thinking" && opts.activityState !== "working") return null;
  const occurredAt = opts.now;
  const turnId = normalizeCodexTurnId(opts.turnId);
  const transcriptPath = normalizeTranscriptPath(opts.transcriptPath);
  if (
    !turnId ||
    !transcriptPath ||
    !Number.isSafeInteger(occurredAt) ||
    occurredAt < Date.now() - CODEX_LIVE_PROCESS_FRESH_MS ||
    occurredAt > Date.now() + 1500
  )
    return null;
  return { turnId, transcriptPath, occurredAt, activityState: opts.activityState };
}

function buildRestoredCodexSession(retired, activityState, occurredAt) {
  return {
    ...retired.metadata,
    state: activityState === "thinking" ? "thinking" : "working",
    updatedAt: occurredAt,
    recentEvents: [],
    sourcePid: null,
    agentPid: null,
    pidReachable: false,
  };
}

function createCodexLifecycleController(kernel) {
  const { ctx, sessions, codexSubagentPresentation } = kernel;

  const codexCompactionHolds = new Map();
  const codexCompactionCompletions = new Map();
  const codexSessionTurnIds = new Map();
  const codexProcessExitRecovery = new Map();
  const deferredCodexCompletionCues = new Set();
  const codexExitProbes = new Map();

  function releaseCodexCompaction(sessionId) {
    const hold = codexCompactionHolds.get(sessionId);
    if (!hold) return false;
    clearTimeout(hold.timer);
    codexCompactionHolds.delete(sessionId);
    return true;
  }

  function hasCodexCompactionHold(sessionId, terminal = null) {
    const hold = codexCompactionHolds.get(sessionId);
    if (!hold) return false;
    if (!terminal) return true;
    return (
      normalizeCodexTurnId(terminal.turnId) === hold.turnId &&
      Number.isSafeInteger(terminal.occurredAt) &&
      terminal.occurredAt >= hold.startedAt
    );
  }

  function releaseCodexCompactionOnTerminal(sessionId, event, terminal) {
    if (!CODEX_TERMINAL_EVENTS.has(event) || !hasCodexCompactionHold(sessionId, terminal))
      return false;
    releaseCodexCompaction(sessionId);
    const resolved = kernel.resolveDisplayState();
    kernel.setState(resolved, kernel.getSvgOverride(resolved));
    return true;
  }

  function observeCodexCompaction(sessionId, state, event, agentId, headless, opts) {
    if (agentId !== "codex" || headless) {
      releaseCodexCompaction(sessionId);
      codexCompactionCompletions.delete(sessionId);
      return;
    }
    if (event === "PreCompact" && state === "sweeping") {
      if (codexCompactionHolds.has(sessionId)) return;
      const hold = {
        timer: null,
        startedAt: Date.now(),
        turnId: normalizeCodexTurnId(opts.turnId),
      };
      const timer = setTimeout(() => {
        if (codexCompactionHolds.get(sessionId) !== hold) return;
        codexCompactionHolds.delete(sessionId);
        const resolved = kernel.resolveDisplayState();
        kernel.setState(resolved, kernel.getSvgOverride(resolved));
      }, CODEX_COMPACTION_HOLD_MS);
      timer.unref?.();
      hold.timer = timer;
      codexCompactionHolds.set(sessionId, hold);
    } else if (
      (event === "PostCompact" || event === "event_msg:context_compacted") &&
      state === "sweeping"
    ) {
      const hold = codexCompactionHolds.get(sessionId);
      const turnId = normalizeCodexTurnId(opts.turnId);
      const previous = codexCompactionCompletions.get(sessionId);
      const occurredAt = Number.isSafeInteger(opts.recapOccurredAt)
        ? opts.recapOccurredAt
        : Date.now();
      if (hold && event === "event_msg:context_compacted" && occurredAt < hold.startedAt)
        return false;
      if (!hold && turnId && previous && previous.turnId === turnId && previous.event !== event)
        return false;
      releaseCodexCompaction(sessionId);
      codexCompactionCompletions.set(sessionId, { turnId, event });
    } else if (
      event === "SessionStart" ||
      event === "SessionEnd" ||
      event === "Stop" ||
      event === "event_msg:task_complete" ||
      event === "event_msg:turn_aborted" ||
      event === "Interrupt" ||
      state === "working" ||
      state === "thinking" ||
      state === "juggling"
    ) {
      releaseCodexCompaction(sessionId);
    }
  }

  function hasCodexCompactionVisual() {
    if (ctx.miniMode || kernel.isOneshotDisabled("sweeping")) return false;
    for (const id of codexCompactionHolds.keys()) {
      const session = sessions.get(id);
      if (session && session.agentId === "codex" && !session.headless) return true;
    }
    return false;
  }

  function pruneCodexProcessExitRecovery() {
    const cutoff = Date.now() - CODEX_PROCESS_RECOVERY_TTL_MS;
    for (const [id, entry] of codexProcessExitRecovery) {
      if (entry.retiredAt < cutoff) codexProcessExitRecovery.delete(id);
    }
  }

  function hasRecoverableCodexProcessExit(sessionId, opts = {}) {
    pruneCodexProcessExitRecovery();
    const turnId = normalizeCodexTurnId(opts.turnId);
    const transcriptPath = normalizeTranscriptPath(opts.transcriptPath);
    const retired = codexProcessExitRecovery.get(sessionId);
    const missingInitializerPath =
      opts.allowMissingInitializerPath === true &&
      (opts.transcriptPath == null || opts.transcriptPath === "");
    return (
      !sessions.has(sessionId) &&
      !!turnId &&
      !!retired &&
      retired.turnId === turnId &&
      (missingInitializerPath ||
        (!!transcriptPath && retired.metadata.transcriptPath === transcriptPath))
    );
  }

  function listRecoverableCodexRawSessionIds(codexProfileId = DEFAULT_CODEX_PROFILE_ID) {
    pruneCodexProcessExitRecovery();
    const ids = [];
    for (const entry of codexProcessExitRecovery.values()) {
      const metadata = entry?.metadata;
      if ((metadata?.codexProfileId || DEFAULT_CODEX_PROFILE_ID) !== codexProfileId) continue;
      const raw = metadata?.rawSessionId;
      if (typeof raw === "string" && raw) ids.push(raw);
    }
    return ids;
  }

  function forgetCodexProcessExit(sessionId) {
    const id = typeof sessionId === "string" ? sessionId : "";
    if (!id) return false;
    return codexProcessExitRecovery.delete(id);
  }

  function retainCodexInitializationForRecovery(sessionId, opts = {}) {
    pruneCodexProcessExitRecovery();
    const retired = codexProcessExitRecovery.get(sessionId);
    if (!retired || sessions.has(sessionId)) return false;
    const turnId = normalizeCodexTurnId(opts.turnId);
    if (!turnId || retired.turnId !== turnId) return false;
    const retained = {};
    for (const key of CODEX_INITIALIZATION_RECOVERY_KEYS) {
      if (opts[key] !== undefined) retained[key] = opts[key];
    }
    if (retained.sessionTitleFromPrompt === true) retained.sessionTitle = null;
    retired.initialization = retained;
    return true;
  }

  function rememberCodexProcessExit(sessionId, session) {
    const turnId = codexSessionTurnIds.get(sessionId);
    if (
      !isLocalInteractiveCodex(session) ||
      !isWorkingLikeState(session.state) ||
      !turnId ||
      !session.transcriptPath ||
      session.requiresCompletionAck
    )
      return;
    pruneCodexProcessExitRecovery();
    const metadata = {};
    for (const key of [
      "agentId",
      "profileId",
      "rawSessionId",
      "cwd",
      "transcriptPath",
      "platform",
      "provider",
      "model",
      "codexOriginator",
      "codexSource",
      "codexClientEphemeral",
      "codexProfileId",
      "codexProfileLabel",
    ]) {
      if (session[key] !== undefined) metadata[key] = session[key];
    }
    if (session.sessionTitleFromPrompt !== true)
      metadata.sessionTitle = session.sessionTitle || null;
    codexProcessExitRecovery.delete(sessionId);
    codexProcessExitRecovery.set(sessionId, {
      turnId,
      retiredAt: Date.now(),
      activityAt: session.updatedAt,
      metadata,
    });
    while (codexProcessExitRecovery.size > CODEX_PROCESS_RECOVERY_LIMIT) {
      codexProcessExitRecovery.delete(codexProcessExitRecovery.keys().next().value);
    }
  }

  function clearCodexExitProbe(sessionId) {
    const id = typeof sessionId === "string" ? sessionId : "";
    if (!id) return false;
    const existing = codexExitProbes.get(id);
    if (!existing) return false;
    for (const timer of existing.timers || []) clearTimeout(timer);
    codexExitProbes.delete(id);
    return true;
  }

  function cancelCodexExitProbe(sessionId, reason) {
    const id = typeof sessionId === "string" ? sessionId : "";
    if (!id) return false;
    const removed = clearCodexExitProbe(id);
    if (removed) kernel.debugSession(`codex-exit-probe cancel sid=${id} reason=${reason || "-"}`);
    return removed;
  }

  function runCodexExitProbe(sessionId, token, delayMs) {
    const entry = codexExitProbes.get(sessionId);
    if (!entry || entry.token !== token) return;

    const session = sessions.get(sessionId);
    if (!session) {
      clearCodexExitProbe(sessionId);
      kernel.debugSession(
        `codex-exit-probe finish sid=${sessionId} reason=no-session delay=${delayMs}`
      );
      return;
    }

    if (
      session.agentId !== "codex" ||
      session.headless ||
      session.host ||
      !session.agentPid ||
      !session.pidReachable
    ) {
      clearCodexExitProbe(sessionId);
      kernel.debugSession(
        `codex-exit-probe finish ${kernel.describeSession(sessionId, session)} reason=not-probeable ` +
          `delay=${delayMs} host=${session.host || "-"} chain=${kernel.formatPidChain(session.pidChain)}`
      );
      return;
    }

    const agentAlive = kernel.processDetector.isProcessAlive(session.agentPid);
    const sourceAlive = session.sourcePid
      ? kernel.processDetector.isProcessAlive(session.sourcePid)
      : null;
    const final = delayMs === entry.finalDelay;
    kernel.debugSession(
      `codex-exit-probe check ${kernel.describeSession(sessionId, session)} delay=${delayMs} ` +
        `agentAlive=${agentAlive ? 1 : 0} sourceAlive=${sourceAlive == null ? "-" : sourceAlive ? 1 : 0} ` +
        `final=${final ? 1 : 0} chain=${kernel.formatPidChain(session.pidChain)}`
    );

    if (!agentAlive) {
      clearCodexExitProbe(sessionId);
      kernel.debugSession(
        `codex-exit-probe delete reason=agent-exit delay=${delayMs} ` +
          `${kernel.describeSession(sessionId, session)} chain=${kernel.formatPidChain(session.pidChain)}`
      );
      kernel.cleanStaleSessions();
      return;
    }

    if (final) {
      clearCodexExitProbe(sessionId);
      kernel.debugSession(
        `codex-exit-probe keep reason=agent-alive ${kernel.describeSession(sessionId, session)} ` +
          `chain=${kernel.formatPidChain(session.pidChain)}`
      );
    }
  }

  function scheduleCodexExitProbe(sessionId) {
    const session = sessions.get(sessionId);
    clearCodexExitProbe(sessionId);

    if (!session) {
      kernel.debugSession(`codex-exit-probe skip sid=${sessionId} reason=no-session`);
      return;
    }
    if (session.agentId !== "codex") return;
    if (session.headless) {
      kernel.debugSession(
        `codex-exit-probe skip ${kernel.describeSession(sessionId, session)} reason=headless`
      );
      return;
    }
    if (session.host) {
      kernel.debugSession(
        `codex-exit-probe skip ${kernel.describeSession(sessionId, session)} reason=remote-host host=${session.host}`
      );
      return;
    }
    if (!session.agentPid) {
      kernel.debugSession(
        `codex-exit-probe skip ${kernel.describeSession(sessionId, session)} reason=no-agent-pid ` +
          `chain=${kernel.formatPidChain(session.pidChain)}`
      );
      return;
    }
    if (!session.pidReachable) {
      kernel.debugSession(
        `codex-exit-probe skip ${kernel.describeSession(sessionId, session)} reason=pid-unreachable ` +
          `chain=${kernel.formatPidChain(session.pidChain)}`
      );
      return;
    }

    const token = Symbol(sessionId);
    const entry = {
      token,
      timers: [],
      finalDelay: CODEX_EXIT_PROBE_DELAYS_MS[CODEX_EXIT_PROBE_DELAYS_MS.length - 1],
    };
    codexExitProbes.set(sessionId, entry);
    kernel.debugSession(
      `codex-exit-probe schedule ${kernel.describeSession(sessionId, session)} ` +
        `delays=${CODEX_EXIT_PROBE_DELAYS_MS.join(",")} chain=${kernel.formatPidChain(session.pidChain)}`
    );
    for (const delayMs of CODEX_EXIT_PROBE_DELAYS_MS) {
      const timer = setTimeout(() => runCodexExitProbe(sessionId, token, delayMs), delayMs);
      entry.timers.push(timer);
    }
  }

  function updateCodexExitProbe(sessionId, agentId, event) {
    if (agentId !== "codex") return;
    if (event === "Stop") {
      scheduleCodexExitProbe(sessionId);
    } else {
      cancelCodexExitProbe(sessionId, event || "state-update");
    }
  }

  function canRestoreCodexProcessExit(sessionId, opts = {}) {
    const input = normalizeCodexLiveProgressInput(opts);
    if (!input) return false;
    if (
      !hasRecoverableCodexProcessExit(sessionId, {
        turnId: input.turnId,
        transcriptPath: input.transcriptPath,
      })
    )
      return false;
    const retired = codexProcessExitRecovery.get(sessionId);
    if (!retired || input.occurredAt < retired.activityAt) return false;
    const candidate = buildRestoredCodexSession(retired, input.activityState, input.occurredAt);
    const decision = getStaleSessionDecision(candidate, {
      now: Date.now(),
      isProcessAlive: kernel.processDetector.isProcessAlive,
      deriveSessionBadge,
      shouldAutoClearDetachedSession: kernel.shouldAutoClearDetachedSession,
      staleConfig: typeof ctx.getStaleConfig === "function" ? ctx.getStaleConfig() : null,
    });
    if (decision.action) return false;
    return isCodexLiveProgressTarget(candidate, input.transcriptPath);
  }

  function updateCodexInitializationMetadata(sessionId, opts = {}) {
    const session = sessions.get(sessionId);
    if (
      !session ||
      session.agentId !== "codex" ||
      (session.profileId || "local") !== "local" ||
      session.host ||
      session.wslDistro ||
      session.headless ||
      !isWorkingLikeState(session.state) ||
      session.requiresCompletionAck === true ||
      opts.agentId !== "codex" ||
      opts.profileId !== "local" ||
      opts.hookSource !== "codex-official" ||
      opts.host ||
      opts.wslDistro ||
      opts.headless ||
      opts.subagentId ||
      opts.subagentType ||
      opts.recapIsSubagent
    )
      return false;
    const processMetadata = kernel.mergeSessionProcessMetadata(session, opts, {
      replace: opts.replaceProcessMetadata === true,
    });
    Object.assign(session, {
      sourcePid: processMetadata.sourcePid,
      agentPid: processMetadata.agentPid,
      wtHwnd: processMetadata.wtHwnd,
      editor: processMetadata.editor,
      pidChain: processMetadata.pidChain,
      cwd: opts.cwd || session.cwd || "",
      tmuxSocket: opts.tmuxSocket || session.tmuxSocket || null,
      tmuxClient: opts.tmuxClient || session.tmuxClient || null,
      orcaPaneKey:
        processMetadata.identityChanged && !opts.orcaPaneKey
          ? null
          : kernel.mergeOrcaPaneKey(opts.orcaPaneKey, session, null, opts),
      platform: opts.platform || session.platform || null,
      provider: opts.provider || session.provider || null,
      codexOriginator: opts.codexOriginator || session.codexOriginator || null,
      codexSource: opts.codexSource || session.codexSource || null,
      codexClientEphemeral: mergeCodexClientEphemeral(session, opts),
      ghosttyTerminalId:
        kernel.normalizeGhosttyTerminalId(opts.ghosttyTerminalId) ||
        session.ghosttyTerminalId ||
        null,
      transcriptPath:
        normalizeTranscriptPath(opts.transcriptPath) || session.transcriptPath || null,
      sessionAutomationIdentity:
        kernel.normalizeSessionAutomationIdentity(opts.sessionAutomationIdentity) ||
        session.sessionAutomationIdentity ||
        null,
      pidReachable: kernel.resolvePidReachable(
        opts.replaceProcessMetadata === true ? null : session,
        processMetadata.agentPid,
        processMetadata.sourcePid
      ),
    });
    kernel.updateSessionMetadata(sessionId, {
      expectedAgentId: "codex",
      sessionTitle: opts.sessionTitleFromPrompt ? null : opts.sessionTitle,
      contextUsage: opts.contextUsage,
      contextUsageOrigin: opts.contextUsageOrigin,
      model: opts.model,
    });
    kernel.emitSessionSnapshot();
    kernel.debugSession(
      `codex-initialization preserve ${kernel.describeSession(sessionId, session)}`
    );
    return true;
  }

  function acceptCodexLiveProcessProgress(sessionId, opts = {}) {
    const input = normalizeCodexLiveProgressInput(opts);
    if (!input) return false;
    const { turnId, transcriptPath, occurredAt } = input;
    pruneCodexProcessExitRecovery();
    let session = sessions.get(sessionId);
    let recovering = false;
    if (!session) {
      if (
        !canRestoreCodexProcessExit(sessionId, {
          turnId,
          transcriptPath,
          activityState: input.activityState,
          now: occurredAt,
        })
      )
        return false;
      const retired = codexProcessExitRecovery.get(sessionId);
      session = buildRestoredCodexSession(retired, input.activityState, occurredAt);
      kernel.evictOldestSessionIfNeeded(sessionId);
      sessions.set(sessionId, session);
      codexSessionTurnIds.set(sessionId, turnId);
      if (retired.initialization) {
        updateCodexInitializationMetadata(sessionId, retired.initialization);
      }
      recovering = true;
    }
    if (
      !isCodexLiveProgressTarget(session, transcriptPath) ||
      codexSessionTurnIds.get(sessionId) !== turnId
    )
      return false;
    const agentDead =
      !!session.agentPid && !kernel.processDetector.isProcessAlive(session.agentPid);
    const sourceDead =
      !!session.sourcePid && !kernel.processDetector.isProcessAlive(session.sourcePid);
    if (agentDead || sourceDead) {
      if (agentDead) session.agentPid = null;
      session.sourcePid = null;
      session.pidChain = null;
      session.wtHwnd = null;
      session.orcaPaneKey = null;
      session.ghosttyTerminalId = null;
      session.editor = null;
      session.tmuxSocket = null;
      session.tmuxClient = null;
      session.herdrPaneId = null;
      session.herdrSocket = null;
      session.dshCarrier = null;
      session.sessionAutomationIdentity = null;
      session.pidReachable = kernel.resolvePidReachable(null, session.agentPid, session.sourcePid);
      kernel.debugSession(`codex-live-process detach sid=${sessionId}`);
    }
    codexProcessExitRecovery.delete(sessionId);
    const touched = kernel.touchSessionActivity(sessionId, {
      agentId: "codex",
      profileId: "local",
      localOnly: true,
      reviveIdle: true,
      activityState: opts.activityState,
      onlyWorkingTimeout: true,
      now: occurredAt,
    });
    if (recovering) {
      const resolved = kernel.resolveDisplayState();
      kernel.setState(resolved, kernel.getSvgOverride(resolved));
      kernel.debugSession(`codex-live-process recover sid=${sessionId}`);
    }
    return touched;
  }

  function playDeferredCodexCompletionCue(session) {
    if (session?.state !== "idle" || session.awaitingInputSinceStop !== true) return false;
    if (kernel.kimiPermissions.hasConfirmedPermissionAnimationLock()) return false;
    kernel.setState("attention", null);
    return true;
  }

  function updateCodexSubagentActivity(parentId, input) {
    if (!codexSubagentPresentation.update(parentId, input)) return false;
    if (input.phase === "stop" && !codexSubagentPresentation.has(parentId)) {
      const deferred = deferredCodexCompletionCues.delete(parentId);
      if (
        deferred &&
        input.terminal === true &&
        playDeferredCodexCompletionCue(sessions.get(parentId))
      ) {
        kernel.emitSessionSnapshot();
        return true;
      }
    }
    kernel.refreshSubagentPresentation();
    return true;
  }

  function clearCodexSubagentActivities() {
    deferredCodexCompletionCues.clear();
    const changed = codexSubagentPresentation.hasAny();
    codexSubagentPresentation.resetActivity();
    if (changed) kernel.refreshSubagentPresentation();
    return changed;
  }

  function pruneDeferredCodexCompletionCues() {
    for (const id of deferredCodexCompletionCues) {
      if (!codexSubagentPresentation.has(id)) deferredCodexCompletionCues.delete(id);
    }
  }

  function cleanupSession(sessionId, reason, session) {
    if (reason === "stale-delete-agent-exit") rememberCodexProcessExit(sessionId, session);
    else codexProcessExitRecovery.delete(sessionId);
    deferredCodexCompletionCues.delete(sessionId);
    releaseCodexCompaction(sessionId);
    codexCompactionCompletions.delete(sessionId);
    codexSessionTurnIds.delete(sessionId);
  }

  function cleanup() {
    codexProcessExitRecovery.clear();
    deferredCodexCompletionCues.clear();
    for (const id of codexCompactionHolds.keys()) releaseCodexCompaction(id);
    codexCompactionCompletions.clear();
    codexSessionTurnIds.clear();
    for (const id of [...codexExitProbes.keys()]) clearCodexExitProbe(id);
  }

  return {
    codexSessionTurnIds,
    codexProcessExitRecovery,
    deferredCodexCompletionCues,
    releaseCodexCompaction,
    hasCodexCompactionHold,
    releaseCodexCompactionOnTerminal,
    observeCodexCompaction,
    hasCodexCompactionVisual,
    hasRecoverableCodexProcessExit,
    listRecoverableCodexRawSessionIds,
    forgetCodexProcessExit,
    retainCodexInitializationForRecovery,
    rememberCodexProcessExit,
    clearCodexExitProbe,
    cancelCodexExitProbe,
    scheduleCodexExitProbe,
    updateCodexExitProbe,
    canRestoreCodexProcessExit,
    acceptCodexLiveProcessProgress,
    updateCodexInitializationMetadata,
    playDeferredCodexCompletionCue,
    updateCodexSubagentActivity,
    clearCodexSubagentActivities,
    pruneDeferredCodexCompletionCues,
    cleanupSession,
    cleanup,
  };
}

module.exports = { createCodexLifecycleController };
