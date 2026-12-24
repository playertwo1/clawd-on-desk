"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");
const { describe, it } = require("node:test");

const ROOT = path.join(__dirname, "..");
const APP_SOURCE = fs.readFileSync(path.join(ROOT, "pwa", "app.js"), "utf8");
const CSS_SOURCE = fs.readFileSync(path.join(ROOT, "pwa", "style.css"), "utf8");
const { resolveStrings } = require(path.join(ROOT, "src", "network", "mobile-pwa-i18n"));

function fakeElement(tag = "div") {
  let html = "";
  let text = "";
  const classes = new Set();
  const attributes = {};
  const el = {
    tagName: String(tag).toUpperCase(),
    children: [],
    style: {},
    attributes,
    dataset: {},
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    insertBefore(child) {
      this.children.push(child);
      return child;
    },
    remove() {
      this.removed = true;
    },
    addEventListener() {},
    setAttribute(name, value) {
      attributes[name] = String(value);
    },
    removeAttribute(name) {
      delete attributes[name];
    },
    getAttribute(name) {
      return Object.hasOwn(attributes, name) ? attributes[name] : null;
    },
    querySelectorAll() {
      return [];
    },
    querySelector() {
      return null;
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
    },
  });
  Object.defineProperty(el, "textContent", {
    get() {
      return text;
    },
    set(value) {
      text = String(value);
      html = text;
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

function loadPwaTestApi() {
  const byId = new Map();
  const testApi = {};
  const document = {
    readyState: "loading",
    visibilityState: "visible",
    createElement: fakeElement,
    getElementById(id) {
      if (!byId.has(id)) byId.set(id, fakeElement());
      return byId.get(id);
    },
    querySelectorAll() {
      return [];
    },
    addEventListener() {},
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
      WebSocket: function WebSocket() {},
      URLSearchParams,
      Uint8Array,
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      history: { replaceState() {} },
      requestAnimationFrame(fn) {
        fn();
        return 1;
      },
      setTimeout: () => 1,
      clearTimeout() {},
      setInterval: () => 1,
      clearInterval() {},
      Date,
      Math,
      JSON,
      Map,
      Set,
      Promise,
      console,
      encodeURIComponent,
      ICONS: {
        folder: '<svg data-icon="folder"></svg>',
        activity: '<svg data-icon="activity"></svg>',
        expand: '<svg data-icon="expand"></svg>',
        collapse: '<svg data-icon="collapse"></svg>',
      },
    },
    { filename: "pwa/app.js" }
  );
  return { testApi: testApi.exports, document };
}

function extractCssRule(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`^${escaped}\\s*\\{([^}]+)\\}`, "m"));
  assert.ok(match, `Expected CSS rule for selector "${selector}"`);
  return match[1];
}

describe("PWA session card metadata separator guards", () => {
  it("omits .meta-sep in _renderCard when s.basename is missing or empty", () => {
    const { testApi } = loadPwaTestApi();
    const renderer = new testApi.SessionRenderer(
      fakeElement("div"),
      new testApi.RelativeTimeTicker()
    );
    const now = Date.now() - 14 * 60 * 1000;

    const missingBasenameHtml = renderer._renderCard("s1", {
      agentId: "claude-code",
      state: "idle",
      title: "Quick scratchpad session",
      updatedAt: now,
    });
    assert.ok(missingBasenameHtml.includes('class="meta-item meta-time"'));
    assert.equal(missingBasenameHtml.includes("meta-sep"), false);

    const emptyBasenameHtml = renderer._renderCard("s2", {
      agentId: "claude-code",
      state: "idle",
      title: "Empty basename",
      basename: "",
      updatedAt: now,
    });
    assert.ok(emptyBasenameHtml.includes('class="meta-item meta-time"'));
    assert.equal(emptyBasenameHtml.includes("meta-sep"), false);

    const withBasenameHtml = renderer._renderCard("s3", {
      agentId: "claude-code",
      state: "working",
      title: "Active worktree",
      basename: "clawd-on-desk-worktree-mobile-refactor-overflow",
      updatedAt: now,
    });
    assert.ok(withBasenameHtml.includes('class="meta-item mono"'));
    assert.ok(withBasenameHtml.includes('<span class="meta-sep">&middot;</span>'));
    assert.ok(withBasenameHtml.includes('class="meta-item meta-time"'));
  });

  it("omits .meta-sep in _updateCardRecord when s.basename is absent and toggles it on live updates", () => {
    const { testApi } = loadPwaTestApi();
    const renderer = new testApi.SessionRenderer(
      fakeElement("div"),
      new testApi.RelativeTimeTicker()
    );
    const record = renderer._createCardRecord("s1");
    const now = Date.now() - 2 * 60 * 1000;

    renderer._updateCardRecord(record, {
      agentId: "claude-code",
      state: "idle",
      title: "Quick scratchpad session",
      updatedAt: now,
    });
    assert.ok(record.body.innerHTML.includes('class="meta-item meta-time"'));
    assert.equal(record.body.innerHTML.includes("meta-sep"), false);

    renderer._updateCardRecord(record, {
      agentId: "claude-code",
      state: "working",
      title: "Active worktree",
      basename: "clawd-on-desk-worktree-mobile-refactor-overflow",
      updatedAt: now,
    });
    assert.ok(record.body.innerHTML.includes('class="meta-item mono"'));
    assert.ok(record.body.innerHTML.includes('<span class="meta-sep">&middot;</span>'));
    assert.ok(record.body.innerHTML.includes('class="meta-item meta-time"'));

    renderer._updateCardRecord(record, {
      agentId: "claude-code",
      state: "idle",
      title: "Cleared basename",
      basename: "",
      updatedAt: now,
    });
    assert.equal(record.body.innerHTML.includes("meta-sep"), false);
  });
});

describe("PWA narrow-viewport overflow and toast CSS contracts", () => {
  it("constrains session card metadata row and keeps .meta-time non-shrinking", () => {
    const cardMeta = extractCssRule(CSS_SOURCE, ".card-meta");
    assert.match(cardMeta, /min-width:\s*0/);

    const metaMono = extractCssRule(CSS_SOURCE, ".meta-item.mono");
    assert.match(metaMono, /min-width:\s*0/);
    assert.match(metaMono, /overflow:\s*hidden/);
    assert.match(metaMono, /text-overflow:\s*ellipsis/);
    assert.match(metaMono, /white-space:\s*nowrap/);

    const metaMonoSpan = extractCssRule(CSS_SOURCE, ".meta-item.mono > span");
    assert.match(metaMonoSpan, /min-width:\s*0/);
    assert.match(metaMonoSpan, /overflow:\s*hidden/);
    assert.match(metaMonoSpan, /text-overflow:\s*ellipsis/);
    assert.match(metaMonoSpan, /white-space:\s*nowrap/);

    const metaTime = extractCssRule(CSS_SOURCE, ".meta-time");
    assert.match(metaTime, /flex-shrink:\s*0/);
  });

  it("constrains settings rows, connection status addresses, and history rows", () => {
    const settingsRow = extractCssRule(CSS_SOURCE, ".settings-row");
    assert.match(settingsRow, /gap:/);
    assert.match(settingsRow, /min-width:\s*0/);

    const settingsValue = extractCssRule(CSS_SOURCE, ".settings-value");
    assert.match(settingsValue, /min-width:\s*0/);
    assert.match(settingsValue, /overflow:\s*hidden/);
    assert.match(settingsValue, /text-overflow:\s*ellipsis/);
    assert.match(settingsValue, /white-space:\s*nowrap/);

    const connStatusText = extractCssRule(CSS_SOURCE, ".conn-status-text");
    assert.match(connStatusText, /flex-shrink:\s*0/);

    const connStatusAddr = extractCssRule(CSS_SOURCE, ".conn-status-addr");
    assert.match(connStatusAddr, /min-width:\s*0/);
    assert.match(connStatusAddr, /overflow:\s*hidden/);
    assert.match(connStatusAddr, /text-overflow:\s*ellipsis/);
    assert.match(connStatusAddr, /white-space:\s*nowrap/);

    const historyAddr = extractCssRule(CSS_SOURCE, ".history-addr");
    assert.match(historyAddr, /min-width:\s*0/);
    assert.match(historyAddr, /overflow:\s*hidden/);
    assert.match(historyAddr, /text-overflow:\s*ellipsis/);
    assert.match(historyAddr, /white-space:\s*nowrap/);

    for (const sel of [".history-time", ".history-connect", ".history-delete"]) {
      assert.match(extractCssRule(CSS_SOURCE, sel), /flex-shrink:\s*0/);
    }
  });

  it("bounds #toast-container and wraps .toast cleanly within the viewport", () => {
    const toastContainer = extractCssRule(CSS_SOURCE, "#toast-container");
    assert.match(toastContainer, /max-width:\s*calc\(100vw\s*-\s*32px\)/);

    const toast = extractCssRule(CSS_SOURCE, ".toast");
    assert.match(toast, /max-width:\s*calc\(100vw\s*-\s*32px\)/);
    assert.match(toast, /overflow-wrap:\s*anywhere/);
  });
});
