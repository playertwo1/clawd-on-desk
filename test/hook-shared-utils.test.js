"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const {
  TOOL_MATCH_STRING_MAX,
  normalizeToolUseId,
  normalizeToolMatchValue,
  buildToolInputFingerprint,
  createToolMatchHelpers,
} = require("../hooks/tool-match");
const {
  PROMPT_TITLE_SECRET_RE,
  PROMPT_TITLE_MAX,
  looksSecretishPromptTitle,
  extractPromptTitle,
} = require("../hooks/prompt-title");
const { applyLocalProcessFields } = require("../hooks/shared-process");
const { collectRelativeHookClosure } = require("../hooks/appimage-hook-materializer");
const { findMissingHookDependencies } = require("../hooks/hook-dependency-preflight");

const HOOKS_DIR = path.resolve(__dirname, "..", "hooks");

describe("hooks/tool-match.js", () => {
  it("normalizes tool_use_id values", () => {
    assert.strictEqual(normalizeToolUseId("  tu-123  "), "tu-123");
    assert.strictEqual(normalizeToolUseId("   "), null);
    assert.strictEqual(normalizeToolUseId(null), null);
    assert.strictEqual(normalizeToolUseId(42), null);
  });

  it("preserves Unicode ellipsis by default and ASCII three-dot suffix when configured", () => {
    const long = "a".repeat(TOOL_MATCH_STRING_MAX + 15);
    const unicodeOut = normalizeToolMatchValue(long);
    const asciiOut = normalizeToolMatchValue(long, 0, { truncationSuffix: "..." });

    assert.strictEqual(unicodeOut.length, TOOL_MATCH_STRING_MAX);
    assert.ok(unicodeOut.endsWith("\u2026"));
    assert.strictEqual(asciiOut.length, TOOL_MATCH_STRING_MAX);
    assert.ok(asciiOut.endsWith("..."));
    assert.notStrictEqual(
      buildToolInputFingerprint({ command: long }),
      buildToolInputFingerprint({ command: long }, { truncationSuffix: "..." })
    );

    const asciiHelpers = createToolMatchHelpers({ truncationSuffix: "..." });
    assert.strictEqual(asciiHelpers.normalizeToolMatchValue(long), asciiOut);
    assert.strictEqual(
      asciiHelpers.buildToolInputFingerprint({ command: long }),
      buildToolInputFingerprint({ command: long }, { truncationSuffix: "..." })
    );
  });
});

describe("hooks/prompt-title.js", () => {
  it("rejects secret-looking prompt lines before truncation and preserves surrogate pairs", () => {
    assert.ok(PROMPT_TITLE_SECRET_RE instanceof RegExp);
    assert.strictEqual(looksSecretishPromptTitle("api_key=123"), true);
    assert.strictEqual(looksSecretishPromptTitle("sk-abcdefghijklmnop"), true);
    assert.strictEqual(looksSecretishPromptTitle("Fix layout bug"), false);

    assert.strictEqual(extractPromptTitle("\n  Fix layout bug  \nsecond line"), "Fix layout bug");
    assert.strictEqual(extractPromptTitle(`${"safe prefix ".repeat(5)}password=hidden`), null);

    const prefix = `${"fix ".repeat(9)}ab`;
    const emojiTitle = extractPromptTitle(`${prefix}\u{1F600}tail`);
    assert.strictEqual(Array.from(emojiTitle).length, PROMPT_TITLE_MAX);
    assert.ok(emojiTitle.endsWith("\u{1F600}\u2026"));
  });
});

describe("hooks/shared-process.js applyLocalProcessFields", () => {
  it("populates standard local process fields and respects optional flags", () => {
    const body = {};
    applyLocalProcessFields(body, {
      stablePid: 100.9,
      detectedEditor: "code",
      agentPid: 200,
      pidChain: [100, 200],
      tmuxSocket: "/tmp/tmux-1000/default",
      tmuxClient: "/dev/pts/1",
      headless: true,
      foregroundWtHwnd: "12345",
    }, { includeOrcaPaneKey: false });

    assert.deepStrictEqual(body, {
      source_pid: 100,
      editor: "code",
      agent_pid: 200,
      pid_chain: [100, 200],
      tmux_socket: "/tmp/tmux-1000/default",
      tmux_client: "/dev/pts/1",
    });

    const codexBody = {};
    applyLocalProcessFields(codexBody, {
      stablePid: null,
      agentPid: 300,
      headless: true,
      foregroundWtHwnd: "98765",
    }, {
      includeOrcaPaneKey: false,
      sourcePid: null,
      assignSourcePidUnconditionally: true,
      allowTruthyAgentPid: true,
      includeHeadless: true,
      includeForegroundWtHwnd: true,
    });

    assert.deepStrictEqual(codexBody, {
      source_pid: null,
      agent_pid: 300,
      headless: true,
      wt_hwnd: "98765",
    });
  });
});

describe("updated hook adapters and installers keep a valid relative require closure", () => {
  const UPDATED_ENTRIES = [
    "clawd-hook.js",
    "codex-hook.js",
    "qwen-code-hook.js",
    "zcode-hook.js",
    "codebuddy-hook.js",
    "kiro-desktop-hook.js",
    "minimax-hook.js",
    "traecode-hook.js",
    "workbuddy-hook.js",
    "qoder-hook.js",
    "qoderwork-hook.js",
    "qwenwork-hook.js",
    "qoder-install.js",
    "qoderwork-install.js",
    "qwenwork-install.js",
  ];

  for (const name of UPDATED_ENTRIES) {
    it(`resolves ${name} with zero missing or OUTSIDE_HOOKS dependencies`, () => {
      const closure = collectRelativeHookClosure(path.join(HOOKS_DIR, name), { rootDir: HOOKS_DIR });
      assert.ok(closure.files.size >= 1);
      assert.deepStrictEqual(findMissingHookDependencies([name], { hooksDir: HOOKS_DIR }), []);
    });
  }
});
