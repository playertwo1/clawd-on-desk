"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SRC_DIR = path.join(__dirname, "..", "src");
const { SUPPORTED_LANGS } = require("../src/i18n");

class FakeElement {
  constructor(tagName) {
    this.tagName = String(tagName || "div").toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.parentElement = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = {};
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
    }
  }

  appendChild(child) {
    child.parentNode = this;
    child.parentElement = this;
    this.children.push(child);
    return child;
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

function loadSettingsCoreWithFakeDom() {
  const docListeners = new Map();
  const body = new FakeElement("body");
  const appRoot = new FakeElement("div");
  appRoot.className = "app";
  const launchButton = new FakeElement("button");
  appRoot.appendChild(launchButton);
  const modalRoot = new FakeElement("div");
  modalRoot.id = "modalRoot";
  body.appendChild(appRoot);
  body.appendChild(modalRoot);

  const document = {
    body,
    activeElement: launchButton,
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
  launchButton.focus = () => {
    launchButton.focused = true;
    document.activeElement = launchButton;
  };

  const context = {
    console,
    document,
    navigator: { platform: "Linux" },
    window: null,
    globalThis: null,
    setTimeout,
    clearTimeout,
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
    ClawdSettingsI18n: {
      STRINGS: { en: {} },
      MAINTAINERS: [],
      CONTRIBUTORS: [],
    },
  };
  context.window = context;
  context.globalThis = context;
  const { SETTINGS_UI_CORE_SCRIPTS } = require("./helpers/settings-ui-core-scripts");
  for (const file of SETTINGS_UI_CORE_SCRIPTS) {
    vm.runInNewContext(fs.readFileSync(path.join(SRC_DIR, file), "utf8"), context, {
      filename: file,
    });
  }

  return {
    core: context.ClawdSettingsCore,
    document,
    modalRoot,
    launchButton,
    dispatchKeyDown(key) {
      const listeners = docListeners.get("keydown");
      if (!listeners) return;
      for (const listener of [...listeners]) {
        listener({ key, preventDefault() {}, stopPropagation() {} });
      }
    },
  };
}

function stripJsComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

describe("Settings themed confirmation modals", () => {
  it("gates requireCheckbox actions until the acknowledgment checkbox is checked", async () => {
    const env = loadSettingsCoreWithFakeDom();
    const resultPromise = env.core.helpers.showSettingsConfirmModal({
      title: "Emergency reset remote identity?",
      detail: "Reject both current identity generations?",
      checkboxLabel: "This emergency security action interrupts remote reporting.",
      checkboxChecked: false,
      actions: [
        { id: "cancel", label: "Cancel", tone: "neutral", defaultFocus: true },
        { id: "revoke", label: "Reset identity", tone: "danger", requireCheckbox: true },
      ],
    });

    const dialog = env.modalRoot.querySelector(".settings-dialog");
    assert.ok(dialog);
    assert.equal(dialog.getAttribute("role"), "dialog");
    assert.equal(dialog.getAttribute("aria-modal"), "true");

    const checkbox = dialog.querySelector("input");
    const buttons = dialog.querySelectorAll("button");
    assert.ok(checkbox);
    assert.equal(buttons.length, 2);
    const [cancelBtn, revokeBtn] = buttons;

    assert.equal(env.document.activeElement === cancelBtn, true);
    assert.equal(cancelBtn.disabled, false);
    assert.equal(revokeBtn.disabled, true);

    // Clicking while unchecked must not resolve the modal
    revokeBtn.dispatchEvent({ type: "click" });
    assert.equal(env.modalRoot.children.length, 1);

    // Checking enables the danger button immediately; unchecking disables it again
    checkbox.checked = true;
    checkbox.dispatchEvent({ type: "change" });
    assert.equal(revokeBtn.disabled, false);

    checkbox.checked = false;
    checkbox.dispatchEvent({ type: "change" });
    assert.equal(revokeBtn.disabled, true);

    // Re-check and confirm
    checkbox.checked = true;
    checkbox.dispatchEvent({ type: "change" });
    assert.equal(revokeBtn.disabled, false);
    revokeBtn.dispatchEvent({ type: "click" });

    assert.equal(await resultPromise, "revoke");
    assert.equal(env.modalRoot.children.length, 0);
  });

  it("aborts checkbox-gated modal cleanly on Escape without resolving to the danger action", async () => {
    const env = loadSettingsCoreWithFakeDom();
    const resultPromise = env.core.helpers.showSettingsConfirmModal({
      title: "Emergency reset remote identity?",
      detail: "Reject both current identity generations?",
      checkboxLabel: "Confirm once more to continue.",
      checkboxChecked: false,
      actions: [
        { id: "cancel", label: "Cancel", tone: "neutral", defaultFocus: true },
        { id: "revoke", label: "Reset identity", tone: "danger", requireCheckbox: true },
      ],
    });

    env.dispatchKeyDown("Escape");
    assert.equal(await resultPromise, null);
    assert.equal(env.modalRoot.children.length, 0);
  });

  it("forbids native confirm() and window.confirm() calls across all src/settings-tab-*.js files", () => {
    const tabFiles = fs
      .readdirSync(SRC_DIR)
      .filter((name) => /^settings-tab-.*\.js$/.test(name))
      .sort();
    assert.ok(tabFiles.length > 0, "expected settings-tab-*.js files in src/");

    const violations = [];
    for (const file of tabFiles) {
      const source = fs.readFileSync(path.join(SRC_DIR, file), "utf8");
      const code = stripJsComments(source);
      const matches = code.match(/(?:window\s*\.\s*|\b)confirm\s*\(/g);
      if (matches && matches.length > 0) {
        violations.push(`${file}: ${matches.join(", ")}`);
      }
    }
    assert.deepEqual(
      violations,
      [],
      `Settings tabs must use helpers.showSettingsConfirmModal() instead of native confirm():\n${violations.join("\n")}`
    );
  });

  it("localizes all migrated confirmation modal titles and action labels across all 7 locales with no English fallback leaks", () => {
    const ctx = {};
    ctx.globalThis = ctx;
    vm.runInNewContext(fs.readFileSync(path.join(SRC_DIR, "settings-i18n.js"), "utf8"), ctx, {
      filename: "settings-i18n.js",
    });
    const strings = ctx.ClawdSettingsI18n.STRINGS;
    const NEW_KEYS = [
      "remoteSshDeleteConfirmTitle",
      "remoteSshDeleteConfirmAction",
      "remoteSshDeleteCleanupFailedConfirmTitle",
      "remoteSshDeleteCleanupFailedConfirmAction",
      "remoteSshEnableIsolationConfirmTitle",
      "remoteSshEnableIsolationConfirmAction",
      "remoteSshDisableIsolationConfirmTitle",
      "remoteSshDisableIsolationConfirmAction",
      "remoteSshForceRevokeOldConfirmTitle",
      "remoteSshForceRevokeOldConfirmAction",
      "remoteSshForceRevokeAllConfirmTitle",
      "remoteSshForceRevokeAllConfirmAction",
      "remoteSshLegacyMigrationConfirmTitle",
      "remoteSshLegacyMigrationConfirmAction",
      "mobileResetConfirmTitle",
      "mobileResetCancel",
      "mobileResetConfirmAction",
      "deepseekBalanceForgetConfirmTitle",
      "deepseekBalanceForgetCancel",
      "deepseekBalanceForgetConfirmAction",
      "kimiQuotaForgetConfirmTitle",
      "kimiQuotaForgetCancel",
      "kimiQuotaForgetConfirmAction",
      "animMapResetAll",
      "animMapResetConfirmTitle",
      "animMapResetConfirmDetail",
      "animMapResetConfirmCancel",
      "animMapResetConfirmAction",
      "toastAnimMapSwitchesResetOk",
      "toastAnimMapSwitchesResetFailed",
      "animOverridesResetConfirmTitle",
      "animOverridesResetConfirmDetail",
      "animOverridesResetConfirmCancel",
      "animOverridesResetConfirmAction",
      "toastAnimOverridesResetFailed",
    ];
    for (const lang of SUPPORTED_LANGS) {
      for (const key of NEW_KEYS) {
        const value = strings[lang][key];
        assert.equal(typeof value, "string", `${lang}.${key} must be a string`);
        assert.ok(value.trim().length > 0, `${lang}.${key} must be non-empty`);
        if (lang !== "en") {
          assert.notEqual(
            value,
            strings.en[key],
            `${lang}.${key} must be translated instead of falling back to English`
          );
        }
      }
    }
  });
});
