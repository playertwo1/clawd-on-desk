"use strict";

const assert = require("node:assert");
const EventEmitter = require("node:events");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const vm = require("node:vm");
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
      const wcListeners = new Map();
      const zoomFactorCalls = [];
      const cssCalls = [];
      this.webContents = {
        isDestroyed: () => false,
        once: (event, cb) => this.webContents.onceCallbacks.set(event, cb),
        on: (event, cb) => {
          const list = wcListeners.get(event) || [];
          list.push(cb);
          wcListeners.set(event, list);
        },
        onceCallbacks: new Map(),
        send: (channel, payload) => sends.push({ channel, payload }),
        setZoomFactor: (factor) => zoomFactorCalls.push(factor),
        insertCSS: (css) => {
          cssCalls.push(css);
          return Promise.resolve(`key-${cssCalls.length}`);
        },
        removeInsertedCSS: () => Promise.resolve(),
        zoomFactorCalls,
        cssCalls,
      };
      createdWindow = this;
    }
    isDestroyed() {
      return this.destroyed;
    }
    isMinimized() {
      return this.minimized;
    }
    restore() {
      this.minimized = false;
    }
    show() {
      this.shown = true;
    }
    focus() {}
    setMenuBarVisibility() {}
    loadFile(file) {
      this.loadedFile = file;
    }
    setBackgroundColor(color) {
      this.backgroundColors.push(color);
    }
    setTitle(title) {
      this.title = title;
    }
    once(event, cb) {
      this.onceCallbacks.set(event, cb);
    }
    on(event, cb) {
      this.onCallbacks.set(event, cb);
    }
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
    getDoneHeroSvg: () => '<svg id="done-hero"></svg>',
    setLang: (lang) => {
      calls.setLang.push(lang);
    },
    getShortcutsSummary: () => [
      { id: "permissionAllow", label: "Allow", accelerator: "CommandOrControl+Shift+Y" },
    ],
    getAgentOnboardingState: () => ({
      install: [
        { agentId: "gemini-cli", label: "Gemini CLI", iconUrl: "file:///icons/gemini-cli.png" },
      ],
      cleanup: [],
      active: [],
    }),
    installAgent: (agentId) => {
      calls.installAgent.push(agentId);
      return Promise.resolve({ status: "ok" });
    },
    uninstallAgent: (agentId) => {
      calls.uninstallAgent.push(agentId);
      return Promise.resolve({ status: "ok" });
    },
    registerShortcut: (payload) => {
      calls.registerShortcut.push(payload);
      return Promise.resolve({ status: "ok" });
    },
    resetShortcut: (payload) => {
      calls.resetShortcut.push(payload);
      return Promise.resolve({ status: "ok" });
    },
    openSettingsTab: (tab) => {
      calls.openSettingsTab.push(tab);
    },
    markTutorialSeen: () => {
      calls.markSeen += 1;
    },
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
    assert.match(
      html,
      /\.body\.step-welcome \{[^}]*padding:\s*18px 26px 234px;[^}]*scrollbar-width:\s*none;/s
    );
    assert.match(
      html,
      /\.body\.step-welcome::-webkit-scrollbar \{[^}]*width:\s*0;[^}]*height:\s*0;/
    );
    assert.doesNotMatch(html, /\.step-welcome \.welcome \{[^}]*transform:/);
    assert.match(html, /id="body" data-language-picker-boundary/);
    assert.match(
      html,
      /\.body\.step-welcome \{[^}]*overflow-y: auto;[^}]*align-items: safe center;/s
    );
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
    assert.strictEqual(stateSend.payload.doneHeroSvg, '<svg id="done-hero"></svg>');
    assert.deepStrictEqual(stateSend.payload.agents.install, [
      {
        agentId: "gemini-cli",
        label: "Gemini CLI",
        iconUrl: "file:///icons/gemini-cli.png",
      },
    ]);
    assert.strictEqual(stateSend.payload.shortcuts[0].accelerator, "CommandOrControl+Shift+Y");
  });

  it("applies 200% text scale via per-document CSS zoom without changing shared zoomFactor", async () => {
    let scale = 2.0;
    const h = createHarness({ getTextScale: () => scale });
    h.tutorial.open();
    const win = h.getCreatedWindow();
    win.emitWebContents("did-finish-load");
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepStrictEqual(win.webContents.zoomFactorCalls, [1]);
    assert.deepStrictEqual(win.webContents.cssCalls, [
      ":root { zoom: 2 !important; --clawd-text-zoom: 2; }",
    ]);

    scale = 1.5;
    h.tutorial.applyTextScaleToWindow();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(win.webContents.zoomFactorCalls, [1, 1]);
    assert.strictEqual(
      win.webContents.cssCalls.at(-1),
      ":root { zoom: 1.5 !important; --clawd-text-zoom: 1.5; }"
    );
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
      t: (key) => (key === "tutorialWindowTitle" ? titles[lang] : key),
      setLang: (value) => {
        lang = value;
        h.calls.setLang.push(value);
      },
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

  it("shortcut edits route to ctx commands and re-push state", async () => {
    const h = createHarness();
    h.tutorial.open();
    h.getCreatedWindow().emitWebContents("did-finish-load");
    const before = h.sends.filter((s) => s.channel === "tutorial:state").length;
    const registerPayload = {
      actionId: "permissionAllow",
      accelerator: "CommandOrControl+Shift+U",
    };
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
      "state carries the new dictionary"
    );
    assert.strictEqual(
      h.getCreatedWindow().title,
      titles.zh,
      "native title updated to new language"
    );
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

  it("gives the tutorial step progressbar a localized accessible name in all locales", () => {
    const renderer = fs.readFileSync(TUTORIAL_RENDERER_PATH, "utf8");
    const { i18n, SUPPORTED_LANGS } = require("../src/i18n");

    assert.match(
      renderer,
      /class:\s*"step-track"[\s\S]*?role:\s*"progressbar"[\s\S]*?"aria-label":\s*i18n\("tutorialProgressLabel",\s*"Tutorial progress"\)[\s\S]*?"aria-valuemin":\s*"1"[\s\S]*?"aria-valuemax":\s*String\(STEPS\.length\)[\s\S]*?"aria-valuenow":\s*String\(step \+ 1\)/
    );
    for (const lang of SUPPORTED_LANGS) {
      assert.strictEqual(
        typeof i18n[lang].tutorialProgressLabel,
        "string",
        `${lang} missing tutorialProgressLabel`
      );
      assert.ok(
        i18n[lang].tutorialProgressLabel.trim().length > 0,
        `${lang} empty tutorialProgressLabel`
      );
    }
  });
});

function createRendererHarness(initialState, apiOverrides = {}) {
  const rendererSource = fs.readFileSync(TUTORIAL_RENDERER_PATH, "utf8");

  class FakeClassList {
    constructor(owner) {
      this.owner = owner;
    }
    values() {
      return new Set(
        String(this.owner.className || "")
          .split(/\s+/)
          .filter(Boolean)
      );
    }
    write(values) {
      this.owner.className = Array.from(values).join(" ");
    }
    add(...names) {
      const v = this.values();
      for (const n of names) v.add(n);
      this.write(v);
    }
    remove(...names) {
      const v = this.values();
      for (const n of names) v.delete(n);
      this.write(v);
    }
    contains(name) {
      return this.values().has(name);
    }
  }

  class FakeTextNode {
    constructor(value) {
      this.textContent = String(value == null ? "" : value);
      this.parentNode = null;
    }
  }

  class FakeElement {
    constructor(tagName) {
      this.tagName = String(tagName || "div").toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attributes = {};
      this.eventListeners = new Map();
      this.style = {};
      this._className = "";
      this._textContent = "";
      this._innerHTML = "";
      this.checked = false;
      this.disabled = false;
      this.classList = new FakeClassList(this);
    }
    get className() {
      return this._className;
    }
    set className(value) {
      this._className = String(value == null ? "" : value);
    }
    get textContent() {
      return this._textContent + this.children.map((c) => c.textContent || "").join("");
    }
    set textContent(value) {
      this._textContent = String(value == null ? "" : value);
      this.children = [];
    }
    get innerHTML() {
      return this._innerHTML;
    }
    set innerHTML(value) {
      this._innerHTML = String(value == null ? "" : value);
      this.children = [];
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    setAttribute(name, value) {
      const str = String(value == null ? "" : value);
      this.attributes[name] = str;
      if (name === "class") this.className = str;
      if (name === "checked") this.checked = true;
      if (name === "disabled") this.disabled = true;
    }
    getAttribute(name) {
      return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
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
    click() {
      if (this.disabled) return;
      this.dispatchEvent({ type: "click" });
    }
    focus(options) {
      if (this.disabled) return;
      doc.activeElement = this;
      focusCalls.push({ node: this, options: options || null });
    }
  }

  function findAll(node, pred, out = []) {
    if (pred(node)) out.push(node);
    for (const child of node.children || []) findAll(child, pred, out);
    return out;
  }

  const shortcutActionsModule = require("../src/shortcut-actions");
  const focusCalls = [];
  const announcements = [];
  const docListeners = new Map();
  const bodyEl = new FakeElement("body");
  const roots = new Map([
    ["steps", new FakeElement("div")],
    ["body", new FakeElement("div")],
    ["footer", new FakeElement("div")],
  ]);
  const stateListeners = new Set();
  const calls = {
    installAgent: [],
    uninstallAgent: [],
    registerShortcut: [],
    resetShortcut: [],
    openSettingsTab: [],
    finish: 0,
  };
  const api = {
    getState: () => Promise.resolve(initialState),
    onState: (cb) => {
      stateListeners.add(cb);
      return () => stateListeners.delete(cb);
    },
    installAgent: async (id) => {
      calls.installAgent.push(id);
      return { status: "ok" };
    },
    uninstallAgent: async (id) => {
      calls.uninstallAgent.push(id);
      return { status: "ok" };
    },
    registerShortcut: async (payload) => {
      calls.registerShortcut.push(payload);
      return { status: "ok" };
    },
    resetShortcut: async (payload) => {
      calls.resetShortcut.push(payload);
      return { status: "ok" };
    },
    openSettingsTab: (tab) => {
      calls.openSettingsTab.push(tab);
    },
    finish: () => {
      calls.finish += 1;
    },
    ...apiOverrides,
  };
  const doc = {
    title: "",
    body: bodyEl,
    activeElement: bodyEl,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (val) => new FakeTextNode(val),
    getElementById: (id) => roots.get(id) || null,
    addEventListener: (type, cb) => {
      const list = docListeners.get(type) || [];
      list.push(cb);
      docListeners.set(type, list);
    },
    dispatchEvent: (event = {}) => {
      const payload = {
        preventDefault() {},
        stopPropagation() {},
        ...event,
      };
      for (const cb of docListeners.get(payload.type) || []) cb(payload);
    },
  };
  const context = {
    console,
    document: doc,
    Promise,
    setTimeout,
    clearTimeout,
    ClawdShortcutActions: shortcutActionsModule,
    ClawdLiveAnnouncer: {
      announce: (text, options) => {
        announcements.push({ text, options: options || null });
        return true;
      },
    },
    ClawdLanguagePicker: {
      createLanguagePicker: () => ({ element: new FakeElement("div"), dispose() {} }),
    },
    tutorialAPI: api,
    addEventListener: () => {},
  };
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "..", "src", "document-lang.js"), "utf8"),
    context,
    { filename: "src/document-lang.js" }
  );
  vm.runInContext(rendererSource, context, { filename: "src/tutorial-renderer.js" });

  const steps = roots.get("steps");
  const body = roots.get("body");
  const footer = roots.get("footer");
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  return {
    doc,
    steps,
    body,
    footer,
    calls,
    focusCalls,
    announcements,
    flush,
    pushState: (next) => {
      for (const cb of stateListeners) cb(next);
    },
    findAll,
    stepClass: () => body.className,
    primaryButton: () =>
      findAll(footer, (n) => n.classList && n.classList.contains("btn-primary"))[0],
    backButton: () =>
      findAll(
        footer,
        (n) => n.getAttribute && n.getAttribute("data-focus-key") === "footer:back"
      )[0],
    skipForNowButton: () =>
      findAll(footer, (n) => n.classList && n.classList.contains("btn-skip-step"))[0],
    footerButtons: () => findAll(footer, (n) => n.tagName === "BUTTON"),
  };
}

describe("tutorial renderer step 2 unified connect and state-aware step 5", () => {
  it("removes Enable selected from install panel while keeping Disconnect selected in cleanup panel", async () => {
    const h = createRendererHarness({
      lang: "en",
      langs: ["en"],
      i18n: {},
      agents: {
        install: [
          { agentId: "claude-code", label: "Claude Code" },
          { agentId: "cursor", label: "Cursor" },
        ],
        cleanup: [{ agentId: "old-tool", label: "Old Tool" }],
        active: [],
      },
      shortcuts: [],
    });
    await h.flush();

    h.primaryButton().click(); // welcome -> agents
    assert.strictEqual(h.stepClass(), "body step-agents");

    const installActions = h.findAll(
      h.body,
      (n) =>
        n.classList && n.classList.contains("ag-panel-action") && n.classList.contains("install")
    );
    const cleanupActions = h.findAll(
      h.body,
      (n) =>
        n.classList && n.classList.contains("ag-panel-action") && n.classList.contains("cleanup")
    );
    assert.strictEqual(
      installActions.length,
      0,
      "install panel header should not render Enable selected"
    );
    assert.strictEqual(
      cleanupActions.length,
      1,
      "cleanup panel header should keep Disconnect selected"
    );
    assert.strictEqual(h.primaryButton().textContent, "Connect 2 tools & Continue");
    assert.ok(
      h.skipForNowButton(),
      "Skip for now button should render when install items are selected"
    );
  });

  it("updates step 2 primary label and Skip for now visibility as checkboxes toggle", async () => {
    const h = createRendererHarness({
      lang: "en",
      langs: ["en"],
      i18n: {},
      agents: {
        install: [
          { agentId: "claude-code", label: "Claude Code" },
          { agentId: "cursor", label: "Cursor" },
        ],
        cleanup: [],
        active: [],
      },
      shortcuts: [],
    });
    await h.flush();
    h.primaryButton().click(); // welcome -> agents

    assert.strictEqual(h.primaryButton().textContent, "Connect 2 tools & Continue");
    assert.ok(h.skipForNowButton());

    // Uncheck first tool -> 1 selected
    let checkboxes = h.findAll(h.body, (n) => n.classList && n.classList.contains("ag-check"));
    checkboxes[0].checked = false;
    checkboxes[0].dispatchEvent({ type: "change", target: checkboxes[0] });
    assert.strictEqual(h.primaryButton().textContent, "Connect 1 tool & Continue");
    assert.ok(h.skipForNowButton());

    // Uncheck second tool -> 0 selected
    checkboxes = h.findAll(h.body, (n) => n.classList && n.classList.contains("ag-check"));
    checkboxes[1].checked = false;
    checkboxes[1].dispatchEvent({ type: "change", target: checkboxes[1] });
    assert.strictEqual(h.primaryButton().textContent, "Continue");
    assert.strictEqual(
      h.skipForNowButton(),
      undefined,
      "Skip for now hides when nothing is selected"
    );
  });

  it("connects all selected tools, disables footer while busy, and advances to step 3 on success", async () => {
    let resolveFirst;
    let resolveSecond;
    const firstPromise = new Promise((r) => {
      resolveFirst = r;
    });
    const secondPromise = new Promise((r) => {
      resolveSecond = r;
    });
    const installed = [];

    const h = createRendererHarness(
      {
        lang: "en",
        langs: ["en"],
        i18n: {},
        agents: {
          install: [
            { agentId: "claude-code", label: "Claude Code" },
            { agentId: "cursor", label: "Cursor" },
          ],
          cleanup: [],
          active: [],
        },
        shortcuts: [],
      },
      {
        installAgent: (id) => {
          installed.push(id);
          return id === "claude-code" ? firstPromise : secondPromise;
        },
      }
    );
    await h.flush();
    h.primaryButton().click(); // welcome -> agents

    h.primaryButton().click(); // start connect & continue
    assert.strictEqual(h.stepClass(), "body step-agents");
    assert.strictEqual(h.primaryButton().textContent, "Connecting…");
    for (const btn of h.footerButtons()) {
      assert.strictEqual(
        btn.disabled,
        true,
        `footer button "${btn.textContent}" should be disabled while busy`
      );
    }

    // Main pushes state after first install completes while second is still running.
    resolveFirst({ status: "ok" });
    h.pushState({
      lang: "en",
      langs: ["en"],
      i18n: {},
      agents: {
        install: [{ agentId: "cursor", label: "Cursor" }],
        cleanup: [],
        active: [{ agentId: "claude-code", label: "Claude Code" }],
      },
      shortcuts: [],
    });
    await h.flush();
    assert.strictEqual(h.primaryButton().textContent, "Connecting…");

    resolveSecond({ status: "ok" });
    await h.flush();

    assert.deepStrictEqual(installed, ["claude-code", "cursor"]);
    assert.strictEqual(
      h.stepClass(),
      "body step-shortcuts",
      "advances to step 3 when all installs succeed"
    );
    for (const btn of h.footerButtons()) {
      assert.strictEqual(btn.disabled, false, "footer buttons re-enabled after install completes");
    }
  });

  it("stays on step 2, clears busy state, and displays error notice on partial install failure", async () => {
    const installed = [];
    const h = createRendererHarness(
      {
        lang: "en",
        langs: ["en"],
        i18n: {},
        agents: {
          install: [
            { agentId: "claude-code", label: "Claude Code" },
            { agentId: "cursor", label: "Cursor" },
          ],
          cleanup: [],
          active: [],
        },
        shortcuts: [],
      },
      {
        installAgent: async (id) => {
          installed.push(id);
          if (id === "cursor") return { status: "error", message: "hook write failed" };
          return { status: "ok" };
        },
      }
    );
    await h.flush();
    h.primaryButton().click(); // welcome -> agents

    h.primaryButton().click();
    await h.flush();

    assert.deepStrictEqual(installed, ["claude-code", "cursor"]);
    assert.strictEqual(h.stepClass(), "body step-agents", "stays on step 2 when any install fails");
    const notice = h.findAll(
      h.body,
      (n) => n.classList && n.classList.contains("ag-notice") && n.classList.contains("error")
    )[0];
    assert.ok(notice, "error notice should be displayed");
    assert.match(notice.textContent, /hook write failed/);
    for (const btn of h.footerButtons()) {
      assert.strictEqual(btn.disabled, false, "footer buttons re-enabled after failure");
    }
    assert.strictEqual(h.primaryButton().textContent, "Connect 2 tools & Continue");
  });

  it("Skip for now advances to step 3 without calling installAgent", async () => {
    const h = createRendererHarness({
      lang: "en",
      langs: ["en"],
      i18n: {},
      agents: {
        install: [{ agentId: "claude-code", label: "Claude Code" }],
        cleanup: [],
        active: [],
      },
      shortcuts: [],
    });
    await h.flush();
    h.primaryButton().click(); // welcome -> agents
    assert.strictEqual(h.stepClass(), "body step-agents");

    h.skipForNowButton().click();
    await h.flush();

    assert.strictEqual(h.stepClass(), "body step-shortcuts");
    assert.deepStrictEqual(h.calls.installAgent, []);
  });

  it("renders zero-connected copy on step 5 and opens agents tab when active list is empty", async () => {
    const h = createRendererHarness({
      lang: "en",
      langs: ["en"],
      i18n: {},
      agents: {
        install: [{ agentId: "claude-code", label: "Claude Code" }],
        cleanup: [],
        active: [],
      },
      shortcuts: [],
    });
    await h.flush();

    h.primaryButton().click(); // welcome -> agents
    h.skipForNowButton().click(); // agents -> shortcuts
    h.primaryButton().click(); // shortcuts -> features
    h.primaryButton().click(); // features -> done
    assert.strictEqual(h.stepClass(), "body step-done");

    const title = h.findAll(h.body, (n) => n.classList && n.classList.contains("step-title"))[0];
    const sub = h.findAll(h.body, (n) => n.classList && n.classList.contains("step-sub"))[0];
    const link = h.findAll(h.body, (n) => n.classList && n.classList.contains("inline-link"))[0];
    assert.strictEqual(title.textContent, "No AI tools connected yet");
    assert.match(sub.textContent, /AI Coding Tools/);
    assert.strictEqual(link.textContent, "Open Settings → AI Coding Tools");

    link.click();
    assert.deepStrictEqual(h.calls.openSettingsTab, ["agents"]);
  });

  it("renders ready copy on step 5 and opens general tab when active agents exist", async () => {
    const h = createRendererHarness({
      lang: "en",
      langs: ["en"],
      i18n: {},
      agents: {
        install: [],
        cleanup: [],
        active: [{ agentId: "claude-code", label: "Claude Code" }],
      },
      shortcuts: [],
    });
    await h.flush();

    h.primaryButton().click(); // welcome -> agents
    h.primaryButton().click(); // agents -> shortcuts
    h.primaryButton().click(); // shortcuts -> features
    h.primaryButton().click(); // features -> done
    assert.strictEqual(h.stepClass(), "body step-done");

    const title = h.findAll(h.body, (n) => n.classList && n.classList.contains("step-title"))[0];
    const link = h.findAll(h.body, (n) => n.classList && n.classList.contains("inline-link"))[0];
    assert.strictEqual(title.textContent, "You're all set");
    assert.strictEqual(link.textContent, "Open Settings");

    link.click();
    assert.deepStrictEqual(h.calls.openSettingsTab, ["general"]);
  });

  it("localizes step 2 connect/skip and step 5 zero-connected copy across all 7 locales", () => {
    const { i18n, SUPPORTED_LANGS } = require("../src/i18n");
    const keys = [
      "tutorialSkipForNow",
      "tutorialAgentsInstallDesc",
      "tutorialAgentsConnectOneAndContinue",
      "tutorialAgentsConnectManyAndContinue",
      "tutorialAgentsConnecting",
      "tutorialDoneNoAgentsTitle",
      "tutorialDoneNoAgentsBody",
      "tutorialDoneOpenAgentsSettings",
    ];
    for (const lang of SUPPORTED_LANGS) {
      for (const key of keys) {
        assert.strictEqual(typeof i18n[lang][key], "string", `${lang}.${key} should be a string`);
        assert.ok(i18n[lang][key].trim().length > 0, `${lang}.${key} should not be empty`);
      }
      assert.ok(
        i18n[lang].tutorialAgentsConnectManyAndContinue.includes("{count}"),
        `${lang}.tutorialAgentsConnectManyAndContinue must include {count}`
      );
    }
  });
});

describe("tutorial renderer focus restoration, shortcut button naming, and heading order", () => {
  it("focuses the new step <h1> with preventScroll and announces the step title on step transitions", async () => {
    const h = createRendererHarness({
      lang: "en",
      langs: ["en"],
      i18n: {},
      agents: {
        install: [{ agentId: "claude-code", label: "Claude Code" }],
        cleanup: [],
        active: [],
      },
      shortcuts: [],
    });
    await h.flush();

    h.primaryButton().click(); // welcome -> agents
    const step2Heading = h.findAll(h.body, (n) => n.tagName === "H1")[0];
    assert.ok(step2Heading, "step 2 should render an <h1>");
    assert.strictEqual(step2Heading.getAttribute("tabindex"), "-1");
    assert.ok(h.doc.activeElement === step2Heading, "step transition should focus the new <h1>");
    assert.strictEqual(h.focusCalls.at(-1).options.preventScroll, true);
    assert.strictEqual(h.announcements.at(-1).text, "Let Clawd follow your AI tools");

    h.backButton().click(); // agents -> welcome
    const step1Heading = h.findAll(h.body, (n) => n.tagName === "H1")[0];
    assert.strictEqual(step1Heading.getAttribute("tabindex"), "-1");
    assert.ok(h.doc.activeElement === step1Heading, "stepping back should focus step 1 <h1>");
    assert.strictEqual(h.announcements.at(-1).text, "Welcome to Clawd on Desk");
  });

  it("keeps focus on the exact Step 2 checkbox after toggling and falls back to <h1> if removed", async () => {
    const h = createRendererHarness({
      lang: "en",
      langs: ["en"],
      i18n: {},
      agents: {
        install: [
          { agentId: "claude-code", label: "Claude Code" },
          { agentId: "cursor", label: "Cursor" },
        ],
        cleanup: [],
        active: [],
      },
      shortcuts: [],
    });
    await h.flush();
    h.primaryButton().click(); // welcome -> agents

    const checkboxes = h.findAll(h.body, (n) => n.classList && n.classList.contains("ag-check"));
    assert.strictEqual(checkboxes[1].getAttribute("data-focus-key"), "agent:install:cursor");
    checkboxes[1].focus();
    checkboxes[1].checked = false;
    checkboxes[1].dispatchEvent({ type: "change", target: checkboxes[1] });

    const rebuiltCheckboxes = h.findAll(
      h.body,
      (n) => n.classList && n.classList.contains("ag-check")
    );
    assert.ok(
      h.doc.activeElement === rebuiltCheckboxes[1],
      "focus should stay on the exact toggled checkbox after render()"
    );
    assert.strictEqual(h.doc.activeElement.getAttribute("data-focus-key"), "agent:install:cursor");

    // State push removes the focused checkbox -> focus falls back to step <h1>
    h.pushState({
      lang: "en",
      langs: ["en"],
      i18n: {},
      agents: {
        install: [{ agentId: "claude-code", label: "Claude Code" }],
        cleanup: [],
        active: [{ agentId: "cursor", label: "Cursor" }],
      },
      shortcuts: [],
    });
    const heading = h.findAll(h.body, (n) => n.tagName === "H1")[0];
    assert.ok(
      h.doc.activeElement === heading,
      "focus should fall back to step <h1> when the focused control is removed"
    );
  });

  it("keeps focus inside the Step 3 shortcut row across record, Escape cancel, save, and reset", async () => {
    const h = createRendererHarness({
      lang: "en",
      langs: ["en"],
      i18n: {
        shortcutRecordButton: "Change",
        shortcutResetButton: "Reset",
        shortcutLabelTogglePet: "Toggle Clawd",
        shortcutLabelPermissionAllow: "Allow permission",
        shortcutLabelPermissionDeny: "Deny permission",
      },
      agents: { install: [], cleanup: [], active: [] },
      shortcuts: [
        {
          id: "togglePet",
          label: "Toggle Clawd",
          accelerator: "CommandOrControl+Shift+Alt+C",
          defaultAccelerator: "CommandOrControl+Shift+Alt+C",
        },
        {
          id: "permissionAllow",
          label: "Allow permission",
          accelerator: "CommandOrControl+Shift+U",
          defaultAccelerator: "CommandOrControl+Shift+Y",
        },
      ],
    });
    await h.flush();
    h.primaryButton().click(); // welcome -> agents
    h.primaryButton().click(); // agents -> shortcuts
    assert.strictEqual(h.stepClass(), "body step-shortcuts");

    const findByKey = (key) =>
      h.findAll(h.body, (n) => n.getAttribute && n.getAttribute("data-focus-key") === key)[0];

    // Verify action-specific button aria-labels start with visible button text
    const allowChange = findByKey("shortcut:permissionAllow:change");
    const allowReset = findByKey("shortcut:permissionAllow:reset");
    const toggleChange = findByKey("shortcut:togglePet:change");
    assert.strictEqual(allowChange.getAttribute("aria-label"), "Change: Allow permission");
    assert.strictEqual(allowReset.getAttribute("aria-label"), "Reset: Allow permission");
    assert.strictEqual(toggleChange.getAttribute("aria-label"), "Change: Toggle Clawd");

    // 1. Start recording -> focus stays on the recording row (not document.body)
    allowChange.focus();
    allowChange.click();
    assert.ok(
      h.doc.activeElement !== h.doc.body,
      "focus must not drop to document.body while recording"
    );
    assert.strictEqual(
      h.doc.activeElement.getAttribute("data-focus-key"),
      "shortcut:permissionAllow:row"
    );

    // 2. Cancel with Escape -> focus returns to enabled Change button in that row
    h.doc.dispatchEvent({ type: "keydown", key: "Escape", code: "Escape" });
    const afterCancelChange = findByKey("shortcut:permissionAllow:change");
    assert.ok(h.doc.activeElement === afterCancelChange);
    assert.strictEqual(afterCancelChange.disabled, false);

    // 3. Record and commit a new shortcut -> focus returns to enabled Change button
    afterCancelChange.click();
    h.doc.dispatchEvent({
      type: "keydown",
      key: "k",
      code: "KeyK",
      ctrlKey: true,
      shiftKey: true,
    });
    await h.flush();
    const afterSaveChange = findByKey("shortcut:permissionAllow:change");
    assert.ok(h.doc.activeElement === afterSaveChange);
    assert.strictEqual(afterSaveChange.disabled, false);

    // 4. Reset to default (which disables Reset button) -> focus falls back to row's Change button
    const resetBtn = findByKey("shortcut:permissionAllow:reset");
    assert.strictEqual(resetBtn.disabled, false);
    resetBtn.focus();
    resetBtn.click();
    h.pushState({
      lang: "en",
      langs: ["en"],
      i18n: {
        shortcutRecordButton: "Change",
        shortcutResetButton: "Reset",
      },
      agents: { install: [], cleanup: [], active: [] },
      shortcuts: [
        {
          id: "togglePet",
          label: "Toggle Clawd",
          accelerator: "CommandOrControl+Shift+Alt+C",
          defaultAccelerator: "CommandOrControl+Shift+Alt+C",
        },
        {
          id: "permissionAllow",
          label: "Allow permission",
          accelerator: "CommandOrControl+Shift+Y",
          defaultAccelerator: "CommandOrControl+Shift+Y",
        },
      ],
    });
    await h.flush();
    const afterResetChange = findByKey("shortcut:permissionAllow:change");
    const afterResetBtn = findByKey("shortcut:permissionAllow:reset");
    assert.strictEqual(afterResetBtn.disabled, true);
    assert.ok(
      h.doc.activeElement === afterResetChange,
      "when Reset becomes disabled after reset, focus should fall back to the row's Change button"
    );
  });

  it("renders <h1> followed only by <h2> subheadings with zero <h3> across all steps", async () => {
    const h = createRendererHarness({
      lang: "en",
      langs: ["en"],
      i18n: {},
      agents: {
        install: [{ agentId: "claude-code", label: "Claude Code" }],
        cleanup: [{ agentId: "old-tool", label: "Old Tool" }],
        active: [{ agentId: "cursor", label: "Cursor" }],
      },
      shortcuts: [],
    });
    await h.flush();

    for (let stepIdx = 0; stepIdx < 5; stepIdx++) {
      const h1s = h.findAll(h.body, (n) => n.tagName === "H1");
      const h2s = h.findAll(h.body, (n) => n.tagName === "H2");
      const h3s = h.findAll(h.body, (n) => n.tagName === "H3");
      assert.strictEqual(h1s.length, 1, `step ${stepIdx + 1} should have exactly one <h1>`);
      assert.strictEqual(h3s.length, 0, `step ${stepIdx + 1} should have zero <h3> elements`);
      if (stepIdx >= 1 && stepIdx <= 3) {
        assert.ok(h2s.length > 0, `step ${stepIdx + 1} should use <h2> for section/card headings`);
      }
      if (stepIdx === 1) h.skipForNowButton().click();
      else if (stepIdx < 4) h.primaryButton().click();
    }
  });
});
