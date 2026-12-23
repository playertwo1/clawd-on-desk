"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const SRC_DIR = path.join(__dirname, "..", "src");

describe("native semantic desktop controls", () => {
  it("renders Settings Doctor sidebar trigger as a native button with dialog semantics and focus ring", () => {
    const doctorJs = fs.readFileSync(path.join(SRC_DIR, "settings-doctor-modal.js"), "utf8");
    const settingsCss = fs.readFileSync(path.join(SRC_DIR, "settings.css"), "utf8");

    assert.match(doctorJs, /const item = document\.createElement\("button"\);/);
    assert.match(doctorJs, /item\.type = "button";/);
    assert.match(doctorJs, /item\.className = "sidebar-item doctor-indicator";/);
    assert.match(doctorJs, /item\.setAttribute\("aria-haspopup",\s*"dialog"\);/);
    assert.match(doctorJs, /<span class="doctor-indicator-dot" aria-hidden="true"><\/span>/);
    assert.match(settingsCss, /\.doctor-indicator:focus-visible/);
  });

  it("renders Session HUD rows with sibling native buttons and zero nested buttons", () => {
    const hudRenderer = fs.readFileSync(path.join(SRC_DIR, "session-hud-renderer.js"), "utf8");
    const hudHtml = fs.readFileSync(path.join(SRC_DIR, "session-hud.html"), "utf8");

    assert.match(hudRenderer, /const row = document\.createElement\("div"\);/);
    assert.match(hudRenderer, /const rowMain = document\.createElement\("button"\);/);
    assert.match(hudRenderer, /rowMain\.type = "button";/);
    assert.match(hudRenderer, /rowMain\.className = "row-main";/);
    assert.match(hudRenderer, /row\.appendChild\(rowMain\);/);
    assert.match(
      hudRenderer,
      /const row = document\.createElement\("button"\);\s*row\.type = "button";\s*row\.className = "row row-folded";/
    );
    assert.match(hudHtml, /\.row-main:focus-visible/);
    assert.match(hudHtml, /\.row-folded:focus-visible/);
  });

  it("renders Quota Ring coin rows as native buttons outside aria-hidden with focus-visible styling", () => {
    const quotaHtml = fs.readFileSync(path.join(SRC_DIR, "quota-ring.html"), "utf8");
    const quotaJs = fs.readFileSync(path.join(SRC_DIR, "quota-ring-renderer.js"), "utf8");

    assert.match(quotaHtml, /<link rel="stylesheet" href="(?:\.\/)?focus-tokens\.css">/);
    assert.doesNotMatch(quotaHtml, /<div id="cluster"[^>]*aria-hidden="true"/);
    assert.match(quotaHtml, /\.coin-row:focus-visible/);
    assert.match(quotaJs, /const row = document\.createElement\("button"\);/);
    assert.match(quotaJs, /row\.type = "button";/);
    assert.match(quotaJs, /row\.setAttribute\("aria-label"/);
    assert.match(quotaJs, /setAttribute\("aria-hidden",\s*"true"\)/);
  });
});
