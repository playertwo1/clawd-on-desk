"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const statusIndicator = require("../src/status-indicator");
const { i18n, SUPPORTED_LANGS } = require("../src/i18n");

const ROOT = path.join(__dirname, "..");

function createSimpleDom() {
  class El {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.className = "";
      this.children = [];
      this.attributes = {};
      this.dataset = {};
      this.style = {};
      this.textContent = "";
      this.innerHTML = "";
      this.title = "";
      this.hidden = false;
      this.disabled = false;
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) set.add(n);
          this.className = [...set].join(" ");
        },
        contains: (name) => this.className.split(/\s+/).includes(name),
      };
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
    }
    setAttributeNS(_ns, k, v) {
      this.setAttribute(k, v);
    }
    getAttribute(k) {
      return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null;
    }
    appendChild(child) {
      this.children.push(child);
      return child;
    }
    append(...children) {
      this.children.push(...children);
    }
    replaceChildren(...children) {
      this.children = children;
    }
    addEventListener() {}
  }
  const elements = new Map();
  const doc = {
    createElement: (tag) => new El(tag),
    createElementNS: (_ns, tag) => new El(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), children: [] }),
    createDocumentFragment: () => new El("fragment"),
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, new El("div"));
      return elements.get(id);
    },
    querySelectorAll: () => [],
    addEventListener: () => {},
    elements,
  };
  return { El, doc };
}

function walk(node) {
  const out = [node];
  for (const child of node.children || []) {
    out.push(...walk(child));
  }
  return out;
}

describe("status-indicator UMD module", () => {
  it("maps every session state to a unique geometric shape, CSS class, and i18n key", () => {
    const states = ["running", "done", "interrupted", "idle"];
    const descriptors = states.map((s) => statusIndicator.sessionStatusIndicator(s));
    const shapes = descriptors.map((d) => d.shape);
    const svgs = descriptors.map((d) => d.svg);
    assert.strictEqual(
      new Set(shapes).size,
      4,
      "all four session states must have distinct shapes"
    );
    assert.strictEqual(
      new Set(svgs).size,
      4,
      "all four session states must have distinct SVG markup"
    );
    assert.deepStrictEqual(
      descriptors.map((d) => [d.state, d.shape, d.className, d.labelKey]),
      [
        ["running", "circle", "dot-running", "sessionBadgeRunning"],
        ["done", "check-badge", "dot-done", "sessionBadgeDone"],
        ["interrupted", "warning-triangle", "dot-interrupted", "sessionBadgeInterrupted"],
        ["idle", "hollow-ring", "dot-idle", "sessionBadgeIdle"],
      ]
    );
    for (const d of descriptors) {
      assert.match(d.svg, /<svg\b[^>]*aria-hidden="true"/);
      for (const lang of SUPPORTED_LANGS) {
        assert.strictEqual(typeof i18n[lang][d.labelKey], "string", `${lang}.${d.labelKey}`);
        assert.ok(i18n[lang][d.labelKey].trim().length > 0, `${lang}.${d.labelKey} non-empty`);
      }
    }
    assert.strictEqual(statusIndicator.sessionStatusIndicator("unknown").state, "idle");
    assert.strictEqual(statusIndicator.sessionStatusIndicator(null).state, "idle");
  });

  it("maps quota severities and thresholds to distinct glyphs and localized keys", () => {
    assert.strictEqual(statusIndicator.quotaSeverityFromPercent(0), "ok");
    assert.strictEqual(statusIndicator.quotaSeverityFromPercent(59), "ok");
    assert.strictEqual(statusIndicator.quotaSeverityFromPercent(60), "warn");
    assert.strictEqual(statusIndicator.quotaSeverityFromPercent(85), "warn");
    assert.strictEqual(statusIndicator.quotaSeverityFromPercent(86), "hot");
    assert.strictEqual(statusIndicator.quotaSeverityFromPercent(100), "hot");
    assert.strictEqual(statusIndicator.quotaSeverityFromPercent(90, { stale: true }), "stale");

    const ok = statusIndicator.quotaSeverityIndicator("ok");
    const warn = statusIndicator.quotaSeverityIndicator("sev-warn");
    const hot = statusIndicator.quotaSeverityIndicator("sev-hot");
    const stale = statusIndicator.quotaSeverityIndicator("is-stale");

    assert.strictEqual(ok.shape, "none");
    assert.strictEqual(ok.svg, "");
    assert.strictEqual(warn.shape, "triangle");
    assert.strictEqual(warn.className, "sev-warn");
    assert.strictEqual(warn.labelKey, "quotaSeverityWarning");
    assert.strictEqual(hot.shape, "octagon");
    assert.strictEqual(hot.className, "sev-hot");
    assert.strictEqual(hot.labelKey, "quotaSeverityCritical");
    assert.strictEqual(stale.shape, "dashed-ring");
    assert.strictEqual(stale.className, "is-stale");
    assert.strictEqual(stale.labelKey, "quotaStateStale");

    assert.strictEqual(new Set([warn.svg, hot.svg, stale.svg]).size, 3);
    for (const d of [warn, hot, stale]) {
      assert.match(d.svg, /<svg\b[^>]*aria-hidden="true"/);
      for (const lang of SUPPORTED_LANGS) {
        assert.strictEqual(typeof i18n[lang][d.labelKey], "string", `${lang}.${d.labelKey}`);
        assert.ok(i18n[lang][d.labelKey].trim().length > 0, `${lang}.${d.labelKey} non-empty`);
      }
    }
  });

  it("builds proportional dashed stroke-dasharray values for stale arcs", () => {
    const circ = 2 * Math.PI * 11;
    assert.strictEqual(statusIndicator.buildStaleArcDasharray(0, circ), `0 ${circ.toFixed(2)}`);
    const halfDash = statusIndicator.buildStaleArcDasharray(circ * 0.5, circ);
    const parts = halfDash.split(" ").map(Number);
    assert.ok(parts.length >= 4, "stale arc must have multiple dash segments");
    const total = parts.reduce((sum, n) => sum + n, 0);
    assert.ok(
      Math.abs(total - circ) < 0.2,
      `segments sum (${total}) should approximate circumference (${circ})`
    );
  });

  it("is loaded via local <script> tag in all three renderer HTML files", () => {
    for (const file of ["session-hud.html", "dashboard.html", "quota-ring.html"]) {
      const html = fs.readFileSync(path.join(ROOT, "src", file), "utf8");
      assert.match(
        html,
        /<script src="\.\/status-indicator\.js"><\/script>/,
        `${file} missing script tag`
      );
    }
  });
});

describe("renderer integration with status-indicator", () => {
  it("renders distinct geometric SVGs and localized .sr-only text in Session HUD even when hudShowStateLabels is false", () => {
    const { doc } = createSimpleDom();
    const context = {
      document: doc,
      window: {
        sessionHudAPI: {
          onLangChange() {},
          onSessionSnapshot() {},
          getI18n: async () => ({ lang: "en", translations: i18n.en }),
          focusSession() {},
          openDashboard() {},
          setPinned() {},
        },
      },
      console,
      Date,
      setInterval: () => 0,
      setTimeout: () => 0,
      clearTimeout: () => {},
    };
    context.globalThis = context;
    vm.createContext(context);
    for (const file of [
      "document-lang.js",
      "session-focus-unavailable.js",
      "session-hud-tagged-fallback.js",
      "status-indicator.js",
      "session-hud-renderer.js",
    ]) {
      vm.runInContext(fs.readFileSync(path.join(ROOT, "src", file), "utf8"), context);
    }
    context.__i18n = { lang: "en", translations: i18n.en };
    vm.runInContext(
      "i18nPayload = __i18n; snapshot = { ...snapshot, hudShowStateLabels: false };",
      context
    );

    const states = ["running", "done", "interrupted", "idle"];
    const seenSvgs = new Set();
    for (const badge of states) {
      context.__s = {
        id: `s-${badge}`,
        displayTitle: `Session ${badge}`,
        badge,
        canFocus: true,
        updatedAt: Date.now(),
      };
      const row = vm.runInContext("createRowForSession(__s, Date.now())", context);
      const dot = walk(row).find((n) => n.className.includes("dot-"));
      assert.ok(dot, `missing dot for ${badge}`);
      assert.strictEqual(dot.className, `dot dot-${badge}`);
      assert.match(dot.innerHTML, /<svg\b[^>]*aria-hidden="true"/);
      seenSvgs.add(dot.innerHTML);
      const sr = walk(dot).find((n) => n.className === "sr-only");
      assert.ok(sr, `missing .sr-only label for ${badge}`);
      const expectedLabel = i18n.en[statusIndicator.sessionStatusIndicator(badge).labelKey];
      assert.strictEqual(sr.textContent, expectedLabel);
      assert.strictEqual(dot.title, expectedLabel);
    }
    assert.strictEqual(seenSvgs.size, 4);

    const folded = vm.runInContext("createFoldedRow(2)", context);
    const foldedDot = walk(folded).find((n) => n.className === "dot dot-idle");
    assert.ok(foldedDot);
    assert.match(foldedDot.innerHTML, /<svg\b[^>]*aria-hidden="true"/);
    assert.strictEqual(
      walk(foldedDot).find((n) => n.className === "sr-only")?.textContent,
      i18n.en.sessionBadgeIdle
    );
  });

  it("renders Dashboard quota severity glyphs, .sr-only labels, and card badge SVGs", () => {
    const { doc } = createSimpleDom();
    const context = {
      document: doc,
      window: {
        dashboardAPI: {
          onLangChange() {},
          onSessionSnapshot() {},
          getI18n: async () => ({ lang: "en", translations: i18n.en }),
          getSnapshot: async () => ({ sessions: [], orderedIds: [], accountQuota: [] }),
        },
      },
      console,
      Intl,
      Date,
      setInterval: () => 0,
      setTimeout: () => 0,
      clearTimeout: () => {},
      requestAnimationFrame: (cb) => cb(),
    };
    context.globalThis = context;
    vm.createContext(context);
    for (const file of [
      "document-lang.js",
      "session-focus-unavailable.js",
      "language-picker.js",
      "quota-balance.js",
      "status-indicator.js",
      "dashboard-renderer.js",
    ]) {
      vm.runInContext(fs.readFileSync(path.join(ROOT, "src", file), "utf8"), context);
    }
    context.__i18n = { lang: "en", translations: i18n.en };
    vm.runInContext("i18nPayload = __i18n;", context);

    const okBar = vm.runInContext(
      'buildQuotaHalfBar("5h", { usedPercent: 45 }, "countdown", "claudeQuota", "outer")',
      context
    );
    assert.strictEqual(
      walk(okBar).filter((n) => n.className.includes("quota-severity-glyph")).length,
      0
    );

    const warnBar = vm.runInContext(
      'buildQuotaHalfBar("5h", { usedPercent: 60 }, "countdown", "claudeQuota", "outer")',
      context
    );
    const warnGlyph = walk(warnBar).find((n) => n.className.includes("quota-severity-glyph"));
    assert.ok(warnGlyph);
    assert.strictEqual(warnGlyph.className, "quota-severity-glyph sev-warn");
    assert.match(warnGlyph.innerHTML, /<svg\b[^>]*aria-hidden="true"/);
    assert.strictEqual(
      walk(warnGlyph).find((n) => n.className === "sr-only")?.textContent,
      i18n.en.quotaSeverityWarning
    );

    const hotBar = vm.runInContext(
      'buildQuotaHalfBar("7d", { usedPercent: 92 }, "date", "claudeQuota", "inner")',
      context
    );
    const hotGlyph = walk(hotBar).find((n) => n.className.includes("quota-severity-glyph"));
    assert.ok(hotGlyph);
    assert.strictEqual(hotGlyph.className, "quota-severity-glyph sev-hot");
    assert.strictEqual(
      walk(hotGlyph).find((n) => n.className === "sr-only")?.textContent,
      i18n.en.quotaSeverityCritical
    );

    const main = doc.createElement("div");
    context.__main = main;
    context.__session = { id: "s1", agentId: "claude", badge: "done", updatedAt: Date.now() };
    vm.runInContext("appendMeta(__main, __session, Date.now())", context);
    const badgeDot = walk(main).find((n) => n.className === "dot");
    assert.ok(badgeDot);
    assert.strictEqual(badgeDot.getAttribute("aria-hidden"), "true");
    assert.strictEqual(badgeDot.innerHTML, statusIndicator.sessionStatusIndicator("done").svg);
  });

  it("renders Orbit severity glyphs for warn/hot and dashed stroke-dasharray for stale arcs", () => {
    const { doc } = createSimpleDom();
    const context = {
      document: doc,
      window: {
        quotaRingAPI: {
          onLangChange() {},
          onSnapshot() {},
          getI18n: async () => null,
          openDashboard() {},
        },
      },
      Date,
      Math,
      Promise,
      setInterval: () => 0,
    };
    context.globalThis = context;
    vm.createContext(context);
    for (const file of [
      "document-lang.js",
      "quota-balance.js",
      "status-indicator.js",
      "quota-ring-renderer.js",
    ]) {
      vm.runInContext(fs.readFileSync(path.join(ROOT, "src", file), "utf8"), context);
    }
    const now = 2_000_000;
    context.__now = now;
    context.__warnSource = {
      claudeQuota: {
        lastSeenAt: now,
        group: {
          claudeFiveHour: {
            usedPercent: 68,
            resetAt: now + 3_600_000,
            windowMinutes: 300,
            lastSeenAt: now,
          },
        },
      },
    };
    const warnRow = vm.runInContext(
      "buildCoinRow(buildCoinModel(__warnSource, RING_PROVIDERS[1], __now, false), __now)",
      context
    );
    const warnGlyph = walk(warnRow).find((n) => n.className === "quota-severity-glyph sev-warn");
    assert.ok(warnGlyph, "expected sev-warn glyph in Orbit readout");
    assert.strictEqual(warnRow.children[0].children[0].textContent, "68%");

    context.__staleSource = {
      claudeQuota: {
        lastSeenAt: now - 10 * 60_000,
        group: {
          claudeFiveHour: {
            usedPercent: 72,
            resetAt: now + 3_600_000,
            windowMinutes: 300,
            lastSeenAt: now - 10 * 60_000,
          },
        },
      },
    };
    const staleModel = vm.runInContext(
      "buildCoinModel(__staleSource, RING_PROVIDERS[1], __now, false)",
      context
    );
    context.__staleModel = staleModel;
    const staleSvg = vm.runInContext("buildCoinSvg(__staleModel)", context);
    const staleFill = staleSvg.children.find(
      (c) =>
        typeof c.attributes.class === "string" &&
        c.attributes.class.includes("fill") &&
        c.attributes.class.includes("is-stale")
    );
    assert.ok(staleFill, "expected stale fill circle");
    assert.strictEqual(staleFill.attributes["stroke-linecap"], "butt");
    assert.ok(
      staleFill.attributes["stroke-dasharray"].split(" ").length >= 4,
      "stale fill should use segmented dasharray"
    );
    const staleRow = vm.runInContext("buildCoinRow(__staleModel, __now)", context);
    assert.strictEqual(
      walk(staleRow).filter((n) => n.className.includes("quota-severity-glyph")).length,
      0,
      "stale readout should not display live severity glyph"
    );
  });
});
