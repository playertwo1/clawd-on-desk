"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const SRC = path.join(ROOT, "src");
const TOKENS_PATH = path.join(SRC, "theme-tokens.css");
const TOKENS_CSS = fs.readFileSync(TOKENS_PATH, "utf8");

function relativeLuminance(hex) {
  const channels = [1, 3, 5]
    .map((offset) => parseInt(hex.slice(offset, offset + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(fg, bg) {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function parseTokenBlock(css) {
  const tokens = {};
  for (const match of css.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    tokens[match[1]] = match[2].trim();
  }
  return tokens;
}

function resolveHex(tokens, name) {
  let value = tokens[name];
  const seen = new Set();
  while (value && value.startsWith("var(")) {
    const inner = value.slice(4, -1).split(",")[0].trim();
    if (seen.has(inner)) break;
    seen.add(inner);
    value = tokens[inner];
  }
  return value;
}

describe("shared CSS color token sheet (src/theme-tokens.css)", () => {
  const darkSplit = TOKENS_CSS.split("@media (prefers-color-scheme: dark)");
  assert.equal(darkSplit.length, 2, "theme-tokens.css should have a dark-mode media query block");
  const lightTokens = parseTokenBlock(darkSplit[0]);
  const darkTokens = { ...lightTokens, ...parseTokenBlock(darkSplit[1]) };

  it("satisfies WCAG 2.2 AA (>= 4.5:1) for all accent and muted text token pairs", () => {
    const onFill = resolveHex(lightTokens, "--color-accent-on-fill");
    const accentFill = resolveHex(lightTokens, "--color-accent-fill");
    const accentFillHover = resolveHex(lightTokens, "--color-accent-fill-hover");

    assert.equal(onFill, "#ffffff");
    assert.equal(accentFill, "#b84e2b");
    assert.equal(accentFillHover, "#9e3f20");
    assert.ok(contrastRatio(onFill, accentFill) >= 5.0);
    assert.ok(contrastRatio(onFill, accentFillHover) >= 6.5);

    // Accent text split by surface theme
    const lightAccentText = resolveHex(lightTokens, "--color-accent-text");
    const darkAccentText = resolveHex(darkTokens, "--color-accent-text");
    assert.equal(lightAccentText, "#b84e2b");
    assert.equal(darkAccentText, "#d97757");
    assert.ok(contrastRatio(lightAccentText, "#ffffff") >= 4.5);
    assert.ok(contrastRatio(lightAccentText, "#f5f5f7") >= 4.5);
    assert.ok(contrastRatio(darkAccentText, "#111318") >= 5.3);
    assert.ok(contrastRatio(darkAccentText, "#1a1d26") >= 5.3);

    // Muted / subtle text tokens
    const lightSubtle = resolveHex(lightTokens, "--color-text-subtle");
    const darkSubtle = resolveHex(darkTokens, "--color-text-subtle");
    assert.ok(contrastRatio(lightSubtle, "#ffffff") >= 4.5);
    assert.ok(contrastRatio(lightSubtle, "#f5f5f7") >= 4.5);
    assert.ok(contrastRatio(lightSubtle, "#ececef") >= 4.5);
    assert.ok(contrastRatio(darkSubtle, "#232327") >= 4.5);
    assert.ok(contrastRatio(darkSubtle, "#1c1c1f") >= 4.5);

    // PWA dark-surface muted tokens
    const pwaFaint = resolveHex(lightTokens, "--color-pwa-text-faint");
    const pwaSubtle = resolveHex(lightTokens, "--color-pwa-text-subtle");
    assert.ok(contrastRatio(pwaFaint, "#1a1d26") >= 4.5);
    assert.ok(contrastRatio(pwaFaint, "#111318") >= 4.5);
    assert.ok(contrastRatio(pwaSubtle, "#1a1d26") >= 4.5);
    assert.ok(contrastRatio(pwaSubtle, "#232330") >= 4.5);

    // Session HUD dark muted text on composited translucent surface
    const hudDarkMuted = resolveHex(darkTokens, "--color-hud-text-muted");
    assert.ok(contrastRatio(hudDarkMuted, "#3b3b3e") >= 4.5);
    assert.ok(contrastRatio(hudDarkMuted, "#202024") >= 4.5);

    // Session tag explicit light/dark foregrounds
    assert.ok(contrastRatio(resolveHex(lightTokens, "--color-session-tag-text"), "#ffffff") >= 7.0);
    assert.ok(contrastRatio(resolveHex(darkTokens, "--color-session-tag-text"), "#18181b") >= 6.5);
  });

  it("achieves at least 5.0:1 contrast with white text across all status and tool pills", () => {
    const pillOnFill = resolveHex(lightTokens, "--color-pill-on-fill");
    assert.equal(pillOnFill, "#ffffff");
    const pillTokens = [
      "--color-pill-bash-fill",
      "--color-pill-edit-fill",
      "--color-pill-write-fill",
      "--color-pill-read-fill",
      "--color-pill-search-fill",
      "--color-pill-agent-fill",
      "--color-pill-kimi-fill",
      "--color-pill-error-fill",
    ];
    for (const token of pillTokens) {
      const fill = resolveHex(lightTokens, token);
      assert.ok(fill && /^#[0-9a-f]{6}$/i.test(fill), `${token} should resolve to a hex color`);
      assert.ok(
        contrastRatio(pillOnFill, fill) >= 5.0,
        `${token} (${fill}) with ${pillOnFill} must be >= 5.0:1 (got ${contrastRatio(pillOnFill, fill).toFixed(2)}:1)`
      );
    }
  });

  it("is linked from all desktop HTML windows with compatible style-src CSP", () => {
    const desktopWindows = [
      "dashboard.html",
      "settings.html",
      "tutorial.html",
      "bubble.html",
      "update-bubble.html",
      "session-hud.html",
      "roam-fence-picker.html",
      "permission-automation-confirmation.html",
    ];
    for (const file of desktopWindows) {
      const html = fs.readFileSync(path.join(SRC, file), "utf8");
      assert.ok(
        html.includes('<link rel="stylesheet" href="theme-tokens.css">'),
        `${file} must link theme-tokens.css`
      );
      assert.match(
        html,
        /Content-Security-Policy[^>]*style-src[^;"]*'self'/,
        `${file} CSP must allow style-src 'self'`
      );
    }
  });

  it("removes opacity reduction from .session-tag in src/bubble.css", () => {
    const bubbleCss = fs.readFileSync(path.join(SRC, "bubble.css"), "utf8");
    const match = bubbleCss.match(/\.session-tag\s*\{([^}]*)\}/);
    assert.ok(match, "bubble.css should define .session-tag");
    assert.doesNotMatch(match[1], /opacity\s*:/);
    assert.match(match[1], /var\(--color-session-tag-text/);
  });

  it("links theme-tokens.css before style.css in pwa/index.html and caches it in pwa/sw.js", () => {
    const pwaHtml = fs.readFileSync(path.join(ROOT, "pwa", "index.html"), "utf8");
    const pwaSw = fs.readFileSync(path.join(ROOT, "pwa", "sw.js"), "utf8");
    const tokensLink = '<link rel="stylesheet" href="/mobile/theme-tokens.css?v=__CLAWD_APP_VERSION__">';
    const styleLink = '<link rel="stylesheet" href="/mobile/style.css?v=__CLAWD_APP_VERSION__">';
    assert.ok(pwaHtml.includes(tokensLink), "pwa/index.html must link /mobile/theme-tokens.css");
    assert.ok(
      pwaHtml.indexOf(tokensLink) < pwaHtml.indexOf(styleLink),
      "pwa/index.html must link theme-tokens.css before style.css"
    );
    assert.ok(pwaSw.includes('"/mobile/theme-tokens.css"'), "pwa/sw.js must list /mobile/theme-tokens.css");
  });
});
