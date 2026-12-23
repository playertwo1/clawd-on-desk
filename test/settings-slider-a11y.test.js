"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { parseDocument } = require("htmlparser2");

const SRC_DIR = path.join(__dirname, "..", "src");

class FakeClassList {
  constructor(owner) {
    this._owner = owner;
    this._set = new Set();
  }
  _syncFromString(str) {
    this._set = new Set(
      String(str || "")
        .split(/\s+/)
        .filter(Boolean)
    );
  }
  _syncToOwner() {
    this._owner._className = [...this._set].join(" ");
  }
  add(...tokens) {
    for (const token of tokens) {
      if (token) this._set.add(token);
    }
    this._syncToOwner();
  }
  remove(...tokens) {
    for (const token of tokens) this._set.delete(token);
    this._syncToOwner();
  }
  toggle(token, force) {
    if (force === true) {
      this._set.add(token);
      this._syncToOwner();
      return true;
    }
    if (force === false) {
      this._set.delete(token);
      this._syncToOwner();
      return false;
    }
    if (this._set.has(token)) {
      this._set.delete(token);
      this._syncToOwner();
      return false;
    }
    this._set.add(token);
    this._syncToOwner();
    return true;
  }
  contains(token) {
    return this._set.has(token);
  }
}

class FakeElement {
  constructor(tagName) {
    this.tagName = String(tagName || "div").toUpperCase();
    this.children = [];
    this.parentNode = null;
    this._attrs = new Map();
    this._listeners = new Map();
    this._className = "";
    this.classList = new FakeClassList(this);
    this._textContent = "";
    this.value = "";
    this.type = "";
    this.id = "";
    this.title = "";
    this.hidden = false;
    this.disabled = false;
    this.tabIndex = 0;
    this.dataset = {};
    this._styles = new Map();
    this.style = {
      setProperty: (k, v) => this._styles.set(k, String(v)),
      getPropertyValue: (k) => this._styles.get(k) || "",
      removeProperty: (k) => this._styles.delete(k),
    };
  }
  get className() {
    return this._className;
  }
  set className(val) {
    this._className = String(val || "");
    this.classList._syncFromString(this._className);
  }
  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join("");
  }
  set textContent(val) {
    this._textContent = val == null ? "" : String(val);
    this.children = [];
  }
  set innerHTML(val) {
    this._textContent = "";
    this.children = [];
    this._rawHtml = val ? String(val) : "";
    if (!this._rawHtml) return;
    const doc = parseDocument(this._rawHtml);
    const buildNode = (domNode) => {
      if (domNode.type === "text") return null;
      if (domNode.type !== "tag" && domNode.type !== "script" && domNode.type !== "style") {
        return null;
      }
      const el = new FakeElement(domNode.name);
      if (domNode.attribs) {
        for (const [k, v] of Object.entries(domNode.attribs)) {
          el.setAttribute(k, v);
        }
      }
      let text = "";
      for (const child of domNode.children || []) {
        if (child.type === "text") {
          text += child.data;
        } else {
          const built = buildNode(child);
          if (built) el.appendChild(built);
        }
      }
      if (text && el.children.length === 0) el._textContent = text;
      return el;
    };
    for (const child of doc.children || []) {
      const built = buildNode(child);
      if (built) this.appendChild(built);
    }
  }
  get innerHTML() {
    return this._rawHtml || "";
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child, ref) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx === -1) this.children.push(child);
    else this.children.splice(idx, 0, child);
    return child;
  }
  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx !== -1) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  setAttribute(name, val) {
    const str = String(val);
    this._attrs.set(name, str);
    if (name === "id") this.id = str;
    if (name === "class") this.className = str;
    if (name === "title") this.title = str;
    if (name === "type") this.type = str;
  }
  getAttribute(name) {
    if (name === "id" && this.id) return this.id;
    return this._attrs.has(name) ? this._attrs.get(name) : null;
  }
  removeAttribute(name) {
    this._attrs.delete(name);
    if (name === "id") this.id = "";
  }
  hasAttribute(name) {
    if (name === "id" && this.id) return true;
    return this._attrs.has(name);
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    const set = this._listeners.get(type);
    if (set) set.delete(fn);
  }
  dispatchEvent(event) {
    const set = this._listeners.get(event.type);
    if (!set) return;
    for (const fn of [...set]) fn(event);
  }
  contains(node) {
    if (node === this) return true;
    return this.children.some((c) => c.contains(node));
  }
  matches(selector) {
    const sel = selector.trim();
    if (sel.startsWith("#")) return this.id === sel.slice(1);
    const attrMatch = sel.match(/^([a-z0-9_-]*)\[([a-z0-9_-]+)="([^"]+)"\]$/i);
    if (attrMatch) {
      const [, tag, attr, expected] = attrMatch;
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      const actual = attr === "type" ? this.type : this.getAttribute(attr);
      return actual === expected;
    }
    if (sel.startsWith(".")) {
      return sel
        .slice(1)
        .split(".")
        .every((cls) => this.classList.contains(cls));
    }
    return this.tagName === sel.toUpperCase();
  }
  querySelectorAll(selector) {
    const parts = selector.trim().split(/\s+/);
    const results = [];
    const walk = (node, ancestors) => {
      for (const child of node.children) {
        if (matchesChain(child, ancestors, parts)) results.push(child);
        walk(child, [...ancestors, child]);
      }
    };
    walk(this, [this]);
    return results;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  focus() {}
}

function matchesChain(node, ancestors, parts) {
  if (!node.matches(parts[parts.length - 1])) return false;
  let partIdx = parts.length - 2;
  let ancIdx = ancestors.length - 1;
  while (partIdx >= 0 && ancIdx >= 0) {
    if (ancestors[ancIdx].matches(parts[partIdx])) partIdx--;
    ancIdx--;
  }
  return partIdx < 0;
}

function createFakeDocument() {
  const body = new FakeElement("body");
  return {
    body,
    documentElement: new FakeElement("html"),
    createElement: (tag) => new FakeElement(tag),
    getElementById: (id) => {
      const walk = (node) => {
        if (node.id === id) return node;
        for (const child of node.children) {
          const found = walk(child);
          if (found) return found;
        }
        return null;
      };
      return walk(body);
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

function loadSettingsHarness({ settingsAPI = {}, snapshot = {} } = {}) {
  const document = createFakeDocument();
  const context = {
    console,
    document,
    navigator: { platform: "Linux" },
    URL,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (cb) => {
      cb();
      return 1;
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    settingsAPI: {
      getTextScaleContext: () => Promise.resolve({ percent: 120, min: 80, max: 200, step: 5 }),
      onTextScaleContextChanged: () => () => {},
      getSizeContext: () => Promise.resolve({ ui: 30, synced: true, overMax: false }),
      onSizeContextChanged: () => () => {},
      getPreviewSoundUrl: () => Promise.resolve(null),
      command: () => Promise.resolve({ status: "ok" }),
      update: () => Promise.resolve({ status: "ok" }),
      ...settingsAPI,
    },
  };
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);

  const files = [
    "shortcut-actions.js",
    "language-picker.js",
    "settings-size-slider.js",
    "settings-i18n.js",
    "settings-anim-overrides-merge.js",
    ...require("./helpers/settings-ui-core-scripts").SETTINGS_UI_CORE_SCRIPTS,
    "settings-tab-general.js",
    "settings-tab-notifications.js",
    "settings-tab-pet.js",
    "settings-tab-anim-overrides.js",
  ];
  for (const file of files) {
    vm.runInContext(fs.readFileSync(path.join(SRC_DIR, file), "utf8"), context);
  }

  const core = context.ClawdSettingsCore;
  core.state.snapshot = {
    lang: "en",
    soundMuted: false,
    soundVolume: 0.65,
    size: "P:9",
    theme: "clawd",
    themeOverrides: {},
    ...snapshot,
  };
  context.ClawdSettingsTabGeneral.init(core);
  context.ClawdSettingsTabNotifications.init(core);
  context.ClawdSettingsTabPet.init(core);
  context.ClawdSettingsTabAnimOverrides.init(core);

  return { core, document, context };
}

describe("Settings slider helpers and accessible wiring", () => {
  it("buildSlider throws when both ariaLabel and ariaLabelledBy are missing", () => {
    const { core } = loadSettingsHarness();
    assert.throws(
      () => core.helpers.buildSlider({ min: 0, max: 100, value: 50 }),
      /ariaLabel or ariaLabelledBy/
    );
  });

  it("buildSlider applies ARIA attributes, fill CSS var, aria-valuetext, and disposes cleanly", () => {
    const { core } = loadSettingsHarness();
    const events = [];
    const slider = core.helpers.buildSlider({
      className: "volume-slider",
      min: 0,
      max: 100,
      step: 5,
      value: 25,
      ariaLabelledBy: "lbl-1",
      ariaDescribedBy: "desc-1",
      fillCssVar: "--volume-fill",
      formatValueText: (v) => `${v}%`,
      onInput: ({ value }) => events.push(value),
    });

    assert.equal(slider.element.type, "range");
    assert.equal(slider.element.getAttribute("aria-labelledby"), "lbl-1");
    assert.equal(slider.element.getAttribute("aria-describedby"), "desc-1");
    assert.equal(slider.element.getAttribute("aria-valuetext"), "25%");
    assert.equal(slider.element.style.getPropertyValue("--volume-fill"), "25%");
    assert.equal(core.state.mountedControls.sliders.size, 1);

    slider.element.value = "80";
    slider.element.dispatchEvent({ type: "input" });
    assert.deepStrictEqual(events, [80]);
    assert.equal(slider.element.getAttribute("aria-valuetext"), "80%");
    assert.equal(slider.element.style.getPropertyValue("--volume-fill"), "80%");

    slider.setValue(40);
    assert.equal(slider.element.getAttribute("aria-valuetext"), "40%");
    assert.equal(slider.element.style.getPropertyValue("--volume-fill"), "40%");

    core.ops.clearMountedControls();
    assert.equal(core.state.mountedControls.sliders.size, 0);
    slider.element.value = "95";
    slider.element.dispatchEvent({ type: "input" });
    assert.deepStrictEqual(events, [80], "disposed sliders must stop firing callbacks");
  });

  it("buildSliderRow requires an explicit accessible name on interactive readout buttons", () => {
    const { core } = loadSettingsHarness();
    assert.throws(
      () =>
        core.helpers.buildSliderRow({
          label: "Scale",
          min: 80,
          max: 200,
          value: 100,
          readout: { interactive: true, title: "Reset" },
        }),
      /ariaLabel or formatAriaLabel/
    );
    assert.equal(
      core.state.mountedControls.sliders.size,
      0,
      "failed buildSliderRow must dispose its slider"
    );
  });

  it("wires accessible names, descriptions, aria-valuetext, and reset button aria-label on General Text Scale row", async () => {
    const { core, document } = loadSettingsHarness();
    const panel = document.createElement("section");
    document.body.appendChild(panel);
    core.tabs.general.render(panel, core);
    await new Promise((r) => setTimeout(r, 10));

    const slider = panel.querySelector(".text-scale-slider");
    const readout = panel.querySelector(".text-scale-readout");
    assert.ok(slider, "Text Scale slider should render");
    assert.ok(readout, "Text Scale reset button should render");

    const labelId = slider.getAttribute("aria-labelledby");
    const descId = slider.getAttribute("aria-describedby");
    assert.ok(labelId, "Text Scale slider must have aria-labelledby");
    assert.ok(descId, "Text Scale slider must have aria-describedby");
    assert.equal(document.getElementById(labelId).textContent, core.helpers.t("rowTextScale"));
    assert.equal(document.getElementById(descId).textContent, core.helpers.t("rowTextScaleDesc"));
    assert.equal(slider.getAttribute("aria-valuetext"), "120%");
    assert.equal(readout.tagName, "BUTTON");
    assert.equal(
      readout.getAttribute("aria-label"),
      `${core.helpers.t("textScaleResetTitle")} (120%)`
    );
  });

  it("wires accessible name, description, aria-valuetext, and aria-hidden static readout on Notifications Volume row", () => {
    const { core, document } = loadSettingsHarness({ snapshot: { soundVolume: 0.65 } });
    const panel = document.createElement("section");
    document.body.appendChild(panel);
    core.tabs.notifications.render(panel, core);

    const slider = panel.querySelector(".volume-slider");
    const readout = panel.querySelector(".volume-readout");
    assert.ok(slider, "Sound Volume slider should render");
    assert.ok(readout, "Sound Volume readout should render");

    const labelId = slider.getAttribute("aria-labelledby");
    const descId = slider.getAttribute("aria-describedby");
    assert.equal(document.getElementById(labelId).textContent, core.helpers.t("rowVolume"));
    assert.equal(document.getElementById(descId).textContent, core.helpers.t("rowVolumeDesc"));
    assert.equal(slider.getAttribute("aria-valuetext"), "65%");
    assert.equal(readout.tagName, "SPAN");
    assert.equal(readout.getAttribute("aria-hidden"), "true");
  });

  it("wires accessible name, description, over-max hint, and reset button aria-label on Pet Size row", async () => {
    const { core, document } = loadSettingsHarness({
      settingsAPI: {
        getSizeContext: () => Promise.resolve({ ui: 100, synced: false, overMax: true }),
      },
    });
    const panel = document.createElement("section");
    document.body.appendChild(panel);
    core.tabs.pet.render(panel, core);
    await new Promise((r) => setTimeout(r, 10));

    const slider = panel.querySelector(".size-slider");
    const readout = panel.querySelector(".size-readout");
    const warning = panel.querySelector(".size-over-max-hint");
    assert.ok(slider, "Pet Size slider should render");
    assert.ok(readout, "Pet Size reset button should render");
    assert.ok(warning, "Pet Size over-max warning should render");

    const labelId = slider.getAttribute("aria-labelledby");
    const descIds = (slider.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
    assert.equal(document.getElementById(labelId).textContent, core.helpers.t("rowSize"));
    assert.ok(descIds.length === 2, "over-max Pet Size should link both description and warning");
    assert.ok(descIds.includes(warning.id), "aria-describedby should include warning ID");
    assert.equal(slider.getAttribute("aria-valuetext"), "100%+");
    assert.equal(
      readout.getAttribute("aria-label"),
      `${core.helpers.t("rowSizeResetTitle")} (100%+)`
    );
  });

  it("wires accessible names, unit descriptions, and ms aria-valuetext on all four Animation Overrides timing rows", () => {
    const { core, document } = loadSettingsHarness();
    const card = {
      id: "state:idle",
      slotType: "state",
      stateKey: "idle",
      triggerKind: "idle",
      label: "Idle",
      currentFile: "clawd-idle.svg",
      defaultFile: "clawd-idle.svg",
      supportsAutoReturn: true,
      supportsDuration: true,
      autoReturnMs: 3000,
      durationMs: 4500,
      suggestedDurationMs: 3000,
      transition: { in: 200, out: 150 },
    };
    core.runtime.animationOverridesData = {
      theme: { id: "clawd", name: "Clawd" },
      assets: [],
      sections: [{ id: "idle", cards: [card] }],
      cards: [card],
      sounds: [],
    };
    core.runtime.animOverridesSubtab = "animations";
    core.runtime.expandedOverrideRowIds.add(card.id);

    const panel = document.createElement("section");
    document.body.appendChild(panel);
    core.tabs.animOverrides.render(panel, core);

    const rows = panel.querySelectorAll(".anim-override-slider-row");
    assert.equal(rows.length, 4, "should render Fade In, Fade Out, Duration, and Idle Duration");

    const expectedLabels = [
      core.helpers.t("animOverridesFadeIn"),
      core.helpers.t("animOverridesFadeOut"),
      core.helpers.t("animOverridesDuration"),
      core.helpers.t("animOverridesDurationIdle"),
    ];
    const expectedValues = ["200 ms", "150 ms", "3000 ms", "4500 ms"];

    rows.forEach((row, index) => {
      const labelEl = row.querySelector(".anim-override-slider-label");
      const unitEl = row.querySelector(".anim-override-slider-unit");
      const range = row.querySelector('input[type="range"]');
      const number = row.querySelector('input[type="number"]');

      assert.ok(labelEl.id, "slider label must have a unique DOM ID");
      assert.ok(unitEl.id, "slider unit must have a unique DOM ID");
      assert.equal(labelEl.textContent, expectedLabels[index]);
      assert.equal(range.getAttribute("aria-labelledby"), labelEl.id);
      assert.equal(range.getAttribute("aria-describedby"), unitEl.id);
      assert.equal(range.getAttribute("aria-valuetext"), expectedValues[index]);
      assert.equal(number.getAttribute("aria-labelledby"), labelEl.id);
      assert.equal(number.getAttribute("aria-describedby"), unitEl.id);
    });
  });
});
