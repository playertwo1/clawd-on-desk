"use strict";

const {
  loadTrayNormalIcon,
  createTrayWaitingIcon,
  formatWaitingCounterLabel,
} = require("./tray-flash-icon");

const WAITING_RAW_EVENTS = new Set([
  "PermissionRequest",
  "Elicitation",
  "Notification",
  "CodexUserInputRequest",
]);

function isSessionWaitingForUser(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (entry.headless === true) return false;
  if (entry.state === "sleeping") return false;
  if (entry.hiddenFromHud === true) return false;
  if (entry.pendingAttention === true) return true;
  if (entry.effectiveState === "notification" || entry.state === "notification") return true;
  if (entry.hasPendingPermission === true) return true;
  const rawEvent = entry.lastEvent && entry.lastEvent.rawEvent;
  if (entry.badge !== "done" && entry.badge !== "interrupted" && WAITING_RAW_EVENTS.has(rawEvent)) {
    return true;
  }
  return false;
}

function countWaitingSessions(snapshot) {
  const sessions = snapshot && Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
  const waitingIds = new Set();
  for (const entry of sessions) {
    if (!entry || typeof entry.id !== "string" || !entry.id) continue;
    if (isSessionWaitingForUser(entry)) {
      waitingIds.add(entry.id);
    }
  }
  return waitingIds.size;
}

function formatTrayWaitingTooltip({ count, t, defaultTooltip = "Clawd Desktop Pet" }) {
  const n = Math.floor(Number(count));
  if (!Number.isFinite(n) || n <= 0) return defaultTooltip;
  if (typeof t !== "function") {
    return n === 1 ? "1 agent waiting for your reply" : `${n} agents waiting for your reply`;
  }
  if (n === 1) return t("trayWaitingTooltipOne");
  return t("trayWaitingTooltipMany").replace("{n}", String(n));
}

function createTrayWaitingCoordinator(options = {}) {
  const getTray = typeof options.getTray === "function" ? options.getTray : () => null;
  const isEnabled = typeof options.isEnabled === "function" ? options.isEnabled : () => false;
  const isFlashing = typeof options.isFlashing === "function" ? options.isFlashing : () => false;
  const isFlashHighlight =
    typeof options.isFlashHighlight === "function" ? options.isFlashHighlight : () => false;
  const getFlashIcon =
    typeof options.getFlashIcon === "function" ? options.getFlashIcon : () => null;
  const getNormalIconOverride =
    typeof options.getNormalIcon === "function" ? options.getNormalIcon : null;
  const nativeImage = options.nativeImage || null;
  const platform = options.platform || process.platform;
  const paths = options.paths || {};
  const t = typeof options.t === "function" ? options.t : (k) => k;
  const getMeetingModeTooltip =
    typeof options.getMeetingModeTooltip === "function"
      ? options.getMeetingModeTooltip
      : () => null;
  const defaultTooltip = options.defaultTooltip || "Clawd Desktop Pet";

  let cachedNormalIcon = null;
  const waitingIconCache = new Map();
  let lastSnapshot = null;
  let currentCount = 0;

  function resolveNormalIcon() {
    if (getNormalIconOverride) {
      const provided = getNormalIconOverride();
      if (provided) return provided;
    }
    if (!cachedNormalIcon && nativeImage) {
      cachedNormalIcon = loadTrayNormalIcon({
        nativeImage,
        platform,
        templatePath: paths.templatePath,
        iconPath: paths.iconPath,
      });
    }
    return cachedNormalIcon;
  }

  function resolveWaitingIcon(count) {
    const label = formatWaitingCounterLabel(count);
    if (!label) return null;
    if (waitingIconCache.has(label)) return waitingIconCache.get(label);
    const icon = createTrayWaitingIcon({
      nativeImage,
      platform,
      count,
      templatePath: paths.templatePath,
      iconPath: paths.iconPath,
    });
    if (icon) waitingIconCache.set(label, icon);
    return icon;
  }

  function sync(syncOptions = {}) {
    if (Object.prototype.hasOwnProperty.call(syncOptions, "snapshot")) {
      lastSnapshot = syncOptions.snapshot || null;
    }
    const enabled = isEnabled() === true;
    currentCount = enabled ? countWaitingSessions(lastSnapshot) : 0;

    const tray = getTray();
    if (!tray) return { count: currentCount, applied: false };

    let nextIcon = null;
    if (currentCount > 0) {
      nextIcon = resolveWaitingIcon(currentCount);
    } else if (isFlashing()) {
      nextIcon = isFlashHighlight() ? getFlashIcon() || resolveNormalIcon() : resolveNormalIcon();
    } else {
      nextIcon = resolveNormalIcon();
    }

    if (nextIcon && typeof tray.setImage === "function") {
      tray.setImage(nextIcon);
    }
    if (platform === "darwin" && typeof tray.setTitle === "function") {
      tray.setTitle(currentCount > 0 ? formatWaitingCounterLabel(currentCount) : "");
    }
    if (typeof tray.setToolTip === "function") {
      const meetingTooltip = getMeetingModeTooltip();
      tray.setToolTip(
        meetingTooltip || formatTrayWaitingTooltip({ count: currentCount, t, defaultTooltip })
      );
    }
    return { count: currentCount, applied: true };
  }

  return {
    sync,
    getWaitingCount: () => currentCount,
    shouldOverrideFlash: () => isEnabled() === true && currentCount > 0,
  };
}

module.exports = {
  WAITING_RAW_EVENTS,
  isSessionWaitingForUser,
  countWaitingSessions,
  formatTrayWaitingTooltip,
  createTrayWaitingCoordinator,
};
