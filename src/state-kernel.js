// src/state-kernel.js — Shared state kernel holding session, theme, display, attention, and snapshot state

const {
  isLocalApprovalReminderSession,
  isTerminalWaitSession,
} = require("./approval-reminder-session");
const {
  createStatePriorityConstants,
  getStatePriority,
  resolveDisplayStateFromSessions,
} = require("./state-priority");
const {
  buildStateBindings,
  createStableVisualPicker,
  hasOwnVisualFiles: hasOwnVisualFilesWithBindings,
  resolveVisualBinding: resolveVisualBindingWithBindings,
  getSvgOverride: getSvgOverrideWithDeps,
} = require("./state-visual-resolver");
const { getStaleSessionDecision, isWorkingLikeState } = require("./state-stale-cleanup");
const {
  createHitboxRuntime,
  resolveHitBoxForSvg: resolveHitBoxForSvgWithRuntime,
} = require("./state-hitbox-resolver");
const { pickDisplayHint: pickDisplayHintWithMap } = require("./state-session-events");
const {
  deriveSessionBadge,
  isDoneEvent,
  normalizeTitle,
  shouldAutoClearDetachedSession: shouldAutoClearDetachedSessionWithDeps,
  buildSessionSnapshot: buildSessionSnapshotFromSessions,
  getActiveSessionAliasKeys: getActiveSessionAliasKeysFromSessions,
  sessionSnapshotSignature,
  shouldHideActiveCodexEphemeral,
} = require("./state-session-snapshot");
const { getAgentIconUrl } = require("./state-agent-icons");
const { resolveSessionIdentity } = require("./session-key");
const { createClaudeToolPhaseLedger } = require("./claude-tool-phase");
const {
  DEFAULT_CODEX_PROFILE_ID,
  isValidCodexProfileId,
  normalizeProfileLabel,
} = require("./codex-profiles");
const {
  updateSessionMetadata: updateSessionMetadataWithDeps,
} = require("./state-session-metadata");
const {
  clearSubagentTracker,
  cloneSubagentTracker,
  getSubagentVisualCount,
  normalizeChildId,
} = require("./subagent-lifecycle");
const createCodexSubagentPresentation = require("./codex-subagent-presentation");
const { createQoderSubagentPresentation } = require("./qoder-desktop-sessions");

const MAX_SESSIONS = 20;
const ASSISTANT_OUTPUT_MAX = 2400;
const STARTUP_RECOVERY_MAX_MS = 300000;
const VISUAL_SOURCE_SETTINGS_PREVIEW = "settings-preview";
const QWEN_SELF_SUBMIT_WINDOW_DEFAULT_MS = 2000;
const QWEN_SELF_SUBMIT_WINDOW_MAX_MS = 10000;

const COMPLETION_HOUSEKEEPING_EVENTS = new Set([
  "Notification",
  "stale-cleanup",
  "event_msg:token_count",
]);

const COMPLETION_CANCEL_EVENTS = new Set([
  "UserPromptSubmit",
  "UserPromptExpansion",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PostToolBatch",
  "SubagentStart",
  "PreCompact",
  "PostCompact",
  "PermissionRequest",
  "CodexUserInputRequest",
  "Elicitation",
  "StopFailure",
  "ApiError",
  "SessionEnd",
]);

const SESSION_START_EVENTS = new Set(["SessionStart", "sessionStart", "agentSpawn"]);
const SESSION_END_EVENTS = new Set(["SessionEnd", "sessionEnd"]);
const FIRST_WINS_TITLE_AGENT_IDS = new Set(["traecode", "minimax", "kiro-desktop", "codebuddy"]);

function normalizeGhosttyTerminalId(value) {
  if (value === null || value === undefined) return null;
  const text = String(value)
    .replace(/[\r\n\t]+/g, " ")
    .trim();
  if (!text || text.length > 160) return null;
  if (/^(error|unsupported|missing|miss)([-:]|$)/i.test(text)) return null;
  return text;
}

function normalizeLocalCodexProfileFields(input = {}, existing = null) {
  if (
    input.agentId !== "codex" ||
    (input.profileId || "local") !== "local" ||
    input.host ||
    input.wslDistro
  )
    return {};
  const candidateId = typeof input.codexProfileId === "string" ? input.codexProfileId.trim() : "";
  const existingId =
    existing && typeof existing.codexProfileId === "string" ? existing.codexProfileId : "";
  const profileId = isValidCodexProfileId(candidateId)
    ? candidateId
    : isValidCodexProfileId(existingId)
      ? existingId
      : DEFAULT_CODEX_PROFILE_ID;
  if (profileId === DEFAULT_CODEX_PROFILE_ID) return {};
  const profileLabel =
    normalizeProfileLabel(input.codexProfileLabel) ||
    normalizeProfileLabel(existing && existing.codexProfileLabel) ||
    profileId;
  return { codexProfileId: profileId, codexProfileLabel: profileLabel };
}

function normalizePositiveInteger(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function normalizeAssistantOutput(value) {
  if (typeof value !== "string") return null;
  const text = value
    .replace(/\r\n?/g, "\n")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally strips control characters from assistant output
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
  if (!text) return null;
  return text.length > ASSISTANT_OUTPUT_MAX ? text.slice(0, ASSISTANT_OUTPUT_MAX) : text;
}

function normalizeToolName(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > 160 || /[\0\r\n]/.test(text)) return null;
  return text;
}

function terminalIdentityChanged(existing, incoming) {
  if (!existing || !incoming) return false;
  const differs = (next, stored) => !!next && !!stored && String(next) !== String(stored);
  return (
    differs(incoming.sourcePid, existing.sourcePid) || differs(incoming.wtHwnd, existing.wtHwnd)
  );
}

function mergeOrcaPaneKey(orcaPaneKey, existing, event, incoming) {
  if (orcaPaneKey) return orcaPaneKey;
  if (SESSION_START_EVENTS.has(event)) return null;
  if (terminalIdentityChanged(existing, incoming)) return null;
  return (existing && existing.orcaPaneKey) || null;
}

function mergeHerdrPane(herdrPaneId, herdrSocket, existing, event, incoming, identityChanged) {
  if (herdrPaneId) return { herdrPaneId, herdrSocket: herdrSocket || null };
  if (
    identityChanged ||
    SESSION_START_EVENTS.has(event) ||
    terminalIdentityChanged(existing, incoming)
  ) {
    return { herdrPaneId: null, herdrSocket: null };
  }
  return {
    herdrPaneId: (existing && existing.herdrPaneId) || null,
    herdrSocket: (existing && existing.herdrPaneId && existing.herdrSocket) || null,
  };
}

function resolveAwaitingInputSinceStop(existing, event) {
  if (isDoneEvent(event)) return true;
  if (!event || COMPLETION_HOUSEKEEPING_EVENTS.has(event))
    return !!(existing && existing.awaitingInputSinceStop === true);
  return false;
}

function getCompletionTailWithoutProgress(session) {
  const events = Array.isArray(session && session.recentEvents) ? session.recentEvents : [];
  for (let i = events.length - 1; i >= 0; i--) {
    const entry = events[i];
    const event = entry && entry.event;
    if (isDoneEvent(event)) return entry;
    if (event == null || COMPLETION_HOUSEKEEPING_EVENTS.has(event)) continue;
    return null;
  }
  return null;
}

function hasCompletionTailWithoutProgress(session) {
  return !!getCompletionTailWithoutProgress(session);
}

function markCompletionTailPresented(recentEvents) {
  const copy = recentEvents.slice();
  for (let i = copy.length - 1; i >= 0; i--) {
    const entry = copy[i];
    const event = entry && entry.event;
    if (isDoneEvent(event)) {
      copy[i] = { ...entry, state: "attention" };
      break;
    }
    if (event == null || COMPLETION_HOUSEKEEPING_EVENTS.has(event)) continue;
    break;
  }
  return copy;
}

function shouldSuppressDuplicateCompletionVisual(existing, state, event) {
  if (state !== "attention" || !isDoneEvent(event)) return false;
  if (!existing || (existing.state !== "idle" && existing.state !== "sleeping")) return false;
  const completionTail = getCompletionTailWithoutProgress(existing);
  if (completionTail) return completionTail.state === "attention";
  return existing.awaitingInputSinceStop === true;
}

function shouldKeepExistingCompletionEventTail(existing, state, event) {
  return (
    state === "attention" &&
    existing &&
    (existing.state === "idle" || existing.state === "sleeping") &&
    isDoneEvent(event) &&
    hasCompletionTailWithoutProgress(existing)
  );
}

function shouldDropAntigravityPostStopToolUse(existing, state, event, agentId) {
  return (
    agentId === "antigravity-cli" &&
    event === "PostToolUse" &&
    state === "working" &&
    existing &&
    existing.awaitingInputSinceStop === true &&
    Number.isFinite(existing.lastStopAt)
  );
}

function getQwenSelfSubmitWindowMs() {
  const raw = process.env.CLAWD_QWEN_SELF_SUBMIT_WINDOW_MS;
  if (typeof raw !== "string" || !raw.trim()) return QWEN_SELF_SUBMIT_WINDOW_DEFAULT_MS;
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n) || n < 0 || n > QWEN_SELF_SUBMIT_WINDOW_MAX_MS) {
    return QWEN_SELF_SUBMIT_WINDOW_DEFAULT_MS;
  }
  return n;
}

function isQwenSelfSubmitFilterEnabled() {
  return process.env.CLAWD_QWEN_SELF_SUBMIT_FILTER !== "0";
}

function formatPidChain(pidChain) {
  return Array.isArray(pidChain) && pidChain.length ? `[${pidChain.join(">")}]` : "[]";
}

function describeSession(sessionId, session) {
  if (!session) return `sid=${sessionId} <deleted>`;
  const tracker = cloneSubagentTracker(session);
  return [
    `sid=${sessionId}`,
    `state=${session.state || "-"}`,
    `resume=${session.resumeState || "-"}`,
    `confirmed=${tracker.confirmedIds.size}`,
    `legacy=${tracker.legacyFloor ? 1 : 0}`,
    `recovered=${tracker.recoveredFloor ? 1 : 0}`,
    `live=${getSubagentVisualCount(tracker)}`,
    `agent=${session.agentId || "-"}`,
    `agentPid=${session.agentPid || "-"}`,
    `sourcePid=${session.sourcePid || "-"}`,
    `pidReachable=${session.pidReachable ? 1 : 0}`,
    `headless=${session.headless ? 1 : 0}`,
  ].join(" ");
}

function formatStdinDiag(diag) {
  if (!diag || typeof diag !== "object") return "";
  const bytes = Number.isFinite(diag.bytes) ? diag.bytes : "-";
  const durationMs = Number.isFinite(diag.durationMs) ? diag.durationMs : "-";
  const err =
    typeof diag.parseError === "string" && diag.parseError
      ? ` stdinErr="${diag.parseError
          // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally strips quotes, backslashes, and control characters from log diagnostic
          .replace(/["\\\u0000-\u001F\u007F-\u009F]/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 80)}"`
      : "";
  return ` stdin=bytes:${bytes},timeout:${diag.timedOut === true ? 1 : 0},ms:${durationMs}${err}`;
}

function isRemoteCodexCompletionEvent(srcAgentId, srcHost, event) {
  return (
    srcAgentId === "codex" && !!srcHost && (event === "Stop" || event === "event_msg:task_complete")
  );
}

function isAckPreservingHousekeepingEvent(srcAgentId, srcHost, event) {
  return srcAgentId === "codex" && !!srcHost && COMPLETION_HOUSEKEEPING_EVENTS.has(event);
}

function resolveIncomingAgentId(existing, incomingAgentId, incomingDefaulted) {
  const remembered = existing && existing.agentId ? existing.agentId : null;
  if (incomingDefaulted && remembered) return remembered;
  return incomingAgentId || remembered || null;
}

function normalizeContextUsage(value) {
  if (!value || typeof value !== "object") return null;
  const used = Number(value.used);
  const usedKnown = Number.isFinite(used) && used >= 0;
  const percent = Number(value.percent);
  const percentKnown = Number.isFinite(percent);
  if (!usedKnown && !percentKnown) return null;
  const out = {};
  if (usedKnown) out.used = used;
  const limit = Number(value.limit);
  if (Number.isFinite(limit) && limit > 0) out.limit = limit;
  if (percentKnown) out.percent = Math.max(0, Math.min(100, Math.round(percent)));
  if (
    value.source === "claude" ||
    value.source === "codex" ||
    value.source === "antigravity" ||
    value.source === "opencode" ||
    value.source === "workbuddy" ||
    value.source === "qoder"
  )
    out.source = value.source;
  return out;
}

function normalizeContextUsageOrigin(value) {
  return value === "claude-statusline" ||
    value === "claude-transcript" ||
    value === "opencode-statusline" ||
    value === "workbuddy-native" ||
    value === "qoder-native"
    ? value
    : null;
}

function isStatuslineOrigin(origin) {
  return origin === "claude-statusline" || origin === "opencode-statusline";
}

function resolveContextUsageUpdate(existing, incomingValue, incomingOriginValue) {
  const existingUsage = normalizeContextUsage(existing && existing.contextUsage);
  const existingOrigin = normalizeContextUsageOrigin(existing && existing.contextUsageOrigin);
  const incomingUsage = normalizeContextUsage(incomingValue);
  const incomingOrigin = normalizeContextUsageOrigin(incomingOriginValue);
  if (!incomingUsage) {
    return { contextUsage: existingUsage, contextUsageOrigin: existingOrigin };
  }
  if (isStatuslineOrigin(incomingOrigin)) {
    return { contextUsage: incomingUsage, contextUsageOrigin: incomingOrigin };
  }
  if (
    incomingOrigin === "claude-transcript" &&
    existingOrigin === "claude-statusline" &&
    existingUsage &&
    Number.isFinite(existingUsage.limit) &&
    existingUsage.limit > 0
  ) {
    const used = incomingUsage.used;
    return {
      contextUsage: {
        used,
        limit: existingUsage.limit,
        percent: Math.max(0, Math.min(100, Math.round((used / existingUsage.limit) * 100))),
        source: "claude",
      },
      contextUsageOrigin: "claude-statusline",
    };
  }
  return {
    contextUsage: incomingUsage,
    contextUsageOrigin: incomingOrigin,
  };
}

function normalizeSessionAutomationIdentity(value) {
  if (!value || typeof value !== "object") return null;
  if (
    typeof value.eligible !== "boolean" ||
    typeof value.reason !== "string" ||
    !value.reason.trim()
  ) {
    return Object.freeze({
      eligible: false,
      reason: "invalid-route-assessment",
    });
  }
  return Object.freeze({
    eligible: value.eligible === true,
    reason: value.reason.trim().slice(0, 120),
  });
}

function mergeSessionProcessMetadata(existing, incoming = {}, options = {}) {
  const replace = options.replace === true;
  const incomingPidChain =
    Array.isArray(incoming.pidChain) && incoming.pidChain.length ? incoming.pidChain.slice() : null;

  if (!replace) {
    return {
      sourcePid: incoming.sourcePid || (existing && existing.sourcePid) || null,
      wtHwnd: incoming.wtHwnd || (existing && existing.wtHwnd) || null,
      editor: incoming.editor || (existing && existing.editor) || null,
      pidChain: incomingPidChain || (existing && existing.pidChain) || null,
      agentPid: incoming.agentPid || (existing && existing.agentPid) || null,
      identityChanged: terminalIdentityChanged(existing, incoming),
    };
  }

  const sourcePid = incoming.sourcePid || null;
  const agentPid = incoming.agentPid || null;
  const editor = incoming.editor || null;
  const previousSourcePid = (existing && existing.sourcePid) || null;
  const previousAgentPid = (existing && existing.agentPid) || null;
  const identityChanged =
    !!existing && (previousSourcePid !== sourcePid || previousAgentPid !== agentPid);

  return {
    sourcePid,
    agentPid,
    editor,
    pidChain: incomingPidChain,
    wtHwnd: incoming.wtHwnd || (identityChanged ? null : (existing && existing.wtHwnd) || null),
    identityChanged,
  };
}

function resolveIncomingSessionTitle(existing, agentId, incomingTitle, incomingFromPrompt = false) {
  const normalized = normalizeTitle(incomingTitle);
  const existingTitle = (existing && existing.sessionTitle) || null;
  const existingFromPrompt = existingTitle
    ? !!(existing && existing.sessionTitleFromPrompt)
    : false;
  const fromPrompt = incomingFromPrompt === true;
  if (fromPrompt && existingTitle && !existingFromPrompt) {
    return { title: existingTitle, fromPrompt: existingFromPrompt };
  }
  if (FIRST_WINS_TITLE_AGENT_IDS.has(agentId)) {
    return existingTitle
      ? { title: existingTitle, fromPrompt: existingFromPrompt }
      : { title: normalized, fromPrompt: fromPrompt && !!normalized };
  }
  if (normalized) return { title: normalized, fromPrompt };
  return { title: existingTitle, fromPrompt: existingFromPrompt };
}

function isLocalClaudeExecutionSource(existing, opts) {
  return (
    opts.agentId === "claude-code" &&
    opts.agentIdDefaulted !== true &&
    (!existing || existing.agentId === "claude-code") &&
    (opts.profileId || (existing && existing.profileId) || "local") === "local" &&
    !(opts.host || (existing && existing.host)) &&
    !(opts.wslDistro || (existing && existing.wslDistro)) &&
    !(opts.headless || (existing && existing.headless)) &&
    !opts.subagentId
  );
}

function takeTrailingPermissionRequest(session) {
  const events = Array.isArray(session && session.recentEvents) ? session.recentEvents : null;
  if (!events || events.length === 0) return null;
  const last = events[events.length - 1];
  if (!last || last.event !== "PermissionRequest") return null;
  session.recentEvents = events.slice(0, -1);
  return last;
}

function logicalReminderState(state) {
  return state === "mini-alert" ? "notification" : state;
}

function isPendingPermissionConnectionLive(entry) {
  return !(entry.res && (entry.res.destroyed || entry.res.writableEnded));
}

function isBlockingPermissionEntry(entry) {
  return (
    !!entry &&
    entry.agentId !== "codex" &&
    !entry.isKiroDesktopNotify &&
    !entry.isClaudeTurnAskNotify &&
    !entry.headless &&
    !(entry.res && (entry.res.destroyed || entry.res.writableEnded))
  );
}

function createStateKernel(ctx) {
  const { SLEEP_SEQUENCE, STATE_PRIORITY, ONESHOT_STATES } = createStatePriorityConstants();
  const sessions = new Map();
  const codexSubagentPresentation = createCodexSubagentPresentation(sessions, () => Date.now());
  const qoderSubagentPresentation = createQoderSubagentPresentation(sessions, () => Date.now());
  const claudeToolPhases = createClaudeToolPhaseLedger();
  const sessionStateEnteredAt = new Map();
  const stableVisualPicker = createStableVisualPicker();

  const UPDATE_VISUAL_STATE_MAP = {
    checking: "thinking",
    available: "notification",
    downloading: "carrying",
  };

  const UPDATE_VISUAL_PRIORITY_MAP = {
    checking: STATE_PRIORITY.notification,
    available: STATE_PRIORITY.notification,
    downloading: STATE_PRIORITY.carrying,
  };

  const themeConfig = {
    theme: null,
    SVG_IDLE_FOLLOW: null,
    STATE_SVGS: {},
    STATE_BINDINGS: {},
    MIN_DISPLAY_MS: {},
    AUTO_RETURN_MS: {},
    DEEP_SLEEP_TIMEOUT: 0,
    YAWN_DURATION: 0,
    WAKE_DURATION: 0,
    DND_SKIP_YAWN: false,
    DND_SLEEP_TRANSITION_SVG: null,
    DND_SLEEP_TRANSITION_DURATION: 0,
    COLLAPSE_DURATION: 0,
    SLEEP_MODE: "full",
    DISPLAY_HINT_MAP: {},
    COMPLETION_VISUAL_MAP: {},
    HIT_BOXES: {},
    FILE_HIT_BOXES: {},
    WIDE_SVGS: new Set(),
    SLEEPING_SVGS: new Set(),
    hitboxRuntime: {
      hitBoxes: {},
      fileHitBoxes: {},
      wideSvgs: new Set(),
      sleepingSvgs: new Set(),
    },
    STATE_PRIORITY,
    ONESHOT_STATES,
    SLEEP_SEQUENCE,
  };

  const displayState = {
    currentState: "idle",
    displayRevision: 0,
    currentSvg: null,
    currentVisualSource: null,
    stateChangedAt: Date.now(),
    currentHitBox: null,
    pendingTimer: null,
    autoReturnTimer: null,
    pendingState: null,
    eyeResendTimer: null,
  };

  const updateVisual = {
    state: null,
    kind: null,
    svgOverride: null,
    priority: null,
  };

  let lastPendingAttentionIds = new Set();
  let lastSessionSnapshotSignature = null;
  let lastSessionSnapshot = null;
  let startupRecoveryActive = false;
  let startupRecoveryTimer = null;
  let staleCleanupTimer = null;

  const kernel = {
    ctx,
    sessions,
    codexSubagentPresentation,
    qoderSubagentPresentation,
    claudeToolPhases,
    sessionStateEnteredAt,
    stableVisualPicker,
    themeConfig,
    displayState,
    constants: {
      MAX_SESSIONS,
      ASSISTANT_OUTPUT_MAX,
      STARTUP_RECOVERY_MAX_MS,
      VISUAL_SOURCE_SETTINGS_PREVIEW,
      COMPLETION_HOUSEKEEPING_EVENTS,
      COMPLETION_CANCEL_EVENTS,
      SESSION_START_EVENTS,
      SESSION_END_EVENTS,
      STATE_PRIORITY,
      ONESHOT_STATES,
      SLEEP_SEQUENCE,
    },
    // Pure helpers
    normalizeGhosttyTerminalId,
    normalizeLocalCodexProfileFields,
    normalizePositiveInteger,
    normalizeAssistantOutput,
    normalizeToolName,
    terminalIdentityChanged,
    mergeOrcaPaneKey,
    mergeHerdrPane,
    resolveAwaitingInputSinceStop,
    getCompletionTailWithoutProgress,
    hasCompletionTailWithoutProgress,
    markCompletionTailPresented,
    shouldSuppressDuplicateCompletionVisual,
    shouldKeepExistingCompletionEventTail,
    shouldDropAntigravityPostStopToolUse,
    getQwenSelfSubmitWindowMs,
    isQwenSelfSubmitFilterEnabled,
    formatPidChain,
    describeSession,
    formatStdinDiag,
    isRemoteCodexCompletionEvent,
    isAckPreservingHousekeepingEvent,
    resolveIncomingAgentId,
    normalizeContextUsage,
    normalizeContextUsageOrigin,
    isStatuslineOrigin,
    resolveContextUsageUpdate,
    normalizeSessionAutomationIdentity,
    mergeSessionProcessMetadata,
    resolveIncomingSessionTitle,
    isLocalClaudeExecutionSource,
    takeTrailingPermissionRequest,
    logicalReminderState,
    isPendingPermissionConnectionLive,
    isBlockingPermissionEntry,
    deriveSessionBadge,
    // Controller slots populated by initState
    display: null,
    processDetector: null,
    kimiPermissions: null,
    codexLifecycle: null,
    completionGate: null,
    recapBridge: null,
    wakePoll: null,
    dnd: null,
    quotaFacade: null,
  };

  function completionVisualForHint(hint) {
    return typeof hint === "string" ? themeConfig.COMPLETION_VISUAL_MAP[hint] || null : null;
  }

  function pickDisplayHint(state, existing, incoming) {
    return pickDisplayHintWithMap(state, existing, incoming, themeConfig.DISPLAY_HINT_MAP);
  }

  function debugSession(msg) {
    if (typeof ctx.debugLog !== "function") return;
    try {
      ctx.debugLog(msg);
    } catch {}
  }

  function resolveHitBoxForSvg(svg) {
    return resolveHitBoxForSvgWithRuntime(svg, themeConfig.hitboxRuntime);
  }

  function refreshUpdateVisualOverride() {
    updateVisual.svgOverride =
      updateVisual.kind === "checking" &&
      themeConfig.theme &&
      themeConfig.theme.updateVisuals &&
      themeConfig.theme.updateVisuals.checking
        ? themeConfig.theme.updateVisuals.checking
        : null;
  }

  function refreshTheme() {
    const theme = ctx.theme;
    themeConfig.theme = theme;
    themeConfig.SVG_IDLE_FOLLOW = theme.states.idle[0];
    themeConfig.STATE_SVGS = { ...theme.states };
    themeConfig.STATE_BINDINGS = buildStateBindings(theme);
    stableVisualPicker.clear();
    // Sync back so settings-animation-overrides can resolve roam/fallback states
    theme._stateBindings = themeConfig.STATE_BINDINGS;
    if (theme.miniMode && theme.miniMode.states) {
      Object.assign(themeConfig.STATE_SVGS, theme.miniMode.states);
    }
    themeConfig.MIN_DISPLAY_MS = {
      ...theme.timings.minDisplay,
      executing: theme.timings.minDisplay.executing ?? theme.timings.minDisplay.working ?? 0,
    };
    themeConfig.AUTO_RETURN_MS = theme.timings.autoReturn;
    themeConfig.DEEP_SLEEP_TIMEOUT = theme.timings.deepSleepTimeout;
    themeConfig.YAWN_DURATION = theme.timings.yawnDuration;
    themeConfig.WAKE_DURATION = theme.timings.wakeDuration;
    themeConfig.DND_SKIP_YAWN = !!theme.timings.dndSkipYawn;
    themeConfig.DND_SLEEP_TRANSITION_SVG =
      typeof theme.timings.dndSleepTransitionSvg === "string" && theme.timings.dndSleepTransitionSvg
        ? theme.timings.dndSleepTransitionSvg.split(/[\\/]/).pop()
        : null;
    themeConfig.DND_SLEEP_TRANSITION_DURATION =
      Number.isFinite(theme.timings.dndSleepTransitionDuration) &&
      theme.timings.dndSleepTransitionDuration > 0
        ? Math.floor(theme.timings.dndSleepTransitionDuration)
        : 0;
    themeConfig.COLLAPSE_DURATION = theme.timings.collapseDuration || 0;
    themeConfig.SLEEP_MODE =
      theme.sleepSequence && theme.sleepSequence.mode === "direct" ? "direct" : "full";
    themeConfig.DISPLAY_HINT_MAP = theme.displayHintMap || {};
    themeConfig.COMPLETION_VISUAL_MAP = theme.completionVisualMap || {};
    themeConfig.hitboxRuntime = createHitboxRuntime(theme);
    themeConfig.HIT_BOXES = themeConfig.hitboxRuntime.hitBoxes;
    themeConfig.FILE_HIT_BOXES = themeConfig.hitboxRuntime.fileHitBoxes;
    themeConfig.WIDE_SVGS = themeConfig.hitboxRuntime.wideSvgs;
    themeConfig.SLEEPING_SVGS = themeConfig.hitboxRuntime.sleepingSvgs;

    displayState.currentHitBox = resolveHitBoxForSvg(displayState.currentSvg);
    refreshUpdateVisualOverride();
  }

  refreshTheme();

  function isOneshotDisabled(logicalState) {
    if (!ONESHOT_STATES.has(logicalState)) return false;
    if (typeof ctx.isOneshotDisabled !== "function") return false;
    try {
      return ctx.isOneshotDisabled(logicalState) === true;
    } catch {
      return false;
    }
  }

  function hasOwnVisualFiles(state) {
    return hasOwnVisualFilesWithBindings(themeConfig.STATE_BINDINGS, state);
  }

  function resolveVisualBinding(state) {
    if (state === "executing") return getSvgOverride(state);
    return resolveVisualBindingWithBindings(state, themeConfig.STATE_BINDINGS);
  }

  function clearPendingStateTimer() {
    if (!displayState.pendingTimer) return;
    clearTimeout(displayState.pendingTimer);
    displayState.pendingTimer = null;
    displayState.pendingState = null;
  }

  function setState(newState, svgOverride, options = {}) {
    return kernel.display.setState(newState, svgOverride, options);
  }

  function applyState(state, svgOverride, options = {}) {
    return kernel.display.applyState(state, svgOverride, options);
  }

  function shouldMuteMiniPostCompletionNotification(state, event, session) {
    return (
      !!ctx.miniMode &&
      state === "notification" &&
      event === "Notification" &&
      session &&
      session.awaitingInputSinceStop === true &&
      !kernel.kimiPermissions.hasPermissionAnimationLock()
    );
  }

  function getPendingAttentionIds() {
    const ids = new Set();
    for (const entry of ctx.pendingPermissions || []) {
      if (
        entry?.agentId !== "codex" ||
        !entry.sessionId ||
        entry.headless ||
        entry.host ||
        entry.wslDistro ||
        entry.platform === "wsl" ||
        (entry.profileId && entry.profileId !== "local") ||
        (entry.res && (entry.res.destroyed || entry.res.writableEnded))
      )
        continue;
      if (
        entry.isCodex === true ||
        entry.isCodexNotify === true ||
        entry.isCodexUserInputNotify === true
      )
        ids.add(entry.sessionId);
    }
    for (const id of ctx.getKiroDesktopPendingSessionIds?.() || []) {
      if (isLocalApprovalReminderSession(sessions.get(id))) ids.add(id);
    }
    for (const id of ctx.getCopilotTerminalWaitSessionIds?.() || []) {
      if (
        isTerminalWaitSession(sessions.get(id)) &&
        ctx.isAgentNotificationHookEnabled?.("copilot-cli") !== false
      )
        ids.add(id);
    }
    return ids;
  }

  function hasLivePendingPermissionForSession(sessionId, agentId) {
    return (ctx.pendingPermissions || []).some(
      (entry) =>
        entry &&
        entry.sessionId === sessionId &&
        entry.agentId === agentId &&
        isPendingPermissionConnectionLive(entry)
    );
  }

  function hasPendingClaudeInteractionForSession(sessionId) {
    return (ctx.pendingPermissions || []).some(
      (entry) =>
        entry &&
        entry.agentId === "claude-code" &&
        entry.sessionId === sessionId &&
        isPendingPermissionConnectionLive(entry)
    );
  }

  function getHudPendingAttentionIds() {
    const ids = getPendingAttentionIds();
    for (const entry of ctx.pendingPermissions || []) {
      if (!entry || entry.isClaudeTurnAskNotify !== true) continue;
      if (
        !entry.sessionId ||
        entry.headless ||
        entry.host ||
        entry.wslDistro ||
        entry.platform === "wsl" ||
        (entry.profileId && entry.profileId !== "local") ||
        !isPendingPermissionConnectionLive(entry)
      )
        continue;
      ids.add(entry.sessionId);
    }
    return ids;
  }

  function hasPendingReminderAttention() {
    return [...getPendingAttentionIds()].some(
      (id) =>
        isLocalApprovalReminderSession(sessions.get(id)) || isTerminalWaitSession(sessions.get(id))
    );
  }

  function projectPendingAttention(ids = getPendingAttentionIds()) {
    const projected = qoderSubagentPresentation.project(codexSubagentPresentation.project(ids));
    const reminders = [...ids].filter(
      (id) =>
        isLocalApprovalReminderSession(sessions.get(id)) || isTerminalWaitSession(sessions.get(id))
    );
    if (!reminders.length) return projected;
    const result = new Map(projected);
    for (const id of reminders)
      result.set(id, { ...sessions.get(id), state: "notification", displayHint: null });
    return result;
  }

  function getPetPresentationOptions() {
    return {
      sessionHudHideActiveCodexEphemeral: ctx.sessionHudHideActiveCodexEphemeral === true,
      pendingPermissionSessionIds: new Set(
        (ctx.pendingPermissions || []).filter(Boolean).map((entry) => entry.sessionId)
      ),
    };
  }

  function getPetPresentationSessions(source = sessions) {
    const options = getPetPresentationOptions();
    if (!options.sessionHudHideActiveCodexEphemeral) return source;
    let projected = source;
    for (const [id, session] of source) {
      if (!shouldHideActiveCodexEphemeral(id, session, options)) continue;
      if (projected === source) projected = new Map(source);
      projected.delete(id);
    }
    return projected;
  }

  function isPassivePetPresentation() {
    return (
      SLEEP_SEQUENCE.has(displayState.currentState) ||
      ["mini-idle", "mini-sleep", "mini-peek", "mini-peek-hold", "mini-sleep-peek"].includes(
        displayState.currentState
      )
    );
  }

  function resolveDisplayState() {
    return resolveDisplayStateFromSessions(getPetPresentationSessions(projectPendingAttention()), {
      statePriority: STATE_PRIORITY,
      compacting: kernel.codexLifecycle.hasCodexCompactionVisual(),
      permissionLocked: kernel.kimiPermissions.hasPermissionAnimationLock(),
      updateVisualState: updateVisual.state,
      updateVisualPriority: updateVisual.priority,
    });
  }

  function setUpdateVisualState(kind) {
    if (!kind) {
      updateVisual.state = null;
      updateVisual.kind = null;
      updateVisual.svgOverride = null;
      updateVisual.priority = null;
      return null;
    }
    updateVisual.kind = kind;
    updateVisual.state = UPDATE_VISUAL_STATE_MAP[kind] || kind;
    updateVisual.priority =
      UPDATE_VISUAL_PRIORITY_MAP[kind] || getStatePriority(updateVisual.state, STATE_PRIORITY);
    refreshUpdateVisualOverride();
    return updateVisual.state;
  }

  function getSvgOverride(state) {
    return getSvgOverrideWithDeps(state, {
      updateVisualState: updateVisual.state,
      updateVisualSvgOverride: updateVisual.svgOverride,
      idleFollowSvg: themeConfig.SVG_IDLE_FOLLOW,
      idleDefaultVisual:
        typeof ctx.getIdleVisualChoice === "function" ? ctx.getIdleVisualChoice() : null,
      sessions: getPetPresentationSessions(projectPendingAttention()),
      displayHintMap: themeConfig.DISPLAY_HINT_MAP,
      theme: themeConfig.theme,
      stateSvgs: themeConfig.STATE_SVGS,
      pickVisualFile: stableVisualPicker.pick,
    });
  }

  function getReminderReselectionOptions(state = resolveDisplayState()) {
    return logicalReminderState(state) === "notification" && hasPendingReminderAttention()
      ? { muteNotificationSound: true }
      : {};
  }

  function resolveSoundOptionsForState(state) {
    const logicalState = logicalReminderState(state);
    if (logicalState !== "notification") return {};
    let sawNotificationSession = false;
    for (const [, session] of sessions) {
      if (!session || session.headless || session.state !== "notification") continue;
      sawNotificationSession = true;
      if (session.muteNotificationSound !== true) return {};
    }
    return sawNotificationSession ? { muteNotificationSound: true } : {};
  }

  function normalizeApplyStateOptions(state, options = {}) {
    const derived = resolveSoundOptionsForState(state);
    return {
      ...options,
      muteNotificationSound:
        options.muteNotificationSound === true || derived.muteNotificationSound === true,
    };
  }

  function applyResolvedDisplayState(options) {
    const resolved = resolveDisplayState();
    const applyOptions = options ?? getReminderReselectionOptions(resolved);
    applyState(resolved, getSvgOverride(resolved), applyOptions);
    kernel.kimiPermissions.maybeSendKimiPulse(resolved);
  }

  function playWakeTransitionOrResolve() {
    if (themeConfig.SLEEP_MODE === "direct" && !hasOwnVisualFiles("waking")) {
      applyResolvedDisplayState();
      return;
    }
    applyState("waking");
  }

  function scheduleAutoReturn(state) {
    displayState.autoReturnTimer = setTimeout(() => {
      displayState.autoReturnTimer = null;
      if (ctx.miniMode) {
        if (
          !ctx.doNotDisturb &&
          hasPendingReminderAttention() &&
          resolveDisplayState() === "notification"
        ) {
          applyResolvedDisplayState();
          return;
        }
        if (ctx.mouseOverPet && !ctx.doNotDisturb) {
          if (state === "mini-peek") {
            ctx.miniPeeked = true;
            applyState(hasOwnVisualFiles("mini-peek-hold") ? "mini-peek-hold" : "mini-idle");
          } else {
            ctx.miniPeekIn();
            applyState("mini-peek");
          }
        } else {
          applyState(ctx.doNotDisturb ? "mini-sleep" : "mini-idle");
        }
      } else {
        applyResolvedDisplayState();
      }
    }, themeConfig.AUTO_RETURN_MS[state]);
  }

  function shouldAutoClearDetachedSession(session, badge) {
    return shouldAutoClearDetachedSessionWithDeps(session, badge, {
      sessionHudCleanupDetached: ctx.sessionHudCleanupDetached === true,
      isProcessAlive: kernel.processDetector.isProcessAlive,
    });
  }

  function getSessionAliases() {
    if (typeof ctx.getSessionAliases !== "function") return {};
    const aliases = ctx.getSessionAliases();
    return aliases && typeof aliases === "object" && !Array.isArray(aliases) ? aliases : {};
  }

  function resolveSessionStateEnteredAt(id, effectiveState, session) {
    const baseState = (session && session.state) || "idle";
    const resolvedEffective = effectiveState || baseState;
    let record = sessionStateEnteredAt.get(id);
    if (!record) {
      const initialAt = Number.isFinite(session && session.updatedAt)
        ? session.updatedAt
        : Date.now();
      record = {
        baseState,
        baseEnteredAt: initialAt,
        overlayState: resolvedEffective !== baseState ? resolvedEffective : null,
        overlayEnteredAt: resolvedEffective !== baseState ? Date.now() : null,
      };
      sessionStateEnteredAt.set(id, record);
      return record.overlayState ? record.overlayEnteredAt : record.baseEnteredAt;
    }
    if (record.baseState !== baseState) {
      record.baseState = baseState;
      record.baseEnteredAt = Date.now();
    }
    if (resolvedEffective !== baseState) {
      if (record.overlayState !== resolvedEffective) {
        record.overlayState = resolvedEffective;
        record.overlayEnteredAt = Date.now();
      }
      return record.overlayEnteredAt;
    }
    record.overlayState = null;
    record.overlayEnteredAt = null;
    return record.baseEnteredAt;
  }

  function buildSessionSnapshot() {
    const pendingAttentionIds = getPendingAttentionIds();
    const hudPendingAttentionIds = getHudPendingAttentionIds();
    const projected = projectPendingAttention(pendingAttentionIds);
    return buildSessionSnapshotFromSessions(sessions, {
      getSessionPresentation: (id) => ({
        effectiveState: projected.get(id)?.state,
        activeSubagentCount:
          sessions.get(id)?.agentId === "qoder"
            ? qoderSubagentPresentation.count(id)
            : codexSubagentPresentation.count(id),
        pendingAttention: hudPendingAttentionIds.has(id),
      }),
      t: ctx.t,
      sessionAliases: getSessionAliases(),
      claudeConfigDirs:
        typeof ctx.getClaudeConfigDirs === "function" ? ctx.getClaudeConfigDirs() : [],
      getAgentIconUrl,
      resolveAgentDisplayName: ctx.resolveAgentDisplayName,
      statePriority: STATE_PRIORITY,
      sessionHudCleanupDetached: ctx.sessionHudCleanupDetached === true,
      sessionHudHideCompletedCodexEphemeral: ctx.sessionHudHideCompletedCodexEphemeral === true,
      sessionHudHideActiveCodexEphemeral: ctx.sessionHudHideActiveCodexEphemeral === true,
      pendingPermissionSessionIds: new Set(
        (ctx.pendingPermissions || []).filter(Boolean).map((entry) => entry.sessionId)
      ),
      resolveStateEnteredAt: resolveSessionStateEnteredAt,
      focusHostPlatform: ctx.focusHostPlatform || process.platform,
      isProcessAlive: kernel.processDetector.isProcessAlive,
      accountQuota: kernel.quotaFacade.getAccountQuotaSnapshot({
        mergeSources: ctx.quotaMergeSources === true,
      }),
      sessionAutomationRecords:
        typeof ctx.getSessionAutomationRecords === "function"
          ? ctx.getSessionAutomationRecords()
          : [],
      permissionAutomationMode:
        typeof ctx.getPermissionAutomationMode === "function"
          ? ctx.getPermissionAutomationMode()
          : "off",
    });
  }

  function getActiveSessionAliasKeys() {
    return getActiveSessionAliasKeysFromSessions(sessions);
  }

  function broadcastSessionSnapshot(snapshot) {
    if (typeof ctx.broadcastSessionSnapshot !== "function") return;
    try {
      ctx.broadcastSessionSnapshot(snapshot);
    } catch {}
  }

  function emitSessionSnapshot(options = {}) {
    const force = !!options.force;
    const snapshot = buildSessionSnapshot();
    const signature = sessionSnapshotSignature(snapshot);
    const changed = force || signature !== lastSessionSnapshotSignature;
    lastSessionSnapshot = snapshot;
    if (changed) {
      lastSessionSnapshotSignature = signature;
      broadcastSessionSnapshot(snapshot);
    }
    return { changed, snapshot };
  }

  function getLastSessionSnapshot() {
    if (!lastSessionSnapshot) lastSessionSnapshot = buildSessionSnapshot();
    return lastSessionSnapshot;
  }

  function resolvePidReachable(existing, agentPid, sourcePid) {
    if (agentPid && kernel.processDetector.isProcessAlive(agentPid)) return true;
    if (sourcePid && kernel.processDetector.isProcessAlive(sourcePid)) return true;
    return existing ? !!existing.pidReachable : false;
  }

  function evictOldestSessionIfNeeded(sessionId) {
    if (sessions.has(sessionId) || sessions.size < MAX_SESSIONS) return;
    let oldestId = null;
    let oldestTime = Infinity;
    for (const [id, s] of sessions) {
      if (s && s.requiresCompletionAck === true) continue;
      if (s.updatedAt < oldestTime) {
        oldestTime = s.updatedAt;
        oldestId = id;
      }
    }
    if (!oldestId) {
      for (const [id, s] of sessions) {
        if (s.updatedAt < oldestTime) {
          oldestTime = s.updatedAt;
          oldestId = id;
        }
      }
    }
    if (oldestId)
      kernel.completionGate.deleteSessionWithCompletionCleanup(oldestId, "max-sessions-evict");
  }

  function reconcileAckFlag(sessionId, srcAgentId, srcHost, event) {
    const entry = sessions.get(sessionId);
    if (!entry) return;
    if (isRemoteCodexCompletionEvent(srcAgentId, srcHost, event)) {
      entry.requiresCompletionAck = true;
    } else if (
      entry.requiresCompletionAck &&
      !isAckPreservingHousekeepingEvent(srcAgentId, srcHost, event)
    ) {
      entry.requiresCompletionAck = false;
    }
  }

  function ackSessionCompletion(sessionId) {
    const id = typeof sessionId === "string" ? sessionId : "";
    if (!id) return false;
    const session = sessions.get(id);
    if (!session) return false;
    if (session.requiresCompletionAck !== true) return false;
    session.requiresCompletionAck = false;
    session.ackedAt = Date.now();
    emitSessionSnapshot({ force: true });
    return true;
  }

  function updateSessionFocusMetadata(sessionId, opts = {}) {
    const id = typeof sessionId === "string" ? sessionId : "";
    if (!id) return false;
    const session = sessions.get(id);
    if (!session) return false;
    const expectedSourcePid = normalizePositiveInteger(opts.sourcePid);
    if (expectedSourcePid && normalizePositiveInteger(session.sourcePid) !== expectedSourcePid)
      return false;
    const ghosttyTerminalId = normalizeGhosttyTerminalId(opts.ghosttyTerminalId);
    if (!ghosttyTerminalId) return false;
    session.ghosttyTerminalId = ghosttyTerminalId;
    return true;
  }

  function touchSessionActivity(sessionId, opts = {}) {
    const id = typeof sessionId === "string" ? sessionId : "";
    if (!id) return false;
    const session = sessions.get(id);
    if (!session) return false;
    const expectedAgentId = typeof opts.agentId === "string" ? opts.agentId : null;
    if (expectedAgentId && session.agentId !== expectedAgentId) return false;
    const expectedProfileId = typeof opts.profileId === "string" ? opts.profileId : null;
    if (expectedProfileId && (session.profileId || "local") !== expectedProfileId) return false;
    if (opts.localOnly === true && (session.host || session.headless)) return false;
    if (session.requiresCompletionAck === true) return false;

    const now = Number.isFinite(opts.now) ? opts.now : Date.now();
    const reviveIdle = opts.reviveIdle === true && session.state === "idle";
    if (reviveIdle && opts.onlyWorkingTimeout === true) {
      if (!Number.isFinite(session.codexWorkingTimeoutAt)) return false;
      const decision = getStaleSessionDecision(
        {
          ...session,
          state: opts.activityState === "thinking" ? "thinking" : "working",
          updatedAt: now,
          ackedAt: 0,
        },
        {
          now: Date.now(),
          isProcessAlive: kernel.processDetector.isProcessAlive,
          deriveSessionBadge,
          shouldAutoClearDetachedSession,
          staleConfig: typeof ctx.getStaleConfig === "function" ? ctx.getStaleConfig() : null,
        }
      );
      if (decision.action) return false;
    }
    if (session.agentId === "codex")
      kernel.codexLifecycle.cancelCodexExitProbe(id, "session-activity");
    session.updatedAt = now;
    if (reviveIdle) {
      session.state = opts.activityState === "thinking" ? "thinking" : "working";
      delete session.codexWorkingTimeoutAt;
      delete session.codexWorkingTimeoutActivityAt;
      session.displayHint = null;
      session.subagentTracker = clearSubagentTracker(cloneSubagentTracker(session));
      const resolved = resolveDisplayState();
      setState(resolved, getSvgOverride(resolved));
    }
    emitSessionSnapshot();
    return true;
  }

  function updateSessionMetadata(sessionId, opts = {}) {
    return updateSessionMetadataWithDeps(
      {
        sessions,
        codexSessionTurnIds: kernel.codexLifecycle.codexSessionTurnIds,
        debugSession,
        normalizeContextUsage,
        resolveContextUsageUpdate,
        normalizeContextUsageOrigin,
        emitSessionSnapshot,
      },
      sessionId,
      opts
    );
  }

  function observeClaudeToolPhase(sessionId, event, opts = {}) {
    const existing = sessions.get(sessionId);
    const phaseAgentId = resolveIncomingAgentId(existing, opts.agentId, opts.agentIdDefaulted);
    const allowThinking = !(
      phaseAgentId !== "claude-code" ||
      !existing ||
      opts.subagentId ||
      opts.headless ||
      existing.headless ||
      ctx.doNotDisturb ||
      (ctx.pendingPermissions || []).some(
        (perm) =>
          perm &&
          perm.res &&
          perm.sessionId === sessionId &&
          perm.agentId === "claude-code" &&
          !(
            ["PostToolUse", "PostToolUseFailure"].includes(event) &&
            typeof opts.toolUseId === "string" &&
            opts.toolUseId &&
            !perm.subagentId &&
            perm.toolUseId === opts.toolUseId
          )
      )
    );
    if (event === "PostToolBatch" && !allowThinking) return { accept: false };
    if (phaseAgentId !== "claude-code") return { accept: true };
    const confirmedNativeChildEnd =
      opts.subagentLifecycleSource === "native" &&
      (event === "SubagentStop" || event === "SessionEnd") &&
      existing &&
      existing.subagentTracker &&
      existing.subagentTracker.confirmedIds instanceof Set &&
      existing.subagentTracker.confirmedIds.has(normalizeChildId(opts.subagentId));
    return claudeToolPhases.observe({
      sessionId,
      event,
      toolUseId: opts.toolUseId,
      toolUseIds: opts.batchToolUseIds,
      promptId: opts.claudePromptId,
      subagentId: opts.subagentId,
      subagentLifecycleSource: opts.subagentLifecycleSource,
      allowThinking,
      confirmedNativeChildEnd,
    });
  }

  function restoreSessionFromLease(lease) {
    if (!lease || typeof lease !== "object") return false;
    const rawSessionId = typeof lease.sessionId === "string" ? lease.sessionId : "";
    const agentId = typeof lease.agentId === "string" ? lease.agentId : "";
    if (
      !rawSessionId ||
      rawSessionId === "default" ||
      agentId !== "claude-code" ||
      lease.active !== true
    )
      return false;
    if (!Number.isFinite(lease.eventAt) || lease.eventAt <= 0 || lease.validUntil !== null)
      return false;
    if (lease.state !== "thinking" && lease.state !== "working" && lease.state !== "juggling")
      return false;
    const sessionIdentity = resolveSessionIdentity(rawSessionId, "local");
    const sessionId = sessionIdentity.sessionId;
    if (sessions.has(sessionId)) return false;
    if (sessions.size >= MAX_SESSIONS) return false;
    const pid = Number.isInteger(lease.pid) && lease.pid > 0 ? lease.pid : null;
    const sourcePid =
      Number.isInteger(lease.sourcePid) && lease.sourcePid > 0 ? lease.sourcePid : null;
    if (!pid && !sourcePid) return false;
    const restoredAt = Date.now();
    sessions.set(sessionId, {
      state: lease.state,
      updatedAt: restoredAt,
      displayHint: null,
      sourcePid,
      wtHwnd: null,
      cwd: typeof lease.cwd === "string" ? lease.cwd : "",
      editor: null,
      pidChain: null,
      tmuxSocket: null,
      tmuxClient: null,
      orcaPaneKey: null,
      agentPid: pid,
      agentId,
      profileId: sessionIdentity.profileId,
      rawSessionId: sessionIdentity.rawSessionId,
      host: null,
      wslDistro: null,
      claudeConfigDir: typeof lease.claudeConfigDir === "string" ? lease.claudeConfigDir : null,
      headless: false,
      platform: null,
      model: null,
      provider: null,
      codexOriginator: null,
      codexSource: null,
      ghosttyTerminalId: null,
      sessionTitle: typeof lease.title === "string" ? lease.title : null,
      sessionTitleFromPrompt: false,
      contextUsage: null,
      contextUsageOrigin: null,
      antigravityQuota: null,
      claudeQuota: null,
      metadataUpdatedAt: null,
      assistantLastOutput: null,
      assistantLastOutputTruncated: false,
      lastToolName: null,
      transcriptPath: null,
      recentEvents: [],
      pidReachable: true,
      resumeState: null,
      awaitingInputSinceStop: false,
      muteNotificationSound: false,
      subagentTracker: {
        confirmedIds: new Set(),
        legacyFloor: false,
        recoveredFloor: lease.state === "juggling",
      },
      startupRecovered: true,
      recoveryEventAt: lease.eventAt,
      recoveryValidUntil: lease.validUntil,
    });
    sessionStateEnteredAt.set(sessionId, {
      baseState: lease.state,
      baseEnteredAt: restoredAt,
      overlayState: null,
      overlayEnteredAt: null,
    });
    lastSessionSnapshot = null;
    lastSessionSnapshotSignature = null;
    return true;
  }

  function cleanStaleSessions() {
    const now = Date.now();
    let changed = false;
    let snapshotRefreshNeeded = kernel.quotaFacade.prune();
    codexSubagentPresentation.prune();
    if (codexSubagentPresentation.consumeExpirationChange()) changed = true;
    qoderSubagentPresentation.prune();
    const qoderActivityExpired = qoderSubagentPresentation.consumeExpirationChange();
    kernel.codexLifecycle.pruneDeferredCodexCompletionCues();
    const staleConfig = typeof ctx.getStaleConfig === "function" ? ctx.getStaleConfig() : null;
    const pendingApprovalSessionIds = ctx.getKiroDesktopPendingSessionIds?.() || new Set();
    const terminalWaitSessionIds = ctx.getCopilotTerminalWaitSessionIds?.() || new Set();
    for (const [id, s] of sessions) {
      const childActivityAt = codexSubagentPresentation.lastActivity(id);
      const staleSession =
        childActivityAt === null
          ? s
          : {
              ...s,
              state: "working",
              updatedAt: Math.max(s.updatedAt || 0, childActivityAt),
            };
      const hasPendingClaudeInteraction =
        hasPendingClaudeInteractionForSession(id) ||
        (typeof ctx.hasPendingClaudeTurnAskReminder === "function" &&
          ctx.hasPendingClaudeTurnAskReminder(id) === true);
      const decision = getStaleSessionDecision(staleSession, {
        now,
        isProcessAlive: kernel.processDetector.isProcessAlive,
        deriveSessionBadge,
        shouldAutoClearDetachedSession,
        staleConfig,
        hasPendingClaudeInteraction,
        hasPendingApprovalReminder:
          (isLocalApprovalReminderSession(s) && pendingApprovalSessionIds.has(id)) ||
          (isTerminalWaitSession(s) && terminalWaitSessionIds.has(id)),
        hasReplyableCompletionMapping:
          typeof ctx.hasReplyableCompletionMapping === "function"
            ? (session) => ctx.hasReplyableCompletionMapping(id, session)
            : null,
      });

      if (decision.snapshotRefreshNeeded) snapshotRefreshNeeded = true;

      if (decision.action === "delete") {
        if (
          s.agentId === "qoder" &&
          (decision.reason === "unreachable" || decision.reason === "no-source") &&
          qoderSubagentPresentation.has(id)
        )
          continue;
        const badgeSuffix = decision.reason === "detached-ended" ? ` badge=${decision.badge}` : "";
        debugSession(`stale-delete ${decision.reason} ${describeSession(id, s)}${badgeSuffix}`);
        if (s && s.agentId === "codex")
          kernel.codexLifecycle.cancelCodexExitProbe(id, `stale-delete-${decision.reason}`);
        if (s && s.agentId === "kimi-cli")
          kernel.kimiPermissions.disposeKimiSessionState(id, "kimi-session-disposed");
        if (s && s.agentId && typeof ctx.onSessionAutomationLifecycleEnd === "function") {
          ctx.onSessionAutomationLifecycleEnd({
            agentId: s.agentId,
            sessionId: id,
            reason: `stale-delete-${decision.reason}`,
          });
        }
        kernel.completionGate.deleteSessionWithCompletionCleanup(
          id,
          `stale-delete-${decision.reason}`
        );
        changed = true;
        continue;
      }

      if (decision.action === "idle") {
        kernel.codexLifecycle.releaseCodexCompaction(id);
        debugSession(`stale-idle ${decision.reason} ${describeSession(id, s)}`);
        if (s.agentId === "codex" && decision.reason === "working-timeout") {
          s.codexWorkingTimeoutAt = now;
          s.codexWorkingTimeoutActivityAt = s.updatedAt;
        }
        s.state = "idle";
        s.displayHint = null;
        s.subagentTracker = clearSubagentTracker(cloneSubagentTracker(s));
        s.claudeBackgroundSubagentHoldAt = null;
        kernel.completionGate.cancelCompletionDebounce(id, `stale-idle-${decision.reason}`);
        kernel.completionGate.cancelClaudeTranscriptCompletionProbe(
          id,
          `stale-idle-${decision.reason}`
        );
        if (decision.updateTimestamp) s.updatedAt = now;
        changed = true;
      }
    }
    if (changed && sessions.size === 0) {
      setState("idle", getSvgOverride("idle"));
    } else if (changed) {
      const resolved = resolveDisplayState();
      setState(resolved, getSvgOverride(resolved));
    }
    if (!changed && qoderActivityExpired) refreshSubagentPresentation();
    else if (changed || snapshotRefreshNeeded) emitSessionSnapshot();

    if (startupRecoveryActive && sessions.size === 0) {
      kernel.processDetector.detectRunningAgentProcesses((found) => {
        if (!found) {
          endStartupRecovery();
        }
      });
    }
  }

  function dismissSession(sessionId) {
    const id = typeof sessionId === "string" ? sessionId : "";
    if (!id) return false;
    kernel.codexLifecycle.forgetCodexProcessExit(id);
    const session = sessions.get(id);
    if (!session) return false;
    if (session.agentId === "codex")
      kernel.codexLifecycle.cancelCodexExitProbe(id, "session-hidden");
    kernel.completionGate.deleteSessionWithCompletionCleanup(id, "session-hidden");
    if (session.agentId === "kimi-cli")
      kernel.kimiPermissions.disposeKimiSessionState(id, "kimi-session-hidden");
    const resolved = resolveDisplayState();
    setState(resolved, getSvgOverride(resolved));
    emitSessionSnapshot({ force: true });
    return true;
  }

  function clearPermissionNotification(sessionId, options = {}) {
    const id = typeof sessionId === "string" ? sessionId : "";
    if (!id) return false;

    let changed = false;
    const session = sessions.get(id);
    if (
      options.permissionSource &&
      isLocalClaudeExecutionSource(session, options.permissionSource) &&
      options.behavior !== "allow"
    ) {
      claudeToolPhases.suppressExecution(id);
      if (session && session.state === "executing") {
        session.state = "working";
        changed = true;
      }
    }
    if (options.hasPendingForSession === true) {
      if (changed) {
        const resolved = resolveDisplayState();
        setState(resolved, getSvgOverride(resolved), resolveSoundOptionsForState(resolved));
        emitSessionSnapshot({ force: true });
      }
      return changed;
    }
    if (session) {
      const trailingPermission = takeTrailingPermissionRequest(session);
      if (session.state === "notification") {
        session.state = "idle";
        session.displayHint = null;
        session.resumeState = null;
        changed = true;
      } else if (
        session.state === "idle" &&
        trailingPermission &&
        isWorkingLikeState(trailingPermission.state)
      ) {
        session.state =
          trailingPermission.state === "executing" ? "working" : trailingPermission.state;
        changed = true;
      }
      if (trailingPermission) {
        session.updatedAt = Date.now();
        changed = true;
      } else if (changed) {
        session.updatedAt = Date.now();
      }
    }

    applyResolvedDisplayState();
    if (changed) emitSessionSnapshot({ force: true });
    return changed;
  }

  function clearSessionsByAgent(agentId) {
    if (agentId === "codex") kernel.codexLifecycle.codexProcessExitRecovery.clear();
    if (!agentId) return 0;
    if (agentId === "claude-code") claudeToolPhases.clear();
    let removed = 0;
    for (const [id, s] of sessions) {
      if (s && s.agentId === agentId) {
        if (agentId === "codex") kernel.codexLifecycle.cancelCodexExitProbe(id, "clear-sessions");
        kernel.completionGate.deleteSessionWithCompletionCleanup(id, "clear-sessions");
        if (agentId === "kimi-cli")
          kernel.kimiPermissions.disposeKimiSessionState(id, "kimi-clear-sessions");
        removed++;
      }
    }
    if (agentId === "kimi-cli") {
      removed += kernel.kimiPermissions.clearOrphanKimiPermissions();
    }
    if (agentId === "qoder") qoderSubagentPresentation.clear();
    if (removed > 0) {
      const resolved = resolveDisplayState();
      setState(resolved, getSvgOverride(resolved));
      emitSessionSnapshot();
    }
    return removed;
  }

  function startStaleCleanup() {
    if (staleCleanupTimer) return;
    staleCleanupTimer = setInterval(cleanStaleSessions, 10000);
  }

  function stopStaleCleanup() {
    if (staleCleanupTimer) {
      clearInterval(staleCleanupTimer);
      staleCleanupTimer = null;
    }
  }

  function refreshPendingAttention() {
    const ids = getPendingAttentionIds();
    const addedIds = [...ids].filter((id) => !lastPendingAttentionIds.has(id));
    const changed = ids.size !== lastPendingAttentionIds.size || addedIds.length > 0;
    const notificationCue = addedIds.some((id) => !isTerminalWaitSession(sessions.get(id)));
    lastPendingAttentionIds = ids;
    const otherPending = (ctx.pendingPermissions || []).some(isBlockingPermissionEntry);
    if (
      changed &&
      !otherPending &&
      !isSettingsPreviewVisual() &&
      (!ONESHOT_STATES.has(displayState.currentState) ||
        displayState.currentState === "notification" ||
        displayState.currentState === "attention")
    ) {
      const resolved = resolveDisplayState();
      const options = notificationCue
        ? { notificationCue: true }
        : getReminderReselectionOptions(resolved);
      setState(resolved, getSvgOverride(resolved), options);
    }
    return emitSessionSnapshot();
  }

  function refreshSubagentPresentation() {
    if (
      !isSettingsPreviewVisual() &&
      (!ONESHOT_STATES.has(displayState.currentState) || displayState.currentState === "attention")
    ) {
      const resolved = resolveDisplayState();
      setState(resolved, getSvgOverride(resolved));
    }
    emitSessionSnapshot();
  }

  function updateQoderSubagentActivity(parentId, input) {
    const changed = qoderSubagentPresentation.update(parentId, input);
    if (changed) refreshSubagentPresentation();
    return changed;
  }

  function refreshPetPresentation() {
    const resolved = resolveDisplayState();
    if (resolved === "idle" && isPassivePetPresentation()) return;
    setState(resolved, getSvgOverride(resolved));
  }

  function startStartupRecovery() {
    startupRecoveryActive = true;
    startupRecoveryTimer = setTimeout(() => {
      startupRecoveryActive = false;
      startupRecoveryTimer = null;
    }, STARTUP_RECOVERY_MAX_MS);
  }

  function endStartupRecovery() {
    if (!startupRecoveryActive) return;
    startupRecoveryActive = false;
    if (startupRecoveryTimer) {
      clearTimeout(startupRecoveryTimer);
      startupRecoveryTimer = null;
    }
  }

  function getCurrentState() {
    return displayState.currentState;
  }
  function getDisplayRevision() {
    return displayState.displayRevision;
  }
  function getCurrentSvg() {
    return displayState.currentSvg;
  }
  function isSettingsPreviewVisual() {
    return displayState.currentVisualSource === VISUAL_SOURCE_SETTINGS_PREVIEW;
  }
  function getCurrentHitBox() {
    return displayState.currentHitBox;
  }
  function getStartupRecoveryActive() {
    return startupRecoveryActive;
  }

  function cleanupKernelState() {
    lastPendingAttentionIds.clear();
    codexSubagentPresentation.clear();
    qoderSubagentPresentation.clear();
    if (displayState.pendingTimer) clearTimeout(displayState.pendingTimer);
    displayState.pendingTimer = null;
    displayState.pendingState = null;
    claudeToolPhases.clear();
    if (displayState.autoReturnTimer) clearTimeout(displayState.autoReturnTimer);
    displayState.autoReturnTimer = null;
    if (displayState.eyeResendTimer) clearTimeout(displayState.eyeResendTimer);
    displayState.eyeResendTimer = null;
    if (startupRecoveryTimer) clearTimeout(startupRecoveryTimer);
    startupRecoveryTimer = null;
    stopStaleCleanup();
  }

  Object.assign(kernel, {
    completionVisualForHint,
    pickDisplayHint,
    debugSession,
    resolveHitBoxForSvg,
    refreshTheme,
    refreshUpdateVisualOverride,
    isOneshotDisabled,
    hasOwnVisualFiles,
    resolveVisualBinding,
    clearPendingStateTimer,
    setState,
    applyState,
    shouldMuteMiniPostCompletionNotification,
    getPendingAttentionIds,
    hasLivePendingPermissionForSession,
    hasPendingClaudeInteractionForSession,
    getHudPendingAttentionIds,
    hasPendingReminderAttention,
    projectPendingAttention,
    getPetPresentationOptions,
    getPetPresentationSessions,
    isPassivePetPresentation,
    resolveDisplayState,
    setUpdateVisualState,
    getSvgOverride,
    getReminderReselectionOptions,
    resolveSoundOptionsForState,
    normalizeApplyStateOptions,
    applyResolvedDisplayState,
    playWakeTransitionOrResolve,
    scheduleAutoReturn,
    shouldAutoClearDetachedSession,
    getSessionAliases,
    resolveSessionStateEnteredAt,
    buildSessionSnapshot,
    getActiveSessionAliasKeys,
    broadcastSessionSnapshot,
    emitSessionSnapshot,
    getLastSessionSnapshot,
    resolvePidReachable,
    evictOldestSessionIfNeeded,
    reconcileAckFlag,
    ackSessionCompletion,
    updateSessionFocusMetadata,
    touchSessionActivity,
    updateSessionMetadata,
    observeClaudeToolPhase,
    restoreSessionFromLease,
    cleanStaleSessions,
    dismissSession,
    clearPermissionNotification,
    clearSessionsByAgent,
    startStaleCleanup,
    stopStaleCleanup,
    refreshPendingAttention,
    refreshSubagentPresentation,
    updateQoderSubagentActivity,
    refreshPetPresentation,
    startStartupRecovery,
    endStartupRecovery,
    getCurrentState,
    getDisplayRevision,
    getCurrentSvg,
    isSettingsPreviewVisual,
    getCurrentHitBox,
    getStartupRecoveryActive,
    cleanupKernelState,
  });

  return kernel;
}

module.exports = { createStateKernel };
