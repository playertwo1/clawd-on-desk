"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ABOUT_SOURCE = path.join(__dirname, "..", "src", "settings-tab-about.js");
const SETTINGS_CSS = path.join(__dirname, "..", "src", "settings.css");
const HERO_SVG_PATH = path.join(__dirname, "..", "assets", "svg", "clawd-about-hero.svg");

class FakeClassList {
  constructor(el) {
    this.el = el;
    this.set = new Set();
  }

  _syncFromString(str) {
    this.set = new Set(
      String(str || "")
        .split(/\s+/)
        .filter(Boolean)
    );
  }

  _syncToElement() {
    this.el._className = [...this.set].join(" ");
  }

  add(...tokens) {
    for (const token of tokens) this.set.add(token);
    this._syncToElement();
  }

  remove(...tokens) {
    for (const token of tokens) this.set.delete(token);
    this._syncToElement();
  }

  toggle(token, force) {
    if (force === undefined) {
      if (this.set.has(token)) {
        this.set.delete(token);
        this._syncToElement();
        return false;
      }
      this.set.add(token);
      this._syncToElement();
      return true;
    }
    if (force) {
      this.set.add(token);
      this._syncToElement();
      return true;
    }
    this.set.delete(token);
    this._syncToElement();
    return false;
  }

  contains(token) {
    return this.set.has(token);
  }
}

class FakeElement {
  constructor(tagName) {
    this.tagName = String(tagName || "").toUpperCase();
    this.children = [];
    this.eventListeners = {};
    this.attributes = {};
    this.style = {};
    this.textContent = "";
    this.disabled = false;
    this.type = "";
    this.id = "";
    this.title = "";
    this.href = "";
    this.parentNode = null;
    this._className = "";
    this.classList = new FakeClassList(this);
    this._innerHTML = "";
  }

  get className() {
    return this._className;
  }

  set className(value) {
    this._className = String(value || "");
    this.classList._syncFromString(this._className);
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(value) {
    this._innerHTML = String(value || "");
    this.children = [];
    if (this._innerHTML.includes("<svg")) {
      const svg = new FakeElement("svg");
      if (this._innerHTML.includes('id="shake-slot"')) {
        const shakeSlot = new FakeElement("g");
        shakeSlot.id = "shake-slot";
        shakeSlot.className = "shake-slot";
        svg.appendChild(shakeSlot);
      }
      this.appendChild(svg);
    }
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  getAttribute(name) {
    return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
  }

  addEventListener(type, listener) {
    if (!this.eventListeners[type]) this.eventListeners[type] = [];
    this.eventListeners[type].push(listener);
  }

  removeEventListener(type, listener) {
    const listeners = this.eventListeners[type];
    if (!listeners) return;
    this.eventListeners[type] = listeners.filter((fn) => fn !== listener);
  }

  dispatchEvent(event) {
    const listeners = this.eventListeners[event.type] || [];
    for (const listener of [...listeners]) listener(event);
  }

  getBoundingClientRect() {
    return { top: 0, left: 0, width: 140, height: 112 };
  }

  contains(node) {
    if (node === this) return true;
    for (const child of this.children) {
      if (child.contains(node)) return true;
    }
    return false;
  }

  _matches(selector) {
    if (selector.startsWith(".")) {
      return this.classList.contains(selector.slice(1));
    }
    if (selector.startsWith("#")) {
      return this.id === selector.slice(1);
    }
    return this.tagName === selector.toUpperCase();
  }

  querySelector(selector) {
    for (const child of this.children) {
      if (child._matches(selector)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function flushPromises() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function renderAboutTabForTest({
  aboutInfo = {},
  checkForUpdates = () => Promise.resolve({ state: "up-to-date" }),
} = {}) {
  const body = new FakeElement("body");
  const parent = new FakeElement("main");
  body.appendChild(parent);

  const toastCalls = [];
  const checkCalls = [];

  const strings = {
    aboutCrabLabel: "Clawd mascot",
    aboutTagline: "A desktop pet for coding agents",
    aboutVersionLabel: "Version",
    aboutUpdateAvailableHint: "v{version} available",
    aboutCheckForUpdates: "Check for Updates",
    aboutCheckingForUpdates: "Checking...",
    aboutEasterEggToast: "Clawd approves!",
    autoUpdateCheck: "Auto-check updates",
    autoUpdateCheckDescription: "Check automatically in the background",
    aboutMaintainersLabel: "Maintainers",
    aboutContributorsLabel: "Contributors",
    aboutFooter: "Made with care",
    aboutCleanupButton: "Remove integrations",
  };

  const document = {
    body,
    createElement: (tagName) => new FakeElement(tagName),
  };

  const context = {
    console,
    document,
    window: null,
    globalThis: null,
    settingsAPI: {
      getAboutInfo: () =>
        Promise.resolve({
          version: "1.8.0",
          pendingUpdateVersion: "1.9.0",
          autoUpdateCheck: true,
          updateCheckSnapshot: { state: "idle" },
          heroSvgContent: fs.readFileSync(HERO_SVG_PATH, "utf8"),
          ...aboutInfo,
        }),
      checkForUpdates: () => {
        checkCalls.push(Date.now());
        return checkForUpdates();
      },
      update: () => Promise.resolve({ status: "ok" }),
      command: () => Promise.resolve({ status: "ok" }),
    },
  };
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(ABOUT_SOURCE, "utf8"), context);

  const core = {
    state: {
      snapshot: { autoUpdateCheck: true },
      mountedControls: {
        aboutAutoUpdate: null,
        aboutUpdateStatus: null,
        aboutUpdateErrorDisclosure: null,
      },
    },
    runtime: {
      about: {
        infoCache: null,
        clickCount: 0,
        updateCheckSnapshot: { state: "idle" },
      },
    },
    helpers: {
      t: (key) => strings[key] || key,
      openExternalSafe: () => {},
      disposeMountedDisposable: () => {},
      registerMountedDisposable: (item) => item,
      buildSwitch: () => {
        const el = document.createElement("button");
        el.type = "button";
        el.className = "about-auto-update-switch";
        return {
          element: el,
          setState: () => {},
          setOnToggle: () => {},
        };
      },
      showSettingsConfirmModal: () => Promise.resolve("cancel"),
    },
    ops: {
      showToast: (message, options) => toastCalls.push({ message, options }),
    },
    i18n: { MAINTAINERS: [], CONTRIBUTORS: [] },
    tabs: {},
  };

  context.ClawdSettingsTabAbout.init(core);
  core.tabs.about.render(parent);
  await flushPromises();

  return { parent, core, toastCalls, checkCalls };
}

describe("About tab native button accessibility", () => {
  it("renders about-crab-wrap as a native button with accessible name and decorative hero SVG", async () => {
    const { parent, toastCalls } = await renderAboutTabForTest();

    const crabWrap = parent.querySelector(".about-crab-wrap");
    assert.ok(crabWrap, "about-crab-wrap must be rendered");
    assert.equal(crabWrap.tagName, "BUTTON");
    assert.equal(crabWrap.type, "button");
    assert.equal(crabWrap.getAttribute("aria-label"), "Clawd mascot");
    assert.equal(crabWrap.title, "Clawd");

    const heroSvg = crabWrap.querySelector("svg");
    assert.ok(heroSvg, "hero SVG must be injected inside crabWrap");
    assert.equal(heroSvg.getAttribute("aria-hidden"), "true");

    const shakeSlot = crabWrap.querySelector("#shake-slot");
    assert.ok(shakeSlot, "#shake-slot must be preserved inside crabWrap");
    assert.equal(shakeSlot.classList.contains("shake"), false);

    crabWrap.dispatchEvent({ type: "click" });
    assert.equal(shakeSlot.classList.contains("shake"), true);
    shakeSlot.dispatchEvent({ type: "animationend" });
    assert.equal(shakeSlot.classList.contains("shake"), false);

    for (let i = 0; i < 6; i++) {
      crabWrap.dispatchEvent({ type: "click" });
    }
    assert.equal(toastCalls.length, 1);
    assert.equal(toastCalls[0].message, "Clawd approves!");
  });

  it("renders about-update-hint as a native button that triggers update checks and disables while busy", async () => {
    const pendingCheck = createDeferred();
    const { parent, core, checkCalls } = await renderAboutTabForTest({
      aboutInfo: { pendingUpdateVersion: "v2.0.0" },
      checkForUpdates: () => pendingCheck.promise,
    });

    const hintBtn = parent.querySelector(".about-update-hint");
    const updateBtn = parent.querySelector(".about-check-update-btn");
    assert.ok(hintBtn, "about-update-hint must be rendered when pendingUpdateVersion is set");
    assert.ok(updateBtn, "about-check-update-btn must be rendered");

    assert.equal(hintBtn.tagName, "BUTTON");
    assert.equal(hintBtn.type, "button");
    assert.equal(hintBtn.textContent, "· v2.0.0 available");
    assert.equal(hintBtn.getAttribute("aria-label"), "v2.0.0 available — Check for Updates");
    assert.equal(hintBtn.style.cursor, undefined);
    assert.equal(hintBtn.disabled, false);
    assert.equal(hintBtn.getAttribute("aria-busy"), "false");

    hintBtn.dispatchEvent({ type: "click" });
    assert.equal(checkCalls.length, 1);
    assert.equal(hintBtn.disabled, true);
    assert.equal(hintBtn.getAttribute("aria-busy"), "true");
    assert.equal(updateBtn.disabled, true);
    assert.equal(updateBtn.getAttribute("aria-busy"), "true");

    // Repeated activation while disabled must not trigger another check
    hintBtn.dispatchEvent({ type: "click" });
    assert.equal(checkCalls.length, 1);

    // Downloading state keeps both buttons disabled
    core.tabs.about.applyUpdateCheckStatus({ state: "downloading" });
    assert.equal(hintBtn.disabled, true);
    assert.equal(hintBtn.getAttribute("aria-busy"), "true");
    assert.equal(updateBtn.disabled, true);
    assert.equal(updateBtn.getAttribute("aria-busy"), "true");

    pendingCheck.resolve({ state: "up-to-date" });
    await flushPromises();
    assert.equal(hintBtn.disabled, false);
    assert.equal(hintBtn.getAttribute("aria-busy"), "false");
    assert.equal(updateBtn.disabled, false);
    assert.equal(updateBtn.getAttribute("aria-busy"), "false");
  });

  it("defines button reset and :focus-visible token rules in src/settings.css", () => {
    const css = fs.readFileSync(SETTINGS_CSS, "utf8");

    assert.match(
      css,
      /\.about-crab-wrap\s*\{[^}]*background:\s*transparent;[^}]*border:\s*none;[^}]*padding:\s*0;[^}]*border-radius:\s*10px;/s
    );
    assert.match(
      css,
      /\.about-crab-wrap:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring-width\)\s+solid\s+var\(--focus-ring-color\);[^}]*outline-offset:\s*var\(--focus-ring-offset\);[^}]*box-shadow:\s*0\s+0\s+0\s+var\(--focus-ring-offset\)\s+var\(--focus-ring-inner\);/s
    );

    assert.match(
      css,
      /\.about-update-hint\s*\{[^}]*background:\s*transparent;[^}]*border:\s*none;[^}]*padding:\s*2px\s+4px;[^}]*font:\s*inherit;[^}]*color:\s*var\(--accent-text\);[^}]*cursor:\s*pointer;/s
    );
    assert.match(
      css,
      /\.about-update-hint:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring-width\)\s+solid\s+var\(--focus-ring-color\);[^}]*outline-offset:\s*var\(--focus-ring-offset\);[^}]*box-shadow:\s*0\s+0\s+0\s+var\(--focus-ring-offset\)\s+var\(--focus-ring-inner\);/s
    );
    assert.match(css, /\.about-update-hint:disabled\s*\{[^}]*opacity:\s*0\.55;/s);
  });
});
