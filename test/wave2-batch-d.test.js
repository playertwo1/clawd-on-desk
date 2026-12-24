"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");

describe("Wave 2 Batch D: Mobile PWA flex shrink, ellipsis & guarded separators (Item 3)", () => {
  it("applies min-width: 0, ellipsis truncation, and viewport-capped toasts in pwa/style.css", () => {
    const css = fs.readFileSync(path.join(ROOT, "pwa", "style.css"), "utf8");
    assert.match(css, /\.card-meta\s*\{[^}]*min-width:\s*0/);
    assert.match(css, /\.meta-item\s*\{[^}]*min-width:\s*0/);
    assert.match(css, /\.meta-item\.mono\s*>\s*span\s*\{[^}]*text-overflow:\s*ellipsis/);
    assert.match(css, /\.event-row\s*\{[^}]*min-width:\s*0/);
    assert.match(css, /\.event-label\s*\{[^}]*min-width:\s*0[^}]*text-overflow:\s*ellipsis/);
    assert.match(css, /\.settings-value\s*\{[^}]*min-width:\s*0[^}]*text-overflow:\s*ellipsis/);
    assert.match(css, /\.conn-status-addr\s*\{[^}]*min-width:\s*0[^}]*text-overflow:\s*ellipsis/);
    assert.match(css, /\.history-addr\s*\{[^}]*min-width:\s*0[^}]*text-overflow:\s*ellipsis/);
    assert.match(css, /\.toast\s*\{[^}]*max-width:\s*calc\(100vw\s*-\s*32px\)/);
  });

  it("gates the card-meta middle-dot separator on s.basename in both card rendering paths", () => {
    const appJs = fs.readFileSync(path.join(ROOT, "pwa", "app.js"), "utf8");
    const gatedMatches = appJs.match(
      /\(s\.basename\s*\?\s*'<span class="meta-sep">&middot;<\/span>'\s*:\s*""\)/g
    );
    assert.strictEqual(
      gatedMatches ? gatedMatches.length : 0,
      2,
      "both card rendering paths must gate meta-sep on s.basename"
    );
    assert.doesNotMatch(
      appJs,
      /'<span class="meta-sep">&middot;<\/span><span class="meta-item meta-time"/
    );
  });
});

describe("Wave 2 Batch D: Transactional Mobile PWA re-pair dialog (Item 10)", () => {
  it("provides a cancelable re-pair modal overlay and deferred credential swap on a separate probe socket", () => {
    const html = fs.readFileSync(path.join(ROOT, "pwa", "index.html"), "utf8");
    assert.match(html, /id="repair-modal"[^>]*role="dialog"[^>]*aria-modal="true"/);
    assert.match(html, /id="repair-code-input"/);
    assert.match(html, /id="repair-cancel-btn"/);
    assert.match(html, /id="repair-submit-btn"/);

    const appJs = fs.readFileSync(path.join(ROOT, "pwa", "app.js"), "utf8");
    assert.match(appJs, /verifyAndSwapPairing\(code,\s*callbacks\)/);
    assert.match(appJs, /_openRepairModal\(\)/);

    // Ensure verifyAndSwapPairing does NOT remove clawd-cred-v2 before token_rotate succeeds
    const methodStart = appJs.indexOf("verifyAndSwapPairing(code, callbacks)");
    const methodEnd = appJs.indexOf("rePair(code)", methodStart);
    const methodBody = appJs.slice(methodStart, methodEnd);
    assert.doesNotMatch(methodBody, /removeItem\("clawd-cred-v2"\)/);
    assert.match(methodBody, /msg\.type !== "token_rotate"/);
    assert.match(methodBody, /_writeCredential\(nextValue\)/);
    assert.match(methodBody, /token_rotate_ack/);
  });
});

describe("Wave 2 Batch D: Centralized i18n bundles & static guardrail (Item 12)", () => {
  it("sources theme-metadata Standard variant name from src/i18n.js for all 7 locales", () => {
    const { i18n } = require("../src/i18n");
    const themeMetaSrc = fs.readFileSync(path.join(ROOT, "src", "theme-metadata.js"), "utf8");
    assert.match(themeMetaSrc, /require\("\.\/i18n"\)/);
    assert.doesNotMatch(themeMetaSrc, /en:\s*"Standard",\s*zh:\s*"标准"/);
    for (const lang of ["en", "zh", "zh-TW", "ko", "ja", "pt-BR", "es"]) {
      assert.ok(i18n[lang].themeVariantStandard, `${lang}.themeVariantStandard exists`);
      assert.ok(i18n[lang].updateBubbleModeChecking, `${lang}.updateBubbleModeChecking exists`);
      assert.ok(i18n[lang].updateBubbleModeReady, `${lang}.updateBubbleModeReady exists`);
    }
  });

  it("bans inline locale dictionaries in consolidated UI files (static guardrail)", () => {
    const guardedFiles = [
      "src/update-bubble.html",
      "src/settings-tab-anim-overrides.js",
      "src/theme-metadata.js",
      "src/resume-session-dialog.html",
      "src/resume-session-dialog-renderer.js",
      "pwa/index.html",
      "pwa/app.js",
    ];
    for (const relPath of guardedFiles) {
      const content = fs.readFileSync(path.join(ROOT, relPath), "utf8");
      assert.doesNotMatch(
        content,
        /if\s*\(\s*lang\s*===\s*"zh"\s*\)/,
        `${relPath} must not contain inline lang === "zh" branches`
      );
      assert.doesNotMatch(
        content,
        /const\s+dictMap\s*=\s*\{/,
        `${relPath} must not contain inline locale dictMap objects`
      );
      assert.doesNotMatch(
        content,
        /\{\s*en:\s*"[^"]+",\s*zh:\s*"[^"]+"/,
        `${relPath} must not contain inline { en, zh } locale maps`
      );
    }
  });
});
