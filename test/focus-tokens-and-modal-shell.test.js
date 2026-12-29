"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const SRC = path.join(ROOT, "src");
const PWA = path.join(ROOT, "pwa");

const FOCUS_TOKENS_CSS = path.join(SRC, "focus-tokens.css");
const SETTINGS_HTML = path.join(SRC, "settings.html");
const BUBBLE_HTML = path.join(SRC, "bubble.html");
const DASHBOARD_HTML = path.join(SRC, "dashboard.html");
const TUTORIAL_HTML = path.join(SRC, "tutorial.html");
const UPDATE_BUBBLE_HTML = path.join(SRC, "update-bubble.html");
const BUBBLE_CSS = path.join(SRC, "bubble.css");
const SETTINGS_CSS = path.join(SRC, "settings.css");
const LANGUAGE_PICKER_CSS = path.join(SRC, "language-picker.css");
const PWA_STYLE_CSS = path.join(PWA, "style.css");
const SETTINGS_I18N = path.join(SRC, "settings-i18n.js");
const SETTINGS_SIZE_SLIDER = path.join(SRC, "settings-size-slider.js");
const { getSettingsUiCoreScriptPaths } = require("./helpers/settings-ui-core-scripts");
const SETTINGS_UI_CORE_SCRIPTS = getSettingsUiCoreScriptPaths(SRC);
const SETTINGS_DOCTOR_MODAL = path.join(SRC, "settings-doctor-modal.js");
const SETTINGS_ANIM_OVERRIDES_MERGE = path.join(SRC, "settings-anim-overrides-merge.js");
const SETTINGS_TAB_ANIM_OVERRIDES = path.join(SRC, "settings-tab-anim-overrides.js");

// ── Lightweight DOM harness with HTML parsing for real innerHTML updates ────

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

function decodeEntities(text) {
  return String(text || "")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseAttributes(raw) {
  const attrs = new Map();
  const re = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const match of raw.matchAll(re)) {
    const name = match[1].toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? "";
    attrs.set(name, decodeEntities(val));
  }
  return attrs;
}

class MiniClassList {
  constructor(el) {
    this.el = el;
  }
  _set() {
    return new Set(
      String(this.el._className || "")
        .split(/\s+/)
        .filter(Boolean)
    );
  }
  _write(set) {
    this.el._className = Array.from(set).join(" ");
  }
  add(...names) {
    const set = this._set();
    for (const name of names) if (name) set.add(name);
    this._write(set);
  }
  remove(...names) {
    const set = this._set();
    for (const name of names) set.delete(name);
    this._write(set);
  }
  toggle(name, force) {
    const set = this._set();
    const shouldAdd = force !== undefined ? !!force : !set.has(name);
    if (shouldAdd) set.add(name);
    else set.delete(name);
    this._write(set);
    return shouldAdd;
  }
  contains(name) {
    return this._set().has(name);
  }
}

class MiniElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName || "DIV").toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = {
      setProperty(k, v) {
        this[k] = v;
      },
    };
    this.dataset = {};
    this.scrollTop = 0;
    this._className = "";
    this.classList = new MiniClassList(this);
    this._textContent = "";
    this.disabled = false;
    this.hidden = false;
    this.inert = false;
    this.id = "";
    this.type = "";
    this.checked = false;
  }

  get parentElement() {
    return this.parentNode;
  }

  get isConnected() {
    let node = this;
    while (node) {
      if (node === this.ownerDocument.body) return true;
      node = node.parentNode;
    }
    return false;
  }

  get className() {
    return this._className;
  }

  set className(value) {
    this._className = String(value || "");
    this.attributes.set("class", this._className);
  }

  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((child) => child.textContent).join("");
  }

  set textContent(value) {
    this.children = [];
    this._textContent = String(value == null ? "" : value);
  }

  get innerHTML() {
    return this._innerHTML || "";
  }

  set innerHTML(html) {
    this._innerHTML = String(html || "");
    this.children = [];
    this._textContent = "";
    if (!this._innerHTML) return;
    parseHtmlInto(this._innerHTML, this, this.ownerDocument);
  }

  setAttribute(name, value) {
    const key = String(name).toLowerCase();
    const str = String(value == null ? "" : value);
    this.attributes.set(key, str);
    if (key === "id") this.id = str;
    if (key === "class") this._className = str;
    if (key === "disabled") this.disabled = true;
    if (key === "hidden") this.hidden = true;
    if (key === "inert") this.inert = true;
    if (key === "type") this.type = str;
  }

  getAttribute(name) {
    const key = String(name).toLowerCase();
    if (key === "id" && this.id) return this.id;
    if (key === "class") return this._className;
    return this.attributes.has(key) ? this.attributes.get(key) : null;
  }

  hasAttribute(name) {
    const key = String(name).toLowerCase();
    if (key === "disabled" && this.disabled) return true;
    if (key === "hidden" && this.hidden) return true;
    if (key === "inert" && this.inert) return true;
    return this.attributes.has(key);
  }

  removeAttribute(name) {
    const key = String(name).toLowerCase();
    this.attributes.delete(key);
    if (key === "id") this.id = "";
    if (key === "disabled") this.disabled = false;
    if (key === "hidden") this.hidden = false;
    if (key === "inert") this.inert = false;
  }

  appendChild(child) {
    if (child.parentNode) {
      const idx = child.parentNode.children.indexOf(child);
      if (idx >= 0) child.parentNode.children.splice(idx, 1);
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  contains(other) {
    let node = other;
    while (node) {
      if (node === this) return true;
      node = node.parentNode;
    }
    return false;
  }

  focus() {
    if (!this.isConnected) return;
    let node = this;
    while (node) {
      if (node.inert || node.hidden) return;
      node = node.parentNode;
    }
    if (this.disabled) return;
    this.ownerDocument.activeElement = this;
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  removeEventListener(type, listener) {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(listener);
    if (idx >= 0) list.splice(idx, 1);
  }

  dispatchEvent(ev) {
    const event = {
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.propagationStopped = true;
      },
      ...ev,
    };
    const list = this.listeners.get(event.type) || [];
    for (const listener of [...list]) listener(event);
    return !event.defaultPrevented;
  }

  click() {
    if (this.disabled) return;
    this.dispatchEvent({ type: "click", target: this });
  }

  matchesSingle(selector) {
    const sel = selector.trim();
    if (!sel) return false;
    if (sel === '[tabindex]:not([tabindex="-1"])') {
      const val = this.getAttribute("tabindex");
      return val !== null && val !== "-1";
    }
    let rest = sel;
    // Tag prefix
    const tagMatch = rest.match(/^[a-zA-Z0-9]+/);
    if (tagMatch) {
      if (this.tagName !== tagMatch[0].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    // Attribute / class / id tokens
    const tokenRe = /(\.[a-zA-Z0-9_-]+|#[a-zA-Z0-9_-]+|\[[^[\]]+\])/g;
    for (const match of rest.matchAll(tokenRe)) {
      const token = match[1];
      if (token.startsWith(".")) {
        if (!this.classList.contains(token.slice(1))) return false;
      } else if (token.startsWith("#")) {
        if (this.id !== token.slice(1)) return false;
      } else if (token.startsWith("[")) {
        const inner = token.slice(1, -1);
        const eqIdx = inner.indexOf("=");
        if (eqIdx === -1) {
          if (!this.hasAttribute(inner)) return false;
        } else {
          const attrName = inner.slice(0, eqIdx).trim();
          const expected = inner
            .slice(eqIdx + 1)
            .trim()
            .replace(/^["']|["']$/g, "");
          if (this.getAttribute(attrName) !== expected) return false;
        }
      }
    }
    return true;
  }

  matches(selectorList) {
    return selectorList.split(",").some((part) => this.matchesSingle(part));
  }

  querySelectorAll(selector) {
    const results = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matches(selector)) results.push(child);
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

function parseHtmlInto(html, parent, doc) {
  const stack = [parent];
  const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>|([^<]+)/g;
  for (const match of html.matchAll(tokenRe)) {
    const current = stack[stack.length - 1];
    if (match[4] !== undefined) {
      current._textContent += decodeEntities(match[4]);
      continue;
    }
    const isClose = match[1] === "/";
    const tag = match[2].toLowerCase();
    const rawAttrs = match[3] || "";
    const selfClosing = rawAttrs.trim().endsWith("/") || VOID_TAGS.has(tag);
    if (isClose) {
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i].tagName === tag.toUpperCase()) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const el = new MiniElement(tag, doc);
    const attrs = parseAttributes(rawAttrs.replace(/\/\s*$/, ""));
    for (const [key, val] of attrs.entries()) {
      el.setAttribute(key, val);
    }
    current.appendChild(el);
    if (!selfClosing) stack.push(el);
  }
}

function createMiniDocument() {
  const doc = {
    body: null,
    activeElement: null,
    listeners: new Map(),
    createElement(tag) {
      return new MiniElement(tag, doc);
    },
    createElementNS(_ns, tag) {
      return new MiniElement(tag, doc);
    },
    getElementById(id) {
      return doc.body.querySelector(`#${id}`);
    },
    querySelector(sel) {
      return doc.body.querySelector(sel);
    },
    querySelectorAll(sel) {
      return doc.body.querySelectorAll(sel);
    },
    addEventListener(type, listener) {
      if (!doc.listeners.has(type)) doc.listeners.set(type, []);
      doc.listeners.get(type).push(listener);
    },
    removeEventListener(type, listener) {
      const list = doc.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(listener);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchKeyDown(key, extra = {}) {
      const event = {
        type: "keydown",
        key,
        shiftKey: false,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this.propagationStopped = true;
        },
        ...extra,
      };
      const list = doc.listeners.get("keydown") || [];
      for (const listener of [...list]) listener(event);
      return event;
    },
  };
  doc.body = new MiniElement("body", doc);
  const app = doc.createElement("div");
  app.className = "app";
  const modalRoot = doc.createElement("div");
  modalRoot.id = "modalRoot";
  doc.body.appendChild(app);
  doc.body.appendChild(modalRoot);
  return { document: doc, app, modalRoot };
}

function loadSettingsCoreAndDoctor({ doctorApi = {}, commandImpl = null } = {}) {
  const { document, app, modalRoot } = createMiniDocument();
  const intervals = new Map();
  let nextTimerId = 1;
  const context = {
    console,
    document,
    navigator: { platform: "Linux x86_64", clipboard: { writeText: async () => {} } },
    setTimeout: () => nextTimerId++,
    clearTimeout: () => {},
    setInterval: (fn, ms) => {
      const id = nextTimerId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: (id) => {
      intervals.delete(id);
    },
    matchMedia: () => ({ matches: false }),
    doctor: doctorApi,
    settingsAPI: {
      command: commandImpl || (async () => ({ status: "ok", message: "Fixed" })),
    },
  };
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  for (const file of [
    SETTINGS_I18N,
    SETTINGS_SIZE_SLIDER,
    ...SETTINGS_UI_CORE_SCRIPTS,
    SETTINGS_DOCTOR_MODAL,
  ]) {
    vm.runInContext(fs.readFileSync(file, "utf8"), context);
  }
  const core = context.ClawdSettingsCore;
  core.state.snapshot = { prefs: { lang: "en" }, runtime: {} };
  return {
    context,
    document,
    app,
    modalRoot,
    core,
    doctorModal: context.ClawdSettingsDoctorModal,
    tickIntervals() {
      for (const entry of [...intervals.values()]) entry.fn();
    },
    activeIntervalCount() {
      return intervals.size;
    },
  };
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

// ── 1. Shared focus tokens & surface stylesheet contracts ───────────────────

describe("shared focus tokens and :focus-visible contracts", () => {
  it("defines light, dark, and forced-colors tokens in src/focus-tokens.css", () => {
    const css = fs.readFileSync(FOCUS_TOKENS_CSS, "utf8");
    assert.match(css, /--control-border:\s*#76767e;/);
    assert.match(css, /--control-border-hover:\s*#52525b;/);
    assert.match(css, /--control-border-accent:\s*#ad4321;/);
    assert.match(css, /--control-border-danger:\s*#b91c1c;/);
    assert.match(css, /--control-track:\s*#76767e;/);
    assert.match(css, /--focus-ring-color:\s*#c2410c;/);
    assert.match(css, /--focus-ring-inner:\s*#ffffff;/);
    assert.match(css, /--focus-ring-width:\s*2px;/);
    assert.match(css, /--focus-ring-offset:\s*2px;/);
    assert.match(
      css,
      /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{[\s\S]*--control-border:\s*#7e7e88;[\s\S]*--control-border-hover:\s*#a1a1aa;[\s\S]*--control-border-accent:\s*#d97757;[\s\S]*--control-border-danger:\s*#f87171;[\s\S]*--control-track:\s*#7e7e88;[\s\S]*--focus-ring-color:\s*#f08c69;[\s\S]*--focus-ring-inner:\s*#18181b;/
    );
    assert.match(
      css,
      /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*--control-border:\s*ButtonBorder;[\s\S]*--control-border-hover:\s*Highlight;[\s\S]*--control-border-accent:\s*Highlight;[\s\S]*--control-border-danger:\s*Highlight;[\s\S]*--control-track:\s*ButtonBorder;[\s\S]*--focus-ring-color:\s*Highlight;[\s\S]*--focus-ring-inner:\s*Canvas;/
    );
  });

  it("links focus-tokens.css from settings.html, bubble.html, dashboard.html, and tutorial.html", () => {
    for (const file of [SETTINGS_HTML, BUBBLE_HTML, DASHBOARD_HTML, TUTORIAL_HTML]) {
      const html = fs.readFileSync(file, "utf8");
      assert.ok(
        html.includes('<link rel="stylesheet" href="focus-tokens.css">'),
        `${path.basename(file)} must link focus-tokens.css`
      );
    }
  });

  it("removes uncompensated outline: none and applies shared :focus-visible ring across all 5 surfaces", () => {
    const bubbleCss = fs.readFileSync(BUBBLE_CSS, "utf8");
    const pwaCss = fs.readFileSync(PWA_STYLE_CSS, "utf8");
    const updateBubbleHtml = fs.readFileSync(UPDATE_BUBBLE_HTML, "utf8");
    const dashboardHtml = fs.readFileSync(DASHBOARD_HTML, "utf8");
    const settingsCss = fs.readFileSync(SETTINGS_CSS, "utf8");

    // Zero outline: none in bubble.css, pwa/style.css, update-bubble.html, dashboard.html
    assert.doesNotMatch(bubbleCss, /outline\s*:\s*none\b/);
    assert.doesNotMatch(pwaCss, /outline\s*:\s*none\b/);
    assert.doesNotMatch(updateBubbleHtml, /outline\s*:\s*none\b/);
    assert.doesNotMatch(dashboardHtml, /outline\s*:\s*none\b/);

    // Target selectors in bubble.css have :focus-visible using shared tokens
    for (const sel of [
      ".question-summary:focus-visible",
      ".option-item-textarea:focus-visible",
      ".btn:focus-visible",
      ".btn-suggestion:focus-visible",
      ".plan-feedback-textarea:focus-visible",
    ]) {
      assert.ok(bubbleCss.includes(sel), `src/bubble.css missing ${sel}`);
    }
    assert.match(
      bubbleCss,
      /outline:\s*var\(--focus-ring-width\)\s+solid\s+var\(--focus-ring-color\);/
    );
    assert.match(
      bubbleCss,
      /box-shadow:\s*0 0 0 var\(--focus-ring-offset\) var\(--focus-ring-inner\);/
    );

    // pwa/style.css mirrors dark tokens + forced-colors and styles .input-group input:focus-visible
    assert.match(pwaCss, /--focus-ring-color:\s*#f08c69;/);
    assert.match(pwaCss, /--focus-ring-inner:\s*#18181b;/);
    assert.match(
      pwaCss,
      /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*--focus-ring-color:\s*Highlight;/
    );
    assert.ok(pwaCss.includes(".input-group input:focus-visible"));

    // update-bubble.html keeps inline CSP (plus 'self' for a11y-base.css), aligns tokens, and styles .btn:focus-visible
    assert.match(updateBubbleHtml, /style-src (?:'self' )?'unsafe-inline'/);
    assert.match(updateBubbleHtml, /--focus-ring-color:\s*#c2410c;/);
    assert.match(updateBubbleHtml, /--focus-ring-color:\s*#f08c69;/);
    assert.match(
      updateBubbleHtml,
      /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*--focus-ring-color:\s*Highlight;/
    );
    assert.ok(updateBubbleHtml.includes(".btn:focus-visible"));

    // dashboard.html styles .session-title-input:focus-visible
    assert.ok(dashboardHtml.includes(".session-title-input:focus-visible"));

    // settings.css gives .theme-detail-back:focus-visible the shared ring (no outline: none)
    assert.match(
      settingsCss,
      /\.theme-detail-back:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring-width\)\s+solid\s+var\(--focus-ring-color\);[^}]*box-shadow:\s*0 0 0 var\(--focus-ring-offset\) var\(--focus-ring-inner\);/
    );
    assert.doesNotMatch(settingsCss, /\.theme-detail-back:focus-visible\s*\{[^}]*outline:\s*none/);
  });
});

// ── 1b. Non-text contrast token parity & WCAG 2.2 luminance ratio tests ─────

function parseCssCustomProps(block) {
  const props = new Map();
  const re = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  for (const match of block.matchAll(re)) {
    props.set(match[1], match[2].trim());
  }
  return props;
}

function extractRootTokenScopes(source) {
  const darkMatch = source.match(
    /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([\s\S]*?)\}\s*\}/
  );
  const forcedMatch = source.match(
    /@media\s*\(forced-colors:\s*active\)\s*\{\s*:root\s*\{([\s\S]*?)\}\s*\}/
  );
  const stripped = source
    .replace(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{[\s\S]*?\}\s*\}/g, "")
    .replace(/@media\s*\(forced-colors:\s*active\)\s*\{\s*:root\s*\{[\s\S]*?\}\s*\}/g, "");
  const baseMatch = stripped.match(/:root\s*\{([\s\S]*?)\}/);
  return {
    base: parseCssCustomProps(baseMatch ? baseMatch[1] : ""),
    dark: parseCssCustomProps(darkMatch ? darkMatch[1] : ""),
    forced: parseCssCustomProps(forcedMatch ? forcedMatch[1] : ""),
  };
}

function hexToRgb(hex) {
  const clean = String(hex || "")
    .trim()
    .replace(/^#/, "");
  assert.match(clean, /^[0-9a-f]{6}$/i, `Expected 6-digit hex color, got: ${hex}`);
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA, hexB) {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("non-text contrast tokens, mirror parity, and WCAG 2.2 luminance ratios", () => {
  it("keeps src/update-bubble.html and pwa/style.css mirrors in exact parity with src/focus-tokens.css", () => {
    const canonical = extractRootTokenScopes(fs.readFileSync(FOCUS_TOKENS_CSS, "utf8"));
    const updateBubble = extractRootTokenScopes(fs.readFileSync(UPDATE_BUBBLE_HTML, "utf8"));
    const pwa = extractRootTokenScopes(fs.readFileSync(PWA_STYLE_CSS, "utf8"));

    const allBaseTokens = [
      "--control-border",
      "--control-track",
      "--focus-ring-color",
      "--focus-ring-inner",
      "--focus-ring-width",
      "--focus-ring-offset",
    ];
    const themedTokens = [
      "--control-border",
      "--control-track",
      "--focus-ring-color",
      "--focus-ring-inner",
    ];

    for (const token of allBaseTokens) {
      assert.strictEqual(
        updateBubble.base.get(token),
        canonical.base.get(token),
        `update-bubble.html light ${token} must mirror focus-tokens.css`
      );
    }
    for (const token of themedTokens) {
      assert.strictEqual(
        updateBubble.dark.get(token),
        canonical.dark.get(token),
        `update-bubble.html dark ${token} must mirror focus-tokens.css`
      );
      assert.strictEqual(
        updateBubble.forced.get(token),
        canonical.forced.get(token),
        `update-bubble.html forced-colors ${token} must mirror focus-tokens.css`
      );
      assert.strictEqual(
        pwa.base.get(token),
        canonical.dark.get(token),
        `pwa/style.css dark ${token} must mirror focus-tokens.css dark`
      );
      assert.strictEqual(
        pwa.forced.get(token),
        canonical.forced.get(token),
        `pwa/style.css forced-colors ${token} must mirror focus-tokens.css forced-colors`
      );
    }
    for (const token of ["--focus-ring-width", "--focus-ring-offset"]) {
      assert.strictEqual(
        pwa.base.get(token),
        canonical.base.get(token),
        `pwa/style.css ${token} must mirror focus-tokens.css`
      );
    }
  });

  it("achieves >= 3.0:1 WCAG 2.2 contrast for --control-border*, --control-track, and --focus-ring-color against all surfaces and switch knobs", () => {
    const tokens = extractRootTokenScopes(fs.readFileSync(FOCUS_TOKENS_CSS, "utf8"));
    const settings = extractRootTokenScopes(fs.readFileSync(SETTINGS_CSS, "utf8"));
    const tutorial = extractRootTokenScopes(fs.readFileSync(TUTORIAL_HTML, "utf8"));
    const dashboard = extractRootTokenScopes(fs.readFileSync(DASHBOARD_HTML, "utf8"));
    const bubble = extractRootTokenScopes(fs.readFileSync(BUBBLE_CSS, "utf8"));
    const updateBubble = extractRootTokenScopes(fs.readFileSync(UPDATE_BUBBLE_HTML, "utf8"));
    const pwa = extractRootTokenScopes(fs.readFileSync(PWA_STYLE_CSS, "utf8"));

    const lightSurfaces = [
      ["settings --panel-bg", settings.base.get("--panel-bg")],
      ["settings --bg", settings.base.get("--bg")],
      ["tutorial --surface", tutorial.base.get("--surface")],
      ["tutorial --surface-alt", tutorial.base.get("--surface-alt")],
      ["tutorial --bg", tutorial.base.get("--bg")],
      ["dashboard --surface", dashboard.base.get("--surface")],
      ["dashboard --surface-alt", dashboard.base.get("--surface-alt")],
      ["dashboard --bg", dashboard.base.get("--bg")],
      ["bubble --card-bg", bubble.base.get("--card-bg")],
      ["bubble --cmd-bg", bubble.base.get("--cmd-bg")],
      ["update-bubble --card-bg", updateBubble.base.get("--card-bg")],
    ];
    const darkSurfaces = [
      ["settings --panel-bg", settings.dark.get("--panel-bg")],
      ["settings --bg", settings.dark.get("--bg")],
      ["tutorial --surface", tutorial.dark.get("--surface")],
      ["tutorial --surface-alt", tutorial.dark.get("--surface-alt")],
      ["tutorial --bg", tutorial.dark.get("--bg")],
      ["dashboard --surface", dashboard.dark.get("--surface")],
      ["dashboard --surface-alt", dashboard.dark.get("--surface-alt")],
      ["dashboard --bg", dashboard.dark.get("--bg")],
      ["bubble --card-bg", bubble.dark.get("--card-bg")],
      ["bubble --cmd-bg", bubble.dark.get("--cmd-bg")],
      ["update-bubble --card-bg", updateBubble.dark.get("--card-bg")],
      ["pwa --card", pwa.base.get("--card")],
      ["pwa --bg", pwa.base.get("--bg")],
    ];

    for (const token of [
      "--control-border",
      "--control-border-hover",
      "--control-border-accent",
      "--control-border-danger",
      "--control-track",
      "--focus-ring-color",
    ]) {
      const lightHex = tokens.base.get(token);
      for (const [surfaceName, surfaceHex] of lightSurfaces) {
        const ratio = contrastRatio(lightHex, surfaceHex);
        assert.ok(
          ratio >= 3.0,
          `Light ${token} (${lightHex}) vs ${surfaceName} (${surfaceHex}) = ${ratio.toFixed(2)}:1 < 3.0:1`
        );
      }

      const darkHex = tokens.dark.get(token);
      for (const [surfaceName, surfaceHex] of darkSurfaces) {
        const ratio = contrastRatio(darkHex, surfaceHex);
        assert.ok(
          ratio >= 3.0,
          `Dark ${token} (${darkHex}) vs ${surfaceName} (${surfaceHex}) = ${ratio.toFixed(2)}:1 < 3.0:1`
        );
      }
    }

    // Off-state switch track vs switch knob contrast
    const lightKnobRatio = contrastRatio(
      tokens.base.get("--control-track"),
      settings.base.get("--switch-knob")
    );
    const darkKnobRatio = contrastRatio(
      tokens.dark.get("--control-track"),
      settings.dark.get("--switch-knob")
    );
    assert.ok(
      lightKnobRatio >= 3.0,
      `Light --control-track vs --switch-knob = ${lightKnobRatio.toFixed(2)}:1 < 3.0:1`
    );
    assert.ok(
      darkKnobRatio >= 3.0,
      `Dark --control-track vs --switch-knob = ${darkKnobRatio.toFixed(2)}:1 < 3.0:1`
    );

    // Two-color focus ring outer vs inner halo contrast
    const lightRingRatio = contrastRatio(
      tokens.base.get("--focus-ring-color"),
      tokens.base.get("--focus-ring-inner")
    );
    const darkRingRatio = contrastRatio(
      tokens.dark.get("--focus-ring-color"),
      tokens.dark.get("--focus-ring-inner")
    );
    assert.ok(
      lightRingRatio >= 3.0,
      `Light focus ring vs inner halo = ${lightRingRatio.toFixed(2)}:1 < 3.0:1`
    );
    assert.ok(
      darkRingRatio >= 3.0,
      `Dark focus ring vs inner halo = ${darkRingRatio.toFixed(2)}:1 < 3.0:1`
    );
  });

  it("removes outline: none from settings sliders and binds all audited controls to shared contrast tokens", () => {
    const settingsCss = fs.readFileSync(SETTINGS_CSS, "utf8");
    const languagePickerCss = fs.readFileSync(LANGUAGE_PICKER_CSS, "utf8");
    const pwaCss = fs.readFileSync(PWA_STYLE_CSS, "utf8");
    const bubbleCss = fs.readFileSync(BUBBLE_CSS, "utf8");
    const updateBubbleHtml = fs.readFileSync(UPDATE_BUBBLE_HTML, "utf8");

    // Settings sliders: no outline: none, no translucent thumb halo, shared two-color focus ring
    assert.doesNotMatch(settingsCss, /\.volume-slider:focus-visible\s*\{[^}]*outline\s*:\s*none/);
    assert.doesNotMatch(
      settingsCss,
      /\.anim-override-slider-row input\[type="range"\]:focus-visible\s*\{[^}]*outline\s*:\s*none/
    );
    assert.doesNotMatch(settingsCss, /\.volume-slider:focus-visible::-webkit-slider-thumb/);
    assert.doesNotMatch(
      settingsCss,
      /\.anim-override-slider-row input\[type="range"\]:focus-visible::-webkit-slider-thumb/
    );
    assert.match(
      settingsCss,
      /\.volume-slider:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring-width\)\s+solid\s+var\(--focus-ring-color\);[^}]*outline-offset:\s*var\(--focus-ring-offset\);[^}]*box-shadow:\s*0 0 0 var\(--focus-ring-offset\) var\(--focus-ring-inner\);/
    );
    assert.match(
      settingsCss,
      /\.anim-override-slider-row input\[type="range"\]:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring-width\)\s+solid\s+var\(--focus-ring-color\);[^}]*outline-offset:\s*var\(--focus-ring-offset\);[^}]*box-shadow:\s*0 0 0 var\(--focus-ring-offset\) var\(--focus-ring-inner\);/
    );

    // Settings controls: switch off-state, tracks, buttons, inputs, selects
    assert.match(settingsCss, /\.switch\s*\{[^}]*background:\s*var\(--control-track\);/);
    assert.match(
      settingsCss,
      /\.volume-slider::-webkit-slider-runnable-track\s*\{[^}]*var\(--control-track\) var\(--volume-fill\),\s*var\(--control-track\) 100%/
    );
    assert.match(
      settingsCss,
      /\.anim-override-slider-row input\[type="range"\]::-webkit-slider-runnable-track\s*\{[^}]*var\(--control-track\) var\(--anim-override-fill\),\s*var\(--control-track\) 100%/
    );
    assert.match(settingsCss, /\.soft-btn\s*\{[^}]*border:\s*1px solid var\(--control-border\);/);
    assert.match(
      settingsCss,
      /\.settings-text-input\s*\{[^}]*border:\s*1px solid var\(--control-border\);/
    );
    assert.match(
      settingsCss,
      /\.anim-override-slider-row input\[type="number"\]\s*\{[^}]*border:\s*1px solid var\(--control-border\);/
    );
    assert.match(
      settingsCss,
      /\.remote-ssh-field select\s*\{[^}]*border:\s*1px solid var\(--control-border\);/
    );

    // Semantic control border tokens across Settings (9 selectors), Tutorial (2), and Dashboard (4)
    const tutorialHtml = fs.readFileSync(TUTORIAL_HTML, "utf8");
    const dashboardHtml = fs.readFileSync(DASHBOARD_HTML, "utf8");

    assert.match(
      settingsCss,
      /\.custom-tool-wsl-scan\s+\.agent-instance-scan-btn\s*\{[^}]*border-color:\s*var\(--control-border\);/
    );
    assert.match(
      settingsCss,
      /\.theme-customize-btn\s*\{[^}]*border:\s*1px solid var\(--control-border-accent\);/
    );
    assert.match(
      settingsCss,
      /\.soft-btn\.accent\s*\{[^}]*border-color:\s*var\(--control-border-accent\);/
    );
    assert.match(
      settingsCss,
      /\.settings-text-input:hover:not\(:disabled\):not\(\.invalid\)\s*\{[^}]*border-color:\s*var\(--control-border-hover\);/
    );
    assert.match(
      settingsCss,
      /\.soft-btn\.danger\s*\{[^}]*border-color:\s*var\(--control-border-danger\);/
    );
    assert.match(
      settingsCss,
      /\.anim-override-reset-chip\s*\{[^}]*border:\s*1px solid var\(--control-border\);/
    );
    assert.match(
      settingsCss,
      /\.settings-confirm-checkbox input\s*\{[^}]*border:\s*1\.5px solid var\(--control-border\);/
    );
    assert.match(
      settingsCss,
      /\.doctor-close\s*\{[^}]*border:\s*1px solid var\(--control-border\);/
    );
    assert.match(
      settingsCss,
      /\.theme-official-showcase-btn\s*\{[^}]*border:\s*1px solid var\(--control-border\);/
    );

    assert.match(tutorialHtml, /\.sc-btn\s*\{[^}]*border:\s*1px solid var\(--control-border\);/);
    assert.match(tutorialHtml, /\.btn\s*\{[^}]*border:\s*1px solid var\(--control-border\);/);

    assert.match(
      dashboardHtml,
      /\.session-history-toggle\s*\{[^}]*border-color:\s*var\(--control-border\);/
    );
    assert.match(
      dashboardHtml,
      /\.session-action-feedback-dismiss\s*\{[^}]*border:\s*1px solid var\(--control-border\);/
    );
    assert.match(
      dashboardHtml,
      /\.open-folder-button\s*\{[^}]*border-color:\s*var\(--control-border\);/
    );
    assert.match(
      dashboardHtml,
      /\.mark-read-button\s*\{[^}]*border-color:\s*var\(--control-border\);/
    );

    // Language Picker: trigger border + shared two-color focus ring
    assert.match(
      languagePickerCss,
      /\.language-picker-trigger\s*\{[^}]*border:\s*1px solid var\(--control-border\);/
    );
    assert.match(
      languagePickerCss,
      /\.language-picker-trigger:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring-width\)\s+solid\s+var\(--focus-ring-color\);[^}]*outline-offset:\s*var\(--focus-ring-offset\);[^}]*box-shadow:\s*0 0 0 var\(--focus-ring-offset\) var\(--focus-ring-inner\);/
    );

    // Mobile PWA: inputs, secondary buttons, log toggle
    assert.match(
      pwaCss,
      /\.input-group input\s*\{[^}]*border:\s*1px solid var\(--control-border\);/
    );
    assert.match(pwaCss, /\.secondary-btn\s*\{[^}]*border:\s*1px solid var\(--control-border\);/);
    assert.match(pwaCss, /\.log-toggle\s*\{[^}]*border:\s*1px solid var\(--control-border\);/);

    // Permission Bubble: interactive borders and focus card outline
    for (const selector of [
      "\\.btn-deny",
      "\\.btn-suggestion",
      "\\.btn-expand",
      "\\.question-summary",
      "\\.option-item-textarea",
      "\\.plan-feedback-textarea",
    ]) {
      assert.match(
        bubbleCss,
        new RegExp(`${selector}\\s*\\{[^}]*border:\\s*1px solid var\\(--control-border\\);`),
        `src/bubble.css ${selector} must use var(--control-border)`
      );
    }
    assert.match(
      bubbleCss,
      /\.btn:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring-width\)\s+solid\s+var\(--focus-ring-color\);/
    );

    // Update Bubble: secondary button border
    assert.match(
      updateBubbleHtml,
      /\.btn-secondary\s*\{[^}]*border-color:\s*var\(--control-border\);/
    );

    // Phase 5.2: Confirmation dialog, Roam Fence Picker, Session HUD icons, Settings & PWA focus rings
    const srcDir = path.join(__dirname, "..", "src");
    const confirmHtml = fs.readFileSync(
      path.join(srcDir, "permission-automation-confirmation.html"),
      "utf8"
    );
    const confirmCss = fs.readFileSync(
      path.join(srcDir, "permission-automation-confirmation.css"),
      "utf8"
    );
    const pickerHtml = fs.readFileSync(path.join(srcDir, "roam-fence-picker.html"), "utf8");
    const hudHtml = fs.readFileSync(path.join(srcDir, "session-hud.html"), "utf8");

    assert.match(confirmHtml, /href="focus-tokens\.css"/);
    assert.match(confirmHtml, /href="theme-tokens\.css"/);
    assert.match(pickerHtml, /href="focus-tokens\.css"/);
    assert.match(pickerHtml, /border:\s*1px solid var\(--control-border\)/);
    assert.match(confirmCss, /border:\s*1\.5px solid var\(--control-border\)/);
    assert.match(confirmCss, /border:\s*1px solid var\(--control-border\)/);

    // Block hardcoded var(--accent) or color-mix focus outlines in settings.css, confirmation.css, and pwa/style.css
    for (const [label, css] of [
      ["src/settings.css", settingsCss],
      ["src/permission-automation-confirmation.css", confirmCss],
      ["pwa/style.css", pwaCss],
    ]) {
      assert.doesNotMatch(
        css,
        /outline:\s*2px\s+solid\s+(?:var\(--accent\)|color-mix\()/,
        `${label} must not hardcode var(--accent) or color-mix() in focus outlines`
      );
    }

    // Session HUD light-mode pin & completion-bell icons >= 3:1
    assert.doesNotMatch(hudHtml, /\.pin-btn\s*\{[^}]*opacity:\s*0\.55/);
    assert.match(hudHtml, /\.pin-btn\.pinned\s*\{[^}]*color:\s*#b45309/);
    assert.match(hudHtml, /\.completion-bell\s*\{[^}]*color:\s*#b45309/);
  });

  it("achieves >= 3.0:1 contrast for semantic hover, accent, and danger control border tokens and binds all 15 audited desktop selectors", () => {
    const tokens = extractRootTokenScopes(fs.readFileSync(FOCUS_TOKENS_CSS, "utf8"));
    const settingsCss = fs.readFileSync(SETTINGS_CSS, "utf8");
    const dashboardHtml = fs.readFileSync(path.join(SRC, "dashboard.html"), "utf8");
    const tutorialHtml = fs.readFileSync(path.join(SRC, "tutorial.html"), "utf8");

    const lightSurfaces = [
      ["surface #ffffff", "#ffffff"],
      ["surface-alt #ececef", "#ececef"],
      ["bg #f5f5f7", "#f5f5f7"],
    ];
    const darkSurfaces = [
      ["surface #232327", "#232327"],
      ["bg #1c1c1f", "#1c1c1f"],
      ["surface-alt #18181b", "#18181b"],
    ];
    for (const token of [
      "--control-border-hover",
      "--control-border-accent",
      "--control-border-danger",
    ]) {
      const lightHex = tokens.base.get(token);
      const darkHex = tokens.dark.get(token);
      assert.ok(lightHex, `Missing light token ${token}`);
      assert.ok(darkHex, `Missing dark token ${token}`);
      for (const [name, surface] of lightSurfaces) {
        assert.ok(
          contrastRatio(lightHex, surface) >= 3.0,
          `Light ${token} (${lightHex}) on ${name} must meet >= 3.0:1`
        );
      }
      for (const [name, surface] of darkSurfaces) {
        assert.ok(
          contrastRatio(darkHex, surface) >= 3.0,
          `Dark ${token} (${darkHex}) on ${name} must meet >= 3.0:1`
        );
      }
      assert.ok(tokens.forced.get(token), `Missing forced-colors fallback for ${token}`);
    }

    // Settings (9+ selectors)
    assert.match(
      settingsCss,
      /\.agent-rescan-button\s*\{[^}]*border-color:\s*var\(--control-border\);/
    );
    assert.match(
      settingsCss,
      /\.custom-tool-wsl-scan\s+\.agent-instance-scan-btn\s*\{[^}]*border-color:\s*var\(--control-border\);/
    );
    assert.match(
      settingsCss,
      /\.theme-customize-btn\s*\{[^}]*border:\s*1px solid var\(--control-border-accent\);/
    );
    assert.match(
      settingsCss,
      /\.theme-uninstall-btn\s*\{[^}]*border:\s*1px solid var\(--control-border-danger\);/
    );
    assert.match(
      settingsCss,
      /\.soft-btn\.accent\s*\{[^}]*border-color:\s*var\(--control-border-accent\);/
    );
    assert.match(
      settingsCss,
      /\.settings-text-input:hover:not\(:disabled\):not\(\.invalid\)\s*\{[^}]*border-color:\s*var\(--control-border-hover\);/
    );
    assert.match(
      settingsCss,
      /\.soft-btn\.danger\s*\{[^}]*border-color:\s*var\(--control-border-danger\);/
    );
    assert.match(
      settingsCss,
      /\.anim-override-reset-chip\s*\{[^}]*border:\s*1px solid var\(--control-border\);/
    );
    assert.match(
      settingsCss,
      /\.doctor-close\s*\{[^}]*border:\s*1px solid var\(--control-border\);/
    );
    assert.match(
      settingsCss,
      /\.theme-official-showcase-btn\s*\{[^}]*border:\s*1px solid var\(--control-border\);/
    );
    assert.match(
      settingsCss,
      /\.settings-confirm-checkbox\s+input\s*\{[^}]*border:\s*1\.5px solid var\(--control-border\);/
    );
    assert.match(
      settingsCss,
      /\.settings-confirm-checkbox:hover\s+input:not\(:checked\):not\(:disabled\)\s*\{[^}]*border-color:\s*var\(--control-border-hover\);/
    );

    // Dashboard (4 selectors)
    assert.match(
      dashboardHtml,
      /\.session-history-toggle\s*\{[^}]*border-color:\s*var\(--control-border\);/
    );
    assert.match(
      dashboardHtml,
      /\.session-action-feedback-dismiss\s*\{[^}]*border:\s*1px solid var\(--control-border\);/
    );
    assert.match(
      dashboardHtml,
      /\.open-folder-button\s*\{[^}]*border-color:\s*var\(--control-border\);/
    );
    assert.match(
      dashboardHtml,
      /\.mark-read-button\s*\{[^}]*border-color:\s*var\(--control-border\);/
    );

    // Tutorial (2 selectors)
    assert.match(tutorialHtml, /\.sc-btn\s*\{[^}]*border:\s*1px solid var\(--control-border\);/);
    assert.match(tutorialHtml, /\.btn\s*\{[^}]*border:\s*1px solid var\(--control-border\);/);
  });
});

// ── 2. attachSettingsModalShell unit tests ──────────────────────────────────

describe("attachSettingsModalShell", () => {
  it("sets dialog ARIA, toggles inert on .app, traps Tab/Shift+Tab dynamically, and restores focus on Escape", () => {
    const { document, app, modalRoot, core } = loadSettingsCoreAndDoctor();
    const trigger = document.createElement("button");
    trigger.textContent = "Open modal";
    app.appendChild(trigger);
    trigger.focus();
    assert.strictEqual(document.activeElement, trigger);

    const backdrop = document.createElement("div");
    const dialog = document.createElement("div");
    const heading = document.createElement("h2");
    heading.textContent = "System Check";
    const btnA = document.createElement("button");
    btnA.textContent = "A";
    const disclosureBody = document.createElement("div");
    disclosureBody.setAttribute("inert", "");
    const hiddenChildBtn = document.createElement("button");
    hiddenChildBtn.textContent = "Inside disclosure";
    disclosureBody.appendChild(hiddenChildBtn);
    const btnB = document.createElement("button");
    btnB.textContent = "B";
    dialog.appendChild(heading);
    dialog.appendChild(btnA);
    dialog.appendChild(disclosureBody);
    dialog.appendChild(btnB);
    backdrop.appendChild(dialog);
    modalRoot.appendChild(backdrop);

    let closeReason = null;
    const shell = core.helpers.attachSettingsModalShell({
      backdrop,
      dialog,
      titleEl: heading,
      initialFocus: btnA,
      onRequestClose(reason) {
        closeReason = reason;
        shell.dispose();
      },
    });

    // ARIA + inert + initial focus
    assert.strictEqual(dialog.getAttribute("role"), "dialog");
    assert.strictEqual(dialog.getAttribute("aria-modal"), "true");
    assert.ok(heading.id, "titleEl should receive an id");
    assert.strictEqual(dialog.getAttribute("aria-labelledby"), heading.id);
    assert.strictEqual(app.inert, true);
    assert.strictEqual(app.hasAttribute("inert"), true);
    assert.strictEqual(document.activeElement, btnA);

    // Tab skips inert disclosure child and wraps around
    document.dispatchKeyDown("Tab");
    assert.strictEqual(document.activeElement, btnB);
    document.dispatchKeyDown("Tab");
    assert.strictEqual(document.activeElement, btnA);

    // Shift+Tab wraps backward
    document.dispatchKeyDown("Tab", { shiftKey: true });
    assert.strictEqual(document.activeElement, btnB);

    // Expanding disclosure (removing inert) dynamically includes hiddenChildBtn in Tab order
    disclosureBody.removeAttribute("inert");
    document.dispatchKeyDown("Tab", { shiftKey: true });
    assert.strictEqual(document.activeElement, hiddenChildBtn);
    document.dispatchKeyDown("Tab", { shiftKey: true });
    assert.strictEqual(document.activeElement, btnA);

    // Escape closes and restores focus to trigger + clears inert on .app
    const escEvent = document.dispatchKeyDown("Escape");
    assert.strictEqual(escEvent.defaultPrevented, true);
    assert.strictEqual(closeReason, "escape");
    assert.strictEqual(app.inert, false);
    assert.strictEqual(app.hasAttribute("inert"), false);
    assert.strictEqual(document.activeElement, trigger);
  });
});

// ── 3. Settings System Check modal (settings-doctor-modal.js) ───────────────

describe("settings-doctor-modal persistent shell and focus safety", () => {
  function sampleDoctorResult() {
    return {
      generatedAt: "2026-12-19T00:00:00.000Z",
      overall: { status: "warning", level: "warning", issueCount: 1 },
      checks: [
        {
          id: "local-server",
          status: "pass",
          level: null,
          detail: "Listening on 127.0.0.1:23333",
        },
        {
          id: "agent-integrations",
          status: "warning",
          level: "warning",
          details: [
            {
              agentId: "codex",
              agentName: "Codex",
              status: "not-connected",
              level: "warning",
              fixAction: {
                type: "agent-integration",
                agentId: "codex",
                forceCodexHooksFeature: true,
              },
            },
          ],
        },
      ],
    };
  }

  it("sets dialog ARIA and .app inert on open, preserves modal root and activeElement across 1s connection ticks, and restores focus on Escape", async () => {
    const connectionDeferred = createDeferred();
    const result = sampleDoctorResult();
    const harness = loadSettingsCoreAndDoctor({
      doctorApi: {
        runChecks: async () => result,
        testConnection: () => connectionDeferred.promise,
      },
    });
    const { document, app, modalRoot, core, doctorModal } = harness;

    const trigger = document.createElement("button");
    trigger.textContent = "System Check";
    app.appendChild(trigger);
    trigger.focus();

    await doctorModal.open(core);

    const dialog = modalRoot.querySelector(".doctor-modal");
    const heading = dialog.querySelector("h2");
    const closeBtn = dialog.querySelector(".doctor-close");
    const copyBtn = dialog.querySelector('[data-action="copy"]');
    const testBtn = dialog.querySelector('[data-action="test-connection"]');
    const rerunBtn = dialog.querySelector('[data-action="rerun"]');

    assert.ok(dialog, "dialog should be mounted");
    assert.strictEqual(dialog.getAttribute("role"), "dialog");
    assert.strictEqual(dialog.getAttribute("aria-modal"), "true");
    assert.strictEqual(dialog.getAttribute("aria-labelledby"), heading.id);
    assert.strictEqual(app.inert, true);
    assert.strictEqual(document.activeElement, closeBtn);

    // Focus the Test Connection button and click it; once disabled, focus moves safely inside the modal
    testBtn.focus();
    assert.strictEqual(document.activeElement, testBtn);
    testBtn.click();

    assert.strictEqual(testBtn.disabled, true);
    assert.strictEqual(
      document.activeElement,
      rerunBtn,
      "disabling focused test-connection button moves focus safely to an enabled control"
    );

    // Move focus to Copy Report and simulate 3 one-second countdown ticks
    copyBtn.focus();
    assert.strictEqual(document.activeElement, copyBtn);

    const panelBefore = dialog.querySelector(".doctor-connection-panel");
    assert.ok(panelBefore.textContent.includes("10s"));

    harness.tickIntervals();
    assert.strictEqual(
      modalRoot.querySelector(".doctor-modal"),
      dialog,
      "1s tick must NOT replace the dialog root"
    );
    assert.strictEqual(
      dialog.querySelector(".doctor-connection-panel"),
      panelBefore,
      "1s tick updates connection panel in place"
    );
    assert.strictEqual(
      document.activeElement,
      copyBtn,
      "1s tick must NOT move focus off active control"
    );
    assert.ok(panelBefore.textContent.includes("9s"));
    assert.ok(panelBefore.innerHTML.includes("width: 10%"));

    harness.tickIntervals();
    assert.strictEqual(document.activeElement, copyBtn);
    assert.ok(panelBefore.textContent.includes("8s"));
    assert.ok(panelBefore.innerHTML.includes("width: 20%"));

    harness.tickIntervals();
    assert.strictEqual(document.activeElement, copyBtn);
    assert.ok(panelBefore.textContent.includes("7s"));
    assert.ok(panelBefore.innerHTML.includes("width: 30%"));

    // Resolve connection test and confirm panel updates + button re-enables without losing focus
    connectionDeferred.resolve({
      id: "hook-event-waterline",
      status: "http-verified",
      level: null,
      detail: "HTTP path verified (1 accepted event).",
    });
    await new Promise((r) => setImmediate(r));

    assert.strictEqual(modalRoot.querySelector(".doctor-modal"), dialog);
    assert.strictEqual(testBtn.disabled, false);
    assert.strictEqual(document.activeElement, copyBtn);
    assert.ok(panelBefore.textContent.includes("HTTP path verified"));

    // Escape closes the modal, clears inert on .app, and restores focus to trigger
    document.dispatchKeyDown("Escape");
    assert.strictEqual(modalRoot.querySelector(".doctor-modal"), null);
    assert.strictEqual(app.inert, false);
    assert.strictEqual(document.activeElement, trigger);
  });

  it("moves focus to Cancel by default when startFixAction requires confirmation, restores focus on Cancel, and safely recovers focus on confirm", async () => {
    const repairDeferred = createDeferred();
    const result = sampleDoctorResult();
    const harness = loadSettingsCoreAndDoctor({
      doctorApi: {
        runChecks: async () => result,
      },
      commandImpl: () => repairDeferred.promise,
    });
    const { document, app, modalRoot, core, doctorModal } = harness;

    const trigger = document.createElement("button");
    app.appendChild(trigger);
    trigger.focus();

    await doctorModal.open(core);

    const dialog = modalRoot.querySelector(".doctor-modal");
    const fixBtn = dialog.querySelector('[data-action="fix"]');
    assert.ok(fixBtn, "Codex fix button should be rendered");

    fixBtn.focus();
    fixBtn.click();

    const cancelBtn = dialog.querySelector('[data-action="cancel-fix-confirm"]');
    const confirmBtn = dialog.querySelector('[data-action="confirm-fix"]');
    assert.ok(cancelBtn, "cancel confirmation action should render in place");
    assert.ok(confirmBtn, "confirmation action should render in place");
    assert.strictEqual(
      modalRoot.querySelector(".doctor-modal"),
      dialog,
      "showing confirm must not replace dialog root"
    );
    assert.strictEqual(
      document.activeElement,
      cancelBtn,
      "focus moves to neutral Cancel action by default"
    );

    // Clicking Cancel clears confirmation and restores focus to triggering Fix button
    cancelBtn.click();
    assert.strictEqual(dialog.querySelector('[data-action="confirm-fix"]'), null);
    assert.strictEqual(
      document.activeElement,
      fixBtn,
      "canceling confirmation restores focus to triggering Fix button"
    );

    // Trigger again and confirm
    fixBtn.click();
    const confirmBtn2 = dialog.querySelector('[data-action="confirm-fix"]');
    confirmBtn2.click();
    assert.strictEqual(dialog.querySelector('[data-action="confirm-fix"]'), null);
    assert.ok(
      dialog.contains(document.activeElement),
      "focus remains safely inside the dialog while repairing"
    );
    assert.strictEqual(document.activeElement.disabled, false);

    repairDeferred.resolve({ status: "ok", message: "Repaired" });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.ok(dialog.contains(document.activeElement));

    document.dispatchKeyDown("Escape");
    assert.strictEqual(document.activeElement, trigger);
  });

  it("never remounts Doctor modal if dismissed before an in-flight scan resolves or rejects", async () => {
    const scanDeferred = createDeferred();
    let runChecksImpl = () => scanDeferred.promise;
    const harness = loadSettingsCoreAndDoctor({
      doctorApi: {
        runChecks: () => runChecksImpl(),
      },
    });
    const { document, modalRoot, core, doctorModal } = harness;

    const openPromise = doctorModal.open(core);
    assert.ok(modalRoot.querySelector(".doctor-modal"), "modal opens immediately");

    // Dismiss via Escape while scan is still pending
    document.dispatchKeyDown("Escape");
    assert.strictEqual(modalRoot.querySelector(".doctor-modal"), null);

    // Scan resolves after dismissal -> modal must remain closed
    scanDeferred.resolve(sampleDoctorResult());
    await openPromise;
    assert.strictEqual(
      modalRoot.querySelector(".doctor-modal"),
      null,
      "resolving scan must not remount dismissed modal"
    );

    // Repeat for a failing scan
    const failDeferred = createDeferred();
    runChecksImpl = () => failDeferred.promise;
    const openFailPromise = doctorModal.open(core);
    assert.ok(modalRoot.querySelector(".doctor-modal"));
    document.dispatchKeyDown("Escape");
    assert.strictEqual(modalRoot.querySelector(".doctor-modal"), null);

    failDeferred.reject(new Error("scan timeout"));
    await openFailPromise;
    assert.strictEqual(
      modalRoot.querySelector(".doctor-modal"),
      null,
      "rejecting scan must not remount dismissed modal"
    );
  });

  it("preserves repair success feedback and shows a separate warning notice when post-repair runChecks fails", async () => {
    const result = sampleDoctorResult();
    let checkCalls = 0;
    const harness = loadSettingsCoreAndDoctor({
      doctorApi: {
        runChecks: async () => {
          checkCalls += 1;
          if (checkCalls === 1) return result;
          throw new Error("refresh failed");
        },
      },
      commandImpl: async () => ({ status: "ok", message: "Repaired cleanly" }),
    });
    const { modalRoot, core, doctorModal } = harness;

    await doctorModal.open(core);
    const dialog = modalRoot.querySelector(".doctor-modal");
    dialog.querySelector('[data-action="fix"]').click();
    dialog.querySelector('[data-action="confirm-fix"]').click();

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const summaryOk = dialog.querySelector(".doctor-repair-summary.ok");
    const feedbackOk = dialog.querySelector(".doctor-repair-feedback.ok");
    const warnNotice = dialog.querySelector(".doctor-action-notice.warning");
    assert.ok(summaryOk, "repair summary stays in ok state");
    assert.ok(feedbackOk, "inline repair feedback stays in ok state");
    assert.strictEqual(dialog.querySelector(".doctor-repair-summary.error"), null);
    assert.ok(warnNotice, "separate warning notice renders for refresh failure");
    assert.match(warnNotice.textContent, /Repair succeeded/i);
  });

  it("enforces Animation Overrides pool drawer contrast, target size, and :focus-visible contracts", () => {
    const settingsCss = fs.readFileSync(path.join(__dirname, "..", "src", "settings.css"), "utf8");
    assert.match(settingsCss, /\.anim-override-pool-badge\s*\{[^}]*background:\s*var\(--bg\);/);
    assert.match(
      settingsCss,
      /\.anim-override-pool-badge\.pinned\s*\{[^}]*color:\s*var\(--accent-text\);[^}]*border-color:\s*var\(--accent-text\);/
    );
    assert.doesNotMatch(settingsCss, /\.anim-override-pool-member\.disabled\s*\{[^}]*opacity\s*:/);
    assert.match(
      settingsCss,
      /\.anim-override-pool-member\.disabled\s*\{[^}]*background:\s*var\(--surface-stale\);[^}]*border-style:\s*dashed;/
    );
    assert.match(
      settingsCss,
      /\.anim-override-pool-mode-btn\s*\{[^}]*min-height:\s*var\(--a11y-target-min,\s*24px\);/
    );
    assert.match(
      settingsCss,
      /\.anim-override-pool-mode-btn:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring-width\)\s+solid\s+var\(--focus-ring-color\);[^}]*box-shadow:\s*0\s+0\s+0\s+var\(--focus-ring-offset\)\s+var\(--focus-ring-inner\);/
    );
    assert.match(
      settingsCss,
      /\.anim-override-pool-member-thumb:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring-width\)\s+solid\s+var\(--focus-ring-color\);[^}]*box-shadow:\s*0\s+0\s+0\s+var\(--focus-ring-offset\)\s+var\(--focus-ring-inner\);/
    );
  });
});

// ── 4. Settings Asset Picker modal (settings-tab-anim-overrides.js) ─────────

describe("settings-tab-anim-overrides asset picker modal shell and aria-pressed", () => {
  function loadAssetPickerHarness({ assets: initialAssets = null } = {}) {
    const { document, app, modalRoot } = createMiniDocument();
    const intervals = new Map();
    let nextTimerId = 1;
    const card = {
      id: "state:idle",
      slotType: "state",
      stateKey: "idle",
      title: "Idle",
      currentFile: "clawd-idle.svg",
      defaultFile: "clawd-idle.svg",
      overridden: false,
      transition: { in: 120, out: 120 },
      supportsAutoReturn: false,
      supportsDuration: false,
      previewImageUrl: "file:///a.svg",
    };
    const defaultAssets = [
      {
        name: "clawd-idle.svg",
        fileUrl: "file:///a.svg",
        previewImageUrl: "file:///a.svg",
        cycleMs: 1000,
        cycleStatus: "measured",
      },
      {
        name: "clawd-work.svg",
        fileUrl: "file:///b.svg",
        previewImageUrl: "file:///b.svg",
        cycleMs: 1200,
        cycleStatus: "measured",
      },
    ];
    let overridesData = {
      theme: { id: "clawd", name: "Clawd" },
      assets: initialAssets ? [...initialAssets] : [...defaultAssets],
      sections: [{ id: "idle", cards: [card] }],
      cards: [card],
      sounds: [],
    };
    const context = {
      console,
      document,
      navigator: { platform: "Linux x86_64" },
      URL,
      requestAnimationFrame: (cb) => {
        cb();
        return nextTimerId++;
      },
      setTimeout: () => nextTimerId++,
      clearTimeout: () => {},
      setInterval: (fn, ms) => {
        const id = nextTimerId++;
        intervals.set(id, { fn, ms });
        return id;
      },
      clearInterval: (id) => {
        intervals.delete(id);
      },
      matchMedia: () => ({ matches: false }),
      settingsAPI: {
        getAnimationOverridesData: () => Promise.resolve(overridesData),
        openThemeAssetsDir: () => Promise.resolve({ status: "ok" }),
        previewAnimationOverride: () => Promise.resolve({ status: "ok" }),
        command: () => Promise.resolve({ status: "ok" }),
      },
    };
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    for (const file of [
      SETTINGS_I18N,
      SETTINGS_SIZE_SLIDER,
      SETTINGS_ANIM_OVERRIDES_MERGE,
      ...SETTINGS_UI_CORE_SCRIPTS,
      SETTINGS_TAB_ANIM_OVERRIDES,
    ]) {
      vm.runInContext(fs.readFileSync(file, "utf8"), context);
    }
    const core = context.ClawdSettingsCore;
    core.state.snapshot = { prefs: { lang: "en" }, lang: "en", theme: "clawd", runtime: {} };
    core.runtime.animationOverridesData = overridesData;
    core.runtime.animOverridesSubtab = "animations";
    context.ClawdSettingsTabAnimOverrides.init(core);

    const panel = document.createElement("section");
    app.appendChild(panel);
    core.tabs.animOverrides.render(panel, core);
    const trigger = panel.querySelector(".anim-override-summary-change");
    assert.ok(trigger, "Change file trigger button should render inside .app");

    return {
      document,
      app,
      modalRoot,
      core,
      card,
      trigger,
      setAssets(nextAssets) {
        overridesData = { ...overridesData, assets: [...nextAssets] };
      },
      async tickPoll() {
        for (const entry of [...intervals.values()]) entry.fn();
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setImmediate(r));
      },
      activeIntervalCount() {
        return intervals.size;
      },
    };
  }

  it("wires dialog ARIA, .app inert, aria-pressed synchronization, Tab wrapping, polling focus recovery, and Escape restoration", async () => {
    const harness = loadAssetPickerHarness();
    const { document, app, modalRoot, core, trigger } = harness;

    trigger.focus();
    assert.ok(document.activeElement === trigger);
    trigger.click();

    const modal = modalRoot.querySelector(".asset-picker-modal");
    assert.ok(modal, "asset picker modal should mount");
    assert.strictEqual(modal.getAttribute("role"), "dialog");
    assert.strictEqual(modal.getAttribute("aria-modal"), "true");
    const labelledBy = modal.getAttribute("aria-labelledby");
    const describedBy = modal.getAttribute("aria-describedby");
    assert.ok(labelledBy, "dialog should have aria-labelledby");
    assert.ok(describedBy, "dialog should have aria-describedby");
    const heading = modal.querySelector(`#${labelledBy}`);
    const subtitle = modal.querySelector(`#${describedBy}`);
    assert.ok(heading && heading.tagName === "H2");
    assert.ok(subtitle && subtitle.tagName === "P");
    assert.strictEqual(app.inert, true);
    assert.strictEqual(app.hasAttribute("inert"), true);

    // Initial selection sets aria-pressed and focuses the selected asset button
    const initialItems = modal.querySelectorAll(".asset-picker-item");
    assert.strictEqual(initialItems.length, 2);
    assert.strictEqual(initialItems[0].getAttribute("aria-pressed"), "true");
    assert.strictEqual(initialItems[1].getAttribute("aria-pressed"), "false");
    assert.ok(
      document.activeElement === initialItems[0],
      "initial focus should land on selected asset item"
    );

    // Clicking another asset updates aria-pressed alongside .active
    initialItems[1].click();
    assert.strictEqual(initialItems[0].getAttribute("aria-pressed"), "false");
    assert.strictEqual(initialItems[0].classList.contains("active"), false);
    assert.strictEqual(initialItems[1].getAttribute("aria-pressed"), "true");
    assert.strictEqual(initialItems[1].classList.contains("active"), true);

    // Tab / Shift+Tab wrap inside the modal
    const enabledButtons = modal.querySelectorAll("button").filter((btn) => !btn.disabled);
    assert.ok(enabledButtons.length >= 4);
    enabledButtons[enabledButtons.length - 1].focus();
    document.dispatchKeyDown("Tab");
    assert.ok(document.activeElement === enabledButtons[0]);
    document.dispatchKeyDown("Tab", { shiftKey: true });
    assert.ok(document.activeElement === enabledButtons[enabledButtons.length - 1]);

    // Polling refresh keeps the dialog node mounted, preserves focus and scrollTop, and keeps aria-pressed synced
    const list = modal.querySelector(".asset-picker-list");
    list.scrollTop = 64;
    initialItems[1].focus();
    harness.setAssets([
      {
        name: "clawd-idle.svg",
        fileUrl: "file:///a.svg",
        previewImageUrl: "file:///a.svg",
        cycleMs: 1000,
        cycleStatus: "measured",
      },
      {
        name: "clawd-work.svg",
        fileUrl: "file:///b.svg",
        previewImageUrl: "file:///b.svg",
        cycleMs: 1200,
        cycleStatus: "measured",
      },
      {
        name: "clawd-new.svg",
        fileUrl: "file:///c.svg",
        previewImageUrl: "file:///c.svg",
        cycleMs: 900,
        cycleStatus: "measured",
      },
    ]);
    await harness.tickPoll();

    assert.ok(modalRoot.querySelector(".asset-picker-modal") === modal);
    assert.strictEqual(list.scrollTop, 64);
    const refreshedItems = modal.querySelectorAll(".asset-picker-item");
    assert.strictEqual(refreshedItems.length, 3);
    assert.strictEqual(refreshedItems[0].getAttribute("aria-pressed"), "false");
    assert.strictEqual(refreshedItems[1].getAttribute("aria-pressed"), "true");
    assert.strictEqual(refreshedItems[2].getAttribute("aria-pressed"), "false");
    assert.strictEqual(document.activeElement.dataset.assetName, "clawd-work.svg");

    // Removing the focused asset recovers focus to the surviving selected item
    harness.setAssets([
      {
        name: "clawd-idle.svg",
        fileUrl: "file:///a.svg",
        previewImageUrl: "file:///a.svg",
        cycleMs: 1000,
        cycleStatus: "measured",
      },
    ]);
    await harness.tickPoll();

    assert.ok(modalRoot.querySelector(".asset-picker-modal") === modal);
    assert.strictEqual(document.activeElement.dataset.assetName, "clawd-idle.svg");
    assert.strictEqual(document.activeElement.getAttribute("aria-pressed"), "true");

    // Focus Preview button, then empty the directory on poll -> Preview/Use disable and focus recovers to an enabled control
    const previewBtn = modal.querySelector(".asset-picker-preview-btn");
    const useBtn = modal.querySelector(".asset-picker-use-btn");
    previewBtn.focus();
    assert.ok(document.activeElement === previewBtn);
    harness.setAssets([]);
    await harness.tickPoll();

    assert.ok(modalRoot.querySelector(".asset-picker-modal") === modal);
    assert.strictEqual(previewBtn.disabled, true);
    assert.strictEqual(useBtn.disabled, true);
    assert.ok(modal.contains(document.activeElement));
    assert.strictEqual(document.activeElement.disabled, false);

    // Escape closes the dialog, stops polling, clears .app inert, and restores focus to trigger
    const escEvent = document.dispatchKeyDown("Escape");
    assert.strictEqual(escEvent.defaultPrevented, true);
    assert.strictEqual(modalRoot.querySelector(".asset-picker-modal"), null);
    assert.strictEqual(core.runtime.assetPicker.state, null);
    assert.strictEqual(harness.activeIntervalCount(), 0);
    assert.strictEqual(app.inert, false);
    assert.strictEqual(app.hasAttribute("inert"), false);
    assert.ok(document.activeElement === trigger);
  });

  it("focuses the first enabled toolbar button when opened on an empty asset directory and cleans up on tab exit", () => {
    const harness = loadAssetPickerHarness({ assets: [] });
    const { document, app, modalRoot, core, trigger } = harness;

    trigger.focus();
    trigger.click();

    const modal = modalRoot.querySelector(".asset-picker-modal");
    assert.ok(modal);
    const previewBtn = modal.querySelector(".asset-picker-preview-btn");
    const useBtn = modal.querySelector(".asset-picker-use-btn");
    assert.strictEqual(previewBtn.disabled, true);
    assert.strictEqual(useBtn.disabled, true);
    assert.ok(modal.contains(document.activeElement));
    assert.strictEqual(document.activeElement.disabled, false);
    assert.strictEqual(app.inert, true);

    core.tabs.animOverrides.onExit();
    assert.strictEqual(modalRoot.querySelector(".asset-picker-modal"), null);
    assert.strictEqual(core.runtime.assetPicker.state, null);
    assert.strictEqual(harness.activeIntervalCount(), 0);
    assert.strictEqual(app.inert, false);
    assert.ok(document.activeElement === trigger);
  });
});
