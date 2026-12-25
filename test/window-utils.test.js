"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { isLiveWindow } = require("../src/window-utils");

describe("window-utils.isLiveWindow", () => {
  it("returns false for nullish or falsy inputs", () => {
    assert.equal(isLiveWindow(null), false);
    assert.equal(isLiveWindow(undefined), false);
    assert.equal(isLiveWindow(false), false);
    assert.equal(isLiveWindow(null, { requireIsDestroyed: true }), false);
    assert.equal(isLiveWindow(undefined, { requireIsDestroyed: true }), false);
  });

  it("returns true for live windows and false for destroyed windows", () => {
    const live = { isDestroyed: () => false };
    const destroyed = { isDestroyed: () => true };

    assert.equal(isLiveWindow(live), true);
    assert.equal(isLiveWindow(destroyed), false);
    assert.equal(isLiveWindow(live, { requireIsDestroyed: true }), true);
    assert.equal(isLiveWindow(destroyed, { requireIsDestroyed: true }), false);
  });

  it("returns false when isDestroyed() throws or isDestroyed getter throws", () => {
    const throwingMethod = {
      isDestroyed() {
        throw new Error("window already disposed");
      },
    };
    const throwingGetter = {};
    Object.defineProperty(throwingGetter, "isDestroyed", {
      get() {
        throw new Error("getter failed");
      },
    });

    assert.equal(isLiveWindow(throwingMethod), false);
    assert.equal(isLiveWindow(throwingMethod, { requireIsDestroyed: true }), false);
    assert.equal(isLiveWindow(throwingGetter), false);
    assert.equal(isLiveWindow(throwingGetter, { requireIsDestroyed: true }), false);
  });

  it("treats stub objects without isDestroyed as live by default and dead when requireIsDestroyed is true", () => {
    const stub = {};
    const nonFunctionStub = { isDestroyed: false };

    assert.equal(isLiveWindow(stub), true);
    assert.equal(isLiveWindow(stub, { requireIsDestroyed: false }), true);
    assert.equal(isLiveWindow(nonFunctionStub), true);

    assert.equal(isLiveWindow(stub, { requireIsDestroyed: true }), false);
    assert.equal(isLiveWindow(nonFunctionStub, { requireIsDestroyed: true }), false);
  });
});
