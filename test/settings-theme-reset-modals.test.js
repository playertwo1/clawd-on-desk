"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SRC_DIR = path.join(__dirname, "..", "src");
const { SETTINGS_UI_CORE_SCRIPTS } = require("./helpers/settings-ui-core-scripts");

class FakeElement {
  constructor(tagName) {
    this.tagName = String(tagName || "div").toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.parentElement = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = {};
    this.dataset = {};
    this.className = "";
    this.classList = {
      add: (...names) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const name of names) set.add(name);
        this.className = [...set].join(" ");
      },
      remove: (...names) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const name of names) set.delete(name);
        this.className = [...set].join(" ");
      },
      toggle: (name, force) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        const shouldAdd = force === undefined ? !set.has(name) : !!force;
        if (shouldAdd) set.add(name);
        else set.delete(name);
        this.className = [...set].join(" ");
        return shouldAdd;
      },
      contains: (name) => this.className.split(/\s+/).includes(name),
    };
    this.id = "";
    this.type = "";
    this.title = "";
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.inert = false;
    this.isConnected = true;
    this._textContent = "";
    this.focused = false;
  }

  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((child) => child.textContent).join("");
  }

  set textContent(value) {
    this._textContent = String(value ?? "");
    this.children = [];
  }

  set innerHTML(value) {
    if (value === "") {
      for (const child of this.children) {
        child.parentNode = null;
        child.parentElement = null;
      }
      this.children = [];
      this._textContent = "";
      return;
    }
    this.children = [];
    if (value.includes("row-label")) {
      const rowText = new FakeElement("div");
      rowText.className = "row-text";
      const label = new FakeElement("span");
      label.className = "row-label";
      const desc = new FakeElement("span");
      desc.className = "row-desc";
      rowText.appendChild(label);
      rowText.appendChild(desc);
      const rowControl = new FakeElement("div");
      rowControl.className = "row-control";
      this.appendChild(rowText);
      this.appendChild(rowControl);
    }
  }

  appendChild(child) {
    child.parentNode = this;
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
    this.parentElement = null;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === "id") this.id = String(value);
    if (name === "disabled") this.disabled = true;
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(listener);
  }

  removeEventListener(type, listener) {
    const set = this.listeners.get(type);
    if (set) set.delete(listener);
  }

  dispatchEvent(event) {
    const ev = { target: this, preventDefault() {}, stopPropagation() {}, ...event };
    const set = this.listeners.get(ev.type);
    if (set) {
      for (const listener of [...set]) listener(ev);
    }
  }

  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  querySelectorAll(selector) {
    const matches = [];
    const check = (node) => {
      if (selector.startsWith(".")) {
        const cls = selector.slice(1);
        return node.className.split(/\s+/).includes(cls);
      }
      return node.tagName === selector.toUpperCase();
    };
    const walk = (node) => {
      for (const child of node.children) {
        if (check(child)) matches.push(child);
        walk(child);
      }
    };
    walk(this);
    return matches;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function flushPromises() {
  return new Promise((resolve) => setImmediate(resolve));
}

function createSettingsEnv({ snapshot, commandImpl }) {
  const docListeners = new Map();
  const body = new FakeElement("body");
  const appRoot = new FakeElement("div");
  appRoot.className = "app";
  const content = new FakeElement("main");
  content.id = "content";
  appRoot.appendChild(content);
  const modalRoot = new FakeElement("div");
  modalRoot.id = "modalRoot";
  const toastStack = new FakeElement("div");
  toastStack.id = "toastStack";
  body.appendChild(appRoot);
  body.appendChild(modalRoot);
  body.appendChild(toastStack);

  const document = {
    body,
    documentElement: { lang: "en" },
    activeElement: body,
    createElement(tagName) {
      const el = new FakeElement(tagName);
      el.focus = () => {
        el.focused = true;
        document.activeElement = el;
      };
      return el;
    },
    createElementNS(_ns, tagName) {
      return document.createElement(tagName);
    },
    getElementById(id) {
      if (id === "modalRoot") return modalRoot;
      if (id === "content") return content;
      if (id === "toastStack") return toastStack;
      return null;
    },
    querySelector(sel) {
      if (sel === ".app") return appRoot;
      return null;
    },
    addEventListener(type, listener) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(listener);
    },
    removeEventListener(type, listener) {
      const set = docListeners.get(type);
      if (set) set.delete(listener);
    },
  };

  const commandCalls = [];
  const toastCalls = [];

  const context = {
    console,
    document,
    navigator: { platform: "Linux" },
    window: null,
    globalThis: null,
    setTimeout: () => 0,
    clearTimeout: () => {},
    requestAnimationFrame: (fn) => {
      fn();
      return 0;
    },
    cancelAnimationFrame: () => {},
    settingsAPI: {
      command: (name, payload) => {
        commandCalls.push({ name, payload });
        return commandImpl ? commandImpl(name, payload) : Promise.resolve({ status: "ok" });
      },
      openThemeAssetsDir: () => Promise.resolve({ status: "ok" }),
      importAnimationOverrides: () => Promise.resolve({ status: "ok" }),
      exportAnimationOverrides: () => Promise.resolve({ status: "ok" }),
    },
    ClawdSettingsSizeSlider: {
      SIZE_UI_MIN: 1,
      SIZE_UI_MAX: 100,
      SIZE_TICK_VALUES: [25, 50, 75, 100],
      SIZE_SLIDER_THUMB_DIAMETER: 18,
      prefsSizeToUi: (v) => v,
      clampSizeUi: (v) => v,
      sizeUiToPct: (v) => v,
      getSizeSliderAnchorPx: () => 0,
      createSizeSliderController: () => ({}),
    },
  };
  context.window = context;
  context.globalThis = context;

  vm.runInNewContext(fs.readFileSync(path.join(SRC_DIR, "settings-i18n.js"), "utf8"), context, {
    filename: "settings-i18n.js",
  });
  for (const file of SETTINGS_UI_CORE_SCRIPTS) {
    vm.runInNewContext(fs.readFileSync(path.join(SRC_DIR, file), "utf8"), context, {
      filename: file,
    });
  }
  vm.runInNewContext(
    fs.readFileSync(path.join(SRC_DIR, "settings-tab-anim-map.js"), "utf8"),
    context,
    { filename: "settings-tab-anim-map.js" }
  );
  vm.runInNewContext(
    fs.readFileSync(path.join(SRC_DIR, "settings-tab-anim-overrides.js"), "utf8"),
    context,
    { filename: "settings-tab-anim-overrides.js" }
  );

  const core = context.ClawdSettingsCore;
  core.state.snapshot = snapshot;
  const origShowToast = core.ops.showToast;
  core.ops.showToast = (message, options = {}) => {
    toastCalls.push({ message, options });
    return origShowToast(message, options);
  };
  context.ClawdSettingsTabAnimMap.init(core);
  context.ClawdSettingsTabAnimOverrides.init(core);

  return {
    context,
    core,
    document,
    content,
    modalRoot,
    commandCalls,
    toastCalls,
    dispatchKeyDown(key) {
      const listeners = docListeners.get("keydown");
      if (!listeners) return;
      for (const listener of [...listeners]) {
        listener({ key, preventDefault() {}, stopPropagation() {} });
      }
    },
  };
}

describe("On / off subtab scoped visibility reset modal", () => {
  it("disables Reset switches when only non-disabled overrides exist and enables it when an interrupt switch is disabled", () => {
    const env = createSettingsEnv({
      snapshot: {
        lang: "en",
        theme: "clawd",
        themeOverrides: {
          clawd: {
            states: { attention: { file: "custom-happy.svg" } },
            sounds: { complete: { file: "custom.mp3" } },
            hitbox: { wide: { "custom-happy.svg": true } },
          },
        },
      },
    });
    env.context.ClawdSettingsTabAnimMap.renderMapSubtab(env.content);

    const resetBtn = env.content.querySelector(".anim-map-reset-btn");
    assert.ok(resetBtn);
    assert.equal(resetBtn.textContent, "Reset switches");
    assert.equal(resetBtn.disabled, true);

    env.core.state.snapshot = {
      lang: "en",
      theme: "clawd",
      themeOverrides: {
        clawd: {
          states: {
            attention: { file: "custom-happy.svg" },
            error: { disabled: true },
          },
        },
      },
    };
    env.core.state.mountedControls.animMapReset.syncFromSnapshot();
    assert.equal(resetBtn.disabled, false);
  });

  it("opens a confirmation modal with Cancel focused and performs no mutation on Cancel, Escape, or backdrop click", async () => {
    const env = createSettingsEnv({
      snapshot: {
        lang: "en",
        theme: "clawd",
        themeOverrides: {
          clawd: { states: { error: { disabled: true } } },
        },
      },
    });
    env.context.ClawdSettingsTabAnimMap.renderMapSubtab(env.content);
    const resetBtn = env.content.querySelector(".anim-map-reset-btn");

    // 1. Cancel click
    resetBtn.dispatchEvent({ type: "click" });
    await flushPromises();
    let dialog = env.modalRoot.querySelector(".settings-dialog");
    assert.ok(dialog);
    let [cancelBtn, confirmBtn] = dialog.querySelectorAll("button");
    assert.equal(cancelBtn.textContent, "Cancel");
    assert.equal(confirmBtn.textContent, "Reset switches");
    assert.equal(env.document.activeElement === cancelBtn, true);
    assert.ok(confirmBtn.classList.contains("settings-confirm-danger"));

    cancelBtn.dispatchEvent({ type: "click" });
    await flushPromises();
    assert.equal(env.commandCalls.length, 0);
    assert.equal(env.toastCalls.length, 0);

    // 2. Escape key
    resetBtn.dispatchEvent({ type: "click" });
    await flushPromises();
    assert.ok(env.modalRoot.querySelector(".settings-dialog"));
    env.dispatchKeyDown("Escape");
    await flushPromises();
    assert.equal(env.modalRoot.children.length, 0);
    assert.equal(env.commandCalls.length, 0);

    // 3. Backdrop click
    resetBtn.dispatchEvent({ type: "click" });
    await flushPromises();
    const backdrop = env.modalRoot.querySelector(".settings-dialog-backdrop");
    assert.ok(backdrop);
    backdrop.dispatchEvent({ type: "click", target: backdrop });
    await flushPromises();
    assert.equal(env.modalRoot.children.length, 0);
    assert.equal(env.commandCalls.length, 0);
  });

  it("calls resetThemeVisibilityOverrides on confirm and surfaces error toasts on failure or throw", async () => {
    let mode = "ok";
    const env = createSettingsEnv({
      snapshot: {
        lang: "en",
        theme: "clawd",
        themeOverrides: {
          clawd: { states: { error: { disabled: true } } },
        },
      },
      commandImpl: () => {
        if (mode === "ok") return Promise.resolve({ status: "ok" });
        if (mode === "error") return Promise.resolve({ status: "error", message: "disk full" });
        return Promise.reject(new Error("ipc crashed"));
      },
    });
    env.context.ClawdSettingsTabAnimMap.renderMapSubtab(env.content);
    const resetBtn = env.content.querySelector(".anim-map-reset-btn");

    // Success
    resetBtn.dispatchEvent({ type: "click" });
    await flushPromises();
    let [, confirmBtn] = env.modalRoot.querySelector(".settings-dialog").querySelectorAll("button");
    confirmBtn.dispatchEvent({ type: "click" });
    await flushPromises();
    assert.deepEqual(JSON.parse(JSON.stringify(env.commandCalls)), [
      { name: "resetThemeVisibilityOverrides", payload: { themeId: "clawd" } },
    ]);
    assert.equal(env.toastCalls.length, 1);
    assert.equal(env.toastCalls[0].options.error, undefined);

    // Non-ok status
    mode = "error";
    resetBtn.dispatchEvent({ type: "click" });
    await flushPromises();
    [, confirmBtn] = env.modalRoot.querySelector(".settings-dialog").querySelectorAll("button");
    confirmBtn.dispatchEvent({ type: "click" });
    await flushPromises();
    assert.equal(env.toastCalls.length, 2);
    assert.equal(env.toastCalls[1].options.error, true);
    assert.match(env.toastCalls[1].message, /disk full/);

    // Rejected promise
    mode = "throw";
    resetBtn.dispatchEvent({ type: "click" });
    await flushPromises();
    [, confirmBtn] = env.modalRoot.querySelector(".settings-dialog").querySelectorAll("button");
    confirmBtn.dispatchEvent({ type: "click" });
    await flushPromises();
    assert.equal(env.toastCalls.length, 3);
    assert.equal(env.toastCalls[2].options.error, true);
    assert.match(env.toastCalls[2].message, /ipc crashed/);
  });
});

describe("Animations subtab Restore theme defaults danger button and confirmation modal", () => {
  function renderAnimationsSubtab(env, themeName = "Clawd") {
    env.core.runtime.animOverridesSubtab = "animations";
    env.core.runtime.animationOverridesData = {
      theme: { id: "clawd", name: themeName },
      assets: [],
      sections: [],
      cards: [],
      sounds: [],
    };
    env.core.tabs.animOverrides.render(env.content, env.core);
    return env.content
      .querySelectorAll("button")
      .find((btn) => btn.textContent === "Restore theme defaults");
  }

  it("renders with .soft-btn.danger and is enabled for sound-only and hitbox-only overrides", () => {
    const soundOnlyEnv = createSettingsEnv({
      snapshot: {
        lang: "en",
        theme: "clawd",
        themeOverrides: {
          clawd: { sounds: { complete: { file: "done.mp3" } } },
        },
      },
    });
    const soundBtn = renderAnimationsSubtab(soundOnlyEnv);
    assert.ok(soundBtn);
    assert.ok(soundBtn.classList.contains("soft-btn"));
    assert.ok(soundBtn.classList.contains("danger"));
    assert.equal(soundBtn.disabled, false);

    const hitboxOnlyEnv = createSettingsEnv({
      snapshot: {
        lang: "en",
        theme: "clawd",
        themeOverrides: {
          clawd: { hitbox: { wide: { "thinking.svg": true } } },
        },
      },
    });
    const hitboxBtn = renderAnimationsSubtab(hitboxOnlyEnv);
    assert.ok(hitboxBtn);
    assert.equal(hitboxBtn.disabled, false);

    const emptyEnv = createSettingsEnv({
      snapshot: { lang: "en", theme: "clawd", themeOverrides: {} },
    });
    const emptyBtn = renderAnimationsSubtab(emptyEnv);
    assert.ok(emptyBtn);
    assert.equal(emptyBtn.disabled, true);
  });

  it("opens confirmation modal with Cancel focused, aborts cleanly on dismiss, and surfaces errors on failure", async () => {
    let mode = "ok";
    const env = createSettingsEnv({
      snapshot: {
        lang: "en",
        theme: "clawd",
        themeOverrides: {
          clawd: { sounds: { complete: { file: "done.mp3" } } },
        },
      },
      commandImpl: () => {
        if (mode === "ok") return Promise.resolve({ status: "ok" });
        if (mode === "error") return Promise.resolve({ status: "error", message: "write failed" });
        return Promise.reject(new Error("unexpected throw"));
      },
    });
    const resetAllBtn = renderAnimationsSubtab(env, "Clawd");

    // Dismiss via Cancel
    resetAllBtn.dispatchEvent({ type: "click" });
    await flushPromises();
    let dialog = env.modalRoot.querySelector(".settings-dialog");
    assert.ok(dialog);
    assert.equal(dialog.querySelector("h2").textContent, "Restore all theme defaults?");
    assert.match(dialog.querySelector("p").textContent, /Clawd/);
    let [cancelBtn, confirmBtn] = dialog.querySelectorAll("button");
    assert.equal(cancelBtn.textContent, "Cancel");
    assert.equal(confirmBtn.textContent, "Restore defaults");
    assert.equal(env.document.activeElement === cancelBtn, true);
    assert.ok(confirmBtn.classList.contains("settings-confirm-danger"));

    cancelBtn.dispatchEvent({ type: "click" });
    await flushPromises();
    assert.equal(env.commandCalls.length, 0);
    assert.equal(env.toastCalls.length, 0);

    // Dismiss via Escape
    resetAllBtn.dispatchEvent({ type: "click" });
    await flushPromises();
    env.dispatchKeyDown("Escape");
    await flushPromises();
    assert.equal(env.commandCalls.length, 0);

    // Confirm success
    resetAllBtn.dispatchEvent({ type: "click" });
    await flushPromises();
    [, confirmBtn] = env.modalRoot.querySelector(".settings-dialog").querySelectorAll("button");
    confirmBtn.dispatchEvent({ type: "click" });
    await flushPromises();
    assert.deepEqual(JSON.parse(JSON.stringify(env.commandCalls)), [
      { name: "resetThemeOverrides", payload: { themeId: "clawd" } },
    ]);
    assert.equal(env.toastCalls.length, 1);
    assert.equal(env.toastCalls[0].options.error, undefined);

    // Confirm non-ok error
    mode = "error";
    resetAllBtn.dispatchEvent({ type: "click" });
    await flushPromises();
    [, confirmBtn] = env.modalRoot.querySelector(".settings-dialog").querySelectorAll("button");
    confirmBtn.dispatchEvent({ type: "click" });
    await flushPromises();
    assert.equal(env.toastCalls.length, 2);
    assert.equal(env.toastCalls[1].options.error, true);
    assert.match(env.toastCalls[1].message, /write failed/);

    // Confirm rejection
    mode = "throw";
    resetAllBtn.dispatchEvent({ type: "click" });
    await flushPromises();
    [, confirmBtn] = env.modalRoot.querySelector(".settings-dialog").querySelectorAll("button");
    confirmBtn.dispatchEvent({ type: "click" });
    await flushPromises();
    assert.equal(env.toastCalls.length, 3);
    assert.equal(env.toastCalls[2].options.error, true);
    assert.match(env.toastCalls[2].message, /unexpected throw/);
  });
});
