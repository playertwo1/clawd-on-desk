"use strict";

// The Orbit coins (quota-ring.html) and the Dashboard bars (dashboard.html)
// are separate browser documents that cannot share a stylesheet, so the
// provider palette and the severity colors live in both. This suite pins the
// mirror: same tokens, same values, same thresholds — and guards the two
// palette invariants the comments in quota-ring.html promise:
//   1. identity hues stay distinct, except for DeepSeek's documented soft-blue
//      neighbors (the original Kimi draft accidentally reused Claude's blue);
//   2. identity hues stay clear of the warm alert band that sev-warn/sev-hot
//      own, so a warm arc/bar still means exactly one thing.

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const quotaRingHtml = fs.readFileSync(path.join(__dirname, "..", "src", "quota-ring.html"), "utf8");
const dashboardHtml = fs.readFileSync(path.join(__dirname, "..", "src", "dashboard.html"), "utf8");
const quotaRingRenderer = fs.readFileSync(
  path.join(__dirname, "..", "src", "quota-ring-renderer.js"),
  "utf8"
);
const dashboardRenderer = fs.readFileSync(
  path.join(__dirname, "..", "src", "dashboard-renderer.js"),
  "utf8"
);

const PROVIDERS = ["claude", "codex", "antigravity", "kimi"];
const SLOTS = ["outer", "inner"];
// DeepSeek uses a softer blue to avoid a harsh coin. It deliberately sits near
// Claude weekly and Kimi 5h; its single ring, whale and money readout distinguish
// it from their dual rings and percentage readouts. Other pairs keep the floor.
const CLOSE_HUE_EXCEPTIONS = new Set(["claude-inner|deepseek-outer", "deepseek-outer|kimi-outer"]);

function tokens(source, prefix) {
  const found = {};
  for (const match of source.matchAll(
    new RegExp(`${prefix}([a-z]+)-(outer|inner):\\s*(#[0-9a-fA-F]{6})`, "g")
  )) {
    found[`${match[1]}-${match[2]}`] = match[3].toLowerCase();
  }
  return found;
}

function scalarToken(source, name) {
  const match = source.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`));
  return match ? match[1].toLowerCase() : null;
}

function hexToHue(hex) {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === min) return 0;
  const d = max - min;
  let h;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}

function hueDistance(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

function hexToRgb(hex) {
  const clean = hex.replace("#", "").trim();
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fgHex, bgHex) {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractDashboardQuotaBlocks(html) {
  const darkMatch = html.match(
    /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([^}]*--id-claude-outer[\s\S]*?)\}\s*\}/
  );
  assert.ok(darkMatch, "dashboard.html is missing dark-mode :root quota palette block");
  const withoutDark = html.replace(darkMatch[0], "");
  const lightMatch = withoutDark.match(/:root\s*\{([^}]*--id-claude-outer[\s\S]*?)\}/);
  assert.ok(lightMatch, "dashboard.html is missing light-mode :root quota palette block");
  return { lightBlock: lightMatch[1], darkBlock: darkMatch[1] };
}

const { lightBlock: dashboardLightBlock, darkBlock: dashboardDarkBlock } =
  extractDashboardQuotaBlocks(dashboardHtml);

describe("quota palette mirror across Orbit and Dashboard", () => {
  it("declares the same provider/slot identity tokens with the same dark-mode values in both surfaces", () => {
    const ring = tokens(quotaRingHtml, "--id-");
    const dashDark = tokens(dashboardDarkBlock, "--id-");
    const dashLight = tokens(dashboardLightBlock, "--id-");
    for (const provider of PROVIDERS) {
      for (const slot of SLOTS) {
        const name = `${provider}-${slot}`;
        assert.ok(ring[name], `quota-ring.html is missing --id-${name}`);
        assert.ok(dashDark[name], `dashboard.html dark mode is missing --id-${name}`);
        assert.ok(dashLight[name], `dashboard.html light mode is missing --id-${name}`);
        assert.strictEqual(
          dashDark[name],
          ring[name],
          `dark --id-${name} diverged: ring ${ring[name]} vs dashboard ${dashDark[name]}`
        );
        assert.match(
          dashboardHtml,
          new RegExp(
            `\\.quota-bar-fill\\.pv-${provider}Quota\\.rg-${slot}\\s*\\{[^}]*var\\(--id-${name}\\)`
          ),
          `dashboard.html has no bar rule painting ${provider}/${slot} in its identity hue`
        );
        assert.match(
          quotaRingHtml,
          new RegExp(`\\.pv-${provider}Quota\\.rg-${slot}\\s*\\{[^}]*--ring-id`),
          `quota-ring.html has no coin rule resolving ${provider}/${slot}`
        );
      }
    }
  });

  it("mirrors the DeepSeek color only for its single balance ring", () => {
    for (const source of [quotaRingHtml, dashboardDarkBlock]) {
      assert.strictEqual(tokens(source, "--id-")["deepseek-outer"], "#7aa0e8");
      assert.strictEqual(tokens(source, "--id-")["deepseek-inner"], undefined);
    }
    assert.ok(tokens(dashboardLightBlock, "--id-")["deepseek-outer"]);
    assert.strictEqual(tokens(dashboardLightBlock, "--id-")["deepseek-inner"], undefined);
    assert.match(quotaRingHtml, /\.pv-deepseekQuota\.rg-outer\s*\{[^}]*var\(--id-deepseek-outer\)/);
    assert.match(dashboardHtml, /\.pv-deepseekQuota\.rg-outer\s*\{[^}]*var\(--id-deepseek-outer\)/);
  });

  it("keeps every identity hue unique and each provider's two windows apart in dark and light modes", () => {
    const names = [...PROVIDERS.flatMap((p) => SLOTS.map((s) => `${p}-${s}`)), "deepseek-outer"];
    for (const [label, palette] of [
      ["Orbit/dark", tokens(quotaRingHtml, "--id-")],
      ["Dashboard light", tokens(dashboardLightBlock, "--id-")],
    ]) {
      const values = names.map((name) => palette[name]);
      assert.strictEqual(
        new Set(values).size,
        values.length,
        `${label}: two rings share one exact color`
      );
      for (const provider of PROVIDERS) {
        assert.notStrictEqual(
          palette[`${provider}-outer`],
          palette[`${provider}-inner`],
          `${label}: ${provider} paints its outer and inner rings the same color`
        );
        // Same family, still tellable apart: the pair stays at least 25° apart.
        const gap = hueDistance(
          hexToHue(palette[`${provider}-outer`]),
          hexToHue(palette[`${provider}-inner`])
        );
        assert.ok(
          gap >= 25,
          `${label}: ${provider}'s window hues are only ${gap.toFixed(1)}° apart`
        );
      }
      // Cross-provider floor. 10° legalizes the tightest pre-existing pair
      // (Codex cyan vs Antigravity sky, ~10.4°) while forbidding exact/near
      // duplicates like the original Kimi/Claude collision.
      for (let i = 0; i < names.length; i += 1) {
        for (let j = i + 1; j < names.length; j += 1) {
          const pair = [names[i], names[j]].sort().join("|");
          if (CLOSE_HUE_EXCEPTIONS.has(pair)) continue;
          const gap = hueDistance(hexToHue(palette[names[i]]), hexToHue(palette[names[j]]));
          assert.ok(
            gap >= 10,
            `${label}: ${names[i]} and ${names[j]} are only ${gap.toFixed(1)}° apart`
          );
        }
      }
    }
  });

  it("keeps identity hues out of the warm alert band owned by severity in dark and light modes", () => {
    const ring = tokens(quotaRingHtml, "--id-");
    for (const source of [quotaRingHtml, dashboardDarkBlock]) {
      assert.strictEqual(scalarToken(source, "--sev-warn"), "#fbbf24");
      assert.strictEqual(scalarToken(source, "--sev-hot"), "#f87171");
    }
    const darkAlerts = ["#fbbf24", "#f87171"].map(hexToHue);
    for (const [name, value] of Object.entries(ring)) {
      for (const alertHue of darkAlerts) {
        const gap = hueDistance(hexToHue(value), alertHue);
        assert.ok(gap >= 25, `dark --id-${name} sits ${gap.toFixed(1)}° from an alert hue`);
      }
    }

    const dashLight = tokens(dashboardLightBlock, "--id-");
    const lightWarn = scalarToken(dashboardLightBlock, "--sev-warn");
    const lightHot = scalarToken(dashboardLightBlock, "--sev-hot");
    assert.ok(lightWarn, "dashboard.html light mode is missing --sev-warn");
    assert.ok(lightHot, "dashboard.html light mode is missing --sev-hot");
    const lightAlerts = [lightWarn, lightHot].map(hexToHue);
    for (const [name, value] of Object.entries(dashLight)) {
      for (const alertHue of lightAlerts) {
        const gap = hueDistance(hexToHue(value), alertHue);
        assert.ok(gap >= 25, `light --id-${name} sits ${gap.toFixed(1)}° from an alert hue`);
      }
    }
  });

  it("keeps light-mode dashboard quota tokens within 2° of Orbit hues and >= 3.0:1 WCAG 1.4.11 contrast", () => {
    const ring = tokens(quotaRingHtml, "--id-");
    const dashLight = tokens(dashboardLightBlock, "--id-");
    const names = [...PROVIDERS.flatMap((p) => SLOTS.map((s) => `${p}-${s}`)), "deepseek-outer"];

    for (const name of names) {
      const drift = hueDistance(hexToHue(dashLight[name]), hexToHue(ring[name]));
      assert.ok(
        drift <= 2.0,
        `light --id-${name} (${dashLight[name]}) drifted ${drift.toFixed(2)}° from Orbit (${ring[name]})`
      );
      const ratioTrack = contrastRatio(dashLight[name], "#ececef");
      assert.ok(
        ratioTrack >= 3.0,
        `light --id-${name} (${dashLight[name]}) contrast on #ececef is ${ratioTrack.toFixed(2)}:1 (< 3.0:1)`
      );
      const ratioSurface = contrastRatio(dashLight[name], "#ffffff");
      assert.ok(
        ratioSurface >= 3.0,
        `light --id-${name} (${dashLight[name]}) contrast on #ffffff is ${ratioSurface.toFixed(2)}:1 (< 3.0:1)`
      );
    }

    const lightWarn = scalarToken(dashboardLightBlock, "--sev-warn");
    const lightHot = scalarToken(dashboardLightBlock, "--sev-hot");
    for (const [label, hex] of [
      ["--sev-warn", lightWarn],
      ["--sev-hot", lightHot],
    ]) {
      const ratioTrack = contrastRatio(hex, "#ececef");
      assert.ok(
        ratioTrack >= 3.0,
        `light ${label} (${hex}) contrast on #ececef is ${ratioTrack.toFixed(2)}:1 (< 3.0:1)`
      );
      const ratioSurface = contrastRatio(hex, "#ffffff");
      assert.ok(
        ratioSurface >= 3.0,
        `light ${label} (${hex}) contrast on #ffffff is ${ratioSurface.toFixed(2)}:1 (< 3.0:1)`
      );
    }

    assert.match(
      dashboardHtml,
      /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*\.quota-bar-track\s*\{[^}]*border:\s*1px solid CanvasText;[\s\S]*\.quota-bar-fill[\s\S]*background:\s*Highlight;[\s\S]*\.quota-severity-glyph\.sev-warn\s*\{[^}]*color:\s*CanvasText;[\s\S]*\.quota-severity-glyph\.sev-hot\s*\{[^}]*color:\s*Highlight;/
    );
  });

  it("mirrors the 60/85 severity thresholds across both renderers", () => {
    assert.match(quotaRingRenderer, /WARN_AT = 60/);
    assert.match(quotaRingRenderer, /HOT_AT = 85/);
    assert.match(dashboardRenderer, /QUOTA_WARN_AT = 60/);
    assert.match(dashboardRenderer, /QUOTA_HOT_AT = 85/);
    assert.match(dashboardRenderer, /function quotaSeverityClass\(usedPercent\)/);
    // The bar carries the same classes the coin uses: provider, logical
    // window, severity.
    assert.match(
      dashboardRenderer,
      /`quota-bar-fill pv-\$\{providerKey\} rg-\$\{ringSlot\} \$\{quotaSeverityClass/
    );
    assert.match(dashboardHtml, /\.quota-bar-fill\.sev-warn\s*\{[^}]*var\(--sev-warn\)/);
    assert.match(dashboardHtml, /\.quota-bar-fill\.sev-hot\s*\{[^}]*var\(--sev-hot\)/);
  });

  it("paints Dashboard-only Spark bars in the Codex family hues", () => {
    assert.match(
      dashboardHtml,
      /\.quota-bar-fill\.pv-codexSparkQuota\.rg-outer\s*\{[^}]*var\(--id-codex-outer\)/
    );
    assert.match(
      dashboardHtml,
      /\.quota-bar-fill\.pv-codexSparkQuota\.rg-inner\s*\{[^}]*var\(--id-codex-inner\)/
    );
  });
});
