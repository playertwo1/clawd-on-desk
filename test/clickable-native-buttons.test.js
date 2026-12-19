"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

function parseHtmlFragment(html) {
  const root = { type: "root", children: [] };
  const stack = [root];
  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z][a-zA-Z0-9:-]*)\s*>|<([a-zA-Z][a-zA-Z0-9:-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>|([^<]+)/g;
  const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = tokenRe.exec(html)) !== null) {
    const [, closeTag, openTag, rawAttrs, selfClose, text] = match;
    const parent = stack[stack.length - 1];
    if (text !== undefined) {
      parent.children.push({ type: "text", data: text });
    } else if (closeTag) {
      const lower = closeTag.toLowerCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].name === lower) {
          stack.length = i;
          break;
        }
      }
    } else if (openTag) {
      const lower = openTag.toLowerCase();
      const attribs = {};
      if (rawAttrs) {
        let attrMatch;
        attrRe.lastIndex = 0;
        while ((attrMatch = attrRe.exec(rawAttrs)) !== null) {
          attribs[attrMatch[1]] = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? "";
        }
      }
      const node = { type: "tag", name: lower, attribs, children: [] };
      parent.children.push(node);
      if (!selfClose && !VOID_TAGS.has(lower)) {
        stack.push(node);
      }
    }
  }
  return root;
}

const ROOT = path.join(__dirname, "..");
const pwaHtml = fs.readFileSync(path.join(ROOT, "pwa", "index.html"), "utf8");
const pwaAppSource = fs.readFileSync(path.join(ROOT, "pwa", "app.js"), "utf8");
const pwaIconsSource = fs.readFileSync(path.join(ROOT, "pwa", "icons.js"), "utf8");
const pwaCss = fs.readFileSync(path.join(ROOT, "pwa", "style.css"), "utf8");
const settingsDoctorSource = fs.readFileSync(path.join(ROOT, "src", "settings-doctor-modal.js"), "utf8");
const settingsCss = fs.readFileSync(path.join(ROOT, "src", "settings.css"), "utf8");
const sessionHudHtml = fs.readFileSync(path.join(ROOT, "src", "session-hud.html"), "utf8");
const sessionHudRendererSource = fs.readFileSync(path.join(ROOT, "src", "session-hud-renderer.js"), "utf8");
const sessionHudMainSource = fs.readFileSync(path.join(ROOT, "src", "session-hud.js"), "utf8");
const quotaRingHtml = fs.readFileSync(path.join(ROOT, "src", "quota-ring.html"), "utf8");
const quotaRingRendererSource = fs.readFileSync(path.join(ROOT, "src", "quota-ring-renderer.js"), "utf8");
const quotaBalanceSource = fs.readFileSync(path.join(ROOT, "src", "quota-balance.js"), "utf8");

function createFakeDom() {
  class FakeClassList {
    constructor(el) {
      this.el = el;
    }
    _tokens() {
      return String(this.el.className || "").split(/\s+/).filter(Boolean);
    }
    _save(tokens) {
      this.el.className = tokens.join(" ");
    }
    contains(token) {
      return this._tokens().includes(token);
    }
    add(...tokens) {
      const set = new Set(this._tokens());
      for (const token of tokens) if (token) set.add(token);
      this._save([...set]);
    }
    remove(...tokens) {
      const drop = new Set(tokens);
      this._save(this._tokens().filter((t) => !drop.has(t)));
    }
    toggle(token, force) {
      if (force === undefined) {
        if (this.contains(token)) { this.remove(token); return false; }
        this.add(token); return true;
      }
      if (force) this.add(token);
      else this.remove(token);
      return !!force;
    }
  }

  class FakeElement {
    constructor(tag, ownerDoc) {
      this.tagName = String(tag).toUpperCase();
      this.ownerDocument = ownerDoc;
      this.attributes = {};
      this.children = [];
      this.parentNode = null;
      this.style = {};
      this.dataset = {};
      this.listeners = new Map();
      this._className = "";
      this._textContent = "";
      this._innerHTML = "";
      this.classList = new FakeClassList(this);
      this.type = "";
      this.disabled = false;
      this.title = "";
      this.id = "";
      this.alt = "";
      this.src = "";
    }
    get className() { return this._className; }
    set className(val) {
      this._className = String(val || "");
      this.attributes.class = this._className;
    }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this.children.map((c) => c.textContent).join("");
    }
    set textContent(val) {
      this._textContent = String(val == null ? "" : val);
      this._innerHTML = this._textContent
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
      this.children = [];
    }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(html) {
      this._innerHTML = String(html == null ? "" : html);
      this.children = [];
      const doc = parseHtmlFragment(this._innerHTML);
      const build = (node) => {
        if (node.type === "text") return null;
        if (node.type !== "tag" && node.type !== "script" && node.type !== "style") return null;
        const el = new FakeElement(node.name, this.ownerDocument);
        if (node.attribs) {
          for (const [k, v] of Object.entries(node.attribs)) {
            el.setAttribute(k, v);
          }
        }
        const textParts = [];
        for (const child of node.children || []) {
          if (child.type === "text") {
            textParts.push(child.data);
          } else {
            const built = build(child);
            if (built) el.appendChild(built);
          }
        }
        if (el.children.length === 0 && textParts.length > 0) {
          el._textContent = textParts.join("");
        }
        return el;
      };
      for (const child of doc.children || []) {
        const built = build(child);
        if (built) this.appendChild(built);
      }
    }
    setAttribute(name, value) {
      const str = String(value);
      this.attributes[name] = str;
      if (name === "class") this._className = str;
      if (name === "id") this.id = str;
      if (name === "type") this.type = str;
      if (name === "title") this.title = str;
    }
    setAttributeNS(_ns, name, value) {
      this.setAttribute(name, value);
    }
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    }
    removeAttribute(name) {
      delete this.attributes[name];
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    append(...children) {
      for (const child of children) this.appendChild(child);
    }
    replaceChildren(...children) {
      this.children = [];
      for (const child of children) this.appendChild(child);
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    focus() {
      this.ownerDocument.activeElement = this;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    click() {
      const handlers = this.listeners.get("click") || [];
      const event = { stopPropagation() {}, preventDefault() {}, target: this, currentTarget: this };
      for (const fn of handlers) fn.call(this, event);
    }
    _matches(selector) {
      const parts = selector.split(",").map((s) => s.trim());
      return parts.some((part) => {
        if (part.startsWith("#")) return this.id === part.slice(1);
        if (part.startsWith(".")) return this.classList.contains(part.slice(1));
        return this.tagName.toLowerCase() === part.toLowerCase();
      });
    }
    querySelectorAll(selector) {
      const results = [];
      const walk = (el) => {
        for (const child of el.children) {
          if (child._matches(selector)) results.push(child);
          walk(child);
        }
      };
      walk(this);
      return results;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  const document = {
    activeElement: null,
    visibilityState: "visible",
    body: null,
    addEventListener() {},
    removeEventListener() {},
    createElement(tag) { return new FakeElement(tag, document); },
    createElementNS(_ns, tag) { return new FakeElement(tag, document); },
    getElementById(id) {
      return document.body ? document.body.querySelector(`#${id}`) : null;
    },
    querySelector(selector) {
      return document.body ? document.body.querySelector(selector) : null;
    },
    querySelectorAll(selector) {
      return document.body ? document.body.querySelectorAll(selector) : [];
    },
  };
  document.body = new FakeElement("body", document);
  return { document, FakeElement };
}

function assertDomAccessibilityInvariants(rootEl, label) {
  const walk = (el, inButton, inAriaHidden) => {
    const tag = el.tagName.toLowerCase();
    const isButton = tag === "button";
    const isHidden = el.getAttribute("aria-hidden") === "true";
    const hasClick = (el.listeners.get("click") || []).length > 0 || typeof el.onclick === "function";

    if (hasClick) {
      assert.notEqual(tag, "div", `${label}: clickable <div> found (.${el.className})`);
      assert.notEqual(tag, "span", `${label}: clickable <span> found (.${el.className})`);
    }
    if (isButton) {
      assert.equal(inButton, false, `${label}: nested <button> found (.${el.className})`);
      assert.equal(inAriaHidden, false, `${label}: interactive <button> inside aria-hidden="true" (.${el.className})`);
      assert.equal(el.type, "button", `${label}: <button> must specify type="button" (.${el.className})`);
    }
    for (const child of el.children) {
      walk(child, inButton || isButton, inAriaHidden || isHidden);
    }
  };
  walk(rootEl, false, false);
}

describe("clickable controls converted to native buttons", () => {
  it("PWA bottom navigation uses native buttons with aria-current and decorative SVGs", () => {
    const { document } = createFakeDom();
    const bodyMatch = pwaHtml.match(/<body>([\s\S]*?)<\/body>/);
    assert.ok(bodyMatch);
    document.body.innerHTML = bodyMatch[1];

    const nav = document.getElementById("bottom-nav");
    assert.ok(nav);
    assert.equal(nav.querySelectorAll("div").length, 0, "bottom-nav should not use div tabs");
    const tabs = nav.querySelectorAll(".nav-tab");
    assert.equal(tabs.length, 2);
    for (const tab of tabs) {
      assert.equal(tab.tagName, "BUTTON");
      assert.equal(tab.getAttribute("type"), "button");
      const svgs = tab.querySelectorAll("svg");
      assert.equal(svgs.length, 1);
      assert.equal(svgs[0].getAttribute("aria-hidden"), "true");
    }
    assert.equal(tabs[0].getAttribute("aria-current"), "page");
    assert.equal(tabs[1].getAttribute("aria-current"), null);
    assertDomAccessibilityInvariants(nav, "PWA bottom-nav");
  });

  it("PWA toast close, session card toggle, focus restoration, and tab switching satisfy WCAG semantics", () => {
    const { document } = createFakeDom();
    const bodyMatch = pwaHtml.match(/<body>([\s\S]*?)<\/body>/);
    document.body.innerHTML = bodyMatch[1];

    const { resolveStrings } = require("../src/network/mobile-pwa-i18n");
    const context = {
      document,
      window: {},
      addEventListener() {},
      removeEventListener() {},
      navigator: {},
      location: { protocol: "http:", host: "127.0.0.1:23333", hostname: "127.0.0.1", port: "23333", search: "", pathname: "/mobile/" },
      history: { replaceState() {} },
      URLSearchParams,
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      fetch: () => Promise.reject(new Error("offline")),
      setTimeout: () => 0,
      clearTimeout() {},
      setInterval: () => 0,
      clearInterval() {},
      requestAnimationFrame: (fn) => fn(),
      Date,
      Math,
      Map,
      Set,
      Promise,
      console,
    };
    context.window = context;
    context.globalThis = context;
    context.__CLAWD_I18N__ = resolveStrings("en");

    // Expose showToast for direct testing inside the IIFE without altering runtime behavior.
    const instrumentedApp = pwaAppSource.replace(
      "window._clawdApp = this;",
      "window._clawdApp = this; window.__testShowToast = showToast;"
    );
    vm.createContext(context);
    vm.runInContext(pwaIconsSource, context);
    vm.runInContext(instrumentedApp, context);
    // Instantiate App via DOMContentLoaded or directly if already created
    assert.ok(context._clawdApp || true);
    if (!context._clawdApp) {
      // Trigger the DOMContentLoaded listener if registered, otherwise App runs on load
      vm.runInContext("if (typeof App === 'function' && !window._clawdApp) new App();", context);
    }

    // Wait: pwa/app.js registers DOMContentLoaded on document? Let's support both.
    const app = context._clawdApp;
    assert.ok(app, "PWA App instance should be created");

    // 1. Tab switching updates aria-current="page"
    const tabs = document.querySelectorAll(".nav-tab");
    tabs[1].click();
    assert.equal(tabs[0].getAttribute("aria-current"), null);
    assert.equal(tabs[1].getAttribute("aria-current"), "page");
    tabs[0].click();
    assert.equal(tabs[0].getAttribute("aria-current"), "page");
    assert.equal(tabs[1].getAttribute("aria-current"), null);

    // 2. Persistent toast uses native button with localized aria-label and decorative glyph
    context.__testShowToast("Reconnecting...", "error", true);
    const toastContainer = document.getElementById("toast-container");
    const closeBtn = toastContainer.querySelector(".toast-close");
    assert.ok(closeBtn);
    assert.equal(closeBtn.tagName, "BUTTON");
    assert.equal(closeBtn.type, "button");
    assert.equal(closeBtn.getAttribute("aria-label"), "Dismiss notification");
    assert.equal(closeBtn.children.length, 1);
    assert.equal(closeBtn.children[0].getAttribute("aria-hidden"), "true");
    assertDomAccessibilityInvariants(toastContainer, "PWA toast");
    closeBtn.click();
    assert.equal(toastContainer.children.length, 0);

    // 3. Session card footer is a native button with aria-expanded + aria-controls and restores focus on toggle
    app.renderer.updateFromSnapshot({
      "local::claude:1": {
        agentId: "claude",
        state: "working",
        title: "Refactor buttons",
        basename: "clawd-on-desk",
        updatedAt: Date.now() - 5000,
        recentEvents: [{ event: "PreToolUse", state: "working", at: Date.now() - 2000 }],
      },
    });
    const sessionList = document.getElementById("session-list");
    const footerBefore = sessionList.querySelector(".card-footer");
    assert.ok(footerBefore);
    assert.equal(footerBefore.tagName, "BUTTON");
    assert.equal(footerBefore.getAttribute("type"), "button");
    assert.equal(footerBefore.getAttribute("aria-expanded"), "false");
    const controlsId = footerBefore.getAttribute("aria-controls");
    assert.ok(controlsId);
    const historyEl = document.getElementById(controlsId);
    assert.ok(historyEl, "aria-controls must reference an existing .event-history element");
    assert.ok(historyEl.classList.contains("event-history"));
    assertDomAccessibilityInvariants(sessionList, "PWA session list (collapsed)");

    // Simulate keyboard focus on the card toggle button before activating it
    footerBefore.focus();
    assert.equal(document.activeElement, footerBefore);
    footerBefore.click();

    const footerAfter = sessionList.querySelector(".card-footer");
    assert.notEqual(footerAfter, footerBefore, "render() rebuilds DOM via innerHTML");
    assert.equal(footerAfter.getAttribute("aria-expanded"), "true");
    assert.equal(document.activeElement, footerAfter, "keyboard focus must be restored to toggled card button");
    assertDomAccessibilityInvariants(sessionList, "PWA session list (expanded)");
  });

  it("Settings System Check sidebar trigger renders as a native button with aria-haspopup=dialog", async () => {
    const { document } = createFakeDom();
    const sidebar = document.createElement("aside");
    document.body.appendChild(sidebar);

    let checksRun = 0;
    const context = {
      document,
      setTimeout: () => 0,
      clearTimeout() {},
      setInterval: () => 0,
      clearInterval() {},
      doctor: {
        runChecks: async () => {
          checksRun += 1;
          return { overall: "pass", checks: [] };
        },
      },
      Promise,
    };
    context.globalThis = context;
    context.window = context;
    vm.createContext(context);
    vm.runInContext(settingsDoctorSource, context);

    const core = {
      helpers: {
        t: (key) => key,
        escapeHtml: (v) => String(v == null ? "" : v),
      },
    };
    context.ClawdSettingsDoctorModal.renderSidebarIndicator(sidebar, core);

    const indicator = sidebar.querySelector(".doctor-indicator");
    assert.ok(indicator);
    assert.equal(indicator.tagName, "BUTTON");
    assert.equal(indicator.type, "button");
    assert.equal(indicator.getAttribute("aria-haspopup"), "dialog");
    const dot = indicator.querySelector(".doctor-indicator-dot");
    assert.equal(dot.getAttribute("aria-hidden"), "true");
    assertDomAccessibilityInvariants(sidebar, "Settings doctor sidebar");
    await Promise.resolve();
    assert.ok(checksRun >= 1);
  });

  it("Session HUD rows use sibling button.row-action without nesting open-folder-button, and folded rows are native buttons", () => {
    const { document } = createFakeDom();
    const hud = document.createElement("div");
    hud.id = "hud";
    hud.className = "hud";
    document.body.appendChild(hud);

    const focused = [];
    const openedFolders = [];
    let openedDashboard = 0;
    const context = {
      document,
      window: {
        sessionHudAPI: {
          onLangChange() {},
          onSessionSnapshot(cb) { context._onSnapshot = cb; },
          getI18n: async () => null,
          focusSession: (id) => focused.push(id),
          openSessionFolder: async (id) => { openedFolders.push(id); return { status: "ok" }; },
          openDashboard: () => { openedDashboard += 1; },
          setPinned() {},
          ackCompletion: async () => {},
        },
      },
      setInterval: () => 0,
      clearInterval() {},
      setTimeout: () => 0,
      clearTimeout() {},
      Date,
      Math,
      Set,
      Map,
      Promise,
      console,
    };
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(path.join(ROOT, "src", "session-focus-unavailable.js"), "utf8"), context);
    vm.runInContext(fs.readFileSync(path.join(ROOT, "src", "session-hud-tagged-fallback.js"), "utf8"), context);
    vm.runInContext(sessionHudRendererSource, context);

    const makeSession = (i, overrides = {}) => ({
      id: `local::claude:${i}`,
      agentId: "claude",
      displayTitle: `Project ${i}`,
      badge: "running",
      state: "working",
      canFocus: true,
      sourceType: "local",
      cwd: "/tmp/project",
      updatedAt: Date.now() - 1000,
      ...overrides,
    });

    context._onSnapshot({
      hudPinned: true,
      hudShowElapsed: true,
      hudShowStateLabels: true,
      sessions: [
        makeSession(1, { canFocus: false, canOpenFolder: true }),
        makeSession(2, { canFocus: true }),
        makeSession(3),
        makeSession(4),
        makeSession(5),
        makeSession(6),
      ],
    });

    const rows = hud.querySelectorAll(".row");
    assert.ok(rows.length >= 2);
    const unfocusableRow = rows[0];
    assert.equal(unfocusableRow.tagName, "DIV");
    assert.equal((unfocusableRow.listeners.get("click") || []).length, 0, ".row container must not have a click handler");
    const rowAction = unfocusableRow.querySelector(".row-action");
    const openFolderBtn = unfocusableRow.querySelector(".open-folder-button");
    assert.ok(rowAction, "session row must have button.row-action");
    assert.equal(rowAction.tagName, "BUTTON");
    assert.equal(rowAction.type, "button");
    assert.ok(openFolderBtn, "unfocusable local session should render open-folder-button");
    assert.equal(rowAction.contains(openFolderBtn), false, ".open-folder-button must NOT be nested inside .row-action");

    const focusableRowAction = rows[1].querySelector(".row-action");
    focusableRowAction.click();
    assert.deepEqual(focused, ["local::claude:2"]);

    const foldedRow = hud.querySelector(".row-folded");
    assert.ok(foldedRow, "overflow sessions should render a folded row");
    assert.equal(foldedRow.tagName, "BUTTON");
    assert.equal(foldedRow.type, "button");
    foldedRow.click();
    assert.equal(openedDashboard, 1);

    assertDomAccessibilityInvariants(hud, "Session HUD");

    // Verify both overlay windows remain non-focusable
    const focusableMatches = sessionHudMainSource.match(/focusable:\s*false/g) || [];
    assert.ok(focusableMatches.length >= 2, "Session HUD and Quota Ring windows must keep focusable: false");
  });

  it("Quota Ring exposes native button coin rows with localized aria-label and no aria-hidden on #cluster", () => {
    const { document } = createFakeDom();
    const bodyMatch = quotaRingHtml.match(/<body>([\s\S]*?)<\/body>/);
    assert.ok(bodyMatch);
    document.body.innerHTML = bodyMatch[1];

    const cluster = document.getElementById("cluster");
    assert.ok(cluster);
    assert.notEqual(cluster.getAttribute("aria-hidden"), "true", "#cluster must not set aria-hidden=true");

    let openedDashboard = 0;
    const context = {
      document,
      window: {
        quotaRingAPI: {
          onLangChange(cb) { context._onLangChange = cb; },
          onSnapshot(cb) { context._onSnapshot = cb; },
          getI18n: async () => null,
          openDashboard: () => { openedDashboard += 1; },
        },
      },
      setInterval: () => 0,
      Date,
      Math,
      Map,
      Set,
      Promise,
    };
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(quotaBalanceSource, context);
    vm.runInContext(quotaRingRendererSource, context);

    const now = Date.now();
    context._onLangChange({
      translations: {
        openDashboard: "Open Dashboard",
        quotaRingBalance: "Balance",
        quotaRingReset: "reset",
        quotaRingRemainingWord: "remaining",
        dashboardQuotaSourceLocal: "Local",
      },
    });
    context._onSnapshot({
      side: "left",
      displayMode: "used",
      quotaAgentIcons: {},
      accountQuota: [{
        host: null,
        claudeQuota: {
          lastSeenAt: now,
          group: {
            claudeFiveHour: { usedPercent: 42, resetAt: now + 3_600_000, windowMinutes: 300, lastSeenAt: now },
          },
        },
      }],
    });

    const coinBtn = cluster.querySelector(".coin-row");
    assert.ok(coinBtn);
    assert.equal(coinBtn.tagName, "BUTTON");
    assert.equal(coinBtn.type, "button");
    const ariaLabel = coinBtn.getAttribute("aria-label") || "";
    assert.match(ariaLabel, /Claude/);
    assert.match(ariaLabel, /42%/);
    assert.match(ariaLabel, /Open Dashboard/);

    const svg = coinBtn.querySelector("svg");
    assert.ok(svg);
    assert.equal(svg.getAttribute("aria-hidden"), "true");

    coinBtn.click();
    assert.equal(openedDashboard, 1);
    assertDomAccessibilityInvariants(cluster, "Quota Ring");
  });

  it("applies native button resets and :focus-visible indicators across affected stylesheets", () => {
    for (const [name, css] of [
      ["pwa/style.css", pwaCss],
      ["src/settings.css", settingsCss],
      ["src/session-hud.html", sessionHudHtml],
      ["src/quota-ring.html", quotaRingHtml],
    ]) {
      assert.match(css, /appearance:\s*none/, `${name} must include appearance: none button reset`);
      assert.match(css, /border:\s*0/, `${name} must include border: 0 button reset`);
      assert.match(css, /background:\s*transparent/, `${name} must include background: transparent button reset`);
      assert.match(css, /font:\s*inherit/, `${name} must include font: inherit button reset`);
      assert.match(css, /text-align:\s*left/, `${name} must include text-align: left button reset`);
      assert.match(css, /:focus-visible/, `${name} must define :focus-visible styles`);
    }
  });
});
