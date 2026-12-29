"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const { registerSessionIpc } = require("../src/session-ipc");

describe("Wave 2 Batch C: Focus IPC structured results", () => {
  function makeIpc(focusSession) {
    const handlers = new Map();
    const ipcMain = {
      handle: (ch, fn) => handlers.set(ch, fn),
      on: () => {},
      removeHandler: (ch) => handlers.delete(ch),
      removeListener: () => {},
    };
    const noop = () => {};
    registerSessionIpc({
      ipcMain,
      getSessionSnapshot: () => ({ sessions: [] }),
      getI18n: () => ({ lang: "en", translations: {} }),
      focusSession,
      hideSession: noop,
      setSessionAlias: noop,
      showDashboard: noop,
      setSessionHudPinned: noop,
      ackSessionCompletion: () => true,
      openSessionFolder: async () => ({ status: "ok" }),
      setSessionAutomationOverride: async () => ({ status: "applied" }),
      clearSessionAutomationGrant: () => ({ status: "applied" }),
      getDashboardWebContents: () => null,
      getKimiQuotaStatus: () => null,
      refreshKimiQuota: () => null,
      getSessionHistory: () => [],
      resumeSessionFromHistory: () => ({ status: "ok" }),
    });
    return {
      invoke: (ch, ...args) => handlers.get(ch)({ sender: "test" }, ...args),
    };
  }

  it("returns structured { status: 'ok' | 'error', reason, message } from dashboard and HUD focus handlers", async () => {
    const okIpc = makeIpc(async () => ({ status: "ok", reason: "opened" }));
    assert.deepStrictEqual(await okIpc.invoke("dashboard:focus-session", "s1"), {
      status: "ok",
      reason: "opened",
    });

    const failIpc = makeIpc(async () => ({ status: "error", reason: "session-not-found" }));
    assert.deepStrictEqual(await failIpc.invoke("session-hud:focus-session", "s2"), {
      status: "error",
      reason: "session-not-found",
    });

    const boolFalseIpc = makeIpc(() => false);
    assert.deepStrictEqual(await boolFalseIpc.invoke("dashboard:focus-session", "s3"), {
      status: "error",
      reason: "window-not-found",
    });

    const throwIpc = makeIpc(async () => {
      throw new Error("window closed");
    });
    assert.deepStrictEqual(await throwIpc.invoke("session-hud:focus-session", "s4"), {
      status: "error",
      reason: "focus-threw",
      message: "window closed",
    });

    assert.deepStrictEqual(await okIpc.invoke("dashboard:focus-session", ""), {
      status: "error",
      reason: "invalid-session-id",
      message: "dashboard:focus-session requires a sessionId string",
    });
  });
});

describe("Wave 2 Batch C: Standalone Resume Session dialog (Item 6)", () => {
  it("provides semantic dialog HTML, shared token CSS, and no inline data:text/html in main.js", () => {
    const html = fs.readFileSync(path.join(ROOT, "src", "resume-session-dialog.html"), "utf8");
    assert.match(html, /<title>Resume Session<\/title>/);
    assert.match(html, /role="dialog"/);
    assert.match(html, /aria-modal="true"/);
    assert.match(html, /<h1[^>]*id="resumeTitle"/);
    assert.match(html, /<label[^>]*for="sid"/);
    assert.match(html, /href="a11y-base\.css"/);
    assert.match(html, /href="focus-tokens\.css"/);
    assert.match(html, /href="theme-tokens\.css"/);
    assert.match(html, /href="resume-session-dialog\.css"/);

    const mainSrc = fs.readFileSync(path.join(ROOT, "src", "main.js"), "utf8");
    assert.doesNotMatch(mainSrc, /loadURL\(`data:text\/html/);
    assert.match(mainSrc, /resume-session-dialog\.html/);
    assert.match(mainSrc, /preload-resume-session\.js/);

    const linkedCssFiles = [
      "a11y-base.css",
      "focus-tokens.css",
      "theme-tokens.css",
      "resume-session-dialog.css",
    ];
    const definedVars = new Set();
    for (const file of linkedCssFiles) {
      const content = fs.readFileSync(path.join(ROOT, "src", file), "utf8");
      for (const match of content.matchAll(/(--[a-z0-9-]+)\s*:/gi)) {
        definedVars.add(match[1]);
      }
    }
    const dialogCss = fs.readFileSync(path.join(ROOT, "src", "resume-session-dialog.css"), "utf8");
    for (const match of dialogCss.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)) {
      assert.ok(
        definedVars.has(match[1]),
        `Unresolved CSS variable ${match[1]} in src/resume-session-dialog.css`
      );
    }
    assert.match(dialogCss, /\.resume-btn-confirm\s*\{[^}]*color:\s*var\(--on-accent/);
    assert.match(
      dialogCss,
      /\.resume-input:focus-visible\s*\{[^}]*var\(--focus-ring-color\)[^}]*var\(--focus-ring-inner\)/s
    );
    assert.match(
      dialogCss,
      /\.resume-btn:focus-visible\s*\{[^}]*var\(--focus-ring-color\)[^}]*var\(--focus-ring-inner\)/s
    );
  });

  it("localizes labels, submits form values, and dismisses on document-level Escape", async () => {
    const docLangSrc = fs.readFileSync(path.join(ROOT, "src", "document-lang.js"), "utf8");
    const src = fs.readFileSync(
      path.join(ROOT, "src", "resume-session-dialog-renderer.js"),
      "utf8"
    );
    const listeners = new Map();
    const makeEl = (id) => ({
      id,
      textContent: "",
      value: "",
      placeholder: "",
      focused: false,
      focus() {
        this.focused = true;
      },
      addEventListener(type, fn) {
        listeners.set(`${id}:${type}`, fn);
      },
    });
    const elements = {
      resumeTitle: makeEl("resumeTitle"),
      resumeLabel: makeEl("resumeLabel"),
      sid: makeEl("sid"),
      resumeForm: makeEl("resumeForm"),
      cancelBtn: makeEl("cancelBtn"),
      confirmBtn: makeEl("confirmBtn"),
    };
    const submitted = [];
    let cancelCount = 0;

    const document = {
      title: "",
      documentElement: { lang: "en" },
      getElementById: (id) => elements[id] || null,
      addEventListener: (type, fn) => listeners.set(`document:${type}`, fn),
    };
    const windowObj = {
      document,
      resumeSessionAPI: {
        getConfig: async () => ({
          lang: "ja",
          title: "セッションを再開",
          hint: "Session ID を入力してください",
          confirmLabel: "OK",
          cancelLabel: "キャンセル",
        }),
        submit: (val) => submitted.push(val),
        cancel: () => {
          cancelCount += 1;
        },
      },
    };
    const context = { document, window: windowObj, globalThis: windowObj, Promise };
    vm.runInNewContext(docLangSrc, context);
    vm.runInNewContext(src, context);
    await new Promise((r) => setImmediate(r));

    assert.strictEqual(document.documentElement.lang, "ja");
    assert.strictEqual(document.title, "セッションを再開");
    assert.strictEqual(elements.resumeTitle.textContent, "セッションを再開");
    assert.strictEqual(elements.resumeLabel.textContent, "Session ID を入力してください");
    assert.strictEqual(elements.sid.placeholder, "Session ID を入力してください");
    assert.strictEqual(elements.cancelBtn.textContent, "キャンセル");
    assert.strictEqual(elements.sid.focused, true);

    elements.sid.value = "sess-123";
    listeners.get("resumeForm:submit")({ preventDefault() {} });
    assert.deepStrictEqual(submitted, ["sess-123"]);

    listeners.get("document:keydown")({ key: "Escape", preventDefault() {} });
    assert.strictEqual(cancelCount, 1);

    listeners.get("cancelBtn:click")();
    assert.strictEqual(cancelCount, 2);
  });
});

describe("Wave 2 Batch C: Permission bubble ARIA semantics (Item 9)", () => {
  it("sets aria-controls and synced aria-expanded on btnExpand and radiogroup/group roles on elicitation option lists", () => {
    const html = fs.readFileSync(path.join(ROOT, "src", "bubble.html"), "utf8");
    const expandButtonMatch = html.match(/<button\b[^>]*\bid="btnExpand"[^>]*>/);
    assert.ok(expandButtonMatch, "missing #btnExpand button in bubble.html");
    assert.match(expandButtonMatch[0], /\baria-controls="detailScroll"/);
    assert.match(expandButtonMatch[0], /\baria-expanded="false"/);

    const renderer = fs.readFileSync(path.join(ROOT, "src", "bubble-renderer.js"), "utf8");
    assert.match(
      renderer,
      /optionList\.setAttribute\("role",\s*question\.multiSelect\s*\?\s*"group"\s*:\s*"radiogroup"\)/
    );
    assert.match(
      renderer,
      /optionList\.setAttribute\("aria-labelledby",\s*String\(text\.textContent\)\.trim\(\)\s*\?\s*text\.id\s*:\s*header\.id\)/
    );
    assert.match(renderer, /optionList\.setAttribute\("aria-describedby",\s*hint\.id\)/);
    assert.match(
      renderer,
      /btnExpand\.setAttribute\("aria-expanded",\s*String\(currentExpanded\)\)/
    );
  });
});
