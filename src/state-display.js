"use strict";

const { getStatePriority, resolveDominantSessionState } = require("./state-priority");
const { getVisualState } = require("./state-visual-resolver");

function handleSameStateUpdate(kernel, newState, svgOverride, options) {
  const { ctx, themeConfig, displayState } = kernel;
  const { STATE_PRIORITY, AUTO_RETURN_MS } = themeConfig;

  // A fresh request still needs a bell while an earlier wait owns the pose.
  if (
    kernel.logicalReminderState(newState) === "notification" &&
    options.notificationCue === true &&
    kernel.hasPendingReminderAttention()
  ) {
    const soundOptions = kernel.normalizeApplyStateOptions(newState, options);
    if (
      !kernel.isOneshotDisabled("notification") &&
      !soundOptions.muteStateSounds &&
      !soundOptions.muteNotificationSound
    ) {
      ctx.playSound("confirm");
    }
  }
  // Compaction start and completion are distinct cues with the same visual.
  // Restart the SVG and its minimum hold at completion, while preserving a
  // queued higher-priority alert and ordinary repeated-event deduplication.
  if (options.restartAnimation === true) {
    const pendingState = displayState.pendingState;
    if (
      pendingState &&
      getStatePriority(newState, STATE_PRIORITY) < getStatePriority(pendingState, STATE_PRIORITY)
    ) {
      return;
    }
    kernel.clearPendingStateTimer();
    kernel.applyState(newState, svgOverride, options);
    return;
  }
  // Kimi CLI permission hold: re-arm the auto-return timer so the
  // notification animation keeps cycling while the user is reviewing
  // the permission prompt.
  if (
    kernel.kimiPermissions.hasPermissionAnimationLock() &&
    newState === "notification" &&
    AUTO_RETURN_MS[newState]
  ) {
    kernel.clearPendingStateTimer();
    if (displayState.autoReturnTimer) {
      clearTimeout(displayState.autoReturnTimer);
      displayState.autoReturnTimer = null;
    }
    kernel.scheduleAutoReturn(newState);
  } else if (
    AUTO_RETURN_MS[newState] &&
    !displayState.autoReturnTimer &&
    !displayState.pendingTimer
  ) {
    kernel.scheduleAutoReturn(newState);
  }
}

function schedulePendingDisplayState(kernel, newState, svgOverride, options, remaining) {
  const { themeConfig, displayState } = kernel;
  const { ONESHOT_STATES } = themeConfig;

  if (displayState.autoReturnTimer) {
    clearTimeout(displayState.autoReturnTimer);
    displayState.autoReturnTimer = null;
  }
  displayState.pendingState = newState;
  const pendingSvgOverride = svgOverride;
  const pendingOptions = options;
  displayState.pendingTimer = setTimeout(() => {
    displayState.pendingTimer = null;
    const queued = displayState.pendingState;
    const queuedSvg = pendingSvgOverride;
    const queuedOptions = pendingOptions || {};
    displayState.pendingState = null;
    if (ONESHOT_STATES.has(queued)) {
      kernel.applyState(queued, queuedSvg, queuedOptions);
    } else {
      const resolved = kernel.resolveDisplayState();
      kernel.applyState(resolved, kernel.getSvgOverride(resolved), queuedOptions);
    }
  }, remaining);
}

function applyMiniModeRemap(kernel, state, applyOptions) {
  const { ctx, themeConfig, displayState } = kernel;
  const { AUTO_RETURN_MS } = themeConfig;

  // Every mini remap that actually lands must forward applyOptions so a
  // Settings preview keeps ownership of the visual it just put up — in
  // particular mini-working, where the preview asset is replaced by the
  // theme's mini binding but the Settings runtime still needs to schedule
  // and later perform the hand-back.
  if (state === "notification") return kernel.applyState("mini-alert", undefined, applyOptions);
  if (state === "attention") return kernel.applyState("mini-happy", undefined, applyOptions);
  if (
    state === "working" ||
    state === "executing" ||
    state === "thinking" ||
    state === "juggling"
  ) {
    if (kernel.hasOwnVisualFiles("mini-working")) {
      return kernel.applyState("mini-working", undefined, applyOptions);
    }
    return;
  }
  if (
    (AUTO_RETURN_MS[displayState.currentState] || displayState.currentState === "mini-working") &&
    !displayState.autoReturnTimer
  ) {
    return kernel.applyState(ctx.mouseOverPet ? "mini-peek" : "mini-idle", undefined, applyOptions);
  }
}

function scheduleStateAutoReturn(kernel, state, svg) {
  const { ctx, themeConfig, displayState } = kernel;
  const {
    AUTO_RETURN_MS,
    YAWN_DURATION,
    COLLAPSE_DURATION,
    WAKE_DURATION,
    DND_SLEEP_TRANSITION_SVG,
    DND_SLEEP_TRANSITION_DURATION,
  } = themeConfig;

  if (displayState.autoReturnTimer) clearTimeout(displayState.autoReturnTimer);
  if (state === "yawning") {
    displayState.autoReturnTimer = setTimeout(() => {
      displayState.autoReturnTimer = null;
      kernel.applyState(ctx.doNotDisturb ? "collapsing" : "dozing");
    }, YAWN_DURATION);
  } else if (state === "collapsing") {
    const dndCollapseDuration =
      ctx.doNotDisturb &&
      DND_SLEEP_TRANSITION_SVG &&
      svg === DND_SLEEP_TRANSITION_SVG &&
      DND_SLEEP_TRANSITION_DURATION > 0
        ? DND_SLEEP_TRANSITION_DURATION
        : 0;
    const collapseDuration = dndCollapseDuration || COLLAPSE_DURATION;
    if (collapseDuration > 0) {
      displayState.autoReturnTimer = setTimeout(() => {
        displayState.autoReturnTimer = null;
        kernel.applyState("sleeping");
      }, collapseDuration);
    }
  } else if (state === "waking") {
    displayState.autoReturnTimer = setTimeout(() => {
      displayState.autoReturnTimer = null;
      kernel.applyResolvedDisplayState();
    }, WAKE_DURATION);
  } else if (state !== "mini-peek-hold" && state !== "mini-sleep-peek" && AUTO_RETURN_MS[state]) {
    kernel.scheduleAutoReturn(state);
  }
}

function runSetState(kernel, newState, svgOverride, options = {}) {
  if (kernel.dnd.shouldDropForDnd()) return;
  const { ctx, sessions, themeConfig, displayState, constants } = kernel;
  const { VISUAL_SOURCE_SETTINGS_PREVIEW } = constants;
  const { STATE_PRIORITY, ONESHOT_STATES, SLEEP_SEQUENCE, MIN_DISPLAY_MS } = themeConfig;

  // Every non-preview sweep request while a Codex hold is live, including
  // Claude PreCompact and /clear, is a low-priority busy cue. Preserve queued
  // one-shot cues before the generic sweeping priority can cancel them.
  if (
    newState === "sweeping" &&
    options.settingsPreview !== true &&
    (options.codexCompactionCue === true || kernel.codexLifecycle.hasCodexCompactionVisual())
  ) {
    const pendingState = displayState.pendingState;
    if (pendingState && ONESHOT_STATES.has(pendingState) && pendingState !== "sweeping") return;
    const active = resolveDominantSessionState(sessions, { statePriority: STATE_PRIORITY });
    if (
      active !== "sweeping" &&
      getStatePriority(active, STATE_PRIORITY) >= getStatePriority("thinking", STATE_PRIORITY)
    ) {
      const resolved = kernel.resolveDisplayState();
      if (resolved !== newState) {
        kernel.setState(resolved, kernel.getSvgOverride(resolved));
        return;
      }
    }
  }

  if (newState === "yawning" && SLEEP_SEQUENCE.has(displayState.currentState)) return;

  const sameMiniAlert =
    ctx.miniMode &&
    kernel.logicalReminderState(newState) === "notification" &&
    kernel.logicalReminderState(displayState.currentState) === "notification";
  const sameState = newState === displayState.currentState || sameMiniAlert;
  const sameSvg = sameMiniAlert || !svgOverride || svgOverride === displayState.currentSvg;
  const realEventTakingOverPreview =
    displayState.currentVisualSource === VISUAL_SOURCE_SETTINGS_PREVIEW &&
    options.settingsPreview !== true;
  if (sameState && sameSvg && !realEventTakingOverPreview) {
    handleSameStateUpdate(kernel, newState, svgOverride, options);
    return;
  }

  if (realEventTakingOverPreview) {
    options = { ...options, bypassMinDisplay: true };
  }

  if (displayState.pendingTimer) {
    const pendingState = displayState.pendingState;
    if (
      kernel.logicalReminderState(newState) === "notification" &&
      kernel.logicalReminderState(pendingState) === "notification" &&
      options.notificationCue !== true &&
      options.settingsPreview !== true
    ) {
      return;
    }
    if (
      pendingState &&
      getStatePriority(newState, STATE_PRIORITY) < getStatePriority(pendingState, STATE_PRIORITY)
    ) {
      return;
    }
    kernel.clearPendingStateTimer();
  }

  const minTime =
    options.bypassMinDisplay === true ? 0 : MIN_DISPLAY_MS[displayState.currentState] || 0;
  const remaining = minTime - (Date.now() - displayState.stateChangedAt);

  if (remaining > 0) {
    schedulePendingDisplayState(kernel, newState, svgOverride, options, remaining);
  } else {
    kernel.applyState(newState, svgOverride, options);
  }
}

function runApplyState(kernel, state, svgOverride, options = {}) {
  const { ctx, stableVisualPicker, themeConfig, displayState, constants } = kernel;
  const { VISUAL_SOURCE_SETTINGS_PREVIEW } = constants;
  const applyOptions = kernel.normalizeApplyStateOptions(state, options);
  const { STATE_SVGS } = themeConfig;

  if (kernel.isOneshotDisabled(state)) {
    const resolved = kernel.resolveDisplayState();
    if (resolved !== state) {
      kernel.setState(resolved, kernel.getSvgOverride(resolved));
    }
    return;
  }

  if (ctx.miniTransitioning && !state.startsWith("mini-")) return;
  if (ctx.miniMode && !state.startsWith("mini-")) {
    return applyMiniModeRemap(kernel, state, applyOptions);
  }

  const prev = displayState.currentState;
  displayState.currentState = state;
  stableVisualPicker.retainOnly(getVisualState(state, STATE_SVGS));
  displayState.displayRevision += 1;
  displayState.currentVisualSource =
    applyOptions.settingsPreview === true ? VISUAL_SOURCE_SETTINGS_PREVIEW : null;
  displayState.stateChangedAt = Date.now();
  ctx.idlePaused = false;

  if (!applyOptions.muteStateSounds) {
    if (state === "attention" || state === "mini-happy") {
      ctx.playSound("complete");
      if (ctx.flashTaskbar) ctx.flashTaskbar();
    } else if (state === "notification" || state === "mini-alert") {
      if (!applyOptions.muteNotificationSound) ctx.playSound("confirm");
    }
  }

  const userIdle =
    state === "idle" && !svgOverride && typeof ctx.getIdleVisualChoice === "function"
      ? ctx.getIdleVisualChoice()
      : null;
  const svg = svgOverride || userIdle || kernel.resolveVisualBinding(state);
  displayState.currentSvg = svg;

  if (displayState.eyeResendTimer) {
    clearTimeout(displayState.eyeResendTimer);
    displayState.eyeResendTimer = null;
  }
  if (state === "idle" || state === "mini-idle") {
    const afterSweep = prev === "sweeping";
    const delay = afterSweep ? 800 : 300;
    if (afterSweep) ctx.eyePauseUntil = Date.now() + delay;
    displayState.eyeResendTimer = setTimeout(() => {
      displayState.eyeResendTimer = null;
      ctx.forceEyeResend = true;
    }, delay);
  }

  displayState.currentHitBox = kernel.resolveHitBoxForSvg(svg);

  if (applyOptions.restartAnimation === true) {
    ctx.sendToRenderer("state-change", state, svg, { restartAnimation: true });
  } else {
    ctx.sendToRenderer("state-change", state, svg);
  }
  ctx.syncHitWin();
  ctx.sendToHitWin("hit-state-sync", { currentState: state });
  ctx.sendToHitWin("hit-cancel-reaction");

  if (state !== "idle" && state !== "mini-idle") {
    ctx.sendToRenderer("eye-move", 0, 0);
  }

  if (kernel.wakePoll.isWakePollState(state) && !ctx.doNotDisturb) {
    kernel.wakePoll.scheduleWakePollStart(state);
  } else {
    kernel.wakePoll.stopWakePoll();
  }

  scheduleStateAutoReturn(kernel, state, svg);
}

function createDisplayController(kernel) {
  return {
    setState: (newState, svgOverride, options) =>
      runSetState(kernel, newState, svgOverride, options),
    applyState: (state, svgOverride, options) => runApplyState(kernel, state, svgOverride, options),
  };
}

module.exports = { createDisplayController };
