"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SRC_DIR = path.join(__dirname, "..", "src");
const SETTINGS_HTML = fs.readFileSync(path.join(SRC_DIR, "settings.html"), "utf8");
const SETTINGS_CSS = fs.readFileSync(path.join(SRC_DIR, "settings.css"), "utf8");
const SETTINGS_UI_CORE = fs.readFileSync(path.join(SRC_DIR, "settings-ui-core.js"), "utf8");
const SETTINGS_DOCTOR_MODAL = fs.readFileSync(path.join(SRC_DIR, "settings-doctor-modal.js"), "utf8");
const SETTINGS_RENDERER = fs.readFileSync(path.join(SRC_DIR, "settings-renderer.js"), "utf8");
const SETTINGS_ANIM_OVERRIDES_MERGE = fs.readFileSync(path.join(SRC_DIR, "settings-anim-overrides-merge.js"), "utf8");
const BUBBLE_CSS = fs.readFileSync(path.join(SRC_DIR, "bubble.css"), "utf8");
const UPDATE_BUBBLE_HTML = fs.readFileSync(path.join(SRC_DIR, "update-bubble.html"), "utf8");
const PERMISSION_QUEUE_CSS = fs.readFileSync(path.join(SRC_DIR, "permission-queue.css"), "utf8");

// --- WCAG 2.2 Relative Luminance & Contrast Helpers ---
function hexToRgb(hex) {
  const clean = String(hex).replace(/^#/, "");
  const full = clean.length === 3
    ? clean.split("").map((c) => c + c).join("")
    : clean;
  return [
    parseInt(full.slice(0, 2), 16) / 255,
    parseInt(full.slice(2, 4), 16) / 255,
    parseInt(full.slice(4, 6), 16) / 255,
  ];
}

function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((c) => (
    c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  ));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

// --- Minimal DOM Harness for Doctor Modal, Toast, and Bootstrap ---
class MiniClassList {
  constructor(el) { this.el = el; }
  _set(vals) { this.el.className = [...vals].join(" "); }
  _vals() { return new Set(String(this.el.className || "").split(/\s+/).filter(Boolean)); }
  add(...names) { const v = this._vals(); names.forEach((n) => v.add(n)); this._set(v); }
  remove(...names) { const v = this._vals(); names.forEach((n) => v.delete(n)); this._set(v); }
  contains(name) { return this._vals().has(name); }
  toggle(name, force) {
    const v = this._vals();
    const on = force === undefined ? !v.has(name) : !!force;
    if (on) v.add(name); else v.delete(name);
    this._set(v);
    return on;
  }
}

class MiniElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName || "DIV").toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.attributes = {};
    this.eventListeners = {};
    this.className = "";
    this.id = "";
    this.type = "";
    this.disabled = false;
    this.hidden = false;
    this.inert = false;
    this.tabIndex = 0;
    this.parentNode = null;
    this._textContent = "";
    this._innerHTML = "";
    this.style = {};
    this.classList = new MiniClassList(this);
  }

  get parentElement() { return this.parentNode; }

  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument.body) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child, ref) {
    child.parentNode = this;
    const idx = this.children.indexOf(ref);
    if (idx === -1) this.children.push(child);
    else this.children.splice(idx, 0, child);
    return child;
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx !== -1) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === "class") this.className = String(value);
    if (name === "id") this.id = String(value);
    if (name === "type") this.type = String(value);
    if (name === "disabled") this.disabled = true;
    if (name === "inert") this.inert = true;
    if (name === "tabindex") this.tabIndex = Number(value);
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name)
      ? this.attributes[name]
      : null;
  }

  addEventListener(type, cb) {
    if (!this.eventListeners[type]) this.eventListeners[type] = [];
    this.eventListeners[type].push(cb);
  }

  removeEventListener(type, cb) {
    const list = this.eventListeners[type];
    if (!list) return;
    const idx = list.indexOf(cb);
    if (idx !== -1) list.splice(idx, 1);
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  click() {
    const list = this.eventListeners.click || [];
    for (const cb of [...list]) {
      cb({ type: "click", target: this, preventDefault() {}, stopPropagation() {} });
    }
  }

  contains(target) {
    if (target === this) return true;
    return this.children.some((c) => c.contains(target));
  }

  get offsetHeight() { return 24; }

  set textContent(value) {
    this._textContent = value == null ? "" : String(value);
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._innerHTML = "";
  }

  get textContent() {
    return this._textContent + this.children.map((c) => c.textContent).join("");
  }

  set innerHTML(value) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._textContent = "";
    const html = String(value || "");
    this._innerHTML = html;
    const stack = [this];
    const tokenRe = /(<\/?[a-zA-Z][\w-]*(?:[^>"']|"[^"]*"|'[^']*')*>)|([^<]+)/g;
    let m;
    while ((m = tokenRe.exec(html)) !== null) {
      if (m[2]) {
        stack[stack.length - 1]._textContent += m[2];
        continue;
      }
      const tag = m[1];
      if (tag.startsWith("</")) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const openMatch = /^<([a-zA-Z][\w-]*)([\s\S]*?)\/?>$/.exec(tag);
      if (!openMatch) continue;
      const tagName = openMatch[1];
      const attrSrc = openMatch[2] || "";
      const el = new MiniElement(tagName, this.ownerDocument);
      const attrRe = /([:\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let am;
      while ((am = attrRe.exec(attrSrc)) !== null) {
        const attrName = am[1];
        if (attrName === "/") continue;
        const attrVal = am[2] ?? am[3] ?? am[4] ?? "";
        el.setAttribute(attrName, attrVal);
      }
      stack[stack.length - 1].appendChild(el);
      const voidTag = /^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i.test(tagName);
      if (!tag.endsWith("/>") && !voidTag) stack.push(el);
    }
  }

  get innerHTML() { return this._innerHTML; }

  _matchesSimple(sel) {
    const s = sel.trim();
    if (!s) return false;
    if (s.startsWith(".")) return this.classList.contains(s.slice(1));
    if (s.startsWith("#")) return this.id === s.slice(1);
    const attrEq = /^\[([:\w-]+)=["']?([^"'\]]+)["']?\]$/.exec(s);
    if (attrEq) return this.getAttribute(attrEq[1]) === attrEq[2];
    const attrPresence = /^\[([:\w-]+)\]$/.exec(s);
    if (attrPresence) return Object.prototype.hasOwnProperty.call(this.attributes, attrPresence[1]);
    return this.tagName.toLowerCase() === s.toLowerCase();
  }

  querySelectorAll(selector) {
    const groups = String(selector || "").split(",").map((g) => g.trim()).filter(Boolean);
    const out = [];
    const seen = new Set();
    const visit = (node) => {
      for (const child of node.children) {
        for (const group of groups) {
          const parts = group.split(/\s+/).filter(Boolean);
          if (parts.length === 1 && child._matchesSimple(parts[0])) {
            if (!seen.has(child)) { seen.add(child); out.push(child); }
          } else if (parts.length > 1 && child._matchesSimple(parts[parts.length - 1])) {
            let cur = child.parentNode;
            let idx = parts.length - 2;
            while (cur && idx >= 0) {
              if (cur._matchesSimple && cur._matchesSimple(parts[idx])) idx -= 1;
              cur = cur.parentNode;
            }
            if (idx < 0 && !seen.has(child)) { seen.add(child); out.push(child); }
          }
        }
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function createMiniDocument() {
  const listeners = {};
  const doc = {
    activeElement: null,
    body: null,
    createElement(tag) { return new MiniElement(tag, doc); },
    getElementById(id) {
      return doc.body.querySelector(`#${id}`);
    },
    addEventListener(type, cb) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(cb);
    },
    removeEventListener(type, cb) {
      const list = listeners[type];
      if (!list) return;
      const idx = list.indexOf(cb);
      if (idx !== -1) list.splice(idx, 1);
    },
    dispatchKeydown(key, { shiftKey = false } = {}) {
      let prevented = false;
      const ev = {
        type: "keydown",
        key,
        shiftKey,
        preventDefault() { prevented = true; },
      };
      for (const cb of [...(listeners.keydown || [])]) cb(ev);
      return { prevented };
    },
    listenerCount(type) {
      return (listeners[type] || []).length;
    },
  };
  doc.body = new MiniElement("body", doc);
  return doc;
}

describe("Settings Doctor modal accessibility", () => {
  function setupDoctorEnv({ testConnection } = {}) {
    const document = createMiniDocument();
    const sidebar = document.createElement("nav");
    sidebar.id = "sidebar";
    const modalRoot = document.createElement("div");
    modalRoot.id = "modalRoot";
    document.body.appendChild(sidebar);
    document.body.appendChild(modalRoot);

    const timeouts = [];
    const intervals = [];
    let nextTimerId = 1;

    const context = {
      document,
      console,
      navigator: { clipboard: { writeText: async () => {} } },
      setTimeout(fn, ms) {
        const id = nextTimerId++;
        timeouts.push({ id, fn, ms, cleared: false });
        return id;
      },
      clearTimeout(id) {
        const t = timeouts.find((entry) => entry.id === id);
        if (t) t.cleared = true;
      },
      setInterval(fn, ms) {
        const id = nextTimerId++;
        intervals.push({ id, fn, ms, cleared: false });
        return id;
      },
      clearInterval(id) {
        const t = intervals.find((entry) => entry.id === id);
        if (t) t.cleared = true;
      },
      doctor: {
        runChecks: async () => ({
          generatedAt: "2026-12-19T00:00:00.000Z",
          overall: { status: "pass", issueCount: 0 },
          checks: [
            { id: "local-server", level: "pass", status: "pass", detail: "Listening on 127.0.0.1" },
          ],
        }),
        getReport: async () => "Doctor report text",
        testConnection: testConnection || (async () => ({
          status: "http-verified",
          level: "pass",
          detail: "HTTP path verified",
        })),
      },
    };
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(SETTINGS_DOCTOR_MODAL, context);

    const core = {
      helpers: {
        t: (key) => {
          if (key === "doctorConnectionTesting") return "Listening ({seconds}s)";
          return key;
        },
        escapeHtml: (v) => String(v == null ? "" : v),
        attachSettingsDisclosure: () => ({ dispose() {} }),
      },
      ops: { showToast: () => {} },
    };

    return {
      document,
      sidebar,
      modalRoot,
      timeouts,
      intervals,
      core,
      modalApi: context.ClawdSettingsDoctorModal,
    };
  }

  it("renders sidebar Doctor trigger as a native <button type='button'> with focus-visible CSS", () => {
    const { sidebar, core, modalApi } = setupDoctorEnv();
    modalApi.renderSidebarIndicator(sidebar, core);
    const trigger = sidebar.querySelector(".doctor-indicator");
    assert.ok(trigger, "sidebar Doctor indicator should exist");
    assert.strictEqual(trigger.tagName, "BUTTON");
    assert.strictEqual(trigger.type, "button");
    assert.match(SETTINGS_CSS, /\.doctor-indicator:focus-visible\s*\{[\s\S]*outline:\s*2px solid var\(--accent\);/);
  });

  it("sets dialog semantics, traps Tab/Shift+Tab, closes on Escape, and restores focus", async () => {
    const { document, sidebar, modalRoot, core, modalApi } = setupDoctorEnv();
    modalApi.renderSidebarIndicator(sidebar, core);
    const trigger = sidebar.querySelector(".doctor-indicator");
    trigger.focus();
    assert.strictEqual(document.activeElement, trigger);

    await modalApi.open(core);

    const dialog = modalRoot.querySelector(".doctor-modal");
    assert.ok(dialog, "modal should be mounted");
    assert.strictEqual(dialog.getAttribute("role"), "dialog");
    assert.strictEqual(dialog.getAttribute("aria-modal"), "true");
    const labelId = dialog.getAttribute("aria-labelledby");
    assert.ok(labelId, "aria-labelledby must be set");
    const heading = modalRoot.querySelector(`#${labelId}`);
    assert.ok(heading && heading.tagName === "H2", "aria-labelledby must reference the dialog h2 heading");

    const closeBtn = modalRoot.querySelector(".doctor-close");
    const rerunBtn = modalRoot.querySelector('[data-action="rerun"]');
    assert.strictEqual(document.activeElement, closeBtn, "initial focus should move into the dialog");

    // Shift+Tab from first control wraps to last control
    const backWrap = document.dispatchKeydown("Tab", { shiftKey: true });
    assert.strictEqual(backWrap.prevented, true);
    assert.strictEqual(document.activeElement, rerunBtn);

    // Tab from last control wraps to first control
    const fwdWrap = document.dispatchKeydown("Tab");
    assert.strictEqual(fwdWrap.prevented, true);
    assert.strictEqual(document.activeElement, closeBtn);

    // Escape closes the dialog, cleans up listener, and restores focus to trigger
    const esc = document.dispatchKeydown("Escape");
    assert.strictEqual(esc.prevented, true);
    assert.strictEqual(modalRoot.innerHTML, "");
    assert.strictEqual(document.listenerCount("keydown"), 0);
    assert.strictEqual(document.activeElement, trigger);
  });

  it("preserves activeElement across connection test countdown ticks and action notice expiry", async () => {
    let resolveTest;
    const testPromise = new Promise((resolve) => { resolveTest = resolve; });
    const { document, sidebar, modalRoot, timeouts, intervals, core, modalApi } = setupDoctorEnv({
      testConnection: () => testPromise,
    });

    modalApi.renderSidebarIndicator(sidebar, core);
    await modalApi.open(core);

    const copyBtn = modalRoot.querySelector('[data-action="copy"]');
    const testBtn = modalRoot.querySelector('[data-action="test-connection"]');
    assert.ok(copyBtn && testBtn);

    // Trigger copy action notice and keep focus on copyBtn
    copyBtn.focus();
    copyBtn.click();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(document.activeElement, copyBtn, "focus must stay on Copy button when notice appears");
    const noticeNode = modalRoot.querySelector(".doctor-action-notice");
    assert.ok(noticeNode, "action notice should render");
    assert.strictEqual(noticeNode.getAttribute("role"), "status");

    // Expire the 3200ms action notice timer
    const noticeTimer = timeouts.find((t) => t.ms === 3200 && !t.cleared);
    assert.ok(noticeTimer, "3200ms action notice timer should be scheduled");
    noticeTimer.fn();
    assert.strictEqual(document.activeElement, copyBtn, "focus must survive action notice expiry");
    assert.strictEqual(modalRoot.querySelector(".doctor-action-notice"), null);

    // Start connection test while keeping focus on Copy button
    testBtn.click();
    copyBtn.focus();
    const srStatus = modalRoot.querySelector(".doctor-connection-sr-status");
    assert.ok(srStatus && srStatus.getAttribute("role") === "status");
    assert.strictEqual(srStatus.textContent, "Listening (10s)");

    // Tick the 1000ms countdown twice
    const tickInterval = intervals.find((t) => t.ms === 1000 && !t.cleared);
    assert.ok(tickInterval, "1000ms countdown interval should be active");
    tickInterval.fn();
    assert.strictEqual(document.activeElement, copyBtn, "focus must survive countdown tick 1");
    assert.strictEqual(modalRoot.querySelector(".doctor-connection-panel .doctor-check-status").textContent, "Listening (9s)");
    // SR status must NOT spam per-second ticks
    assert.strictEqual(srStatus.textContent, "Listening (10s)");

    tickInterval.fn();
    assert.strictEqual(document.activeElement, copyBtn, "focus must survive countdown tick 2");
    assert.strictEqual(modalRoot.querySelector(".doctor-connection-panel .doctor-check-status").textContent, "Listening (8s)");

    // Complete connection test
    resolveTest({ status: "http-verified", level: "pass", detail: "HTTP path verified" });
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(document.activeElement, copyBtn, "focus must survive connection test completion");
    assert.strictEqual(testBtn.disabled, false);
    assert.strictEqual(srStatus.textContent, "doctorConnectionHttpVerified");
  });
});

describe("Settings toast live region and bootstrap error recovery", () => {
  it("configures #toastStack as a polite live region and sets status/alert roles in showToast()", () => {
    assert.match(SETTINGS_HTML, /<div class="toast-stack" id="toastStack" aria-live="polite" aria-atomic="false"><\/div>/);

    const document = createMiniDocument();
    const toastStack = document.createElement("div");
    toastStack.id = "toastStack";
    document.body.appendChild(toastStack);

    const context = {
      console,
      navigator: { platform: "Linux" },
      localStorage: { getItem: () => null, setItem: () => {} },
      document,
      setTimeout: () => 1,
      clearTimeout: () => {},
      requestAnimationFrame: (cb) => { cb(); return 1; },
      settingsAPI: {},
      ClawdSettingsSizeSlider: {
        SIZE_UI_MIN: 1, SIZE_UI_MAX: 100, SIZE_TICK_VALUES: [25, 50, 75, 100],
        SIZE_SLIDER_THUMB_DIAMETER: 18, prefsSizeToUi: (v) => v, clampSizeUi: (v) => v,
        sizeUiToPct: (v) => v, getSizeSliderAnchorPx: () => 0, createSizeSliderController: () => ({}),
      },
      ClawdSettingsI18n: { STRINGS: { en: {} }, CONTRIBUTORS: [], MAINTAINERS: [] },
    };
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(SETTINGS_ANIM_OVERRIDES_MERGE, context);
    vm.runInContext(SETTINGS_UI_CORE, context);

    context.ClawdSettingsCore.ops.showToast("Saved");
    context.ClawdSettingsCore.ops.showToast("Failed", { error: true });

    const toasts = toastStack.querySelectorAll(".toast");
    assert.strictEqual(toasts.length, 2);
    assert.strictEqual(toasts[0].getAttribute("role"), "status");
    assert.strictEqual(toasts[1].getAttribute("role"), "alert");
  });

  it("renders a role='alert' error banner with working Retry button when getSnapshot() rejects", async () => {
    const document = createMiniDocument();
    const sidebar = document.createElement("nav");
    sidebar.id = "sidebar";
    const content = document.createElement("main");
    content.id = "content";
    document.body.appendChild(sidebar);
    document.body.appendChild(content);

    let snapshotCalls = 0;
    let bootstrapApplied = null;
    const noopTab = { init() {} };
    const context = {
      console: { warn() {}, error() {}, log() {} },
      document,
      ClawdSettingsCore: {
        state: { activeTab: "general", snapshot: null },
        runtime: { about: {} },
        tabs: {},
        helpers: {
          t: (k) => (k === "themeOfficialRetry" ? "Retry" : k),
          escapeHtml: (v) => String(v),
          buildTabs: () => ({ element: document.createElement("div"), panels: new Map(), setValue() {}, dispose() {} }),
        },
        ops: {
          installRenderHooks() {},
          restoreNavigationState() {},
          clearMountedControls() {},
          applyBootstrap(snapshot) { bootstrapApplied = snapshot; },
          applyAgentMetadata() {},
        },
      },
      ClawdSettingsTabGeneral: noopTab,
      ClawdSettingsTabPet: noopTab,
      ClawdSettingsTabNotifications: noopTab,
      ClawdSettingsTabSessions: noopTab,
      ClawdSettingsTabPermissions: noopTab,
      ClawdSettingsTabAgents: noopTab,
      ClawdSettingsTabTheme: noopTab,
      ClawdSettingsTabAnimMap: noopTab,
      ClawdSettingsTabAnimOverrides: noopTab,
      ClawdSettingsTabShortcuts: noopTab,
      ClawdSettingsTabAbout: noopTab,
      settingsAPI: {
        getSnapshot: () => {
          snapshotCalls += 1;
          if (snapshotCalls === 1) return Promise.reject(new Error("IPC snapshot timeout"));
          return Promise.resolve({ lang: "en", ok: true });
        },
      },
    };
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(SETTINGS_RENDERER, context);

    await new Promise((r) => setImmediate(r));
    const alertBanner = content.querySelector('[role="alert"]');
    assert.ok(alertBanner, "error banner with role='alert' must be rendered in #content");
    assert.ok(alertBanner.textContent.includes("IPC snapshot timeout"));

    const retryBtn = alertBanner.querySelector("button");
    assert.ok(retryBtn, "Retry button must be present inside error banner");
    assert.strictEqual(retryBtn.type, "button");
    assert.strictEqual(retryBtn.textContent, "Retry");

    retryBtn.click();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(snapshotCalls, 2);
    assert.deepStrictEqual(bootstrapApplied, { lang: "en", ok: true });
  });
});

describe("Floating bubble focus indicators, motion tokens, and WCAG 2.2 AA contrast", () => {
  it("fixes --ease-spring and respects prefers-reduced-motion in bubble.css", () => {
    assert.match(BUBBLE_CSS, /--ease-spring:\s*cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\);/);
    assert.doesNotMatch(BUBBLE_CSS, /--ease-spring:\s*var\(--ease-spring\)/);
    assert.match(BUBBLE_CSS, /@media \(prefers-reduced-motion:\s*reduce\)/);
  });

  it("keeps update-bubble.html self-contained with inline-only CSP", () => {
    assert.match(UPDATE_BUBBLE_HTML, /style-src 'unsafe-inline'; script-src 'unsafe-inline'/);
    assert.doesNotMatch(UPDATE_BUBBLE_HTML, /<link[^>]+rel="stylesheet"/);
  });

  it("defines visible :focus-visible outlines on all interactive bubble and queue controls", () => {
    for (const selector of [
      ".btn:focus-visible",
      ".btn-suggestion:focus-visible",
      ".btn-expand:focus-visible",
      ".question-summary:focus-visible",
      ".collapse-button:focus-visible",
      ".option-item-textarea:focus-visible",
      ".plan-feedback-textarea:focus-visible",
    ]) {
      assert.ok(BUBBLE_CSS.includes(selector), `bubble.css missing ${selector}`);
    }
    assert.ok(UPDATE_BUBBLE_HTML.includes(".btn:focus-visible"), "update-bubble.html missing .btn:focus-visible");
    for (const selector of [
      ".queue-launcher:focus-visible",
      ".queue-close:focus-visible",
      ".queue-row:focus-visible",
    ]) {
      assert.ok(PERMISSION_QUEUE_CSS.includes(selector), `permission-queue.css missing ${selector}`);
    }
  });

  it("meets WCAG 2.2 AA (>= 4.5:1) contrast on all five updated color pairs and >= 3:1 on focus rings", () => {
    // Verify the exact tokens are present in the stylesheets
    assert.match(BUBBLE_CSS, /\.tool-pill\[data-tool="Bash"\]\s*\{\s*background:\s*#b84f2f;/);
    assert.match(BUBBLE_CSS, /\.tool-pill\[data-tool="Shell"\]\s*\{\s*background:\s*#b84f2f;/);
    assert.match(BUBBLE_CSS, /\.btn-allow\s*\{[\s\S]*background:\s*#b84f2f;/);
    assert.match(BUBBLE_CSS, /\.btn-allow:hover:not\(:disabled\)\s*\{[\s\S]*background:\s*#a34224;/);
    assert.match(BUBBLE_CSS, /\.tool-pill\[data-tool="Glob"\]\s*\{\s*background:\s*#2f7482;/);
    assert.match(BUBBLE_CSS, /\.tool-pill\[data-tool="Grep"\]\s*\{\s*background:\s*#2f7482;/);
    assert.match(BUBBLE_CSS, /\.tool-pill\[data-tool="Read"\]\s*\{\s*background:\s*#2e7548;/);
    assert.match(BUBBLE_CSS, /\.tool-pill\[data-tool="Edit"\]\s*\{\s*background:\s*#3162b5;/);

    assert.match(UPDATE_BUBBLE_HTML, /\.pill\[data-mode="checking"\]\s*\{\s*background:\s*#2f7482;/);
    assert.match(UPDATE_BUBBLE_HTML, /\.pill\[data-mode="available"\]\s*\{\s*background:\s*#3162b5;/);
    assert.match(UPDATE_BUBBLE_HTML, /\.pill\[data-mode="downloading"\]\s*\{\s*background:\s*#b84f2f;/);
    assert.match(UPDATE_BUBBLE_HTML, /\.pill\[data-mode="ready"\]\s*\{\s*background:\s*#2e7548;/);
    assert.match(UPDATE_BUBBLE_HTML, /\.btn-primary\s*\{[\s\S]*background:\s*#b84f2f;/);

    assert.match(PERMISSION_QUEUE_CSS, /--accent:\s*#b8451f;/);

    const textPairs = [
      ["Allow/Primary/Bash/Shell/Downloading", "#ffffff", "#b84f2f"],
      ["Allow/Primary hover", "#ffffff", "#a34224"],
      ["Glob/Grep/Checking", "#ffffff", "#2f7482"],
      ["Read/Ready", "#ffffff", "#2e7548"],
      ["Edit/Available", "#ffffff", "#3162b5"],
      ["Queue light accent on row-bg", "#b8451f", "#f4f4f5"],
      ["Queue light accent on row-hover", "#b8451f", "#ececef"],
    ];
    for (const [label, fg, bg] of textPairs) {
      const ratio = contrastRatio(fg, bg);
      assert.ok(ratio >= 4.5, `${label} (${fg} on ${bg}) contrast ${ratio.toFixed(2)}:1 is below 4.5:1`);
    }

    const focusPairs = [
      ["Light focus ring on white card", "#b84f2f", "#ffffff"],
      ["Light focus ring on cmd-bg", "#b84f2f", "#f4f4f5"],
      ["Queue light focus ring on row-bg", "#b8451f", "#f4f4f5"],
      ["Dark focus ring on dark card", "#f18a65", "#18181b"],
      ["Dark focus ring on dark row-hover", "#f18a65", "#242428"],
    ];
    for (const [label, ring, surface] of focusPairs) {
      const ratio = contrastRatio(ring, surface);
      assert.ok(ratio >= 3.0, `${label} (${ring} on ${surface}) contrast ${ratio.toFixed(2)}:1 is below 3.0:1`);
    }
  });
});
