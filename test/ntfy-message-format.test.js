"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  TITLE_MAX,
  BODY_MAX,
  buildCompletionMessage,
  buildTestMessage,
  buildRateLimitSummaryMessage,
} = require("../src/ntfy-message-format");

describe("ntfy message formatting & redaction", () => {
  it("omits sensitive session output and full paths in default off mode", () => {
    const msg = buildCompletionMessage(
      {
        id: "sess-1",
        agentId: "claude-code",
        agentName: "Claude Code",
        badge: "done",
        displayFolder: "clawd-on-desk",
        cwd: "C:/Users/secret-user/private/clawd-on-desk",
        sessionTitle: "Fix password=hunter2 bug",
        assistantLastOutput:
          "Used sk-1234567890abcdef1234567890abcdef and Bearer mysecrettokenvalue123",
      },
      { lang: "en", includeOutput: false }
    );

    assert.strictEqual(msg.carriesOutput, false);
    assert.ok(msg.title.includes("Claude Code"));
    assert.ok(msg.title.includes("clawd-on-desk"));
    assert.ok(msg.body.includes("Claude Code"));
    assert.ok(msg.body.includes("clawd-on-desk"));
    assert.ok(!msg.body.includes("secret-user"));
    assert.ok(!msg.body.includes("hunter2"));
    assert.ok(!msg.body.includes("sk-1234567890"));
    assert.ok(!msg.body.includes("mysecrettokenvalue123"));
  });

  it("redacts secrets in full output mode and enforces 120 / 600 character caps", () => {
    const longSecretOutput = [
      "Token: sk-1234567890abcdefghijklmnop",
      "Auth: Bearer verysecrettoken1234567890",
      "pw: password=supersecretvalue",
      "gh: ghp_1234567890abcdefghij1234567890",
      "A".repeat(700) + "😀",
    ].join(" ");

    const msg = buildCompletionMessage(
      {
        id: "sess-2",
        agentId: "codex",
        agentName: "Codex\n\rExtra",
        badge: "interrupted",
        displayFolder: "B".repeat(140),
        assistantLastOutput: longSecretOutput,
      },
      { lang: "pt-BR", includeOutput: true }
    );

    assert.strictEqual(msg.priority, "high");
    assert.strictEqual(msg.carriesOutput, true);
    assert.ok(!/[\r\n]/.test(msg.title));
    assert.ok(msg.title.length <= TITLE_MAX);
    assert.ok(msg.body.length <= BODY_MAX);
    assert.strictEqual(msg.body.isWellFormed(), true);
    assert.ok(!msg.body.includes("sk-1234567890"));
    assert.ok(!msg.body.includes("verysecrettoken1234567890"));
    assert.ok(!msg.body.includes("supersecretvalue"));
    assert.ok(!msg.body.includes("ghp_1234567890"));
  });

  it("produces generic test and rate-limit summary messages without session data", () => {
    const testMsg = buildTestMessage({ lang: "en" });
    assert.ok(testMsg.title.length > 0 && testMsg.title.length <= TITLE_MAX);
    assert.ok(testMsg.body.length > 0 && testMsg.body.length <= BODY_MAX);

    const summary = buildRateLimitSummaryMessage(3, { lang: "pt-BR" });
    assert.ok(summary.body.includes("3"));
    assert.ok(summary.body.length <= BODY_MAX);
  });
});
