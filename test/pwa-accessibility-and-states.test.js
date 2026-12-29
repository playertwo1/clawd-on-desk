"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");
const { describe, it } = require("node:test");

const ROOT = path.join(__dirname, "..");
const APP_SOURCE = fs.readFileSync(path.join(ROOT, "pwa", "app.js"), "utf8");
const HTML_SOURCE = fs.readFileSync(path.join(ROOT, "pwa", "index.html"), "utf8");
const CSS_SOURCE = fs.readFileSync(path.join(ROOT, "pwa", "style.css"), "utf8");
const { resolveStrings } = require(path.join(ROOT, "src", "network", "mobile-pwa-i18n"));

function hexToRgb(hex) {
  const clean = hex.replace("#", "").trim();
  const full =
    clean.length === 3
      ? clean
          .split("")
          .map((c) => c + c)
          .join("")
      : clean;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

function blend(fg, bg, alpha) {
  return fg.map((c, i) => Math.round(c * alpha + bg[i] * (1 - alpha)));
}

function luminance([r, g, b]) {
  const [rs, gs, bs] = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs;
}

function contrastRatio(c1, c2) {
  const l1 = luminance(c1);
  const l2 = luminance(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function parseRootTokens(css) {
  const rootMatch = css.match(/:root\s*\{([^}]+)\}/);
  assert.ok(rootMatch, ":root block should exist in pwa/style.css");
  const tokens = {};
  for (const match of rootMatch[1].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    tokens[match[1]] = match[2].trim();
  }
  return tokens;
}

function fakeElement(tag = "div") {
  let html = "";
  let text = "";
  const classes = new Set();
  const attributes = {};
  const listeners = {};
  let focused = false;
  const el = {
    tagName: String(tag).toUpperCase(),
    children: [],
    style: {},
    attributes,
    listeners,
    disabled: false,
    scrollTop: 0,
    scrollHeight: 100,
    queryResults: [],
    queryMap: {},
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    remove() {
      this.removed = true;
    },
    focus() {
      focused = true;
    },
    isFocused() {
      return focused;
    },
    addEventListener(type, fn) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of listeners[type] || []) fn.call(el, event);
    },
    setAttribute(name, value) {
      attributes[name] = String(value);
    },
    removeAttribute(name) {
      delete attributes[name];
    },
    getAttribute(name) {
      return Object.hasOwn(attributes, name) ? attributes[name] : null;
    },
    querySelectorAll(sel) {
      return this.queryMap[sel] || this.queryResults;
    },
    querySelector(sel) {
      return (this.queryMap[sel] && this.queryMap[sel][0]) || null;
    },
    classList: {
      add(name) {
        classes.add(name);
      },
      remove(name) {
        classes.delete(name);
      },
      contains(name) {
        return classes.has(name);
      },
      toggle(name, force) {
        const enabled = force === undefined ? !classes.has(name) : !!force;
        if (enabled) classes.add(name);
        else classes.delete(name);
        return enabled;
      },
    },
  };
  Object.defineProperty(el, "innerHTML", {
    get() {
      return html;
    },
    set(value) {
      html = String(value);
      el.innerHTMLSetCount = (el.innerHTMLSetCount || 0) + 1;
    },
  });
  Object.defineProperty(el, "textContent", {
    get() {
      return text;
    },
    set(value) {
      text = String(value);
      html = text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    },
  });
  Object.defineProperty(el, "className", {
    get() {
      return Array.from(classes).join(" ");
    },
    set(value) {
      classes.clear();
      String(value || "")
        .split(/\s+/)
        .filter(Boolean)
        .forEach((name) => {
          classes.add(name);
        });
    },
  });
  return el;
}

function loadPwa(options = {}) {
  const byId = new Map();
  const tabs = options.tabs || [];
  const testApi = {};
  const data = options.data || new Map();

  const document = {
    readyState: "loading",
    visibilityState: "visible",
    createElement: fakeElement,
    getElementById(id) {
      if (!byId.has(id)) byId.set(id, fakeElement());
      return byId.get(id);
    },
    querySelectorAll(sel) {
      if (sel === ".nav-tab") return tabs;
      if (sel === ".toast-persist") {
        const container = byId.get("toast-container");
        return container
          ? container.children.filter(
              (el) => !el.removed && el.classList && el.classList.contains("toast-persist")
            )
          : [];
      }
      return [];
    },
    addEventListener() {},
  };

  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      FakeWebSocket.instances.push(this);
    }
    send() {}
    close() {
      this.readyState = 3;
    }
    message(msg) {
      if (this.onmessage) this.onmessage({ data: JSON.stringify(msg) });
    }
    end(code, reason = "") {
      this.readyState = 3;
      if (this.onclose) this.onclose({ code, reason });
    }
  }
  FakeWebSocket.OPEN = 1;
  FakeWebSocket.instances = [];

  const localStorage = {
    getItem(k) {
      return data.has(k) ? data.get(k) : null;
    },
    setItem(k, v) {
      data.set(k, String(v));
    },
    removeItem(k) {
      data.delete(k);
    },
  };

  const window = {
    __CLAWD_MOBILE_TEST__: testApi,
    __CLAWD_I18N__: resolveStrings("en"),
    crypto: webcrypto,
    btoa,
    location: {
      hostname: "127.0.0.1",
      port: "23334",
      protocol: "http:",
      pathname: "/mobile/",
      search: "",
    },
    addEventListener() {},
  };

  const timers = new Map();
  let nextTimerId = 1;

  vm.runInNewContext(
    APP_SOURCE,
    {
      window,
      document,
      navigator: {},
      WebSocket: FakeWebSocket,
      URLSearchParams,
      Uint8Array,
      localStorage,
      history: { replaceState() {} },
      requestAnimationFrame(fn) {
        fn();
        return 1;
      },
      setTimeout(fn, delay) {
        const id = nextTimerId++;
        timers.set(id, { fn, delay });
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
      setInterval() {
        return 1;
      },
      clearInterval() {},
      console,
      Map,
      Set,
    },
    { filename: "pwa/app.js" }
  );

  return { classes: testApi.exports, document, byId, FakeWebSocket, data, timers };
}

describe("PWA ARIA markup and WCAG AA styles", () => {
  it("uses native tab buttons inside a tablist and live region on #toast-container", () => {
    assert.doesNotMatch(HTML_SOURCE, /<div[^>]*class="[^"]*nav-tab/);
    assert.match(HTML_SOURCE, /<nav[^>]*id="bottom-nav"[^>]*role="tablist"/);
    assert.match(
      HTML_SOURCE,
      /<button[^>]*type="button"[^>]*role="tab"[^>]*aria-selected="true"[^>]*aria-controls="page-sessions"/
    );
    assert.match(
      HTML_SOURCE,
      /<button[^>]*type="button"[^>]*role="tab"[^>]*aria-selected="false"[^>]*aria-controls="page-settings"/
    );
    assert.match(HTML_SOURCE, /<main[^>]*id="main-content"/);
    assert.match(HTML_SOURCE, /<section[^>]*id="page-sessions"[^>]*role="tabpanel"/);
    assert.match(HTML_SOURCE, /<section[^>]*id="page-settings"[^>]*role="tabpanel"/);
    assert.match(
      HTML_SOURCE,
      /<div[^>]*id="toast-container"[^>]*role="status"[^>]*aria-live="polite"/
    );
  });

  it("meets WCAG 2.2 AA (>= 4.5:1) contrast across all root color pairs", () => {
    const tokens = parseRootTokens(CSS_SOURCE);
    const bg = hexToRgb(tokens["--bg"]);
    const card = hexToRgb(tokens["--card"]);
    const eventBg = hexToRgb("#232330");
    const text = hexToRgb(tokens["--text"]);
    const muted = hexToRgb(tokens["--muted"]);
    const faint = hexToRgb(tokens["--faint"]);
    const subtle = hexToRgb(tokens["--subtle"]);
    const accent = hexToRgb(tokens["--accent"]);
    const green = hexToRgb(tokens["--green"]);
    const blue = hexToRgb(tokens["--blue"]);
    const red = hexToRgb(tokens["--red"]);
    const amber = hexToRgb(tokens["--amber"]);

    const pairs = [
      ["--text on --bg", text, bg],
      ["--text on --card", text, card],
      ["--muted on --bg", muted, bg],
      ["--muted on --card", muted, card],
      ["--faint on --bg", faint, bg],
      ["--faint on --card", faint, card],
      ["--subtle on --card", subtle, card],
      ["--subtle on #232330", subtle, eventBg],
      ["--amber on --card", amber, card],
      ["--amber on --bg", amber, bg],
      ["--bg on --accent", bg, accent],
      ["--green on --green-dim/card", green, blend([22, 128, 60], card, 0.18)],
      ["--blue on --blue-dim/card", blue, blend([59, 130, 246], card, 0.15)],
      ["--orange on --orange-dim/card", accent, blend(accent, card, 0.1)],
      ["--red on red-dim/card", red, blend([239, 68, 68], card, 0.12)],
      ["--amber on amber-dim/card", amber, blend([245, 158, 11], card, 0.12)],
    ];

    for (const [label, fg, surface] of pairs) {
      const ratio = contrastRatio(fg, surface);
      assert.ok(ratio >= 4.5, `${label} contrast ${ratio.toFixed(2)}:1 must be >= 4.5:1`);
    }
  });

  it("defines :focus-visible rings, removes bare outline: none on inputs, sizes toast-close >= 24px, and pauses all motion", () => {
    assert.match(
      CSS_SOURCE,
      /:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring-width\)\s+solid\s+var\(--focus-ring-color\);[^}]*box-shadow:\s*0 0 0 var\(--focus-ring-offset\) var\(--focus-ring-inner\);/
    );
    assert.doesNotMatch(CSS_SOURCE, /\.input-group input\s*\{[^}]*outline:\s*none/);
    assert.match(CSS_SOURCE, /\.toast-close\s*\{[^}]*min-width:\s*24px;[^}]*min-height:\s*24px;/);
    assert.match(CSS_SOURCE, /\.pair-input-row\s*\{[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap;/);

    const reducedBlock = CSS_SOURCE.match(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/
    );
    assert.ok(reducedBlock, "prefers-reduced-motion media query exists");
    for (const selector of [
      ".permission-card",
      ".connection-dot",
      ".conn-status-dot",
      ".empty-icon",
      ".toast",
      ".event-history",
    ]) {
      assert.ok(reducedBlock[1].includes(selector), `reduced-motion covers ${selector}`);
    }
  });
});

describe("PWA interactive semantics and connection states", () => {
  it("renders a native accessible button for persistent toast dismissal", () => {
    const h = loadPwa();
    h.classes.showToast("Still reconnecting", "info", true);
    const container = h.byId.get("toast-container");
    assert.equal(container.children.length, 1);
    const closeBtn = container.children[0].children[0];
    assert.equal(closeBtn.tagName, "BUTTON");
    assert.equal(closeBtn.type, "button");
    assert.equal(closeBtn.getAttribute("aria-label"), "Dismiss notification");
  });

  it("renders startup loading state, stale offline banner/dimming, and semantic card footers", () => {
    const h = loadPwa();
    const container = fakeElement("div");
    const ticker = {
      register() {
        return () => {};
      },
    };
    const renderer = new h.classes.SessionRenderer(container, ticker);

    assert.match(container.innerHTML, /loading-state/);
    assert.match(container.innerHTML, /Connecting to the desktop/);

    renderer.updateFromSnapshot({
      s1: {
        agentId: "claude",
        state: "working",
        title: "Refactor auth",
        basename: "clawd-on-desk",
        updatedAt: Date.now() - 10000,
        recentEvents: [{ event: "PreToolUse", state: "working", at: Date.now() - 5000 }],
      },
      s2: {
        agentId: "codex",
        state: "attention",
        title: "Review styles",
        basename: "clawd-on-desk",
        updatedAt: Date.now() - 20000,
        recentEvents: [],
      },
    });

    assert.match(
      container.innerHTML,
      /<button type="button" class="card-footer" data-sid="s1" aria-expanded="false" aria-controls="events-s1">/
    );
    assert.match(container.innerHTML, /<div class="event-history" id="events-s1">/);
    assert.match(
      container.innerHTML,
      /<div class="card-footer card-footer-static">.*No recent events/
    );
    assert.doesNotMatch(container.innerHTML, /session-stale-banner/);

    renderer.setDisconnected(true);
    assert.match(container.innerHTML, /session-stale-banner/);
    assert.match(container.innerHTML, /Disconnected — waiting to resync/);
    assert.match(container.innerHTML, /stale-pill/);
    assert.match(container.innerHTML, /session-card stale/);
  });

  it("keeps Settings log expanded and updates connection nodes incrementally without innerHTML reset", () => {
    const h = loadPwa();
    const container = fakeElement("div");
    const dot = fakeElement("span");
    const text = fakeElement("span");
    const addr = fakeElement("span");
    container.queryMap[".conn-status-dot"] = [dot];
    container.queryMap[".conn-status-text"] = [text];
    container.queryMap[".conn-status-addr"] = [addr];

    const settings = new h.classes.SettingsRenderer(container);
    const conn = { state: "connected", config: { host: "127.0.0.1", port: 23334 } };
    settings.render(conn);
    assert.equal(container.innerHTMLSetCount, 1);
    assert.match(
      container.innerHTML,
      /id="btn-toggle-log"[^>]*aria-expanded="false"[^>]*aria-controls="settings-log-content"/
    );

    const logToggle = h.byId.get("btn-toggle-log");
    const logBody = h.byId.get("settings-log-content");
    logToggle.dispatch("click");
    assert.equal(logToggle.getAttribute("aria-expanded"), "true");
    assert.equal(logBody.classList.contains("open"), true);

    conn.state = "disconnected";
    settings.render(conn);
    assert.equal(
      container.innerHTMLSetCount,
      1,
      "SettingsRenderer must not overwrite innerHTML on state updates"
    );
    assert.equal(text.textContent, "Disconnected");
    assert.equal(
      logBody.classList.contains("open"),
      true,
      "open log stays expanded across connection updates"
    );
  });

  it("supports Arrow-key tab navigation and switches from Settings to Sessions on auth_failed pairing", () => {
    const tabSessions = fakeElement("button");
    tabSessions.setAttribute("data-tab", "sessions");
    const tabSettings = fakeElement("button");
    tabSettings.setAttribute("data-tab", "settings");

    const h = loadPwa({ tabs: [tabSessions, tabSettings] });
    const app = Object.create(h.classes.App.prototype);
    const conn = new h.classes.ConnectionManager();
    conn.config = { host: "127.0.0.1", port: 23334, token: "bad-token" };
    Object.assign(app, {
      connection: conn,
      notifier: { requestPermission() {} },
      renderer: { setDisconnected() {}, setLoading() {}, updateFromSnapshot() {} },
      permissionBanner: { setDisconnected() {}, clearForAccessReset() {} },
      settingsRenderer: { render() {}, updateConnection() {} },
      activeTab: "sessions",
    });

    app._bindNav();
    app._bindConnection();

    // ArrowRight moves from sessions to settings and updates ARIA + focus
    let prevented = false;
    tabSessions.dispatch("keydown", {
      key: "ArrowRight",
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.equal(app.activeTab, "settings");
    assert.equal(tabSettings.getAttribute("aria-selected"), "true");
    assert.equal(tabSettings.getAttribute("tabindex"), "0");
    assert.equal(tabSessions.getAttribute("aria-selected"), "false");
    assert.equal(tabSessions.getAttribute("tabindex"), "-1");
    assert.equal(tabSettings.isFocused(), true);

    // auth_failed while on Settings switches back to Sessions and unhides #pair-form
    conn._doConnect();
    h.FakeWebSocket.instances.at(-1).end(1008);
    assert.equal(app.activeTab, "sessions");
    assert.equal(h.byId.get("pair-form").classList.contains("hidden"), false);
  });

  it("shows reconnect toast at retry 2 and disables pair submit while rePair is in flight", () => {
    const h = loadPwa();
    const conn = new h.classes.ConnectionManager();
    conn.config = { host: "127.0.0.1", port: 23334, token: "tok" };

    // Reconnect toast triggers on retryCount === 2
    conn._scheduleReconnect();
    assert.equal(h.document.getElementById("toast-container").children.length, 0);
    conn._scheduleReconnect();
    assert.equal(h.document.getElementById("toast-container").children.length, 1);

    // Pairing disables submit button until settled
    conn.rePair("K7Q2-9MXA");
    const submitBtn = h.byId.get("pair-submit");
    assert.equal(submitBtn.disabled, true);
    assert.equal(submitBtn.getAttribute("aria-busy"), "true");

    h.FakeWebSocket.instances.at(-1).end(4004);
    assert.equal(submitBtn.disabled, false);
    assert.equal(submitBtn.getAttribute("aria-busy"), null);
  });

  it("renders connected_empty without Settings prompt, transitions reconnecting to offline_empty with actions, and hides #session-list during pairing", () => {
    const h = loadPwa();
    const container = h.document.getElementById("session-list");
    const ticker = {
      register() {
        return () => {};
      },
    };
    let reconnected = 0;
    let openedSettings = 0;
    const renderer = new h.classes.SessionRenderer(container, ticker, {
      onReconnect() {
        reconnected++;
      },
      onOpenSettings() {
        openedSettings++;
      },
    });

    assert.equal(renderer.getViewMode(), "loading");

    // Connected with zero sessions shows connected_empty, never "Set up the connection in Settings"
    renderer.updateFromSnapshot({});
    assert.equal(renderer.getViewMode(), "connected_empty");
    assert.match(container.innerHTML, /connected-empty-state/);
    assert.match(container.innerHTML, /No active sessions/);
    assert.doesNotMatch(container.innerHTML, /Connect to the desktop/);

    // Entering reconnecting clears loading and renders offline_empty with working Reconnect & Open Settings buttons
    const reconnectBtn = fakeElement("button");
    const settingsBtn = fakeElement("button");
    container.queryMap["#btn-empty-reconnect"] = [reconnectBtn];
    container.queryMap["#btn-empty-settings"] = [settingsBtn];

    renderer.setLoading(true);
    renderer.setDisconnected(true);
    renderer.setLoading(false);
    assert.equal(renderer.getViewMode(), "offline_empty");
    assert.match(container.innerHTML, /offline-empty-state/);
    assert.match(container.innerHTML, /id="btn-empty-reconnect"/);
    assert.match(container.innerHTML, /id="btn-empty-settings"/);

    reconnectBtn.dispatch("click");
    settingsBtn.dispatch("click");
    assert.equal(reconnected, 1);
    assert.equal(openedSettings, 1);

    // Pairing hides #session-list and restores it when pairing closes
    renderer.setPairing(true);
    assert.equal(renderer.getViewMode(), "pairing");
    assert.equal(container.classList.contains("hidden"), true);
    renderer.setPairing(false);
    assert.equal(container.classList.contains("hidden"), false);
  });

  it("clears startup loading on reconnecting state and skips unconditional render on tool_output", () => {
    const h = loadPwa();
    const conn = new h.classes.ConnectionManager();
    let loadingCalls = [];
    let renderCalls = 0;
    const sessions = new Map([["s1", { state: "working" }]]);
    const app = Object.assign(Object.create(h.classes.App.prototype), {
      connection: conn,
      notifier: { getState: () => "unsupported", onStateChange() {} },
      renderer: {
        sessions,
        setDisconnected() {},
        setLoading(v) {
          loadingCalls.push(v);
        },
        setPairing() {},
        render() {
          renderCalls++;
        },
      },
      permissionBanner: { setDisconnected() {}, clearForAccessReset() {} },
      activeTab: "sessions",
    });
    app._bindConnection();

    conn._setState("reconnecting");
    assert.deepEqual(loadingCalls, [false]);

    conn.onMessage({
      type: "tool_output",
      sessionId: "s1",
      data: { toolName: "Bash", output: "ok" },
      timestamp: Date.now(),
    });
    assert.equal(renderCalls, 0);
    assert.equal(sessions.get("s1").lastOutput.toolName, "Bash");
  });

  it("reconciles session cards in place preserving button.card-footer identity and focus across state updates and removes cleanly", () => {
    const h = loadPwa();
    const doc = h.document;

    function domNode(tag = "div") {
      const node = fakeElement(tag);
      node.parentNode = null;
      Object.defineProperty(node, "nextSibling", {
        get() {
          if (!node.parentNode) return null;
          const idx = node.parentNode.children.indexOf(node);
          return idx >= 0 && idx + 1 < node.parentNode.children.length
            ? node.parentNode.children[idx + 1]
            : null;
        },
      });
      node.appendChild = function (child) {
        if (child.parentNode && child.parentNode.removeChild) {
          child.parentNode.removeChild(child);
        }
        child.parentNode = node;
        node.children.push(child);
        return child;
      };
      node.insertBefore = function (child, ref) {
        if (child.parentNode && child.parentNode.removeChild) {
          child.parentNode.removeChild(child);
        }
        child.parentNode = node;
        if (!ref) {
          node.children.push(child);
          return child;
        }
        const idx = node.children.indexOf(ref);
        if (idx === -1) node.children.push(child);
        else node.children.splice(idx, 0, child);
        return child;
      };
      node.removeChild = function (child) {
        const idx = node.children.indexOf(child);
        if (idx !== -1) node.children.splice(idx, 1);
        child.parentNode = null;
        return child;
      };
      node.contains = function (target) {
        if (target === node) return true;
        return node.children.some((c) => c.contains && c.contains(target));
      };
      node.focus = function () {
        doc.activeElement = node;
      };
      return node;
    }

    doc.createElement = (tag) => domNode(tag);
    const container = domNode("div");
    const ticker = {
      register() {
        return () => {};
      },
    };
    const renderer = new h.classes.SessionRenderer(container, ticker);

    renderer.updateFromSnapshot({
      s1: {
        agentId: "claude",
        state: "working",
        title: "First",
        updatedAt: Date.now() - 1000,
        recentEvents: [{ event: "PreToolUse", state: "working", at: Date.now() - 500 }],
      },
      s2: {
        agentId: "codex",
        state: "idle",
        title: "Second",
        updatedAt: Date.now() - 2000,
        recentEvents: [{ event: "Stop", state: "idle", at: Date.now() - 1000 }],
      },
    });

    const footer1 = renderer._cardNodes.get("s1").footerBtn;
    const footer2 = renderer._cardNodes.get("s2").footerBtn;
    footer1.focus();
    assert.equal(doc.activeElement, footer1);

    // Live state update must reuse the exact same card and footer button node without dropping focus
    renderer.updateState("s1", {
      title: "First updated",
      recentEvents: [
        { event: "PreToolUse", state: "working", at: Date.now() - 500 },
        { event: "PostToolUse", state: "working", at: Date.now() - 100 },
      ],
    });
    assert.equal(renderer._cardNodes.get("s1").footerBtn, footer1);
    assert.equal(doc.activeElement, footer1);

    // Removing the focused session restores focus to the next remaining card footer
    renderer.removeSession("s1");
    assert.equal(renderer._cardNodes.has("s1"), false);
    assert.equal(doc.activeElement, footer2);
  });

  it("renders #settings-notif-status with live region attributes and announces notification status changes", () => {
    const h = loadPwa();
    const container = fakeElement("div");
    const settings = new h.classes.SettingsRenderer(container);
    let permState = "default";
    const notifier = { getState: () => permState };
    settings.render({ state: "connected", config: null }, notifier, {});
    assert.match(
      container.innerHTML,
      /id="settings-notif-status" role="status" aria-live="polite"/
    );

    const statusEl = h.document.getElementById("settings-notif-status");
    statusEl.textContent = "Off";
    permState = "granted";
    settings.updateNotifications(notifier);
    assert.equal(statusEl.textContent, "Enabled");
  });

  it("traps Tab focus in #repair-modal, marks background landmarks inert, manages aria-busy/aria-invalid, and restores focus", () => {
    const overlayFocusHelper = require(path.join(ROOT, "src", "overlay-focus-helper"));
    const byId = new Map();
    const docListeners = {};
    const makeTrackedEl = (tag, id) => {
      const el = fakeElement(tag);
      el.id = id || "";
      el.isConnected = true;
      el.contains = (node) => node === el || el.children.includes(node);
      el.focus = () => {
        if (el.inert) return;
        doc.activeElement = el;
      };
      return el;
    };

    const topBar = makeTrackedEl("header", "top-bar");
    const mainContent = makeTrackedEl("main", "main-content");
    const bottomNav = makeTrackedEl("footer", "bottom-nav-shell");
    const repairModal = makeTrackedEl("div", "repair-modal");
    repairModal.classList.add("hidden");
    const repairForm = makeTrackedEl("form", "repair-modal-form");
    const repairInput = makeTrackedEl("input", "repair-code-input");
    repairInput.value = "";
    const repairStatus = makeTrackedEl("p", "repair-modal-status");
    const repairCancel = makeTrackedEl("button", "repair-cancel-btn");
    const repairSubmit = makeTrackedEl("button", "repair-submit-btn");
    const customTrigger = makeTrackedEl("button", "custom-repair-trigger");
    const fallbackTrigger = makeTrackedEl("button", "btn-settings-repair");

    repairModal.children.push(repairForm, repairInput, repairCancel, repairSubmit);
    repairModal.querySelectorAll = () => [repairInput, repairCancel, repairSubmit];

    for (const el of [
      topBar,
      mainContent,
      repairModal,
      repairForm,
      repairInput,
      repairStatus,
      repairCancel,
      repairSubmit,
      customTrigger,
      fallbackTrigger,
    ]) {
      byId.set(el.id, el);
    }

    const doc = {
      readyState: "loading",
      visibilityState: "visible",
      activeElement: customTrigger,
      createElement: (tag) => makeTrackedEl(tag),
      getElementById: (id) => {
        if (!byId.has(id)) byId.set(id, makeTrackedEl("div", id));
        return byId.get(id);
      },
      querySelector: (sel) => {
        if (sel === "#top-bar") return topBar;
        if (sel === "#main-content") return mainContent;
        if (sel === ".bottom-nav-shell") return bottomNav;
        if (sel === "#btn-settings-repair") return fallbackTrigger;
        return null;
      },
      querySelectorAll: () => [],
      addEventListener: (type, fn) => {
        if (!docListeners[type]) docListeners[type] = [];
        docListeners[type].push(fn);
      },
      removeEventListener: (type, fn) => {
        if (!docListeners[type]) return;
        docListeners[type] = docListeners[type].filter((f) => f !== fn);
      },
      dispatchKeydown: (event) => {
        for (const fn of [...(docListeners.keydown || [])]) fn(event);
      },
    };

    const testApi = {};
    const win = {
      __CLAWD_MOBILE_TEST__: testApi,
      __CLAWD_I18N__: resolveStrings("en"),
      ClawdOverlayFocus: overlayFocusHelper,
      crypto: webcrypto,
      btoa,
      location: {
        hostname: "127.0.0.1",
        port: "23334",
        protocol: "http:",
        pathname: "/mobile/",
        search: "",
      },
      addEventListener() {},
    };

    vm.runInNewContext(
      APP_SOURCE,
      {
        window: win,
        document: doc,
        navigator: {},
        WebSocket: class {
          close() {}
        },
        URLSearchParams,
        Uint8Array,
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        history: { replaceState() {} },
        setTimeout,
        clearTimeout,
        setInterval: () => 0,
        clearInterval() {},
        console,
      },
      { filename: "pwa/app.js" }
    );

    let probeCallbacks = null;
    let probeCancelled = false;
    const app = Object.create(testApi.exports.App.prototype);
    app.connection = {
      verifyAndSwapPairing: (_code, cbs) => {
        probeCallbacks = cbs;
        return {
          cancel: () => {
            probeCancelled = true;
          },
        };
      },
    };
    app._renderSettings = () => {};

    // Open modal from customTrigger
    doc.activeElement = customTrigger;
    app._openRepairModal();

    assert.equal(repairModal.classList.contains("hidden"), false);
    assert.equal(topBar.inert, true);
    assert.equal(topBar.getAttribute("aria-hidden"), "true");
    assert.equal(mainContent.inert, true);
    assert.equal(mainContent.getAttribute("aria-hidden"), "true");
    assert.equal(bottomNav.inert, true);
    assert.equal(bottomNav.getAttribute("aria-hidden"), "true");
    assert.equal(doc.activeElement, repairInput);

    // Tab wraps from last enabled control to first
    doc.activeElement = repairSubmit;
    let prevented = false;
    doc.dispatchKeydown({
      key: "Tab",
      shiftKey: false,
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.equal(doc.activeElement, repairInput);

    // Shift+Tab wraps from first enabled control to last
    prevented = false;
    doc.dispatchKeydown({
      key: "Tab",
      shiftKey: true,
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.equal(doc.activeElement, repairSubmit);

    // Whitespace submit sets aria-invalid, aria-describedby, pairEmpty, focuses input
    repairInput.value = "   ";
    repairForm.dispatch("submit", { preventDefault() {} });
    assert.equal(repairInput.getAttribute("aria-invalid"), "true");
    assert.equal(repairInput.getAttribute("aria-describedby"), "repair-modal-status");
    assert.equal(repairStatus.textContent, resolveStrings("en").pairEmpty);
    assert.equal(repairStatus.classList.contains("error"), true);
    assert.equal(doc.activeElement, repairInput);
    assert.equal(probeCallbacks, null);

    // Typing clears aria-invalid and error text
    repairInput.dispatch("input");
    assert.equal(repairInput.getAttribute("aria-invalid"), null);
    assert.equal(repairStatus.classList.contains("error"), false);
    assert.equal(repairStatus.textContent, "");

    // Valid submit sets aria-busy and disables input/submit while keeping cancel focusable
    repairInput.value = "K7Q2-9MXA";
    repairForm.dispatch("submit", { preventDefault() {} });
    assert.equal(repairInput.disabled, true);
    assert.equal(repairSubmit.disabled, true);
    assert.equal(repairSubmit.getAttribute("aria-busy"), "true");
    assert.equal(repairForm.getAttribute("aria-busy"), "true");
    assert.equal(repairStatus.textContent, resolveStrings("en").repairVerifying);

    // Tab during verification keeps focus on enabled cancel button
    doc.activeElement = repairCancel;
    prevented = false;
    doc.dispatchKeydown({
      key: "Tab",
      shiftKey: false,
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.equal(doc.activeElement, repairCancel);

    // Error callback clears aria-busy and sets aria-invalid
    probeCallbacks.onError("Invalid pairing code");
    assert.equal(repairSubmit.getAttribute("aria-busy"), null);
    assert.equal(repairForm.getAttribute("aria-busy"), null);
    assert.equal(repairInput.getAttribute("aria-invalid"), "true");
    assert.equal(repairStatus.textContent, "Invalid pairing code");
    assert.equal(doc.activeElement, repairInput);

    // Typing after probe onError clears stale error text as well
    repairInput.dispatch("input");
    assert.equal(repairInput.getAttribute("aria-invalid"), null);
    assert.equal(repairStatus.classList.contains("error"), false);
    assert.equal(repairStatus.textContent, "");

    // Escape closes modal, clears inert/aria-hidden, restores focus to original trigger
    doc.dispatchKeydown({ key: "Escape", preventDefault() {} });
    assert.equal(repairModal.classList.contains("hidden"), true);
    assert.equal(topBar.inert, false);
    assert.equal(topBar.getAttribute("aria-hidden"), null);
    assert.equal(mainContent.inert, false);
    assert.equal(bottomNav.inert, false);
    assert.equal(doc.activeElement, customTrigger);

    // Reopen with detached trigger -> fallback restores focus to #btn-settings-repair
    customTrigger.isConnected = false;
    doc.activeElement = customTrigger;
    app._openRepairModal();
    repairInput.value = "ABCD-1234";
    repairForm.dispatch("submit", { preventDefault() {} });
    repairCancel.dispatch("click");
    assert.equal(probeCancelled, true);
    assert.equal(doc.activeElement, fallbackTrigger);
  });

  it("validates whitespace-only input in #pair-form with aria-invalid and pairEmpty inline message", () => {
    const h = loadPwa();
    const pairForm = h.document.getElementById("pair-form");
    const pairInput = h.document.getElementById("pair-code");
    const pairHint = h.document.getElementById("pair-hint");
    let rePairCalled = false;

    const app = Object.create(h.classes.App.prototype);
    app.connection = {
      start() {},
      rePair() {
        rePairCalled = true;
      },
    };
    app._autoConnect();

    pairInput.value = "   ";
    pairForm.dispatch("submit", { preventDefault() {} });
    assert.equal(rePairCalled, false);
    assert.equal(pairInput.getAttribute("aria-invalid"), "true");
    assert.equal(pairInput.getAttribute("aria-describedby"), "pair-hint");
    assert.equal(pairHint.textContent, resolveStrings("en").pairEmpty);
    assert.equal(pairHint.classList.contains("error"), true);
    assert.equal(pairInput.isFocused(), true);

    // Editing clears aria-invalid and error text
    pairInput.dispatch("input");
    assert.equal(pairInput.getAttribute("aria-invalid"), null);
    assert.equal(pairHint.classList.contains("error"), false);
    assert.equal(pairHint.textContent, "");

    // Empty string submit also triggers pairEmpty
    pairInput.value = "";
    pairForm.dispatch("submit", { preventDefault() {} });
    assert.equal(rePairCalled, false);
    assert.equal(pairHint.textContent, resolveStrings("en").pairEmpty);
    assert.equal(pairHint.classList.contains("error"), true);

    // Neutral hint from _showPairing (without .error class) stays intact when typing
    pairHint.classList.remove("error");
    pairHint.textContent = resolveStrings("en").pairPrompt;
    pairInput.dispatch("input");
    assert.equal(pairHint.textContent, resolveStrings("en").pairPrompt);

    // Valid code submits
    pairInput.value = "K7Q2-9MXA";
    pairForm.dispatch("submit", { preventDefault() {} });
    assert.equal(rePairCalled, true);
  });

  it("sets novalidate on pairing forms and styles #pair-hint.error with var(--red)", () => {
    assert.match(HTML_SOURCE, /<form[^>]*id="pair-form"[^>]*novalidate/);
    assert.match(HTML_SOURCE, /<form[^>]*id="repair-modal-form"[^>]*novalidate/);
    assert.match(HTML_SOURCE, /<input[^>]*id="pair-code"[^>]*required/);
    assert.match(HTML_SOURCE, /<input[^>]*id="repair-code-input"[^>]*required/);
    assert.match(CSS_SOURCE, /#pair-hint\.error\s*\{[^}]*color:\s*var\(--red\);/);
  });

  it("times out verifyAndSwapPairing after 10s when probe socket stays silent and unlocks modal", () => {
    const h = loadPwa();
    const conn = new h.classes.ConnectionManager();
    conn.config = { host: "127.0.0.1", port: "23334", token: "tok_old" };
    conn.storageOk = true;
    conn._markMigrated = () => true;

    let errorMsg = null;
    const handle = conn.verifyAndSwapPairing("K7Q2-9MXA", {
      onError(msg) {
        errorMsg = msg;
      },
    });
    assert.ok(handle && typeof handle.cancel === "function");
    assert.equal(h.FakeWebSocket.instances.length, 1);
    const probeWs = h.FakeWebSocket.instances[0];

    // Find the 10s probe timer and fire it
    const probeTimerEntry = Array.from(h.timers.entries()).find(
      ([, entry]) => entry.delay === 10000
    );
    assert.ok(probeTimerEntry, "expected a 10000ms verification timeout");
    probeTimerEntry[1].fn();

    assert.equal(errorMsg, resolveStrings("en").repairTimeout);
    assert.equal(probeWs.readyState, 3, "probe socket is closed on timeout");
    assert.equal(conn.config.token, "tok_old", "existing credential remains untouched");

    // Closing or cancelling after timeout must not re-fire onError
    let secondError = false;
    probeWs.end(1006);
    handle.cancel();
    assert.equal(secondError, false);
  });

  it("clears persistent reconnect toasts on auth failure (1008/4004/4005) and reconnectNow, and prevents duplicates", () => {
    for (const code of [1008, 4004, 4005]) {
      const h = loadPwa();
      const conn = new h.classes.ConnectionManager();
      conn.config = { host: "127.0.0.1", port: "23334", pair: "ABCD1234" };
      conn.storageOk = true;
      conn._markMigrated = () => true;
      conn._readCredential = () => null;

      // Trigger retryCount === 2 to spawn persistent reconnect toast
      conn.retryCount = 1;
      conn._scheduleReconnect();
      assert.equal(
        h.document.querySelectorAll(".toast-persist").length,
        1,
        `expected 1 persistent toast before close code ${code}`
      );

      // Auth failure opens #pair-form and clears .toast-persist
      conn._handleClose({ code, reason: "auth failed" }, { kind: "pair", pair: "ABCD1234" });
      assert.equal(
        h.document.querySelectorAll(".toast-persist").length,
        0,
        `close code ${code} must clear persistent toasts`
      );
    }

    // reconnectNow clears existing persistent toast and subsequent retries never stack duplicates
    const h = loadPwa();
    const conn = new h.classes.ConnectionManager();
    conn.config = { host: "127.0.0.1", port: "23334", token: "tok_1" };
    conn._readCredential = () => null;
    conn.retryCount = 1;
    conn._scheduleReconnect();
    assert.equal(h.document.querySelectorAll(".toast-persist").length, 1);

    conn.reconnectNow();
    assert.equal(h.document.querySelectorAll(".toast-persist").length, 0);

    conn.retryCount = 1;
    conn._scheduleReconnect();
    conn.retryCount = 1;
    conn._scheduleReconnect();
    assert.equal(
      h.document.querySelectorAll(".toast-persist").length,
      1,
      "repeated persistent toasts must not stack duplicates"
    );
  });

  it("updates #pair-hint to connecting status and clears error state immediately during rePair", () => {
    const h = loadPwa();
    const pairHint = h.document.getElementById("pair-hint");
    const pairSubmit = h.document.getElementById("pair-submit");
    const conn = new h.classes.ConnectionManager();
    conn.config = { host: "127.0.0.1", port: "23334" };
    conn.storageOk = true;
    conn._markMigrated = () => true;

    pairHint.classList.add("error");
    pairHint.textContent = resolveStrings("en").pairInvalid;

    conn.rePair("K7Q2-9MXA");
    assert.equal(pairSubmit.disabled, true);
    assert.equal(pairHint.classList.contains("error"), false);
    assert.equal(pairHint.textContent, resolveStrings("en").connConnecting);
  });
});
