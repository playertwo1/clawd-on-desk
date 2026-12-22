"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { createSpawnedHookHarness } = require("./helpers/spawned-hook");

const {
  SESSION_TITLE_CONTROL_RE,
  SESSION_TITLE_MAX,
  PROMPT_TITLE_MAX,
  PROMPT_TITLE_SECRET_RE,
  replaceUnpairedSurrogates,
  normalizeTitle,
  looksSecretishPromptTitle,
  extractPromptTitle,
  resolveSessionTitle,
} = require("../hooks/session-title");
const { HOOK_FILES } = require("../src/remote-ssh-deploy");
const { findMissingHookDependencies } = require("../hooks/hook-dependency-preflight");

const ROOT_DIR = path.join(__dirname, "..");

const MIGRATED_CJS_FILES = [
  "hooks/clawd-hook.js",
  "hooks/codebuddy-hook.js",
  "hooks/cursor-session-title.js",
  "hooks/kiro-desktop-hook.js",
  "hooks/minimax-hook.js",
  "hooks/traecode-hook.js",
  "hooks/workbuddy-hook.js",
  "hooks/copilot-hook.js",
  "hooks/qoder-hook.js",
  "hooks/session-history.js",
  "hooks/session-recovery-lease.js",
  "src/jsonl-session-title.js",
  "src/state-session-snapshot.js",
];

describe("hooks/session-title.js contract", () => {
  it("is a zero-dependency leaf module listed in Remote SSH HOOK_FILES", () => {
    const source = fs.readFileSync(path.join(ROOT_DIR, "hooks", "session-title.js"), "utf8");
    assert.doesNotMatch(source, /\brequire\s*\(/);
    assert.ok(HOOK_FILES.includes("session-title.js"));
    const migratedHookFiles = [
      "session-title.js",
      ...MIGRATED_CJS_FILES.filter((relPath) => relPath.startsWith("hooks/")).map((relPath) =>
        relPath.slice("hooks/".length)
      ),
    ];
    assert.deepEqual(findMissingHookDependencies(migratedHookFiles), []);
  });

  it("removes duplicated title sanitization helpers from all 13 migrated CommonJS files", () => {
    const forbiddenLocalDefinitions = [
      /\bconst\s+PROMPT_TITLE_SECRET_RE\b/,
      /\bconst\s+SESSION_TITLE_CONTROL_RE\b/,
      /\bfunction\s+normalizeTitle\b/,
      /\bfunction\s+normalizeSessionTitle\b/,
      /\bfunction\s+extractPromptTitle\b/,
    ];
    for (const relPath of MIGRATED_CJS_FILES) {
      const source = fs.readFileSync(path.join(ROOT_DIR, relPath), "utf8");
      for (const pattern of forbiddenLocalDefinitions) {
        assert.doesNotMatch(
          source,
          pattern,
          `${relPath} should import title sanitization from hooks/session-title.js instead of matching ${pattern}`
        );
      }
    }
  });
});

describe("hooks/session-title.js unit behavior", () => {
  it("exports expected constants and regexes", () => {
    assert.equal(SESSION_TITLE_MAX, 80);
    assert.equal(PROMPT_TITLE_MAX, 40);
    assert.ok(SESSION_TITLE_CONTROL_RE instanceof RegExp);
    assert.ok(PROMPT_TITLE_SECRET_RE instanceof RegExp);
  });

  it("replaces unpaired surrogates while preserving valid surrogate pairs", () => {
    assert.equal(replaceUnpairedSurrogates("ok \u{1F600} pair"), "ok \u{1F600} pair");
    assert.equal(replaceUnpairedSurrogates("high \uD83D solo"), "high \uFFFD solo");
    assert.equal(replaceUnpairedSurrogates("low \uDE00 solo"), "low \uFFFD solo");
    assert.equal(replaceUnpairedSurrogates("end \uD83D"), "end \uFFFD");
    assert.equal(replaceUnpairedSurrogates("\uDE00 start"), "\uFFFD start");
  });

  it("strips C0/C1 controls and Unicode bidirectional marks, collapses whitespace, and trims", () => {
    assert.equal(normalizeTitle(null), null);
    assert.equal(normalizeTitle(123), null);
    assert.equal(normalizeTitle("   \t\r\n  "), null);
    assert.equal(normalizeTitle("\u0000\u001F\u007F\u009F\u202E\u2066\u2069"), null);
    assert.equal(
      normalizeTitle("  hello\u0000\u061C\u200E\u200F\u202A\u202E\u2066\u2069\t\n world  "),
      "hello world"
    );
  });

  it("truncates by Unicode code point with configurable maxLength and ellipsis", () => {
    const emojiTitle = `${"a".repeat(78)}\u{1F600}tail`;
    const truncated = normalizeTitle(emojiTitle);
    assert.equal(Array.from(truncated).length, 80);
    assert.equal(truncated, `${"a".repeat(78)}\u{1F600}\u2026`);

    assert.equal(normalizeTitle("x".repeat(100), 60), `${"x".repeat(59)}\u2026`);
    assert.equal(
      normalizeTitle("x".repeat(150), { maxLength: 120, ellipsis: false }),
      "x".repeat(120)
    );
    assert.equal(
      normalizeTitle("y".repeat(100), { maxLength: 80, ellipsis: false }),
      "y".repeat(80)
    );
    assert.equal(
      normalizeTitle(`${"a".repeat(79)}\u{1F600}z`, { maxLength: 80, ellipsis: false }),
      `${"a".repeat(79)}\u{1F600}`
    );
  });

  it("filters secret-like prompt lines before truncation without falling through", () => {
    assert.equal(looksSecretishPromptTitle("my api_key is 123"), true);
    assert.equal(looksSecretishPromptTitle("sk-1234567890abcdef"), true);
    assert.equal(looksSecretishPromptTitle("ghp_abcdefghijklmnopqrstuvwx"), true);
    assert.equal(looksSecretishPromptTitle("AKIAIOSFODNN7EXAMPLE"), true);
    assert.equal(looksSecretishPromptTitle("Fix the login button"), false);

    assert.equal(extractPromptTitle("\n   \nFix the login bug\nmore context"), "Fix the login bug");
    assert.equal(extractPromptTitle(`${"public text ".repeat(6)}password=hidden`), null);
    assert.equal(extractPromptTitle("\n  token=abc123\nharmless second line"), null);
    const longPrompt = "word ".repeat(20);
    assert.equal(extractPromptTitle(longPrompt), `${longPrompt.trim().slice(0, 39)}\u2026`);
    assert.equal(
      extractPromptTitle(longPrompt, { maxLength: 60 }),
      `${longPrompt.trim().slice(0, 59)}\u2026`
    );
  });

  it("resolves native session titles before prompt fallback and tracks fromPrompt", () => {
    assert.deepEqual(
      resolveSessionTitle(
        { session_title: "  My\u202ESession  ", prompt: "ignored" },
        "UserPromptSubmit"
      ),
      { title: "My Session", fromPrompt: false }
    );
    assert.deepEqual(
      resolveSessionTitle(
        { session_title: "\u0000\u202E", prompt: "real prompt" },
        "UserPromptSubmit"
      ),
      { title: "real prompt", fromPrompt: true }
    );
    assert.deepEqual(resolveSessionTitle({ prompt: "ignored on stop" }, "Stop"), {
      title: null,
      fromPrompt: false,
    });
    const longPrompt = "word ".repeat(20);
    assert.deepEqual(
      resolveSessionTitle({ prompt: longPrompt }, "UserPromptSubmit", {
        titleMaxLength: 60,
        promptMaxLength: 60,
      }),
      { title: `${longPrompt.trim().slice(0, 59)}\u2026`, fromPrompt: true }
    );
    assert.deepEqual(resolveSessionTitle({ prompt: "fallback prompt" }, "UserPromptSubmit", null), {
      title: "fallback prompt",
      fromPrompt: true,
    });
  });
});

describe("cross-boundary ESM parity tests", () => {
  it("matches hooks/openclaw-plugin/index.js and hooks/opencode-family-plugin/session-ids.mjs", async () => {
    const openclawMod = await import(
      pathToFileURL(path.join(ROOT_DIR, "hooks", "openclaw-plugin", "index.js")).href
    );
    const opencodeMod = await import(
      pathToFileURL(path.join(ROOT_DIR, "hooks", "opencode-family-plugin", "session-ids.mjs")).href
    );

    const cases = [
      null,
      undefined,
      42,
      "",
      "   \t\r\n  ",
      "\u0000\u0007\u001F\u007F\u009F",
      "\u061C\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069",
      "  hello\u0000world\t\nagain  ",
      "safe\u202Efile.txt",
      "bidi \u061C\u200E\u200F\u202A\u202E\u2066\u2069 test",
      "unpaired high \uD83D mid",
      "unpaired low \uDE00 mid",
      "trailing high \uD83D",
      "\uDE00 leading low",
      `${"a".repeat(79)}\u{1F600}`,
      `${"a".repeat(78)}\u{1F600}tail`,
      `${"a".repeat(79)}\u{1F600}tail`,
      "\u{1F680}".repeat(85),
      `${"x".repeat(79)}\uD83Dtail`,
      "plain short title",
    ];

    for (const input of cases) {
      const canonical = normalizeTitle(input);
      const openclawResult = openclawMod.normalizeTitle(input);
      const opencodeResult = opencodeMod.getEventSessionInfo({
        properties: { info: { title: input } },
      }).title;

      assert.equal(
        openclawResult,
        canonical === null ? "" : canonical,
        `openclaw-plugin mismatch for input ${JSON.stringify(input)}`
      );
      assert.equal(
        opencodeResult,
        canonical,
        `opencode-family-plugin mismatch for input ${JSON.stringify(input)}`
      );
    }
  });
});

describe("hooks/workbuddy-hook.js session_title_from_prompt provenance", () => {
  it("sets session_title_from_prompt to true when a control/bidi-only native title falls back to prompt", () => {
    const harness = createSpawnedHookHarness({ prefix: "session-title-wb-" });
    try {
      const result = harness.run({
        script: path.join(ROOT_DIR, "hooks", "workbuddy-hook.js"),
        httpContract: "expect-attempt",
        env: { CLAWD_POST_RECORDER_SUCCEED: "1", CLAWD_REMOTE: "1" },
        payload: {
          hook_event_name: "UserPromptSubmit",
          session_id: "wb-bidi-fallback",
          session_title: "\u0000\u202E",
          prompt: "Fallback prompt title",
        },
      });
      assert.equal(result.status, 0, result.stderr);
      const post = result.attempts.find(
        (attempt) => attempt.path === "/state" && attempt.method === "POST"
      );
      assert.ok(post, "expected workbuddy-hook.js to POST /state");
      const body = JSON.parse(post.body);
      assert.equal(body.session_title, "Fallback prompt title");
      assert.equal(body.session_title_from_prompt, true);
    } finally {
      harness.cleanup();
    }
  });
});
