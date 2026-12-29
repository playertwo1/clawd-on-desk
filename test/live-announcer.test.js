"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const ANNOUNCER_PATH = path.join(ROOT, "src", "live-announcer.js");
const ANNOUNCER_SOURCE = fs.readFileSync(ANNOUNCER_PATH, "utf8");
const { createLiveAnnouncer } = require(ANNOUNCER_PATH);
const { initMobilePreviewServer } = require("../src/network/mobile-preview-server");
const { resolveStrings } = require("../src/network/mobile-pwa-i18n");

function createFakeDom({ withBody = true } = {}) {
  const listeners = new Map();
  const byId = new Map();

  function makeClassList(el) {
    const classes = () =>
      String(el.className || "")
        .split(/\s+/)
        .filter(Boolean);
    return {
      add(...names) {
        const set = new Set(classes());
        for (const n of names) if (n) set.add(n);
        el.className = Array.from(set).join(" ");
      },
      remove(...names) {
        const set = new Set(classes());
        for (const n of names) set.delete(n);
        el.className = Array.from(set).join(" ");
      },
      contains(name) {
        return classes().includes(name);
      },
      toggle(name, force) {
        const has = classes().includes(name);
        const next = force === undefined ? !has : Boolean(force);
        if (next) this.add(name);
        else this.remove(name);
        return next;
      },
    };
  }

  function makeElement(tagName, id = "") {
    const attrs = new Map();
    const elListeners = new Map();
    const el = {
      tagName: String(tagName || "DIV").toUpperCase(),
      id,
      className: "",
      style: {},
      dataset: {},
      children: [],
      parentNode: null,
      isConnected: false,
      offsetHeight: 120,
      _textContent: "",
      get textContent() {
        return this._textContent;
      },
      set textContent(value) {
        this._textContent = value == null ? "" : String(value);
        if (this._textContent === "") {
          for (const child of this.children) {
            child.parentNode = null;
            child.isConnected = false;
          }
          this.children = [];
        }
      },
      set innerHTML(value) {
        this._innerHTML = String(value || "");
        if (this._innerHTML === "") {
          for (const child of this.children) {
            child.parentNode = null;
            child.isConnected = false;
          }
          this.children = [];
        }
      },
      get innerHTML() {
        return this._innerHTML || "";
      },
      setAttribute(name, value) {
        const str = String(value);
        attrs.set(name, str);
        if (name === "id") {
          this.id = str;
          byId.set(str, this);
        } else if (name === "class") {
          this.className = str;
        }
      },
      getAttribute(name) {
        return attrs.has(name) ? attrs.get(name) : null;
      },
      hasAttribute(name) {
        return attrs.has(name);
      },
      removeAttribute(name) {
        attrs.delete(name);
      },
      appendChild(child) {
        if (child.parentNode && child.parentNode !== this) {
          child.parentNode.removeChild(child);
        }
        child.parentNode = this;
        child.isConnected = this.isConnected;
        this.children.push(child);
        if (child.id) byId.set(child.id, child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        child.parentNode = null;
        child.isConnected = false;
        return child;
      },
      remove() {
        if (this.parentNode) this.parentNode.removeChild(this);
      },
      addEventListener(type, fn) {
        if (!elListeners.has(type)) elListeners.set(type, []);
        elListeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = elListeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      click() {
        const list = elListeners.get("click") || [];
        for (const fn of list) fn({ target: this, preventDefault() {}, stopPropagation() {} });
      },
      querySelector(selector) {
        return queryAll(this, selector)[0] || null;
      },
      querySelectorAll(selector) {
        return queryAll(this, selector);
      },
      focus() {
        doc.activeElement = this;
      },
    };
    el.classList = makeClassList(el);
    if (id) byId.set(id, el);
    return el;
  }

  function matchesSelector(node, selector) {
    if (!node || !node.classList) return false;
    const attrMatch = selector.match(/^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/);
    if (attrMatch) {
      return node.getAttribute(attrMatch[1]) === attrMatch[2];
    }
    const dataActionMatch = selector.match(/^\[data-action-id="([^"]+)"\]$/);
    if (dataActionMatch) {
      return (
        node.dataset.actionId === dataActionMatch[1] ||
        node.getAttribute("data-action-id") === dataActionMatch[1]
      );
    }
    if (selector === "button") return node.tagName === "BUTTON";
    if (selector.startsWith(".")) {
      return node.classList.contains(selector.slice(1));
    }
    if (selector.startsWith("#")) {
      return node.id === selector.slice(1);
    }
    return false;
  }

  function queryAll(root, selector, out = []) {
    if (!root || !Array.isArray(root.children)) return out;
    for (const child of root.children) {
      if (matchesSelector(child, selector)) out.push(child);
      queryAll(child, selector, out);
    }
    return out;
  }

  const documentElement = makeElement("html");
  documentElement.isConnected = true;
  const body = withBody ? makeElement("body") : null;
  if (body) documentElement.appendChild(body);

  const focusedButton = makeElement("button", "focused-control");
  if (body) body.appendChild(focusedButton);

  const doc = {
    readyState: withBody ? "interactive" : "loading",
    documentElement,
    body,
    activeElement: focusedButton,
    title: "",
    createElement(tag) {
      return makeElement(tag);
    },
    createTextNode(text) {
      return {
        nodeType: 3,
        textContent: String(text == null ? "" : text),
        parentNode: null,
        isConnected: false,
      };
    },
    getElementById(id) {
      return byId.get(id) || null;
    },
    querySelector(selector) {
      return queryAll(documentElement, selector)[0] || null;
    },
    querySelectorAll(selector) {
      return queryAll(documentElement, selector);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(type) {
      for (const fn of (listeners.get(type) || []).slice()) fn();
    },
    mountBody() {
      if (!this.body) {
        this.body = makeElement("body");
        documentElement.appendChild(this.body);
      }
      this.readyState = "complete";
      this.dispatchEvent("DOMContentLoaded");
    },
  };

  return { doc, focusedButton, makeElement };
}

function createManualScheduler() {
  let nextId = 1;
  const tasks = new Map();
  return {
    schedule(cb) {
      const id = nextId++;
      tasks.set(id, cb);
      return id;
    },
    cancelSchedule(id) {
      tasks.delete(id);
    },
    flush() {
      const entries = Array.from(tasks.entries());
      tasks.clear();
      for (const [, cb] of entries) cb();
    },
    pendingCount() {
      return tasks.size;
    },
  };
}

function httpGet(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: urlPath }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        })
      );
    });
    req.on("error", reject);
  });
}

describe("shared live-region announcer utility", () => {
  it("pre-mounts visually hidden polite and assertive regions empty on load", () => {
    const { doc, focusedButton } = createFakeDom();
    const scheduler = createManualScheduler();
    const announcer = createLiveAnnouncer({
      doc,
      schedule: scheduler.schedule,
      cancelSchedule: scheduler.cancelSchedule,
    });

    const { polite, assertive } = announcer.getRegions();
    assert.ok(polite, "polite region mounted at load");
    assert.ok(assertive, "assertive region mounted at load");
    assert.notEqual(polite, assertive, "uses two separate static channels");

    assert.equal(polite.getAttribute("role"), "status");
    assert.equal(polite.getAttribute("aria-live"), "polite");
    assert.equal(polite.getAttribute("aria-atomic"), "true");
    assert.equal(polite.textContent, "");
    assert.ok(polite.classList.contains("sr-only"));
    assert.equal(polite.style.position, "absolute");
    assert.equal(polite.style.width, "1px");
    assert.equal(polite.style.overflow, "hidden");

    assert.equal(assertive.getAttribute("role"), "alert");
    assert.equal(assertive.getAttribute("aria-live"), "assertive");
    assert.equal(assertive.getAttribute("aria-atomic"), "true");
    assert.equal(assertive.textContent, "");
    assert.ok(assertive.classList.contains("sr-only"));
    assert.equal(doc.activeElement, focusedButton, "mounting never moves focus");
  });

  it("defers mounting until DOMContentLoaded when document.body is not ready", () => {
    const { doc } = createFakeDom({ withBody: false });
    const announcer = createLiveAnnouncer({ doc });
    assert.equal(announcer.getRegions().polite, null);

    doc.mountBody();
    const { polite, assertive } = announcer.getRegions();
    assert.ok(polite && polite.parentNode === doc.body);
    assert.ok(assertive && assertive.parentNode === doc.body);
    assert.equal(polite.textContent, "");
    assert.equal(assertive.textContent, "");
  });

  it("routes polite and assertive messages independently without toggling aria-live or moving focus", () => {
    const { doc, focusedButton } = createFakeDom();
    const scheduler = createManualScheduler();
    const announcer = createLiveAnnouncer({
      doc,
      schedule: scheduler.schedule,
      cancelSchedule: scheduler.cancelSchedule,
    });
    const { polite, assertive } = announcer.getRegions();

    assert.equal(announcer.announce("Settings saved"), true);
    assert.equal(polite.textContent, "Settings saved");
    assert.equal(assertive.textContent, "");

    assert.equal(announcer.announce("Save failed", { priority: "assertive" }), true);
    assert.equal(assertive.textContent, "Save failed");
    assert.equal(polite.textContent, "Settings saved");

    assert.equal(polite.getAttribute("aria-live"), "polite");
    assert.equal(assertive.getAttribute("aria-live"), "assertive");
    assert.equal(announcer.announce("   "), false);
    assert.equal(doc.activeElement, focusedButton, "announcing never moves focus");
  });

  it("clears and re-injects repeated identical messages on the next scheduled frame", () => {
    const { doc } = createFakeDom();
    const scheduler = createManualScheduler();
    const announcer = createLiveAnnouncer({
      doc,
      schedule: scheduler.schedule,
      cancelSchedule: scheduler.cancelSchedule,
    });
    const { polite } = announcer.getRegions();

    announcer.announce("Copied error");
    assert.equal(polite.textContent, "Copied error");
    assert.equal(scheduler.pendingCount(), 0);

    // Repeating the same message clears immediately and schedules re-injection.
    announcer.announce("Copied error");
    assert.equal(polite.textContent, "");
    assert.equal(scheduler.pendingCount(), 1);

    scheduler.flush();
    assert.equal(polite.textContent, "Copied error");
  });

  it("cancels a pending repeat when a newer message supersedes it", () => {
    const { doc } = createFakeDom();
    const scheduler = createManualScheduler();
    const announcer = createLiveAnnouncer({
      doc,
      schedule: scheduler.schedule,
      cancelSchedule: scheduler.cancelSchedule,
    });
    const { polite } = announcer.getRegions();

    announcer.announce("First");
    announcer.announce("First");
    assert.equal(polite.textContent, "");
    assert.equal(scheduler.pendingCount(), 1);

    announcer.announce("Second");
    assert.equal(polite.textContent, "Second");
    assert.equal(scheduler.pendingCount(), 0);

    scheduler.flush();
    assert.equal(polite.textContent, "Second");
  });
});

describe("surface 1: mobile PWA live-region announcements", () => {
  it("serves /mobile/live-announcer.js and loads it in pwa/index.html before app.js", async () => {
    const html = fs.readFileSync(path.join(ROOT, "pwa", "index.html"), "utf8");
    const announcerPos = html.indexOf("/mobile/live-announcer.js?v=__CLAWD_APP_VERSION__");
    const appPos = html.indexOf("/mobile/app.js?v=__CLAWD_APP_VERSION__");
    assert.ok(announcerPos > 0, "pwa/index.html loads live-announcer.js");
    assert.ok(announcerPos < appPos, "live-announcer.js loads before app.js");
    // Preserve existing working live regions.
    assert.ok(html.includes('<p id="pair-hint" role="status"></p>'));
    assert.ok(
      html.includes(
        '<div id="permission-banner-container" class="hidden" aria-live="polite"></div>'
      )
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-pwa-live-"));
    const server = initMobilePreviewServer({
      tokenPath: path.join(tmpDir, "mobile-token.json"),
      listenHost: "127.0.0.1",
      listenPorts: [0],
      sessions: new Map(),
      log() {},
    });
    try {
      const port = await server.start();
      const res = await httpGet(port, "/mobile/live-announcer.js");
      assert.equal(res.status, 200);
      assert.match(res.headers["content-type"], /application\/javascript/);
      assert.equal(res.body, ANNOUNCER_SOURCE);
    } finally {
      await server.cleanup();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("announces all PWA connection transitions (including localized disconnected and assertive auth_failed) and toasts", () => {
    const { doc, makeElement } = createFakeDom();
    const scheduler = createManualScheduler();
    for (const id of [
      "connection-dot",
      "connection-text",
      "toast-container",
      "pair-form",
      "pair-hint",
      "session-list",
      "permission-banner-container",
    ]) {
      doc.body.appendChild(makeElement("div", id));
    }

    const windowObj = {
      document: doc,
      __CLAWD_I18N__: resolveStrings("en"),
      __CLAWD_MOBILE_TEST__: {},
      location: { search: "", pathname: "/mobile/", host: "127.0.0.1:23334", protocol: "http:" },
      navigator: {},
      localStorage: {
        getItem() {
          return null;
        },
        setItem() {},
        removeItem() {},
      },
      requestAnimationFrame: scheduler.schedule,
      cancelAnimationFrame: scheduler.cancelSchedule,
      setTimeout: () => 1,
      clearTimeout() {},
      addEventListener() {},
    };
    windowObj.window = windowObj;
    windowObj.globalThis = windowObj;

    const context = vm.createContext(windowObj);
    vm.runInContext(ANNOUNCER_SOURCE, context, { filename: "src/live-announcer.js" });

    // Live regions must already exist empty before app.js runs.
    const { polite, assertive } = windowObj.ClawdLiveAnnouncer.getRegions();
    assert.ok(polite && assertive);
    assert.equal(polite.getAttribute("role"), "status");
    assert.equal(assertive.getAttribute("role"), "alert");
    assert.equal(polite.textContent, "");
    assert.equal(assertive.textContent, "");

    const appSource = fs.readFileSync(path.join(ROOT, "pwa", "app.js"), "utf8");
    // Prevent auto `new App()` constructor from needing full DOM widgets by loading classes via export hook.
    const trimmed = appSource.replace(/\/\/ === Init ===[\s\S]*\}\)\(\);/, "})();");
    vm.runInContext(trimmed, context, { filename: "pwa/app.js" });

    const { App, showToast } = windowObj.__CLAWD_MOBILE_TEST__.exports;
    const app = Object.create(App.prototype);

    app._updateConnectionStatus("connecting");
    assert.equal(polite.textContent, "Connecting...");
    assert.equal(doc.getElementById("connection-text").textContent, "Connecting...");

    app._updateConnectionStatus("connected");
    assert.equal(polite.textContent, "Connected");

    app._updateConnectionStatus("disconnected");
    assert.equal(doc.getElementById("connection-text").textContent, "Disconnected");
    assert.equal(polite.textContent, "Disconnected", "disconnected announces localized text");

    app._updateConnectionStatus("reconnecting");
    assert.equal(polite.textContent, "Reconnecting...");

    app._updateConnectionStatus("auth_failed");
    assert.equal(assertive.textContent, "Auth failed", "auth_failed routes to assertive channel");

    // Verify showToast routing for polite, assertive (error), and repeat announcements.
    showToast("Connected to the desktop", "success");
    assert.equal(polite.textContent, "Connected to the desktop");

    showToast("Connected to the desktop", "success");
    assert.equal(polite.textContent, "");
    scheduler.flush();
    assert.equal(polite.textContent, "Connected to the desktop");

    showToast("Connection error", "error");
    assert.equal(assertive.textContent, "Connection error");
  });
});

describe("surface 2: settings live-region announcements", () => {
  it("loads live-announcer.js in src/settings.html and routes showToast to polite/assertive regions", () => {
    const html = fs.readFileSync(path.join(ROOT, "src", "settings.html"), "utf8");
    const announcerPos = html.indexOf('<script src="live-announcer.js"></script>');
    const corePos = html.indexOf('<script src="settings-ui-core.js"></script>');
    assert.ok(announcerPos > 0);
    assert.ok(announcerPos < corePos);

    const { doc, makeElement } = createFakeDom();
    const scheduler = createManualScheduler();
    const toastStack = makeElement("div", "toastStack");
    doc.body.appendChild(toastStack);

    const timers = [];
    const sandbox = {
      document: doc,
      navigator: { platform: "Linux x86_64" },
      localStorage: {
        getItem() {
          return null;
        },
        setItem() {},
        removeItem() {},
      },
      requestAnimationFrame: scheduler.schedule,
      cancelAnimationFrame: scheduler.cancelSchedule,
      setTimeout(fn) {
        timers.push(fn);
        return timers.length;
      },
      clearTimeout() {},
      addEventListener() {},
      ClawdSettingsSizeSlider: {
        SIZE_UI_MIN: 0,
        SIZE_UI_MAX: 100,
        SIZE_TICK_VALUES: [],
        SIZE_SLIDER_THUMB_DIAMETER: 16,
        prefsSizeToUi: (v) => v,
        clampSizeUi: (v) => v,
        sizeUiToPct: (v) => v,
        getSizeSliderAnchorPx: () => 0,
        createSizeSliderController: () => ({}),
      },
      ClawdSettingsI18n: { STRINGS: { en: {} }, CONTRIBUTORS: [], MAINTAINERS: [] },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    const context = vm.createContext(sandbox);

    vm.runInContext(ANNOUNCER_SOURCE, context, { filename: "src/live-announcer.js" });
    const { polite, assertive } = sandbox.ClawdLiveAnnouncer.getRegions();
    assert.ok(polite && assertive);
    assert.equal(polite.textContent, "");
    assert.equal(assertive.textContent, "");

    const { SETTINGS_UI_CORE_SCRIPTS } = require("./helpers/settings-ui-core-scripts");
    for (const file of SETTINGS_UI_CORE_SCRIPTS) {
      const source = fs.readFileSync(path.join(ROOT, "src", file), "utf8");
      vm.runInContext(source, context, { filename: `src/${file}` });
    }

    const { showToast } = sandbox.ClawdSettingsCore.ops;
    showToast("Shortcut saved");
    assert.equal(polite.textContent, "Shortcut saved");
    assert.equal(assertive.textContent, "");

    showToast("Save failed: invalid value", { error: true });
    assert.equal(assertive.textContent, "Save failed: invalid value");

    // Repeated identical toast clears then re-injects on next frame.
    showToast("Shortcut saved");
    assert.equal(polite.textContent, "");
    scheduler.flush();
    assert.equal(polite.textContent, "Shortcut saved");

    // Even after visual toast nodes expire and are removed, live regions remain mounted.
    while (timers.length) timers.shift()();
    assert.equal(toastStack.children.length, 0);
    assert.equal(polite.parentNode, doc.body);
    assert.equal(assertive.parentNode, doc.body);
  });
});

describe("surface 3: tutorial live-region announcements", () => {
  it("mounts live regions outside #body and announces ok/warn politely and error assertively across render()", async () => {
    const html = fs.readFileSync(path.join(ROOT, "src", "tutorial.html"), "utf8");
    const announcerPos = html.indexOf('<script src="live-announcer.js"></script>');
    const rendererPos = html.indexOf('<script src="tutorial-renderer.js"></script>');
    assert.ok(announcerPos > 0);
    assert.ok(announcerPos < rendererPos);

    const { doc, makeElement } = createFakeDom();
    const scheduler = createManualScheduler();
    const appEl = makeElement("div");
    appEl.className = "app";
    const stepsEl = makeElement("div", "steps");
    const bodyEl = makeElement("div", "body");
    const footerEl = makeElement("div", "footer");
    appEl.appendChild(stepsEl);
    appEl.appendChild(bodyEl);
    appEl.appendChild(footerEl);
    doc.body.appendChild(appEl);

    let installResult = { status: "ok" };
    let pushState = null;

    const sandbox = {
      document: doc,
      requestAnimationFrame: scheduler.schedule,
      cancelAnimationFrame: scheduler.cancelSchedule,
      setTimeout,
      clearTimeout,
      addEventListener() {},
      ClawdLanguagePicker: {
        createLanguagePicker: () => ({
          element: makeElement("div"),
          dispose() {},
          ensureVisible() {},
        }),
      },
      tutorialAPI: {
        onState(cb) {
          pushState = cb;
        },
        getState: () =>
          Promise.resolve({
            lang: "en",
            langs: ["en"],
            i18n: {
              tutorialAgentsInstallDone: "Done. Clawd is listening to the selected tools.",
              tutorialAgentsActionFailed: "Could not update every selected item: {message}",
              tutorialAgentsSelectNone: "Select at least one item first.",
            },
            agents: {
              install: [{ agentId: "codex", label: "Codex" }],
              cleanup: [],
              active: [],
            },
            shortcuts: [],
          }),
        installAgent: async () => installResult,
        uninstallAgent: async () => ({ status: "ok" }),
      },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    const context = vm.createContext(sandbox);

    vm.runInContext(ANNOUNCER_SOURCE, context, { filename: "src/live-announcer.js" });
    const { polite, assertive } = sandbox.ClawdLiveAnnouncer.getRegions();
    assert.equal(
      polite.parentNode,
      doc.body,
      "polite region is mounted on document.body outside #body"
    );
    assert.equal(
      assertive.parentNode,
      doc.body,
      "assertive region is mounted on document.body outside #body"
    );
    assert.notEqual(polite.parentNode, bodyEl);

    const docLangSource = fs.readFileSync(path.join(ROOT, "src", "document-lang.js"), "utf8");
    vm.runInContext(docLangSource, context, { filename: "src/document-lang.js" });
    const rendererSource = fs.readFileSync(path.join(ROOT, "src", "tutorial-renderer.js"), "utf8");
    vm.runInContext(rendererSource, context, { filename: "src/tutorial-renderer.js" });
    await new Promise((r) => setImmediate(r));

    // Advance from "welcome" to "agents" step via primary button.
    const nextBtn = footerEl.querySelector(".btn-primary");
    assert.ok(nextBtn);
    nextBtn.click();

    // Install panel no longer renders an inline Enable selected button.
    assert.equal(bodyEl.querySelector(".ag-panel-action"), null);

    // Trigger failing install batch via footer primary button -> error (assertive), stays on step 2.
    installResult = { status: "error", message: "permission denied" };
    const failBtn = footerEl.querySelector(".btn-primary");
    assert.ok(failBtn);
    failBtn.click();
    await new Promise((r) => setImmediate(r));

    assert.equal(assertive.textContent, "Could not update every selected item: permission denied");
    assert.equal(
      assertive.parentNode,
      doc.body,
      "assertive region survives render() clearing #body"
    );

    // Trigger succeeding install batch via footer primary button -> ok (polite).
    installResult = { status: "ok" };
    const okBtn = footerEl.querySelector(".btn-primary");
    assert.ok(okBtn);
    okBtn.click();
    await new Promise((r) => setImmediate(r));

    assert.equal(polite.textContent, "Done. Clawd is listening to the selected tools.");
    assert.equal(polite.parentNode, doc.body, "polite region survives render() clearing #body");

    // External state push re-renders #body; live regions remain intact.
    pushState({
      lang: "en",
      langs: ["en"],
      i18n: {},
      agents: { install: [], cleanup: [], active: [] },
      shortcuts: [],
    });
    assert.equal(polite.parentNode, doc.body);
    assert.equal(assertive.parentNode, doc.body);
  });
});

describe("surface 4: update bubble live-region announcements", () => {
  it("allows script-src 'self' in CSP and announces mode transitions and copy results", () => {
    const html = fs.readFileSync(path.join(ROOT, "src", "update-bubble.html"), "utf8");
    assert.match(html, /script-src 'self' 'unsafe-inline'/);
    assert.ok(html.includes('<script src="live-announcer.js"></script>'));

    // Extract inline script block from src/update-bubble.html.
    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.equal(scriptMatches.length, 1);
    const inlineScript = scriptMatches[0][1];

    const { doc, focusedButton, makeElement } = createFakeDom();
    const scheduler = createManualScheduler();
    const card = makeElement("div", "card");
    for (const id of ["title", "modePill", "summary", "message", "version", "detail", "actions"]) {
      card.appendChild(makeElement("div", id));
    }
    doc.body.appendChild(card);

    let onShowCb = null;
    let onCopyResultCb = null;
    const reportedHeights = [];

    const sandbox = {
      document: doc,
      requestAnimationFrame: scheduler.schedule,
      cancelAnimationFrame: scheduler.cancelSchedule,
      updateBubbleAPI: {
        onShow(cb) {
          onShowCb = cb;
        },
        onHide() {},
        onCopyResult(cb) {
          onCopyResultCb = cb;
        },
        reportHeight(h) {
          reportedHeights.push(h);
        },
        choose() {},
      },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    const context = vm.createContext(sandbox);

    vm.runInContext(ANNOUNCER_SOURCE, context, { filename: "src/live-announcer.js" });
    const { polite, assertive } = sandbox.ClawdLiveAnnouncer.getRegions();
    assert.ok(polite && assertive);
    assert.equal(polite.textContent, "");
    assert.equal(assertive.textContent, "");

    const docLangSource = fs.readFileSync(path.join(ROOT, "src", "document-lang.js"), "utf8");
    vm.runInContext(docLangSource, context, { filename: "src/document-lang.js" });
    vm.runInContext(inlineScript, context, { filename: "src/update-bubble.html" });
    assert.equal(typeof onShowCb, "function");
    assert.equal(typeof onCopyResultCb, "function");

    // Normal mode -> polite concise announcement.
    onShowCb({
      mode: "checking",
      lang: "en",
      title: "Clawd Update",
      message: "Checking for updates...",
    });
    assert.equal(polite.textContent, "Checking: Checking for updates...");
    assert.equal(assertive.textContent, "");

    // Error mode -> assertive concise announcement.
    onShowCb({
      mode: "error",
      lang: "en",
      title: "Update failed",
      message: "Network timeout",
      detail: "stack trace line 1\nstack trace line 2",
      actions: [{ id: "copy-error", label: "Copy error" }],
    });
    assert.equal(assertive.textContent, "Error: Network timeout");

    // Copy result success -> polite, and repeating triggers clear + re-inject.
    onCopyResultCb({ status: "ok", label: "Copied!" });
    assert.equal(polite.textContent, "Copied!");

    onCopyResultCb({ status: "ok", label: "Copied!" });
    assert.equal(polite.textContent, "");
    scheduler.flush();
    assert.equal(polite.textContent, "Copied!");

    // Copy result failure -> assertive.
    onCopyResultCb({ status: "error", label: "Copy failed" });
    assert.equal(assertive.textContent, "Copy failed");
    assert.equal(doc.activeElement, focusedButton, "announcements never steal focus");
  });

  it("uses localized payload.modeLabel without an inline dictMap in src/update-bubble.html", () => {
    const html = fs.readFileSync(path.join(ROOT, "src", "update-bubble.html"), "utf8");
    assert.ok(
      !html.includes("dictMap"),
      "src/update-bubble.html must not contain an inline dictMap"
    );

    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.equal(scriptMatches.length, 1);
    const inlineScript = scriptMatches[0][1];

    const { doc, makeElement } = createFakeDom();
    const scheduler = createManualScheduler();
    const card = makeElement("div", "card");
    for (const id of ["title", "modePill", "summary", "message", "version", "detail", "actions"]) {
      card.appendChild(makeElement("div", id));
    }
    doc.body.appendChild(card);

    let onShowCb = null;
    const sandbox = {
      document: doc,
      requestAnimationFrame: scheduler.schedule,
      cancelAnimationFrame: scheduler.cancelSchedule,
      updateBubbleAPI: {
        onShow(cb) {
          onShowCb = cb;
        },
        onHide() {},
        onCopyResult() {},
        reportHeight() {},
        choose() {},
      },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    const context = vm.createContext(sandbox);
    vm.runInContext(ANNOUNCER_SOURCE, context, { filename: "src/live-announcer.js" });
    const { polite } = sandbox.ClawdLiveAnnouncer.getRegions();
    vm.runInContext(fs.readFileSync(path.join(ROOT, "src", "document-lang.js"), "utf8"), context);
    vm.runInContext(inlineScript, context, { filename: "src/update-bubble.html" });

    onShowCb({
      mode: "available",
      modeLabel: "更新あり",
      lang: "ja",
      title: "アップデートがあります",
      message: "v1.9.0 をダウンロードしますか？",
    });
    assert.equal(doc.getElementById("modePill").textContent, "更新あり");
    assert.equal(polite.textContent, "更新あり: v1.9.0 をダウンロードしますか？");
  });
});
