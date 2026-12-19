"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SRC_DIR = path.join(__dirname, "..", "src");
const SETTINGS_HTML = path.join(SRC_DIR, "settings.html");
const SETTINGS_I18N = path.join(SRC_DIR, "settings-i18n.js");
const SETTINGS_ICONS = path.join(SRC_DIR, "settings-icons.js");
const SETTINGS_ANIM_MERGE = path.join(SRC_DIR, "settings-anim-overrides-merge.js");
const SETTINGS_UI_CORE = path.join(SRC_DIR, "settings-ui-core.js");
const SETTINGS_RENDERER = path.join(SRC_DIR, "settings-renderer.js");

const ALL_SIDEBAR_TABS = [
  "general",
  "pet",
  "notifications",
  "sessions",
  "permissions",
  "agents",
  "remote-ssh",
  "discord-presence",
  "theme",
  "animOverrides",
  "shortcuts",
  "recap",
  "about",
];

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

class FakeClassList {
  constructor(el) {
    this.el = el;
  }

  _values() {
    return new Set(String(this.el.className || "").split(/\s+/).filter(Boolean));
  }

  _set(values) {
    this.el.className = [...values].join(" ");
  }

  add(...names) {
    const values = this._values();
    for (const name of names) values.add(name);
    this._set(values);
  }

  remove(...names) {
    const values = this._values();
    for (const name of names) values.delete(name);
    this._set(values);
  }

  contains(name) {
    return this._values().has(name);
  }

  toggle(name, force) {
    const values = this._values();
    const shouldAdd = force === undefined ? !values.has(name) : !!force;
    if (shouldAdd) values.add(name);
    else values.delete(name);
    this._set(values);
    return shouldAdd;
  }
}

class FakeElement {
  constructor(tagName) {
    this.tagName = String(tagName || "").toUpperCase();
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.eventListeners = {};
    this.className = "";
    this._textContent = "";
    this._innerHTML = "";
    this.type = "";
    this.disabled = false;
    this.parentNode = null;
    this.scrollTop = 0;
    this.classList = new FakeClassList(this);
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  set textContent(value) {
    this._textContent = value == null ? "" : String(value);
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._innerHTML = "";
  }

  get textContent() {
    return this._textContent + this.children.map((child) => child.textContent).join("");
  }

  set innerHTML(value) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._textContent = "";
    const html = String(value || "");
    this._innerHTML = html;
    const stack = [this];
    const tagRe = /<\/?([a-zA-Z][\w-]*)([^>]*)>/g;
    let match;
    while ((match = tagRe.exec(html)) !== null) {
      const full = match[0];
      const tagName = match[1];
      const attrSource = match[2] || "";
      if (full.startsWith("</")) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const child = new FakeElement(tagName);
      const attrRe = /([:\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let attrMatch;
      while ((attrMatch = attrRe.exec(attrSource)) !== null) {
        const attrName = attrMatch[1];
        if (attrName === "/") continue;
        const attrValue = (attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? "")
          .replace(/&amp;/g, "&")
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">");
        child.setAttribute(attrName, attrValue);
      }
      stack[stack.length - 1].appendChild(child);
      const voidTag = /^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i.test(tagName);
      if (!full.endsWith("/>") && !voidTag) stack.push(child);
    }
  }

  get innerHTML() {
    return this._innerHTML;
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === "class") this.className = String(value);
    if (name === "id") this.id = String(value);
    if (name === "type") this.type = String(value);
    if (name.startsWith("data-")) {
      const key = name.slice(5).replace(/-([a-z])/g, (_m, ch) => ch.toUpperCase());
      this.dataset[key] = String(value);
    }
  }

  getAttribute(name) {
    return this.attributes[name];
  }

  removeAttribute(name) {
    delete this.attributes[name];
    if (name === "class") this.className = "";
    if (name === "id") delete this.id;
  }

  addEventListener(type, cb) {
    if (!this.eventListeners[type]) this.eventListeners[type] = [];
    this.eventListeners[type].push(cb);
  }

  removeEventListener(type, cb) {
    const listeners = this.eventListeners[type];
    if (!listeners) return;
    const idx = listeners.indexOf(cb);
    if (idx !== -1) listeners.splice(idx, 1);
  }

  click() {
    if (this.disabled) return;
    const listeners = this.eventListeners.click || [];
    for (const listener of [...listeners]) {
      listener({ type: "click", target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} });
    }
  }

  _matches(selector) {
    if (selector.startsWith(".")) return this.classList.contains(selector.slice(1));
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }

  querySelectorAll(selector) {
    const matches = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (child._matches(selector)) matches.push(child);
        visit(child);
      }
    };
    visit(this);
    return matches;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function createRendererHarness({
  getSnapshot,
  initialRequestedTab = null,
  persistedTab = "theme",
  disableI18n = false,
} = {}) {
  const body = new FakeElement("body");
  const sidebar = new FakeElement("nav");
  sidebar.id = "sidebar";
  const content = new FakeElement("main");
  content.id = "content";
  const toastStack = new FakeElement("div");
  toastStack.id = "toastStack";
  body.appendChild(sidebar);
  body.appendChild(content);
  body.appendChild(toastStack);

  const document = {
    title: "Clawd Settings",
    body,
    activeElement: body,
    createElement: (tag) => new FakeElement(tag),
    getElementById: (id) => {
      if (id === "sidebar") return sidebar;
      if (id === "content") return content;
      if (id === "toastStack") return toastStack;
      return null;
    },
  };

  const storage = new Map();
  if (persistedTab) {
    storage.set("clawd.settings.navigation.v1", JSON.stringify({
      activeTab: persistedTab,
      scrollPositions: {},
    }));
  }

  const requestedTabListeners = [];
  let pendingConsumeTab = initialRequestedTab;
  const warnings = [];
  const renderedTabs = [];

  const settingsAPI = {
    getSnapshot: getSnapshot || (() => Promise.resolve({ lang: "en" })),
    getPetTintOptions: () => Promise.resolve([]),
    getPetAccessoryOptions: () => Promise.resolve([]),
    getPetMouthAccessoryOptions: () => Promise.resolve([]),
    getShortcutFailures: () => Promise.resolve({}),
    listAgents: () => Promise.resolve([]),
    onRequestedTab: (cb) => {
      requestedTabListeners.push(cb);
      return () => {};
    },
    consumeRequestedTab: () => {
      const next = pendingConsumeTab;
      pendingConsumeTab = null;
      return next;
    },
    onChanged: () => {},
  };

  const stubTab = (id) => ({
    init(core) {
      core.tabs[id] = {
        render(panel, c) {
          renderedTabs.push({ id, hasSnapshot: c.state.snapshot !== null });
          const marker = document.createElement("div");
          marker.className = "tab-rendered-marker";
          marker.dataset.tabId = id;
          marker.textContent = `rendered:${id}`;
          panel.appendChild(marker);
        },
      };
    },
  });

  const context = {
    console: {
      ...console,
      warn: (...args) => warnings.push(args),
    },
    navigator: { platform: "Win32" },
    setTimeout: () => 1,
    clearTimeout: () => {},
    requestAnimationFrame: (cb) => {
      cb();
      return 1;
    },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
    },
    document,
    addEventListener: () => {},
    removeEventListener: () => {},
    window: null,
    globalThis: null,
    settingsAPI,
    ClawdSettingsSizeSlider: require("../src/settings-size-slider"),
    ClawdSettingsTabGeneral: stubTab("general"),
    ClawdSettingsTabPet: stubTab("pet"),
    ClawdSettingsTabNotifications: stubTab("notifications"),
    ClawdSettingsTabSessions: stubTab("sessions"),
    ClawdSettingsTabPermissions: stubTab("permissions"),
    ClawdSettingsTabAgents: stubTab("agents"),
    ClawdSettingsTabTheme: stubTab("theme"),
    ClawdSettingsTabAnimMap: { init() {} },
    ClawdSettingsTabAnimOverrides: stubTab("animOverrides"),
    ClawdSettingsTabShortcuts: stubTab("shortcuts"),
    ClawdSettingsTabTelegramApproval: { init() {} },
    ClawdSettingsTabDiscordPresence: stubTab("discord-presence"),
    ClawdSettingsTabRecap: stubTab("recap"),
    ClawdSettingsTabAbout: stubTab("about"),
    ClawdSettingsTabRemoteSsh: stubTab("remote-ssh"),
    ClawdSettingsTabMobile: { init() {} },
  };
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);

  if (disableI18n) {
    context.ClawdSettingsI18n = { STRINGS: { en: {} }, CONTRIBUTORS: [], MAINTAINERS: [] };
  } else {
    vm.runInContext(fs.readFileSync(SETTINGS_I18N, "utf8"), context);
  }
  vm.runInContext(fs.readFileSync(SETTINGS_ICONS, "utf8"), context);
  vm.runInContext(fs.readFileSync(SETTINGS_ANIM_MERGE, "utf8"), context);
  vm.runInContext(fs.readFileSync(SETTINGS_UI_CORE, "utf8"), context);
  vm.runInContext(fs.readFileSync(SETTINGS_RENDERER, "utf8"), context);

  return {
    context,
    core: context.ClawdSettingsCore,
    sidebar,
    content,
    storage,
    warnings,
    renderedTabs,
    emitRequestedTab(tab) {
      for (const listener of requestedTabListeners) listener(tab);
    },
  };
}

describe("settings-renderer deep-links and bootstrap retry", () => {
  it("includes static loading skeleton markup inside #sidebar and #content in settings.html", () => {
    const html = fs.readFileSync(SETTINGS_HTML, "utf8");
    assert.match(html, /id="sidebar"[^>]*aria-busy="true"[\s\S]*settings-bootstrap-skeleton-sidebar/);
    assert.match(html, /id="content"[^>]*aria-busy="true"[\s\S]*settings-bootstrap-skeleton-content/);
  });

  it("renders a loading skeleton immediately before getSnapshot settles", () => {
    const deferred = createDeferred();
    const harness = createRendererHarness({
      getSnapshot: () => deferred.promise,
    });

    assert.strictEqual(harness.sidebar.getAttribute("aria-busy"), "true");
    assert.strictEqual(harness.content.getAttribute("aria-busy"), "true");
    assert.ok(harness.sidebar.querySelector(".settings-bootstrap-skeleton-sidebar"));
    assert.ok(harness.content.querySelector(".settings-bootstrap-skeleton-content"));
    assert.strictEqual(harness.renderedTabs.length, 0);
  });

  it("accepts all 13 sidebar tab deep-links after bootstrap while keeping persist: false", async () => {
    const harness = createRendererHarness({ persistedTab: "theme" });
    await flushMicrotasks();

    assert.strictEqual(harness.core.state.activeTab, "theme");
    assert.strictEqual(harness.core.runtime.persistedSettingsTab, "theme");

    for (const tabId of ALL_SIDEBAR_TABS) {
      harness.emitRequestedTab(tabId);
      assert.strictEqual(harness.core.state.activeTab, tabId, `should select ${tabId}`);
      assert.strictEqual(
        harness.core.runtime.persistedSettingsTab,
        "theme",
        `deep-linking ${tabId} must not overwrite persistedSettingsTab`
      );
      const marker = harness.content.querySelector(".tab-rendered-marker");
      assert.ok(marker, `${tabId} should render into #content`);
      assert.strictEqual(marker.dataset.tabId, tabId);
    }

    const stored = JSON.parse(harness.storage.get("clawd.settings.navigation.v1"));
    assert.strictEqual(stored.activeTab, "theme");
  });

  it("queues pre-bootstrap deep-links and renders the requested tab once getSnapshot resolves", async () => {
    for (const tabId of ["agents", "general", "shortcuts", "remote-ssh", "discord-presence"]) {
      const deferred = createDeferred();
      const harness = createRendererHarness({
        getSnapshot: () => deferred.promise,
        initialRequestedTab: tabId,
        persistedTab: "pet",
      });

      // Must still show skeleton and must not render tab before snapshot arrives.
      assert.ok(harness.content.querySelector(".settings-bootstrap-skeleton-content"));
      assert.strictEqual(harness.renderedTabs.length, 0);

      deferred.resolve({ lang: "en" });
      await flushMicrotasks();

      assert.strictEqual(harness.core.state.activeTab, tabId);
      assert.strictEqual(harness.core.runtime.persistedSettingsTab, "pet");
      const marker = harness.content.querySelector(".tab-rendered-marker");
      assert.ok(marker, `expected ${tabId} to render after bootstrap`);
      assert.strictEqual(marker.dataset.tabId, tabId);
      assert.strictEqual(harness.renderedTabs[0].hasSnapshot, true);
    }
  });

  it("ignores unknown, non-string, or unregistered tab IDs safely without clearing active tab", async () => {
    const harness = createRendererHarness({ persistedTab: "agents" });
    await flushMicrotasks();

    assert.strictEqual(harness.core.state.activeTab, "agents");
    for (const invalid of ["nonexistent", "", null, undefined, 42, {}, "telegram-approval"]) {
      assert.doesNotThrow(() => harness.emitRequestedTab(invalid));
      assert.strictEqual(harness.core.state.activeTab, "agents");
    }
  });

  it("renders a localized error card on getSnapshot rejection, logs via console.warn, and recovers on Retry", async () => {
    let attempts = 0;
    const retryDeferred = createDeferred();
    const harness = createRendererHarness({
      initialRequestedTab: "agents",
      persistedTab: "general",
      getSnapshot: () => {
        attempts += 1;
        if (attempts === 1) return Promise.reject(new Error("IPC disconnected"));
        return retryDeferred.promise;
      },
    });

    await flushMicrotasks();

    assert.strictEqual(attempts, 1);
    assert.ok(
      harness.warnings.some((args) => String(args[0]).includes("getSnapshot failed")),
      "should log bootstrap failure with console.warn"
    );
    const card = harness.content.querySelector(".bootstrap-error-card");
    assert.ok(card, "should render inline bootstrap error card");
    assert.strictEqual(card.querySelector(".bootstrap-error-title").textContent, "Unable to load settings");
    assert.match(card.querySelector(".bootstrap-error-body").textContent, /settings snapshot/i);

    const retryBtn = card.querySelector(".bootstrap-retry-btn");
    assert.ok(retryBtn, "should render Retry button");
    assert.strictEqual(retryBtn.disabled, false);
    assert.strictEqual(retryBtn.textContent, "Retry");

    // Clicking Retry disables the button while retrying and re-runs getSnapshot().
    retryBtn.click();
    assert.strictEqual(attempts, 2);
    assert.strictEqual(retryBtn.disabled, true);
    assert.strictEqual(retryBtn.getAttribute("aria-busy"), "true");
    assert.strictEqual(retryBtn.textContent, "Retrying…");

    // Duplicate click while in-flight is ignored.
    retryBtn.click();
    assert.strictEqual(attempts, 2);

    // Resolving the retry renders the requested "agents" tab without overwriting persistedTab.
    retryDeferred.resolve({ lang: "en" });
    await flushMicrotasks();

    assert.strictEqual(harness.content.querySelector(".bootstrap-error-card"), null);
    assert.strictEqual(harness.core.state.activeTab, "agents");
    assert.strictEqual(harness.core.runtime.persistedSettingsTab, "general");
    const marker = harness.content.querySelector(".tab-rendered-marker");
    assert.ok(marker);
    assert.strictEqual(marker.dataset.tabId, "agents");
  });

  it("falls back to safe English strings when i18n keys are unavailable", async () => {
    const harness = createRendererHarness({
      disableI18n: true,
      getSnapshot: () => Promise.reject(new Error("store unavailable")),
    });

    await flushMicrotasks();

    const card = harness.content.querySelector(".bootstrap-error-card");
    assert.ok(card);
    assert.strictEqual(card.querySelector(".bootstrap-error-title").textContent, "Unable to load settings");
    assert.strictEqual(card.querySelector(".bootstrap-retry-btn").textContent, "Retry");
  });
});
