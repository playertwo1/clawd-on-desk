"use strict";

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");
const { i18n, SUPPORTED_LANGS } = require("../src/i18n");

class FakeClassList {
  constructor(element) { this.element = element; }
  _set() { return new Set(this.element.className.split(/\s+/).filter(Boolean)); }
  _commit(set) { this.element.className = [...set].join(" "); }
  add(...names) {
    const set = this._set();
    for (const name of names) set.add(name);
    this._commit(set);
  }
  remove(...names) {
    const set = this._set();
    for (const name of names) set.delete(name);
    this._commit(set);
  }
  toggle(name, force) {
    const set = this._set();
    const shouldAdd = force === undefined ? !set.has(name) : Boolean(force);
    if (shouldAdd) set.add(name);
    else set.delete(name);
    this._commit(set);
    return shouldAdd;
  }
  contains(name) { return this._set().has(name); }
}

class FakeElement {
  constructor(tagName) {
    this.tagName = String(tagName).toUpperCase();
    this.className = "";
    this.classList = new FakeClassList(this);
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.listeners = new Map();
    this.textContent = "";
    this.title = "";
    this.hidden = false;
    this.disabled = false;
    this.style = {};
  }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  replaceChildren(...children) {
    const document = this.ownerDocument;
    if (document && document.activeElement !== this && this.contains(document.activeElement)) {
      document.activeElement = document.body;
    }
    for (const child of this.children) child.parentNode = null;
    this.children = children;
    for (const child of children) child.parentNode = this;
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(name, listener) {
    if (!this.listeners.has(name)) this.listeners.set(name, []);
    this.listeners.get(name).push(listener);
  }
  async dispatch(name, eventOverrides = {}) {
    const event = {
      stopPropagation() {},
      preventDefault() {},
      key: "",
      target: this,
      ...eventOverrides,
    };
    for (const listener of this.listeners.get(name) || []) await listener(event);
    return event;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  querySelectorAll(selector) {
    const match = /^(\.[A-Za-z0-9_-]+)?(?:\[([A-Za-z0-9_-]+)\])?$/.exec(selector);
    if (!match) return [];
    const className = match[1] ? match[1].slice(1) : null;
    const attrName = match[2] || null;
    return descendants(this).filter((el) => {
      if (className && (!el.classList || !el.classList.contains(className))) return false;
      if (attrName && (!el.hasAttribute || !el.hasAttribute(attrName))) return false;
      return true;
    });
  }
  contains(target) { return target === this || descendants(this).includes(target); }
  closest(selector) {
    if (!selector.startsWith(".")) return null;
    const className = selector.slice(1);
    let current = this;
    while (current) {
      if (current.classList && current.classList.contains(className)) return current;
      current = current.parentNode;
    }
    return null;
  }
  replaceWith() {}
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  select() {}
}

function createDocument(ids) {
  const elements = new Map(ids.map((id) => [id, new FakeElement("div")]));
  const document = {
    title: "",
    activeElement: null,
    body: new FakeElement("body"),
    documentElement: { clientHeight: 0 },
    createElement: (tag) => {
      const element = new FakeElement(tag);
      element.ownerDocument = document;
      return element;
    },
    createTextNode: (text) => ({ textContent: String(text), children: [] }),
    createDocumentFragment: () => new FakeElement("fragment"),
    getElementById: (id) => elements.get(id) || null,
    querySelectorAll: (selector) => {
      const results = [];
      for (const el of elements.values()) {
        results.push(...el.querySelectorAll(selector));
      }
      return results;
    },
    contains: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
    elements,
  };
  document.body.ownerDocument = document;
  for (const element of elements.values()) element.ownerDocument = document;
  return document;
}

function descendants(root) {
  const result = [];
  for (const child of root.children || []) {
    result.push(child, ...descendants(child));
  }
  return result;
}

function byClass(root, className) {
  return descendants(root).filter((element) =>
    element.classList && element.classList.contains(className));
}

async function flush() {
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

function translations() {
  return {
    dashboardWindowTitle: "Sessions",
    dashboardCount: "{n} active",
    dashboardJumpTerminal: "Jump",
    dashboardOpenCodexSession: "Open Codex Session",
    dashboardOpenDshDesktop: "Open DeepSeek Harness",
    dashboardOpenFolder: "Open Folder",
    sessionFocusUnavailableRemote: "Remote sessions cannot focus a terminal on this computer.",
    sessionFocusUnavailableWebui: "WebUI sessions do not have a local terminal window.",
    sessionFocusUnavailableMissingTerminalInfo: "This session did not provide terminal window information.",
    sessionFocusUnavailableCodexProfile: "Switch to this profile in Codex before opening the session.",
    sessionOpenFolderFailed: "Could not open folder: {reason}",
    sessionOpenFolderUnavailable: "This folder is no longer available.",
    sessionJustNow: "now",
    sessionHudElapsedSec: "{n}s",
    sessionMinAgo: "{n}m",
    sessionHrAgo: "{n}h",
    sessionBadgeIdle: "Idle",
    sessionLocal: "Local",
    sessionAutomationLabel: "Session automation",
    sessionAutomationFollowGlobal: "Follow global",
    sessionAutomationAsk: "Always ask",
    sessionAutomationAutoTools: "Auto-allow tools",
    sessionAutomationUnavailableValue: "Unavailable",
    sessionAutomationUnavailable: "Per-session settings unavailable.",
    sessionAutomationUnavailableCodexDesktop: "Codex Desktop does not support per-session permission settings yet.",
    sessionAutomationChangeFailed: "Could not update session automation.",
    sessionAutomationOrphansTitle: "Ended or hidden sessions",
    sessionAutomationOrphansHint: "These overrides remain active until revoked.",
    sessionAutomationRevoke: "Revoke",
    dashboardKimiQuotaRefresh: "Refresh Kimi quota",
    dashboardKimiQuotaRefreshing: "Refreshing Kimi…",
    dashboardKimiQuotaUpdated: "Kimi quota updated.",
    dashboardKimiQuotaRefreshFailed: "Refresh failed: {reason}",
    dashboardKimiQuotaEmpty: "No quota data yet. Click refresh to fetch it.",
    dashboardKimiQuotaRefreshShort: "Refresh",
    dashboardModel: "Model",
    dashboardContextUsage: "Context usage",
    dashboardRenameSession: "Rename session",
    dashboardInitErrorTitle: "Could not load sessions",
    dashboardInitErrorHint: "Something went wrong while connecting to Clawd. Try again.",
    dashboardInitRetry: "Retry",
    dashboardLastEventPrefix: "Last event",
    dashboardQuotaResetIn: "resets in {time}",
    dashboardQuotaResetHoursMinutes: "{h}h {m}m",
    dashboardQuotaResetMinutes: "{m}m",
    sessionWorking: "Working",
    sessionHudOtherActive: "+{n} more active",
    openDashboard: "Open Dashboard",
  };
}

function session(id, overrides = {}) {
  return {
    id,
    displayTitle: id,
    state: "idle",
    badge: "idle",
    updatedAt: Date.now(),
    canFocus: false,
    sourceType: "local",
    host: null,
    platform: null,
    cwd: "/safe/project",
    ...overrides,
  };
}

async function loadDashboard(
  sessions,
  openResult = { status: "ok" },
  snapshotOverrides = {},
  automationResult = { status: "applied" },
  kimiOptions = {}
) {
  const document = createDocument([
    "title",
    "count",
    "content",
    "quotaSummary",
    "statusAnnouncer",
  ]);
  const openCalls = [];
  const automationCalls = [];
  const kimiRefreshCalls = [];
  const aliasCalls = [];
  let renderInterval = null;
  let snapshotListener = null;
  const api = {
    onLangChange: () => {},
    onSessionSnapshot: (listener) => { snapshotListener = listener; },
    getI18n: async () => ({ lang: "en", translations: translations() }),
    getSnapshot: async () => ({
      sessions,
      groups: [{ host: "", ids: sessions.map((s) => s.id) }],
      ...snapshotOverrides,
    }),
    openSessionFolder: async (...args) => {
      openCalls.push(args);
      return typeof openResult === "function" ? openResult(...args) : openResult;
    },
    focusSession: () => {},
    ackCompletion: async () => ({ status: "noop" }),
    hideSession: async () => ({ status: "ok" }),
    setSessionAlias: async (payload) => {
      aliasCalls.push(payload);
      return { status: "ok" };
    },
    setSessionAutomationOverride: async (payload) => {
      automationCalls.push(["set", payload]);
      return typeof automationResult === "function"
        ? automationResult("set", payload)
        : automationResult;
    },
    clearSessionAutomationGrant: async (payload) => {
      automationCalls.push(["clear", payload]);
      return typeof automationResult === "function"
        ? automationResult("clear", payload)
        : automationResult;
    },
    getKimiQuotaStatus: async () => kimiOptions.status || {
      status: "ok",
      configured: false,
      decryptable: false,
      collectionEnabled: false,
      agentEnabled: true,
    },
    refreshKimiQuota: async () => {
      kimiRefreshCalls.push(true);
      return kimiOptions.refreshResult || { status: "ok" };
    },
  };
  const context = vm.createContext({
    window: { dashboardAPI: api }, document, console, Intl, Date,
    setInterval: (callback) => { renderInterval = callback; return 1; },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb) => cb(),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "session-focus-unavailable.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "language-picker.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "dashboard-renderer.js"), "utf8"), context);
  await flush();
  return {
    root: document.elements.get("content"),
    quotaSummary: document.elements.get("quotaSummary"),
    statusAnnouncer: document.elements.get("statusAnnouncer"),
    openCalls,
    automationCalls,
    kimiRefreshCalls,
    aliasCalls,
    tickRender: () => { if (renderInterval) renderInterval(); },
    pushSnapshot: (nextSnapshot) => {
      if (snapshotListener) snapshotListener(nextSnapshot);
    },
    document,
  };
}

async function loadHud(sessions, openResult = { status: "ok" }) {
  const document = createDocument(["hud"]);
  const openCalls = [];
  const focusCalls = [];
  let openDashboardCalls = 0;
  let snapshotListener = null;
  let feedbackTimeout = null;
  const api = {
    onLangChange: () => {},
    onSessionSnapshot: (listener) => { snapshotListener = listener; },
    getI18n: async () => ({ lang: "en", translations: translations() }),
    openSessionFolder: async (...args) => {
      openCalls.push(args);
      return typeof openResult === "function" ? openResult(...args) : openResult;
    },
    focusSession: (id) => { focusCalls.push(id); },
    ackCompletion: async () => ({ status: "noop" }),
    openDashboard: () => { openDashboardCalls += 1; },
    setPinned: () => {},
  };
  const context = vm.createContext({
    window: { sessionHudAPI: api }, document, console, Date,
    setInterval: () => 0,
    setTimeout: (callback) => { feedbackTimeout = callback; return 1; },
    clearTimeout: () => { feedbackTimeout = null; },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "session-focus-unavailable.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "session-hud-tagged-fallback.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "session-hud-renderer.js"), "utf8"), context);
  await flush();
  snapshotListener({ sessions, orderedIds: sessions.map((entry) => entry.id) });
  return {
    root: document.elements.get("hud"),
    openCalls,
    focusCalls,
    getOpenDashboardCalls: () => openDashboardCalls,
    pushSnapshot: (nextSessions = sessions) => snapshotListener({
      sessions: nextSessions,
      orderedIds: nextSessions.map((entry) => entry.id),
    }),
    expireFeedback: async () => {
      const callback = feedbackTimeout;
      feedbackTimeout = null;
      if (callback) callback();
      await flush();
    },
  };
}

test("Dashboard renders local/remote/webui reasons and only local folder action", async () => {
  const { root } = await loadDashboard([
    session("local"),
    session("remote", { sourceType: "ssh", host: "host" }),
    session("webui", { platform: "webui" }),
  ]);
  assert.strictEqual(byClass(root, "card-unfocusable").length, 3);
  assert.deepStrictEqual(byClass(root, "focus-unavailable-reason").map((el) => el.textContent), [
    "This session did not provide terminal window information.",
    "Remote sessions cannot focus a terminal on this computer.",
    "WebUI sessions do not have a local terminal window.",
  ]);

  const cards = byClass(root, "card");
  const jumpButtons = (card) => descendants(card)
    .filter((el) => el.tagName === "BUTTON" && el.textContent === "Jump");
  assert.deepStrictEqual(jumpButtons(cards[0]).map((button) => button.disabled), [true]);
  assert.deepStrictEqual(jumpButtons(cards[1]), []);
  assert.deepStrictEqual(jumpButtons(cards[2]).map((button) => button.disabled), [true]);
  assert.strictEqual(byClass(root, "open-folder-button").length, 1);
});

test("HUD and Dashboard render context usage with a percentage alone", async () => {
  const rows = [session("qoder", { agentId: "qoder", contextUsage: { percent: 37 } })];
  const hud = await loadHud(rows);
  const [chip] = byClass(hud.root, "usage-chip");
  assert.equal(chip?.textContent, "37%");
  assert.equal(chip?.title, "37%");

  const dashboard = await loadDashboard(rows);
  assert.deepEqual(byClass(dashboard.root, "context-usage-row").map((row) => row.textContent), ["Context usage: 37%"]);
});

test("Dashboard labels a DSH desktop target as opening the app, not the terminal", async () => {
  const { root } = await loadDashboard([
    session("dsh", {
      canFocus: true,
      focusTarget: { type: "dsh-desktop", url: "dsh://open" },
    }),
  ]);
  const openButtons = descendants(root)
    .filter((el) => el.tagName === "BUTTON" && el.textContent === "Open DeepSeek Harness");
  assert.strictEqual(openButtons.length, 1);
  assert.strictEqual(openButtons[0].disabled, false);
  assert.strictEqual(
    descendants(root).filter((el) => el.tagName === "BUTTON" && el.textContent === "Jump").length,
    0
  );
});

test("Dashboard hosts the manual Kimi quota refresh inside the Kimi quota section", async () => {
  const dashboard = await loadDashboard(
    [],
    { status: "ok" },
    {},
    { status: "applied" },
    {
      status: {
        status: "ok",
        configured: true,
        decryptable: true,
        collectionEnabled: true,
        agentEnabled: true,
      },
    }
  );

  // Connected but nothing reported yet: the section stays visible with an
  // empty hint so the refresh that fetches the first numbers has a home.
  const button = byClass(dashboard.quotaSummary, "quota-refresh-button")[0];
  assert.ok(button, "Kimi quota section header should host the refresh button");
  assert.strictEqual(button.disabled, false);
  assert.strictEqual(button.title, "Refresh Kimi quota");
  assert.strictEqual(byClass(dashboard.quotaSummary, "quota-empty-hint").length, 1);

  await button.dispatch("click");
  await flush();

  assert.strictEqual(dashboard.kimiRefreshCalls.length, 1);
  assert.strictEqual(button.disabled, false);
  const feedback = byClass(dashboard.quotaSummary, "quota-refresh-feedback")[0];
  assert.ok(feedback, "Kimi quota section header should host the refresh feedback");
  assert.strictEqual(feedback.hidden, false);
  assert.strictEqual(feedback.textContent, "Kimi quota updated.");
});

test("Dashboard renders no Kimi quota section or refresh for a disconnected key", async () => {
  const dashboard = await loadDashboard([]);

  assert.strictEqual(byClass(dashboard.quotaSummary, "quota-refresh-button").length, 0);
  assert.strictEqual(byClass(dashboard.quotaSummary, "quota-section").length, 0);
});

test("Dashboard quota bars apply the same warn and hot boundaries as Orbit", async () => {
  const dashboard = await loadDashboard([], { status: "ok" }, {
    accountQuota: [{
      host: null,
      claudeQuota: {
        lastSeenAt: Date.now(),
        group: {
          claudeFiveHour: { usedPercent: 59 },
          claudeWeekly: { usedPercent: 60 },
        },
      },
      codexQuota: {
        lastSeenAt: Date.now(),
        group: {
          codexFiveHour: { usedPercent: 85 },
          codexWeekly: { usedPercent: 86 },
        },
      },
    }],
  });

  const classesByWidth = new Map(
    byClass(dashboard.quotaSummary, "quota-bar-fill")
      .map((fill) => [fill.style.width, fill.className])
  );
  assert.match(classesByWidth.get("59%"), /\bsev-ok\b/);
  assert.match(classesByWidth.get("60%"), /\bsev-warn\b/);
  assert.match(classesByWidth.get("85%"), /\bsev-warn\b/);
  assert.match(classesByWidth.get("86%"), /\bsev-hot\b/);
});

test("Dashboard renders the resolved custom agent name instead of its raw id", async () => {
  const { root } = await loadDashboard([
    session("custom", {
      agentId: "custom-nova-0123456789ab",
      agentName: "Nova AI",
    }),
  ]);

  const meta = byClass(root, "meta")[0];
  const renderedText = meta.children.map((child) => child.textContent || "").join("");
  assert.match(renderedText, /Nova AI/);
  assert.doesNotMatch(renderedText, /custom-nova/);
});

test("Dashboard keeps curated labels for built-in agents", async () => {
  const { root } = await loadDashboard([
    session("codex", { agentId: "codex", agentName: "Codex CLI" }),
  ]);

  const meta = byClass(root, "meta")[0];
  const renderedText = meta.children.map((child) => child.textContent || "").join("");
  assert.match(renderedText, /Codex/);
  assert.doesNotMatch(renderedText, /Codex CLI/);
});

test("Dashboard folder click sends only id and exposes open failure", async () => {
  const { root, openCalls } = await loadDashboard([session("local")], { status: "error", message: "denied" });
  await byClass(root, "open-folder-button")[0].dispatch("click");
  assert.deepStrictEqual(openCalls, [["local"]]);
  const feedback = byClass(root, "session-action-feedback")[0];
  assert.ok(feedback);
  assert.strictEqual(feedback.attributes["aria-live"], "polite");
  assert.strictEqual(feedback.textContent, "Could not open folder: denied");
});

test("Dashboard preserves folder pending and failure state across interval renders", async () => {
  let resolveOpen;
  const pendingResult = new Promise((resolve) => { resolveOpen = resolve; });
  const { root, openCalls, tickRender } = await loadDashboard(
    [session("local")],
    () => pendingResult
  );

  const clickPromise = byClass(root, "open-folder-button")[0].dispatch("click");
  await flush();
  tickRender();

  const replacementButton = byClass(root, "open-folder-button")[0];
  assert.strictEqual(replacementButton.disabled, true);
  await replacementButton.dispatch("click");
  assert.deepStrictEqual(openCalls, [["local"]]);

  resolveOpen({ status: "error", message: "slow denial" });
  await clickPromise;
  tickRender();
  assert.strictEqual(
    byClass(root, "session-action-feedback")[0].textContent,
    "Could not open folder: slow denial"
  );
  assert.strictEqual(byClass(root, "open-folder-button")[0].disabled, false);
});

test("Dashboard session automation sends only sessionId/mode and exact grantId", async () => {
  const configurable = session("configurable", {
    canConfigureSessionAutomation: true,
    sessionAutomationMode: "inherit",
  });
  const activeButIneligible = session("active", {
    canConfigureSessionAutomation: false,
    sessionAutomationMode: "auto-tools",
    sessionAutomationGrantId: "grant-current",
  });
  const inactiveIneligible = session("inactive", {
    agentId: "codex",
    canConfigureSessionAutomation: false,
    sessionAutomationMode: "inherit",
  });
  const { root, automationCalls } = await loadDashboard([
    configurable,
    activeButIneligible,
    inactiveIneligible,
  ]);
  const pickers = byClass(root, "session-automation-picker");
  assert.strictEqual(pickers.length, 2);
  assert.strictEqual(byClass(pickers[0], "language-picker-option").length, 3);
  assert.strictEqual(byClass(pickers[1], "language-picker-option").length, 2);
  assert.strictEqual(byClass(root, "session-automation-readonly").length, 1);

  const askOption = byClass(pickers[0], "language-picker-option")
    .find((option) => option.textContent === "Always ask");
  const inheritOption = byClass(pickers[1], "language-picker-option")
    .find((option) => option.textContent === "Follow global");
  await askOption.dispatch("click");
  await flush();
  await inheritOption.dispatch("click");
  await flush();

  assert.deepStrictEqual(JSON.parse(JSON.stringify(automationCalls)), [
    ["set", { sessionId: "configurable", mode: "off" }],
    ["clear", { grantId: "grant-current" }],
  ]);
});

test("Dashboard refreshes a closed focused automation picker before an immediate revoke", async () => {
  const initial = session("configurable", {
    canConfigureSessionAutomation: true,
    sessionAutomationMode: "inherit",
    sessionAutomationGrantId: null,
  });
  const harness = await loadDashboard([initial]);
  const firstPicker = byClass(harness.root, "session-automation-picker")[0];
  const firstTrigger = byClass(firstPicker, "language-picker-trigger")[0];
  const autoToolsOption = byClass(firstPicker, "language-picker-option")
    .find((option) => option.textContent === "Auto-allow tools");

  await firstTrigger.dispatch("click");
  await autoToolsOption.dispatch("click");
  await flush();
  harness.document.activeElement = firstTrigger;

  const updated = session("configurable", {
    canConfigureSessionAutomation: true,
    sessionAutomationMode: "auto-tools",
    sessionAutomationGrantId: "grant-new",
  });
  harness.pushSnapshot({
    sessions: [updated],
    groups: [{ host: "", ids: [updated.id] }],
  });

  const refreshedPicker = byClass(harness.root, "session-automation-picker")[0];
  const refreshedTrigger = byClass(refreshedPicker, "language-picker-trigger")[0];
  assert.strictEqual(harness.document.activeElement, refreshedTrigger, "snapshot refresh retains focus on the current control");
  const inheritOption = byClass(refreshedPicker, "language-picker-option")
    .find((option) => option.textContent === "Follow global");
  await refreshedTrigger.dispatch("click");
  await inheritOption.dispatch("click");
  await flush();

  assert.deepStrictEqual(JSON.parse(JSON.stringify(harness.automationCalls)), [
    ["set", { sessionId: "configurable", mode: "auto-tools" }],
    ["clear", { grantId: "grant-new" }],
  ]);
});

test("Dashboard renders unsupported Codex Desktop automation as an explained read-only value", async () => {
  const { root } = await loadDashboard([
    session("desktop", {
      agentId: "codex",
      canConfigureSessionAutomation: false,
      sessionAutomationMode: null,
      sessionAutomationGrantId: null,
      sessionAutomationDisabledReason: "unsupported-codex-originator",
      codexOriginator: "codex_work_desktop",
    }),
  ]);

  assert.strictEqual(byClass(root, "session-automation-picker").length, 0);
  assert.strictEqual(
    byClass(root, "session-automation-readonly")[0].textContent,
    "Unavailable"
  );
  assert.strictEqual(
    byClass(root, "session-automation-unavailable")[0].textContent,
    "Codex Desktop does not support per-session permission settings yet."
  );
});

test("Dashboard preserves a closed picker focus across ticks without reviving removed sessions", async () => {
  const configured = session("focused", { canConfigureSessionAutomation: true });
  const harness = await loadDashboard([configured]);
  let trigger = byClass(harness.root, "language-picker-trigger")[0];
  trigger.focus();
  for (let i = 0; i < 2; i++) {
    harness.tickRender();
    const next = byClass(harness.root, "language-picker-trigger")[0];
    assert.strictEqual(next, trigger, "1-second timer tick updates labels in place without rebuilding DOM");
    assert.strictEqual(harness.document.activeElement, next);
  }
  harness.pushSnapshot({ sessions: [configured], groups: [{ host: "", ids: [configured.id] }] });
  const rebuilt = byClass(harness.root, "language-picker-trigger")[0];
  assert.notStrictEqual(rebuilt, trigger);
  assert.strictEqual(harness.document.activeElement, rebuilt);
  harness.pushSnapshot({ sessions: [], groups: [] });
  assert.strictEqual(byClass(harness.root, "session-automation-picker").length, 0);
  assert.strictEqual(harness.document.activeElement, harness.document.body, "a removed session cannot regain focus");
});

test("Dashboard releases the menu refresh guard after keyboard focus moves outside", async () => {
  const configured = session("menu", { canConfigureSessionAutomation: true, canFocus: true });
  const harness = await loadDashboard([configured]);
  const picker = byClass(harness.root, "session-automation-picker")[0];
  await byClass(picker, "language-picker-trigger")[0].dispatch("click");
  assert.strictEqual(picker.classList.contains("open"), true);
  harness.tickRender();
  assert.strictEqual(byClass(harness.root, "session-automation-picker")[0], picker);
  const outside = byClass(harness.root, "actions")[0].children[0];
  outside.focus();
  const newer = session("new", { agentId: "codex" });
  harness.pushSnapshot({ sessions: [configured, newer], groups: [{ host: "", ids: [configured.id, newer.id] }] });
  assert.strictEqual(byClass(harness.root, "card").length, 2);
  assert.strictEqual(picker.classList.contains("open"), false);
});

test("Dashboard hides unsupported non-Codex rows while retaining exact grant revocation", async () => {
  const sessions = ["pi", "qoder", "zcode", "deepseek-harness", "claude-code"].map((agentId) =>
    session(agentId, { agentId, canConfigureSessionAutomation: false }));
  const harness = await loadDashboard(sessions);
  assert.strictEqual(byClass(harness.root, "session-automation-row").length, 0);
  const retained = session("retained", { agentId: "pi", canConfigureSessionAutomation: false,
    sessionAutomationMode: "auto-tools", sessionAutomationGrantId: "retained-grant" });
  harness.pushSnapshot({ sessions: [retained], groups: [{ host: "", ids: [retained.id] }] });
  const picker = byClass(harness.root, "session-automation-picker")[0];
  await byClass(picker, "language-picker-option").find(option => option.textContent === "Follow global").dispatch("click");
  await flush();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(harness.automationCalls)), [["clear", { grantId: "retained-grant" }]]);
});

test("Dashboard labels only known Desktop originators as Codex Desktop", async () => {
  const { isCodexDesktopOriginator } = require("../hooks/codex-originator");
  for (const originator of ["codex desktop", " CODEX_WORK_DESKTOP ", "codex_vscode", "codex-exec", "unknown", null]) {
    const harness = await loadDashboard([session("unsupported", { agentId: "codex",
      canConfigureSessionAutomation: false, codexOriginator: originator,
      sessionAutomationDisabledReason: "unsupported-codex-session-source" })]);
    assert.strictEqual(byClass(harness.root, "session-automation-unavailable")[0].textContent,
      isCodexDesktopOriginator(originator)
        ? translations().sessionAutomationUnavailableCodexDesktop
        : translations().sessionAutomationUnavailable);
  }
});

test("Dashboard renders and revokes an orphan grant by exact grantId", async () => {
  const { root, automationCalls } = await loadDashboard([], { status: "ok" }, {
    sessionAutomationOrphans: [{
      agentId: "claude-code",
      sessionId: "ended",
      mode: "auto-tools",
      displayLabel: "Ended project",
      sessionAutomationGrantId: "grant-orphan",
    }],
  });

  assert.strictEqual(byClass(root, "automation-orphan-card").length, 1);
  assert.strictEqual(byClass(root, "automation-orphan-title")[0].textContent, "Ended project");
  const revoke = byClass(root, "automation-orphan-card")[0].children[1];
  await revoke.dispatch("click");
  assert.deepStrictEqual(JSON.parse(JSON.stringify(automationCalls)), [
    ["clear", { grantId: "grant-orphan" }],
  ]);
});

test("Dashboard keeps session automation failure feedback visible after rerender", async () => {
  const configured = session("configurable", {
    canConfigureSessionAutomation: true,
    sessionAutomationMode: "inherit",
  });
  const { root, tickRender, pushSnapshot } = await loadDashboard(
    [configured],
    { status: "ok" },
    {},
    { status: "full" }
  );
  const picker = byClass(root, "session-automation-picker")[0];
  const autoToolsOption = byClass(picker, "language-picker-option")
    .find((option) => option.textContent === "Auto-allow tools");
  await autoToolsOption.dispatch("click");
  await flush();

  tickRender();
  assert.strictEqual(byClass(root, "session-automation-picker")[0], picker);

  pushSnapshot({ sessions: [configured], groups: [{ host: "", ids: [configured.id] }] });
  const refreshedPicker = byClass(root, "session-automation-picker")[0];
  assert.notStrictEqual(refreshedPicker, picker);
  assert.strictEqual(byClass(refreshedPicker, "language-picker-value")[0].textContent, "Follow global");
  assert.strictEqual(
    byClass(root, "session-automation-feedback")[0].textContent,
    "Could not update session automation."
  );
});

test("completed temporary chat preference changes HUD rows while Dashboard keeps the same sessions", async () => {
  const rows = [session("active", { state: "working" }),
    session("completed-temporary", { badge: "done", hudHiddenByPreference: true })];
  const hud = await loadHud(rows);
  assert.strictEqual(byClass(hud.root, "row").length, 1);
  const dashboard = await loadDashboard(rows);
  assert.strictEqual(byClass(dashboard.root, "card").length, 2);
  hud.pushSnapshot(rows.map(row => ({ ...row, hudHiddenByPreference: false })));
  assert.strictEqual(byClass(hud.root, "row").length, 2);
});

test("HUD unfocusable click explains why and offers folder only for local non-webui", async () => {
  const { root } = await loadHud([
    session("local"),
    session("remote", { sourceType: "ssh", host: "host" }),
    session("webui", { platform: "webui" }),
  ]);
  const rows = byClass(root, "row-unfocusable");
  assert.deepStrictEqual(rows.map((row) => row.title), [
    "This session did not provide terminal window information.",
    "Remote sessions cannot focus a terminal on this computer.",
    "WebUI sessions do not have a local terminal window.",
  ]);
  await rows[0].dispatch("click");
  assert.strictEqual(
    byClass(root, "session-inline-feedback")[0].textContent,
    "This session did not provide terminal window information."
  );
  assert.strictEqual(byClass(root, "open-folder-button").length, 1);
});

test("HUD labels additional Codex profiles and keeps their cards display-only", async () => {
  const { root } = await loadHud([
    session("company-session", {
      agentId: "codex",
      displayTitle: "Build",
      codexProfileId: "company",
      codexProfileLabel: "Company",
      canFocus: false,
    }),
  ]);
  assert.strictEqual(byClass(root, "title")[0].textContent, "Company · Build");
  assert.strictEqual(byClass(root, "row-unfocusable")[0].title,
    "Switch to this profile in Codex before opening the session.");
});

test("HUD folder click sends only id and exposes open failure", async () => {
  const { root, openCalls } = await loadHud([session("local")], { status: "not-available" });
  await byClass(root, "open-folder-button")[0].dispatch("click");
  assert.deepStrictEqual(openCalls, [["local"]]);
  assert.strictEqual(byClass(root, "session-inline-feedback")[0].textContent, "This folder is no longer available.");
});

test("HUD preserves folder pending state across snapshot renders", async () => {
  let resolveOpen;
  const pendingResult = new Promise((resolve) => { resolveOpen = resolve; });
  const harness = await loadHud([session("local")], () => pendingResult);

  const clickPromise = byClass(harness.root, "open-folder-button")[0].dispatch("click");
  await flush();
  harness.pushSnapshot();

  const replacementButton = byClass(harness.root, "open-folder-button")[0];
  assert.strictEqual(replacementButton.disabled, true);
  await replacementButton.dispatch("click");
  assert.deepStrictEqual(harness.openCalls, [["local"]]);

  resolveOpen({ status: "ok" });
  await clickPromise;
  assert.strictEqual(byClass(harness.root, "open-folder-button")[0].disabled, false);
});

test("HUD feedback survives snapshot renders and clears on its timeout", async () => {
  const harness = await loadHud([session("local")]);
  await byClass(harness.root, "row-unfocusable")[0].dispatch("click");
  harness.pushSnapshot();
  assert.strictEqual(
    byClass(harness.root, "session-inline-feedback")[0].textContent,
    "This session did not provide terminal window information."
  );

  await harness.expireFeedback();
  assert.strictEqual(byClass(harness.root, "session-inline-feedback").length, 0);
  assert.strictEqual(byClass(harness.root, "title")[0].textContent, "local");
});

test("unfocusable and folder feedback copy exists in all supported languages", () => {
  const keys = [
    "dashboardOpenFolder",
    "sessionOpenFolderFailed",
    "sessionOpenFolderUnavailable",
    "sessionFocusUnavailableRemote",
    "sessionFocusUnavailableWebui",
    "sessionFocusUnavailableMissingTerminalInfo",
    "sessionFocusUnavailableCodexProfile",
  ];
  for (const lang of SUPPORTED_LANGS) {
    for (const key of keys) assert.ok(i18n[lang][key], `${lang}.${key} is required`);
  }
});

test("Dashboard shows a model row only for sessions that report one", async () => {
  const { root } = await loadDashboard([
    session("with-model", { model: "claude-opus-5" }),
    session("without-model"),
  ]);

  const rows = byClass(root, "model-row");
  assert.strictEqual(rows.length, 1, "only the session reporting a model gets a row");
  assert.strictEqual(rows[0].textContent, "Model: claude-opus-5");
  // Long ids are ellipsized by CSS, so the full value must stay reachable.
  assert.strictEqual(rows[0].title, "claude-opus-5");
});

test("model row is its own line, not a chip inside the clipped meta row", async () => {
  // Regression guard: `.meta` is a single nowrap+overflow-hidden line, so a
  // model appended there is invisible at the dashboard's default 480px width.
  const { root } = await loadDashboard([session("with-model", { model: "claude-opus-5" })]);

  const meta = byClass(root, "meta")[0];
  assert.ok(meta, "meta row must still render");
  assert.ok(
    !descendants(meta).some((el) => String(el.textContent || "").includes("claude-opus-5")),
    "the model must not live inside the clipped meta row"
  );
  assert.strictEqual(byClass(root, "model-row").length, 1);
});

test("model copy exists in all supported languages", () => {
  for (const lang of SUPPORTED_LANGS) {
    assert.ok(i18n[lang].dashboardModel, `${lang}.dashboardModel is required`);
  }
});

test("Dashboard 1-second timer updates elapsed and quota countdowns in place without wiping button focus", async () => {
  const now = Date.now();
  const harness = await loadDashboard(
    [session("live", {
      canFocus: true,
      state: "working",
      badge: "running",
      stateEnteredAt: now - 10_000,
      updatedAt: now - 20_000,
      lastEvent: { rawEvent: "PreToolUse", at: now - 15_000 },
    })],
    { status: "ok" },
    {
      showStateElapsed: true,
      accountQuota: [{
        host: null,
        claudeQuota: {
          lastSeenAt: now,
          group: {
            claudeFiveHour: { usedPercent: 42, resetAt: now + 3_600_000 },
          },
        },
      }],
    }
  );

  const jumpButton = descendants(harness.root).find((el) => el.tagName === "BUTTON" && el.textContent === "Jump");
  assert.ok(jumpButton);
  jumpButton.focus();
  assert.strictEqual(harness.document.activeElement, jumpButton);

  const elapsedNodes = harness.document.querySelectorAll(".elapsed[data-updated-at]");
  assert.strictEqual(elapsedNodes.length, 2, "both meta and event-row elapsed spans are stamped");
  elapsedNodes[0].setAttribute("data-updated-at", String(now - 90_000));
  elapsedNodes[1].setAttribute("data-updated-at", String(now - 45_000));

  const stateEl = harness.document.querySelectorAll(".state-elapsed[data-state-entered-at]")[0];
  assert.ok(stateEl);
  stateEl.setAttribute("data-state-entered-at", String(now - 65_000));

  const quotaPercentEl = harness.document.querySelectorAll(".quota-percent[data-quota-percent-text]")[0];
  assert.ok(quotaPercentEl);
  quotaPercentEl.setAttribute("data-quota-reset-at", String(now + 120_000));

  harness.tickRender();

  assert.strictEqual(
    descendants(harness.root).find((el) => el.tagName === "BUTTON" && el.textContent === "Jump"),
    jumpButton,
    "button DOM node must not be replaced on 1-second tick"
  );
  assert.strictEqual(harness.document.activeElement, jumpButton, "focus must remain on active button");
  assert.strictEqual(elapsedNodes[0].textContent, "1m");
  assert.strictEqual(elapsedNodes[1].textContent, "45s");
  assert.strictEqual(stateEl.textContent, "Working 1m5s");
  assert.match(quotaPercentEl.textContent, /42% · resets in 2m/);
});

test("Dashboard announces transient folder and Kimi quota feedback via polite status announcer", async () => {
  const harness = await loadDashboard(
    [session("local")],
    { status: "error", message: "permission denied" },
    {},
    { status: "applied" },
    {
      status: {
        status: "ok",
        configured: true,
        decryptable: true,
        collectionEnabled: true,
        agentEnabled: true,
      },
    }
  );

  await byClass(harness.root, "open-folder-button")[0].dispatch("click");
  assert.strictEqual(harness.statusAnnouncer.textContent, "Could not open folder: permission denied");

  await byClass(harness.quotaSummary, "quota-refresh-button")[0].dispatch("click");
  await flush();
  assert.strictEqual(harness.statusAnnouncer.textContent, "Kimi quota updated.");
});

test("Dashboard keyboard rename trigger starts inline edit and restores focus on Enter and Escape", async () => {
  const harness = await loadDashboard([session("alpha", { displayTitle: "Alpha" })]);
  const renameBtn = byClass(harness.root, "rename-session-button")[0];
  assert.ok(renameBtn, "rename trigger button should be rendered");
  assert.strictEqual(renameBtn.getAttribute("aria-label"), "Rename session: Alpha");

  await renameBtn.dispatch("click");
  const input = byClass(harness.root, "session-title-input")[0];
  assert.ok(input, "clicking rename button opens inline input");
  assert.strictEqual(harness.document.activeElement, input);

  // Cancel with Escape returns focus to the card's rename button
  await input.dispatch("keydown", { key: "Escape" });
  const renameAfterEscape = byClass(harness.root, "rename-session-button")[0];
  assert.ok(renameAfterEscape);
  assert.strictEqual(harness.document.activeElement, renameAfterEscape);
  assert.strictEqual(harness.aliasCalls.length, 0);

  // Edit and commit with Enter saves alias and returns focus to rename button
  await renameAfterEscape.dispatch("click");
  const input2 = byClass(harness.root, "session-title-input")[0];
  input2.value = "Beta";
  await input2.dispatch("input");
  await input2.dispatch("keydown", { key: "Enter" });
  await flush();

  assert.strictEqual(harness.aliasCalls.length, 1);
  assert.strictEqual(harness.aliasCalls[0].alias, "Beta");
  const renameAfterCommit = byClass(harness.root, "rename-session-button")[0];
  assert.strictEqual(harness.document.activeElement, renameAfterCommit);
});

test("Session HUD rows and folded rows are keyboard-operable and ignore nested open-folder keys", async () => {
  const rows = [
    session("s1", { canFocus: true, displayTitle: "First" }),
    session("s2", { canFocus: false, displayTitle: "Second" }),
    session("s3", { canFocus: true, displayTitle: "Third" }),
    session("s4", { canFocus: true, displayTitle: "Fourth" }),
    session("s5", { canFocus: true, displayTitle: "Fifth" }),
    session("s6", { canFocus: true, displayTitle: "Sixth" }),
  ];
  const hud = await loadHud(rows);

  const sessionRows = byClass(hud.root, "row").filter((el) => !el.classList.contains("row-folded"));
  assert.strictEqual(sessionRows.length, 5);
  assert.strictEqual(sessionRows[0].getAttribute("role"), "button");
  assert.strictEqual(sessionRows[0].getAttribute("tabindex"), "0");
  assert.ok(sessionRows[0].getAttribute("aria-label").includes("First"));

  // Pressing Enter on focusable row focuses session
  await sessionRows[0].dispatch("keydown", { key: "Enter" });
  assert.deepStrictEqual(hud.focusCalls, ["s1"]);

  // Pressing Space on nested open-folder button does not trigger row activation
  const unfocusableRow = byClass(hud.root, "row-unfocusable")[0];
  const openFolderBtn = byClass(unfocusableRow, "open-folder-button")[0];
  assert.ok(openFolderBtn);
  await unfocusableRow.dispatch("keydown", { key: " ", target: openFolderBtn });
  assert.strictEqual(byClass(hud.root, "session-inline-feedback").length, 0);

  // Pressing Space on the row itself activates it (showing feedback for unfocusable row)
  await unfocusableRow.dispatch("keydown", { key: " " });
  assert.strictEqual(byClass(hud.root, "session-inline-feedback").length, 1);

  // Folded row exposes button semantics and opens Dashboard on Enter/Space
  const foldedRow = byClass(hud.root, "row-folded")[0];
  assert.ok(foldedRow);
  assert.strictEqual(foldedRow.getAttribute("role"), "button");
  assert.strictEqual(foldedRow.getAttribute("tabindex"), "0");
  assert.ok(foldedRow.getAttribute("aria-label").includes("Open Dashboard"));
  await foldedRow.dispatch("keydown", { key: "Enter" });
  await foldedRow.dispatch("keydown", { key: " " });
  assert.strictEqual(hud.getOpenDashboardCalls(), 2);
});

test("Dashboard and Session HUD render sanitized role=alert error card with working Retry on init failure", async () => {
  // Dashboard init failure -> retry succeeds
  let dashAttempt = 0;
  const dashErrors = [];
  const dashDoc = createDocument(["title", "count", "content", "quotaSummary", "statusAnnouncer"]);
  const dashApi = {
    onLangChange: () => {},
    onSessionSnapshot: () => {},
    getI18n: async () => ({ lang: "en", translations: translations() }),
    getSnapshot: async () => {
      dashAttempt += 1;
      if (dashAttempt === 1) throw new Error("SENSITIVE_INTERNAL_IPC_SECRET");
      return { sessions: [session("recovered")], groups: [{ host: "", ids: ["recovered"] }] };
    },
    getKimiQuotaStatus: async () => null,
    focusSession: () => {},
    hideSession: async () => ({ status: "ok" }),
  };
  const dashCtx = vm.createContext({
    window: { dashboardAPI: dashApi },
    document: dashDoc,
    console: { ...console, error: (...args) => dashErrors.push(args) },
    Intl, Date,
    setInterval: () => 1,
    setTimeout, clearTimeout,
    requestAnimationFrame: (cb) => cb(),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "session-focus-unavailable.js"), "utf8"), dashCtx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "language-picker.js"), "utf8"), dashCtx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "dashboard-renderer.js"), "utf8"), dashCtx);
  await flush();

  const dashContent = dashDoc.elements.get("content");
  const dashAlert = byClass(dashContent, "init-error")[0];
  assert.ok(dashAlert);
  assert.strictEqual(dashAlert.getAttribute("role"), "alert");
  const dashText = descendants(dashContent).map((el) => el.textContent).join(" ");
  assert.ok(!dashText.includes("SENSITIVE_INTERNAL_IPC_SECRET"), "raw err.message must not appear in DOM");
  assert.ok(dashText.includes("Could not load sessions"));
  assert.strictEqual(dashErrors.length, 1);

  const dashRetry = byClass(dashContent, "init-error-retry")[0];
  assert.ok(dashRetry);
  await dashRetry.dispatch("click");
  await flush();
  assert.strictEqual(byClass(dashContent, "card").length, 1, "Retry should recover and render sessions");

  // Session HUD init failure -> retry succeeds
  let hudAttempt = 0;
  let hudSnapshotCb = null;
  const hudErrors = [];
  const hudDoc = createDocument(["hud"]);
  const hudApi = {
    onLangChange: () => {},
    onSessionSnapshot: (cb) => { hudSnapshotCb = cb; },
    getI18n: async () => {
      hudAttempt += 1;
      if (hudAttempt === 1) throw new Error("SENSITIVE_HUD_ERR");
      return { lang: "en", translations: translations() };
    },
    focusSession: () => {},
    openDashboard: () => {},
    setPinned: () => {},
  };
  const hudCtx = vm.createContext({
    window: { sessionHudAPI: hudApi },
    document: hudDoc,
    console: { ...console, error: (...args) => hudErrors.push(args) },
    Date,
    setInterval: () => 1,
    setTimeout, clearTimeout,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "session-focus-unavailable.js"), "utf8"), hudCtx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "session-hud-tagged-fallback.js"), "utf8"), hudCtx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "session-hud-renderer.js"), "utf8"), hudCtx);
  await flush();

  const hudRoot = hudDoc.elements.get("hud");
  const hudAlert = byClass(hudRoot, "hud-error")[0];
  assert.ok(hudAlert);
  assert.strictEqual(hudAlert.getAttribute("role"), "alert");
  const hudText = descendants(hudRoot).map((el) => el.textContent).join(" ");
  assert.ok(!hudText.includes("SENSITIVE_HUD_ERR"), "raw err.message must not appear in HUD DOM");
  assert.strictEqual(hudErrors.length, 1);

  const hudRetry = byClass(hudRoot, "hud-error-retry")[0];
  assert.ok(hudRetry);
  await hudRetry.dispatch("click");
  await flush();
  hudSnapshotCb({ sessions: [session("hud-recovered")], orderedIds: ["hud-recovered"] });
  assert.strictEqual(byClass(hudRoot, "row").length, 1, "HUD Retry should recover and render rows");
});

test("rename and init-error copy exists in all supported languages", () => {
  const keys = [
    "dashboardRenameSession",
    "dashboardInitErrorTitle",
    "dashboardInitErrorHint",
    "dashboardInitRetry",
  ];
  for (const lang of SUPPORTED_LANGS) {
    for (const key of keys) assert.ok(i18n[lang][key], `${lang}.${key} is required`);
  }
});
