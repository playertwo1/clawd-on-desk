"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const SRC_DIR = path.join(__dirname, "..", "src");

function hexToRgb(hex) {
  const clean = hex.replace("#", "").trim();
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function luminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const l1 = luminance(a);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe("dashboard, session HUD, and tutorial accessibility hardening", () => {
  const dashboardHtml = fs.readFileSync(path.join(SRC_DIR, "dashboard.html"), "utf8");
  const dashboardJs = fs.readFileSync(path.join(SRC_DIR, "dashboard-renderer.js"), "utf8");
  const hudHtml = fs.readFileSync(path.join(SRC_DIR, "session-hud.html"), "utf8");
  const hudJs = fs.readFileSync(path.join(SRC_DIR, "session-hud-renderer.js"), "utf8");
  const tutorialHtml = fs.readFileSync(path.join(SRC_DIR, "tutorial.html"), "utf8");
  const tutorialJs = fs.readFileSync(path.join(SRC_DIR, "tutorial-renderer.js"), "utf8");

  it("removes aria-live from dashboard main container and wires ClawdLiveAnnouncer", () => {
    assert.doesNotMatch(dashboardHtml, /<main[^>]*aria-live=/);
    assert.match(dashboardHtml, /<script src="\.\/live-announcer\.js"><\/script>/);
    assert.match(dashboardJs, /ClawdLiveAnnouncer/);
  });

  it("provides keyed focus restoration and keyboard rename control in dashboard", () => {
    assert.match(dashboardJs, /data-focus-key/);
    assert.match(dashboardJs, /rename:/);
    assert.match(dashboardJs, /rename-session-button/);
    assert.match(dashboardHtml, /\.rename-session-button/);
    assert.match(dashboardHtml, /:focus-visible/);
  });

  it("uses shared snapshot.agentLabels in dashboard instead of hardcoding only a few agents", () => {
    assert.match(dashboardJs, /agentLabels/);
  });

  it("uses AA contrast for dashboard subtle text, badges, and session HUD light chips", () => {
    assert.ok(contrast("#625f5a", "#ffffff") >= 4.5);
    assert.ok(contrast("#9f9c96", "#242322") >= 4.5);
    for (const chipColor of ["#4338ca", "#146c32", "#92400e", "#3f3f46", "#1d4ed8", "#b91c1c"]) {
      assert.ok(contrast(chipColor, "#ffffff") >= 4.5, `HUD light chip ${chipColor} < 4.5:1`);
    }
    assert.match(hudHtml, /\.chip-working\s*\{[^}]*color:\s*#146c32/);
    assert.match(hudHtml, /\.chip-worktree\s*\{[^}]*color:\s*#1d4ed8/);
    assert.match(hudHtml, /\.chip-notification\s*\{[^}]*color:\s*#92400e/);
  });

  it("wires keyed focus restoration and friendly error retry panel in Session HUD", () => {
    assert.match(hudHtml, /<script src="\.\/live-announcer\.js"><\/script>/);
    assert.match(hudJs, /data-focus-key/);
    assert.match(hudJs, /hud-retry-btn/);
    assert.match(hudJs, /renderInitError/);
  });

  it("hardens tutorial with focus-visible rings, live announcer, and localized error recovery", () => {
    assert.match(tutorialHtml, /href="(?:\.\/)?theme-tokens\.css"/);
    assert.match(tutorialHtml, /\.btn:focus-visible/);
    assert.match(tutorialHtml, /\.sc-btn:focus-visible/);
    assert.match(tutorialHtml, /\.ag-panel-action:focus-visible/);
    assert.match(tutorialJs, /window\.ClawdLiveAnnouncer/);
  });
});
