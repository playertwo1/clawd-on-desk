"use strict";

const assert = require("node:assert");
const { describe, it } = require("node:test");
const helpers = require("../src/notify-delivery-helpers");
const ntfyClient = require("../src/ntfy-notify-client");
const slackClient = require("../src/slack-notify-client");
const telegramCompanion = require("../src/telegram-companion");

describe("notify-delivery-helpers", () => {
  it("matches user-facing completion entries and excludes headless or non-done entries", () => {
    assert.strictEqual(
      helpers.isCompletion({ badge: "done", lastEvent: { rawEvent: "Stop" } }),
      true
    );
    assert.strictEqual(
      helpers.isCompletion({ badge: "interrupted", lastEvent: { rawEvent: "ApiError" } }),
      true
    );
    assert.strictEqual(
      helpers.isCompletion({ badge: "done", headless: true, lastEvent: { rawEvent: "Stop" } }),
      false
    );
    assert.strictEqual(
      helpers.isCompletion({ badge: "working", lastEvent: { rawEvent: "Stop" } }),
      false
    );
    assert.strictEqual(
      helpers.isCompletion({ badge: "done", lastEvent: { rawEvent: "agentStop" } }),
      false
    );
    assert.strictEqual(helpers.isCompletion(null), false);
  });

  it("classifies HTTP statuses and transport errors consistently", () => {
    assert.strictEqual(helpers.classifyHttpStatus(429), "rate-limited");
    assert.strictEqual(helpers.classifyHttpStatus(401), "unauthorized");
    assert.strictEqual(helpers.classifyHttpStatus(403), "unauthorized");
    assert.strictEqual(helpers.classifyHttpStatus(404), "not-found");
    assert.strictEqual(helpers.classifyHttpStatus(503), "http-503");

    assert.strictEqual(helpers.classifyTransportError({ name: "AbortError" }), "timeout");
    assert.strictEqual(helpers.classifyTransportError({ code: "ABORT_ERR" }), "timeout");
    assert.strictEqual(helpers.classifyTransportError(new Error("ECONNRESET")), "network");
    assert.strictEqual(helpers.classifyTransportError(null), "network");
  });

  it("parses and clamps Retry-After seconds with default 60000ms and custom maxDelayMs", () => {
    const makeHeaders = (val) => ({ get: (k) => (k === "retry-after" ? val : null) });
    assert.strictEqual(helpers.retryAfterMsFrom(makeHeaders("5")), 5000);
    assert.strictEqual(helpers.retryAfterMsFrom(makeHeaders("120")), 60000);
    assert.strictEqual(helpers.retryAfterMsFrom(makeHeaders("120"), 30000), 30000);
    assert.strictEqual(helpers.retryAfterMsFrom(makeHeaders("0")), 0);
    assert.strictEqual(helpers.retryAfterMsFrom(makeHeaders("-5")), 0);
    assert.strictEqual(helpers.retryAfterMsFrom(makeHeaders("invalid")), 0);
    assert.strictEqual(helpers.retryAfterMsFrom(null), 0);
    assert.strictEqual(
      helpers.retryAfterMsFrom({
        get() {
          throw new Error("boom");
        },
      }),
      0
    );
  });

  it("is re-exported by ntfy, Slack, and Telegram clients", () => {
    assert.strictEqual(ntfyClient.isCompletion, helpers.isCompletion);
    assert.strictEqual(ntfyClient.classifyHttpStatus, helpers.classifyHttpStatus);
    assert.strictEqual(slackClient.isCompletion, helpers.isCompletion);
    assert.strictEqual(slackClient.classifyHttpStatus, helpers.classifyHttpStatus);
    assert.strictEqual(telegramCompanion.isCompletion, helpers.isCompletion);
  });
});
