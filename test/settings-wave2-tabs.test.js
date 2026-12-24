"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SRC_DIR = path.join(__dirname, "..", "src");

class MiniClassList {
  constructor(owner) {
    this.owner = owner;
  }
  _list() {
    return String(this.owner.className || "")
      .split(/\s+/)
      .filter(Boolean);
  }
  add(...names) {
    const s = new Set(this._list());
    for (const n of names) if (n) s.add(n);
    this.owner.className = [...s].join(" ");
  }
  remove(...names) {
    const rm = new Set(names);
    this.owner.className = this._list()
      .filter((t) => !rm.has(t))
      .join(" ");
  }
  toggle(name, force) {
    const has = this._list().includes(name);
    const next = force === undefined ? !has : !!force;
    if (next) this.add(name);
    else this.remove(name);
    return next;
  }
  contains(name) {
    return this._list().includes(name);
  }
}

class MiniEl {
  constructor(tag) {
    this.tagName = String(tag || "div").toUpperCase();
    this.className = "";
    this.classList = new MiniClassList(this);
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = {};
    this.disabled = false;
    this.type = "";
    this.textContent = "";
    this._innerHTML = "";
    this.isConnected = true;
  }
  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(val) {
    this._innerHTML = String(val || "");
    this.children = [];
    if (this._innerHTML.includes("row-label")) {
      const text = new MiniEl("div");
      text.className = "row-text";
      const lbl = new MiniEl("span");
      lbl.className = "row-label";
      const desc = new MiniEl("span");
      desc.className = "row-desc";
      text.appendChild(lbl);
      text.appendChild(desc);
      const ctrl = new MiniEl("div");
      ctrl.className = "row-control";
      this.appendChild(text);
      this.appendChild(ctrl);
    }
  }
  appendChild(c) {
    c.parentNode = this;
    this.children.push(c);
    return c;
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
  }
  getAttribute(k) {
    return this.attributes.has(k) ? this.attributes.get(k) : null;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(ev) {
    const list = this.listeners.get(ev.type) || [];
    for (const fn of [...list]) fn(ev);
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
  querySelectorAll(sel) {
    const out = [];
    const cls = sel.startsWith(".") ? sel.slice(1) : null;
    const walk = (node) => {
      for (const ch of node.children) {
        if ((cls && ch.classList.contains(cls)) || ch.tagName.toLowerCase() === sel.toLowerCase()) {
          out.push(ch);
        }
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
}

function flush() {
  return new Promise((r) => setImmediate(r));
}

describe("Wave 2 Batch B: About native buttons, anim-map scoped reset, and mobile tab error/lock/retry", () => {
  it("renders about-crab-wrap and about-update-hint as native buttons and syncs busy state", async () => {
    const body = new MiniEl("body");
    const doc = {
      body,
      createElement: (tag) => new MiniEl(tag),
    };
    const ctx = {
      console,
      document: doc,
      window: null,
      globalThis: null,
      setTimeout,
      clearTimeout,
      settingsAPI: {
        getAboutInfo: () =>
          Promise.resolve({
            version: "1.8.0",
            pendingUpdateVersion: "1.9.0",
            heroSvgContent: "<svg></svg>",
          }),
        getUpdateCheckStatus: () => Promise.resolve({ state: "idle" }),
        onUpdateCheckStatus: () => () => {},
        checkForUpdates: () => Promise.resolve({ state: "checking" }),
      },
    };
    ctx.window = ctx;
    ctx.globalThis = ctx;
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(SRC_DIR, "settings-tab-about.js"), "utf8"), ctx);

    const tabs = {};
    ctx.ClawdSettingsTabAbout.init({
      state: { mountedControls: {} },
      runtime: { about: {} },
      helpers: {
        t: (k) => k,
        openExternalSafe: () => {},
        disposeMountedDisposable: () => {},
        buildSwitch: () => ({
          element: new MiniEl("button"),
          setState: () => {},
          setOnToggle: () => {},
        }),
        buildSwitchRow: () => new MiniEl("div"),
      },
      ops: { showToast: () => {} },
      i18n: { CONTRIBUTORS: [], MAINTAINERS: [] },
      tabs,
    });

    const parent = new MiniEl("div");
    tabs.about.render(parent);
    await flush();
    await flush();

    const crabBtn = parent.querySelector(".about-crab-wrap");
    assert.ok(crabBtn);
    assert.equal(crabBtn.tagName, "BUTTON");
    assert.equal(crabBtn.type, "button");
    assert.equal(crabBtn.getAttribute("aria-label"), "aboutCrabLabel");

    const hintBtn = parent.querySelector(".about-update-hint");
    assert.ok(hintBtn);
    assert.equal(hintBtn.tagName, "BUTTON");
    assert.equal(hintBtn.type, "button");
    assert.ok(hintBtn.getAttribute("aria-label"));

    const updateBtn = parent.querySelector(".about-check-update-btn");
    assert.equal(updateBtn.getAttribute("aria-busy"), "false");
    assert.equal(hintBtn.getAttribute("aria-busy"), "false");

    updateBtn.dispatchEvent({ type: "click" });
    await flush();
    assert.equal(updateBtn.disabled, true);
    assert.equal(updateBtn.getAttribute("aria-busy"), "true");
    assert.equal(hintBtn.disabled, true);
    assert.equal(hintBtn.getAttribute("aria-busy"), "true");
  });

  it("scopes On/off subtab reset to the five interrupt visibility toggles with confirmation and error toast", async () => {
    const doc = {
      body: new MiniEl("body"),
      createElement: (tag) => new MiniEl(tag),
    };
    const commands = [];
    const modals = [];
    const toasts = [];
    let confirmResult = "confirm";
    let failCommand = false;
    const ctx = {
      console,
      document: doc,
      window: null,
      globalThis: null,
      settingsAPI: {
        command: (name, payload) => {
          commands.push({ name, payload });
          if (failCommand) return Promise.resolve({ status: "error", message: "boom" });
          return Promise.resolve({ status: "ok", noop: false });
        },
      },
    };
    ctx.window = ctx;
    ctx.globalThis = ctx;
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(SRC_DIR, "settings-tab-anim-map.js"), "utf8"), ctx);

    const snapshot = {
      theme: "clawd",
      themeOverrides: {
        clawd: {
          states: {
            error: { disabled: true },
            attention: { disabled: true },
          },
          sounds: { working: "custom.wav" },
        },
      },
    };

    ctx.ClawdSettingsTabAnimMap.init({
      state: {
        snapshot,
        transientUiState: { animMapSwitches: new Map() },
        mountedControls: { animMapSwitches: new Map() },
      },
      helpers: {
        t: (k) => k,
        buildSwitch: () => ({ element: new MiniEl("button"), setState: () => {} }),
        attachOptimisticSwitch: () => {},
        buildSection: (_title, rows) => {
          const sec = new MiniEl("section");
          for (const r of rows) sec.appendChild(r);
          return sec;
        },
        attachActivation: (btn, fn) => {
          btn.addEventListener("click", () => {
            btn._lastPromise = fn();
          });
        },
        showSettingsConfirmModal: (opts) => {
          modals.push(opts);
          return Promise.resolve(confirmResult);
        },
      },
      ops: {
        showToast: (msg, opts) => toasts.push({ msg, opts }),
        requestRender: () => {},
      },
      readers: {
        readThemeOverrideMap: (id) => snapshot.themeOverrides[id] || null,
      },
    });

    const parent = new MiniEl("div");
    ctx.ClawdSettingsTabAnimMap.renderMapSubtab(parent);
    const resetBtn = parent.querySelector(".anim-map-reset-btn");
    assert.ok(resetBtn);
    assert.equal(resetBtn.disabled, false);

    // Cancel modal: no command sent
    confirmResult = null;
    resetBtn.dispatchEvent({ type: "click" });
    await resetBtn._lastPromise;
    assert.equal(modals.length, 1);
    assert.equal(commands.length, 0);

    // Confirm modal: only setThemeOverrideDisabled called for disabled visibility keys (never resetThemeOverrides)
    confirmResult = "confirm";
    resetBtn.dispatchEvent({ type: "click" });
    await resetBtn._lastPromise;
    assert.deepEqual(
      commands.map((c) => [c.name, c.payload.stateKey, c.payload.disabled]),
      [
        ["setThemeOverrideDisabled", "error", false],
        ["setThemeOverrideDisabled", "attention", false],
      ]
    );

    // Failure shows error toast
    failCommand = true;
    resetBtn.dispatchEvent({ type: "click" });
    await resetBtn._lastPromise;
    const lastToast = toasts[toasts.length - 1];
    assert.equal(lastToast.msg, "boom");
    assert.equal(lastToast.opts && lastToast.opts.error, true);
  });

  it("handles clipboard copy failures, pending button locks, rejection dialogs, and inline retry in settings-tab-mobile.js", async () => {
    const doc = {
      body: new MiniEl("body"),
      visibilityState: "visible",
      createElement: (tag) => new MiniEl(tag),
    };
    const dialogs = [];
    const toasts = [];
    let infoAttempts = 0;
    let deviceAttempts = 0;
    let resolveRefresh;
    const ctx = {
      console,
      document: doc,
      window: null,
      globalThis: null,
      setTimeout: (fn, ms) => {
        const timer = setTimeout(fn, ms);
        if (timer && typeof timer.unref === "function") timer.unref();
        return timer;
      },
      clearTimeout,
      navigator: {
        clipboard: {
          writeText: () => Promise.reject(new Error("clipboard denied")),
        },
      },
      settingsAPI: {
        getMobileConnectionInfo: () => {
          infoAttempts++;
          if (infoAttempts === 1) return Promise.resolve({ status: "error" });
          return Promise.resolve({
            status: "ok",
            lanIp: "192.168.1.10",
            port: 3928,
            pairCode: "12345678",
          });
        },
        getMobileDevices: () => {
          deviceAttempts++;
          if (deviceAttempts === 1) return Promise.resolve({ status: "error", message: "db fail" });
          return Promise.resolve({ status: "ok", devices: [], legacyActive: false });
        },
        refreshMobilePairCode: () =>
          new Promise((r) => {
            resolveRefresh = r;
          }),
        resetMobileAccess: () => Promise.reject(new Error("ipc boom")),
        onChanged: () => {},
      },
    };
    ctx.window = ctx;
    ctx.globalThis = ctx;
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(SRC_DIR, "settings-tab-mobile.js"), "utf8"), ctx);

    ctx.ClawdSettingsTabMobile.init({
      state: { snapshot: { mobilePreviewEnabled: true, lang: "en" } },
      helpers: {
        t: (k) => k,
        buildSwitchRow: () => new MiniEl("div"),
        attachDescriptionDisclosure: (r) => r,
        buildDetailGroup: (_t, items) => {
          const g = new MiniEl("div");
          for (const i of items) g.appendChild(i);
          return g;
        },
        buildButton: ({ labelKey, className = "" }) => {
          const b = new MiniEl("button");
          b.className = className;
          b.textContent = labelKey;
          return b;
        },
        setButtonState: (btn, { labelKey, pending } = {}) => {
          if (labelKey) btn.textContent = labelKey;
          if (pending !== undefined) btn.classList.toggle("pending", !!pending);
        },
        showSettingsDialog: (opts) => {
          dialogs.push(opts);
          return Promise.resolve("ok");
        },
        showSettingsConfirmModal: () => Promise.resolve("reset"),
      },
      ops: {
        showToast: (msg, opts) => toasts.push({ msg, opts }),
      },
    });

    const container = new MiniEl("div");
    ctx.ClawdSettingsTabMobile.renderChannelBody(container);
    await flush();
    await flush();

    // Both connection info and devices errors render inline Retry buttons
    const retryBtns = container.querySelectorAll(".mobile-retry-btn");
    assert.equal(retryBtns.length, 2);

    // Clicking connection retry reloads and renders Copy buttons
    retryBtns[0].dispatchEvent({ type: "click" });
    await flush();
    await flush();
    const copyBtn = container.querySelector(".mobile-copy");
    assert.ok(copyBtn);

    // Clipboard failure shows error feedback + toast
    copyBtn.dispatchEvent({ type: "click" });
    await flush();
    await flush();
    assert.equal(copyBtn.textContent, "mobileCopyFailed");
    assert.equal(
      toasts.some((x) => x.msg === "mobileCopyFailed" && x.opts && x.opts.error),
      true
    );

    // Refresh button locks while pending and unlocks after completion
    const refreshBtn = container.querySelector(".mobile-refresh-pair-code");
    refreshBtn.dispatchEvent({ type: "click" });
    assert.equal(refreshBtn.disabled, true);
    assert.equal(refreshBtn.classList.contains("pending"), true);
    resolveRefresh({ status: "error", message: "rate limited" });
    await flush();
    await flush();
    assert.equal(refreshBtn.disabled, false);
    assert.equal(dialogs.length, 1);

    // Reset button rejection surfaces error dialog and unlocks
    const resetBtn = container.querySelector(".mobile-reset");
    resetBtn.dispatchEvent({ type: "click" });
    await flush();
    await flush();
    assert.equal(resetBtn.disabled, false);
    assert.equal(dialogs.length, 2);
  });
});
