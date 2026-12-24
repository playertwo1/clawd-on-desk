"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  FALLBACK_WORK_AREA,
  BOUNDS_SAVE_DEBOUNCE_MS,
  isUsableBounds,
  normalizeWorkArea,
  clampBoundsToWorkArea,
  roundedBounds,
  sameBounds,
  getNormalWindowBounds,
  createWindowBoundsPersistence,
} = require("../src/window-bounds");

function createManualClock() {
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      let unrefCalled = false;
      const handle = {
        id,
        fn,
        ms,
        unref() {
          unrefCalled = true;
        },
        get unrefCalled() {
          return unrefCalled;
        },
      };
      timers.set(id, handle);
      return handle;
    },
    clearTimeout(handle) {
      if (handle) timers.delete(handle.id);
    },
    flushAll() {
      const pending = [...timers.values()];
      timers.clear();
      for (const timer of pending) timer.fn();
    },
    get activeCount() {
      return timers.size;
    },
    get handles() {
      return [...timers.values()];
    },
  };
}

describe("window-bounds geometry helpers", () => {
  it("validates usable bounds and normalizes degenerate work areas", () => {
    assert.strictEqual(BOUNDS_SAVE_DEBOUNCE_MS, 500);
    assert.deepStrictEqual(FALLBACK_WORK_AREA, { x: 0, y: 0, width: 1280, height: 800 });

    assert.strictEqual(isUsableBounds({ x: 0, y: 0, width: 100, height: 50 }), true);
    assert.strictEqual(isUsableBounds({ x: -10, y: -20, width: 100, height: 50 }), true);
    assert.strictEqual(isUsableBounds(null), false);
    assert.strictEqual(isUsableBounds({ x: 0, y: 0, width: 0, height: 50 }), false);
    assert.strictEqual(isUsableBounds({ x: Number.NaN, y: 0, width: 100, height: 50 }), false);

    const validArea = { x: 10, y: 20, width: 1440, height: 900 };
    assert.strictEqual(normalizeWorkArea(validArea), validArea);
    assert.strictEqual(normalizeWorkArea({ x: 0, y: 0, width: 0, height: 0 }), FALLBACK_WORK_AREA);
    assert.strictEqual(normalizeWorkArea(null), FALLBACK_WORK_AREA);
  });

  it("clamps bounds into work area and rounds coordinates", () => {
    const area = { x: 100, y: 50, width: 800, height: 600 };
    assert.deepStrictEqual(
      clampBoundsToWorkArea({ x: 50, y: 10, width: 400.4, height: 300.6 }, area),
      { x: 100, y: 50, width: 400, height: 301 }
    );
    assert.deepStrictEqual(
      clampBoundsToWorkArea({ x: 1200, y: 900, width: 1000, height: 700 }, area),
      { x: 100, y: 50, width: 800, height: 600 }
    );
  });

  it("rounds bounds and rejects degenerate rounded results", () => {
    assert.deepStrictEqual(roundedBounds({ x: 1.4, y: 2.6, width: 100.2, height: 200.7 }), {
      x: 1,
      y: 3,
      width: 100,
      height: 201,
    });
    assert.strictEqual(roundedBounds({ x: 0, y: 0, width: 0.2, height: 100 }), null);
    assert.strictEqual(roundedBounds(null), null);
    assert.strictEqual(
      sameBounds({ x: 1, y: 2, width: 3, height: 4 }, { x: 1, y: 2, width: 3, height: 4 }),
      true
    );
    assert.strictEqual(
      sameBounds({ x: 1, y: 2, width: 3, height: 4 }, { x: 1, y: 2, width: 3, height: 5 }),
      false
    );
    assert.strictEqual(sameBounds(null, { x: 1, y: 2, width: 3, height: 4 }), false);
  });

  it("reads normal window bounds with fallback to getBounds", () => {
    assert.strictEqual(getNormalWindowBounds(null), null);
    assert.strictEqual(getNormalWindowBounds({ isDestroyed: () => true }), null);
    assert.deepStrictEqual(
      getNormalWindowBounds({
        isDestroyed: () => false,
        getNormalBounds: () => ({ x: 10.4, y: 20.6, width: 300, height: 400 }),
        getBounds: () => ({ x: 0, y: 0, width: 100, height: 100 }),
      }),
      { x: 10, y: 21, width: 300, height: 400 }
    );
    assert.deepStrictEqual(
      getNormalWindowBounds({
        isDestroyed: () => false,
        getNormalBounds: () => {
          throw new Error("boom");
        },
        getBounds: () => ({ x: 5, y: 6, width: 200, height: 150 }),
      }),
      { x: 5, y: 6, width: 200, height: 150 }
    );
  });
});

describe("createWindowBoundsPersistence", () => {
  it("debounces saves with unref, cancels on clearTimer, and dedupes identical bounds", () => {
    const clock = createManualClock();
    const saved = [];
    const persistence = createWindowBoundsPersistence({
      onSaveBounds: (bounds) => {
        saved.push(bounds);
        return { status: "ok" };
      },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      logLabel: "Settings",
    });

    const win = {
      isDestroyed: () => false,
      getNormalBounds: () => ({ x: 10, y: 20, width: 700, height: 500 }),
    };

    persistence.scheduleSave(win);
    assert.strictEqual(persistence.hasScheduledSave(), true);
    assert.strictEqual(clock.activeCount, 1);
    assert.strictEqual(clock.handles[0].unrefCalled, true);

    persistence.clearTimer();
    assert.strictEqual(persistence.hasScheduledSave(), false);
    assert.strictEqual(clock.activeCount, 0);

    persistence.scheduleSave(win);
    clock.flushAll();
    assert.deepStrictEqual(saved, [{ x: 10, y: 20, width: 700, height: 500 }]);

    // Identical bounds are deduped
    assert.strictEqual(persistence.persistNow(win), false);
    assert.strictEqual(saved.length, 1);
  });

  it("handles sync errors and thrown exceptions without advancing lastSavedBounds", () => {
    const warnings = [];
    let mode = "error-status";
    const persistence = createWindowBoundsPersistence({
      onSaveBounds: () => {
        if (mode === "error-status") return { status: "error", message: "disk full" };
        if (mode === "throw") throw new Error("io failure");
        return { status: "ok" };
      },
      logLabel: "Settings",
      warn: (...args) => warnings.push(args),
    });

    const win = {
      isDestroyed: () => false,
      getNormalBounds: () => ({ x: 1, y: 2, width: 640, height: 480 }),
    };

    assert.strictEqual(persistence.persistNow(win), false);
    assert.strictEqual(persistence.getLastSavedBounds(), null);
    assert.deepStrictEqual(warnings[0], [
      "Clawd: failed to persist Settings window bounds:",
      "disk full",
    ]);

    mode = "throw";
    assert.strictEqual(persistence.persistNow(win), false);
    assert.deepStrictEqual(warnings[1], [
      "Clawd: failed to persist Settings window bounds:",
      "io failure",
    ]);

    mode = "ok";
    assert.strictEqual(persistence.persistNow(win), true);
    assert.deepStrictEqual(persistence.getLastSavedBounds(), {
      x: 1,
      y: 2,
      width: 640,
      height: 480,
    });
  });

  it("resets lastSavedBounds on async rejection and error response", async () => {
    const warnings = [];
    let nextResult = Promise.reject(new Error("async fail"));
    const persistence = createWindowBoundsPersistence({
      onSaveBounds: () => nextResult,
      logLabel: "Dashboard",
      warn: (...args) => warnings.push(args),
    });

    const win = {
      isDestroyed: () => false,
      getNormalBounds: () => ({ x: 50, y: 60, width: 400, height: 300 }),
    };

    assert.strictEqual(persistence.persistNow(win), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(persistence.getLastSavedBounds(), null);
    assert.deepStrictEqual(warnings[0], [
      "Clawd: failed to persist Dashboard window bounds:",
      "async fail",
    ]);

    nextResult = Promise.resolve({ status: "error", message: "denied" });
    assert.strictEqual(persistence.persistNow(win), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(persistence.getLastSavedBounds(), null);
    assert.deepStrictEqual(warnings[1], [
      "Clawd: failed to persist Dashboard window bounds:",
      "denied",
    ]);
  });

  it("tracks pendingUserBounds retry debt and clears only after matching async attempt succeeds", async () => {
    const clock = createManualClock();
    let resolveFirst;
    const saved = [];
    const dispatched = [];
    let callCount = 0;

    const persistence = createWindowBoundsPersistence({
      trackPendingUserBounds: true,
      logLabel: "Dashboard",
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      onPersistDispatched: (bounds) => dispatched.push(bounds),
      onSaveBounds: (bounds) => {
        saved.push(bounds);
        callCount += 1;
        if (callCount === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return { status: "ok" };
      },
    });

    let currentBounds = { x: 100, y: 100, width: 500, height: 400 };
    const win = {
      isDestroyed: () => false,
      getNormalBounds: () => currentBounds,
    };

    persistence.scheduleSave(win);
    clock.flushAll();
    assert.deepStrictEqual(saved, [{ x: 100, y: 100, width: 500, height: 400 }]);
    assert.deepStrictEqual(dispatched, [{ x: 100, y: 100, width: 500, height: 400 }]);

    // User moves again before first async write resolves -> revision bumps
    currentBounds = { x: 200, y: 200, width: 500, height: 400 };
    persistence.scheduleSave(win);
    resolveFirst({ status: "ok" });
    await new Promise((resolve) => setImmediate(resolve));

    // Even if lastSavedBounds is programmatically rebased to match, retry debt persists
    persistence.setLastSavedBounds({ x: 200, y: 200, width: 500, height: 400 });
    assert.strictEqual(persistence.persistNow(win), true);
    assert.deepStrictEqual(saved[1], { x: 200, y: 200, width: 500, height: 400 });

    // After sync success, retry debt is cleared so identical bounds are deduped
    assert.strictEqual(persistence.persistNow(win), false);
  });
});
