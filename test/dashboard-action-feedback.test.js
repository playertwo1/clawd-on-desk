"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { i18n, SUPPORTED_LANGS } = require("../src/i18n");

const RENDERER_SOURCE = fs.readFileSync(
  path.join(__dirname, "../src/dashboard-renderer.js"),
  "utf8"
);

const flush = () => new Promise((resolve) => setImmediate(resolve));

class ClassList {
  constructor(el) {
    this.el = el;
    this.items = new Set();
  }
  add(...names) {
    for (const n of names) this.items.add(n);
    this.sync();
  }
  remove(...names) {
    for (const n of names) this.items.delete(n);
    this.sync();
  }
  toggle(name, force) {
    const on = force === undefined ? !this.items.has(name) : !!force;
    if (on) this.items.add(name);
    else this.items.delete(name);
    this.sync();
  }
  contains(name) {
    return this.items.has(name);
  }
  sync() {
    this.el._className = [...this.items].join(" ");
  }
}

class Element {
  constructor(tag = "div") {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.attributes = {};
    this.hidden = false;
    this.disabled = false;
    this.textContent = "";
    this.value = "";
    this.style = {};
    this._className = "";
    this.classList = new ClassList(this);
  }
  get className() {
    return this._className;
  }
  set className(value) {
    this._className = value;
    this.classList.items = new Set(
      String(value || "")
        .split(/\s+/)
        .filter(Boolean)
    );
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  getAttribute(name) {
    return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
  appendChild(child) {
    if (child && typeof child === "object") child.parentNode = this;
    this.children.push(child);
    return child;
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx !== -1) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
  replaceChildren(child) {
    this.children = child ? [...child.children] : [];
    for (const c of this.children) {
      if (c && typeof c === "object") c.parentNode = this;
    }
  }
  addEventListener(name, fn) {
    this.listeners.set(name, fn);
  }
  removeEventListener(name) {
    this.listeners.delete(name);
  }
  dispatch(name, event = {}) {
    const fn = this.listeners.get(name);
    if (!fn) return undefined;
    return fn({ preventDefault() {}, stopPropagation() {}, ...event });
  }
  querySelector(selector) {
    if (selector.startsWith(".")) {
      return this.descendants().find((el) => el.classList?.contains(selector.slice(1))) || null;
    }
    return null;
  }
  contains(target) {
    return target === this || this.descendants().includes(target);
  }
  descendants() {
    const out = [];
    for (const child of this.children) {
      out.push(child);
      if (child && typeof child.descendants === "function") out.push(...child.descendants());
    }
    return out;
  }
}

async function mountDashboard(apiOverrides = {}, sessions = null) {
  const elements = new Map();
  const announcements = [];
  const rafQueue = [];
  const document = {
    title: "",
    documentElement: {},
    activeElement: null,
    createElement: (tag) => {
      const el = new Element(tag);
      el.focus = () => {
        document.activeElement = el;
      };
      el.select = () => {
        el.selected = true;
      };
      return el;
    },
    createDocumentFragment: () => new Element("fragment"),
    createTextNode: (text) => ({ textContent: text }),
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, new Element());
      return elements.get(id);
    },
    addEventListener: () => {},
    contains: () => true,
  };

  const defaultSessions = sessions || [
    {
      id: "sess-1",
      displayTitle: "Build Project",
      agentId: "codex",
      agentName: "Codex",
      badge: "done",
      canFocus: true,
      requiresCompletionAck: true,
      updatedAt: Date.now(),
      cwd: "/tmp/proj",
    },
  ];

  const api = {
    getSnapshot: async () => ({
      sessions: defaultSessions,
      groups: [{ host: "", ids: defaultSessions.map((s) => s.id) }],
    }),
    getI18n: async () => ({ lang: "en", translations: i18n.en }),
    getKimiQuotaStatus: async () => null,
    focusSession: () => {},
    hideSession: async () => ({ status: "ok" }),
    openSessionFolder: async () => ({ status: "ok" }),
    setSessionAlias: async () => ({ status: "ok" }),
    ackCompletion: async () => ({ status: "ok" }),
    onSessionSnapshot: () => {},
    onLangChange: () => {},
    ...apiOverrides,
  };

  const sandbox = {
    document,
    window: {
      dashboardAPI: api,
      addEventListener: () => {},
    },
    console: { warn: () => {}, error: () => {}, log: () => {} },
    Date,
    Intl,
    Map,
    Set,
    Array,
    Number,
    String,
    Object,
    Promise,
    Math,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    ClawdSessionFocusUnavailable: {
      canOfferLocalFolder: () => false,
      focusUnavailableReasonKey: () => "sessionFocusUnavailableRemote",
    },
    ClawdLanguagePicker: { createLanguagePicker: () => ({ element: new Element("div") }) },
    ClawdLiveAnnouncer: {
      announceAssertive: (msg) => announcements.push({ priority: "assertive", msg }),
      announcePolite: (msg) => announcements.push({ priority: "polite", msg }),
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, "..", "src", "document-lang.js"), "utf8"),
    sandbox,
    { filename: "document-lang.js" }
  );
  vm.runInNewContext(RENDERER_SOURCE, sandbox, { filename: "dashboard-renderer.js" });
  await flush();
  await flush();

  const content = document.getElementById("content");
  const flushRaf = () => {
    while (rafQueue.length) rafQueue.shift()();
  };
  return { content, document, announcements, flushRaf, sandbox };
}

test("failed setSessionAlias (non-ok and rejected) keeps draft focused, shows inline error, and clears on input or Escape", async () => {
  let mode = "error";
  const h = await mountDashboard({
    setSessionAlias: async () => {
      if (mode === "throw") throw new Error("disk full");
      return { status: "error", message: "alias rejected" };
    },
  });

  // Start rename
  const renameBtn = h.content.querySelector(".rename-session-button");
  renameBtn.dispatch("click");
  h.flushRaf();

  let input = h.content.querySelector(".session-title-input");
  assert.ok(input, "rename input should render");
  assert.ok(input.classList.contains("a11y-target"), "rename input should have a11y-target class");
  input.value = "New Title";
  input.dispatch("input");

  // Non-ok response
  input.dispatch("keydown", { key: "Enter" });
  await flush();
  await flush();
  h.flushRaf();

  input = h.content.querySelector(".session-title-input");
  assert.ok(input, "rename input stays open after failure");
  assert.equal(input.value, "New Title", "user draft is preserved");
  assert.equal(h.document.activeElement, input, "rename input remains focused");
  assert.equal(input.getAttribute("aria-invalid"), "true");
  const errorEl = h.content.querySelector(".session-title-error");
  assert.ok(errorEl, "inline error element renders beneath input");
  assert.equal(errorEl.getAttribute("role"), "alert");
  assert.equal(input.getAttribute("aria-describedby"), errorEl.id);
  assert.match(
    errorEl
      .descendants()
      .map((n) => n.textContent)
      .join(" "),
    /alias rejected/
  );
  assert.ok(h.announcements.some((a) => a.msg.includes("alias rejected")));

  // Editing clears inline error immediately
  input.value = "New Title 2";
  input.dispatch("input");
  assert.equal(input.getAttribute("aria-invalid"), null);
  assert.equal(h.content.querySelector(".session-title-error"), null);

  // Rejected promise also renders inline error
  mode = "throw";
  input.dispatch("keydown", { key: "Enter" });
  await flush();
  await flush();
  h.flushRaf();
  assert.ok(h.content.querySelector(".session-title-error"));
  assert.ok(h.announcements.some((a) => a.msg.includes("disk full")));

  // Escape cancels and closes editor
  h.content.querySelector(".session-title-input").dispatch("keydown", { key: "Escape" });
  assert.equal(h.content.querySelector(".session-title-input"), null);
});

test("failed hideSession and ackCompletion (non-ok and rejected) render shared feedback with Dismiss and survive 1s pending render", async () => {
  let resolveHide;
  let ackMode = "error";
  const h = await mountDashboard({
    hideSession: () =>
      new Promise((resolve) => {
        resolveHide = resolve;
      }),
    ackCompletion: async () => {
      if (ackMode === "throw") throw new Error("ipc disconnected");
      return { status: "error", message: "ack denied" };
    },
  });

  // Hide pending survives a render() rebuild
  const hideBtn = h.content.querySelector(".hide-session-button");
  hideBtn.dispatch("click");
  await flush();
  h.sandbox.render();
  assert.equal(
    h.content.querySelector(".hide-session-button").disabled,
    true,
    "pending hide stays disabled across render()"
  );

  // Hide fails with non-ok
  resolveHide({ status: "error", message: "cannot hide" });
  await flush();
  await flush();
  assert.equal(h.content.querySelector(".hide-session-button").disabled, false);
  let feedback = h.content.querySelector(".session-action-feedback");
  assert.ok(feedback);
  assert.equal(feedback.getAttribute("role"), "alert");
  assert.match(
    feedback
      .descendants()
      .map((n) => n.textContent)
      .join(" "),
    /cannot hide/
  );
  assert.ok(h.announcements.some((a) => a.msg.includes("cannot hide")));

  // Dismiss button clears error
  const dismissBtn = h.content.querySelector(".session-action-feedback-dismiss");
  assert.ok(dismissBtn);
  dismissBtn.dispatch("click");
  assert.equal(h.content.querySelector(".session-action-feedback-dismiss"), null);

  // Mark-read fails with non-ok
  h.content.querySelector(".mark-read-button").dispatch("click");
  await flush();
  await flush();
  feedback = h.content.querySelector(".session-action-feedback");
  assert.match(
    feedback
      .descendants()
      .map((n) => n.textContent)
      .join(" "),
    /ack denied/
  );
  assert.ok(h.announcements.some((a) => a.msg.includes("ack denied")));

  // Mark-read fails with rejected promise
  ackMode = "throw";
  h.content.querySelector(".mark-read-button").dispatch("click");
  await flush();
  await flush();
  feedback = h.content.querySelector(".session-action-feedback");
  assert.match(
    feedback
      .descendants()
      .map((n) => n.textContent)
      .join(" "),
    /ipc disconnected/
  );
  assert.ok(h.announcements.some((a) => a.msg.includes("ipc disconnected")));
});

test("all 7 locales define dashboard inline action failure keys", () => {
  const keys = [
    "sessionRenameFailed",
    "sessionRenameFailedGeneric",
    "sessionRenameErrorHint",
    "sessionHideFailed",
    "sessionHideFailedGeneric",
    "sessionMarkReadFailed",
    "sessionMarkReadFailedGeneric",
    "sessionActionDismiss",
  ];
  for (const lang of SUPPORTED_LANGS) {
    for (const key of keys) {
      assert.equal(typeof i18n[lang][key], "string", `${lang}.${key} missing`);
      assert.ok(i18n[lang][key].trim().length > 0, `${lang}.${key} empty`);
    }
  }
});
