"use strict";

const FALLBACK_WORK_AREA = { x: 0, y: 0, width: 1280, height: 800 };
const BOUNDS_SAVE_DEBOUNCE_MS = 500;

function isUsableBounds(bounds) {
  return (
    !!bounds &&
    Number.isFinite(bounds.x) &&
    Number.isFinite(bounds.y) &&
    Number.isFinite(bounds.width) &&
    Number.isFinite(bounds.height) &&
    bounds.width > 0 &&
    bounds.height > 0
  );
}

// Displays can transiently report zero-size work areas during unplug or
// session reconnect; a degenerate rect would collapse the window to nothing.
function normalizeWorkArea(workArea) {
  return isUsableBounds(workArea) ? workArea : FALLBACK_WORK_AREA;
}

function clampBoundsToWorkArea(bounds, workArea) {
  const width = Math.min(bounds.width, workArea.width);
  const height = Math.min(bounds.height, workArea.height);
  const minX = workArea.x;
  const minY = workArea.y;
  const maxX = workArea.x + workArea.width - width;
  const maxY = workArea.y + workArea.height - height;
  return {
    x: Math.round(Math.min(Math.max(bounds.x, minX), maxX)),
    y: Math.round(Math.min(Math.max(bounds.y, minY), maxY)),
    width: Math.round(width),
    height: Math.round(height),
  };
}

function roundedBounds(bounds) {
  if (!isUsableBounds(bounds)) return null;
  const normalized = {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.round(bounds.width),
    height: Math.round(bounds.height),
  };
  return isUsableBounds(normalized) ? normalized : null;
}

function sameBounds(a, b) {
  return !!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function getNormalWindowBounds(win) {
  if (!win || (typeof win.isDestroyed === "function" && win.isDestroyed())) return null;
  try {
    if (typeof win.getNormalBounds === "function") {
      const bounds = roundedBounds(win.getNormalBounds());
      if (bounds) return bounds;
    }
  } catch {}
  try {
    return typeof win.getBounds === "function" ? roundedBounds(win.getBounds()) : null;
  } catch {
    return null;
  }
}

function createWindowBoundsPersistence(options = {}) {
  const onSaveBounds = options.onSaveBounds;
  const debounceMs =
    Number.isFinite(options.debounceMs) && options.debounceMs >= 0
      ? options.debounceMs
      : BOUNDS_SAVE_DEBOUNCE_MS;
  const scheduleLater = typeof options.setTimeout === "function" ? options.setTimeout : setTimeout;
  const clearScheduled =
    typeof options.clearTimeout === "function" ? options.clearTimeout : clearTimeout;
  const trackPendingUserBounds = !!options.trackPendingUserBounds;
  const logLabel = typeof options.logLabel === "string" && options.logLabel ? options.logLabel : "";
  const logPrefix = logLabel
    ? `Clawd: failed to persist ${logLabel} window bounds:`
    : "Clawd: failed to persist window bounds:";
  const onPersistDispatched =
    typeof options.onPersistDispatched === "function" ? options.onPersistDispatched : null;
  const warn = typeof options.warn === "function" ? options.warn : console.warn;

  let saveBoundsTimer = null;
  let lastSavedBounds = null;
  let pendingUserBounds = null;
  let pendingUserBoundsRevision = 0;

  function scheduleTimer(callback, delayMs) {
    const timer = scheduleLater(callback, delayMs);
    if (timer && typeof timer.unref === "function") timer.unref();
    return timer;
  }

  function clearTimer() {
    if (!saveBoundsTimer) return;
    clearScheduled(saveBoundsTimer);
    saveBoundsTimer = null;
  }

  function hasScheduledSave() {
    return !!saveBoundsTimer;
  }

  function setLastSavedBounds(bounds) {
    lastSavedBounds = bounds || null;
  }

  function getLastSavedBounds() {
    return lastSavedBounds;
  }

  function rememberPendingUserBounds(bounds) {
    // Keep the latest user rectangle as retry debt until persistence confirms
    // success. Programmatic rebases may change lastSavedBounds, but must never
    // consume geometry that has not reached prefs yet.
    const normalized = roundedBounds(bounds);
    if (!normalized) return null;
    if (!sameBounds(normalized, pendingUserBounds)) {
      pendingUserBounds = normalized;
      pendingUserBoundsRevision += 1;
    }
    return {
      bounds: pendingUserBounds,
      revision: pendingUserBoundsRevision,
    };
  }

  function clearPersistedUserBounds(attempt) {
    if (!attempt || attempt.revision === null) return;
    if (
      pendingUserBoundsRevision === attempt.revision &&
      sameBounds(pendingUserBounds, attempt.bounds)
    ) {
      pendingUserBounds = null;
    }
  }

  function persistNow(win) {
    clearTimer();
    if (!win || (typeof win.isDestroyed === "function" && win.isDestroyed())) return false;
    if (typeof onSaveBounds !== "function") return false;
    const currentBounds = getNormalWindowBounds(win);
    const bounds = trackPendingUserBounds ? pendingUserBounds || currentBounds : currentBounds;
    // A retry debt can equal a later programmatic baseline (for example when a
    // scale change only updates zoom and minimum size), so only dedupe geometry
    // that has no outstanding user write behind it.
    if (
      !bounds ||
      ((!trackPendingUserBounds || !pendingUserBounds) && sameBounds(bounds, lastSavedBounds))
    ) {
      return false;
    }
    const attempt = trackPendingUserBounds
      ? {
          bounds,
          revision: pendingUserBounds ? pendingUserBoundsRevision : null,
        }
      : null;
    try {
      const result = onSaveBounds(bounds);
      if (result && typeof result.then === "function") {
        const attemptedBounds = bounds;
        Promise.resolve(result).then(
          (response) => {
            if (!response || response.status !== "error") {
              if (trackPendingUserBounds) clearPersistedUserBounds(attempt);
              return;
            }
            if (sameBounds(lastSavedBounds, attemptedBounds)) lastSavedBounds = null;
            warn(logPrefix, response.message);
          },
          (err) => {
            if (sameBounds(lastSavedBounds, attemptedBounds)) lastSavedBounds = null;
            warn(logPrefix, err && err.message);
          }
        );
      } else if (result && result.status === "error") {
        warn(logPrefix, result.message);
        return false;
      }
      if (trackPendingUserBounds && (!result || typeof result.then !== "function")) {
        clearPersistedUserBounds(attempt);
      }
      if (onPersistDispatched) onPersistDispatched(bounds);
      lastSavedBounds = bounds;
      return true;
    } catch (err) {
      warn(logPrefix, err && err.message);
      return false;
    }
  }

  function scheduleSave(win) {
    if (typeof onSaveBounds !== "function") return;
    if (trackPendingUserBounds) {
      const bounds = getNormalWindowBounds(win);
      if (!pendingUserBounds && sameBounds(bounds, lastSavedBounds)) return;
      rememberPendingUserBounds(bounds);
    }
    clearTimer();
    saveBoundsTimer = scheduleTimer(() => {
      saveBoundsTimer = null;
      persistNow(win);
    }, debounceMs);
  }

  return {
    clearTimer,
    hasScheduledSave,
    setLastSavedBounds,
    getLastSavedBounds,
    persistNow,
    scheduleSave,
  };
}

module.exports = {
  FALLBACK_WORK_AREA,
  BOUNDS_SAVE_DEBOUNCE_MS,
  isUsableBounds,
  normalizeWorkArea,
  clampBoundsToWorkArea,
  roundedBounds,
  sameBounds,
  getNormalWindowBounds,
  createWindowBoundsPersistence,
};
