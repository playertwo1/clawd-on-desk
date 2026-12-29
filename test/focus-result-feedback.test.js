"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { i18n, SUPPORTED_LANGS } = require("../src/i18n");
const {
  focusCodeBuddyIdeTarget,
  focusCodexThreadTarget,
  focusDshDesktopTarget,
} = require("../src/session-focus-handoff");
const { getSessionFocusTarget, mergeSessionFocusEntry } = require("../src/session-focus");

const flush = () => new Promise((resolve) => setImmediate(resolve));

class ClassList {
  constructor(el) {
    this.el = el;
    this.items = new Set();
  }
  add(...names) {
    for (const n of names) this.items.add(n);
    this.sync();
  }
  remove(...names) {
    for (const n of names) this.items.delete(n);
    this.sync();
  }
  toggle(name, force) {
    const on = force === undefined ? !this.items.has(name) : !!force;
    if (on) this.items.add(name);
    else this.items.delete(name);
    this.sync();
  }
  contains(name) {
    return this.items.has(name);
  }
  sync() {
    this.el._className = [...this.items].join(" ");
  }
}

class Element {
  constructor(tag = "div") {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.attributes = {};
    this.dataset = {};
    this.hidden = false;
    this.disabled = false;
    this.textContent = "";
    this.innerHTML = "";
    this.value = "";
    this.title = "";
    this.style = {};
    this._className = "";
    this.classList = new ClassList(this);
  }
  get className() {
    return this._className;
  }
  set className(value) {
    this._className = value;
    this.classList.items = new Set(
      String(value || "")
        .split(/\s+/)
        .filter(Boolean)
    );
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  getAttribute(name) {
    return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
  appendChild(child) {
    if (child && typeof child === "object") child.parentNode = this;
    this.children.push(child);
    return child;
  }
  replaceChildren(...nodes) {
    if (nodes.length === 1 && nodes[0] && nodes[0].tagName === "FRAGMENT") {
      this.children = [...nodes[0].children];
    } else {
      this.children = nodes.filter(Boolean);
    }
    for (const c of this.children) {
      if (c && typeof c === "object") c.parentNode = this;
    }
  }
  addEventListener(name, fn) {
    this.listeners.set(name, fn);
  }
  dispatch(name, event = {}) {
    const fn = this.listeners.get(name);
    if (!fn) return undefined;
    return fn({ preventDefault() {}, stopPropagation() {}, ...event });
  }
  descendants() {
    const out = [];
    for (const child of this.children) {
      out.push(child);
      if (child && typeof child.descendants === "function") out.push(...child.descendants());
    }
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  querySelectorAll(selector) {
    if (selector.startsWith(".")) {
      const cls = selector.slice(1);
      return this.descendants().filter((el) => el.classList?.contains(cls));
    }
    if (selector.startsWith("[") && selector.endsWith("]")) {
      const inner = selector.slice(1, -1);
      const eq = inner.indexOf("=");
      if (eq === -1) {
        return this.descendants().filter((el) => el.getAttribute?.(inner) !== null);
      }
      const attr = inner.slice(0, eq);
      const val = inner.slice(eq + 1).replace(/^["']|["']$/g, "");
      return this.descendants().filter((el) => el.getAttribute?.(attr) === val);
    }
    return [];
  }
  contains(target) {
    return target === this || this.descendants().includes(target);
  }
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("structured focus handoff results", () => {
  it("focusCodexThreadTarget returns structured ok and error results", async () => {
    const ok = await focusCodexThreadTarget({
      shell: { openExternal: async () => {} },
      focusEntry: { id: "codex:t1", agentId: "codex" },
      sessionId: "codex:t1",
      url: "codex://threads/t1",
    });
    assert.deepStrictEqual(ok, { status: "ok", reason: "opened" });

    const fallbackOk = await focusCodexThreadTarget({
      shell: {
        openExternal: async () => {
          throw new Error("no scheme");
        },
      },
      focusEntry: { id: "codex:t1", agentId: "codex", sourcePid: 123 },
      sessionId: "codex:t1",
      url: "codex://threads/t1",
      focusTerminalSession: () => true,
    });
    assert.deepStrictEqual(fallbackOk, { status: "ok" });

    const fallbackFailed = await focusCodexThreadTarget({
      shell: {
        openExternal: async () => {
          throw new Error("no scheme");
        },
      },
      focusEntry: { id: "codex:t1", agentId: "codex" },
      sessionId: "codex:t1",
      url: "codex://threads/t1",
      focusTerminalSession: () => false,
    });
    assert.deepStrictEqual(fallbackFailed, {
      status: "error",
      reason: "codex-thread-fallback-no-source-pid",
    });

    const fallbackThrew = await focusCodexThreadTarget({
      shell: {
        openExternal: async () => {
          throw new Error("no scheme");
        },
      },
      focusEntry: { id: "codex:t1", agentId: "codex" },
      sessionId: "codex:t1",
      url: "codex://threads/t1",
      focusTerminalSession: () => Promise.reject(new Error("boom")),
    });
    assert.deepStrictEqual(fallbackThrew, {
      status: "error",
      reason: "codex-thread-fallback-failed",
      message: "boom",
    });
  });

  it("focusDshDesktopTarget returns structured ok and error results", async () => {
    const ok = await focusDshDesktopTarget({
      shell: { openExternal: async () => {} },
      focusEntry: { id: "deepseek-harness:s1", agentId: "deepseek-harness" },
      sessionId: "deepseek-harness:s1",
      url: "dsh://open",
    });
    assert.deepStrictEqual(ok, { status: "ok", reason: "opened" });

    const err = await focusDshDesktopTarget({
      shell: {
        openExternal: async () => {
          throw new Error("scheme missing");
        },
      },
      focusEntry: { id: "deepseek-harness:s1", agentId: "deepseek-harness" },
      sessionId: "deepseek-harness:s1",
      url: "dsh://open",
      discoverDesktop: () => ({ status: "not-found" }),
      osPlatform: "darwin",
    });
    assert.deepStrictEqual(err, { status: "error", reason: "desktop-not-found" });
  });

  it("focusCodeBuddyIdeTarget returns structured ok and error results", async () => {
    const ok = await focusCodeBuddyIdeTarget({
      shell: { openExternal: async () => {} },
      focusEntry: { id: "cb:1", rawSessionId: "conv-1", agentId: "codebuddy" },
      sessionId: "cb:1",
      findApp: async () => ({ bundlePath: "/Applications/CodeBuddy.app", urlScheme: "codebuddy" }),
    });
    assert.deepStrictEqual(ok, { status: "ok", reason: "opened" });

    const err = await focusCodeBuddyIdeTarget({
      shell: {
        openExternal: async () => {
          throw new Error("failed");
        },
      },
      focusEntry: { id: "cb:1", rawSessionId: "conv-1", agentId: "codebuddy" },
      sessionId: "cb:1",
      findApp: async () => null,
      focusTerminalSession: () => false,
    });
    assert.deepStrictEqual(err, {
      status: "error",
      reason: "codebuddy-terminal-fallback-no-source-pid",
    });
  });

  it("focusDashboardSession returns structured results across targets when structured: true", async () => {
    const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
    const match = main.match(/^function focusDashboardSession\([\s\S]*?^}/m);
    assert.ok(match, "focusDashboardSession should exist in src/main.js");

    let codexAppResult = { confirmed: false, reason: "no-process-window" };
    let terminalResult = false;
    const sessions = new Map([
      ["term-1", { id: "term-1", agentId: "claude-code", sourcePid: 100 }],
      ["webui-1", { id: "webui-1", agentId: "claude-code", platform: "webui" }],
      [
        "codex-app-1",
        {
          id: "codex-app-1",
          agentId: "codex",
          sourcePid: 200,
          agentPid: 201,
          codexClientEphemeral: true,
        },
      ],
      [
        "codebuddy-ide-1",
        {
          id: "codebuddy-ide-1",
          agentId: "codebuddy",
          codebuddyClient: "CodeBuddyIDE",
          sourcePid: 300,
        },
      ],
      [
        "dsh-desktop-1",
        {
          id: "dsh-desktop-1",
          agentId: "deepseek-harness",
          dshCarrier: "desktop",
        },
      ],
    ]);

    const context = {
      sessions,
      process: { platform: "darwin" },
      shell: {
        openExternal: async () => {
          throw new Error("open failed");
        },
      },
      mergeSessionFocusEntry,
      getSessionFocusTarget,
      focusLog: () => {},
      publishDshFocus: () => false,
      focusTerminalSession: () => terminalResult,
      focusProcessAppWindow: async () => codexAppResult,
      focusCodexThreadTarget,
      focusCodeBuddyIdeTarget,
      focusDshDesktopTarget,
      findCodeBuddyMacApp: async () => null,
      findCodeBuddyWindowsApp: async () => null,
      openCodeBuddyMacApp: async () => ({ submitted: false }),
    };
    vm.createContext(context);
    vm.runInContext(match[0], context);

    // Sync default still returns boolean
    assert.strictEqual(context.focusDashboardSession("missing"), false);
    // Structured mode returns error object
    assert.deepStrictEqual(
      { ...(await context.focusDashboardSession("missing", { structured: true })) },
      { status: "error", reason: "session-not-found" }
    );
    assert.deepStrictEqual(
      { ...(await context.focusDashboardSession("webui-1", { structured: true })) },
      { status: "error", reason: "webui-unfocusable" }
    );
    assert.deepStrictEqual(
      { ...(await context.focusDashboardSession("term-1", { structured: true })) },
      { status: "error", reason: "window-not-found" }
    );

    terminalResult = { reason: "submitted", confirmed: false };
    assert.deepStrictEqual(
      { ...(await context.focusDashboardSession("term-1", { structured: true })) },
      { status: "ok", reason: "submitted" }
    );

    assert.deepStrictEqual(
      { ...(await context.focusDashboardSession("codex-app-1", { structured: true })) },
      { status: "error", reason: "no-process-window" }
    );

    codexAppResult = { confirmed: false, submitted: true, reason: "app-activation-submitted" };
    assert.deepStrictEqual(
      { ...(await context.focusDashboardSession("codex-app-1", { structured: true })) },
      { status: "ok", reason: "app-activation-submitted" }
    );

    terminalResult = false;
    assert.deepStrictEqual(
      { ...(await context.focusDashboardSession("codebuddy-ide-1", { structured: true })) },
      { status: "error", reason: "codebuddy-terminal-fallback-no-source-pid" }
    );

    const dshErr = {
      ...(await context.focusDashboardSession("dsh-desktop-1", { structured: true })),
    };
    assert.strictEqual(dshErr.status, "error");
    assert.ok(dshErr.reason);
  });
});

describe("Dashboard focus result feedback and unread preservation", () => {
  async function mountDashboard(apiOverrides = {}) {
    const elements = new Map();
    const announcements = [];
    const document = {
      title: "",
      documentElement: {},
      activeElement: null,
      createElement: (tag) => {
        const el = new Element(tag);
        el.focus = () => {
          document.activeElement = el;
        };
        return el;
      },
      createDocumentFragment: () => new Element("fragment"),
      createTextNode: (text) => ({ textContent: text }),
      getElementById: (id) => {
        if (!elements.has(id)) elements.set(id, new Element());
        return elements.get(id);
      },
      addEventListener: () => {},
      contains: () => true,
    };

    const sessions = [
      {
        id: "sess-1",
        displayTitle: "api-refactor",
        agentId: "claude-code",
        agentName: "Claude Code",
        badge: "done",
        canFocus: true,
        requiresCompletionAck: true,
        updatedAt: Date.now(),
        cwd: "/tmp/api-refactor",
      },
    ];

    const api = {
      getSnapshot: async () => ({
        sessions,
        groups: [{ host: "", ids: sessions.map((s) => s.id) }],
      }),
      getI18n: async () => ({ lang: "en", translations: i18n.en }),
      getKimiQuotaStatus: async () => null,
      focusSession: async () => ({ status: "ok" }),
      hideSession: async () => ({ status: "ok" }),
      openSessionFolder: async () => ({ status: "ok" }),
      setSessionAlias: async () => ({ status: "ok" }),
      ackCompletion: async () => ({ status: "ok" }),
      onSessionSnapshot: () => {},
      onLangChange: () => {},
      ...apiOverrides,
    };

    const sandbox = {
      document,
      window: { dashboardAPI: api, addEventListener: () => {} },
      console: { warn: () => {}, error: () => {}, log: () => {} },
      Date,
      Intl,
      Map,
      Set,
      Array,
      Number,
      String,
      Object,
      Promise,
      Math,
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
      requestAnimationFrame: (cb) => cb(),
      ClawdSessionFocusUnavailable: {
        canOfferLocalFolder: () => false,
        focusUnavailableReasonKey: () => "sessionFocusUnavailableRemote",
      },
      ClawdDocumentLang: require("../src/document-lang"),
      ClawdLanguagePicker: { createLanguagePicker: () => ({ element: new Element("div") }) },
      ClawdLiveAnnouncer: {
        announceAssertive: (msg) => announcements.push({ priority: "assertive", msg }),
        announcePolite: (msg) => announcements.push({ priority: "polite", msg }),
      },
    };
    sandbox.globalThis = sandbox;
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "dashboard-renderer.js"), "utf8");
    vm.runInNewContext(src, sandbox, { filename: "dashboard-renderer.js" });
    await flush();
    await flush();
    return { content: document.getElementById("content"), announcements };
  }

  it("shows inline alert, announces assertively, preserves Mark read, and skips ackCompletion on focus error", async () => {
    const ackCalls = [];
    const h = await mountDashboard({
      focusSession: async () => ({ status: "error", reason: "window-not-found" }),
      ackCompletion: async (id) => {
        ackCalls.push(id);
        return { status: "ok" };
      },
    });

    const focusBtn = h.content.querySelector('[data-focus-key="focus:sess-1"]');
    assert.ok(focusBtn);
    focusBtn.dispatch("click");
    await flush();
    await flush();

    assert.deepStrictEqual(ackCalls, [], "ackCompletion must not be called when focus fails");
    const markReadBtn = h.content.querySelector(".mark-read-button");
    assert.ok(markReadBtn, "Mark read button must remain visible after focus failure");

    const feedback = h.content.querySelector(".session-action-feedback");
    assert.ok(feedback);
    assert.strictEqual(feedback.getAttribute("role"), "alert");
    assert.strictEqual(
      feedback.querySelector(".session-action-feedback-text").textContent,
      i18n.en.sessionFocusWindowNotFound
    );
    assert.ok(
      h.announcements.some(
        (a) => a.priority === "assertive" && a.msg === i18n.en.sessionFocusWindowNotFound
      )
    );

    const dismissBtn = feedback.querySelector(".session-action-feedback-dismiss");
    assert.ok(dismissBtn);
    dismissBtn.dispatch("click");
    const afterDismiss = h.content.querySelector(".session-action-feedback");
    assert.strictEqual(afterDismiss.getAttribute("role"), null);
  });

  it("prevents concurrent duplicate focus calls and calls ackCompletion once on success", async () => {
    const deferred = createDeferred();
    const focusCalls = [];
    const ackCalls = [];
    const h = await mountDashboard({
      focusSession: (id) => {
        focusCalls.push(id);
        return deferred.promise;
      },
      ackCompletion: async (id) => {
        ackCalls.push(id);
        return { status: "ok" };
      },
    });

    const btn1 = h.content.querySelector('[data-focus-key="focus:sess-1"]');
    btn1.dispatch("click");
    const btnDuringPending = h.content.querySelector('[data-focus-key="focus:sess-1"]');
    assert.strictEqual(btnDuringPending.disabled, true, "button must be disabled while pending");
    btnDuringPending.dispatch("click");
    assert.deepStrictEqual(
      focusCalls,
      ["sess-1"],
      "rapid double-click must not issue duplicate focus"
    );

    deferred.resolve({ status: "ok" });
    await flush();
    await flush();

    assert.deepStrictEqual(ackCalls, ["sess-1"]);
    const btnAfter = h.content.querySelector('[data-focus-key="focus:sess-1"]');
    assert.strictEqual(btnAfter.disabled, false);
    const feedback = h.content.querySelector(".session-action-feedback");
    assert.strictEqual(feedback.getAttribute("role"), null);
  });
});

describe("Session HUD focus result feedback and unread preservation", () => {
  async function mountHud(apiOverrides = {}) {
    const hudEl = new Element("div");
    const announcements = [];
    let snapshotListener = null;
    const document = {
      documentElement: {},
      activeElement: null,
      createElement: (tag) => new Element(tag),
      getElementById: (id) => (id === "hud" ? hudEl : new Element("div")),
      querySelectorAll: () => [],
    };
    const api = {
      onLangChange: () => {},
      onSessionSnapshot: (cb) => {
        snapshotListener = cb;
      },
      getI18n: async () => ({ lang: "en", translations: i18n.en }),
      openSessionFolder: async () => ({ status: "ok" }),
      focusSession: async () => ({ status: "ok" }),
      ackCompletion: async () => ({ status: "ok" }),
      openDashboard: () => {},
      setPinned: () => {},
      ...apiOverrides,
    };
    const context = vm.createContext({
      window: { sessionHudAPI: api },
      document,
      console: { warn: () => {}, error: () => {}, log: () => {} },
      Date,
      setInterval: () => 0,
      setTimeout: () => 1,
      clearTimeout: () => {},
      ClawdLiveAnnouncer: {
        announceAssertive: (msg) => announcements.push({ priority: "assertive", msg }),
        announcePolite: (msg) => announcements.push({ priority: "polite", msg }),
      },
    });
    context.globalThis = context;
    vm.runInContext(
      fs.readFileSync(path.join(__dirname, "..", "src", "session-focus-unavailable.js"), "utf8"),
      context
    );
    vm.runInContext(
      fs.readFileSync(path.join(__dirname, "..", "src", "session-hud-tagged-fallback.js"), "utf8"),
      context
    );
    vm.runInContext(
      fs.readFileSync(path.join(__dirname, "..", "src", "session-hud-renderer.js"), "utf8"),
      context
    );
    await flush();

    const sessions = [
      {
        id: "hud-1",
        displayTitle: "api-refactor",
        badge: "done",
        canFocus: true,
        updatedAt: Date.now(),
      },
    ];
    snapshotListener({ sessions, orderedIds: ["hud-1"] });
    return { hudEl, announcements };
  }

  it("keeps unread bell, skips ackCompletion, and shows assertive inline error on focus failure", async () => {
    const ackCalls = [];
    const h = await mountHud({
      focusSession: async () => ({ status: "error", reason: "window-not-found" }),
      ackCompletion: async (id) => {
        ackCalls.push(id);
        return { status: "ok" };
      },
    });

    assert.ok(h.hudEl.querySelector(".unread-bell"), "unread bell should start visible");
    const rowMain = h.hudEl.querySelector(".row-main");
    rowMain.dispatch("click");
    await flush();
    await flush();

    assert.deepStrictEqual(ackCalls, [], "ackCompletion must not be called on HUD focus failure");
    assert.ok(h.hudEl.querySelector(".unread-bell"), "unread bell must remain visible on failure");
    const feedback = h.hudEl.querySelector(".session-inline-feedback");
    assert.ok(feedback);
    assert.strictEqual(feedback.textContent, i18n.en.sessionFocusWindowNotFoundShort);
    assert.ok(
      h.announcements.some(
        (a) => a.priority === "assertive" && a.msg === i18n.en.sessionFocusWindowNotFoundShort
      )
    );
  });

  it("prevents concurrent duplicate focus calls and clears unread bell on success", async () => {
    const deferred = createDeferred();
    const focusCalls = [];
    const ackCalls = [];
    const h = await mountHud({
      focusSession: (id) => {
        focusCalls.push(id);
        return deferred.promise;
      },
      ackCompletion: async (id) => {
        ackCalls.push(id);
        return { status: "ok" };
      },
    });

    const rowMain = h.hudEl.querySelector(".row-main");
    rowMain.dispatch("click");
    const pendingRow = h.hudEl.querySelector(".row-main");
    assert.strictEqual(pendingRow.disabled, true);
    pendingRow.dispatch("click");
    assert.deepStrictEqual(focusCalls, ["hud-1"]);

    deferred.resolve({ status: "ok" });
    await flush();
    await flush();

    assert.deepStrictEqual(ackCalls, ["hud-1"]);
    assert.strictEqual(h.hudEl.querySelector(".unread-bell"), null);
    assert.strictEqual(h.hudEl.querySelector(".session-inline-feedback"), null);
  });
});

describe("focus error i18n coverage", () => {
  it("defines all focus error keys across all supported languages", () => {
    const keys = [
      "sessionFocusWindowNotFound",
      "sessionFocusWindowNotFoundShort",
      "sessionFocusSessionNotFound",
      "sessionFocusSessionNotFoundShort",
      "sessionFocusExternalAppFailed",
      "sessionFocusExternalAppFailedShort",
      "sessionFocusFailed",
      "sessionFocusFailedShort",
    ];
    for (const lang of SUPPORTED_LANGS) {
      for (const key of keys) {
        assert.strictEqual(typeof i18n[lang][key], "string", `missing ${key} in ${lang}`);
        assert.ok(i18n[lang][key].trim().length > 0, `empty ${key} in ${lang}`);
      }
    }
  });
});
