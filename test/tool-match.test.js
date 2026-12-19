"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const toolMatch = require("../hooks/tool-match");
const serverPermissionUtils = require("../src/server-permission-utils");
const serverTest = require("../src/server").__test;
const clawdHook = require("../hooks/clawd-hook");
const codexHook = require("../hooks/codex-hook");
const qoderHook = require("../hooks/qoder-hook");
const qoderworkHook = require("../hooks/qoderwork-hook");
const qwenCodeHook = require("../hooks/qwen-code-hook");
const qwenworkHook = require("../hooks/qwenwork-hook");
const zcodeHook = require("../hooks/zcode-hook");
const { findMissingHookDependencies } = require("../hooks/hook-dependency-preflight");

const EXPECTED_LONG_INPUT_SHA1 = "f9e12869258fa0129da5d3e3c61a99a0103f91d3";

describe("hooks/tool-match shared module", () => {
  it("exports the canonical budget constants and helpers", () => {
    assert.strictEqual(toolMatch.TOOL_MATCH_STRING_MAX, 240);
    assert.strictEqual(toolMatch.TOOL_MATCH_ARRAY_MAX, 16);
    assert.strictEqual(toolMatch.TOOL_MATCH_OBJECT_KEYS_MAX, 32);
    assert.strictEqual(toolMatch.TOOL_MATCH_DEPTH_MAX, 6);
    assert.strictEqual(typeof toolMatch.normalizeToolUseId, "function");
    assert.strictEqual(typeof toolMatch.normalizeToolMatchValue, "function");
    assert.strictEqual(typeof toolMatch.buildToolInputFingerprint, "function");
  });

  it("normalizes tool_use_id strings and rejects non-strings or whitespace", () => {
    assert.strictEqual(toolMatch.normalizeToolUseId("  toolu_abc  "), "toolu_abc");
    assert.strictEqual(toolMatch.normalizeToolUseId("   "), null);
    assert.strictEqual(toolMatch.normalizeToolUseId(""), null);
    assert.strictEqual(toolMatch.normalizeToolUseId(null), null);
    assert.strictEqual(toolMatch.normalizeToolUseId(42), null);
  });

  it("truncates strings over 240 chars to 239 chars plus Unicode ellipsis U+2026", () => {
    const input = "x".repeat(250);
    const normalized = toolMatch.normalizeToolMatchValue(input);
    assert.strictEqual(normalized.length, 240);
    assert.strictEqual(normalized, `${"x".repeat(239)}\u2026`);
  });

  it("re-exports identical references from src/server-permission-utils.js", () => {
    assert.strictEqual(serverPermissionUtils.TOOL_MATCH_STRING_MAX, toolMatch.TOOL_MATCH_STRING_MAX);
    assert.strictEqual(serverPermissionUtils.TOOL_MATCH_ARRAY_MAX, toolMatch.TOOL_MATCH_ARRAY_MAX);
    assert.strictEqual(serverPermissionUtils.TOOL_MATCH_OBJECT_KEYS_MAX, toolMatch.TOOL_MATCH_OBJECT_KEYS_MAX);
    assert.strictEqual(serverPermissionUtils.TOOL_MATCH_DEPTH_MAX, toolMatch.TOOL_MATCH_DEPTH_MAX);
    assert.strictEqual(serverPermissionUtils.normalizeHookToolUseId, toolMatch.normalizeToolUseId);
    assert.strictEqual(serverPermissionUtils.normalizeToolMatchValue, toolMatch.normalizeToolMatchValue);
    assert.strictEqual(serverPermissionUtils.buildToolInputFingerprint, toolMatch.buildToolInputFingerprint);
    assert.strictEqual(serverTest.normalizeToolMatchValue, toolMatch.normalizeToolMatchValue);
    assert.strictEqual(serverTest.buildToolInputFingerprint, toolMatch.buildToolInputFingerprint);
  });
});

describe("cross-hook and server fingerprint parity (>240-char inputs)", () => {
  const longToolInput = { command: "x".repeat(250) };

  it("produces the canonical SHA-1 digest across the server and all seven hooks", () => {
    assert.strictEqual(
      toolMatch.buildToolInputFingerprint(longToolInput),
      EXPECTED_LONG_INPUT_SHA1
    );
    assert.strictEqual(
      serverPermissionUtils.buildToolInputFingerprint(longToolInput),
      EXPECTED_LONG_INPUT_SHA1
    );
    assert.strictEqual(
      serverTest.buildToolInputFingerprint(longToolInput),
      EXPECTED_LONG_INPUT_SHA1
    );

    const clawdBody = clawdHook.buildStateBody(
      "PreToolUse",
      { session_id: "parity-session", tool_name: "Bash", tool_input: longToolInput },
      () => ({})
    );
    assert.strictEqual(clawdBody.tool_input_fingerprint, EXPECTED_LONG_INPUT_SHA1);

    for (const [name, hookModule] of [
      ["codex-hook.js", codexHook],
      ["qoder-hook.js", qoderHook],
      ["qoderwork-hook.js", qoderworkHook],
      ["qwen-code-hook.js", qwenCodeHook],
      ["qwenwork-hook.js", qwenworkHook],
      ["zcode-hook.js", zcodeHook],
    ]) {
      assert.strictEqual(
        hookModule.buildToolInputFingerprint(longToolInput),
        EXPECTED_LONG_INPUT_SHA1,
        `${name} buildToolInputFingerprint diverged on >240-char string`
      );
    }
  });

  it("passes hook-dependency-preflight for all seven hooks", () => {
    const missing = findMissingHookDependencies([
      "clawd-hook.js",
      "codex-hook.js",
      "qoder-hook.js",
      "qoderwork-hook.js",
      "qwen-code-hook.js",
      "qwenwork-hook.js",
      "zcode-hook.js",
    ]);
    assert.deepStrictEqual(missing, []);
  });
});
