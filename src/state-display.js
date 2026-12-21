"use strict";

const { getStatePriority, resolveDominantSessionState } = require("./state-priority");
const { getVisualState } = require("./state-visual-resolver");

function handleSameStateUpdate(deps, newState, svgOverride, options) {
  const {
    ctx,
    getThemeConfig,
    getDisplayRefs,
    logicalReminderState,
    hasPendingReminderAttention,
    normalizeApplyStateOptions,
    isOneshotDisabled,
    clearPendingStateTimer,
    hasPermissionAnimationLock,
    scheduleAutoReturn,
    applyState,
  } = deps;
  const { STATE_PRIORITY, AUTO_RETURN_MS } = getThemeConfig();
  const refs = getDisplayRefs();

  // A fresh request still needs a bell while an earlier wait owns the pose.
  if (
    logicalReminderState(newState) === "notification" &&
    options.notificationCue === true &&
    hasPendingReminderAttention()
  ) {
    const soundOptions = normalizeApplyStateOptions(newState, options);
    if (
      !isOneshotDisabled("notification") &&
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
    const pendingState = refs.getPendingState();
    if (
      pendingState &&
      getStatePriority(newState, STATE_PRIORITY) < getStatePriority(pendingState, STATE_PRIORITY)
    ) {
      return;
    }
    clearPendingStateTimer();
    applyState(newState, svgOverride, options);
    return;
  }
  // Kimi CLI permission hold: re-arm the auto-return timer so the
  // notification animation keeps cycling while the user is reviewing
  // the permission prompt.
  if (hasPermissionAnimationLock() && newState === "notification" && AUTO_RETURN_MS[newState]) {
    clearPendingStateTimer();
    const autoReturnTimer = refs.getAutoReturnTimer();
    if (autoReturnTimer) {
      clearTimeout(autoReturnTimer);
      refs.setAutoReturnTimer(null);
    }
    scheduleAutoReturn(newState);
  } else if (AUTO_RETURN_MS[newState] && !refs.getAutoReturnTimer() && !refs.getPendingTimer()) {
    scheduleAutoReturn(newState);
  }
}

function schedulePendingDisplayState(deps, newState, svgOverride, options, remaining) {
  const { getThemeConfig, getDisplayRefs, resolveDisplayState, getSvgOverride, applyState } = deps;
  const { ONESHOT_STATES } = getThemeConfig();
  const refs = getDisplayRefs();

  const autoReturnTimer = refs.getAutoReturnTimer();
  if (autoReturnTimer) {
    clearTimeout(autoReturnTimer);
    refs.setAutoReturnTimer(null);
  }
  refs.setPendingState(newState);
  const pendingSvgOverride = svgOverride;
  const pendingOptions = options;
  refs.setPendingTimer(
    setTimeout(() => {
      refs.setPendingTimer(null);
      const queued = refs.getPendingState();
      const queuedSvg = pendingSvgOverride;
      const queuedOptions = pendingOptions || {};
      refs.setPendingState(null);
      if (ONESHOT_STATES.has(queued)) {
        applyState(queued, queuedSvg, queuedOptions);
      } else {
        const resolved = resolveDisplayState();
        applyState(resolved, getSvgOverride(resolved), queuedOptions);
      }
    }, remaining)
  );
}

function applyMiniModeRemap(deps, state, applyOptions) {
  const { ctx, getThemeConfig, getDisplayRefs, hasOwnVisualFiles, applyState } = deps;
  const { AUTO_RETURN_MS } = getThemeConfig();
  const refs = getDisplayRefs();

  // Every mini remap that actually lands must forward applyOptions so a
  // Settings preview keeps ownership of the visual it just put up — in
  // particular mini-working, where the preview asset is replaced by the
  // theme's mini binding but the Settings runtime still needs to schedule
  // and later perform the hand-back.
  if (state === "notification") return applyState("mini-alert", undefined, applyOptions);
  if (state === "attention") return applyState("mini-happy", undefined, applyOptions);
  if (
    state === "working" ||
    state === "executing" ||
    state === "thinking" ||
    state === "juggling"
  ) {
    if (hasOwnVisualFiles("mini-working"))
      return applyState("mini-working", undefined, applyOptions);
    return;
  }
  if (
    (AUTO_RETURN_MS[refs.getCurrentState()] || refs.getCurrentState() === "mini-working") &&
    !refs.getAutoReturnTimer()
  ) {
    return applyState(ctx.mouseOverPet ? "mini-peek" : "mini-idle", undefined, applyOptions);
  }
}

function scheduleStateAutoReturn(deps, state, svg) {
  const {
    ctx,
    getThemeConfig,
    getDisplayRefs,
    applyState,
    applyResolvedDisplayState,
    scheduleAutoReturn,
  } = deps;
  const {
    AUTO_RETURN_MS,
    YAWN_DURATION,
    COLLAPSE_DURATION,
    WAKE_DURATION,
    DND_SLEEP_TRANSITION_SVG,
    DND_SLEEP_TRANSITION_DURATION,
  } = getThemeConfig();
  const refs = getDisplayRefs();

  const autoReturnTimer = refs.getAutoReturnTimer();
  if (autoReturnTimer) clearTimeout(autoReturnTimer);
  if (state === "yawning") {
    refs.setAutoReturnTimer(
      setTimeout(() => {
        refs.setAutoReturnTimer(null);
        applyState(ctx.doNotDisturb ? "collapsing" : "dozing");
      }, YAWN_DURATION)
    );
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
      refs.setAutoReturnTimer(
        setTimeout(() => {
          refs.setAutoReturnTimer(null);
          applyState("sleeping");
        }, collapseDuration)
      );
    }
  } else if (state === "waking") {
    refs.setAutoReturnTimer(
      setTimeout(() => {
        refs.setAutoReturnTimer(null);
        applyResolvedDisplayState();
      }, WAKE_DURATION)
    );
  } else if (state !== "mini-peek-hold" && state !== "mini-sleep-peek" && AUTO_RETURN_MS[state]) {
    scheduleAutoReturn(state);
  }
}

function runSetState(deps, newState, svgOverride, options = {}) {
  const {
    ctx,
    sessions,
    VISUAL_SOURCE_SETTINGS_PREVIEW,
    getThemeConfig,
    getDisplayRefs,
    shouldDropForDnd,
    hasCodexCompactionVisual,
    resolveDisplayState,
    getSvgOverride,
    logicalReminderState,
    clearPendingStateTimer,
    setState,
    applyState,
  } = deps;
  if (shouldDropForDnd()) return;
  const { STATE_PRIORITY, ONESHOT_STATES, SLEEP_SEQUENCE, MIN_DISPLAY_MS } = getThemeConfig();
  const refs = getDisplayRefs();

  // Every non-preview sweep request while a Codex hold is live, including
  // Claude PreCompact and /clear, is a low-priority busy cue. Preserve queued
  // one-shot cues before the generic sweeping priority can cancel them.
  if (
    newState === "sweeping" &&
    options.settingsPreview !== true &&
    (options.codexCompactionCue === true || hasCodexCompactionVisual())
  ) {
    const pendingState = refs.getPendingState();
    if (pendingState && ONESHOT_STATES.has(pendingState) && pendingState !== "sweeping") return;
    const active = resolveDominantSessionState(sessions, { statePriority: STATE_PRIORITY });
    if (
      active !== "sweeping" &&
      getStatePriority(active, STATE_PRIORITY) >= getStatePriority("thinking", STATE_PRIORITY)
    ) {
      const resolved = resolveDisplayState();
      if (resolved !== newState) {
        setState(resolved, getSvgOverride(resolved));
        return;
      }
    }
  }

  if (newState === "yawning" && SLEEP_SEQUENCE.has(refs.getCurrentState())) return;

  const sameMiniAlert =
    ctx.miniMode &&
    logicalReminderState(newState) === "notification" &&
    logicalReminderState(refs.getCurrentState()) === "notification";
  const sameState = newState === refs.getCurrentState() || sameMiniAlert;
  const sameSvg = sameMiniAlert || !svgOverride || svgOverride === refs.getCurrentSvg();
  const realEventTakingOverPreview =
    refs.getCurrentVisualSource() === VISUAL_SOURCE_SETTINGS_PREVIEW &&
    options.settingsPreview !== true;
  if (sameState && sameSvg && !realEventTakingOverPreview) {
    handleSameStateUpdate(deps, newState, svgOverride, options);
    return;
  }

  if (realEventTakingOverPreview) {
    options = { ...options, bypassMinDisplay: true };
  }

  if (refs.getPendingTimer()) {
    const pendingState = refs.getPendingState();
    if (
      logicalReminderState(newState) === "notification" &&
      logicalReminderState(pendingState) === "notification" &&
      options.notificationCue !== true &&
      options.settingsPreview !== true
    )
      return;
    if (
      pendingState &&
      getStatePriority(newState, STATE_PRIORITY) < getStatePriority(pendingState, STATE_PRIORITY)
    ) {
      return;
    }
    clearPendingStateTimer();
  }

  const minTime =
    options.bypassMinDisplay === true ? 0 : MIN_DISPLAY_MS[refs.getCurrentState()] || 0;
  const remaining = minTime - (Date.now() - refs.getStateChangedAt());

  if (remaining > 0) {
    schedulePendingDisplayState(deps, newState, svgOverride, options, remaining);
  } else {
    applyState(newState, svgOverride, options);
  }
}

function runApplyState(deps, state, svgOverride, options = {}) {
  const {
    ctx,
    stableVisualPicker,
    VISUAL_SOURCE_SETTINGS_PREVIEW,
    getThemeConfig,
    getDisplayRefs,
    resolveDisplayState,
    getSvgOverride,
    normalizeApplyStateOptions,
    isOneshotDisabled,
    resolveVisualBinding,
    resolveHitBoxForSvg,
    isWakePollState,
    scheduleWakePollStart,
    stopWakePoll,
    setState,
  } = deps;
  const applyOptions = normalizeApplyStateOptions(state, options);
  const { STATE_SVGS } = getThemeConfig();
  const refs = getDisplayRefs();

  if (isOneshotDisabled(state)) {
    const resolved = resolveDisplayState();
    if (resolved !== state) {
      setState(resolved, getSvgOverride(resolved));
    }
    return;
  }

  if (ctx.miniTransitioning && !state.startsWith("mini-")) return;
  if (ctx.miniMode && !state.startsWith("mini-")) {
    return applyMiniModeRemap(deps, state, applyOptions);
  }

  const prev = refs.getCurrentState();
  refs.setCurrentState(state);
  stableVisualPicker.retainOnly(getVisualState(state, STATE_SVGS));
  refs.incrementDisplayRevision();
  refs.setCurrentVisualSource(
    applyOptions.settingsPreview === true ? VISUAL_SOURCE_SETTINGS_PREVIEW : null
  );
  refs.setStateChangedAt(Date.now());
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
  const svg = svgOverride || userIdle || resolveVisualBinding(state);
  refs.setCurrentSvg(svg);

  const eyeResendTimer = refs.getEyeResendTimer();
  if (eyeResendTimer) {
    clearTimeout(eyeResendTimer);
    refs.setEyeResendTimer(null);
  }
  if (state === "idle" || state === "mini-idle") {
    const afterSweep = prev === "sweeping";
    const delay = afterSweep ? 800 : 300;
    if (afterSweep) ctx.eyePauseUntil = Date.now() + delay;
    refs.setEyeResendTimer(
      setTimeout(() => {
        refs.setEyeResendTimer(null);
        ctx.forceEyeResend = true;
      }, delay)
    );
  }

  refs.setCurrentHitBox(resolveHitBoxForSvg(svg));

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

  if (isWakePollState(state) && !ctx.doNotDisturb) {
    scheduleWakePollStart(state);
  } else {
    stopWakePoll();
  }

  scheduleStateAutoReturn(deps, state, svg);
}

function createDisplayController(deps) {
  const controllerDeps = {
    ...deps,
    setState: (newState, svgOverride, options) =>
      runSetState(controllerDeps, newState, svgOverride, options),
    applyState: (state, svgOverride, options) =>
      runApplyState(controllerDeps, state, svgOverride, options),
  };
  return { setState: controllerDeps.setState, applyState: controllerDeps.applyState };
}

module.exports = { createDisplayController };
