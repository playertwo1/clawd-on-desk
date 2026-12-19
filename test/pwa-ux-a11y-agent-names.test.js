"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const { webcrypto } = require("node:crypto");

const { getAllAgents } = require(path.join(__dirname, "../agents/registry"));
const { resolveAgentDisplayName, getAgentDisplayNameMap } = require(path.join(__dirname, "../src/agent-display-name"));
const { resolveStrings } = require(path.join(__dirname, "../src/network/mobile-pwa-i18n"));

const pwaJs = fs.readFileSync(path.join(__dirname, "../pwa/app.js"), "utf8");
const pwaHtml = fs.readFileSync(path.join(__dirname, "../pwa/index.html"), "utf8");
const pwaCss = fs.readFileSync(path.join(__dirname, "../pwa/style.css"), "utf8");
const dashboardRendererJs = fs.readFileSync(path.join(__dirname, "../src/dashboard-renderer.js"), "utf8");
const dashboardJs = fs.readFileSync(path.join(__dirname, "../src/dashboard.js"), "utf8");

function createFakeElement(tag = "div") {
  const attrs = new Map();
  const classes = new Set();
  const listeners = new Map();
  let _textContent = "";
  let _innerHTML = "";
  const el = {
    tagName: String(tag).toUpperCase(),
    id: "",
    type: "",
    value: "",
    get textContent() { return _textContent; },
    set textContent(v) {
      _textContent = String(v == null ? "" : v);
      _innerHTML = _textContent
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    },
    get innerHTML() { return _innerHTML; },
    set innerHTML(v) {
      _innerHTML = String(v == null ? "" : v);
      if (typeof el._onInnerHtml === "function") el._onInnerHtml(_innerHTML);
    },
    className: "",
    style: {},
    dataset: {},
    children: [],
    parentNode: null,
    focused: false,
    setAttribute(name, value) {
      const val = String(value);
      attrs.set(name, val);
      if (name === "id") this.id = val;
      if (name === "type") this.type = val;
      if (name === "class") {
        this.className = val;
        classes.clear();
        for (const c of val.split(/\s+/).filter(Boolean)) classes.add(c);
      }
      if (name.startsWith("data-")) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[key] = val;
      }
    },
    getAttribute(name) {
      if (name === "id" && this.id) return this.id;
      return attrs.has(name) ? attrs.get(name) : null;
    },
    hasAttribute(name) {
      return attrs.has(name);
    },
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    replaceChildren(...nodes) {
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    },
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event = {}) {
      const evt = {
        type,
        target: this,
        currentTarget: this,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        ...event,
      };
      for (const fn of [...(listeners.get(type) || [])]) fn.call(this, evt);
      return evt;
    },
    click() {
      return this.dispatch("click");
    },
    focus() {
      this.focused = true;
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    classList: {
      add(...keys) {
        for (const k of keys) classes.add(k);
        el.className = Array.from(classes).join(" ");
      },
      remove(...keys) {
        for (const k of keys) classes.delete(k);
        el.className = Array.from(classes).join(" ");
      },
      toggle(key, force) {
        if (force === undefined) {
          if (classes.has(key)) classes.delete(key);
          else classes.add(key);
        } else if (force) {
          classes.add(key);
        } else {
          classes.delete(key);
        }
        el.className = Array.from(classes).join(" ");
        return classes.has(key);
      },
      contains(key) {
        return classes.has(key);
      },
    },
  };
  return el;
}

function createPwaHarness(options = {}) {
  const storage = options.storage || new Map();
  const elements = new Map();
  const timers = new Map();
  let timerId = 0;
  let domReadyCb = null;

  const getEl = (id, tag = "div") => {
    if (!elements.has(id)) {
      const el = createFakeElement(tag);
      el.id = id;
      elements.set(id, el);
    }
    return elements.get(id);
  };

  // Pre-build bottom nav tabs and pages matching pwa/index.html
  const tabSessions = getEl("tab-sessions", "button");
  tabSessions.classList.add("nav-tab", "active");
  tabSessions.setAttribute("role", "tab");
  tabSessions.setAttribute("data-tab", "sessions");
  tabSessions.setAttribute("aria-selected", "true");
  tabSessions.setAttribute("aria-controls", "page-sessions");
  tabSessions.setAttribute("tabindex", "0");

  const tabSettings = getEl("tab-settings", "button");
  tabSettings.classList.add("nav-tab");
  tabSettings.setAttribute("role", "tab");
  tabSettings.setAttribute("data-tab", "settings");
  tabSettings.setAttribute("aria-selected", "false");
  tabSettings.setAttribute("aria-controls", "page-settings");
  tabSettings.setAttribute("tabindex", "-1");

  const bottomNav = getEl("bottom-nav", "nav");
  bottomNav.setAttribute("role", "tablist");
  bottomNav.appendChild(tabSessions);
  bottomNav.appendChild(tabSettings);

  const pageSessions = getEl("page-sessions", "main");
  pageSessions.classList.add("page");
  const pageSettings = getEl("page-settings", "section");
  pageSettings.classList.add("page", "hidden");

  const pairForm = getEl("pair-form", "form");
  pairForm.classList.add("hidden");

  // Mimic real DOM: setting innerHTML replaces descendant button nodes
  getEl("settings-content")._onInnerHtml = () => {
    for (const id of ["btn-reconnect", "btn-repair", "btn-settings-enable-alerts", "btn-toggle-log", "settings-log-content"]) {
      elements.delete(id);
    }
  };
  getEl("notification-banner-container")._onInnerHtml = () => {
    for (const id of ["btn-enable-alerts", "btn-dismiss-alerts"]) {
      elements.delete(id);
    }
  };

  const doc = {
    readyState: options.readyState || "loading",
    visibilityState: options.visibilityState || "visible",
    activeElement: null,
    createElement: (tag) => createFakeElement(tag),
    getElementById: (id) => getEl(id),
    querySelectorAll: (sel) => {
      if (sel === ".nav-tab") return [tabSessions, tabSettings];
      return [];
    },
    addEventListener(type, fn) {
      if (type === "DOMContentLoaded") domReadyCb = fn;
    },
  };

  const notifications = [];
  let permissionRequests = 0;
  let currentPerm = options.notificationPermission !== undefined ? options.notificationPermission : "default";
  const FakeNotification = options.noNotificationApi
    ? undefined
    : class Notification {
        constructor(title, opts) {
          notifications.push({ title, opts });
        }
        static get permission() { return currentPerm; }
        static requestPermission() {
          permissionRequests += 1;
          currentPerm = options.grantPermissionOnRequest === false ? "denied" : "granted";
          return Promise.resolve(currentPerm);
        }
      };

  class Socket {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.readyState = 1;
      Socket.instances.push(this);
    }
    send(value) { this.sent.push(JSON.parse(value)); }
    close(code) { this.closeCode = code; this.readyState = 3; }
    open() { if (this.onopen) this.onopen(); }
    message(msg) { if (this.onmessage) this.onmessage({ data: JSON.stringify(msg) }); }
    end(code, reason = "") { this.readyState = 3; if (this.onclose) this.onclose({ code, reason }); }
  }
  Socket.OPEN = 1;
  Socket.instances = [];

  const testApi = {};
  const win = {
    __CLAWD_MOBILE_TEST__: testApi,
    __CLAWD_I18N__: resolveStrings("en"),
    crypto: webcrypto,
    btoa,
    location: { hostname: "desktop", port: "23334", protocol: "http:", pathname: "/mobile/", search: options.search || "" },
    addEventListener() {},
  };
  if (FakeNotification) win.Notification = FakeNotification;

  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: (k) => { storage.delete(k); },
  };

  const ctx = {
    window: win,
    document: doc,
    navigator: {},
    URLSearchParams,
    Uint8Array,
    localStorage,
    WebSocket: Socket,
    Date,
    history: { replaceState() {} },
    requestAnimationFrame(fn) { fn(); },
    setTimeout(fn, delay) { timers.set(++timerId, { fn, delay }); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    setInterval() { return 1; },
    clearInterval() {},
    console,
  };
  if (FakeNotification) ctx.Notification = FakeNotification;

  vm.runInNewContext(pwaJs, ctx);
  if (options.bootApp && domReadyCb) domReadyCb();

  return {
    exports: testApi.exports,
    elements,
    getEl,
    doc,
    win,
    storage,
    Socket,
    timers,
    notifications,
    tabSessions,
    tabSettings,
    pageSessions,
    pageSettings,
    pairForm,
    getPermissionRequests: () => permissionRequests,
    setPermission: (p) => { currentPerm = p; },
  };
}

// ---------------------------------------------------------------------------
// 1. Notification permission opt-in (no auto prompt on connect)
// ---------------------------------------------------------------------------

test("App never calls Notification.requestPermission automatically on connect and renders dismissible opt-in banner", async () => {
  const h = createPwaHarness({ bootApp: true, search: "?token=legacy" });
  const sock = h.Socket.instances[0];
  assert.ok(sock, "WebSocket should connect with legacy token");
  sock.open();

  // Requirement 1: zero automatic Notification.requestPermission() on connect
  assert.equal(h.getPermissionRequests(), 0);

  // Opt-in banner should be rendered in #notification-banner-container
  const bannerContainer = h.getEl("notification-banner-container");
  assert.equal(bannerContainer.classList.contains("hidden"), false);
  assert.match(bannerContainer.innerHTML, /id="btn-enable-alerts"/);
  assert.match(bannerContainer.innerHTML, /id="btn-dismiss-alerts"/);

  // Clicking Enable triggers Notification.requestPermission() once and hides banner
  h.getEl("btn-enable-alerts").click();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.getPermissionRequests(), 1);
  assert.equal(bannerContainer.classList.contains("hidden"), true);
  assert.equal(bannerContainer.innerHTML, "");
});

test("Dismissing notification opt-in banner persists dismissal in localStorage across boots", () => {
  const storage = new Map();
  const h1 = createPwaHarness({ bootApp: true, storage, search: "?token=legacy" });
  const banner1 = h1.getEl("notification-banner-container");
  assert.equal(banner1.classList.contains("hidden"), false);

  h1.getEl("btn-dismiss-alerts").click();
  assert.equal(storage.get("clawd-notify-banner-dismissed"), "1");
  assert.equal(banner1.classList.contains("hidden"), true);
  assert.equal(h1.getPermissionRequests(), 0);

  // Second boot with same storage should not show banner
  const h2 = createPwaHarness({ bootApp: true, storage, search: "?token=legacy" });
  assert.equal(h2.getEl("notification-banner-container").classList.contains("hidden"), true);
  assert.equal(h2.getEl("notification-banner-container").innerHTML, "");
});

test("SettingsRenderer renders Notifications section with status and explicit Enable button", async () => {
  const h = createPwaHarness({ bootApp: true, search: "?token=legacy" });
  // Switch to Settings tab to trigger _renderSettings()
  h.tabSettings.click();
  const settingsContent = h.getEl("settings-content");
  assert.match(settingsContent.innerHTML, /id="btn-settings-enable-alerts"/);
  assert.equal(h.getPermissionRequests(), 0);

  h.getEl("btn-settings-enable-alerts").click();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.getPermissionRequests(), 1);
  // After grant, Enable button is removed and status reads Enabled
  assert.doesNotMatch(settingsContent.innerHTML, /id="btn-settings-enable-alerts"/);
  assert.match(settingsContent.innerHTML, />Enabled</);
});

// ---------------------------------------------------------------------------
// 2. Semantic bottom tab bar & keyboard navigation
// ---------------------------------------------------------------------------

test("pwa/index.html uses semantic button tabs inside role=tablist and tabpanel containers", () => {
  assert.match(pwaHtml, /<nav id="bottom-nav" role="tablist"/);
  assert.match(pwaHtml, /<button type="button" class="nav-tab active" id="tab-sessions" role="tab" data-tab="sessions" aria-selected="true" aria-controls="page-sessions" tabindex="0">/);
  assert.match(pwaHtml, /<button type="button" class="nav-tab" id="tab-settings" role="tab" data-tab="settings" aria-selected="false" aria-controls="page-settings" tabindex="-1">/);
  assert.match(pwaHtml, /<main id="page-sessions" class="page" role="tabpanel" aria-labelledby="tab-sessions">/);
  assert.match(pwaHtml, /<section id="page-settings" class="page hidden" role="tabpanel" aria-labelledby="tab-settings">/);
  assert.doesNotMatch(pwaHtml, /<div class="nav-tab/);
});

test("Tab switching keeps aria-selected and tabindex synchronized and supports Arrow key navigation", () => {
  const h = createPwaHarness({ bootApp: true, search: "?token=legacy" });
  assert.equal(h.tabSessions.getAttribute("aria-selected"), "true");
  assert.equal(h.tabSessions.getAttribute("tabindex"), "0");
  assert.equal(h.tabSettings.getAttribute("aria-selected"), "false");
  assert.equal(h.tabSettings.getAttribute("tabindex"), "-1");

  // ArrowRight from Sessions focuses and activates Settings
  h.tabSessions.dispatch("keydown", { key: "ArrowRight" });
  assert.equal(h.tabSettings.getAttribute("aria-selected"), "true");
  assert.equal(h.tabSettings.getAttribute("tabindex"), "0");
  assert.equal(h.tabSettings.focused, true);
  assert.equal(h.tabSessions.getAttribute("aria-selected"), "false");
  assert.equal(h.tabSessions.getAttribute("tabindex"), "-1");
  assert.equal(h.pageSessions.classList.contains("hidden"), true);
  assert.equal(h.pageSettings.classList.contains("hidden"), false);

  // ArrowLeft from Settings focuses and activates Sessions
  h.tabSettings.dispatch("keydown", { key: "ArrowLeft" });
  assert.equal(h.tabSessions.getAttribute("aria-selected"), "true");
  assert.equal(h.tabSessions.getAttribute("tabindex"), "0");
  assert.equal(h.tabSessions.focused, true);
  assert.equal(h.pageSessions.classList.contains("hidden"), false);
  assert.equal(h.pageSettings.classList.contains("hidden"), true);
});

// ---------------------------------------------------------------------------
// 3. Accessible collapsible event timeline button
// ---------------------------------------------------------------------------

test("SessionRenderer renders native <button> card-footer with synchronized aria-expanded and aria-controls", () => {
  const h = createPwaHarness();
  const container = h.getEl("session-list");
  const ticker = new h.exports.RelativeTimeTicker();
  const renderer = new h.exports.SessionRenderer(container, ticker);

  renderer.updateFromSnapshot({
    "sess-alpha-1": {
      agentId: "claude-code",
      agentName: "Claude Code",
      state: "working",
      basename: "demo",
      updatedAt: Date.now() - 1000,
      recentEvents: [
        { event: "PreToolUse", state: "working", at: Date.now() - 1000 },
      ],
    },
  });

  // Collapsed state
  assert.match(container.innerHTML, /<button type="button" class="card-footer" data-sid="sess-alpha-1" aria-expanded="false" aria-controls="events-0">/);
  assert.match(container.innerHTML, /<div id="events-0" class="event-history">/);

  // Expanded state
  renderer.expandedSet.add("sess-alpha-1");
  renderer.render();
  assert.match(container.innerHTML, /<button type="button" class="card-footer" data-sid="sess-alpha-1" aria-expanded="true" aria-controls="events-0">/);
  assert.match(container.innerHTML, /<div id="events-0" class="event-history show">/);
});

// ---------------------------------------------------------------------------
// 4. High-contrast light mode & theme-color meta tags
// ---------------------------------------------------------------------------

test("pwa/index.html and pwa/style.css declare light/dark theme-color meta tags and prefers-color-scheme: light tokens", () => {
  assert.match(pwaHtml, /<meta name="color-scheme" content="dark light">/);
  assert.match(pwaHtml, /<meta name="theme-color" content="#111318" media="\(prefers-color-scheme: dark\)">/);
  assert.match(pwaHtml, /<meta name="theme-color" content="#f8f9fb" media="\(prefers-color-scheme: light\)">/);
  assert.match(pwaCss, /@media \(prefers-color-scheme: light\)\s*\{\s*:root\s*\{/);
  assert.match(pwaCss, /--bg:\s*#f8f9fb;/);
  assert.match(pwaCss, /--text:\s*#191c1e;/);
});

// ---------------------------------------------------------------------------
// 5. Settings Connection Reconnect and Re-pair actions
// ---------------------------------------------------------------------------

test("Settings Connection card exposes Reconnect (resets backoff & reconnects) and Re-pair (switches to Sessions & opens pair form)", () => {
  const h = createPwaHarness({ bootApp: true, search: "?token=legacy" });
  h.tabSettings.click();
  const settingsContent = h.getEl("settings-content");
  assert.match(settingsContent.innerHTML, /id="btn-reconnect"/);
  assert.match(settingsContent.innerHTML, /id="btn-repair"/);

  // Reconnect closes previous socket and opens a fresh one immediately
  const beforeCount = h.Socket.instances.length;
  h.getEl("btn-reconnect").click();
  assert.equal(h.Socket.instances.length, beforeCount + 1);

  // Click Re-pair -> switches to Sessions and removes .hidden from #pair-form
  assert.equal(h.pageSettings.classList.contains("hidden"), false);
  h.pairForm.classList.add("hidden");
  h.getEl("btn-repair").click();
  assert.equal(h.pageSessions.classList.contains("hidden"), false);
  assert.equal(h.tabSessions.getAttribute("aria-selected"), "true");
  assert.equal(h.pairForm.classList.contains("hidden"), false);
});

// ---------------------------------------------------------------------------
// 6 & 7. Human-readable agentName across mobile PWA and desktop Dashboard
// ---------------------------------------------------------------------------

test("PWA SessionRenderer, PermissionBanner, and NotificationManager prefer agentName over raw agentId", () => {
  const h = createPwaHarness({ notificationPermission: "granted", visibilityState: "hidden" });
  const ticker = new h.exports.RelativeTimeTicker();
  const notifier = new h.exports.NotificationManager();

  // Session card
  const sessionList = h.getEl("session-list");
  const renderer = new h.exports.SessionRenderer(sessionList, ticker);
  renderer.updateFromSnapshot({
    s1: {
      agentId: "deepseek-harness",
      agentName: "DeepSeek Harness",
      state: "thinking",
      basename: "clawd",
      recentEvents: [],
    },
  });
  assert.match(sessionList.innerHTML, /<span class="agent-name">DeepSeek Harness<\/span>/);
  assert.doesNotMatch(sessionList.innerHTML, /deepseek-harness/);

  // Permission banner
  const permContainer = h.getEl("permission-banner-container");
  const banner = new h.exports.PermissionBanner(permContainer, notifier, ticker);
  banner.replace({ supported: true, enabled: true }, [{
    requestId: "a".repeat(32),
    sessionId: "s1",
    agentId: "deepseek-harness",
    agentName: "DeepSeek Harness",
    toolName: "Bash",
    summary: "git status",
    folder: "clawd",
    presentedAt: Date.now(),
  }], Date.now());
  assert.match(permContainer.innerHTML, /DeepSeek Harness/);
  assert.doesNotMatch(permContainer.innerHTML, /deepseek-harness/);

  // NotificationManager
  notifier.onStateChange("s1", { state: "working", agentId: "deepseek-harness", agentName: "DeepSeek Harness" });
  notifier.onStateChange("s1", { state: "idle", agentId: "deepseek-harness", agentName: "DeepSeek Harness" });
  assert.equal(h.notifications.length >= 1, true);
  const lastNotif = h.notifications.at(-1);
  assert.match(lastNotif.opts.body, /DeepSeek Harness/);
  assert.doesNotMatch(lastNotif.opts.body, /deepseek-harness/);
});

test("getAgentDisplayNameMap and desktop Dashboard resolve human-readable names for all registered agents", () => {
  const agents = getAllAgents();
  const nameMap = getAgentDisplayNameMap();
  assert.ok(agents.length >= 29, `expected >= 29 registered agents, got ${agents.length}`);

  for (const agent of agents) {
    assert.equal(nameMap[agent.id], agent.name, `map missing display name for ${agent.id}`);
    assert.equal(resolveAgentDisplayName(agent.id), agent.name);
  }

  // Verify desktop Dashboard replaced hardcoded AGENT_LABELS with snapshot.agentNames
  assert.doesNotMatch(dashboardRendererJs, /const AGENT_LABELS\s*=/);
  assert.match(dashboardRendererJs, /snapshot\.agentNames/);
  assert.match(dashboardRendererJs, /createSessionAutomationOrphan[\s\S]*?agentLabel\(record\.agentId,\s*record\.agentName\)/);
  assert.match(dashboardJs, /agentNames:\s*getAgentDisplayNameMap\(\)/);
});
