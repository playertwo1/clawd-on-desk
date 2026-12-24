// src/permission/hotkeys.js — Contextual global shortcuts for permission Allow/Deny

const { getDefaultShortcuts } = require("../shortcut-actions");
const { isPassiveNotifyEntry } = require("../passive-notify-entry");
const {
  INTERACTION_INTENT,
  isValidInteraction,
  isDecisionInteraction,
} = require("../permission-automation-policy");

function createPermissionHotkeys(state) {
  const {
    ctx,
    globalShortcut,
    pendingPermissions,
    overflowPresentation,
    constants: { RESTORE_FOCUS_DELAY_MS },
    getPolicy,
    captureFrontApp,
    restoreFrontApp,
    resolutionOptions,
  } = state;

  let registeredAllowAccel = null;
  let registeredDenyAccel = null;

  function getShortcutSnapshot() {
    const defaults = getDefaultShortcuts();
    const settingsSnapshot =
      typeof ctx.getSettingsSnapshot === "function" ? ctx.getSettingsSnapshot() : null;
    const shortcuts = settingsSnapshot && settingsSnapshot.shortcuts;
    return {
      ...defaults,
      ...(shortcuts && typeof shortcuts === "object" ? shortcuts : {}),
    };
  }

  function verifyUnregister(accelerator) {
    try {
      globalShortcut.unregister(accelerator);
    } catch {
      return false;
    }
    if (typeof globalShortcut.isRegistered === "function") {
      try {
        return !globalShortcut.isRegistered(accelerator);
      } catch {
        return false;
      }
    }
    return true;
  }

  function isHotkeyActionablePermission(permission) {
    return !!(
      permission &&
      !isPassiveNotifyEntry(permission) &&
      isValidInteraction(permission.interaction) &&
      permission.interaction.capabilities.allowDeny === true &&
      permission.textInputActive !== true &&
      (permission.interaction.intent !== INTERACTION_INTENT.PLAN_REVIEW ||
        permission.expanded === true) &&
      !isDecisionInteraction(permission.interaction)
    );
  }

  function isActionablePermissionEntry(entry) {
    return (
      !isPassiveNotifyEntry(entry) &&
      isValidInteraction(entry && entry.interaction) &&
      entry.interaction.capabilities.allowDeny === true &&
      !isDecisionInteraction(entry.interaction)
    );
  }

  function getActionablePermissions() {
    return pendingPermissions.filter(isHotkeyActionablePermission);
  }

  function getHotkeyActionablePermissions() {
    const actionable = getActionablePermissions();
    if (!overflowPresentation.petHidden && !ctx.petHidden) return actionable;
    return actionable.filter((p) => {
      const bub = p.bubble;
      try {
        return !!bub && !bub.isDestroyed() && bub.isVisible();
      } catch {
        return false;
      }
    });
  }

  function getOverflowHotkeyTarget() {
    let target = null;
    let targetBottom = Number.NEGATIVE_INFINITY;
    let targetOrdinal = Number.NEGATIVE_INFINITY;

    for (const permission of pendingPermissions) {
      if (
        !permission ||
        permission.remoteOnly ||
        !state.overflow.isLiveBrowserWindow(permission.bubble)
      )
        continue;
      try {
        if (typeof permission.bubble.isVisible === "function" && !permission.bubble.isVisible())
          continue;
      } catch {
        continue;
      }

      let bottom = Number.NEGATIVE_INFINITY;
      try {
        const bounds = permission.bubble.getBounds();
        if (bounds && Number.isFinite(bounds.y) && Number.isFinite(bounds.height)) {
          bottom = bounds.y + bounds.height;
        }
      } catch {}
      const ordinal = Number.isFinite(permission.uiOrdinal)
        ? permission.uiOrdinal
        : pendingPermissions.indexOf(permission);
      if (bottom > targetBottom || (bottom === targetBottom && ordinal > targetOrdinal)) {
        target = permission;
        targetBottom = bottom;
        targetOrdinal = ordinal;
      }
    }

    return isHotkeyActionablePermission(target) ? target : null;
  }

  function getHotkeyTargetPermission() {
    let target;
    if (overflowPresentation.mode === "overflow") target = getOverflowHotkeyTarget();
    else {
      const targets = getHotkeyActionablePermissions();
      target = targets.length > 0 ? targets[targets.length - 1] : null;
    }
    if (!target || !target.bubble) return target;
    try {
      if (!state.overflow.isLiveBrowserWindow(target.bubble) || !target.bubble.isVisible())
        return null;
      if (
        !state.overflow.areBubbleBoundsSafe(
          [target.bubble.getBounds()],
          state.overflow.getAnchorWorkArea(),
          state.overflow.getHudAvoidRects()
        )
      )
        return null;
    } catch {
      return null;
    }
    return target;
  }

  function hotkeyResolve(behavior, message) {
    const perm = getHotkeyTargetPermission();
    if (!perm) return;
    captureFrontApp((appName) => {
      state.decisionResolver.resolvePermissionEntry(
        perm,
        behavior,
        message,
        resolutionOptions("resolved", true)
      );
      if (appName) {
        setTimeout(() => restoreFrontApp(appName), RESTORE_FOCUS_DELAY_MS);
      }
    });
  }

  function hotkeyAllow() {
    hotkeyResolve("allow");
  }
  function hotkeyDeny() {
    hotkeyResolve("deny", "Denied via hotkey");
  }

  function syncSingle(actionId, current, target, handler, setState) {
    if (current === target) {
      if (typeof ctx.clearShortcutFailure === "function") {
        ctx.clearShortcutFailure(actionId);
      }
      return;
    }

    if (target !== null) {
      let ok = false;
      try {
        ok = !!globalShortcut.register(target, handler);
      } catch {
        ok = false;
      }
      if (!ok) {
        if (typeof ctx.reportShortcutFailure === "function") {
          ctx.reportShortcutFailure(actionId, "system conflict");
        }
        return;
      }
    }

    if (current !== null) {
      const unregistered = verifyUnregister(current);
      if (!unregistered) {
        if (target !== null) {
          try {
            globalShortcut.unregister(target);
          } catch {}
        }
        if (typeof ctx.reportShortcutFailure === "function") {
          ctx.reportShortcutFailure(actionId, "switch failed");
        }
        return;
      }
    }

    setState(target);
    if (typeof ctx.clearShortcutFailure === "function") {
      ctx.clearShortcutFailure(actionId);
    }
  }

  function syncPermissionShortcuts() {
    const shortcutSnapshot = getShortcutSnapshot();
    const permissionPolicy = getPolicy(ctx, "permission");
    const shouldRegister = permissionPolicy.enabled && getHotkeyTargetPermission() !== null;
    const targetAllow = shouldRegister ? shortcutSnapshot.permissionAllow : null;
    const targetDeny = shouldRegister ? shortcutSnapshot.permissionDeny : null;

    syncSingle("permissionAllow", registeredAllowAccel, targetAllow, hotkeyAllow, (value) => {
      registeredAllowAccel = value;
    });
    syncSingle("permissionDeny", registeredDenyAccel, targetDeny, hotkeyDeny, (value) => {
      registeredDenyAccel = value;
    });
  }

  const unsubscribeShortcuts =
    typeof ctx.subscribeShortcuts === "function"
      ? ctx.subscribeShortcuts(() => syncPermissionShortcuts())
      : null;

  function cleanup() {
    if (registeredAllowAccel !== null) {
      try {
        globalShortcut.unregister(registeredAllowAccel);
      } catch {}
      registeredAllowAccel = null;
    }
    if (registeredDenyAccel !== null) {
      try {
        globalShortcut.unregister(registeredDenyAccel);
      } catch {}
      registeredDenyAccel = null;
    }
    if (typeof unsubscribeShortcuts === "function") {
      try {
        unsubscribeShortcuts();
      } catch {}
    }
  }

  return {
    isHotkeyActionablePermission,
    isActionablePermissionEntry,
    getActionablePermissions,
    getHotkeyActionablePermissions,
    getOverflowHotkeyTarget,
    getHotkeyTargetPermission,
    syncPermissionShortcuts,
    cleanup,
  };
}

module.exports = {
  createPermissionHotkeys,
};
