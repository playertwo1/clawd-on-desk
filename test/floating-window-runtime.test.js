"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const createFloatingWindowRuntime = require("../src/floating-window-runtime");
const { MAC_FLOATING_TOPMOST_DELAY_MS, deferMacFloatingVisibility } = createFloatingWindowRuntime;
const permissionState = require("../src/permission/state");

const SRC_DIR = path.join(__dirname, "..", "src");

function makeWindow(label, calls, destroyed = false) {
  return {
    isDestroyed: () => destroyed,
    showInactive: () => calls.push(["show", label]),
    hide: () => calls.push(["hide", label]),
  };
}

describe("floating-window-runtime", () => {
  it("keeps floating bubble coordination out of main", () => {
    const mainSource = fs.readFileSync(path.join(SRC_DIR, "main.js"), "utf8");

    assert.match(mainSource, /createFloatingWindowRuntime/);
    assert.ok(!mainSource.includes("if (pendingPermissions.length) repositionBubbles();"));
  });

  it("repositions permission bubbles only when pending entries exist and always repositions update bubble", () => {
    const calls = [];
    const pending = [];
    const runtime = createFloatingWindowRuntime({
      getPendingPermissions: () => pending,
      repositionPermissionBubbles: () => calls.push("permission"),
      repositionUpdateBubble: () => calls.push("update"),
      repositionQuotaRing: () => calls.push("ring"),
    });

    runtime.repositionFloatingBubbles();
    pending.push({ bubble: {} });
    runtime.repositionFloatingBubbles();

    assert.deepStrictEqual(calls, ["update", "ring", "permission", "update", "ring"]);
  });

  it("keeps anchored surface ordering as HUD first, then permission/update bubbles", () => {
    const calls = [];
    const runtime = createFloatingWindowRuntime({
      getPendingPermissions: () => [{ bubble: {} }],
      repositionSessionHud: () => calls.push("hud"),
      repositionPermissionBubbles: () => calls.push("permission"),
      repositionUpdateBubble: () => calls.push("update"),
      repositionQuotaRing: () => calls.push("ring"),
    });

    runtime.repositionAnchoredSurfaces();

    assert.deepStrictEqual(calls, ["hud", "permission", "update", "ring"]);
  });

  it("syncs Session HUD visibility before repositioning dependent bubbles", () => {
    const calls = [];
    const runtime = createFloatingWindowRuntime({
      getPendingPermissions: () => [{ bubble: {} }],
      syncSessionHudVisibility: () => calls.push("syncHud"),
      repositionPermissionBubbles: () => calls.push("permission"),
      repositionUpdateBubble: () => calls.push("update"),
      repositionQuotaRing: () => calls.push("ring"),
    });

    runtime.syncSessionHudVisibilityAndBubbles();

    assert.deepStrictEqual(calls, ["syncHud", "permission", "update", "ring"]);
  });

  it("restores live permission bubbles and update bubble visibility when the pet is shown", () => {
    const calls = [];
    const live = makeWindow("live", calls);
    const destroyed = makeWindow("destroyed", calls, true);
    const runtime = createFloatingWindowRuntime({
      getPendingPermissions: () => [{ bubble: live }, { bubble: destroyed }, { bubble: null }],
      keepOutOfTaskbar: (win) => calls.push(["taskbar", win === live ? "live" : "other"]),
      syncUpdateBubbleVisibility: (hidden) => calls.push(["syncUpdate", hidden]),
    });

    runtime.showFloatingSurfacesForPet();

    assert.deepStrictEqual(calls, [
      ["show", "live"],
      ["taskbar", "live"],
      ["syncUpdate", false],
    ]);
  });

  it("hides live permission bubbles and suspends the update bubble when the pet is hidden", () => {
    const calls = [];
    const live = makeWindow("live", calls);
    const destroyed = makeWindow("destroyed", calls, true);
    const runtime = createFloatingWindowRuntime({
      getPendingPermissions: () => [{ bubble: live }, { bubble: destroyed }, { bubble: null }],
      suspendUpdateBubbleForPet: () => calls.push(["suspendUpdate"]),
    });

    runtime.hideFloatingSurfacesForPet();

    assert.deepStrictEqual(calls, [["hide", "live"], ["suspendUpdate"]]);
  });

  it("delegates pet hide/show to the permission presentation owner when provided", () => {
    const calls = [];
    const live = makeWindow("legacy", calls);
    const runtime = createFloatingWindowRuntime({
      getPendingPermissions: () => [{ bubble: live }],
      showPermissionSurfacesForPet: () => calls.push(["permission", "show"]),
      hidePermissionSurfacesForPet: () => calls.push(["permission", "hide"]),
      syncUpdateBubbleVisibility: (hidden) => calls.push(["syncUpdate", hidden]),
      suspendUpdateBubbleForPet: () => calls.push(["suspendUpdate"]),
    });

    runtime.hideFloatingSurfacesForPet();
    runtime.showFloatingSurfacesForPet();

    assert.deepStrictEqual(calls, [
      ["permission", "hide"],
      ["suspendUpdate"],
      ["permission", "show"],
      ["syncUpdate", false],
    ]);
  });

  it("coordinates fullscreen suppression without dismissing floating content", () => {
    const calls = [];
    const runtime = createFloatingWindowRuntime({
      setPermissionSurfacesFullscreenSuppressed: (value) => calls.push(["permission", value]),
      suspendUpdateBubbleForFullscreen: () => calls.push(["update", "suspend"]),
      resumeUpdateBubbleFromFullscreen: () => calls.push(["update", "resume"]),
      hideUpdateBubble: () => calls.push(["update", "dismiss"]),
    });

    runtime.setFullscreenSuppressedForPet(true);
    runtime.setFullscreenSuppressedForPet(false);

    assert.deepStrictEqual(calls, [
      ["permission", true],
      ["update", "suspend"],
      ["permission", false],
      ["update", "resume"],
    ]);
  });
});

describe("#1275: fullscreen suppression scope", () => {
  it("#1275: pet-only entry keeps approvals visible while suspending the update bubble", () => {
    const calls = [];
    const runtime = createFloatingWindowRuntime({
      setPermissionSurfacesFullscreenSuppressed: (value) => calls.push(["permission", value]),
      suspendUpdateBubbleForFullscreen: () => calls.push(["update", "suspend"]),
    });
    runtime.setFullscreenSuppressedForPet(true, { includePermissionSurfaces: false });
    assert.deepStrictEqual(calls, [["update", "suspend"]]);
  });

  it("#1275: exit clears approvals even when the new scope excludes them", () => {
    const calls = [];
    const runtime = createFloatingWindowRuntime({
      setPermissionSurfacesFullscreenSuppressed: (value) => calls.push(["permission", value]),
      suspendUpdateBubbleForFullscreen: () => calls.push(["update", "suspend"]),
      resumeUpdateBubbleFromFullscreen: () => calls.push(["update", "resume"]),
    });
    runtime.setFullscreenSuppressedForPet(true);
    assert.deepStrictEqual(calls, [
      ["permission", true],
      ["update", "suspend"],
    ]);
    calls.length = 0;
    runtime.setFullscreenSuppressedForPet(false, { includePermissionSurfaces: false });
    assert.deepStrictEqual(calls, [
      ["permission", false],
      ["update", "resume"],
    ]);
  });
});

describe("deferMacFloatingVisibility", () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const originalSetTimeout = global.setTimeout;

  function setPlatform(value) {
    Object.defineProperty(process, "platform", {
      ...originalPlatform,
      value,
    });
  }

  afterEach(() => {
    Object.defineProperty(process, "platform", originalPlatform);
    global.setTimeout = originalSetTimeout;
  });

  it("exports MAC_FLOATING_TOPMOST_DELAY_MS and re-exports consistently from permission/state", () => {
    assert.equal(MAC_FLOATING_TOPMOST_DELAY_MS, 120);
    assert.equal(permissionState.PERMISSION_CONSTANTS.MAC_FLOATING_TOPMOST_DELAY_MS, 120);
    assert.equal(permissionState.deferMacFloatingVisibility, deferMacFloatingVisibility);
  });

  it("is a no-op on non-macOS platforms", () => {
    setPlatform("linux");
    const scheduled = [];
    global.setTimeout = (fn, delay) => {
      scheduled.push({ fn, delay });
      return 1;
    };

    const win = { isDestroyed: () => false };
    let reapplied = 0;
    deferMacFloatingVisibility(
      {
        reapplyMacVisibility: () => {
          reapplied += 1;
        },
      },
      win
    );

    assert.equal("__clawdMacDeferredVisibilityUntil" in win, false);
    assert.equal(scheduled.length, 0);
    assert.equal(reapplied, 0);
  });

  it("is a no-op for null or destroyed windows on macOS", () => {
    setPlatform("darwin");
    const scheduled = [];
    global.setTimeout = (fn, delay) => {
      scheduled.push({ fn, delay });
      return 1;
    };

    const destroyedWin = { isDestroyed: () => true };
    let reapplied = 0;
    const ctx = {
      reapplyMacVisibility: () => {
        reapplied += 1;
      },
    };

    deferMacFloatingVisibility(ctx, null);
    deferMacFloatingVisibility(ctx, destroyedWin);

    assert.equal("__clawdMacDeferredVisibilityUntil" in destroyedWin, false);
    assert.equal(scheduled.length, 0);
    assert.equal(reapplied, 0);
  });

  it("sets deferred timestamp, clears it after 120ms, and calls ctx.reapplyMacVisibility()", () => {
    setPlatform("darwin");
    const scheduled = [];
    global.setTimeout = (fn, delay) => {
      scheduled.push({ fn, delay });
      return 1;
    };

    const win = { isDestroyed: () => false };
    let reapplied = 0;
    const before = Date.now();
    deferMacFloatingVisibility(
      {
        reapplyMacVisibility: () => {
          reapplied += 1;
        },
      },
      win
    );
    const after = Date.now();

    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delay, MAC_FLOATING_TOPMOST_DELAY_MS);
    assert.ok(win.__clawdMacDeferredVisibilityUntil >= before + MAC_FLOATING_TOPMOST_DELAY_MS);
    assert.ok(win.__clawdMacDeferredVisibilityUntil <= after + MAC_FLOATING_TOPMOST_DELAY_MS);
    assert.equal(reapplied, 0);

    scheduled[0].fn();

    assert.equal("__clawdMacDeferredVisibilityUntil" in win, false);
    assert.equal(reapplied, 1);
  });

  it("does not clear a newer deferred timestamp and skips destroyed windows when timer fires", () => {
    setPlatform("darwin");
    const scheduled = [];
    global.setTimeout = (fn, delay) => {
      scheduled.push({ fn, delay });
      return scheduled.length;
    };

    let destroyed = false;
    const win = { isDestroyed: () => destroyed };
    let reapplied = 0;
    const ctx = {
      reapplyMacVisibility: () => {
        reapplied += 1;
      },
    };

    deferMacFloatingVisibility(ctx, win);
    const newerTimestamp = win.__clawdMacDeferredVisibilityUntil + 500;
    win.__clawdMacDeferredVisibilityUntil = newerTimestamp;

    scheduled[0].fn();
    assert.equal(win.__clawdMacDeferredVisibilityUntil, newerTimestamp);
    assert.equal(reapplied, 1);

    deferMacFloatingVisibility(ctx, win);
    destroyed = true;
    scheduled[1].fn();
    assert.equal(reapplied, 1);
  });
});
