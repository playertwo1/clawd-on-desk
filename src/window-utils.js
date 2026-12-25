"use strict";

function isLiveWindow(win, options) {
  if (!win) return false;
  const requireIsDestroyed = Boolean(options && options.requireIsDestroyed);
  try {
    if (typeof win.isDestroyed !== "function") {
      return !requireIsDestroyed;
    }
    return !win.isDestroyed();
  } catch {
    return false;
  }
}

module.exports = {
  isLiveWindow,
};
