"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SRC_DIR = path.join(__dirname, "..", "src");

// ── WCAG 2.1 contrast math helpers ──

function hexToRgb(hex) {
  const clean = hex.trim().replace(/^#/, "");
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function blendOver(fgRgb, alpha, bgRgb) {
  return [
    Math.round(fgRgb[0] * alpha + bgRgb[0] * (1 - alpha)),
    Math.round(fgRgb[1] * alpha + bgRgb[1] * (1 - alpha)),
    Math.round(fgRgb[2] * alpha + bgRgb[2] * (1 - alpha)),
  ];
}

function relativeLuminance([r, g, b]) {
  const channel = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(rgb1, rgb2) {
  const l1 = relativeLuminance(rgb1);
  const l2 = relativeLuminance(rgb2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function parseRootTokens(cssBlock) {
  const tokens = {};
  const re = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  for (const m of cssBlock.matchAll(re)) {
    tokens[m[1]] = m[2].trim();
  }
  return tokens;
}

// ── Minimal DOM harness for behavior tests ──

class MiniClassList {
  constructor(owner) {
    this.owner = owner;
  }
  _tokens() {
    return String(this.owner.className || "")
      .split(/\s+/)
      .filter(Boolean);
  }
  add(...names) {
    const set = new Set(this._tokens());
    for (const n of names) if (n) set.add(n);
    this.owner.className = [...set].join(" ");
  }
  remove(...names) {
    const removeSet = new Set(names);
    this.owner.className = this._tokens()
      .filter((t) => !removeSet.has(t))
      .join(" ");
  }
  contains(name) {
    return this._tokens().includes(name);
  }
  toggle(name, force) {
    const has = this.contains(name);
    const next = force === undefined ? !has : !!force;
    if (next) this.add(name);
    else this.remove(name);
    return next;
  }
}

class MiniElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName || "div").toUpperCase();
    this.ownerDocument = ownerDocument;
    this.id = "";
    this.className = "";
    this.classList = new MiniClassList(this);
    this.attributes = new Map();
    this.dataset = {};
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.style = {
      setProperty(k, v) {
        this[k] = v;
      },
      removeProperty(k) {
        delete this[k];
      },
    };
    this.type = "";
    this.disabled = false;
    this.hidden = false;
    this.scrollTop = 0;
    this._textContent = "";
  }
  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this.children.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    this.children = [];
    this._textContent = String(v == null ? "" : v);
  }
  get innerHTML() {
    return this._textContent;
  }
  set innerHTML(v) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._textContent = String(v == null ? "" : v);
  }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument.body) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  appendChild(child) {
    if (child.parentNode) {
      child.parentNode.children = child.parentNode.children.filter((c) => c !== child);
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  append(...nodes) {
    for (const n of nodes) this.appendChild(n);
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
    this.parentNode = null;
  }
  setAttribute(name, value) {
    const str = String(value);
    this.attributes.set(name, str);
    if (name === "id") this.id = str;
    if (name === "class") this.className = str;
  }
  getAttribute(name) {
    if (name === "id" && this.id) return this.id;
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  removeAttribute(name) {
    this.attributes.delete(name);
  }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(handler);
  }
  removeEventListener(type, handler) {
    const set = this.listeners.get(type);
    if (set) set.delete(handler);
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
    let cur = this;
    while (cur) {
      event.currentTarget = cur;
      const set = cur.listeners.get(event.type);
      if (set) {
        for (const fn of [...set]) fn(event);
      }
      if (event.propagationStopped) break;
      cur = cur.parentNode;
    }
    return !event.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent({ type: "click" });
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  matches(selector) {
    if (selector.includes(",")) {
      return selector.split(",").some((part) => this.matches(part));
    }
    const trimmed = selector.trim();
    if (!trimmed) return false;
    if (trimmed === '[tabindex]:not([tabindex="-1"])') {
      const val = this.getAttribute("tabindex");
      return val !== null && val !== "-1";
    }
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const attr = trimmed.slice(1, -1).trim();
      return this.getAttribute(attr) !== null;
    }
    const parts = trimmed.split(/\s+/);
    const simple = parts[parts.length - 1];
    if (simple.startsWith(".")) {
      return simple
        .slice(1)
        .split(".")
        .every((cls) => this.classList.contains(cls));
    }
    if (simple.startsWith("#")) return this.id === simple.slice(1);
    return this.tagName.toLowerCase() === simple.toLowerCase();
  }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    if (selector.includes(",")) {
      const selectors = selector
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const results = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (selectors.some((sel) => child.matches(sel))) results.push(child);
          walk(child);
        }
      };
      walk(this);
      return results;
    }
    const parts = selector.trim().split(/\s+/);
    const results = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (parts.length === 1) {
          if (child.matches(parts[0])) results.push(child);
        } else if (child.matches(parts[parts.length - 1])) {
          let anc = child.parentNode;
          let matched = false;
          while (anc && anc !== this.parentNode) {
            if (anc.matches(parts[0])) {
              matched = true;
              break;
            }
            anc = anc.parentNode;
          }
          if (matched) results.push(child);
        }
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

function createMiniDocument() {
  const docListeners = new Map();
  const doc = {
    title: "",
    activeElement: null,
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
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      const set = docListeners.get(type);
      if (set) set.delete(fn);
    },
    dispatchKeyDown(key, opts = {}) {
      const ev = {
        type: "keydown",
        key,
        shiftKey: !!opts.shiftKey,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
      };
      const set = docListeners.get("keydown");
      if (set) {
        for (const fn of [...set]) fn(ev);
      }
      return ev;
    },
    docListenerCount(type) {
      return (docListeners.get(type) || new Set()).size;
    },
  };
  doc.body = new MiniElement("body", doc);
  const sidebar = doc.createElement("nav");
  sidebar.id = "sidebar";
  const content = doc.createElement("main");
  content.id = "content";
  const toastStack = doc.createElement("div");
  toastStack.id = "toastStack";
  const modalRoot = doc.createElement("div");
  modalRoot.id = "modalRoot";
  doc.body.append(sidebar, content, toastStack, modalRoot);
  return { doc, sidebar, content, toastStack, modalRoot };
}

// ── Tests ──

test("settings.css contrast tokens meet WCAG 2.1 AA (>= 4.5:1) in light and dark modes and keep focus outlines", () => {
  const css = fs.readFileSync(path.join(SRC_DIR, "settings.css"), "utf8");
  const lightMatch = /:root\s*\{([\s\S]*?)\n\}/.exec(css);
  const darkMatch =
    /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([\s\S]*?)\n\s*\}\s*\}/.exec(css);
  assert.ok(lightMatch, "light :root block should exist");
  assert.ok(darkMatch, "dark :root block should exist");

  const light = parseRootTokens(lightMatch[1]);
  const dark = { ...light, ...parseRootTokens(darkMatch[1]) };

  assert.equal(
    light["--accent"],
    "#d97757",
    "decorative --accent brand token should remain #d97757"
  );
  assert.equal(light["--text-tertiary"], "#66666c");
  assert.equal(dark["--text-tertiary"], "#91919b");
  assert.equal(light["--accent-text"], "#b04a28");
  assert.equal(dark["--accent-text"], "#e5896b");
  assert.equal(light["--accent-solid"], "#b04a28");

  // Tertiary text >= 4.5:1 on all primary surfaces in light & dark modes
  for (const bgKey of ["--sidebar-bg", "--bg", "--panel-bg"]) {
    const lightRatio = contrastRatio(hexToRgb(light["--text-tertiary"]), hexToRgb(light[bgKey]));
    assert.ok(
      lightRatio >= 4.5,
      `light --text-tertiary on ${bgKey} = ${lightRatio.toFixed(2)}:1 (< 4.5)`
    );
    const darkRatio = contrastRatio(hexToRgb(dark["--text-tertiary"]), hexToRgb(dark[bgKey]));
    assert.ok(
      darkRatio >= 4.5,
      `dark --text-tertiary on ${bgKey} = ${darkRatio.toFixed(2)}:1 (< 4.5)`
    );
  }

  // Solid accent button contrast with #ffffff
  const white = [255, 255, 255];
  assert.ok(contrastRatio(white, hexToRgb(light["--accent-solid"])) >= 4.5);
  assert.ok(contrastRatio(white, hexToRgb(light["--accent-solid-hover"])) >= 4.5);

  // Accent text on panel & soft-btn.accent tinted background in light & dark modes
  const accentRgb = hexToRgb(light["--accent"]);
  const lightSoftBg = blendOver(accentRgb, 0.1, hexToRgb(light["--panel-bg"]));
  const darkSoftBg = blendOver(accentRgb, 0.1, hexToRgb(dark["--panel-bg"]));
  assert.ok(contrastRatio(hexToRgb(light["--accent-text"]), hexToRgb(light["--panel-bg"])) >= 4.5);
  assert.ok(contrastRatio(hexToRgb(light["--accent-text"]), lightSoftBg) >= 4.5);
  assert.ok(contrastRatio(hexToRgb(dark["--accent-text"]), hexToRgb(dark["--panel-bg"])) >= 4.5);
  assert.ok(contrastRatio(hexToRgb(dark["--accent-text"]), darkSoftBg) >= 4.5);

  // Wiring checks
  assert.match(css, /\.about-check-update-btn\s*\{[^}]*background:\s*var\(--accent-solid\);/);
  assert.match(
    css,
    /\.about-check-update-btn:hover\s*\{\s*background:\s*var\(--accent-solid-hover\);/
  );
  assert.match(css, /\.soft-btn\.accent\s*\{[^}]*color:\s*var\(--accent-text\);/);
  assert.match(
    css,
    /\.theme-detail-back:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring-width\)\s+solid\s+var\(--focus-ring-color\);[^}]*outline-offset:\s*var\(--focus-ring-offset\);/
  );
  assert.doesNotMatch(css, /\.theme-detail-back:focus-visible\s*\{[^}]*outline:\s*none;/);
  assert.match(
    css,
    /\.anim-override-thumb:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring-width\)\s+solid\s+var\(--focus-ring-color\);/
  );
  assert.match(
    css,
    /\.anim-override-drawer-preview:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring-width\)\s+solid\s+var\(--focus-ring-color\);/
  );
  assert.match(
    css,
    /\.remote-ssh-card-select:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring-width\)\s+solid\s+var\(--focus-ring-color\);/
  );
});

test("asset picker modal reuses showSettingsDialog ARIA, traps Tab, closes on Escape, restores focus, and patches in place on polling", async () => {
  const { doc, modalRoot } = createMiniDocument();
  let pollCallback = null;
  let pollCleared = 0;

  const assets = [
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
  const card = {
    id: "state:idle",
    slotType: "state",
    sectionId: "idle",
    stateKey: "idle",
    triggerKind: "idle",
    currentFile: "clawd-idle.svg",
    currentFileUrl: "file:///a.svg",
    currentFilePreviewUrl: "file:///a.svg",
    bindingLabel: "states.idle[0]",
    transition: { in: 150, out: 150 },
    supportsAutoReturn: false,
    supportsDuration: false,
  };
  let overridesData = {
    theme: { id: "clawd", name: "Clawd" },
    assets: [...assets],
    sections: [{ id: "idle", cards: [card] }],
    cards: [card],
    sounds: [],
  };

  const context = {
    console,
    document: doc,
    navigator: { platform: "Linux" },
    URL,
    requestAnimationFrame: (cb) => {
      cb();
      return 1;
    },
    setInterval: (cb) => {
      pollCallback = cb;
      return 42;
    },
    clearInterval: () => {
      pollCleared += 1;
      pollCallback = null;
    },
    setTimeout,
    clearTimeout,
    window: {
      settingsAPI: {
        getAnimationOverridesData: () => Promise.resolve(overridesData),
        openThemeAssetsDir: () => Promise.resolve({ status: "ok" }),
        previewAnimationOverride: () => Promise.resolve({ status: "ok" }),
        command: () => Promise.resolve({ status: "ok" }),
      },
    },
  };
  context.globalThis = context;
  vm.createContext(context);
  for (const file of [
    "shortcut-actions.js",
    "language-picker.js",
    "settings-size-slider.js",
    "settings-i18n.js",
    "settings-anim-overrides-merge.js",
    ...require("./helpers/settings-ui-core-scripts").SETTINGS_UI_CORE_SCRIPTS,
    "settings-tab-anim-overrides.js",
  ]) {
    vm.runInContext(fs.readFileSync(path.join(SRC_DIR, file), "utf8"), context);
  }

  const core = context.ClawdSettingsCore;
  core.state.snapshot = { lang: "en", theme: "clawd" };
  core.runtime.animationOverridesData = overridesData;
  core.runtime.animOverridesSubtab = "animations";
  context.ClawdSettingsTabAnimOverrides.init(core);

  // Render the tab and inspect thumb + bigPreview button semantics
  const panel = doc.createElement("section");
  doc.body.appendChild(panel);
  core.runtime.expandedOverrideRowIds.add(card.id);
  core.tabs.animOverrides.render(panel, core);

  const thumb = panel.querySelector(".anim-override-thumb");
  const bigPreview = panel.querySelector(".anim-override-drawer-preview");
  assert.equal(thumb.tagName, "BUTTON");
  assert.equal(thumb.type, "button");
  assert.ok(thumb.getAttribute("aria-label"), "thumb should have localized aria-label");
  assert.equal(bigPreview.tagName, "BUTTON");
  assert.equal(bigPreview.type, "button");
  assert.ok(bigPreview.getAttribute("aria-label"), "bigPreview should have localized aria-label");

  // Open the asset picker from the opener button so focus restoration can be verified
  const openerBtn = panel.querySelector(".anim-override-summary-change");
  assert.ok(openerBtn);
  openerBtn.focus();
  assert.equal(doc.activeElement, openerBtn);
  openerBtn.click();

  const modal = modalRoot.querySelector(".asset-picker-modal");
  assert.ok(modal, "asset picker modal should render");
  assert.equal(modal.getAttribute("role"), "dialog");
  assert.equal(modal.getAttribute("aria-modal"), "true");
  const labelledBy = modal.getAttribute("aria-labelledby");
  assert.ok(labelledBy, "modal should set aria-labelledby");
  const heading = modal.querySelector(`#${labelledBy}`);
  assert.ok(heading && heading.tagName === "H2");
  assert.ok(modal.contains(doc.activeElement), "initial focus should move inside dialog");

  // Verify Tab and Shift+Tab trap focus inside the modal
  const allButtons = modal.querySelectorAll("button").filter((b) => !b.disabled);
  assert.ok(allButtons.length >= 4);
  allButtons[allButtons.length - 1].focus();
  doc.dispatchKeyDown("Tab");
  assert.ok(doc.activeElement === allButtons[0], "Tab from last control wraps to first");
  doc.dispatchKeyDown("Tab", { shiftKey: true });
  assert.ok(
    doc.activeElement === allButtons[allButtons.length - 1],
    "Shift+Tab from first wraps to last"
  );

  // Focus a specific asset list item, scroll the list, and simulate a 1500 ms polling update
  const list = modal.querySelector(".asset-picker-list");
  list.scrollTop = 72;
  const secondItem = modal.querySelectorAll(".asset-picker-item")[1];
  secondItem.focus();
  assert.equal(doc.activeElement.dataset.assetName, "clawd-work.svg");

  overridesData = {
    ...overridesData,
    assets: [
      ...assets,
      {
        name: "clawd-new.svg",
        fileUrl: "file:///c.svg",
        previewImageUrl: "file:///c.svg",
        cycleMs: 800,
        cycleStatus: "measured",
      },
    ],
  };
  assert.equal(typeof pollCallback, "function", "polling should be active");
  pollCallback();
  await new Promise((r) => setImmediate(r));

  assert.ok(
    modalRoot.querySelector(".asset-picker-modal") === modal,
    "polling should patch modal in place without rebuilding"
  );
  assert.equal(modal.querySelectorAll(".asset-picker-item").length, 3);
  assert.equal(list.scrollTop, 72, "polling patch should preserve list scrollTop");
  assert.equal(
    doc.activeElement.dataset.assetName,
    "clawd-work.svg",
    "polling patch should preserve focused asset item"
  );

  // Simulate removing the focused asset on next poll: focus should fall back to selected item inside modal
  overridesData = {
    ...overridesData,
    assets: [assets[0]],
  };
  pollCallback();
  await new Promise((r) => setImmediate(r));
  assert.ok(modalRoot.querySelector(".asset-picker-modal") === modal);
  assert.equal(
    doc.activeElement.dataset.assetName,
    "clawd-idle.svg",
    "removing focused asset moves focus to surviving selected item"
  );

  // Escape closes the modal, stops polling, and restores focus to openerBtn
  const escEv = doc.dispatchKeyDown("Escape");
  assert.equal(escEv.defaultPrevented, true);
  assert.equal(modalRoot.children.length, 0, "modal should close on Escape");
  assert.equal(core.runtime.assetPicker.state, null);
  assert.ok(pollCleared >= 1, "polling timer should be cleared on close");
  assert.ok(doc.activeElement === openerBtn, "focus should return to opener button on close");
});

test("Remote SSH profile card uses a non-nested native button trigger with aria-expanded", () => {
  const { doc } = createMiniDocument();
  const context = {
    console,
    document: doc,
    window: {
      settingsAPI: {
        remoteSshListStatuses: () => Promise.resolve({ status: "ok", statuses: [] }),
        onRemoteSshStatus: () => {},
        onRemoteSshDeployProgress: () => {},
      },
    },
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(
    fs.readFileSync(path.join(SRC_DIR, "settings-tab-remote-ssh.js"), "utf8"),
    context
  );

  const profile = {
    id: "ssh-1",
    label: "Build Server",
    host: "build.internal",
    remoteForwardPort: 23333,
    lastDeployedAt: Date.now(),
  };
  let renderCount = 0;
  const parent = doc.createElement("main");
  const core = {
    state: { snapshot: { remoteSsh: { profiles: [profile] } }, activeTab: "remote-ssh" },
    tabs: {},
    helpers: {
      t: (k) => k,
      buildButton: (opts) => {
        const b = doc.createElement("button");
        b.type = "button";
        b.disabled = !!opts.disabled;
        b.textContent = opts.labelKey || opts.label || "";
        return b;
      },
      setButtonState() {},
      buildTextInput: () => doc.createElement("input"),
      buildSwitch: () => ({ setState() {} }),
      buildSettingsSelect: () => ({ element: doc.createElement("select") }),
    },
    ops: {
      requestRender() {
        renderCount += 1;
        parent.innerHTML = "";
        core.tabs["remote-ssh"].render(parent);
      },
      showToast() {},
    },
  };
  context.ClawdSettingsTabRemoteSsh.init(core);
  core.tabs["remote-ssh"].render(parent);

  const card = parent.querySelector(".remote-ssh-card");
  assert.ok(card);
  const selectBtn = card.querySelector(".remote-ssh-card-select");
  assert.ok(selectBtn, "card should contain .remote-ssh-card-select trigger");
  assert.equal(selectBtn.tagName, "BUTTON");
  assert.equal(selectBtn.type, "button");
  assert.equal(selectBtn.getAttribute("aria-expanded"), "false");
  assert.ok(
    selectBtn.querySelector(".remote-ssh-card-meta"),
    "select button should wrap .remote-ssh-card-meta"
  );

  // Ensure no nested buttons exist inside selectBtn and Connect button is a sibling in .remote-ssh-card-actions
  assert.equal(
    selectBtn.querySelectorAll("button").length,
    0,
    "must not nest buttons inside select button"
  );
  const actions = card.querySelector(".remote-ssh-card-actions");
  assert.ok(actions);
  assert.equal(actions.parentNode, card);
  assert.equal(selectBtn.parentNode, card);
  assert.equal(actions.querySelectorAll("button").length, 1);

  // Activating selectBtn toggles selection and updates aria-expanded
  selectBtn.click();
  assert.equal(renderCount, 1);
  const updatedSelectBtn = parent.querySelector(".remote-ssh-card-select");
  assert.equal(updatedSelectBtn.getAttribute("aria-expanded"), "true");
  assert.ok(
    parent.querySelector(".remote-ssh-detail"),
    "selecting card should show profile detail"
  );
});

test("settings bootstrap shows initial status indicator, localized i18n keys, and error fallback with working Retry", async () => {
  // 1. Verify settings.html has initial role="status" loading indicator
  const html = fs.readFileSync(path.join(SRC_DIR, "settings.html"), "utf8");
  assert.match(html, /role="status"/);

  // 2. Verify all 7 locales define the new bootstrap i18n keys
  const i18nCtx = {};
  i18nCtx.globalThis = i18nCtx;
  vm.runInNewContext(fs.readFileSync(path.join(SRC_DIR, "settings-i18n.js"), "utf8"), i18nCtx);
  const strings = i18nCtx.ClawdSettingsI18n.STRINGS;
  const requiredKeys = [
    "settingsBootstrapLoading",
    "settingsBootstrapErrorTitle",
    "settingsBootstrapErrorDetail",
    "settingsBootstrapRetry",
  ];
  for (const lang of ["en", "zh", "zh-TW", "ko", "ja", "pt-BR", "es"]) {
    assert.ok(strings[lang], `locale ${lang} should exist`);
    for (const key of requiredKeys) {
      assert.ok(
        typeof strings[lang][key] === "string" && strings[lang][key].trim().length > 0,
        `${lang}.${key} must be a non-empty string`
      );
    }
  }

  // 3. Simulate rejected getSnapshot() followed by successful Retry in settings-renderer.js
  const { doc, content } = createMiniDocument();
  let attempt = 0;
  let bootstrapApplied = null;
  const noopTab = { init() {} };

  const context = {
    console: { warn() {}, error() {}, log() {} },
    document: doc,
    window: {
      addEventListener() {},
      settingsAPI: {
        getSnapshot: () => {
          attempt += 1;
          if (attempt === 1) return Promise.reject(new Error("IPC offline"));
          return Promise.resolve({ lang: "en", theme: "clawd" });
        },
        getPetTintOptions: () => Promise.resolve([]),
        getPetAccessoryOptions: () => Promise.resolve([]),
        getPetMouthAccessoryOptions: () => Promise.resolve([]),
      },
    },
    ClawdSettingsCore: {
      state: { activeTab: "general", snapshot: {} },
      runtime: { about: {} },
      tabs: {},
      helpers: {
        t: (key) => strings.en[key] || key,
        escapeHtml: (s) => String(s),
        buildTabs: () => ({
          element: doc.createElement("div"),
          panels: new Map(),
          setValue() {},
          dispose() {},
        }),
      },
      ops: {
        installRenderHooks() {},
        restoreNavigationState() {},
        clearMountedControls() {},
        applyBootstrap(snap) {
          bootstrapApplied = snap;
          content.innerHTML = "";
          const ready = doc.createElement("div");
          ready.className = "settings-ready";
          content.appendChild(ready);
        },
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
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(SRC_DIR, "settings-renderer.js"), "utf8"), context);

  // Immediately after sync startup, loading status should be shown
  assert.ok(
    content.querySelector(".settings-bootstrap-loading"),
    "loading indicator should render during startup"
  );
  assert.equal(content.querySelector(".settings-bootstrap-loading").getAttribute("role"), "status");

  // Wait for initial rejected getSnapshot() to settle
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const alertPanel = content.querySelector(".settings-bootstrap-error");
  assert.ok(alertPanel, "error fallback panel should render on getSnapshot() rejection");
  assert.equal(alertPanel.getAttribute("role"), "alert");
  const retryBtn = alertPanel.querySelector(".settings-bootstrap-retry");
  assert.ok(retryBtn && retryBtn.tagName === "BUTTON" && retryBtn.type === "button");
  assert.equal(retryBtn.textContent, "Retry");
  assert.equal(bootstrapApplied, null);

  // Click Retry -> succeeds and renders Settings UI
  retryBtn.click();
  assert.ok(
    content.querySelector(".settings-bootstrap-loading"),
    "clicking Retry should show loading state again"
  );
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(attempt, 2);
  assert.deepEqual(bootstrapApplied, { lang: "en", theme: "clawd" });
  assert.ok(
    content.querySelector(".settings-ready"),
    "Settings UI should render after successful retry"
  );
});
