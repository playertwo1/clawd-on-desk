// src/permission/passive-notifications.js — Passive notification bubbles (Codex, Kimi, Claude Turn Ask, Task Done, Kiro)

const { isPassiveNotifyEntry, isNativeQuestionNotify } = require("../passive-notify-entry");
const { isCodexRemoteFallbackSuppressed } = require("../codex-remote-fallback-notice");
const { classifyPermissionInteraction } = require("../permission-automation-policy");

function getPolicy(ctx, kind) {
  if (typeof ctx.getBubblePolicy === "function") {
    try {
      const policy = ctx.getBubblePolicy(kind);
      if (policy && typeof policy.enabled === "boolean") return policy;
    } catch {}
  }
  if (kind === "permission") return { enabled: !ctx.hideBubbles, autoCloseMs: 0 };
  if (kind === "notification") return { enabled: !ctx.hideBubbles, autoCloseMs: 30000 };
  return { enabled: !ctx.hideBubbles, autoCloseMs: 0 };
}

function shouldSuppressCodexNotifyBubble(ctx) {
  const codexBubblesEnabled =
    typeof ctx.isAgentPermissionsEnabled !== "function" || ctx.isAgentPermissionsEnabled("codex");
  const policy = getPolicy(ctx, "notification");
  return !!(ctx.doNotDisturb || !policy.enabled || !codexBubblesEnabled);
}

function shouldSuppressCodexUserInputBubble(ctx) {
  const policy = getPolicy(ctx, "notification");
  return !!(ctx.doNotDisturb || !policy.enabled);
}

function shouldSuppressClaudeTurnAskBubble(ctx, agentId = "claude-code") {
  const claudeBubblesEnabled =
    typeof ctx.isAgentPermissionsEnabled !== "function" || ctx.isAgentPermissionsEnabled(agentId);
  const policy = getPolicy(ctx, "notification");
  return !!(ctx.doNotDisturb || !policy.enabled || !claudeBubblesEnabled);
}

function shouldSuppressKimiNotifyBubble(ctx) {
  const kimiBubblesEnabled =
    typeof ctx.isAgentPermissionsEnabled !== "function" ||
    ctx.isAgentPermissionsEnabled("kimi-cli");
  const policy = getPolicy(ctx, "notification");
  return !!(ctx.doNotDisturb || !policy.enabled || !kimiBubblesEnabled);
}

function computePassiveNotifyRemainingMs(createdAt, autoCloseMs, now = Date.now()) {
  const totalMs = Number(autoCloseMs);
  if (!Number.isFinite(totalMs) || totalMs <= 0) return 0;
  const startedAt = Number(createdAt);
  if (!Number.isFinite(startedAt) || startedAt <= 0) return totalMs;
  return Math.max(0, totalMs - Math.max(0, now - startedAt));
}

function computePermissionAutoCloseRemainingMs(entry, autoCloseMs, now = Date.now()) {
  const timeout = Number(autoCloseMs);
  if (!(timeout > 0)) return 0;
  const createdAt = Number.isFinite(entry && entry.createdAt) ? entry.createdAt : now;
  const completedPause = Number.isFinite(entry && entry.autoClosePausedTotalMs)
    ? Math.max(0, entry.autoClosePausedTotalMs)
    : 0;
  const activePause = Number.isFinite(entry && entry.autoClosePauseStartedAt)
    ? Math.max(0, now - entry.autoClosePauseStartedAt)
    : 0;
  const elapsed = Math.max(0, now - createdAt - completedPause - activePause);
  return Math.max(0, timeout - elapsed);
}

function createPassiveNotifications(state) {
  const {
    ctx,
    pendingPermissions,
    permLog,
    addPendingPermission,
    removePendingPermission,
    detachPendingPermission,
    observationDisposition,
    hidePermissionBubbleSafely,
    syncPermissionBubbleContent,
  } = state;

  function getPassiveNotifyAgentId(permEntry) {
    if (permEntry?.isCodexNotify || permEntry?.isCodexUserInputNotify) return "codex";
    if (permEntry?.isClaudeTurnAskNotify) return permEntry.agentId || "claude-code";
    if (permEntry?.isKimiNotify) return "kimi-cli";
    return permEntry?.agentId || "unknown";
  }

  function findCodexUserInputEntry(sessionId, callId) {
    if (!sessionId || !callId) return null;
    return (
      pendingPermissions.find(
        (permEntry) =>
          permEntry &&
          permEntry.isCodexUserInputNotify &&
          permEntry.sessionId === sessionId &&
          permEntry.codexUserInputCallId === callId
      ) || null
    );
  }

  function findClaudeTurnAskEntry(sessionId) {
    if (!sessionId) return null;
    return (
      pendingPermissions.find(
        (permEntry) =>
          permEntry && permEntry.isClaudeTurnAskNotify && permEntry.sessionId === sessionId
      ) || null
    );
  }

  function findCodexNotifyEntryBySession(sessionId) {
    if (!sessionId) return null;
    return (
      pendingPermissions.find(
        (permEntry) => permEntry && permEntry.isCodexNotify && permEntry.sessionId === sessionId
      ) || null
    );
  }

  function findCodexRemoteFallbackEntryBySession(sessionId) {
    if (!sessionId) return null;
    return (
      pendingPermissions.find(
        (permEntry) =>
          permEntry && permEntry.isCodexRemoteFallbackNotice && permEntry.sessionId === sessionId
      ) || null
    );
  }

  function findKimiNotifyEntryBySession(sessionId) {
    if (!sessionId) return null;
    return (
      pendingPermissions.find(
        (permEntry) => permEntry && permEntry.isKimiNotify && permEntry.sessionId === sessionId
      ) || null
    );
  }

  function dismissPassiveNotify(permEntry, reason = "unknown") {
    if (!pendingPermissions.includes(permEntry)) return;
    permLog(
      `passive notify dismiss: agent=${getPassiveNotifyAgentId(permEntry)} session=${permEntry.sessionId || "(none)"} reason=${reason}`
    );
    detachPendingPermission(
      permEntry,
      observationDisposition("cancelled", false, "passive-dismissed")
    );
    if (permEntry.autoExpireTimer) clearTimeout(permEntry.autoExpireTimer);
    if (permEntry.hideTimer) clearTimeout(permEntry.hideTimer);
    hidePermissionBubbleSafely(permEntry);
    if (typeof permEntry.onKiroDesktopDismissed === "function") {
      permEntry.onKiroDesktopDismissed(permEntry, reason);
    }
    if (typeof permEntry.onCodexRemoteFallbackDismissed === "function") {
      try {
        permEntry.onCodexRemoteFallbackDismissed(permEntry, reason);
      } catch {}
    }
    state.overflow.repositionBubbles();
    state.overflow.repositionDependentBubbles();
    state.hotkeys.syncPermissionShortcuts();
  }

  function schedulePassiveNotifyAutoExpire(permEntry, autoCloseMs, now = Date.now()) {
    if (!isPassiveNotifyEntry(permEntry)) return false;
    if (permEntry.autoExpireTimer) {
      clearTimeout(permEntry.autoExpireTimer);
      permEntry.autoExpireTimer = null;
    }
    if (
      (isNativeQuestionNotify(permEntry) && !permEntry.turnAskKind) ||
      permEntry.isKiroDesktopNotify
    )
      return false;
    const remainingMs = computePassiveNotifyRemainingMs(permEntry.createdAt, autoCloseMs, now);
    permLog(
      `passive notify schedule: agent=${getPassiveNotifyAgentId(permEntry)} session=${permEntry.sessionId || "(none)"} autoCloseMs=${autoCloseMs} remainingMs=${remainingMs}`
    );
    if (remainingMs <= 0) {
      dismissPassiveNotify(permEntry, "auto-expire-immediate");
      return false;
    }
    permEntry.autoExpireTimer = setTimeout(() => {
      dismissPassiveNotify(permEntry, "auto-expire-timeout");
    }, remainingMs);
    return true;
  }

  function refreshPassiveNotifyAutoClose() {
    const passiveEntries = pendingPermissions.filter(
      (entry) =>
        isPassiveNotifyEntry(entry) && !isNativeQuestionNotify(entry) && !entry.isKiroDesktopNotify
    );
    if (passiveEntries.length === 0) return 0;
    const policy = getPolicy(ctx, "notification");
    const now = Date.now();
    let processed = 0;
    for (const permEntry of [...passiveEntries]) {
      processed += 1;
      schedulePassiveNotifyAutoExpire(permEntry, policy.autoCloseMs, now);
    }
    permLog(`passive notify refresh: processed=${processed} autoCloseMs=${policy.autoCloseMs}`);
    return processed;
  }

  function showCodexNotifyBubble({ sessionId, command }) {
    if (shouldSuppressCodexNotifyBubble(ctx)) {
      const policy = getPolicy(ctx, "notification");
      permLog(
        `codex notify suppressed: session=${sessionId} dnd=${ctx.doNotDisturb} notificationEnabled=${policy.enabled}`
      );
      return;
    }
    const policy = getPolicy(ctx, "notification");
    const existing = findCodexNotifyEntryBySession(sessionId);
    if (existing) {
      existing.toolInput = { command: command || "(unknown)" };
      existing.createdAt = Date.now();
      permLog(
        `passive notify refresh: agent=codex session=${sessionId} autoCloseMs=${policy.autoCloseMs}`
      );
      syncPermissionBubbleContent(existing);
      schedulePassiveNotifyAutoExpire(existing, policy.autoCloseMs);
      return;
    }
    const permEntry = {
      res: null,
      abortHandler: null,
      suggestions: [],
      sessionId,
      bubble: null,
      hideTimer: null,
      toolName: "CodexExec",
      toolInput: { command: command || "(unknown)" },
      resolvedSuggestion: null,
      createdAt: Date.now(),
      interaction: classifyPermissionInteraction({
        agentId: "codex",
        eventKind: "notification",
        toolName: "CodexExec",
      }),
      isElicitation: false,
      isCodexNotify: true,
      agentId: "codex",
      autoExpireTimer: null,
    };
    addPendingPermission(permEntry, "passive-added");
    state.presentation.showPermissionBubble(permEntry);
    permLog(
      `passive notify show: agent=codex session=${sessionId} autoCloseMs=${policy.autoCloseMs}`
    );
    schedulePassiveNotifyAutoExpire(permEntry, policy.autoCloseMs);
  }

  function applyCodexRemoteFallbackContent(permEntry, { host, toolName, toolInput }) {
    const displayInput = toolInput && typeof toolInput === "object" ? toolInput : {};
    permEntry.toolInput = displayInput;
    permEntry.displayToolName = typeof toolName === "string" && toolName ? toolName : null;
    permEntry.displayToolInput = displayInput;
    permEntry.host = typeof host === "string" && host ? host : permEntry.host;
    permEntry.createdAt = Date.now();
  }

  function showCodexRemoteFallbackNotice({
    sessionId,
    rawSessionId,
    profileId,
    host,
    toolName,
    toolInput,
  }) {
    if (!sessionId) return null;
    if (isCodexRemoteFallbackSuppressed(ctx)) {
      permLog(`codex remote fallback suppressed: session=${sessionId} dnd=${ctx.doNotDisturb}`);
      return null;
    }
    const policy = getPolicy(ctx, "notification");
    const existing = findCodexRemoteFallbackEntryBySession(sessionId);
    if (existing) {
      applyCodexRemoteFallbackContent(existing, { host, toolName, toolInput });
      permLog(
        `codex remote fallback refresh: session=${sessionId} autoCloseMs=${policy.autoCloseMs}`
      );
      syncPermissionBubbleContent(existing);
      schedulePassiveNotifyAutoExpire(existing, policy.autoCloseMs);
      return existing;
    }
    const permEntry = {
      res: null,
      abortHandler: null,
      suggestions: [],
      sessionId,
      rawSessionId: typeof rawSessionId === "string" && rawSessionId ? rawSessionId : null,
      profileId: typeof profileId === "string" && profileId ? profileId : null,
      bubble: null,
      hideTimer: null,
      toolName: "CodexExec",
      host: null,
      resolvedSuggestion: null,
      createdAt: Date.now(),
      interaction: classifyPermissionInteraction({
        agentId: "codex",
        eventKind: "notification",
        toolName: "CodexExec",
      }),
      isElicitation: false,
      isCodexNotify: true,
      isCodexRemoteFallbackNotice: true,
      agentId: "codex",
      autoExpireTimer: null,
    };
    applyCodexRemoteFallbackContent(permEntry, { host, toolName, toolInput });
    permEntry.onCodexRemoteFallbackDismissed = (entry) => {
      if (typeof ctx.onCodexRemoteFallbackCardDismissed === "function") {
        ctx.onCodexRemoteFallbackCardDismissed(entry && entry.sessionId, entry);
      }
    };
    addPendingPermission(permEntry, "passive-added");
    try {
      state.presentation.showPermissionBubble(permEntry);
    } catch (err) {
      permLog(`codex remote fallback bubble failed: ${err && err.message ? err.message : err}`);
      removePendingPermission(permEntry, "codex-remote-fallback-failed");
      return null;
    }
    permLog(`codex remote fallback show: session=${sessionId} autoCloseMs=${policy.autoCloseMs}`);
    schedulePassiveNotifyAutoExpire(permEntry, policy.autoCloseMs);
    return permEntry;
  }

  function refreshCodexRemoteFallbackNotice(permEntry, payload) {
    if (
      !permEntry ||
      !permEntry.isCodexRemoteFallbackNotice ||
      !pendingPermissions.includes(permEntry)
    )
      return false;
    if (isCodexRemoteFallbackSuppressed(ctx)) return false;
    const policy = getPolicy(ctx, "notification");
    applyCodexRemoteFallbackContent(permEntry, payload || {});
    syncPermissionBubbleContent(permEntry);
    schedulePassiveNotifyAutoExpire(permEntry, policy.autoCloseMs);
    return permEntry;
  }

  function dismissCodexRemoteFallbackNotice(permEntry, reason = "codex-remote-fallback-dismiss") {
    if (!permEntry || !pendingPermissions.includes(permEntry)) return false;
    dismissPassiveNotify(permEntry, reason);
    return true;
  }

  function queueCodexRemoteFallbackForEntry(permEntry) {
    if (!permEntry || isPassiveNotifyEntry(permEntry)) return false;
    if (permEntry.agentId !== "codex") return false;
    if (!permEntry.profileId || permEntry.profileId === "local") return false;
    if (typeof ctx.notifyCodexRemoteFallback !== "function") return false;
    return (
      ctx.notifyCodexRemoteFallback({
        sessionId: permEntry.sessionId,
        rawSessionId: permEntry.rawSessionId,
        profileId: permEntry.profileId,
        host: permEntry.codexRemoteDisplayHost || permEntry.host,
        toolName: permEntry.toolName,
        toolInput: permEntry.toolInput,
        turnId: permEntry.codexTurnId || permEntry.turnId || null,
        toolUseId: permEntry.toolUseId,
        toolInputFingerprint: permEntry.toolInputFingerprint,
      }) === true
    );
  }

  function showCodexUserInputBubble({
    sessionId,
    callId,
    questions,
    sourcePid,
    agentPid,
    cwd,
    host,
    codexOriginator,
    codexSource,
    codexProfileId,
  }) {
    if (!sessionId || !callId || !Array.isArray(questions) || !questions.length) return false;
    if (shouldSuppressCodexUserInputBubble(ctx)) {
      const policy = getPolicy(ctx, "notification");
      permLog(
        `codex user-input suppressed: session=${sessionId} dnd=${ctx.doNotDisturb} notificationEnabled=${policy.enabled}`
      );
      return false;
    }
    const existing = findCodexUserInputEntry(sessionId, callId);
    if (existing) {
      existing.toolInput = { questions };
      existing.createdAt = Date.now();
      syncPermissionBubbleContent(existing);
      return true;
    }
    const permEntry = {
      res: null,
      abortHandler: null,
      suggestions: [],
      sessionId,
      bubble: null,
      hideTimer: null,
      toolName: "CodexUserInput",
      toolInput: { questions },
      codexUserInputCallId: callId,
      resolvedSuggestion: null,
      createdAt: Date.now(),
      interaction: classifyPermissionInteraction({
        agentId: "codex",
        eventKind: "native-question",
        toolName: "CodexUserInput",
      }),
      isElicitation: false,
      isCodexUserInputNotify: true,
      agentId: "codex",
      sourcePid: sourcePid || null,
      agentPid: agentPid || null,
      cwd: cwd || "",
      host: host || null,
      codexOriginator: codexOriginator || null,
      codexSource: codexSource || null,
      ...(codexProfileId ? { codexProfileId } : {}),
      autoExpireTimer: null,
    };
    addPendingPermission(permEntry, "passive-added");
    state.presentation.showPermissionBubble(permEntry);
    permLog(`passive user-input show: agent=codex session=${sessionId} call=${callId}`);
    return true;
  }

  function showClaudeTurnAskBubble({
    agentId = "claude-code",
    sessionId,
    toolUseId,
    ask,
    actions,
    sourcePid,
    agentPid,
    cwd,
    host,
  }) {
    if (!sessionId || typeof ask !== "string" || !ask) return false;
    if (shouldSuppressClaudeTurnAskBubble(ctx, agentId)) {
      const policy = getPolicy(ctx, "notification");
      permLog(
        `claude turn-ask suppressed: session=${sessionId} dnd=${ctx.doNotDisturb} notificationEnabled=${policy.enabled}`
      );
      return false;
    }
    const toolInput = {
      questions: [
        {
          question: ask,
          options: (Array.isArray(actions) ? actions : []).map((action) => ({
            label: action.label,
          })),
        },
      ],
    };
    const existing = findClaudeTurnAskEntry(sessionId);
    if (existing) {
      existing.toolInput = toolInput;
      existing.claudeTurnAskToolUseId = toolUseId || null;
      existing.createdAt = Date.now();
      syncPermissionBubbleContent(existing);
      permLog(`passive turn-ask refresh: agent=${agentId} session=${sessionId}`);
      return true;
    }
    const permEntry = {
      res: null,
      abortHandler: null,
      suggestions: [],
      sessionId,
      bubble: null,
      hideTimer: null,
      toolName: "ClaudeTurnAsk",
      toolInput,
      claudeTurnAskToolUseId: toolUseId || null,
      resolvedSuggestion: null,
      createdAt: Date.now(),
      interaction: classifyPermissionInteraction({
        agentId,
        eventKind: "native-question",
        toolName: "ClaudeTurnAsk",
      }),
      isElicitation: false,
      isClaudeTurnAskNotify: true,
      agentId,
      sourcePid: sourcePid || null,
      agentPid: agentPid || null,
      cwd: cwd || "",
      host: host || null,
      autoExpireTimer: null,
    };
    addPendingPermission(permEntry, "passive-added");
    state.presentation.showPermissionBubble(permEntry);
    permLog(`passive turn-ask show: agent=${agentId} session=${sessionId}`);
    return true;
  }

  function showTaskDoneBubble({
    agentId,
    agentName,
    sessionId,
    text,
    interrupted,
    inOrca,
    cwd,
    host,
  }) {
    if (!sessionId || !agentId) return false;
    if (shouldSuppressClaudeTurnAskBubble(ctx, agentId)) return false;
    const existing = pendingPermissions.find(
      (entry) => entry && entry.sessionId === sessionId && entry.isClaudeTurnAskNotify
    );
    if (existing && !existing.turnAskKind) return false;
    if (existing) dismissPassiveNotify(existing, "task-done-replaced");
    const session = ctx.sessions?.get(sessionId);
    const label = agentName || agentId;
    const permEntry = {
      res: null,
      abortHandler: null,
      suggestions: [],
      sessionId,
      bubble: null,
      hideTimer: null,
      toolName: "ClaudeTurnAsk",
      toolInput: {
        questions: [
          {
            header: [label, inOrca ? "Orca" : ""].filter(Boolean).join(" \u00b7 "),
            question: text || "",
            options: [],
          },
        ],
      },
      claudeTurnAskToolUseId: null,
      resolvedSuggestion: null,
      createdAt: Date.now(),
      interaction: classifyPermissionInteraction({
        agentId,
        eventKind: "native-question",
        toolName: "ClaudeTurnAsk",
      }),
      isElicitation: false,
      isClaudeTurnAskNotify: true,
      turnAskKind: interrupted ? "interrupted" : "done",
      turnAskAgentName: label,
      turnAskInOrca: !!inOrca,
      agentId,
      sourcePid: session?.sourcePid || null,
      agentPid: session?.agentPid || null,
      cwd: session?.cwd || cwd || "",
      host: host || null,
      autoExpireTimer: null,
    };
    addPendingPermission(permEntry, "passive-added");
    state.presentation.showPermissionBubble(permEntry);
    permLog(`passive task-done show: agent=${agentId} session=${sessionId} orca=${!!inOrca}`);
    schedulePassiveNotifyAutoExpire(permEntry, getPolicy(ctx, "notification").autoCloseMs);
    return true;
  }

  function showKiroDesktopReminder({
    sessionId,
    question,
    interactionType,
    interactionKey,
    cwd,
    onDismiss,
  }) {
    const existing = pendingPermissions.find(
      (item) => item.isKiroDesktopNotify && item.sessionId === sessionId
    );
    if (existing) {
      existing.toolInput = { question, interactionType };
      existing.kiroInteractionKey = interactionKey;
      syncPermissionBubbleContent(existing);
      return true;
    }
    const session = ctx.sessions?.get(sessionId);
    const entry = {
      res: null,
      abortHandler: null,
      suggestions: [],
      resolvedSuggestion: null,
      sessionId,
      agentId: "kiro-desktop",
      bubble: null,
      hideTimer: null,
      autoExpireTimer: null,
      toolName: "KiroDesktopApproval",
      toolInput: { question, interactionType },
      createdAt: Date.now(),
      isKiroDesktopNotify: true,
      isElicitation: false,
      kiroInteractionKey: interactionKey,
      onKiroDesktopDismissed: onDismiss,
      sourcePid: session?.sourcePid || null,
      agentPid: session?.agentPid || null,
      cwd: session?.cwd || cwd || "",
    };
    addPendingPermission(entry, "passive-added");
    state.presentation.showPermissionBubble(entry);
    return true;
  }

  function removeKiroDesktopReminder(sessionId, reason) {
    const entry = pendingPermissions.find(
      (item) => item.isKiroDesktopNotify && item.sessionId === sessionId
    );
    if (entry) dismissPassiveNotify(entry, reason);
  }

  function showKimiNotifyBubble({
    sessionId,
    command,
    toolName,
    permissionAction,
    permissionCommand,
    permissionToolInput,
  }) {
    if (shouldSuppressKimiNotifyBubble(ctx)) {
      const policy = getPolicy(ctx, "notification");
      permLog(
        `kimi notify suppressed: session=${sessionId} dnd=${ctx.doNotDisturb} notificationEnabled=${policy.enabled}`
      );
      return;
    }
    const policy = getPolicy(ctx, "notification");
    const bubbleCommand =
      permissionCommand || permissionAction || command || "Approve or reject in Kimi terminal.";
    const existing = findKimiNotifyEntryBySession(sessionId);
    if (existing) {
      existing.toolInput = { command: bubbleCommand };
      existing.kimiToolName = typeof toolName === "string" && toolName ? toolName : null;
      existing.kimiToolInput =
        permissionToolInput && typeof permissionToolInput === "object" ? permissionToolInput : null;
      existing.createdAt = Date.now();
      permLog(
        `passive notify refresh: agent=kimi-cli session=${sessionId} autoCloseMs=${policy.autoCloseMs}`
      );
      syncPermissionBubbleContent(existing);
      schedulePassiveNotifyAutoExpire(existing, policy.autoCloseMs);
      return;
    }
    const permEntry = {
      res: null,
      abortHandler: null,
      suggestions: [],
      sessionId,
      bubble: null,
      hideTimer: null,
      toolName: "KimiPermission",
      toolInput: { command: bubbleCommand },
      kimiToolName: typeof toolName === "string" && toolName ? toolName : null,
      kimiToolInput:
        permissionToolInput && typeof permissionToolInput === "object" ? permissionToolInput : null,
      resolvedSuggestion: null,
      createdAt: Date.now(),
      interaction: classifyPermissionInteraction({
        agentId: "kimi-cli",
        eventKind: "notification",
        toolName: "KimiPermission",
      }),
      isElicitation: false,
      isKimiNotify: true,
      agentId: "kimi-cli",
      autoExpireTimer: null,
    };
    addPendingPermission(permEntry, "passive-added");
    state.presentation.showPermissionBubble(permEntry);
    permLog(
      `passive notify show: agent=kimi-cli session=${sessionId} autoCloseMs=${policy.autoCloseMs}`
    );
    schedulePassiveNotifyAutoExpire(permEntry, policy.autoCloseMs);
  }

  function clearCodexNotifyBubbles(
    sessionId,
    reason = sessionId ? "codex-session-activity" : "codex-global-clear"
  ) {
    if (!pendingPermissions.some((p) => p.isCodexNotify)) return;
    const toRemove = sessionId
      ? pendingPermissions.filter((p) => p.isCodexNotify && p.sessionId === sessionId)
      : pendingPermissions.filter((p) => p.isCodexNotify);
    for (const perm of toRemove) dismissPassiveNotify(perm, reason);
  }

  function clearCodexUserInputBubbles(sessionId, callId, reason = "codex-user-input-clear") {
    const toRemove = pendingPermissions.filter(
      (perm) =>
        perm &&
        perm.isCodexUserInputNotify &&
        (!sessionId || perm.sessionId === sessionId) &&
        (!callId || perm.codexUserInputCallId === callId)
    );
    for (const perm of toRemove) dismissPassiveNotify(perm, reason);
    return toRemove.length;
  }

  function clearClaudeTurnAskBubbles(sessionId, reason = "claude-turn-ask-clear") {
    const toRemove = pendingPermissions.filter(
      (perm) => perm && perm.isClaudeTurnAskNotify && (!sessionId || perm.sessionId === sessionId)
    );
    for (const perm of toRemove) dismissPassiveNotify(perm, reason);
    return toRemove.length;
  }

  function clearKimiNotifyBubbles(
    sessionId,
    reason = sessionId ? "kimi-session-release" : "kimi-global-clear"
  ) {
    const hasKimi = pendingPermissions.some((p) => p.isKimiNotify);
    if (!hasKimi) return;
    const toRemove = sessionId
      ? pendingPermissions.filter((p) => p.isKimiNotify && p.sessionId === sessionId)
      : pendingPermissions.filter((p) => p.isKimiNotify);
    for (const perm of toRemove) dismissPassiveNotify(perm, reason);
  }

  return {
    showCodexNotifyBubble,
    clearCodexNotifyBubbles,
    showCodexRemoteFallbackNotice,
    refreshCodexRemoteFallbackNotice,
    dismissCodexRemoteFallbackNotice,
    queueCodexRemoteFallbackForEntry,
    showCodexUserInputBubble,
    clearCodexUserInputBubbles,
    showClaudeTurnAskBubble,
    clearClaudeTurnAskBubbles,
    showTaskDoneBubble,
    showKiroDesktopReminder,
    removeKiroDesktopReminder,
    showKimiNotifyBubble,
    clearKimiNotifyBubbles,
    dismissPassiveNotify,
    schedulePassiveNotifyAutoExpire,
    refreshPassiveNotifyAutoClose,
  };
}

module.exports = {
  getPolicy,
  shouldSuppressCodexNotifyBubble,
  shouldSuppressCodexUserInputBubble,
  shouldSuppressClaudeTurnAskBubble,
  shouldSuppressKimiNotifyBubble,
  computePassiveNotifyRemainingMs,
  computePermissionAutoCloseRemainingMs,
  createPassiveNotifications,
};
