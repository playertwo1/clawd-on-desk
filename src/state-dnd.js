// src/state-dnd.js — Do Not Disturb mode transitions and suppression guards

function createDndController(kernel) {
  const { ctx, displayState } = kernel;

  function shouldDropForDnd() {
    return !!ctx.doNotDisturb;
  }

  function applyDndSleepState() {
    const { SLEEP_MODE, DND_SLEEP_TRANSITION_SVG, DND_SKIP_YAWN } = kernel.themeConfig;
    if (SLEEP_MODE === "direct") {
      kernel.applyState("sleeping");
      return;
    }
    if (DND_SLEEP_TRANSITION_SVG) {
      kernel.applyState("collapsing", DND_SLEEP_TRANSITION_SVG);
      return;
    }
    kernel.applyState(DND_SKIP_YAWN ? "collapsing" : "yawning");
  }

  function enableDoNotDisturb() {
    if (ctx.doNotDisturb) return;
    ctx.doNotDisturb = true;
    ctx.sendToRenderer("dnd-change", true);
    ctx.sendToHitWin("hit-state-sync", { dndEnabled: true });
    if (typeof ctx.dismissPermissionsForDnd === "function") {
      ctx.dismissPermissionsForDnd();
    }
    kernel.kimiPermissions.disposeAllKimiPermissionState();
    if (displayState.pendingTimer) {
      clearTimeout(displayState.pendingTimer);
      displayState.pendingTimer = null;
      displayState.pendingState = null;
    }
    if (displayState.autoReturnTimer) {
      clearTimeout(displayState.autoReturnTimer);
      displayState.autoReturnTimer = null;
    }
    // DND suppresses presentation, not observation. Pending completion
    // arbitration must finish so snapshots, recap and remote completion
    // consumers still receive the accepted turn boundary.
    kernel.wakePoll.stopWakePoll();
    if (ctx.miniMode) {
      if (typeof ctx.cancelPendingMiniPeek === "function") ctx.cancelPendingMiniPeek(true);
      kernel.applyState("mini-sleep");
    } else {
      applyDndSleepState();
    }
    ctx.buildContextMenu();
    ctx.buildTrayMenu();
  }

  function disableDoNotDisturb() {
    if (!ctx.doNotDisturb) return;
    ctx.doNotDisturb = false;
    ctx.sendToRenderer("dnd-change", false);
    ctx.sendToHitWin("hit-state-sync", { dndEnabled: false });
    if (ctx.miniMode) {
      if (ctx.miniSleepPeeked) {
        ctx.miniPeekOut();
        ctx.miniSleepPeeked = false;
      }
      ctx.miniPeeked = false;
      if (kernel.hasPendingReminderAttention() && kernel.resolveDisplayState() === "notification") {
        kernel.applyResolvedDisplayState();
      } else {
        kernel.applyState("mini-idle");
      }
    } else {
      kernel.playWakeTransitionOrResolve();
    }
    ctx.resyncKiroDesktopReminderCards?.();
    // #329: a deferred update bubble may be waiting on DND exit.
    if (typeof ctx.notifyUpdaterSilentExit === "function") {
      try {
        ctx.notifyUpdaterSilentExit();
      } catch {}
    }
    ctx.buildContextMenu();
    ctx.buildTrayMenu();
  }

  return {
    shouldDropForDnd,
    applyDndSleepState,
    enableDoNotDisturb,
    disableDoNotDisturb,
  };
}

module.exports = { createDndController };
