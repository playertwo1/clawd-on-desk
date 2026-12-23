"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function createRoamFenceHarness() {
  const docListeners = new Map();
  const bodyListeners = new Map();
  const politeAnnouncements = [];
  const timers = [];
  let nextTimerId = 1;

  function makeEl(id) {
    const classes = new Set();
    const elListeners = new Map();
    return {
      id,
      style: {},
      textContent: "",
      disabled: false,
      classList: {
        toggle: (c, force) => {
          if (force) classes.add(c);
          else classes.delete(c);
          return Boolean(force);
        },
        contains: (c) => classes.has(c),
      },
      addEventListener: (ev, fn) => {
        if (!elListeners.has(ev)) elListeners.set(ev, []);
        elListeners.get(ev).push(fn);
      },
    };
  }

  const elements = new Map([
    ["selection", makeEl("selection")],
    ["selection-size", makeEl("selection-size")],
    ["title", makeEl("title")],
    ["hint", makeEl("hint")],
    ["confirm", makeEl("confirm")],
    ["cancel", makeEl("cancel")],
  ]);

  const doc = {
    documentElement: { lang: "en" },
    body: {
      style: {},
      addEventListener: (ev, fn) => {
        if (!bodyListeners.has(ev)) bodyListeners.set(ev, []);
        bodyListeners.get(ev).push(fn);
      },
      setPointerCapture: () => {},
      releasePointerCapture: () => {},
    },
    getElementById: (id) => elements.get(id) || null,
    addEventListener: (ev, fn) => {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    dispatchKeydown: (event) => {
      for (const fn of docListeners.get("keydown") || []) fn(event);
    },
  };

  let stateHandler = null;
  const windowObj = {
    document: doc,
    ClawdLiveAnnouncer: {
      announcePolite: (msg) => politeAnnouncements.push(msg),
    },
    roamFencePickerAPI: {
      onState: (fn) => {
        stateHandler = fn;
      },
      ready: () => {},
      applied: () => {},
      confirm: () => {},
      cancel: () => {},
    },
  };

  const sandbox = {
    window: windowObj,
    globalThis: windowObj,
    document: doc,
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const entry = timers.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    },
  };

  const geomSrc = fs.readFileSync(
    path.join(__dirname, "../src/roam-fence-picker-geometry.js"),
    "utf8"
  );
  const rendererSrc = fs.readFileSync(
    path.join(__dirname, "../src/roam-fence-picker-renderer.js"),
    "utf8"
  );
  vm.runInNewContext(geomSrc, sandbox, { filename: "roam-fence-picker-geometry.js" });
  vm.runInNewContext(rendererSrc, sandbox, { filename: "roam-fence-picker-renderer.js" });

  function flushTimers() {
    while (timers.length) {
      const t = timers.shift();
      if (!t.cleared) t.fn();
    }
  }

  return { doc, elements, politeAnnouncements, stateHandler, flushTimers };
}

test("roam fence picker debounces polite live announcements on keyboard arrow and Shift+arrow updates", () => {
  const h = createRoamFenceHarness();
  h.stateHandler({
    lang: "en",
    workArea: { width: 400, height: 300 },
    minimumSize: { width: 200, height: 150 },
  });

  // First arrow creates centered selection (200x150)
  h.doc.dispatchKeydown({ key: "ArrowRight", shiftKey: false, preventDefault: () => {} });
  // Rapid second Shift+ArrowLeft shrinks below minimum width (190x150)
  h.doc.dispatchKeydown({ key: "ArrowLeft", shiftKey: true, preventDefault: () => {} });

  // Before debounce fires, nothing announced yet
  assert.equal(h.politeAnnouncements.length, 0);

  // After debounce fires, only the latest debounced status is announced
  h.flushTimers();
  assert.equal(h.politeAnnouncements.length, 1);
  assert.match(h.politeAnnouncements[0], /Too small · 190 × 150/);
  assert.equal(h.elements.get("confirm").disabled, true);

  // Grow back to valid size
  h.doc.dispatchKeydown({ key: "ArrowRight", shiftKey: true, preventDefault: () => {} });
  h.flushTimers();
  assert.equal(h.politeAnnouncements.length, 2);
  assert.equal(h.politeAnnouncements[1], "200 × 150");
  assert.equal(h.elements.get("confirm").disabled, false);
});
