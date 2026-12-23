"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const overlayFocus = require("../src/overlay-focus-helper");

function makeElement(tagName, opts = {}) {
  const attrs = new Map(Object.entries(opts.attrs || {}));
  const classes = new Set(opts.classes || []);
  const children = [];
  const el = {
    tagName: tagName.toUpperCase(),
    id: opts.id || "",
    disabled: Boolean(opts.disabled),
    hidden: Boolean(opts.hidden),
    isConnected: opts.isConnected !== false,
    style: { ...(opts.style || {}) },
    parentNode: null,
    children,
    focusCalls: [],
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
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    appendChild(child) {
      child.parentNode = el;
      children.push(child);
      return child;
    },
    contains(target) {
      if (target === el) return true;
      for (const child of children) {
        if (child.contains(target)) return true;
      }
      return false;
    },
    querySelectorAll() {
      const results = [];
      const visit = (node) => {
        for (const child of node.children) {
          if (
            (child.tagName === "BUTTON" && !child.disabled) ||
            (child.getAttribute("tabindex") !== null && child.getAttribute("tabindex") !== "-1")
          ) {
            results.push(child);
          }
          visit(child);
        }
      };
      visit(el);
      return results;
    },
    focus(options) {
      if (opts.throwOnOptions && options !== undefined) {
        throw new TypeError("options not supported");
      }
      el.focusCalls.push(options);
      if (opts.doc) opts.doc.activeElement = el;
    },
  };
  return el;
}

test("safeFocus uses preventScroll and falls back to plain focus()", () => {
  const doc = { activeElement: null };
  const btn = makeElement("button", { doc });
  assert.equal(overlayFocus.safeFocus(btn), true);
  assert.deepEqual(btn.focusCalls, [{ preventScroll: true }]);
  assert.equal(doc.activeElement, btn);

  const legacyBtn = makeElement("button", { doc, throwOnOptions: true });
  assert.equal(overlayFocus.safeFocus(legacyBtn), true);
  assert.deepEqual(legacyBtn.focusCalls, [undefined]);
  assert.equal(doc.activeElement, legacyBtn);
});

test("syncDisclosureExpanded toggles aria-expanded cleanly", () => {
  const trigger = makeElement("button");
  overlayFocus.syncDisclosureExpanded(trigger, true);
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  overlayFocus.syncDisclosureExpanded(trigger, false);
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
});

test("restoreFocusBeforeHide moves focus to first visible interactive fallback when activeElement is inside container", () => {
  const doc = { activeElement: null };
  const container = makeElement("div", { id: "alerts-banner-container", doc });
  const dismissBtn = makeElement("button", { id: "btn-dismiss-alerts", doc });
  container.appendChild(dismissBtn);
  doc.activeElement = dismissBtn;

  const hiddenPerm = makeElement("div", {
    id: "permission-banner-container",
    classes: ["hidden"],
    doc,
  });
  const sessionList = makeElement("div", { id: "session-list", doc });
  const sessionCardBtn = makeElement("button", { id: "card-footer-1", doc });
  sessionList.appendChild(sessionCardBtn);
  const tabSessions = makeElement("button", { id: "tab-sessions", doc });

  const bySelector = new Map([
    ["#permission-banner-container", hiddenPerm],
    ["#session-list", sessionList],
    ["#tab-sessions", tabSessions],
  ]);
  doc.querySelector = (sel) => bySelector.get(sel) || null;

  const restored = overlayFocus.restoreFocusBeforeHide(
    container,
    ["#permission-banner-container", "#session-list", "#tab-sessions"],
    doc
  );
  assert.equal(restored, sessionCardBtn);
  assert.equal(doc.activeElement, sessionCardBtn);
});

test("restoreFocusBeforeHide is a no-op when focus is outside the hiding container", () => {
  const doc = { activeElement: null };
  const container = makeElement("div", { id: "alerts-banner-container", doc });
  const outsideBtn = makeElement("button", { id: "outside", doc });
  const fallbackBtn = makeElement("button", { id: "fallback", doc });
  doc.activeElement = outsideBtn;

  const restored = overlayFocus.restoreFocusBeforeHide(container, [fallbackBtn], doc);
  assert.equal(restored, null);
  assert.equal(doc.activeElement, outsideBtn);
});
