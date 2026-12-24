// src/state-wake-poll.js — Cursor-movement wake poll controller for sleep/doze states

const WAKE_POLL_START_DELAY_MS = 500;
// Cursor-sample cadence while dozing/collapsing/sleeping.
const WAKE_POLL_MS = 200;

function isWakePollState(state) {
  return state === "dozing" || state === "collapsing" || state === "sleeping";
}

function createWakePollController(kernel, { getCursor } = {}) {
  const { ctx, displayState } = kernel;
  const _getCursor = getCursor || null;

  let wakePollStartTimer = null;
  let wakePollStartState = null;
  let wakePollTimer = null;
  let lastWakeCursorX = null;
  let lastWakeCursorY = null;

  function clearWakePollStartTimer() {
    if (!wakePollStartTimer) return;
    clearTimeout(wakePollStartTimer);
    wakePollStartTimer = null;
    wakePollStartState = null;
  }

  function scheduleWakePollStart(state) {
    if (wakePollTimer) return;
    if (wakePollStartTimer && wakePollStartState === state) return;
    clearWakePollStartTimer();
    wakePollStartState = state;
    wakePollStartTimer = setTimeout(() => {
      wakePollStartTimer = null;
      wakePollStartState = null;
      if (displayState.currentState === state) startWakePoll();
    }, WAKE_POLL_START_DELAY_MS);
  }

  function startWakePoll() {
    if (!_getCursor || wakePollTimer) return;
    if (!isWakePollState(displayState.currentState) || ctx.doNotDisturb) return;
    const cursor = _getCursor();
    lastWakeCursorX = cursor.x;
    lastWakeCursorY = cursor.y;
    scheduleWakePollTick();
  }

  function scheduleWakePollTick(delay = WAKE_POLL_MS) {
    if (!_getCursor || wakePollTimer) return;
    clearWakePollStartTimer();
    wakePollTimer = setTimeout(runWakePollTick, delay);
  }

  function runWakePollTick() {
    wakePollTimer = null;
    if (!_getCursor || !isWakePollState(displayState.currentState) || ctx.doNotDisturb) return;
    const cursor = _getCursor();
    const moved = cursor.x !== lastWakeCursorX || cursor.y !== lastWakeCursorY;

    if (moved) {
      stopWakePoll();
      wakeFromDoze();
      return;
    }

    if (
      displayState.currentState === "dozing" &&
      Date.now() - ctx.mouseStillSince >= kernel.themeConfig.DEEP_SLEEP_TIMEOUT
    ) {
      kernel.applyState("collapsing");
      scheduleWakePollTick();
      return;
    }

    scheduleWakePollTick();
  }

  function stopWakePoll() {
    clearWakePollStartTimer();
    if (wakePollTimer) {
      clearTimeout(wakePollTimer);
      wakePollTimer = null;
    }
  }

  function wakeFromDoze() {
    if (displayState.currentState === "sleeping" || displayState.currentState === "collapsing") {
      kernel.playWakeTransitionOrResolve();
      return;
    }
    ctx.sendToRenderer("wake-from-doze");
    setTimeout(() => {
      if (displayState.currentState === "dozing") {
        kernel.applyState("idle", kernel.getSvgOverride("idle"));
      }
    }, 350);
  }

  return {
    isWakePollState,
    clearWakePollStartTimer,
    scheduleWakePollStart,
    startWakePoll,
    stopWakePoll,
    wakeFromDoze,
    cleanup: stopWakePoll,
  };
}

module.exports = {
  isWakePollState,
  createWakePollController,
};
