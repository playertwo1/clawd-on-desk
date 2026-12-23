"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const HOOKS_DIR = path.join(__dirname, "..", "hooks");
const toolMatch = require("../hooks/tool-match");
const sessionTitle = require("../hooks/session-title");
const { findMissingHookDependencies } = require("../hooks/hook-dependency-preflight");
const serverPermissionUtils = require("../src/server-permission-utils");

const EXPECTED_LONG_COMMAND_SHA1 = "f9e12869258fa0129da5d3e3c61a99a0103f91d3";
const LONG_TOOL_INPUT = { command: "x".repeat(250) };

describe("hooks/tool-match.js canonical fingerprinting and cross-hook parity", () => {
  it("exports the canonical budget constants and normalizes strings with Unicode ellipsis", () => {
    assert.strictEqual(toolMatch.TOOL_MATCH_STRING_MAX, 240);
    assert.strictEqual(toolMatch.TOOL_MATCH_ARRAY_MAX, 16);
    assert.strictEqual(toolMatch.TOOL_MATCH_OBJECT_KEYS_MAX, 32);
    assert.strictEqual(toolMatch.TOOL_MATCH_DEPTH_MAX, 6);

    assert.strictEqual(toolMatch.normalizeToolUseId("  abc-123  "), "abc-123");
    assert.strictEqual(toolMatch.normalizeToolUseId("   "), null);
    assert.strictEqual(toolMatch.normalizeToolUseId(null), null);

    const normalized = toolMatch.normalizeToolMatchValue(LONG_TOOL_INPUT);
    assert.strictEqual(normalized.command.length, 240);
    assert.ok(normalized.command.endsWith("\u2026"));
    assert.strictEqual(
      toolMatch.buildToolInputFingerprint(LONG_TOOL_INPUT),
      EXPECTED_LONG_COMMAND_SHA1
    );
  });

  it("matches SHA-1 fingerprints across src/server-permission-utils.js and all 7 hook adapters", () => {
    const codexHook = require("../hooks/codex-hook");
    const qoderHook = require("../hooks/qoder-hook");
    const qoderworkHook = require("../hooks/qoderwork-hook");
    const qwenCodeHook = require("../hooks/qwen-code-hook");
    const qwenworkHook = require("../hooks/qwenwork-hook");
    const zcodeHook = require("../hooks/zcode-hook");

    assert.strictEqual(
      serverPermissionUtils.buildToolInputFingerprint(LONG_TOOL_INPUT),
      EXPECTED_LONG_COMMAND_SHA1,
      "server-permission-utils.js fingerprint mismatch"
    );
    assert.strictEqual(
      codexHook.buildToolInputFingerprint(LONG_TOOL_INPUT),
      EXPECTED_LONG_COMMAND_SHA1,
      "codex-hook.js fingerprint mismatch"
    );
    assert.strictEqual(
      qoderHook.buildToolInputFingerprint(LONG_TOOL_INPUT),
      EXPECTED_LONG_COMMAND_SHA1,
      "qoder-hook.js fingerprint mismatch"
    );
    assert.strictEqual(
      qoderworkHook.buildToolInputFingerprint(LONG_TOOL_INPUT),
      EXPECTED_LONG_COMMAND_SHA1,
      "qoderwork-hook.js fingerprint mismatch"
    );
    assert.strictEqual(
      qwenCodeHook.buildToolInputFingerprint(LONG_TOOL_INPUT),
      EXPECTED_LONG_COMMAND_SHA1,
      "qwen-code-hook.js fingerprint mismatch"
    );
    assert.strictEqual(
      qwenworkHook.buildToolInputFingerprint(LONG_TOOL_INPUT),
      EXPECTED_LONG_COMMAND_SHA1,
      "qwenwork-hook.js fingerprint mismatch"
    );
    assert.strictEqual(
      zcodeHook.buildToolInputFingerprint(LONG_TOOL_INPUT),
      EXPECTED_LONG_COMMAND_SHA1,
      "zcode-hook.js fingerprint mismatch"
    );

    // clawd-hook.js consumes hooks/tool-match.js directly without re-exporting buildToolInputFingerprint
    const clawdSrc = fs.readFileSync(path.join(HOOKS_DIR, "clawd-hook.js"), "utf8");
    assert.match(clawdSrc, /require\(["']\.\/tool-match["']\)/);
  });
});

describe("hooks/session-title.js shared redaction and extraction", () => {
  it("redacts secret-looking first lines and truncates normal prompts", () => {
    assert.strictEqual(sessionTitle.looksSecretishPromptTitle("my api_key is 123"), true);
    assert.strictEqual(sessionTitle.looksSecretishPromptTitle("sk-abcdefghijkl1234"), true);
    assert.strictEqual(sessionTitle.looksSecretishPromptTitle("Fix login bug"), false);

    assert.strictEqual(sessionTitle.extractPromptTitle("Bearer token123\nFix login bug"), null);
    assert.strictEqual(
      sessionTitle.extractPromptTitle("\n  Fix   the\tlogin bug  \nmore"),
      "Fix the login bug"
    );
    const longLine = "Fix the login redirect bug on mobile Safari when session cookies expire";
    const extracted = sessionTitle.extractPromptTitle(longLine);
    assert.strictEqual(extracted.length, 40);
    assert.ok(extracted.endsWith("\u2026"));
  });
});

describe("hooks/ shared module deduplication and dependency preflight", () => {
  it("leaves zero duplicated helper declarations across hooks/*-hook.js", () => {
    const hookFiles = fs.readdirSync(HOOKS_DIR).filter((name) => name.endsWith("-hook.js"));
    const forbiddenPatterns = [
      /function normalizeToolUseId\s*\(/,
      /function normalizeToolMatchValue\s*\(/,
      /function buildToolInputFingerprint\s*\(/,
      /const PROMPT_TITLE_SECRET_RE\s*=/,
      /function looksSecretishPromptTitle\s*\(/,
      /function extractPromptTitle\s*\(/,
      /function applyLocalProcessFields\s*\(/,
    ];
    const violations = [];
    for (const file of hookFiles) {
      const src = fs.readFileSync(path.join(HOOKS_DIR, file), "utf8");
      for (const re of forbiddenPatterns) {
        if (re.test(src)) violations.push(`${file}: matched ${re}`);
      }
    }
    assert.deepStrictEqual(violations, []);
  });

  it("passes hook-dependency-preflight for all hook adapters and Qoder-family installers", () => {
    const entries = [
      ...fs.readdirSync(HOOKS_DIR).filter((name) => name.endsWith("-hook.js")),
      "qoder-install.js",
      "qoderwork-install.js",
      "qwenwork-install.js",
    ];
    assert.ok(entries.length > 0);
    assert.deepStrictEqual(findMissingHookDependencies(entries), []);
  });
});
