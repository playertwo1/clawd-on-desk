"use strict";

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const RENDERER_SOURCE = fs.readFileSync(
  path.join(__dirname, "..", "src", "permission-queue-renderer.js"),
  "utf8"
);

function fakeElement(options = {}) {
  const classes = new Set();
  const children = [];
  const attributes = new Map();
  return {
    className: "",
    disabled: false,
    scrollHeight: options.scrollHeight || 0,
    title: "",
    attributes,
    classList: {
      add(name) {
        classes.add(name);
      },
      remove(name) {
        classes.delete(name);
      },
      toggle(name, enabled) {
        if (enabled) classes.add(name);
        else classes.delete(name);
      },
      contains(name) {
        return classes.has(name);
      },
    },
    addEventListener() {},
    append(...nodes) {
      children.push(...nodes);
    },
    appendChild(node) {
      children.push(node);
    },
    setAttribute(name, value) {
      attributes.set(name, String(value));
    },
    getAttribute(name) {
      return attributes.has(name) ? attributes.get(name) : null;
    },
    set textContent(value) {
      this._textContent = String(value);
      if (value === "") children.length = 0;
    },
    get textContent() {
      return this._textContent || "";
    },
  };
}

function createRendererHarness() {
  const elements = new Map([
    ["queueCard", fakeElement({ scrollHeight: 288 })],
    ["queueLauncher", fakeElement()],
    ["queueLauncherCopy", fakeElement()],
    ["queueLauncherAction", fakeElement()],
    ["queueTitle", fakeElement()],
    ["queueClose", fakeElement()],
    ["queueList", fakeElement()],
  ]);
  const acknowledgements = [];
  const animationFrames = [];
  let visibilityState = "hidden";
  let showHandler = null;

  const document = {
    get visibilityState() {
      return visibilityState;
    },
    getElementById(id) {
      return elements.get(id) || null;
    },
    createElement() {
      return fakeElement();
    },
  };
  const window = {
    addEventListener() {},
    permissionQueueAPI: {
      acknowledge(payload) {
        acknowledgements.push(JSON.parse(JSON.stringify(payload)));
      },
      close() {},
      onShow(handler) {
        showHandler = handler;
      },
      open() {},
      select() {},
    },
  };

  vm.runInNewContext(RENDERER_SOURCE, {
    document,
    requestAnimationFrame(callback) {
      animationFrames.push(callback);
      return animationFrames.length;
    },
    window,
  });

  return {
    acknowledgements,
    animationFrames,
    elements,
    setVisible() {
      visibilityState = "visible";
    },
    show(payload) {
      showHandler(payload);
    },
    flushAnimationFrame() {
      const callback = animationFrames.shift();
      if (callback) callback();
    },
  };
}

function queuePayload(revision, drawerOpen) {
  return {
    revision,
    drawerOpen,
    hiddenCount: 3,
    totalCount: 4,
    switchingLocked: false,
    sessions: [],
    lang: "en",
  };
}

test("hidden queue ACK bypasses suspended rAF, then visible drawer measurement waits a frame", () => {
  const harness = createRendererHarness();

  harness.show(queuePayload(1, false));
  assert.deepStrictEqual(harness.acknowledgements, [{ revision: 1 }]);
  assert.strictEqual(
    harness.animationFrames.length,
    0,
    "a never-shown queue cannot depend on an animation frame to become visible"
  );

  harness.setVisible();
  harness.show(queuePayload(2, true));
  assert.deepStrictEqual(
    harness.acknowledgements,
    [{ revision: 1 }],
    "visible drawer measurement still waits for the rendered frame"
  );
  assert.strictEqual(harness.animationFrames.length, 1);

  harness.flushAnimationFrame();
  assert.deepStrictEqual(harness.acknowledgements, [{ revision: 1 }, { revision: 2, height: 300 }]);
});

test("queue launcher exposes a static fallback aria-label and updates aria-label across all locales", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "src", "permission-queue.html"), "utf8");
  assert.match(
    html,
    /<button[^>]*id="queueLauncher"[^>]*aria-label="[^"]+"/,
    "permission-queue.html should provide a non-empty fallback aria-label on #queueLauncher"
  );

  const harness = createRendererHarness();
  const launcher = harness.elements.get("queueLauncher");
  const expectedByLang = {
    en: { open: "3 more pending · View", locked: "3 more pending · Finish typing to switch" },
    zh: { open: "还有 3 个待处理 · 查看", locked: "还有 3 个待处理 · 请先完成当前输入" },
    "zh-TW": { open: "還有 3 個待處理 · 查看", locked: "還有 3 個待處理 · 請先完成目前輸入" },
    ko: {
      open: "대기 중인 요청 3개 더 있음 · 보기",
      locked: "대기 중인 요청 3개 더 있음 · 입력을 마친 후 전환하세요",
    },
    ja: {
      open: "保留中のリクエストがあと 3 件 · 表示",
      locked: "保留中のリクエストがあと 3 件 · 入力を完了してから切り替えてください",
    },
    "pt-BR": {
      open: "Mais 3 pendentes · Ver",
      locked: "Mais 3 pendentes · Termine de digitar para alternar",
    },
    es: {
      open: "3 pendientes más · Ver",
      locked: "3 pendientes más · Termina de escribir para cambiar",
    },
  };

  let rev = 1;
  for (const [lang, expected] of Object.entries(expectedByLang)) {
    harness.show({ ...queuePayload(rev++, false), lang, switchingLocked: false });
    assert.strictEqual(
      launcher.getAttribute("aria-label"),
      expected.open,
      `${lang} unlocked aria-label`
    );
    harness.show({ ...queuePayload(rev++, false), lang, switchingLocked: true });
    assert.strictEqual(
      launcher.getAttribute("aria-label"),
      expected.locked,
      `${lang} locked aria-label`
    );
  }
});
