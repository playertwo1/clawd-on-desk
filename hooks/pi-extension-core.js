"use strict";

const {
  buildBasePayload,
  chainDelivery,
  isInteractiveMode,
  parseMode,
  pickSourcePid,
  shouldReport,
} = require("./pi-family-extension-core.js");

const PI_AGENT_ID = "pi";
const PI_HOOK_SOURCE = "pi-extension";

const DEFAULT_EVENT_BINDINGS = Object.freeze([
  Object.freeze(["session_start", "SessionStart", "idle"]),
  Object.freeze(["before_agent_start", "UserPromptSubmit", "thinking"]),
  Object.freeze(["agent_end", "Stop", "attention"]),
  Object.freeze(["session_before_compact", "PreCompact", "sweeping"]),
  Object.freeze(["session_compact", "PostCompact", "attention"]),
  Object.freeze(["session_shutdown", "SessionEnd", "sleeping"]),
]);

function buildPayload(options = {}) {
  return buildBasePayload(
    { agentId: PI_AGENT_ID, hookSource: PI_HOOK_SOURCE },
    options
  );
}

function attach(pi, deps = {}) {
  if (!pi || typeof pi.on !== "function") {
    throw new Error("Pi extension API missing on()");
  }

  const shouldReportFn = typeof deps.shouldReport === "function" ? deps.shouldReport : shouldReport;
  const buildPayloadFn = typeof deps.buildPayload === "function" ? deps.buildPayload : buildPayload;
  const postStateFn = typeof deps.postState === "function" ? deps.postState : () => false;
  const deliveryChains = new Map();

  function send(state, event, nativeEvent, ctx, waitForDelivery = false) {
    let report;
    try {
      report = shouldReportFn(ctx);
    } catch {
      report = false;
    }
    if (!report) return waitForDelivery ? Promise.resolve(false) : false;
    let payload;
    try {
      payload = buildPayloadFn({ state, event, nativeEvent, ctx });
    } catch {
      return waitForDelivery ? Promise.resolve(false) : false;
    }
    const sessionKey = payload && payload.session_id ? payload.session_id : "pi:default";
    const task = () => Promise.resolve(postStateFn(payload));
    if (waitForDelivery) return chainDelivery(deliveryChains, sessionKey, task);
    task().catch(() => {});
    return true;
  }

  function handleToolCall(nativeEvent, ctx) {
    try {
      send("working", "PreToolUse", nativeEvent, ctx);
      return undefined;
    } catch {
      return undefined;
    }
  }

  for (const [nativeName, clawdEvent, state] of DEFAULT_EVENT_BINDINGS) {
    const wait = nativeName === "agent_end" || nativeName === "session_shutdown";
    pi.on(nativeName, (nativeEvent, ctx) => send(state, clawdEvent, nativeEvent, ctx, wait));
  }

  pi.on("tool_call", handleToolCall);

  pi.on("tool_result", (nativeEvent, ctx) => {
    const isError = !!(nativeEvent && nativeEvent.isError);
    // Await failed tool delivery so a following lifecycle event cannot hide
    // the error state before Clawd receives it.
    return send(
      isError ? "error" : "working",
      isError ? "PostToolUseFailure" : "PostToolUse",
      nativeEvent,
      ctx,
      isError
    );
  });

  return { deliveryChains, send };
}

const api = {
  DEFAULT_EVENT_BINDINGS,
  PI_AGENT_ID,
  PI_HOOK_SOURCE,
  attach,
  buildPayload,
  isInteractiveMode,
  parseMode,
  pickSourcePid,
  shouldReport,
};

module.exports = api;
module.exports.default = api;
