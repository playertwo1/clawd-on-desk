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
        // biome-ignore lint/suspicious/useIterableCallbackReturn: pre-existing
        .forEach((name) => classes.add(name));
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
      setTimeout() {
        return 1;
      },
      clearTimeout() {},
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

  return { classes: testApi.exports, document, byId, FakeWebSocket, data };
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
    assert.match(CSS_SOURCE, /:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\)/);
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
});
