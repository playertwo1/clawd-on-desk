"use strict";

async function applySettingsUpdateOrThrow(settingsController, key, value, label) {
  const result = await Promise.resolve(settingsController.applyUpdate(key, value));
  if (!result || result.status !== "ok") {
    throw new Error((result && result.message) || `${label || key} update failed`);
  }
  return result;
}

function settleDrainWithin(drain, timeoutMs, timers = {}) {
  const setTimeoutFn = typeof timers.setTimeout === "function" ? timers.setTimeout : setTimeout;
  const clearTimeoutFn =
    typeof timers.clearTimeout === "function" ? timers.clearTimeout : clearTimeout;
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeoutFn(timer);
      resolve();
    };
    timer = setTimeoutFn(finish, timeoutMs);
    Promise.resolve(drain).then(finish, finish);
  });
}

module.exports = {
  applySettingsUpdateOrThrow,
  settleDrainWithin,
};
