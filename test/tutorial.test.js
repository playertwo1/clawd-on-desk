"use strict";

const assert = require("node:assert");
const EventEmitter = require("node:events");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const { describe, it } = require("node:test");

const TUTORIAL_MODULE_PATH = require.resolve("../src/tutorial");
const TUTORIAL_RENDERER_PATH = path.join(__dirname, "..", "src", "tutorial-renderer.js");
const TUTORIAL_HTML_PATH = path.join(__dirname, "..", "src", "tutorial.html");

function loadTutorialWithElectron(fakeElectron) {
  delete require.cache[TUTORIAL_MODULE_PATH];
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request) {
    if (request === "electron") return fakeElectron;
    return originalLoad.apply(this, arguments);
  };
  try {
    return require("../src/tutorial");
  } finally {
    Module._load = originalLoad;
  }
}

function createHarness(ctxOverrides = {}) {
  let createdWindow = null;
  const sends = [];

  const nativeTheme = new EventEmitter();
  nativeTheme.shouldUseDarkColors = false;

  // Records every ipcMain registration so tests can drive the handlers/listeners.
  const handlers = new Map(); // invoke channels (handle)
  const listeners = new Map(); // send channels (on)
  const ipcMain = {
    handle: (channel, fn) => handlers.set(channel, fn),
    removeHandler: (channel) => handlers.delete(channel),
    on: (channel, fn) => listeners.set(channel, fn),
    removeAllListeners: (channel) => listeners.delete(channel),
  };

  class FakeBrowserWindow {
    constructor(opts) {
      this.opts = opts;
      this.destroyed = false;
      this.shown = false;
      this.minimized = false;
      this.backgroundColors = [opts.backgroundColor];
      this.onceCallbacks = new Map();
      this.onCallbacks = new Map();
      this.loadedFile = null;
      this.webContents = {
        isDestroyed: () => false,
        once: (event, cb) => this.webContents.onceCallbacks.set(event, cb),
        onceCallbacks: new Map(),
        send: (channel, payload) => sends.push({ channel, payload }),
        setZoomFactor: () => {},
      };
      createdWindow = this;
    }
    isDestroyed() { return this.destroyed; }
    isMinimized() { return this.minimized; }
    restore() { this.minimized = false; }
    show() { this.shown = true; }
    focus() {}
    setMenuBarVisibility() {}
    loadFile(file) { this.loadedFile = file; }
    setBackgroundColor(color) { this.backgroundColors.push(color); }
    setTitle(title) { this.title = title; }
    once(event, cb) { this.onceCallbacks.set(event, cb); }
    on(event, cb) { this.onCallbacks.set(event, cb); }
    close() {
      const onClose = this.onCallbacks.get("close");
      if (onClose) onClose();
      this.destroyed = true;
      const onClosed = this.onCallbacks.get("closed");
      if (onClosed) onClosed();
    }
    emit(event) {
      const cb = this.onceCallbacks.get(event);
      if (cb) cb();
    }
    emitWebContents(event) {
      const cb = this.webContents.onceCallbacks.get(event);
      if (cb) cb();
    }
  }

  const screen = {
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
  };

  const calls = {
    installAgent: [],
    uninstallAgent: [],
    registerShortcut: [],
    resetShortcut: [],
    markSeen: 0,
    openSettingsTab: [],
    setLang: [],
  };
  const ctx = {
    t: (key) => key,
    getI18n: () => ({ tutorialWelcomeTitle: "Welcome to Clawd on Desk" }),
    getLang: () => "en",
    getLangs: () => ["en", "zh", "ja"],
    getHeroSrc: () => "data:image/png;base64,hero",
    getDoneHeroSvg: () => "<svg id=\"done-hero\"></svg>",
    setLang: (lang) => { calls.setLang.push(lang); },
    getShortcutsSummary: () => [{ id: "permissionAllow", label: "Allow", accelerator: "CommandOrControl+Shift+Y" }],
    getAgentOnboardingState: () => ({ install: [{ agentId: "gemini-cli", label: "Gemini CLI", iconUrl: "file:///icons/gemini-cli.png" }], cleanup: [], active: [] }),
    installAgent: (agentId) => { calls.installAgent.push(agentId); return Promise.resolve({ status: "ok" }); },
    uninstallAgent: (agentId) => { calls.uninstallAgent.push(agentId); return Promise.resolve({ status: "ok" }); },
    registerShortcut: (payload) => { calls.registerShortcut.push(payload); return Promise.resolve({ status: "ok" }); },
    resetShortcut: (payload) => { calls.resetShortcut.push(payload); return Promise.resolve({ status: "ok" }); },
    openSettingsTab: (tab) => { calls.openSettingsTab.push(tab); },
    markTutorialSeen: () => { calls.markSeen += 1; },
    iconPath: "/icon.png",
    ...ctxOverrides,
  };

  const initTutorial = loadTutorialWithElectron({
    BrowserWindow: FakeBrowserWindow,
    nativeTheme,
    ipcMain,
    screen,
  });
  const tutorial = initTutorial(ctx);

  return {
    tutorial,
    ctx,
    calls,
    nativeTheme,
    handlers,
    listeners,
    sends,
    getCreatedWindow: () => createdWindow,
  };
}

describe("tutorial window shell", () => {
  it("uses the shared custom language picker in the welcome step", () => {
    const renderer = fs.readFileSync(TUTORIAL_RENDERER_PATH, "utf8");
    const html = fs.readFileSync(TUTORIAL_HTML_PATH, "utf8");

    assert.ok(renderer.includes("createLanguagePicker"));
    assert.ok(renderer.includes("LANG_LABELS"));
    assert.ok(renderer.includes("api.setLang(next)"));
    assert.ok(renderer.includes("languagePickerControl.dispose()"));
    assert.ok(renderer.includes("mountedLanguagePicker.ensureVisible()"));
    assert.ok(!renderer.includes("<select"));
    assert.ok(!renderer.includes("lang-select"));
    assert.ok(html.includes(`href="language-picker.css"`));
    assert.ok(html.includes(`src="language-picker.js"`));
    assert.match(html, /\.body\.step-welcome \{[^}]*padding:\s*18px 26px 234px;[^}]*scrollbar-width:\s*none;/s);
    assert.match(html, /\.body\.step-welcome::-webkit-scrollbar \{[^}]*width:\s*0;[^}]*height:\s*0;/);
    assert.doesNotMatch(html, /\.step-welcome \.welcome \{[^}]*transform:/);
    assert.match(html, /id="body" data-language-picker-boundary/);
    assert.match(html, /\.body\.step-welcome \{[^}]*overflow-y: auto;[^}]*align-items: safe center;/s);
    assert.match(html, /\.step-welcome \.language-picker \{[^}]*width:\s*160px;/s);
    assert.match(html, /\.step-welcome \.language-picker-option \{[^}]*white-space:\s*nowrap;/s);
    assert.match(html, /style-src 'self' 'unsafe-inline'/);
  });

  it("opens a centered, framed window and loads tutorial.html", () => {
    const h = createHarness();
    h.tutorial.open();
    const win = h.getCreatedWindow();
    assert.ok(win, "a window is created");
    assert.match(win.loadedFile, /tutorial\.html$/);
    assert.strictEqual(win.opts.modal, undefined);
    assert.strictEqual(win.opts.icon, "/icon.png");
    // centered on a 1280x800 work area for the 720x700 default
    assert.strictEqual(win.opts.width, 720);
    assert.strictEqual(win.opts.height, 700);
    assert.strictEqual(win.opts.x, Math.round((1280 - 720) / 2));
  });

  it("registers all tutorial IPC channels on open", () => {
    const h = createHarness();
    h.tutorial.open();
    assert.ok(h.handlers.has("tutorial:get-state"));
    assert.ok(h.handlers.has("tutorial:install-agent"));
    assert.ok(h.handlers.has("tutorial:uninstall-agent"));
    assert.ok(h.handlers.has("tutorial:register-shortcut"));
    assert.ok(h.handlers.has("tutorial:reset-shortcut"));
    assert.ok(h.listeners.has("tutorial:open-settings-tab"));
    assert.ok(h.listeners.has("tutorial:open-shortcuts"));
    assert.ok(h.listeners.has("tutorial:finish"));
    assert.ok(h.listeners.has("tutorial:mark-seen"));
  });

  it("pushes the full state payload after the page loads", () => {
    const h = createHarness();
    h.tutorial.open();
    h.getCreatedWindow().emitWebContents("did-finish-load");
    const stateSend = h.sends.find((s) => s.channel === "tutorial:state");
    assert.ok(stateSend, "state is pushed on load");
    assert.strictEqual(stateSend.payload.lang, "en");
    assert.deepStrictEqual(stateSend.payload.langs, ["en", "zh", "ja"]);
    assert.strictEqual(stateSend.payload.heroSrc, "data:image/png;base64,hero");
    assert.strictEqual(stateSend.payload.doneHeroSvg, "<svg id=\"done-hero\"></svg>");
    assert.deepStrictEqual(stateSend.payload.agents.install, [{
      agentId: "gemini-cli",
      label: "Gemini CLI",
      iconUrl: "file:///icons/gemini-cli.png",
    }]);
    assert.strictEqual(stateSend.payload.shortcuts[0].accelerator, "CommandOrControl+Shift+Y");
  });

  it("set-lang routes to ctx.setLang and re-pushes state", () => {
    const h = createHarness();
    h.tutorial.open();
    h.getCreatedWindow().emitWebContents("did-finish-load");
    const before = h.sends.filter((s) => s.channel === "tutorial:state").length;
    h.listeners.get("tutorial:set-lang")({}, "zh");
    assert.deepStrictEqual(h.calls.setLang, ["zh"]);
    const after = h.sends.filter((s) => s.channel === "tutorial:state").length;
    assert.strictEqual(after, before + 1, "state re-pushed after language change");
  });

  it("refreshes the native title when the selected language changes", () => {
    let lang = "en";
    const titles = { en: "Welcome to Clawd on Desk", zh: "欢迎使用 Clawd on Desk" };
    const h = createHarness({
      t: (key) => key === "tutorialWindowTitle" ? titles[lang] : key,
      setLang: (value) => { lang = value; h.calls.setLang.push(value); },
    });

    h.tutorial.open();
    assert.strictEqual(h.getCreatedWindow().opts.title, titles.en);
    h.listeners.get("tutorial:set-lang")({}, "zh");
    assert.strictEqual(h.getCreatedWindow().title, titles.zh);
  });

  it("get-state handler returns the live state", () => {
    const h = createHarness();
    h.tutorial.open();
    const state = h.handlers.get("tutorial:get-state")();
    assert.strictEqual(state.i18n.tutorialWelcomeTitle, "Welcome to Clawd on Desk");
  });

  it("install-agent routes to ctx.installAgent and re-pushes state", async () => {
    const h = createHarness();
    h.tutorial.open();
    h.getCreatedWindow().emitWebContents("did-finish-load");
    const before = h.sends.filter((s) => s.channel === "tutorial:state").length;
    const result = await h.handlers.get("tutorial:install-agent")({}, "gemini-cli");
    assert.deepStrictEqual(h.calls.installAgent, ["gemini-cli"]);
    assert.strictEqual(result.status, "ok");
    const after = h.sends.filter((s) => s.channel === "tutorial:state").length;
    assert.strictEqual(after, before + 1, "state re-pushed after install");
  });

  it("open-shortcuts routes to ctx.openSettingsTab('shortcuts')", () => {
    const h = createHarness();
    h.tutorial.open();
    h.listeners.get("tutorial:open-shortcuts")({});
    assert.deepStrictEqual(h.calls.openSettingsTab, ["shortcuts"]);
  });

  it("shortcut edits route to ctx commands and re-push state", async () => {
    const h = createHarness();
    h.tutorial.open();
    h.getCreatedWindow().emitWebContents("did-finish-load");
    const before = h.sends.filter((s) => s.channel === "tutorial:state").length;
    const registerPayload = { actionId: "permissionAllow", accelerator: "CommandOrControl+Shift+U" };
    const registerResult = await h.handlers.get("tutorial:register-shortcut")({}, registerPayload);
    assert.deepStrictEqual(h.calls.registerShortcut, [registerPayload]);
    assert.strictEqual(registerResult.status, "ok");
    const resetPayload = { actionId: "permissionAllow" };
    const resetResult = await h.handlers.get("tutorial:reset-shortcut")({}, resetPayload);
    assert.deepStrictEqual(h.calls.resetShortcut, [resetPayload]);
    assert.strictEqual(resetResult.status, "ok");
    const after = h.sends.filter((s) => s.channel === "tutorial:state").length;
    assert.strictEqual(after, before + 2, "state re-pushed after each shortcut command");
  });

  it("finish marks seen and closes the window", () => {
    const h = createHarness();
    h.tutorial.open();
    const win = h.getCreatedWindow();
    h.listeners.get("tutorial:finish")({});
    assert.ok(h.calls.markSeen >= 1, "tutorial marked seen on finish");
    assert.strictEqual(win.isDestroyed(), true, "window closed on finish");
  });

  it("marks seen when the window is closed via the OS chrome", () => {
    const h = createHarness();
    h.tutorial.open();
    h.calls.markSeen = 0;
    h.getCreatedWindow().close();
    assert.strictEqual(h.calls.markSeen, 1, "OS close counts as seen");
  });

  it("reuses the existing window and re-sends state on a second open", () => {
    const h = createHarness();
    h.tutorial.open();
    const first = h.getCreatedWindow();
    first.minimized = true;
    const before = h.sends.filter((s) => s.channel === "tutorial:state").length;
    h.tutorial.open();
    assert.strictEqual(h.getCreatedWindow(), first, "same window instance reused");
    assert.strictEqual(first.minimized, false, "minimized window restored");
    const after = h.sends.filter((s) => s.channel === "tutorial:state").length;
    assert.strictEqual(after, before + 1, "state re-sent on reopen");
  });

  it("close() before open is a no-op", () => {
    const h = createHarness();
    assert.doesNotThrow(() => h.tutorial.close());
  });

  it("syncs background color on native theme change", () => {
    const h = createHarness();
    h.tutorial.open();
    const win = h.getCreatedWindow();
    assert.strictEqual(win.opts.backgroundColor, "#f5f5f7");
    h.nativeTheme.shouldUseDarkColors = true;
    h.nativeTheme.emit("updated");
    assert.ok(win.backgroundColors.includes("#1c1c1f"), "dark background applied on theme change");
  });

  it("syncLocalization pushes fresh state, dictionary, and native title for external language changes", () => {
    // Reproduces the review-reported gap: when the language changes through
    // Settings (not the tutorial's own picker), the centralized language
    // effect must push fresh renderer state — not just the native title — so
    // the tutorial body, buttons, and document.title follow the new language.
    let lang = "en";
    const titles = { en: "Welcome to Clawd on Desk", zh: "欢迎使用 Clawd on Desk" };
    const i18nByLang = {
      en: { tutorialWelcomeTitle: "Welcome to Clawd on Desk" },
      zh: { tutorialWelcomeTitle: "欢迎使用 Clawd on Desk" },
    };
    const h = createHarness({
      t: (key) => (key === "tutorialWindowTitle" ? titles[lang] : key),
      getLang: () => lang,
      getI18n: () => i18nByLang[lang],
    });

    h.tutorial.open();
    h.getCreatedWindow().emitWebContents("did-finish-load");
    const before = h.sends.filter((s) => s.channel === "tutorial:state").length;

    // Simulate the external path: Settings/tray → effect → syncLocalization.
    lang = "zh";
    h.tutorial.syncLocalization();

    const stateSends = h.sends.filter((s) => s.channel === "tutorial:state");
    assert.strictEqual(stateSends.length, before + 1, "state pushed once for external change");
    const last = stateSends[stateSends.length - 1];
    assert.strictEqual(last.payload.lang, "zh", "state carries the new lang");
    assert.strictEqual(
      last.payload.i18n.tutorialWelcomeTitle,
      "欢迎使用 Clawd on Desk",
      "state carries the new dictionary",
    );
    assert.strictEqual(h.getCreatedWindow().title, titles.zh, "native title updated to new language");
  });

  it("tutorial:set-lang does not double-push state when the language effect fires synchronously", () => {
    // The tutorial's own language picker calls ctx.setLang, which in production
    // synchronously triggers the centralized effect (syncWindowTitles →
    // syncLocalization). The re-entrancy guard must suppress that effect-driven
    // push so the picker handler's own syncLocalization is the only one.
    let lang = "en";
    const titles = { en: "Welcome to Clawd on Desk", zh: "欢迎使用 Clawd on Desk" };
    const h = createHarness({
      t: (key) => (key === "tutorialWindowTitle" ? titles[lang] : key),
      getLang: () => lang,
      setLang: (value) => {
        lang = value;
        h.calls.setLang.push(value);
        // Simulate the settings-controller firing the centralized effect.
        h.tutorial.syncLocalization();
      },
    });

    h.tutorial.open();
    h.getCreatedWindow().emitWebContents("did-finish-load");
    const before = h.sends.filter((s) => s.channel === "tutorial:state").length;

    h.listeners.get("tutorial:set-lang")({}, "zh");

    assert.deepStrictEqual(h.calls.setLang, ["zh"]);
    const after = h.sends.filter((s) => s.channel === "tutorial:state").length;
    assert.strictEqual(after, before + 1, "state pushed exactly once despite synchronous effect");
    assert.strictEqual(h.getCreatedWindow().title, titles.zh, "native title updated");
  });
});

describe("tutorial accessibility, focus management, and error recovery", () => {
  const vm = require("node:vm");
  const { i18n } = require("../src/i18n");
  const LANGUAGE_PICKER_CSS_PATH = path.join(__dirname, "..", "src", "language-picker.css");

  function parseCssCustomProps(cssText) {
    const props = {};
    for (const m of cssText.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
      props[m[1]] = m[2].trim();
    }
    return props;
  }

  function parseColor(value) {
    const hex = /^#([0-9a-f]{6})$/i.exec(value);
    if (hex) {
      const h = hex[1];
      return {
        rgb: [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)],
        alpha: 1,
      };
    }
    const rgba = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([0-9.]+)\s*)?\)$/i.exec(value);
    if (rgba) {
      return {
        rgb: [Number(rgba[1]), Number(rgba[2]), Number(rgba[3])],
        alpha: rgba[4] == null ? 1 : Number(rgba[4]),
      };
    }
    throw new Error(`Unsupported color token format: ${value}`);
  }

  function blendRgb(fg, bg, alpha) {
    return fg.map((c, i) => c * alpha + bg[i] * (1 - alpha));
  }

  function relativeLuminance(rgb) {
    const [r, g, b] = rgb.map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  function contrastRatio(rgb1, rgb2) {
    const l1 = relativeLuminance(rgb1);
    const l2 = relativeLuminance(rgb2);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }

  function createRendererDomHarness(options = {}) {
    const rendererSource = fs.readFileSync(TUTORIAL_RENDERER_PATH, "utf8");
    const shortcutActionsSource = fs.readFileSync(
      path.join(__dirname, "..", "src", "shortcut-actions.js"),
      "utf8",
    );

    class FakeClassList {
      constructor(owner) { this.owner = owner; }
      values() { return new Set(String(this.owner.className || "").split(/\s+/).filter(Boolean)); }
      write(values) { this.owner.className = Array.from(values).join(" "); }
      add(...names) { const v = this.values(); names.forEach((n) => v.add(n)); this.write(v); }
      remove(...names) { const v = this.values(); names.forEach((n) => v.delete(n)); this.write(v); }
      toggle(name, force) {
        const v = this.values();
        const next = force == null ? !v.has(name) : !!force;
        if (next) v.add(name); else v.delete(name);
        this.write(v);
        return next;
      }
      contains(name) { return this.values().has(name); }
    }

    class FakeText {
      constructor(value) { this.textContent = String(value == null ? "" : value); this.parentNode = null; }
    }

    const doc = {
      title: "",
      activeElement: null,
      body: null,
    };

    class FakeEl {
      constructor(tag) {
        this.tagName = String(tag || "div").toUpperCase();
        this.children = [];
        this.parentNode = null;
        this.attributes = {};
        this.eventListeners = new Map();
        this.style = {};
        this._className = "";
        this._textContent = "";
        this._innerHTML = "";
        this.disabled = false;
        this.checked = false;
        this.isConnected = false;
        this.classList = new FakeClassList(this);
      }
      get className() { return this._className; }
      set className(v) { this._className = String(v == null ? "" : v); }
      get textContent() {
        return this._textContent + this.children.map((c) => c.textContent || "").join("");
      }
      set textContent(v) {
        for (const c of this.children) detachTree(c);
        this._textContent = String(v == null ? "" : v);
        this.children = [];
      }
      set innerHTML(v) {
        for (const c of this.children) detachTree(c);
        this._innerHTML = String(v == null ? "" : v);
        this.children = [];
      }
      get innerHTML() { return this._innerHTML; }
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        if (this.isConnected) attachTree(child);
        return child;
      }
      setAttribute(name, value) {
        const str = String(value == null ? "" : value);
        this.attributes[name] = str;
        if (name === "class") this.className = str;
        if (name === "disabled") this.disabled = true;
        if (name === "checked") this.checked = true;
      }
      removeAttribute(name) {
        delete this.attributes[name];
        if (name === "disabled") this.disabled = false;
        if (name === "checked") this.checked = false;
      }
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
      }
      addEventListener(type, cb) {
        const list = this.eventListeners.get(type) || [];
        list.push(cb);
        this.eventListeners.set(type, list);
      }
      dispatchEvent(event = {}) {
        const payload = { ...event, target: event.target || this };
        for (const cb of this.eventListeners.get(payload.type) || []) cb(payload);
      }
      focus() {
        if (!this.disabled && this.isConnected) doc.activeElement = this;
      }
      closest(selector) {
        const attrMatch = /^\[([a-z0-9-]+)\]$/i.exec(selector);
        let cur = this;
        while (cur) {
          if (attrMatch && cur.getAttribute && cur.getAttribute(attrMatch[1]) != null) return cur;
          cur = cur.parentNode;
        }
        return null;
      }
      querySelector(selector) {
        return findFirst(this, (n) => matchesSimpleSelector(n, selector));
      }
    }

    function attachTree(node) {
      if (!node || typeof node !== "object") return;
      node.isConnected = true;
      for (const child of node.children || []) attachTree(child);
    }

    function detachTree(node) {
      if (!node || typeof node !== "object") return;
      if (doc.activeElement === node) doc.activeElement = doc.body;
      node.isConnected = false;
      for (const child of node.children || []) detachTree(child);
    }

    function matchesSimpleSelector(node, selector) {
      if (!node || !node.tagName) return false;
      if (selector.startsWith(".")) return node.classList.contains(selector.slice(1));
      const attrEq = /^\[([a-z0-9-]+)="([^"]*)"\]$/i.exec(selector);
      if (attrEq) return node.getAttribute(attrEq[1]) === attrEq[2];
      return node.tagName.toLowerCase() === selector.toLowerCase();
    }

    function findAll(node, predicate, out = []) {
      if (!node) return out;
      if (predicate(node)) out.push(node);
      for (const child of node.children || []) findAll(child, predicate, out);
      return out;
    }

    function findFirst(node, predicate) {
      if (!node) return null;
      if (predicate(node)) return node;
      for (const child of node.children || []) {
        const hit = findFirst(child, predicate);
        if (hit) return hit;
      }
      return null;
    }

    const docBody = new FakeEl("body");
    docBody.isConnected = true;
    const stepsEl = new FakeEl("header");
    const bodyEl = new FakeEl("main");
    const footerEl = new FakeEl("footer");
    docBody.appendChild(stepsEl);
    docBody.appendChild(bodyEl);
    docBody.appendChild(footerEl);
    doc.body = docBody;
    doc.activeElement = docBody;

    const roots = new Map([["steps", stepsEl], ["body", bodyEl], ["footer", footerEl]]);
    const docListeners = new Map();
    const stateListeners = new Set();

    doc.createElement = (tag) => new FakeEl(tag);
    doc.createTextNode = (v) => new FakeText(v);
    doc.getElementById = (id) => roots.get(id) || null;
    doc.querySelector = (sel) => docBody.querySelector(sel);
    doc.addEventListener = (type, cb) => {
      const list = docListeners.get(type) || [];
      list.push(cb);
      docListeners.set(type, list);
    };

    const api = {
      getState: options.getState || (() => Promise.resolve(options.state)),
      installAgent: options.installAgent,
      uninstallAgent: options.uninstallAgent,
      registerShortcut: options.registerShortcut,
      resetShortcut: options.resetShortcut,
      setLang: options.setLang || (() => {}),
      openSettingsTab: options.openSettingsTab || (() => {}),
      finish: options.finish || (() => {}),
      onState: (cb) => {
        stateListeners.add(cb);
        return () => stateListeners.delete(cb);
      },
    };

    const context = {
      console: { warn: () => {}, log: () => {}, error: () => {} },
      document: doc,
      Promise,
      setTimeout,
      clearTimeout,
      ClawdLanguagePicker: {
        createLanguagePicker: () => {
          const wrap = new FakeEl("div");
          const trigger = new FakeEl("button");
          trigger.className = "language-picker-trigger";
          wrap.appendChild(trigger);
          return { element: wrap, dispose() {}, ensureVisible() {} };
        },
      },
      tutorialAPI: api,
      addEventListener: () => {},
    };
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    if (options.loadShortcutActions !== false) {
      vm.runInContext(shortcutActionsSource, context);
    }
    vm.runInContext(rendererSource, context);

    return {
      doc,
      stepsEl,
      bodyEl,
      footerEl,
      findAll,
      findFirst,
      emitState: (nextState) => {
        for (const cb of stateListeners) cb(nextState);
      },
      dispatchDocumentKeydown: (event) => {
        const payload = { preventDefault() {}, stopPropagation() {}, ...event };
        for (const cb of docListeners.get("keydown") || []) cb(payload);
      },
      clickPrimary: () => {
        const btn = findFirst(footerEl, (n) => n.classList && n.classList.contains("btn-primary"));
        assert.ok(btn, "primary button should exist");
        btn.dispatchEvent({ type: "click" });
      },
    };
  }

  it("meets WCAG 2.1 AA (>= 4.5:1) contrast for all light and dark pairings in tutorial.html and language-picker.css", () => {
    const html = fs.readFileSync(TUTORIAL_HTML_PATH, "utf8");
    const pickerCss = fs.readFileSync(LANGUAGE_PICKER_CSS_PATH, "utf8");

    const lightBlock = html.match(/:root\s*\{([\s\S]*?)\}/);
    const darkBlock = html.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([\s\S]*?)\}\s*\}/);
    assert.ok(lightBlock, "light :root block should exist");
    assert.ok(darkBlock, "dark :root block should exist");

    const lightTokens = parseCssCustomProps(lightBlock[1]);
    const darkTokens = { ...lightTokens, ...parseCssCustomProps(darkBlock[1]) };

    function verifyTheme(themeName, tokens) {
      const bg = parseColor(tokens["--bg"]).rgb;
      const surface = parseColor(tokens["--surface"]).rgb;
      const surfaceAlt = parseColor(tokens["--surface-alt"]).rgb;
      const panelHead = blendRgb(surface, surfaceAlt, 0.88);
      const text = parseColor(tokens["--text"]).rgb;
      const muted = parseColor(tokens["--muted"]).rgb;
      const subtle = parseColor(tokens["--subtle"]).rgb;
      const accent = parseColor(tokens["--accent"]).rgb;
      const accentHover = parseColor(tokens["--accent-hover"]).rgb;
      const accentText = parseColor(tokens["--accent-text"]).rgb;
      const warn = parseColor(tokens["--warn"]).rgb;
      const warnHover = parseColor(tokens["--warn-hover"]).rgb;
      const warnText = parseColor(tokens["--warn-text"]).rgb;
      const ok = parseColor(tokens["--ok"]).rgb;
      const info = parseColor(tokens["--info"]).rgb;
      const danger = parseColor(tokens["--danger"]).rgb;

      const okBg = parseColor(tokens["--ok-bg"]);
      const infoBg = parseColor(tokens["--info-bg"]);
      const warnBg = parseColor(tokens["--warn-bg"]);
      const dangerBg = parseColor(tokens["--danger-bg"]);

      const pairings = [
        [".btn-primary / .ag-panel-action.install", accentText, accent],
        [".btn-primary:hover / .install:hover", accentText, accentHover],
        [".ag-panel-action.cleanup", warnText, warn],
        [".ag-panel-action.cleanup:hover", warnText, warnHover],
        [".hint", subtle, bg],
        [".fcard .plat", subtle, surfaceAlt],
        [".step-sub / muted on bg", muted, bg],
        [".ag-panel-desc / muted on panel head", muted, panelHead],
        [".ag-tag.ok", ok, blendRgb(okBg.rgb, surface, okBg.alpha)],
        [".ag-notice.ok", ok, blendRgb(okBg.rgb, bg, okBg.alpha)],
        [".ag-tag.info", info, blendRgb(infoBg.rgb, surface, infoBg.alpha)],
        [".inline-link", info, bg],
        [".ag-tag.warn", warn, blendRgb(warnBg.rgb, surface, warnBg.alpha)],
        [".ag-notice.warn", warn, blendRgb(warnBg.rgb, bg, warnBg.alpha)],
        [".ag-notice.error", danger, blendRgb(dangerBg.rgb, bg, dangerBg.alpha)],
        [".sc-status.error", danger, surface],
        [".sc-status.recording", accent, surface],
        [".sc-status.ok", ok, surface],
        [".language-picker-option.selected", text, blendRgb(accent, surface, 0.14)],
      ];

      for (const [label, fg, bgRgb] of pairings) {
        const ratio = contrastRatio(fg, bgRgb);
        assert.ok(
          ratio >= 4.5,
          `${themeName} ${label} contrast ${ratio.toFixed(2)}:1 must be >= 4.5:1`,
        );
      }
    }

    verifyTheme("light", lightTokens);
    verifyTheme("dark", darkTokens);

    // Selected language picker option must use high-contrast text (compatible with Settings & Dashboard).
    assert.match(
      pickerCss,
      /\.language-picker-option\.selected\s*\{[^}]*color:\s*var\(--text-primary,\s*var\(--text\)\);/,
    );
    const settingsLightSelected = contrastRatio(
      parseColor("#18181b").rgb,
      blendRgb(parseColor("#d97757").rgb, parseColor("#ffffff").rgb, 0.14),
    );
    const settingsDarkSelected = contrastRatio(
      parseColor("#f4f4f5").rgb,
      blendRgb(parseColor("#d97757").rgb, parseColor("#232327").rgb, 0.14),
    );
    assert.ok(settingsLightSelected >= 4.5, `Settings light selected option ${settingsLightSelected.toFixed(2)}:1 >= 4.5:1`);
    assert.ok(settingsDarkSelected >= 4.5, `Settings dark selected option ${settingsDarkSelected.toFixed(2)}:1 >= 4.5:1`);
  });

  it("exposes semantic landmarks and high-contrast :focus-visible + forced-colors rules in tutorial.html", () => {
    const html = fs.readFileSync(TUTORIAL_HTML_PATH, "utf8");
    assert.match(html, /<header class="steps" id="steps"><\/header>/);
    assert.match(html, /<main class="body" id="body" data-language-picker-boundary><\/main>/);
    assert.match(html, /<footer class="footer" id="footer"><\/footer>/);
    for (const selector of [".btn", ".ag-panel-action", ".sc-btn", ".ag-check", ".startup-error-retry", ".inline-link"]) {
      assert.ok(html.includes(`${selector}:focus-visible`), `expected ${selector}:focus-visible rule`);
    }
    assert.match(html, /@media\s*\(forced-colors:\s*active\)[\s\S]*outline-color:\s*Highlight;/);
  });

  it("renders one h1 per step, nested h2 headings, labeled progressbar, and moves focus to h1 on step navigation", async () => {
    const h = createRendererDomHarness({
      state: {
        i18n: i18n.en,
        lang: "en",
        langs: ["en", "zh"],
        heroSrc: "data:image/png;base64,hero",
        doneHeroSvg: "<svg></svg>",
        platform: "linux",
        shortcuts: [
          { id: "permissionAllow", label: "Allow", accelerator: "CommandOrControl+Shift+Y", defaultAccelerator: "CommandOrControl+Shift+Y" },
        ],
        agents: {
          install: [{ agentId: "codex", label: "Codex" }],
          cleanup: [],
          active: [{ agentId: "claude-code", label: "Claude Code" }],
        },
      },
    });
    await new Promise((r) => setImmediate(r));

    for (let stepIdx = 0; stepIdx < 5; stepIdx++) {
      const h1s = h.findAll(h.bodyEl, (n) => n.tagName === "H1");
      assert.strictEqual(h1s.length, 1, `step ${stepIdx + 1} should have exactly one <h1>`);
      assert.strictEqual(h1s[0].getAttribute("tabindex"), "-1");
      const h3s = h.findAll(h.bodyEl, (n) => n.tagName === "H3");
      assert.strictEqual(h3s.length, 0, `step ${stepIdx + 1} should not skip to <h3>`);

      const track = h.findFirst(h.stepsEl, (n) => n.getAttribute && n.getAttribute("role") === "progressbar");
      assert.ok(track, "progressbar should exist");
      assert.strictEqual(track.getAttribute("aria-label"), "Setup progress");
      assert.strictEqual(track.getAttribute("aria-valuetext"), `Step ${stepIdx + 1} of 5`);
      assert.strictEqual(track.getAttribute("aria-valuenow"), String(stepIdx + 1));

      if (stepIdx > 0) {
        assert.strictEqual(h.doc.activeElement, h1s[0], `step ${stepIdx + 1} navigation should focus <h1>`);
      }
      if (stepIdx < 4) h.clickPrimary();
    }
  });

  it("preserves checkbox focus on toggle and coalesces mid-batch tutorial:state pushes during runAgentBatch", async () => {
    let installCalls = 0;
    const state = {
      i18n: i18n.en,
      lang: "en",
      langs: ["en"],
      heroSrc: "",
      doneHeroSvg: "",
      platform: "linux",
      shortcuts: [],
      agents: {
        install: [
          { agentId: "codex", label: "Codex" },
          { agentId: "gemini-cli", label: "Gemini CLI" },
        ],
        cleanup: [],
        active: [],
      },
    };

    const h = createRendererDomHarness({
      state,
      installAgent: async (agentId) => {
        installCalls += 1;
        // Simulate src/tutorial.js pushing tutorial:state after each agent install.
        const remaining = state.agents.install.filter((a) => a.agentId !== agentId);
        state.agents.install = remaining;
        state.agents.active.push({ agentId, label: agentId });
        h.emitState(JSON.parse(JSON.stringify(state)));
        return { status: "ok" };
      },
    });
    await new Promise((r) => setImmediate(r));
    h.clickPrimary(); // Move to step 2 (agents)

    const checkboxes = h.findAll(h.bodyEl, (n) => n.classList && n.classList.contains("ag-check"));
    assert.strictEqual(checkboxes.length, 2);
    const firstCheckbox = checkboxes[0];
    firstCheckbox.focus();
    firstCheckbox.checked = false;
    firstCheckbox.dispatchEvent({ type: "change" });

    // Checkbox node must remain the exact same connected node and keep focus.
    assert.strictEqual(h.doc.activeElement, firstCheckbox, "checkbox toggle must keep focus on checkbox");
    assert.strictEqual(firstCheckbox.isConnected, true);

    // Persistent live regions must exist on the agents step.
    const notice = h.findFirst(h.bodyEl, (n) => n.classList && n.classList.contains("ag-notice"));
    assert.strictEqual(notice.getAttribute("role"), "status");
    assert.strictEqual(notice.getAttribute("aria-live"), "polite");
    const busyBadges = h.findAll(h.bodyEl, (n) => n.classList && n.classList.contains("ag-row-busy"));
    assert.strictEqual(busyBadges.length, 2);
    assert.strictEqual(busyBadges[0].getAttribute("role"), "status");

    // Re-select both and run batch install; mid-batch state push must be coalesced until completion.
    firstCheckbox.checked = true;
    firstCheckbox.dispatchEvent({ type: "change" });
    const actionBtn = h.findFirst(h.bodyEl, (n) => n.classList && n.classList.contains("ag-panel-action"));
    actionBtn.focus();
    actionBtn.dispatchEvent({ type: "click" });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    assert.strictEqual(installCalls, 2);
    assert.notStrictEqual(h.doc.activeElement, h.doc.body, "batch completion must not drop focus to document.body");
    const finalNotice = h.findFirst(h.bodyEl, (n) => n.classList && n.classList.contains("ag-notice"));
    assert.match(finalNotice.textContent, /Done\./);
  });

  it("preserves focus and updates live status in place during shortcut recording and reset without raw errors", async () => {
    let currentAccel = "CommandOrControl+Shift+U";
    const h = createRendererDomHarness({
      state: {
        i18n: i18n.en,
        lang: "en",
        langs: ["en"],
        heroSrc: "",
        doneHeroSvg: "",
        platform: "linux",
        shortcuts: [
          {
            id: "permissionAllow",
            label: "Allow",
            accelerator: currentAccel,
            defaultAccelerator: "CommandOrControl+Shift+Y",
          },
        ],
        agents: { install: [], cleanup: [], active: [] },
      },
      registerShortcut: async () => { throw new Error("E_INTERNAL_IPC_EXPLODED"); },
      resetShortcut: async () => {
        currentAccel = "CommandOrControl+Shift+Y";
        h.emitState({
          i18n: i18n.en,
          lang: "en",
          langs: ["en"],
          heroSrc: "",
          doneHeroSvg: "",
          platform: "linux",
          shortcuts: [
            {
              id: "permissionAllow",
              label: "Allow",
              accelerator: currentAccel,
              defaultAccelerator: "CommandOrControl+Shift+Y",
            },
          ],
          agents: { install: [], cleanup: [], active: [] },
        });
        return { status: "ok" };
      },
    });
    await new Promise((r) => setImmediate(r));
    h.clickPrimary(); // agents
    h.clickPrimary(); // shortcuts

    const statusNode = h.findFirst(h.bodyEl, (n) => n.classList && n.classList.contains("sc-status"));
    assert.ok(statusNode, "persistent .sc-status live region should exist");
    assert.strictEqual(statusNode.getAttribute("role"), "status");

    const editBtn = h.findFirst(h.bodyEl, (n) => n.getAttribute && n.getAttribute("data-focus-key") === "sc-edit:permissionAllow");
    editBtn.focus();
    editBtn.dispatchEvent({ type: "click" });
    assert.notStrictEqual(h.doc.activeElement, h.doc.body, "entering recording mode must not drop focus to body");
    assert.strictEqual(statusNode.isConnected, true, ".sc-status node should be patched in place");

    // Trigger commit that throws raw internal error; UI must show localized copy, never raw err.message.
    h.dispatchDocumentKeydown({ key: "K", code: "KeyK", ctrlKey: true, shiftKey: true });
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(statusNode.getAttribute("role"), "alert");
    assert.doesNotMatch(statusNode.textContent, /E_INTERNAL_IPC_EXPLODED/);
    assert.strictEqual(statusNode.textContent, i18n.en.tutorialShortcutSaveFailed);

    // Cancel with Escape -> focus returns to Change button.
    h.dispatchDocumentKeydown({ key: "Escape", code: "Escape" });
    assert.strictEqual(h.doc.activeElement, editBtn, "canceling recording should restore focus to Change button");

    // Reset shortcut -> Reset becomes disabled (now at default), so focus falls back to Change button, not body.
    const resetBtn = h.findFirst(h.bodyEl, (n) => n.getAttribute && n.getAttribute("data-focus-key") === "sc-reset:permissionAllow");
    resetBtn.focus();
    resetBtn.dispatchEvent({ type: "click" });
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(resetBtn.disabled, true);
    assert.strictEqual(h.doc.activeElement, editBtn, "resetting shortcut should move focus to Change button instead of body");
  });

  it("renders a localized startup error with a working Retry button when api.getState rejects, and localizes missing agent APIs", async () => {
    let attempts = 0;
    const h = createRendererDomHarness({
      getState: () => {
        attempts += 1;
        if (attempts === 1) return Promise.reject(new Error("IPC_CHANNEL_DEAD"));
        return Promise.resolve({
          i18n: i18n.en,
          lang: "en",
          langs: ["en"],
          heroSrc: "",
          doneHeroSvg: "",
          platform: "linux",
          shortcuts: [],
          agents: {
            install: [{ agentId: "codex", label: "Codex" }],
            cleanup: [],
            active: [],
          },
        });
      },
      // Omit installAgent to verify localized error copy instead of "install not wired".
    });
    await new Promise((r) => setImmediate(r));

    const alertBanner = h.findFirst(h.bodyEl, (n) => n.getAttribute && n.getAttribute("role") === "alert");
    assert.ok(alertBanner, "startup failure should render an alert banner");
    assert.doesNotMatch(alertBanner.textContent, /IPC_CHANNEL_DEAD/);
    const retryBtn = h.findFirst(h.bodyEl, (n) => n.classList && n.classList.contains("startup-error-retry"));
    assert.ok(retryBtn, "startup failure should render a Retry button");

    retryBtn.dispatchEvent({ type: "click" });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(attempts, 2);
    assert.strictEqual(h.findFirst(h.bodyEl, (n) => n.classList && n.classList.contains("startup-error")), null);

    // Move to agents step and trigger install without api.installAgent wired.
    h.clickPrimary();
    const actionBtn = h.findFirst(h.bodyEl, (n) => n.classList && n.classList.contains("ag-panel-action"));
    actionBtn.dispatchEvent({ type: "click" });
    await new Promise((r) => setImmediate(r));
    const notice = h.findFirst(h.bodyEl, (n) => n.classList && n.classList.contains("ag-notice"));
    assert.strictEqual(notice.getAttribute("role"), "alert");
    assert.doesNotMatch(notice.textContent, /install not wired/i);
    assert.ok(notice.textContent.includes(i18n.en.tutorialAgentsInstallUnavailable));
  });
});
