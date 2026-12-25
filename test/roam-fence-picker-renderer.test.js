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
    const attrs = new Map();
    return {
      id,
      style: {},
      textContent: "",
      disabled: false,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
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
      click: () => {
        for (const fn of elListeners.get("click") || []) fn({});
      },
    };
  }

  const elements = new Map([
    ["selection", makeEl("selection")],
    ["selection-size", makeEl("selection-size")],
    ["corner-anchor", makeEl("corner-anchor")],
    ["title", makeEl("title")],
    ["hint", makeEl("hint")],
    ["confirm", makeEl("confirm")],
    ["cancel", makeEl("cancel")],
    ["picker-toolbar", makeEl("picker-toolbar")],
    ["preset-center", makeEl("preset-center")],
    ["move-left", makeEl("move-left")],
    ["move-up", makeEl("move-up")],
    ["move-down", makeEl("move-down")],
    ["move-right", makeEl("move-right")],
    ["resize-narrower", makeEl("resize-narrower")],
    ["resize-wider", makeEl("resize-wider")],
    ["resize-shorter", makeEl("resize-shorter")],
    ["resize-taller", makeEl("resize-taller")],
  ]);

  const confirmedSelections = [];

  const doc = {
    documentElement: { lang: "en" },
    body: {
      style: {},
      addEventListener: (ev, fn) => {
        if (!bodyListeners.has(ev)) bodyListeners.set(ev, []);
        bodyListeners.get(ev).push(fn);
      },
      dispatchPointer: (type, event) => {
        for (const fn of bodyListeners.get(type) || []) fn(event);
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
      confirm: (sel) => confirmedSelections.push(sel),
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

  return { doc, elements, politeAnnouncements, confirmedSelections, stateHandler, flushTimers };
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

test("roam fence picker supports two-click corner placement without dragging", () => {
  const h = createRoamFenceHarness();
  h.stateHandler({
    lang: "en",
    workArea: { width: 500, height: 400 },
    minimumSize: { width: 200, height: 150 },
  });

  // Before selection, move/resize buttons and confirm are disabled
  assert.equal(h.elements.get("move-left").disabled, true);
  assert.equal(h.elements.get("resize-wider").disabled, true);
  assert.equal(h.elements.get("confirm").disabled, true);

  // First stationary click sets pending corner and shows corner anchor
  h.doc.body.dispatchPointer("pointerdown", { button: 0, pointerId: 1, clientX: 50, clientY: 60 });
  h.doc.body.dispatchPointer("pointerup", { button: 0, pointerId: 1, clientX: 52, clientY: 61 });
  assert.equal(h.elements.get("corner-anchor").style.display, "block");
  assert.equal(h.elements.get("corner-anchor").style.left, "52px");
  assert.equal(h.elements.get("corner-anchor").style.top, "61px");
  assert.equal(h.politeAnnouncements.length, 1);
  assert.match(h.politeAnnouncements[0], /First corner placed/);
  assert.equal(h.elements.get("confirm").disabled, true);

  // Second stationary click completes rectangle, hides corner anchor, enables confirm
  h.doc.body.dispatchPointer("pointerdown", {
    button: 0,
    pointerId: 2,
    clientX: 302,
    clientY: 261,
  });
  h.doc.body.dispatchPointer("pointerup", { button: 0, pointerId: 2, clientX: 302, clientY: 261 });
  assert.equal(h.elements.get("corner-anchor").style.display, "none");
  assert.equal(h.elements.get("selection").style.display, "block");
  assert.equal(h.elements.get("selection").style.width, "250px");
  assert.equal(h.elements.get("selection").style.height, "200px");
  assert.equal(h.elements.get("confirm").disabled, false);
  assert.equal(h.elements.get("move-left").disabled, false);
  h.flushTimers();
  assert.equal(h.politeAnnouncements[1], "250 × 200");

  // Confirm emits the two-click selection
  h.elements.get("confirm").click();
  assert.deepEqual({ ...h.confirmedSelections[0] }, { x: 52, y: 61, width: 250, height: 200 });
});

test("roam fence picker toolbar buttons create centered area, move, and resize with clamping", () => {
  const h = createRoamFenceHarness();
  h.stateHandler({
    lang: "en",
    workArea: { width: 400, height: 300 },
    minimumSize: { width: 200, height: 150 },
  });

  // Preset center creates 200x150 centered at (100, 75)
  h.elements.get("preset-center").click();
  assert.equal(h.elements.get("selection").style.left, "100px");
  assert.equal(h.elements.get("selection").style.top, "75px");
  assert.equal(h.elements.get("selection").style.width, "200px");
  assert.equal(h.elements.get("selection").style.height, "150px");
  assert.equal(h.elements.get("confirm").disabled, false);
  assert.equal(h.elements.get("move-left").disabled, false);

  // Single-click move right + down
  h.elements.get("move-right").click();
  h.elements.get("move-down").click();
  assert.equal(h.elements.get("selection").style.left, "110px");
  assert.equal(h.elements.get("selection").style.top, "85px");

  // Single-click resize narrower shrinks below minimum -> confirm disabled
  h.elements.get("resize-narrower").click();
  assert.equal(h.elements.get("selection").style.width, "190px");
  assert.equal(h.elements.get("confirm").disabled, true);
  h.flushTimers();
  assert.match(h.politeAnnouncements[h.politeAnnouncements.length - 1], /Too small · 190 × 150/);

  // Single-click resize wider restores valid size -> confirm enabled
  h.elements.get("resize-wider").click();
  assert.equal(h.elements.get("selection").style.width, "200px");
  assert.equal(h.elements.get("confirm").disabled, false);
});

test("roam fence picker preserves drag-to-draw and clears pending corner when dragging", () => {
  const h = createRoamFenceHarness();
  h.stateHandler({
    lang: "en",
    workArea: { width: 500, height: 400 },
    minimumSize: { width: 200, height: 150 },
  });

  // Place a pending corner first
  h.doc.body.dispatchPointer("pointerdown", { button: 0, pointerId: 1, clientX: 20, clientY: 20 });
  h.doc.body.dispatchPointer("pointerup", { button: 0, pointerId: 1, clientX: 20, clientY: 20 });
  assert.equal(h.elements.get("corner-anchor").style.display, "block");

  // Now drag beyond threshold -> clears pending corner and draws normal dragged box
  h.doc.body.dispatchPointer("pointerdown", { button: 0, pointerId: 2, clientX: 40, clientY: 50 });
  h.doc.body.dispatchPointer("pointermove", {
    button: 0,
    pointerId: 2,
    clientX: 260,
    clientY: 230,
  });
  h.doc.body.dispatchPointer("pointerup", { button: 0, pointerId: 2, clientX: 260, clientY: 230 });
  assert.equal(h.elements.get("corner-anchor").style.display, "none");
  assert.equal(h.elements.get("selection").style.left, "40px");
  assert.equal(h.elements.get("selection").style.top, "50px");
  assert.equal(h.elements.get("selection").style.width, "220px");
  assert.equal(h.elements.get("selection").style.height, "180px");
  assert.equal(h.elements.get("confirm").disabled, false);
});
