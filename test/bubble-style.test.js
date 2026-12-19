"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const bubbleCss = fs.readFileSync(path.join(__dirname, "..", "src", "bubble.css"), "utf8");

describe("permission bubble CSS motion and focus accessibility", () => {
  it("defines a valid non-cyclic --ease-spring cubic-bezier token", () => {
    assert.doesNotMatch(bubbleCss, /--ease-spring:\s*var\(--ease-spring\)/);
    assert.match(bubbleCss, /--ease-spring:\s*cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\);/);
  });

  it("defines light and dark focus-ring tokens", () => {
    assert.match(bubbleCss, /:root\s*\{[\s\S]*--focus-ring:\s*#111827;/);
    assert.match(bubbleCss, /:root\s*\{[\s\S]*--focus-ring-offset:\s*2px;/);
    assert.match(bubbleCss, /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{[\s\S]*:root\s*\{[\s\S]*--focus-ring:\s*#ffffff;/);
  });

  it("provides :focus-visible rings across all interactive bubble controls", () => {
    const requiredSelectors = [
      /\.btn:focus-visible/,
      /\.btn-allow:focus-visible/,
      /\.btn-deny:focus-visible/,
      /\.btn-suggestion:focus-visible/,
      /\.question-summary:focus-visible/,
      /\.btn-expand:focus-visible/,
      /\.collapse-button:focus-visible/,
      /\.option-item:has\(input:focus-visible\)/,
      /\.option-item-textarea:focus-visible/,
      /\.plan-feedback-textarea:focus-visible/,
    ];
    for (const pattern of requiredSelectors) {
      assert.match(bubbleCss, pattern);
    }
  });

  it("reveals the trailing arrow indicator on .btn-suggestion:focus-visible", () => {
    assert.match(
      bubbleCss,
      /\.btn-suggestion:hover:not\(:disabled\),\s*\.btn-suggestion:focus-visible:not\(:disabled\)\s*\{[\s\S]*padding-right:\s*34px;/
    );
    assert.match(
      bubbleCss,
      /\.btn-suggestion:hover:not\(:disabled\)::after,\s*\.btn-suggestion:focus-visible:not\(:disabled\)::after\s*\{[\s\S]*opacity:\s*1;[\s\S]*transform:\s*translateX\(0\);/
    );
  });

  it("disables card, button, and tool-pill marquee motion under prefers-reduced-motion: reduce", () => {
    const reducedMotionMatch = bubbleCss.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*)\}\s*$/);
    assert.ok(reducedMotionMatch, "Expected @media (prefers-reduced-motion: reduce) block");
    const block = reducedMotionMatch[1];
    assert.match(block, /\.card[\s\S]*transition:\s*none;/);
    assert.match(block, /\.btn[\s\S]*transition:\s*none;/);
    assert.match(block, /\.btn-suggestion[\s\S]*transition:\s*none;/);
    assert.match(block, /\.tool-pill\.is-marquee:hover\s*>\s*\.tool-pill-text[\s\S]*animation:\s*none;/);
  });

  it("preserves bubble window padding and CSS zoom height math", () => {
    assert.match(bubbleCss, /body\s*\{\s*padding:\s*6px;\s*\}/);
    assert.match(bubbleCss, /\.card\.expanded\s*\{[\s\S]*height:\s*calc\(100vh \/ var\(--clawd-text-zoom, 1\) - 12px\);/);
  });
});
