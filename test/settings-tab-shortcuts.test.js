"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SRC_DIR = path.join(__dirname, "..", "src");
const { SETTINGS_UI_CORE_SCRIPTS } = require("./helpers/settings-ui-core-scripts");

class FakeClassList {
  constructor() {
    this._set = new Set();
  }
  add(...names) {
    for (const n of names) if (n) this._set.add(n);
  }
  remove(...names) {
    for (const n of names) this._set.delete(n);
  }
  contains(n) {
    return this._set.has(n);
  }
  toggle(n, force) {
    if (force === undefined) {
      if (this._set.has(n)) {
        this._set.delete(n);
        return false;
      }
      this._set.add(n);
      return true;
    }
    if (force) this._set.add(n);
    else this._set.delete(n);
    return !!force;
  }
}

class FakeElement {
  constructor(tagName) {
    this.tagName = String(tagName || "div").toUpperCase();
    this.children = [];
    this.attributes = new Map();
    this.dataset = {};
    this.style = {};
    this.listeners = new Map();
    this.classList = new FakeClassList();
    this.parentElement = null;
    this.parentNode = null;
    this.disabled = false;
    this.title = "";
    this.type = "";
    this.tabIndex = 0;
    this._textContent = "";
    this._className = "";
  }
  get className() {
    return this._className;
  }
  set className(val) {
    this._className = String(val || "");
    this.classList = new FakeClassList();
    for (const cls of this._className.split(/\s+/).filter(Boolean)) this.classList.add(cls);
  }
  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join("");
  }
  set textContent(val) {
    this._textContent = String(val ?? "");
    this.children = [];
  }
  appendChild(child) {
    child.parentElement = this;
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    if (child) {
      child.parentElement = null;
      child.parentNode = null;
    }
    return child;
  }
  replaceChildren(...nodes) {
    for (const c of this.children) {
      c.parentElement = null;
      c.parentNode = null;
    }
    this.children = [];
    for (const n of nodes) if (n && typeof n === "object") this.appendChild(n);
  }
  get innerHTML() {
    return this._innerHTML || "";
  }
  set innerHTML(val) {
    this._innerHTML = String(val ?? "");
    if (this._innerHTML === "") this.replaceChildren();
  }
  append(...nodes) {
    for (const n of nodes) if (n && typeof n === "object") this.appendChild(n);
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
    if (k === "tabindex") this.tabIndex = Number(v);
  }
  getAttribute(k) {
    return this.attributes.has(k) ? this.attributes.get(k) : null;
  }
  removeAttribute(k) {
    this.attributes.delete(k);
  }
  hasAttribute(k) {
    return this.attributes.has(k);
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode || cur.parentElement;
    }
    return false;
  }
  remove() {
    if (this.parentNode && Array.isArray(this.parentNode.children)) {
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
    }
    this.parentNode = null;
    this.parentElement = null;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  click() {
    if (this.disabled) return;
    for (const fn of this.listeners.get("click") || []) fn({ target: this, preventDefault() {} });
  }
  focus() {
    if (this._ownerDocument) this._ownerDocument.activeElement = this;
  }
  querySelectorAll(sel) {
    const out = [];
    const selectors = sel
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const matchSingle = (el, single) => {
      if (single.startsWith(".")) return el.classList.contains(single.slice(1));
      if (single.startsWith("#")) return el.id === single.slice(1);
      if (single.includes(":not(:disabled)")) {
        const tag = single.split(":")[0];
        return el.tagName.toLowerCase() === tag.toLowerCase() && !el.disabled;
      }
      return el.tagName.toLowerCase() === single.toLowerCase();
    };
    const match = (el) => selectors.some((s) => matchSingle(el, s));
    const walk = (node) => {
      for (const c of node.children) {
        if (match(c)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
}

function loadShortcutsHarness({ shortcuts = {}, lang = "en", platform = "MacIntel" } = {}) {
  const commands = [];
  const renderCalls = [];
  const focusCalls = [];
  const docListeners = new Map();
  const body = new FakeElement("body");
  const modalRoot = new FakeElement("div");
  modalRoot.id = "modalRoot";
  body.appendChild(modalRoot);
  const document = {
    body,
    activeElement: null,
    createElement(tag) {
      const el = new FakeElement(tag);
      el._ownerDocument = document;
      return el;
    },
    getElementById: (id) => (id === "modalRoot" ? modalRoot : null),
    querySelector: (sel) => body.querySelector(sel),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(type, ev) {
      for (const fn of [...(docListeners.get(type) || [])]) fn(ev);
    },
  };
  body._ownerDocument = document;
  modalRoot._ownerDocument = document;
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb) => cb(),
    addEventListener: () => {},
    removeEventListener: () => {},
    navigator: { platform },
    document,
    window: null,
    localStorage: { getItem: () => null, setItem: () => {} },
    settingsAPI: {
      command: (action, payload) => {
        commands.push({ action, payload });
        return Promise.resolve({ status: "ok" });
      },
      enterShortcutRecording: () => Promise.resolve({ status: "ok" }),
      exitShortcutRecording: () => Promise.resolve({ status: "ok" }),
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const scripts = [
    "shortcut-actions.js",
    "settings-size-slider.js",
    "settings-i18n.js",
    ...SETTINGS_UI_CORE_SCRIPTS,
    "settings-tab-shortcuts.js",
  ];
  for (const file of scripts) {
    vm.runInNewContext(fs.readFileSync(path.join(SRC_DIR, file), "utf8"), sandbox, {
      filename: file,
    });
  }
  const core = sandbox.ClawdSettingsCore;
  core.state.snapshot = { lang, shortcuts };
  core.state.activeTab = "shortcuts";
  const origRequestRender = core.ops.requestRender;
  core.ops.requestRender = (opts) => {
    renderCalls.push(opts);
    return origRequestRender(opts);
  };
  const origFocus = core.ops.focusSettingsTarget;
  core.ops.focusSettingsTarget = (key) => {
    focusCalls.push(key);
    return origFocus(key);
  };
  sandbox.ClawdSettingsTabShortcuts.init(core);
  return { core, document, modalRoot, commands, renderCalls, focusCalls };
}

describe("Settings Shortcuts tab decluttering, confirmation, localization, and focus", () => {
  it("splits editable and built-in bindings into two titled sections with zero buttons on built-in rows", () => {
    const { core, document } = loadShortcutsHarness({
      shortcuts: {
        toggleVisibility: "CommandOrControl+Shift+H",
      },
    });
    const parent = document.createElement("main");
    core.tabs.shortcuts.render(parent, core);

    const sections = parent.querySelectorAll(".section");
    assert.equal(sections.length, 2, "should render editable and built-in sections");
    const fixedRows = parent.querySelectorAll(".shortcut-row-fixed");
    assert.equal(fixedRows.length, 6, "should render 6 built-in rows");
    for (const row of fixedRows) {
      assert.equal(
        row.querySelectorAll("button").length,
        0,
        "built-in rows must have zero buttons"
      );
    }
  });

  it("disables per-row Reset and header Reset All when all shortcuts match defaults, and confirms Reset All when customized", async () => {
    const defaultHarness = loadShortcutsHarness({});
    const allDefaults = {};
    for (const [id, meta] of Object.entries(defaultHarness.core.i18n.SHORTCUT_ACTIONS)) {
      allDefaults[id] = meta.defaultAccelerator ?? null;
    }
    defaultHarness.core.state.snapshot.shortcuts = allDefaults;
    const defaultParent = defaultHarness.document.createElement("main");
    defaultHarness.core.tabs.shortcuts.render(defaultParent, defaultHarness.core);
    const defaultHeadBtn = defaultParent.querySelector(".shortcuts-head").querySelector("button");
    assert.equal(
      defaultHeadBtn.disabled,
      true,
      "Reset All should be disabled when all shortcuts match defaults"
    );
    assert.equal(
      defaultHeadBtn.classList.contains("accent"),
      false,
      "Reset All must use neutral tone"
    );

    const customHarness = loadShortcutsHarness({
      shortcuts: {
        ...allDefaults,
        [Object.keys(allDefaults)[0]]: "CommandOrControl+Alt+K",
      },
    });
    const customParent = customHarness.document.createElement("main");
    customHarness.core.tabs.shortcuts.render(customParent, customHarness.core);
    const customHeadBtn = customParent.querySelector(".shortcuts-head").querySelector("button");
    assert.equal(customHeadBtn.disabled, false);

    // Open real confirmation modal, check title/detail/buttons/default focus, and click Cancel
    customHeadBtn.click();
    await new Promise((r) => setImmediate(r));
    const dialogText = customHarness.modalRoot.textContent;
    assert.ok(dialogText.includes(customHarness.core.helpers.t("shortcutResetAllConfirmTitle")));
    assert.ok(dialogText.includes(customHarness.core.helpers.t("shortcutResetAllConfirmMessage")));
    const modalButtons = customHarness.modalRoot.querySelectorAll("button");
    assert.equal(
      modalButtons.length,
      2,
      "Reset All modal must render Cancel and Reset All buttons"
    );
    const cancelBtn = modalButtons.find(
      (btn) => btn.textContent === customHarness.core.helpers.t("shortcutResetAllCancel")
    );
    const confirmBtn = modalButtons.find(
      (btn) => btn.textContent === customHarness.core.helpers.t("shortcutResetAllButton")
    );
    assert.ok(cancelBtn, "Cancel button must render");
    assert.ok(confirmBtn, "Reset All confirm button must render");
    assert.equal(
      customHarness.document.activeElement,
      cancelBtn,
      "Default focus must land on Cancel button"
    );
    cancelBtn.click();
    await new Promise((r) => setImmediate(r));
    assert.equal(customHarness.commands.length, 0, "Cancelling modal must not reset shortcuts");

    // Re-open and dismiss with Escape
    customHeadBtn.click();
    await new Promise((r) => setImmediate(r));
    assert.equal(customHarness.modalRoot.querySelectorAll("button").length, 2);
    customHarness.document.dispatchEvent("keydown", {
      key: "Escape",
      preventDefault() {},
      stopPropagation() {},
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(customHarness.commands.length, 0, "Escape dismissal must not reset shortcuts");

    // Re-open and click Reset All confirm button
    customHeadBtn.click();
    await new Promise((r) => setImmediate(r));
    const confirmBtn2 = customHarness.modalRoot
      .querySelectorAll("button")
      .find((btn) => btn.textContent === customHarness.core.helpers.t("shortcutResetAllButton"));
    confirmBtn2.click();
    await new Promise((r) => setImmediate(r));
    assert.equal(customHarness.commands.length, 1, "Confirming modal must reset shortcuts");
    assert.equal(customHarness.commands[0].action, "resetAllShortcuts");
  });

  it("localizes Click pet gestures in non-English locales and emits data-settings-focus-key on buttons", () => {
    const { core, document } = loadShortcutsHarness({ lang: "ja", platform: "MacIntel" });
    const parent = document.createElement("main");
    core.tabs.shortcuts.render(parent, core);

    const fixedValues = parent
      .querySelectorAll(".shortcut-row-fixed")
      .map((row) => row.querySelector(".shortcut-value").textContent);
    assert.ok(fixedValues.includes("ペットをクリック"));
    assert.ok(fixedValues.includes("⌘ + ペットをクリック"));

    const editableButtons = parent.querySelectorAll(".section")[0].querySelectorAll("button");
    assert.ok(editableButtons.length > 0);
    for (const btn of editableButtons) {
      assert.ok(
        btn.getAttribute("data-settings-focus-key"),
        "every shortcut button must emit data-settings-focus-key"
      );
    }
  });
});
