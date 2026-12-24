// src/state-kimi-permissions.js — Kimi CLI permission holds, suspect timers, and gate ledgers

const KIMI_PULSE_MIN_GAP_MS = 3000;

function parseKimiHoldMaxMs() {
  const raw = process.env.CLAWD_KIMI_PERMISSION_MAX_MS;
  const n = Number.parseInt(raw, 10);
  // 0 disables the timer entirely (hold stays until an event or stale-cleanup).
  if (Number.isFinite(n) && n >= 0 && n <= 24 * 60 * 60 * 1000) return n;
  return 10 * 60 * 1000; // 10 min default
}

function parseSuspectDelay() {
  const raw = process.env.CLAWD_KIMI_PERMISSION_SUSPECT_MS;
  const n = Number.parseInt(raw, 10);
  if (Number.isFinite(n) && n >= 0 && n <= 10000) return n;
  return 800;
}

function buildKimiGateDetail(toolName, permissionAction, permissionCommand, permissionToolInput) {
  if (!toolName && !permissionAction && !permissionCommand && !permissionToolInput) return null;
  return { toolName, permissionAction, permissionCommand, permissionToolInput };
}

function createKimiPermissionsController(kernel) {
  const { ctx, sessions } = kernel;
  const kimiPermissionHolds = new Map();
  const kimiPermissionSuspectTimers = new Map();
  const kimiPermissionGateLedgers = new Map();
  let _lastKimiPulseAt = 0;

  function openKimiPermissionGate(sessionId, gateId, detail) {
    if (!sessionId) return;
    let gates = kimiPermissionGateLedgers.get(sessionId);
    if (!gates) {
      gates = [];
      kimiPermissionGateLedgers.set(sessionId, gates);
    }
    const id = typeof gateId === "string" && gateId ? gateId : null;
    if (id) {
      const dup = gates.findIndex((gate) => gate.id === id);
      if (dup !== -1) gates.splice(dup, 1);
    }
    gates.push({ id, detail: detail || null });
  }

  function closeKimiPermissionGate(sessionId, gateId) {
    const gates = kimiPermissionGateLedgers.get(sessionId);
    if (!gates || !gates.length) return false;
    const id = typeof gateId === "string" && gateId ? gateId : null;
    const idx = id
      ? gates.findIndex((gate) => gate.id === id)
      : gates.findIndex((gate) => gate.id === null);
    if (idx === -1) return false;
    gates.splice(idx, 1);
    if (!gates.length) kimiPermissionGateLedgers.delete(sessionId);
    return true;
  }

  function hasPermissionAnimationLock() {
    // Kimi-only lock: do not alter Claude/Codex/opencode permission behavior.
    return kimiPermissionHolds.size > 0;
  }

  function hasConfirmedPermissionAnimationLock() {
    // Native PermissionRequest is authoritative and may pin other one-shot
    // visuals. The legacy timing heuristic is only a passive cue: a slow but
    // pre-authorized Kimi tool must not swallow another agent's Stop/error.
    return [...kimiPermissionHolds.values()].some((hold) => hold && hold.source === "confirmed");
  }

  function maybeSendKimiPulse(resolvedState) {
    if (hasPermissionAnimationLock() && resolvedState === "notification") {
      const now = Date.now();
      if (now - _lastKimiPulseAt >= KIMI_PULSE_MIN_GAP_MS) {
        _lastKimiPulseAt = now;
        ctx.sendToRenderer("kimi-permission-pulse");
      }
    }
  }

  function cancelPermissionSuspect(sessionId) {
    if (!sessionId) return false;
    const existing = kimiPermissionSuspectTimers.get(sessionId);
    if (!existing) return false;
    clearTimeout(existing.timer);
    kimiPermissionSuspectTimers.delete(sessionId);
    return true;
  }

  function startKimiPermissionPoll(sessionId, permissionDetail = null, source = "confirmed") {
    if (!sessionId) return;
    if (ctx.doNotDisturb) return;
    if (
      typeof ctx.isAgentPermissionsEnabled === "function" &&
      !ctx.isAgentPermissionsEnabled("kimi-cli")
    )
      return;
    cancelPermissionSuspect(sessionId);
    const existing = kimiPermissionHolds.get(sessionId);
    if (existing && existing.timer) clearTimeout(existing.timer);
    const maxMs = parseKimiHoldMaxMs();
    let timer = null;
    if (maxMs > 0) {
      timer = setTimeout(() => {
        disposeKimiPermissionSession(sessionId);
      }, maxMs);
    }
    kimiPermissionHolds.set(sessionId, {
      timer,
      until: maxMs > 0 ? Date.now() + maxMs : null,
      source: source === "heuristic" ? "heuristic" : "confirmed",
    });
    if (typeof ctx.showKimiNotifyBubble === "function" && (!existing || permissionDetail)) {
      ctx.showKimiNotifyBubble({
        sessionId,
        toolName: permissionDetail && permissionDetail.toolName ? permissionDetail.toolName : null,
        permissionAction:
          permissionDetail && permissionDetail.permissionAction
            ? permissionDetail.permissionAction
            : null,
        permissionCommand:
          permissionDetail && permissionDetail.permissionCommand
            ? permissionDetail.permissionCommand
            : null,
        permissionToolInput:
          permissionDetail && permissionDetail.permissionToolInput
            ? permissionDetail.permissionToolInput
            : null,
      });
    }
  }

  function schedulePermissionSuspect(sessionId, permissionDetail = null) {
    if (!sessionId) return;
    const delay = parseSuspectDelay();
    if (delay <= 0) return;
    cancelPermissionSuspect(sessionId);
    const timer = setTimeout(() => {
      kimiPermissionSuspectTimers.delete(sessionId);
      if (!sessions.has(sessionId) && !kimiPermissionHolds.has(sessionId)) return;
      if (ctx.doNotDisturb) return;
      if (
        typeof ctx.isAgentPermissionsEnabled === "function" &&
        !ctx.isAgentPermissionsEnabled("kimi-cli")
      )
        return;
      startKimiPermissionPoll(sessionId, permissionDetail, "heuristic");
      kernel.setState("notification", undefined, { notificationCue: true });
    }, delay);
    kimiPermissionSuspectTimers.set(sessionId, { timer, scheduledAt: Date.now() });
  }

  function stopKimiPermissionPoll(sessionId) {
    if (!sessionId) {
      kimiPermissionGateLedgers.clear();
      const hadHold = kimiPermissionHolds.size > 0;
      const hadSuspect = kimiPermissionSuspectTimers.size > 0;
      if (!hadHold && !hadSuspect) return;
      for (const { timer } of kimiPermissionHolds.values()) {
        if (timer) clearTimeout(timer);
      }
      kimiPermissionHolds.clear();
      for (const { timer } of kimiPermissionSuspectTimers.values()) clearTimeout(timer);
      kimiPermissionSuspectTimers.clear();
      if (typeof ctx.clearKimiNotifyBubbles === "function")
        ctx.clearKimiNotifyBubbles(undefined, "kimi-stop-all");
      kernel.applyResolvedDisplayState();
      return;
    }
    const cancelled = cancelPermissionSuspect(sessionId);
    const existing = kimiPermissionHolds.get(sessionId);
    if (existing) {
      if (existing.timer) clearTimeout(existing.timer);
      kimiPermissionHolds.delete(sessionId);
      if (typeof ctx.clearKimiNotifyBubbles === "function")
        ctx.clearKimiNotifyBubbles(sessionId, "kimi-stop-session");
      kernel.applyResolvedDisplayState();
    } else if (cancelled) {
      if (typeof ctx.clearKimiNotifyBubbles === "function")
        ctx.clearKimiNotifyBubbles(sessionId, "kimi-stop-suspect");
      kernel.applyResolvedDisplayState();
    }
  }

  function disposeKimiPermissionSession(sessionId) {
    if (!sessionId) return;
    kimiPermissionGateLedgers.delete(sessionId);
    stopKimiPermissionPoll(sessionId);
  }

  function disposeKimiSessionState(id, reason) {
    kimiPermissionGateLedgers.delete(id);
    const hadSuspect = cancelPermissionSuspect(id);
    const hold = kimiPermissionHolds.get(id);
    if (hold) {
      if (hold.timer) clearTimeout(hold.timer);
      kimiPermissionHolds.delete(id);
    }
    if ((hold || hadSuspect) && typeof ctx.clearKimiNotifyBubbles === "function") {
      ctx.clearKimiNotifyBubbles(id, reason || "kimi-session-disposed");
    }
    return !!(hold || hadSuspect);
  }

  function disposeAllKimiPermissionState() {
    kimiPermissionGateLedgers.clear();
    const hadHold = kimiPermissionHolds.size > 0;
    const hadSuspect = kimiPermissionSuspectTimers.size > 0;
    if (!hadHold && !hadSuspect) return false;
    for (const { timer } of kimiPermissionHolds.values()) {
      if (timer) clearTimeout(timer);
    }
    kimiPermissionHolds.clear();
    for (const { timer } of kimiPermissionSuspectTimers.values()) clearTimeout(timer);
    kimiPermissionSuspectTimers.clear();
    return true;
  }

  function clearOrphanKimiPermissions() {
    let removed = 0;
    const orphanHolds = [...kimiPermissionHolds.keys()];
    for (const id of orphanHolds) {
      const hold = kimiPermissionHolds.get(id);
      if (hold && hold.timer) clearTimeout(hold.timer);
      kimiPermissionHolds.delete(id);
      cancelPermissionSuspect(id);
      if (typeof ctx.clearKimiNotifyBubbles === "function") {
        ctx.clearKimiNotifyBubbles(id, "kimi-orphan-hold-cleared");
      }
      removed++;
    }
    const orphanSuspects = [...kimiPermissionSuspectTimers.keys()];
    for (const id of orphanSuspects) {
      cancelPermissionSuspect(id);
      if (typeof ctx.clearKimiNotifyBubbles === "function") {
        ctx.clearKimiNotifyBubbles(id, "kimi-orphan-suspect-cleared");
      }
    }
    kimiPermissionGateLedgers.clear();
    return removed;
  }

  function cleanup() {
    for (const { timer } of kimiPermissionHolds.values()) {
      if (timer) clearTimeout(timer);
    }
    kimiPermissionHolds.clear();
    for (const { timer } of kimiPermissionSuspectTimers.values()) clearTimeout(timer);
    kimiPermissionSuspectTimers.clear();
    kimiPermissionGateLedgers.clear();
  }

  return {
    kimiPermissionHolds,
    kimiPermissionGateLedgers,
    buildKimiGateDetail,
    openKimiPermissionGate,
    closeKimiPermissionGate,
    hasPermissionAnimationLock,
    hasConfirmedPermissionAnimationLock,
    maybeSendKimiPulse,
    startKimiPermissionPoll,
    cancelPermissionSuspect,
    schedulePermissionSuspect,
    stopKimiPermissionPoll,
    disposeKimiPermissionSession,
    disposeKimiSessionState,
    disposeAllKimiPermissionState,
    clearOrphanKimiPermissions,
    cleanup,
  };
}

module.exports = { createKimiPermissionsController };
