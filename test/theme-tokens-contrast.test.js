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
    const lightSurfaces = ["#ffffff", "#f5f4f1", "#f5f5f5"];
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
    const darkSurfaces = ["#18181b", "#1c1c1e", "#242322"];
    const accent = resolveColor(darkTheme, "--accent");
    const accentHover = resolveColor(darkTheme, "--accent-hover");
    const onAccent = resolveColor(darkTheme, "--on-accent");

    for (const surface of darkSurfaces) {
      for (const fgKey of [
        "--text-secondary",
        "--text-tertiary",
        "--accent-text",
        "--danger-text",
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
});
