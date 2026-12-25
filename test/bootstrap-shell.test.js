"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { describe, it } = require("node:test");

const bootstrapShell = require("../src/bootstrap-shell");
const { i18n, SUPPORTED_LANGS } = require("../src/i18n");

const ROOT = path.join(__dirname, "..");
const SRC = path.join(ROOT, "src");

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName || "div").toUpperCase();
    this.ownerDocument = ownerDocument;
    this.id = "";
    this.className = "";
    this.attributes = new Map();
    this.dataset = {};
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.style = {};
    this.type = "";
    this.disabled = false;
    this.hidden = false;
    this.value = "";
    this.title = "";
    this._textContent = "";
    this._innerHTML = "";
    this.classList = {
      add: (...names) => {
        const set = new Set(
          String(this.className || "")
            .split(/\s+/)
            .filter(Boolean)
        );
        for (const n of names) if (n) set.add(n);
        this.className = [...set].join(" ");
      },
      remove: (...names) => {
        const removeSet = new Set(names);
        this.className = String(this.className || "")
          .split(/\s+/)
          .filter((t) => t && !removeSet.has(t))
          .join(" ");
      },
      contains: (name) =>
        String(this.className || "")
          .split(/\s+/)
          .filter(Boolean)
          .includes(name),
      toggle: (name, force) => {
        const has = this.classList.contains(name);
        const next = force === undefined ? !has : Boolean(force);
        if (next) this.classList.add(name);
        else this.classList.remove(name);
        return next;
      },
    };
  }

  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this.children.map((c) => c.textContent).join("");
  }

  set textContent(v) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._textContent = String(v == null ? "" : v);
    this._innerHTML = "";
  }

  get innerHTML() {
    return this._innerHTML || this._textContent;
  }

  set innerHTML(v) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._innerHTML = String(v == null ? "" : v);
    this._textContent = "";
  }

  appendChild(child) {
    if (!child) return child;
    if (child.tagName === "#FRAGMENT") {
      for (const kid of [...child.children]) {
        this.appendChild(kid);
      }
      child.children = [];
      return child;
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  replaceChildren(...nodes) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._textContent = "";
    this._innerHTML = "";
    for (const n of nodes) {
      if (n) this.appendChild(n);
    }
  }

  setAttribute(name, value) {
    const str = String(value);
    this.attributes.set(name, str);
    if (name === "id") this.id = str;
    if (name === "class") this.className = str;
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  addEventListener(type, fn) {
    const list = this.listeners.get(type) || [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type, fn) {
    const list = this.listeners.get(type) || [];
    this.listeners.set(
      type,
      list.filter((entry) => entry !== fn)
    );
  }

  click() {
    const list = this.listeners.get("click") || [];
    for (const fn of [...list]) {
      fn({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} });
    }
  }

  focus() {}
}

class FakeTextNode {
  constructor(text) {
    this.tagName = "#TEXT";
    this.textContent = String(text == null ? "" : text);
    this.children = [];
    this.parentNode = null;
  }
}

function createFakeDocument(ids) {
  const elements = new Map();
  const doc = {
    title: "",
    activeElement: null,
    body: null,
    elements,
    createElement: (tag) => new FakeElement(tag, doc),
    createTextNode: (text) => new FakeTextNode(text),
    createDocumentFragment: () => new FakeElement("#FRAGMENT", doc),
    getElementById: (id) => elements.get(id) || null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  doc.body = new FakeElement("body", doc);
  for (const id of ids) {
    const el = new FakeElement("div", doc);
    el.id = id;
    elements.set(id, el);
  }
  return doc;
}

function findAll(root, predicate, out = []) {
  if (!root) return out;
  if (predicate(root)) out.push(root);
  for (const child of root.children || []) {
    findAll(child, predicate, out);
  }
  return out;
}

describe("bootstrap-shell static contracts & i18n parity", () => {
  it("wires bootstrap-shell.css and bootstrap-shell.js into dashboard.html and tutorial.html under strict CSP", () => {
    const dashboardHtml = fs.readFileSync(path.join(SRC, "dashboard.html"), "utf8");
    const tutorialHtml = fs.readFileSync(path.join(SRC, "tutorial.html"), "utf8");

    for (const [name, html] of [
      ["dashboard.html", dashboardHtml],
      ["tutorial.html", tutorialHtml],
    ]) {
      assert.match(
        html,
        /default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'/,
        `${name} must keep strict CSP`
      );
      assert.ok(
        html.includes('<link rel="stylesheet" href="bootstrap-shell.css">'),
        `${name} must link bootstrap-shell.css`
      );
      assert.match(html, /aria-busy="true"/, `${name} must mount with aria-busy="true"`);
      assert.match(html, /class="bootstrap-skeleton\b/, `${name} must include initial skeleton`);
    }

    assert.ok(
      dashboardHtml.indexOf('<script src="./bootstrap-shell.js"></script>') <
        dashboardHtml.indexOf('<script src="./dashboard-renderer.js"></script>'),
      "dashboard.html must load bootstrap-shell.js before dashboard-renderer.js"
    );
    assert.ok(
      tutorialHtml.indexOf('<script src="bootstrap-shell.js"></script>') <
        tutorialHtml.indexOf('<script src="tutorial-renderer.js"></script>'),
      "tutorial.html must load bootstrap-shell.js before tutorial-renderer.js"
    );
  });

  it("reuses theme tokens, honors reduced-motion, uses shared focus tokens, and avoids outline:none in bootstrap-shell.css", () => {
    const css = fs.readFileSync(path.join(SRC, "bootstrap-shell.css"), "utf8");
    for (const token of [
      "var(--surface)",
      "var(--surface-alt)",
      "var(--text)",
      "var(--muted)",
      "var(--border)",
      "var(--accent)",
      "var(--focus-ring-color",
    ]) {
      assert.ok(css.includes(token), `bootstrap-shell.css must reference ${token}`);
    }
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    assert.match(css, /:root\[data-reduced-motion="true"\]/);
    assert.doesNotMatch(css, /outline\s*:\s*none\b/);
    assert.doesNotMatch(css, /\d+(?:vh|vw)\b/);
  });

  it("defines all bootstrap localization keys across all 7 locales", () => {
    const keys = Object.keys(bootstrapShell.FALLBACK_STRINGS);
    assert.ok(keys.length >= 10);
    for (const lang of SUPPORTED_LANGS) {
      for (const key of keys) {
        assert.equal(typeof i18n[lang][key], "string", `${lang} missing ${key}`);
        assert.ok(i18n[lang][key].trim().length > 0, `${lang}.${key} must be non-empty`);
      }
    }
  });
});

describe("bootstrap-shell module behavior", () => {
  it("renders accessible loading skeleton and clears aria-busy", () => {
    const doc = createFakeDocument(["content"]);
    const content = doc.getElementById("content");

    bootstrapShell.renderLoading(content, { variant: "dashboard" });
    assert.equal(content.getAttribute("aria-busy"), "true");
    const status = findAll(content, (n) => n.getAttribute && n.getAttribute("role") === "status");
    assert.equal(status.length, 1);
    assert.ok(status[0].textContent.includes("Loading sessions"));

    bootstrapShell.clearLoading(content);
    assert.equal(content.getAttribute("aria-busy"), null);
  });

  it("renders role=alert recovery card, sanitizes error details, toggles disclosure, and guards retry double-clicks", async () => {
    const doc = createFakeDocument(["content"]);
    const content = doc.getElementById("content");
    const retryDeferred = deferred();
    let retryCount = 0;

    bootstrapShell.renderError(content, {
      variant: "dashboard",
      // Translator returning raw key simulates failure before i18n loads.
      t: (k) => k,
      error: new Error("IPC\u0007 timeout\n\nwhile   connecting"),
      onRetry: () => {
        retryCount += 1;
        return retryDeferred.promise;
      },
    });

    assert.equal(content.getAttribute("aria-busy"), null);
    const alerts = findAll(content, (n) => n.getAttribute && n.getAttribute("role") === "alert");
    assert.equal(alerts.length, 1);
    assert.ok(alerts[0].textContent.includes("Couldn't load sessions"));

    const detailsToggle = findAll(content, (n) => n.className === "bootstrap-details-toggle")[0];
    const detailsPanel = findAll(content, (n) => n.className === "bootstrap-details-panel")[0];
    assert.equal(detailsToggle.getAttribute("aria-expanded"), "false");
    assert.equal(detailsPanel.hidden, true);
    assert.equal(detailsPanel.textContent, "IPC timeout while connecting");

    detailsToggle.click();
    assert.equal(detailsToggle.getAttribute("aria-expanded"), "true");
    assert.equal(detailsPanel.hidden, false);

    detailsToggle.click();
    assert.equal(detailsToggle.getAttribute("aria-expanded"), "false");
    assert.equal(detailsPanel.hidden, true);

    const retryBtn = findAll(content, (n) => n.className === "bootstrap-retry-btn")[0];
    assert.equal(retryBtn.disabled, false);
    retryBtn.click();
    retryBtn.click();
    assert.equal(retryCount, 1, "rapid double-click must only trigger one retry");
    assert.equal(retryBtn.disabled, true);
    assert.equal(retryBtn.textContent, "Trying again…");

    retryDeferred.resolve();
    await flush();
  });
});

describe("dashboard renderer bootstrap recovery", () => {
  function mountDashboard(apiOverrides = {}) {
    const doc = createFakeDocument(["title", "count", "content", "quotaSummary", "quickBanner"]);
    const counts = {
      onLangChange: 0,
      onSessionSnapshot: 0,
      onQuickIntent: 0,
      setInterval: 0,
      getSnapshot: 0,
      getI18n: 0,
    };

    const api = {
      onLangChange: () => {
        counts.onLangChange += 1;
      },
      onSessionSnapshot: () => {
        counts.onSessionSnapshot += 1;
      },
      getI18n: () => {
        counts.getI18n += 1;
        return Promise.resolve({ lang: "en", translations: i18n.en });
      },
      getSnapshot: () => {
        counts.getSnapshot += 1;
        return Promise.resolve({ sessions: [], groups: [], orderedIds: [] });
      },
      getKimiQuotaStatus: () => Promise.resolve(null),
      quickEnter: () => Promise.resolve({ status: "ok" }),
      quickPending: () => Promise.resolve({ status: "none" }),
      onQuickIntent: () => {
        counts.onQuickIntent += 1;
      },
      onQuickEntries: () => {},
      onQuickDismissed: () => {},
      ...apiOverrides,
    };

    const context = vm.createContext({
      window: { dashboardAPI: api, addEventListener: () => {} },
      document: doc,
      console,
      Intl,
      Date,
      JSON,
      setInterval: () => {
        counts.setInterval += 1;
        return counts.setInterval;
      },
      clearInterval: () => {},
      setTimeout,
      clearTimeout,
      requestAnimationFrame: (cb) => cb(),
    });
    context.globalThis = context;

    for (const file of [
      "document-lang.js",
      "session-focus-unavailable.js",
      "language-picker.js",
      "quota-balance.js",
      "status-indicator.js",
      "bootstrap-shell.js",
      "dashboard-renderer.js",
    ]) {
      vm.runInContext(fs.readFileSync(path.join(SRC, file), "utf8"), context, {
        filename: `src/${file}`,
      });
    }

    return { doc, content: doc.getElementById("content"), counts };
  }

  it("shows loading skeleton before IPC settles, then renders sessions once resolved", async () => {
    const snapDef = deferred();
    const { content } = mountDashboard({
      getSnapshot: () => snapDef.promise,
    });

    assert.equal(content.getAttribute("aria-busy"), "true");
    assert.equal(
      findAll(content, (n) => n.classList && n.classList.contains("bootstrap-skeleton")).length,
      1
    );

    snapDef.resolve({
      sessions: [
        {
          id: "s1",
          agentId: "claude-code",
          state: "working",
          cwd: "/tmp/proj",
          title: "Live Session",
          displayTitle: "Live Session",
          canFocus: true,
        },
      ],
      groups: [{ host: "", ids: ["s1"] }],
      orderedIds: ["s1"],
    });
    await flush();

    assert.equal(content.getAttribute("aria-busy"), null);
    assert.ok(content.textContent.includes("Live Session"));
  });

  it("isolates getKimiQuotaStatus() failures so sessions still render", async () => {
    const { content } = mountDashboard({
      getKimiQuotaStatus: () => Promise.reject(new Error("Kimi service offline")),
      getSnapshot: () =>
        Promise.resolve({
          sessions: [
            {
              id: "s1",
              agentId: "claude-code",
              state: "working",
              cwd: "/tmp/proj",
              title: "Healthy Session",
              displayTitle: "Healthy Session",
              canFocus: true,
            },
          ],
          groups: [{ host: "", ids: ["s1"] }],
          orderedIds: ["s1"],
        }),
    });

    await flush();
    assert.equal(content.getAttribute("aria-busy"), null);
    assert.equal(
      findAll(content, (n) => n.getAttribute && n.getAttribute("role") === "alert").length,
      0
    );
    assert.ok(content.textContent.includes("Healthy Session"));
  });

  it("recovers from getSnapshot() failure via Retry without registering duplicate listeners or timers", async () => {
    let attempt = 0;
    const { content, counts } = mountDashboard({
      getSnapshot: () => {
        attempt += 1;
        if (attempt === 1) return Promise.reject(new Error("snapshot ipc failed"));
        return Promise.resolve({
          sessions: [
            {
              id: "s2",
              agentId: "codex",
              state: "working",
              cwd: "/tmp/app",
              title: "Recovered Session",
              displayTitle: "Recovered Session",
              canFocus: true,
            },
          ],
          groups: [{ host: "", ids: ["s2"] }],
          orderedIds: ["s2"],
        });
      },
    });

    await flush();
    const alerts = findAll(content, (n) => n.getAttribute && n.getAttribute("role") === "alert");
    assert.equal(alerts.length, 1);
    assert.ok(alerts[0].textContent.includes("Couldn't load sessions"));
    assert.equal(counts.setInterval, 0, "timer must not start before successful bootstrap");

    const retryBtn = findAll(content, (n) => n.className === "bootstrap-retry-btn")[0];
    retryBtn.click();
    retryBtn.click();
    await flush();

    assert.equal(attempt, 2);
    assert.ok(content.textContent.includes("Recovered Session"));
    assert.equal(counts.onLangChange, 1, "onLangChange registered exactly once");
    assert.equal(counts.onSessionSnapshot, 1, "onSessionSnapshot registered exactly once");
    assert.equal(counts.setInterval, 1, "setInterval registered exactly once");
    assert.equal(counts.onQuickIntent, 1, "initQuickMode registered exactly once");
  });

  it("falls back to built-in English copy when getI18n() rejects", async () => {
    const { content } = mountDashboard({
      getI18n: () => Promise.reject(new Error("i18n ipc failed")),
    });

    await flush();
    const alerts = findAll(content, (n) => n.getAttribute && n.getAttribute("role") === "alert");
    assert.equal(alerts.length, 1);
    assert.ok(alerts[0].textContent.includes("Couldn't load sessions"));
    assert.ok(!alerts[0].textContent.includes("bootstrapErrorDashboardTitle"));
  });
});

describe("tutorial renderer bootstrap recovery", () => {
  function mountTutorial(apiOverrides = {}) {
    const doc = createFakeDocument(["steps", "body", "footer"]);
    const stateListeners = new Set();
    const api = {
      getState: () =>
        Promise.resolve({
          lang: "en",
          langs: ["en"],
          i18n: i18n.en,
          heroSrc: "data:image/png;base64,AAA",
          agents: { install: [], cleanup: [], active: [] },
          shortcuts: [],
        }),
      onState: (cb) => {
        stateListeners.add(cb);
        return () => stateListeners.delete(cb);
      },
      ...apiOverrides,
    };

    const context = vm.createContext({
      console,
      document: doc,
      Promise,
      setTimeout,
      clearTimeout,
      ClawdLanguagePicker: {
        createLanguagePicker: () => ({ element: doc.createElement("div"), dispose() {} }),
      },
      tutorialAPI: api,
      addEventListener: () => {},
    });
    context.window = context;
    context.globalThis = context;

    for (const file of ["document-lang.js", "bootstrap-shell.js", "tutorial-renderer.js"]) {
      vm.runInContext(fs.readFileSync(path.join(SRC, file), "utf8"), context, {
        filename: `src/${file}`,
      });
    }

    return {
      steps: doc.getElementById("steps"),
      body: doc.getElementById("body"),
      footer: doc.getElementById("footer"),
      pushState: (next) => {
        for (const cb of stateListeners) cb(next);
      },
    };
  }

  it("renders loading skeleton while getState() is pending, and shows recovery card on rejection instead of empty defaults", async () => {
    const stateDef = deferred();
    const h = mountTutorial({
      getState: () => stateDef.promise,
    });

    assert.equal(h.body.getAttribute("aria-busy"), "true");
    assert.equal(
      findAll(h.body, (n) => n.classList && n.classList.contains("bootstrap-skeleton")).length,
      1
    );

    stateDef.reject(new Error("tutorial IPC unavailable"));
    await flush();

    assert.equal(h.body.getAttribute("aria-busy"), null);
    assert.equal(h.steps.children.length, 0);
    assert.equal(h.footer.children.length, 0);
    const alerts = findAll(h.body, (n) => n.getAttribute && n.getAttribute("role") === "alert");
    assert.equal(alerts.length, 1);
    assert.ok(alerts[0].textContent.includes("Couldn't load getting started"));
    assert.ok(!h.body.innerHTML.includes("hero-fallback"));
    assert.ok(!h.body.textContent.includes("No AI tools were found yet"));
    // Preserves sr-only h1 for landmark/heading accessibility.
    assert.equal(findAll(h.body, (n) => n.tagName === "H1").length, 1);
  });

  it("retries getState() on button click and transitions cleanly to the welcome step", async () => {
    let attempts = 0;
    const h = mountTutorial({
      getState: () => {
        attempts += 1;
        if (attempts === 1) return Promise.reject(new Error("transient failure"));
        return Promise.resolve({
          lang: "en",
          langs: ["en", "zh"],
          i18n: i18n.en,
          heroSrc: "data:image/png;base64,AAA",
          agents: { install: [], cleanup: [], active: [] },
          shortcuts: [],
        });
      },
    });

    await flush();
    const retryBtn = findAll(h.body, (n) => n.className === "bootstrap-retry-btn")[0];
    assert.ok(retryBtn);
    retryBtn.click();
    retryBtn.click();
    await flush();

    assert.equal(attempts, 2);
    assert.equal(h.body.className, "body step-welcome");
    assert.equal(
      findAll(h.body, (n) => n.getAttribute && n.getAttribute("role") === "alert").length,
      0
    );
    assert.ok(h.body.textContent.includes("Welcome to Clawd on Desk"));
  });

  it("clears the error card automatically when main pushes valid state via api.onState", async () => {
    const h = mountTutorial({
      getState: () => Promise.reject(new Error("initial getState failed")),
    });

    await flush();
    assert.equal(
      findAll(h.body, (n) => n.getAttribute && n.getAttribute("role") === "alert").length,
      1
    );

    h.pushState({
      lang: "en",
      langs: ["en"],
      i18n: i18n.en,
      heroSrc: "data:image/png;base64,AAA",
      agents: { install: [], cleanup: [], active: [] },
      shortcuts: [],
    });

    assert.equal(h.body.className, "body step-welcome");
    assert.equal(
      findAll(h.body, (n) => n.getAttribute && n.getAttribute("role") === "alert").length,
      0
    );
    assert.ok(h.body.textContent.includes("Welcome to Clawd on Desk"));
  });
});
