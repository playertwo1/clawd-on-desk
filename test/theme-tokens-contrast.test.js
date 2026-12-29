"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const SRC_DIR = path.join(__dirname, "..", "src");

function hexToRgb(hex) {
  const clean = hex.replace("#", "").trim();
  const full =
    clean.length === 3
      ? clean
          .split("")
          .map((c) => c + c)
          .join("")
      : clean;
  return [
    Number.parseInt(full.slice(0, 2), 16),
    Number.parseInt(full.slice(2, 4), 16),
    Number.parseInt(full.slice(4, 6), 16),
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

function parseTokenBlock(css, selectorPattern) {
  const match = css.match(selectorPattern);
  assert.ok(match, `Expected CSS block matching ${selectorPattern}`);
  const tokens = {};
  for (const [, name, value] of match[1].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    tokens[name] = value.trim();
  }
  return tokens;
}

function resolveColor(tokens, key) {
  const val = tokens[key];
  assert.ok(val && /^#[0-9a-f]{3,6}$/i.test(val), `Expected hex color for ${key}, got ${val}`);
  return val;
}

describe("shared desktop theme tokens and WCAG AA contrast", () => {
  const themeCss = fs.readFileSync(path.join(SRC_DIR, "theme-tokens.css"), "utf8");
  const bubbleTokensCss = fs.readFileSync(path.join(SRC_DIR, "bubble-tokens.css"), "utf8");

  const lightTheme = parseTokenBlock(themeCss, /:root\s*\{([\s\S]*?)\}/);
  const darkThemeOverrides = parseTokenBlock(
    themeCss,
    /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([\s\S]*?)\}/
  );
  const darkTheme = { ...lightTheme, ...darkThemeOverrides };

  const lightBubble = parseTokenBlock(bubbleTokensCss, /:root\s*\{([\s\S]*?)\}/);
  const darkBubbleOverrides = parseTokenBlock(
    bubbleTokensCss,
    /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([\s\S]*?)\}/
  );
  const darkBubble = { ...lightBubble, ...darkBubbleOverrides };

  it("meets WCAG AA (>= 4.5:1) for all light theme text, pill, and accent pairs", () => {
    const lightSurfaces = ["#ffffff", "#f5f5f7", "#f5f4f1", "#f5f5f5", "#f4f4f6"];
    const accent = resolveColor(lightTheme, "--accent");
    const accentHover = resolveColor(lightTheme, "--accent-hover");
    const onAccent = resolveColor(lightTheme, "--on-accent");
    const pillText = resolveColor(lightTheme, "--pill-text");

    for (const surface of lightSurfaces) {
      for (const fgKey of [
        "--text-secondary",
        "--text-tertiary",
        "--accent-text",
        "--danger-text",
        "--warning-text",
        "--success-text",
        "--status-pass-text",
        "--status-warning-text",
        "--status-critical-text",
      ]) {
        const fg = resolveColor(lightTheme, fgKey);
        const ratio = contrastRatio(fg, surface);
        assert.ok(
          ratio >= 4.5,
          `Light ${fgKey} (${fg}) on ${surface} contrast ${ratio.toFixed(2)} < 4.5`
        );
      }
    }
    assert.ok(
      contrastRatio(onAccent, accent) >= 4.5,
      "Light --on-accent on --accent contrast < 4.5"
    );
    assert.ok(
      contrastRatio(onAccent, accentHover) >= 4.5,
      "Light --on-accent on --accent-hover contrast < 4.5"
    );

    for (const pillKey of [
      "--pill-orange",
      "--pill-blue",
      "--pill-purple",
      "--pill-green",
      "--pill-teal",
      "--pill-pink",
      "--pill-indigo",
      "--pill-danger",
    ]) {
      const bg = resolveColor(lightTheme, pillKey);
      const ratio = contrastRatio(pillText, bg);
      assert.ok(ratio >= 4.5, `Pill text on ${pillKey} (${bg}) contrast ${ratio.toFixed(2)} < 4.5`);
    }
  });

  it("meets WCAG AA (>= 4.5:1) for all dark theme text and accent pairs", () => {
    const darkSurfaces = ["#18181b", "#1c1c1e", "#1c1c1f", "#232327", "#242322"];
    const accent = resolveColor(darkTheme, "--accent");
    const accentHover = resolveColor(darkTheme, "--accent-hover");
    const onAccent = resolveColor(darkTheme, "--on-accent");

    for (const surface of darkSurfaces) {
      for (const fgKey of [
        "--text-secondary",
        "--text-tertiary",
        "--accent-text",
        "--danger-text",
        "--warning-text",
        "--success-text",
        "--status-pass-text",
        "--status-warning-text",
        "--status-critical-text",
      ]) {
        const fg = resolveColor(darkTheme, fgKey);
        const ratio = contrastRatio(fg, surface);
        assert.ok(
          ratio >= 4.5,
          `Dark ${fgKey} (${fg}) on ${surface} contrast ${ratio.toFixed(2)} < 4.5`
        );
      }
    }
    assert.ok(
      contrastRatio(onAccent, accent) >= 4.5,
      "Dark --on-accent on --accent contrast < 4.5"
    );
    assert.ok(
      contrastRatio(onAccent, accentHover) >= 4.5,
      "Dark --on-accent on --accent-hover contrast < 4.5"
    );
  });

  it("meets WCAG AA (>= 4.5:1) for bubble pills, primary button, and queue accent in light and dark themes", () => {
    const pillKeys = [
      "--bubble-primary-bg",
      "--bubble-primary-hover-bg",
      "--bubble-pill-orange",
      "--bubble-pill-teal",
      "--bubble-pill-green",
      "--bubble-pill-blue",
      "--bubble-pill-purple",
      "--bubble-pill-pink",
      "--bubble-pill-error",
      "--bubble-pill-indigo",
    ];
    for (const key of pillKeys) {
      const ratio = contrastRatio("#ffffff", resolveColor(lightBubble, key));
      assert.ok(ratio >= 4.5, `White text on ${key} contrast ${ratio.toFixed(2)} < 4.5`);
    }
    assert.ok(
      contrastRatio(resolveColor(lightBubble, "--queue-accent"), "#ffffff") >= 4.5,
      "Light --queue-accent must meet AA on #ffffff"
    );
    assert.ok(
      contrastRatio(resolveColor(darkBubble, "--queue-accent"), "#1c1c1e") >= 4.5,
      "Dark --queue-accent must meet AA on #1c1c1e"
    );
  });

  it("links theme-tokens.css across all 6 desktop HTML surfaces", () => {
    const surfaces = [
      "settings.html",
      "dashboard.html",
      "tutorial.html",
      "session-hud.html",
      "roam-fence-picker.html",
      "bubble.html",
    ];
    for (const file of surfaces) {
      const html = fs.readFileSync(path.join(SRC_DIR, file), "utf8");
      assert.match(
        html,
        /href=["'](?:\.\/)?theme-tokens\.css["']/,
        `${file} must link theme-tokens.css`
      );
    }
  });

  it("links bubble-tokens.css in bubble, permission-queue, and update-bubble and provides queue focus rings", () => {
    for (const file of ["bubble.html", "permission-queue.html", "update-bubble.html"]) {
      const html = fs.readFileSync(path.join(SRC_DIR, file), "utf8");
      assert.match(
        html,
        /href=["'](?:\.\/)?bubble-tokens\.css["']/,
        `${file} must link bubble-tokens.css`
      );
    }
    const queueCss = fs.readFileSync(path.join(SRC_DIR, "permission-queue.css"), "utf8");
    assert.match(queueCss, /\.queue-launcher:focus-visible/);
    assert.match(queueCss, /\.queue-close:focus-visible/);
    assert.match(queueCss, /\.queue-row:focus-visible/);
  });

  it("enforces WCAG AA (>= 4.5:1) across bootstrap, tutorial, dashboard, settings, update-bubble, session-hud, and PWA surfaces", () => {
    function blendHex(fgHex, bgHex, alpha) {
      const parse = (h) => {
        const clean = h.replace("#", "").trim();
        return [0, 2, 4].map((i) => parseInt(clean.slice(i, i + 2), 16));
      };
      const fg = parse(fgHex);
      const bg = parse(bgHex);
      const mixed = fg.map((c, i) => Math.round(c * alpha + bg[i] * (1 - alpha)));
      return `#${mixed.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
    }

    const bootstrapCss = fs.readFileSync(path.join(SRC_DIR, "bootstrap-shell.css"), "utf8");
    const tutorialHtml = fs.readFileSync(path.join(SRC_DIR, "tutorial.html"), "utf8");
    const dashboardHtml = fs.readFileSync(path.join(SRC_DIR, "dashboard.html"), "utf8");
    const settingsCss = fs.readFileSync(path.join(SRC_DIR, "settings.css"), "utf8");
    const updateBubbleHtml = fs.readFileSync(path.join(SRC_DIR, "update-bubble.html"), "utf8");
    const sessionHudHtml = fs.readFileSync(path.join(SRC_DIR, "session-hud.html"), "utf8");
    const pwaCss = fs.readFileSync(path.join(__dirname, "..", "pwa", "style.css"), "utf8");

    // 1. No color: #ffffff paired with background: var(--accent)
    assert.match(bootstrapCss, /\.bootstrap-retry-btn\s*\{[^}]*color:\s*var\(--on-accent\)/);
    assert.match(dashboardHtml, /\.quick-digit-badge\s*\{[^}]*color:\s*var\(--on-accent\)/);
    assert.match(
      dashboardHtml,
      /\.session-history-toggle:hover:not\(:disabled\)\s*\{[^}]*color:\s*var\(--on-accent\)/
    );
    assert.match(
      settingsCss,
      /\.doctor-fix-button:hover:not\(:disabled\)\s*\{[^}]*color:\s*var\(--on-accent\)/
    );

    // 2. Tutorial .hero-fallback uses --on-accent
    assert.match(tutorialHtml, /\.hero-fallback\s*\{[^}]*color:\s*var\(--on-accent\)/);

    // 3. Update bubble .version uses --text-secondary and dark --danger-bg uses --pill-danger
    assert.match(updateBubbleHtml, /\.version\s*\{[^}]*color:\s*var\(--text-secondary\)/);
    assert.match(updateBubbleHtml, /--danger-bg:\s*var\(--pill-danger\)/);
    assert.ok(contrastRatio("#52525b", "#f4f4f5") >= 4.5, "Light .version on --cmd-bg >= 4.5");
    assert.ok(contrastRatio("#ffffff", "#b91c1c") >= 4.5, "Dark .btn-danger >= 4.5");
    assert.ok(contrastRatio("#ffffff", "#991b1b") >= 4.5, "Dark .btn-danger:hover >= 4.5");

    // 4. Session HUD dark .chip-thinking (#a5b4fc on rgba(99,102,241,0.20) over #202024)
    assert.match(
      sessionHudHtml,
      /\.chip-thinking\s*\{\s*background:\s*rgba\(99,\s*102,\s*241,\s*0\.20\);\s*color:\s*#a5b4fc;/
    );
    const darkThinkingBg = blendHex("#6366f1", "#202024", 0.2);
    assert.ok(
      contrastRatio("#a5b4fc", darkThinkingBg) >= 4.5,
      "Dark .chip-thinking must meet >= 4.5:1"
    );

    // 5. PWA light --green (#166534) and .session-card.stale without opacity
    assert.match(pwaCss, /--green:\s*#166534;/);
    const lightGreenBg = blendHex("#15803d", "#ffffff", 0.1);
    assert.ok(
      contrastRatio("#166534", lightGreenBg) >= 4.5,
      "PWA light .state-badge.working must meet >= 4.5:1"
    );
    assert.doesNotMatch(pwaCss, /\.session-card\.stale\s*\{[^}]*opacity\s*:/);
    assert.doesNotMatch(
      pwaCss,
      /\.permission-state-stale\s+\.permission-card\s*\{[^}]*opacity\s*:/
    );
    assert.doesNotMatch(dashboardHtml, /\.card-quick-tombstone\s*\{[^}]*opacity\s*:/);
  });

  it("defines shared stale card tokens with AA contrast and dashed borders across desktop and PWA", () => {
    const lightStaleSurface = resolveColor(lightTheme, "--surface-stale");
    const lightStaleBorder = resolveColor(lightTheme, "--border-stale");
    const darkStaleSurface = resolveColor(darkTheme, "--surface-stale");
    const darkStaleBorder = resolveColor(darkTheme, "--border-stale");

    assert.ok(
      contrastRatio(lightStaleBorder, lightStaleSurface) >= 3.0,
      "Light --border-stale vs --surface-stale must meet >= 3.0:1"
    );
    assert.ok(
      contrastRatio(darkStaleBorder, darkStaleSurface) >= 3.0,
      "Dark --border-stale vs --surface-stale must meet >= 3.0:1"
    );
    for (const fgKey of ["--text-secondary", "--text-tertiary"]) {
      assert.ok(
        contrastRatio(resolveColor(lightTheme, fgKey), lightStaleSurface) >= 4.5,
        `Light ${fgKey} on --surface-stale must meet >= 4.5:1`
      );
      assert.ok(
        contrastRatio(resolveColor(darkTheme, fgKey), darkStaleSurface) >= 4.5,
        `Dark ${fgKey} on --surface-stale must meet >= 4.5:1`
      );
    }

    assert.match(
      themeCss,
      /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*--surface-stale:\s*Canvas;[\s\S]*--border-stale:\s*GrayText;/
    );

    const dashboardHtml = fs.readFileSync(path.join(SRC_DIR, "dashboard.html"), "utf8");
    const pwaCss = fs.readFileSync(path.join(__dirname, "..", "pwa", "style.css"), "utf8");

    assert.match(
      dashboardHtml,
      /\.card-quick-tombstone\s*\{[^}]*background:\s*var\(--surface-stale\);[^}]*border-style:\s*dashed;[^}]*border-color:\s*var\(--border-stale\);/
    );
    assert.match(
      dashboardHtml,
      /\.card-quick-tombstone\s+\.quick-digit-badge\s*\{[^}]*background:\s*var\(--surface-alt\);[^}]*color:\s*var\(--text\);/
    );

    assert.match(pwaCss, /--surface-stale:\s*#202024;/);
    assert.match(pwaCss, /--border-stale:\s*#7e7e88;/);
    assert.match(
      pwaCss,
      /@media\s*\(prefers-color-scheme:\s*light\)\s*\{[\s\S]*--surface-stale:\s*#f4f4f6;[\s\S]*--border-stale:\s*#76767e;/
    );
    assert.match(
      pwaCss,
      /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*--surface-stale:\s*Canvas;[\s\S]*--border-stale:\s*GrayText;/
    );
    assert.match(
      pwaCss,
      /\.session-card\.stale\s*\{[^}]*border-style:\s*dashed;[^}]*border-color:\s*var\(--border-stale\);[^}]*background:\s*var\(--surface-stale\);/
    );
    assert.match(
      pwaCss,
      /\.permission-state-stale\s+\.permission-card\s*\{[^}]*background:\s*var\(--surface-stale\);[^}]*border-style:\s*dashed;[^}]*border-color:\s*var\(--border-stale\);/
    );
    assert.match(
      pwaCss,
      /\.stale-pill\s*\{[^}]*color:\s*var\(--muted\);[^}]*background:\s*var\(--surface-stale\);[^}]*border:\s*1px dashed var\(--border-stale\);/
    );
  });

  it("defines mirrored stale-surface tokens with forced-colors fallbacks and >= 4.5:1 contrast without container opacity", () => {
    function parseRgbaAndBlend(rgbaStr, bgHex) {
      const match = rgbaStr.match(/rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)/i);
      assert.ok(match, `Expected rgba() color, got ${rgbaStr}`);
      const fg = [Number(match[1]), Number(match[2]), Number(match[3])];
      const alpha = Number(match[4]);
      const bg = hexToRgb(bgHex);
      const mixed = fg.map((c, i) => Math.round(c * alpha + bg[i] * (1 - alpha)));
      return `#${mixed.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
    }

    function resolveTokenHex(tokens, fallbackTheme, key) {
      const raw = tokens[key];
      assert.ok(raw, `Expected token ${key}`);
      if (/^#[0-9a-f]{3,6}$/i.test(raw)) return raw;
      const varMatch = raw.match(/^var\(\s*(--[a-z0-9-]+)(?:\s*,\s*([^)]+))?\s*\)$/i);
      assert.ok(varMatch, `Expected hex or var() for ${key}, got ${raw}`);
      const refName = varMatch[1];
      if (fallbackTheme[refName] && /^#[0-9a-f]{3,6}$/i.test(fallbackTheme[refName])) {
        return fallbackTheme[refName];
      }
      const fallback = varMatch[2] ? varMatch[2].trim() : "";
      assert.ok(/^#[0-9a-f]{3,6}$/i.test(fallback), `Could not resolve hex for ${key}: ${raw}`);
      return fallback;
    }

    const dashboardHtml = fs.readFileSync(path.join(SRC_DIR, "dashboard.html"), "utf8");
    const pwaCss = fs.readFileSync(path.join(__dirname, "..", "pwa", "style.css"), "utf8");

    const forcedTheme = parseTokenBlock(
      themeCss,
      /@media\s*\(forced-colors:\s*active\)\s*\{\s*:root\s*\{([\s\S]*?)\}/
    );
    const pwaDark = parseTokenBlock(pwaCss, /:root\s*\{([\s\S]*?)\}/);
    const pwaLightOverrides = parseTokenBlock(
      pwaCss,
      /@media\s*\(prefers-color-scheme:\s*light\)\s*\{\s*:root\s*\{([\s\S]*?)\}/
    );
    const pwaLight = { ...pwaDark, ...pwaLightOverrides };
    const pwaForced = parseTokenBlock(
      pwaCss,
      /@media\s*\(forced-colors:\s*active\)\s*\{\s*:root\s*\{([\s\S]*?)\}/
    );

    // 1. Shared tokens exist in src/theme-tokens.css and are mirrored identically in pwa/style.css
    const lightSurfaceStale = resolveColor(lightTheme, "--surface-stale");
    const lightBorderStale = resolveColor(lightTheme, "--border-stale");
    const darkSurfaceStale = resolveColor(darkTheme, "--surface-stale");
    const darkBorderStale = resolveColor(darkTheme, "--border-stale");

    assert.strictEqual(resolveColor(pwaLight, "--surface-stale"), lightSurfaceStale);
    assert.strictEqual(resolveColor(pwaLight, "--border-stale"), lightBorderStale);
    assert.strictEqual(resolveColor(pwaDark, "--surface-stale"), darkSurfaceStale);
    assert.strictEqual(resolveColor(pwaDark, "--border-stale"), darkBorderStale);

    // 2. Forced-colors fallbacks declared in both desktop theme-tokens.css and pwa/style.css
    assert.strictEqual(forcedTheme["--surface-stale"], "Canvas");
    assert.match(forcedTheme["--border-stale"] || "", /^(ButtonBorder|GrayText)$/);
    assert.strictEqual(pwaForced["--surface-stale"], forcedTheme["--surface-stale"]);
    assert.strictEqual(pwaForced["--border-stale"], forcedTheme["--border-stale"]);

    // 3. Desktop Dashboard text and tombstone badge contrast >= 4.5:1 (WCAG 2.2 G18)
    const dashLight = parseTokenBlock(dashboardHtml, /:root\s*\{([\s\S]*?)\}/);
    const dashDarkOverrides = parseTokenBlock(
      dashboardHtml,
      /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([\s\S]*?)\}/
    );
    const dashDark = { ...dashLight, ...dashDarkOverrides };

    for (const [mode, dashTokens, themeTokens, staleSurface] of [
      ["light", dashLight, lightTheme, lightSurfaceStale],
      ["dark", dashDark, darkTheme, darkSurfaceStale],
    ]) {
      for (const fgKey of ["--text", "--muted", "--subtle"]) {
        const fg = resolveTokenHex(dashTokens, themeTokens, fgKey);
        const ratio = contrastRatio(fg, staleSurface);
        assert.ok(
          ratio >= 4.5,
          `Dashboard ${mode} ${fgKey} (${fg}) on --surface-stale (${staleSurface}) contrast ${ratio.toFixed(2)} < 4.5`
        );
      }

      // Tombstone shortcut badge: --text on --surface-alt
      const badgeFg = resolveTokenHex(dashTokens, themeTokens, "--text");
      const badgeBg = resolveColor(dashTokens, "--surface-alt");
      const badgeRatio = contrastRatio(badgeFg, badgeBg);
      assert.ok(
        badgeRatio >= 4.5,
        `Dashboard ${mode} tombstone badge ${badgeFg} on ${badgeBg} contrast ${badgeRatio.toFixed(2)} < 4.5`
      );
    }

    // 4. PWA stale permission card & stale session card text and badge contrast >= 4.5:1
    for (const [mode, pwaTokens, staleSurface] of [
      ["dark", pwaDark, darkSurfaceStale],
      ["light", pwaLight, lightSurfaceStale],
    ]) {
      for (const fgKey of ["--text", "--muted", "--faint", "--subtle"]) {
        const fg = resolveColor(pwaTokens, fgKey);
        const ratio = contrastRatio(fg, staleSurface);
        assert.ok(
          ratio >= 4.5,
          `PWA ${mode} ${fgKey} (${fg}) on --surface-stale (${staleSurface}) contrast ${ratio.toFixed(2)} < 4.5`
        );
      }

      // Stale readonly badge: --muted on composited --badge-bg over --surface-stale
      const badgeFg = resolveColor(pwaTokens, "--muted");
      const badgeBg = parseRgbaAndBlend(pwaTokens["--badge-bg"], staleSurface);
      const badgeRatio = contrastRatio(badgeFg, badgeBg);
      assert.ok(
        badgeRatio >= 4.5,
        `PWA ${mode} stale readonly badge ${badgeFg} on ${badgeBg} contrast ${badgeRatio.toFixed(2)} < 4.5`
      );
    }

    // 5. Stale & tombstone card selectors consume shared tokens and never use container opacity
    const stalePermRule = pwaCss.match(
      /\.permission-state-stale\s+\.permission-card\s*\{([^}]*)\}/
    );
    assert.ok(
      stalePermRule,
      "Expected .permission-state-stale .permission-card rule in pwa/style.css"
    );
    assert.match(stalePermRule[1], /background:\s*var\(--surface-stale\)/);
    assert.match(stalePermRule[1], /border-style:\s*dashed|border:[^;]*dashed/);
    assert.match(stalePermRule[1], /var\(--border-stale\)/);
    assert.doesNotMatch(stalePermRule[1], /opacity\s*:/);

    const stalePermBadgeRule = pwaCss.match(
      /\.permission-state-stale\s+\.permission-readonly-badge\s*\{([^}]*)\}/
    );
    assert.ok(
      stalePermBadgeRule,
      "Expected .permission-state-stale .permission-readonly-badge rule in pwa/style.css"
    );
    assert.match(stalePermBadgeRule[1], /color:\s*var\(--muted\)/);
    assert.match(stalePermBadgeRule[1], /background:\s*var\(--badge-bg\)/);
    assert.match(stalePermBadgeRule[1], /border-color:\s*var\(--badge-border\)/);

    const staleSessionRule = pwaCss.match(/\.session-card\.stale\s*\{([^}]*)\}/);
    assert.ok(staleSessionRule, "Expected .session-card.stale rule in pwa/style.css");
    assert.match(staleSessionRule[1], /background:\s*var\(--surface-stale\)/);
    assert.match(staleSessionRule[1], /border-style:\s*dashed|border:[^;]*dashed/);
    assert.match(staleSessionRule[1], /var\(--border-stale\)/);
    assert.doesNotMatch(staleSessionRule[1], /opacity\s*:/);

    const tombstoneRule = dashboardHtml.match(/\.card-quick-tombstone\s*\{([^}]*)\}/);
    assert.ok(tombstoneRule, "Expected .card-quick-tombstone rule in src/dashboard.html");
    assert.match(tombstoneRule[1], /background:\s*var\(--surface-stale\)/);
    assert.match(tombstoneRule[1], /border-style:\s*dashed|border:[^;]*dashed/);
    assert.match(tombstoneRule[1], /var\(--border-stale\)/);
    assert.doesNotMatch(tombstoneRule[1], /opacity\s*:/);

    const tombstoneBadgeRule = dashboardHtml.match(
      /\.card-quick-tombstone\s+\.quick-digit-badge\s*\{([^}]*)\}/
    );
    assert.ok(
      tombstoneBadgeRule,
      "Expected .card-quick-tombstone .quick-digit-badge rule in src/dashboard.html"
    );
    assert.match(tombstoneBadgeRule[1], /background:\s*var\(--surface-alt\)/);
    assert.match(tombstoneBadgeRule[1], /color:\s*var\(--text\)/);
    assert.match(tombstoneBadgeRule[1], /border:\s*1px\s+solid\s+var\(--border-stale\)/);
  });


  it("meets WCAG 2.2 SC 1.4.11 (>= 3.0:1) for all four --control-border* tokens across light, dark, and forced-colors modes and binds all 15 audited desktop selectors", () => {
    const focusTokensCss = fs.readFileSync(path.join(SRC_DIR, "focus-tokens.css"), "utf8");
    const tutorialHtml = fs.readFileSync(path.join(SRC_DIR, "tutorial.html"), "utf8");
    const dashboardHtml = fs.readFileSync(path.join(SRC_DIR, "dashboard.html"), "utf8");
    const settingsCss = fs.readFileSync(path.join(SRC_DIR, "settings.css"), "utf8");

    const lightFocus = parseTokenBlock(focusTokensCss, /:root\s*\{([\s\S]*?)\}/);
    const darkFocus = {
      ...lightFocus,
      ...parseTokenBlock(
        focusTokensCss,
        /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([\s\S]*?)\}/
      ),
    };
    const forcedFocus = parseTokenBlock(
      focusTokensCss,
      /@media\s*\(forced-colors:\s*active\)\s*\{\s*:root\s*\{([\s\S]*?)\}/
    );

    const lightTutorial = parseTokenBlock(tutorialHtml, /:root\s*\{([\s\S]*?)\}/);
    const darkTutorial = parseTokenBlock(
      tutorialHtml,
      /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([\s\S]*?)\}/
    );
    const lightDashboard = parseTokenBlock(dashboardHtml, /:root\s*\{([\s\S]*?)\}/);
    const darkDashboard = parseTokenBlock(
      dashboardHtml,
      /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([\s\S]*?)\}/
    );
    const lightSettings = parseTokenBlock(settingsCss, /:root\s*\{([\s\S]*?)\}/);
    const darkSettings = parseTokenBlock(
      settingsCss,
      /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([\s\S]*?)\}/
    );

    const lightSurfaces = [
      ["tutorial --surface", resolveColor(lightTutorial, "--surface")],
      ["tutorial --surface-alt", resolveColor(lightTutorial, "--surface-alt")],
      ["tutorial --bg", resolveColor(lightTutorial, "--bg")],
      ["dashboard --surface", resolveColor(lightDashboard, "--surface")],
      ["dashboard --surface-alt", resolveColor(lightDashboard, "--surface-alt")],
      ["dashboard --bg", resolveColor(lightDashboard, "--bg")],
      ["settings --panel-bg", resolveColor(lightSettings, "--panel-bg")],
      ["settings --bg", resolveColor(lightSettings, "--bg")],
    ];
    const darkSurfaces = [
      ["tutorial --surface", resolveColor(darkTutorial, "--surface")],
      ["tutorial --surface-alt", resolveColor(darkTutorial, "--surface-alt")],
      ["tutorial --bg", resolveColor(darkTutorial, "--bg")],
      ["dashboard --surface", resolveColor(darkDashboard, "--surface")],
      ["dashboard --surface-alt", resolveColor(darkDashboard, "--surface-alt")],
      ["dashboard --bg", resolveColor(darkDashboard, "--bg")],
      ["settings --panel-bg", resolveColor(darkSettings, "--panel-bg")],
      ["settings --bg", resolveColor(darkSettings, "--bg")],
    ];

    const controlBorderTokens = [
      "--control-border",
      "--control-border-hover",
      "--control-border-accent",
      "--control-border-danger",
    ];
    for (const token of controlBorderTokens) {
      const lightHex = resolveColor(lightFocus, token);
      for (const [surfaceName, surfaceHex] of lightSurfaces) {
        const ratio = contrastRatio(lightHex, surfaceHex);
        assert.ok(
          ratio >= 3.0,
          `Light ${token} (${lightHex}) on ${surfaceName} (${surfaceHex}) contrast ${ratio.toFixed(2)} < 3.0`
        );
      }

      const darkHex = resolveColor(darkFocus, token);
      for (const [surfaceName, surfaceHex] of darkSurfaces) {
        const ratio = contrastRatio(darkHex, surfaceHex);
        assert.ok(
          ratio >= 3.0,
          `Dark ${token} (${darkHex}) on ${surfaceName} (${surfaceHex}) contrast ${ratio.toFixed(2)} < 3.0`
        );
      }
    }

    assert.strictEqual(forcedFocus["--control-border"], "ButtonBorder");
    assert.strictEqual(forcedFocus["--control-border-hover"], "Highlight");
    assert.strictEqual(forcedFocus["--control-border-accent"], "Highlight");
    assert.strictEqual(forcedFocus["--control-border-danger"], "Highlight");

    // Tutorial (2 selectors)
    assert.match(tutorialHtml, /\.sc-btn\s*\{[^}]*border:\s*1px solid var\(--control-border\);/);
    assert.match(tutorialHtml, /\.btn\s*\{[^}]*border:\s*1px solid var\(--control-border\);/);

    // Dashboard (4 selectors)
    assert.match(
      dashboardHtml,
      /\.session-history-toggle\s*\{[^}]*border-color:\s*var\(--control-border\);/
    );
    assert.match(
      dashboardHtml,
      /\.session-action-feedback-dismiss\s*\{[^}]*border:\s*1px solid var\(--control-border\);/
    );
    assert.match(
      dashboardHtml,
      /\.open-folder-button\s*\{[^}]*border-color:\s*var\(--control-border\);/
    );
    assert.match(
      dashboardHtml,
      /\.mark-read-button\s*\{[^}]*border-color:\s*var\(--control-border\);/
    );

    // Settings (9 selectors)
    assert.match(
      settingsCss,
      /\.custom-tool-wsl-scan\s+\.agent-instance-scan-btn\s*\{[^}]*border-color:\s*var\(--control-border\);/
    );
    assert.match(
      settingsCss,
      /\.theme-customize-btn\s*\{[^}]*border:\s*1px solid var\(--control-border-accent\);/
    );
    assert.match(
      settingsCss,
      /\.soft-btn\.accent\s*\{[^}]*border-color:\s*var\(--control-border-accent\);/
    );
    assert.match(
      settingsCss,
      /\.settings-text-input:hover:not\(:disabled\):not\(\.invalid\)\s*\{[^}]*border-color:\s*var\(--control-border-hover\);/
    );
    assert.match(
      settingsCss,
      /\.soft-btn\.danger\s*\{[^}]*border-color:\s*var\(--control-border-danger\);/
    );
    assert.match(
      settingsCss,
      /\.anim-override-reset-chip\s*\{[^}]*border:\s*1px solid var\(--control-border\);/
    );
    assert.match(
      settingsCss,
      /\.settings-confirm-checkbox input\s*\{[^}]*border:\s*1\.5px solid var\(--control-border\);/
    );
    assert.match(
      settingsCss,
      /\.doctor-close\s*\{[^}]*border:\s*1px solid var\(--control-border\);/
    );
    assert.match(
      settingsCss,
      /\.theme-official-showcase-btn\s*\{[^}]*border:\s*1px solid var\(--control-border\);/
    );
  });


  it("uses shared danger tokens with AA contrast across Settings error states and guards --toast-error usage", () => {
    function blendHex(fgHex, bgHex, alpha) {
      const fg = hexToRgb(fgHex);
      const bg = hexToRgb(bgHex);
      const mixed = fg.map((c, i) => Math.round(c * alpha + bg[i] * (1 - alpha)));
      return `#${mixed.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
    }

    const focusCss = fs.readFileSync(path.join(SRC_DIR, "focus-tokens.css"), "utf8");
    const settingsCss = fs.readFileSync(path.join(SRC_DIR, "settings.css"), "utf8");

    const lightFocus = parseTokenBlock(focusCss, /:root\s*\{([\s\S]*?)\}/);
    const darkFocusOverrides = parseTokenBlock(
      focusCss,
      /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([\s\S]*?)\}/
    );
    const darkFocus = { ...lightFocus, ...darkFocusOverrides };

    const lightSettings = parseTokenBlock(settingsCss, /:root\s*\{([\s\S]*?)\}/);
    const darkSettingsOverrides = parseTokenBlock(
      settingsCss,
      /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([\s\S]*?)\}/
    );

    const lightDangerText = resolveColor(lightTheme, "--danger-text");
    const darkDangerText = resolveColor(darkTheme, "--danger-text");
    const lightDangerBorder = resolveColor(lightFocus, "--control-border-danger");
    const darkDangerBorder = resolveColor(darkFocus, "--control-border-danger");

    // 1. Light-mode Settings surfaces: --danger-text >= 4.5:1 and --control-border-danger >= 3.0:1
    for (const surface of ["#ffffff", "#f5f5f7", "#f9eded", "#f8e8e8", "#fcf4f2"]) {
      const ratio = contrastRatio(lightDangerText, surface);
      assert.ok(
        ratio >= 4.5,
        `Light --danger-text (${lightDangerText}) on Settings surface ${surface} contrast ${ratio.toFixed(2)} < 4.5`
      );
    }
    for (const surface of ["#ffffff", "#f5f5f7"]) {
      const ratio = contrastRatio(lightDangerBorder, surface);
      assert.ok(
        ratio >= 3.0,
        `Light --control-border-danger (${lightDangerBorder}) on Settings surface ${surface} contrast ${ratio.toFixed(2)} < 3.0`
      );
    }

    // 2. Dark-mode Settings surfaces: --danger-text >= 4.5:1 and --control-border-danger >= 3.0:1
    for (const surface of ["#1c1c1f", "#232327", "#34292d", "#382b2e", "#322a2b"]) {
      const ratio = contrastRatio(darkDangerText, surface);
      assert.ok(
        ratio >= 4.5,
        `Dark --danger-text (${darkDangerText}) on Settings surface ${surface} contrast ${ratio.toFixed(2)} < 4.5`
      );
    }
    for (const surface of ["#1c1c1f", "#232327", "#34292d", "#382b2e"]) {
      const ratio = contrastRatio(darkDangerBorder, surface);
      assert.ok(
        ratio >= 3.0,
        `Dark --control-border-danger (${darkDangerBorder}) on Settings surface ${surface} contrast ${ratio.toFixed(2)} < 3.0`
      );
    }

    // .about-update-error-card border mixes 58% --control-border-danger with dark --border over #232327
    const darkBorderOnPanel = blendHex("#ffffff", "#232327", 0.08);
    const darkErrorCardBorder = blendHex(darkDangerBorder, darkBorderOnPanel, 0.58);
    const errorCardBorderRatio = contrastRatio(darkErrorCardBorder, "#232327");
    assert.ok(
      errorCardBorderRatio >= 3.0,
      `Dark .about-update-error-card border (${darkErrorCardBorder}) vs #232327 contrast ${errorCardBorderRatio.toFixed(2)} < 3.0`
    );

    // 3. Preserve .toast.error background contrast in both light and dark modes
    const toastErrorBg = resolveColor(lightSettings, "--toast-error");
    const toastText = resolveColor(lightSettings, "--toast-text");
    assert.strictEqual(
      darkSettingsOverrides["--toast-error"],
      undefined,
      "Do not override --toast-error in dark mode; .toast.error pairs --toast-text over --toast-error"
    );
    assert.ok(
      contrastRatio(toastText, toastErrorBg) >= 4.5,
      `.toast.error (${toastText} on ${toastErrorBg}) contrast < 4.5`
    );
    assert.match(settingsCss, /\.toast\.error\s*\{\s*background:\s*var\(--toast-error\);/);

    // 4. Reject --toast-error on foreground text, borders, and outlines in src/settings.css
    assert.doesNotMatch(
      settingsCss,
      /(?:^|[;{\s])color\s*:[^;]*var\(--toast-error\)/m,
      "src/settings.css must not use var(--toast-error) for color declarations"
    );
    assert.doesNotMatch(
      settingsCss,
      /(?:^|[;{\s])border-color\s*:[^;]*var\(--toast-error\)/m,
      "src/settings.css must not use var(--toast-error) for border-color declarations"
    );
    assert.doesNotMatch(
      settingsCss,
      /(?:^|[;{\s])outline\s*:[^;]*var\(--toast-error\)/m,
      "src/settings.css must not use var(--toast-error) for outline declarations"
    );

    // 5. Verify migrated non-text indicators and simplified .remote-ssh-status-failed
    assert.match(
      settingsCss,
      /\.settings-status\.bad\s+\.settings-status-dot\s*\{[^}]*background:\s*var\(--danger-text\);/
    );
    assert.match(
      settingsCss,
      /\.theme-delete-btn:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--control-border-danger\);/
    );
    assert.match(
      settingsCss,
      /\.theme-uninstall-btn:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--control-border-danger\);/
    );
    assert.match(
      settingsCss,
      /\.settings-text-input\.invalid,\s*\.settings-text-input\[aria-invalid="true"\]\s*\{[^}]*border-color:\s*var\(--control-border-danger\);/
    );
    assert.match(
      settingsCss,
      /\.settings-text-input\.invalid:focus,\s*\.settings-text-input\[aria-invalid="true"\]:focus\s*\{[^}]*var\(--control-border-danger\)/
    );
    assert.match(
      settingsCss,
      /\.about-update-error-card\s*\{[^}]*border:\s*1px solid color-mix\(in srgb,\s*var\(--control-border-danger\)\s*58%,\s*var\(--border\)\);/
    );
    assert.match(
      settingsCss,
      /\.remote-ssh-btn-danger:hover:not\(:disabled\)\s*\{[^}]*border-color:\s*var\(--control-border-danger\);/
    );
    assert.match(settingsCss, /\.remote-ssh-status-failed\s*\{[^}]*color:\s*var\(--danger-text\);/);
    assert.doesNotMatch(settingsCss, /\.remote-ssh-status-failed\s*\{\s*color:\s*#f87171;\s*\}/);
  });


  it("enforces WCAG AA (>= 4.5:1) for dashboard .quota-refresh-button in light, dark, and forced-colors modes", () => {
    const dashboardHtml = fs.readFileSync(path.join(SRC_DIR, "dashboard.html"), "utf8");
    const lightDash = parseTokenBlock(dashboardHtml, /:root\s*\{([\s\S]*?)\}/);
    const darkDash = parseTokenBlock(
      dashboardHtml,
      /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([\s\S]*?)\}/
    );

    const lightFg = resolveColor(lightDash, "--quota-refresh-fg");
    const lightBg = resolveColor(lightDash, "--quota-refresh-bg");
    const lightHoverBg = resolveColor(lightDash, "--quota-refresh-hover-bg");
    assert.ok(
      contrastRatio(lightFg, lightBg) >= 4.5,
      `Light .quota-refresh-button default contrast must be >= 4.5:1 (got ${contrastRatio(lightFg, lightBg).toFixed(2)}:1)`
    );
    assert.ok(
      contrastRatio(lightFg, lightHoverBg) >= 4.5,
      `Light .quota-refresh-button hover contrast must be >= 4.5:1 (got ${contrastRatio(lightFg, lightHoverBg).toFixed(2)}:1)`
    );

    const darkFg = resolveColor(darkDash, "--quota-refresh-fg");
    const darkBg = resolveColor(darkDash, "--quota-refresh-bg");
    const darkHoverBg = resolveColor(darkDash, "--quota-refresh-hover-bg");
    assert.ok(
      contrastRatio(darkFg, darkBg) >= 4.5,
      `Dark .quota-refresh-button default contrast must be >= 4.5:1 (got ${contrastRatio(darkFg, darkBg).toFixed(2)}:1)`
    );
    assert.ok(
      contrastRatio(darkFg, darkHoverBg) >= 4.5,
      `Dark .quota-refresh-button hover contrast must be >= 4.5:1 (got ${contrastRatio(darkFg, darkHoverBg).toFixed(2)}:1)`
    );

    assert.match(
      dashboardHtml,
      /\.quota-refresh-button\s*\{[^}]*color:\s*var\(--quota-refresh-fg\);[^}]*background:\s*var\(--quota-refresh-bg\);/
    );
    assert.match(
      dashboardHtml,
      /\.quota-refresh-button:hover:not\(:disabled\)\s*\{[^}]*background:\s*var\(--quota-refresh-hover-bg\);/
    );
    assert.match(
      dashboardHtml,
      /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*--quota-refresh-fg:\s*ButtonText;[\s\S]*--quota-refresh-bg:\s*ButtonFace;[\s\S]*--quota-refresh-hover-bg:\s*ButtonFace;[\s\S]*\.quota-refresh-button\s*\{[^}]*outline:\s*1px solid ButtonBorder;/
    );
  });


  it("enforces WCAG AA contrast and shared warning/success/status tokens in Settings and Doctor", () => {
    function blendRgbOverHex(rgb, bgHex, alpha) {
      const bg = hexToRgb(bgHex);
      const mixed = rgb.map((c, i) => Math.round(c * alpha + bg[i] * (1 - alpha)));
      return `#${mixed.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
    }

    const settingsCss = fs.readFileSync(path.join(SRC_DIR, "settings.css"), "utf8");
    const forcedColors = parseTokenBlock(
      themeCss,
      /@media\s*\(forced-colors:\s*active\)\s*\{\s*:root\s*\{([\s\S]*?)\}/
    );

    // Forced-colors mappings for new semantic tokens
    for (const token of [
      "--warning-text",
      "--success-text",
      "--status-pass-text",
      "--status-warning-text",
      "--status-critical-text",
    ]) {
      assert.strictEqual(
        forcedColors[token],
        "CanvasText",
        `Expected ${token}: CanvasText in forced-colors: active`
      );
    }

    // Settings tinted badge contrasts for --warning-text and --success-text
    const lightSuccessBadgeBg = blendRgbOverHex([76, 166, 79], "#f5f5f7", 0.15);
    const darkSuccessBadgeBg = blendRgbOverHex([76, 166, 79], "#232327", 0.15);
    assert.ok(
      contrastRatio(resolveColor(lightTheme, "--success-text"), lightSuccessBadgeBg) >= 4.5,
      "Light --success-text on .agent-instance-deployed badge must meet >= 4.5:1"
    );
    assert.ok(
      contrastRatio(resolveColor(darkTheme, "--success-text"), darkSuccessBadgeBg) >= 4.5,
      "Dark --success-text on .agent-instance-deployed badge must meet >= 4.5:1"
    );

    const lightWarnBadgeBg = blendRgbOverHex([245, 158, 11], "#f5f5f7", 0.1);
    const darkWarnBadgeBg = blendRgbOverHex([245, 158, 11], "#1c1c1f", 0.1);
    assert.ok(
      contrastRatio(resolveColor(lightTheme, "--warning-text"), lightWarnBadgeBg) >= 4.5,
      "Light --warning-text on .remote-ssh-status-connecting badge must meet >= 4.5:1"
    );
    assert.ok(
      contrastRatio(resolveColor(darkTheme, "--warning-text"), darkWarnBadgeBg) >= 4.5,
      "Dark --warning-text on .remote-ssh-status-connecting badge must meet >= 4.5:1"
    );

    // All 9 migrated Settings selectors reference shared tokens
    assert.match(settingsCss, /\.kimi-quota-revoke-note\s*\{[^}]*color:\s*var\(--warning-text\);/);
    assert.match(settingsCss, /\.agent-instance-deployed\s*\{[^}]*color:\s*var\(--success-text\);/);
    assert.match(
      settingsCss,
      /\.agent-dsh-notice\[data-kind="restart-required"\],\s*\.agent-dsh-notice\[data-kind="failed-target"\]\s*\{[^}]*color:\s*var\(--warning-text\);/
    );
    assert.match(
      settingsCss,
      /\.agent-dsh-notice\[data-kind="skipped-install"\]\s*\{[^}]*color:\s*var\(--warning-text\);/
    );
    assert.match(
      settingsCss,
      /\.agent-status\.warn,\s*\.settings-status\.warn\s*\{[^}]*color:\s*var\(--warning-text\);/
    );
    assert.match(
      settingsCss,
      /\.agent-status\.warn\s+\.agent-status-dot,\s*\.settings-status\.warn\s+\.settings-status-dot\s*\{[^}]*background:\s*var\(--warning-text\);/
    );
    assert.match(settingsCss, /\.channel-foot-warning\s*\{[^}]*color:\s*var\(--warning-text\);/);
    assert.match(
      settingsCss,
      /\.remote-ssh-status-connecting\s*\{[^}]*color:\s*var\(--warning-text\);/
    );
    assert.doesNotMatch(settingsCss, /var\(--warning,\s*#d99a32\)/);

    // Doctor status token aliases and rules
    assert.match(settingsCss, /--doctor-pass-strong:\s*var\(--status-pass-text\);/);
    assert.match(settingsCss, /--doctor-warning-strong:\s*var\(--status-warning-text\);/);
    assert.match(settingsCss, /--doctor-critical-strong:\s*var\(--status-critical-text\);/);
    assert.match(
      settingsCss,
      /\.doctor-repair-feedback\.ok\s*\{[^}]*color:\s*var\(--doctor-pass-strong\);/
    );
    assert.doesNotMatch(settingsCss, /\.doctor-action-notice\.ok\s*\{[^}]*color:\s*#8ce99a;/);
    assert.doesNotMatch(settingsCss, /\.doctor-action-notice\.error\s*\{[^}]*color:\s*#fca5a5;/);

    // All 12 alpha-blended Doctor status states + 2 action notices in light and dark modes
    const passRgb = [47, 158, 68];
    const warnRgb = [217, 119, 6];
    const critRgb = [220, 38, 38];
    const doctorStates = [
      // Check pills on --bg
      {
        name: "check-status.pass",
        token: "--status-pass-text",
        rgb: passRgb,
        alpha: 0.1,
        surface: "bg",
      },
      {
        name: "check-status.warning",
        token: "--status-warning-text",
        rgb: warnRgb,
        alpha: 0.12,
        surface: "bg",
      },
      {
        name: "check-status.critical",
        token: "--status-critical-text",
        rgb: critRgb,
        alpha: 0.1,
        surface: "bg",
      },
      // Agent pills on --bg
      {
        name: "agent-status.pass",
        token: "--status-pass-text",
        rgb: passRgb,
        alpha: 0.12,
        surface: "bg",
      },
      {
        name: "agent-status.warning",
        token: "--status-warning-text",
        rgb: warnRgb,
        alpha: 0.14,
        surface: "bg",
      },
      {
        name: "agent-status.critical",
        token: "--status-critical-text",
        rgb: critRgb,
        alpha: 0.12,
        surface: "bg",
      },
      // Recovery banners on --bg
      {
        name: "recovery-banner.warning",
        token: "--status-warning-text",
        rgb: warnRgb,
        alpha: 0.09,
        surface: "bg",
      },
      {
        name: "recovery-banner.critical",
        token: "--status-critical-text",
        rgb: critRgb,
        alpha: 0.08,
        surface: "bg",
      },
      // Repair feedback on --bg
      {
        name: "repair-feedback.ok",
        token: "--status-pass-text",
        rgb: passRgb,
        alpha: 0,
        surface: "bg",
      },
      {
        name: "repair-feedback.error",
        token: "--status-critical-text",
        rgb: critRgb,
        alpha: 0,
        surface: "bg",
      },
      // Repair summaries on --panel-bg
      {
        name: "repair-summary.ok",
        token: "--status-pass-text",
        rgb: passRgb,
        alpha: 0.08,
        surface: "panel",
      },
      {
        name: "repair-summary.error",
        token: "--status-critical-text",
        rgb: critRgb,
        alpha: 0.08,
        surface: "panel",
      },
    ];

    for (const mode of [
      { label: "Light", theme: lightTheme, bg: "#f5f5f7", panel: "#ffffff", noticeAlpha: 0.12 },
      { label: "Dark", theme: darkTheme, bg: "#1c1c1f", panel: "#232327", noticeAlpha: 0.24 },
    ]) {
      for (const state of doctorStates) {
        const base = state.surface === "panel" ? mode.panel : mode.bg;
        const bgHex = state.alpha > 0 ? blendRgbOverHex(state.rgb, base, state.alpha) : base;
        const fgHex = resolveColor(mode.theme, state.token);
        const ratio = contrastRatio(fgHex, bgHex);
        assert.ok(
          ratio >= 4.5,
          `${mode.label} Doctor ${state.name} (${fgHex} on ${bgHex}) contrast ${ratio.toFixed(2)} < 4.5`
        );
      }

      // .doctor-action-notice.ok and .error
      const noticeOkBg = blendRgbOverHex(passRgb, mode.panel, mode.noticeAlpha);
      const noticeErrRgb = mode.label === "Light" ? [185, 28, 28] : critRgb;
      const noticeErrBg = blendRgbOverHex(noticeErrRgb, mode.panel, mode.noticeAlpha);
      assert.ok(
        contrastRatio(resolveColor(mode.theme, "--status-pass-text"), noticeOkBg) >= 4.5,
        `${mode.label} .doctor-action-notice.ok must meet >= 4.5:1`
      );
      assert.ok(
        contrastRatio(resolveColor(mode.theme, "--status-critical-text"), noticeErrBg) >= 4.5,
        `${mode.label} .doctor-action-notice.error must meet >= 4.5:1`
      );
    }
  });
});
