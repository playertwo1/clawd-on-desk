"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function createPermissionQueueHarness() {
  const listeners = new Map();
  const doc = {
    visibilityState: "hidden",
    activeElement: null,
  };

  function makeNode(tagName, id = "") {
    const attrs = new Map();
    const classes = new Set();
    const nodeListeners = new Map();
    const children = [];
    const node = {
      tagName: tagName.toUpperCase(),
      id,
      type: "",
      disabled: false,
      title: "",
      textContent: "",
      scrollHeight: 120,
      parentNode: null,
      children,
      isConnected: true,
      style: {},
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c),
        toggle: (c, force) => {
          if (force === undefined) {
            if (classes.has(c)) {
              classes.delete(c);
              return false;
            }
            classes.add(c);
            return true;
          }
          if (force) classes.add(c);
          else classes.delete(c);
          return Boolean(force);
        },
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      addEventListener: (ev, fn) => {
        if (!nodeListeners.has(ev)) nodeListeners.set(ev, []);
        nodeListeners.get(ev).push(fn);
      },
      dispatchEvent: (ev) => {
        for (const fn of nodeListeners.get(ev.type) || []) fn(ev);
      },
      appendChild(child) {
        child.parentNode = node;
        children.push(child);
        return child;
      },
      append(...items) {
        for (const item of items) node.appendChild(item);
      },
      contains(target) {
        if (target === node) return true;
        for (const child of children) {
          if (child.contains(target)) return true;
        }
        return false;
      },
      querySelector(selector) {
        if (selector === ".queue-row:not([disabled])") {
          const stack = [...children];
          while (stack.length) {
            const cur = stack.shift();
            if (cur.className && cur.className.split(" ").includes("queue-row") && !cur.disabled) {
              return cur;
            }
            stack.push(...cur.children);
          }
        }
        return null;
      },
      focus() {
        doc.activeElement = node;
      },
    };
    Object.defineProperty(node, "className", {
      get: () => Array.from(classes).join(" "),
      set: (val) => {
        classes.clear();
        for (const part of String(val || "")
          .split(/\s+/)
          .filter(Boolean))
          classes.add(part);
      },
    });
    Object.defineProperty(node, "textContent", {
      get: () => node._text || "",
      set: (val) => {
        node._text = String(val ?? "");
        if (val === "") children.length = 0;
      },
    });
    return node;
  }

  const card = makeNode("main", "queueCard");
  const launcher = makeNode("button", "queueLauncher");
  const launcherCopy = makeNode("span", "queueLauncherCopy");
  const launcherAction = makeNode("span", "queueLauncherAction");
  const title = makeNode("h2", "queueTitle");
  const closeButton = makeNode("button", "queueClose");
  const list = makeNode("div", "queueList");
  card.append(launcher, closeButton, list);

  const byId = new Map([
    ["queueCard", card],
    ["queueLauncher", launcher],
    ["queueLauncherCopy", launcherCopy],
    ["queueLauncherAction", launcherAction],
    ["queueTitle", title],
    ["queueClose", closeButton],
    ["queueList", list],
  ]);

  doc.getElementById = (id) => byId.get(id) || null;
  doc.createElement = (tag) => makeNode(tag);

  let onShowHandler = null;
  const apiCalls = { open: 0, close: 0, ack: [], select: [] };
  const windowObj = {
    document: doc,
    permissionQueueAPI: {
      onShow: (fn) => {
        onShowHandler = fn;
      },
      open: () => {
        apiCalls.open++;
      },
      close: () => {
        apiCalls.close++;
      },
      acknowledge: (ack) => {
        apiCalls.ack.push(ack);
      },
      select: (sel) => {
        apiCalls.select.push(sel);
      },
    },
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatchEvent: (ev) => {
      for (const fn of listeners.get(ev.type) || []) fn(ev);
    },
  };

  const sandbox = {
    window: windowObj,
    globalThis: windowObj,
    document: doc,
    requestAnimationFrame: (fn) => fn(),
  };

  const docLangSrc = fs.readFileSync(path.join(__dirname, "../src/document-lang.js"), "utf8");
  const helperSrc = fs.readFileSync(path.join(__dirname, "../src/overlay-focus-helper.js"), "utf8");
  const rendererSrc = fs.readFileSync(
    path.join(__dirname, "../src/permission-queue-renderer.js"),
    "utf8"
  );
  vm.runInNewContext(docLangSrc, sandbox, { filename: "document-lang.js" });
  vm.runInNewContext(helperSrc, sandbox, { filename: "overlay-focus-helper.js" });
  vm.runInNewContext(rendererSrc, sandbox, { filename: "permission-queue-renderer.js" });

  return { doc, card, launcher, closeButton, list, windowObj, apiCalls, render: onShowHandler };
}

test("permission queue syncs aria-expanded and moves focus between launcher and drawer", () => {
  const h = createPermissionQueueHarness();
  h.doc.activeElement = h.launcher;

  h.render({
    revision: 1,
    lang: "en",
    drawerOpen: false,
    hiddenCount: 2,
    totalCount: 3,
    switchingLocked: false,
    sessions: [],
  });
  assert.equal(h.launcher.getAttribute("aria-expanded"), "false");
  assert.equal(h.doc.activeElement, h.launcher);

  h.render({
    revision: 2,
    lang: "en",
    drawerOpen: true,
    hiddenCount: 2,
    totalCount: 3,
    switchingLocked: false,
    sessions: [
      {
        agentLabel: "Claude",
        sessionLabel: "workspace",
        entries: [{ uiEntryId: "u1", toolLabel: "Bash", summary: "ls", action: "view" }],
      },
    ],
  });
  assert.equal(h.launcher.getAttribute("aria-expanded"), "true");
  assert.equal(h.card.classList.contains("drawer"), true);
  assert.equal(h.doc.activeElement.className.includes("queue-row"), true);

  // Escape closes drawer and next collapsed render restores focus to launcher
  let prevented = false;
  h.windowObj.dispatchEvent({
    type: "keydown",
    key: "Escape",
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(h.apiCalls.close, 1);

  h.render({
    revision: 3,
    lang: "en",
    drawerOpen: false,
    hiddenCount: 2,
    totalCount: 3,
    switchingLocked: false,
    sessions: [],
  });
  assert.equal(h.launcher.getAttribute("aria-expanded"), "false");
  assert.equal(h.doc.activeElement, h.launcher);
});

test("permission queue focuses #queueClose when all rows are disabled or empty", () => {
  const h = createPermissionQueueHarness();
  h.render({
    revision: 1,
    lang: "en",
    drawerOpen: true,
    hiddenCount: 0,
    totalCount: 0,
    switchingLocked: true,
    sessions: [],
  });
  assert.equal(h.doc.activeElement, h.closeButton);
});
