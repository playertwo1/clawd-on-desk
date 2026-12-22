"use strict";

// OMP (oh-my-pi) extension core.
//
// Structurally parallel to hooks/pi-extension-core.js — OMP is a fork of the
// same coding agent, so shared constants and helpers live in
// hooks/pi-family-extension-core.js. Three OMP-specific behaviours live here;
// each is noted where it happens.
//
// Like the Pi core, this module is staged verbatim alongside its shared
// sibling inside the installed extension directory, so it must stay
// dependency-free.

const {
  buildBasePayload,
  chainDelivery,
  isInteractiveMode,
  parseMode,
  pickSourcePid,
  readSessionId,
  safeCall,
  safeString,
  shouldReport,
} = require("./pi-family-extension-core.js");

const OMP_AGENT_ID = "omp";
const OMP_HOOK_SOURCE = "omp-extension";

// Difference 1 vs the Pi core: completion is a two-event commit. `session_stop`
// marks a main-session candidate only; OMP then aggregates every extension's
// stop result and emits `agent_end` with `willContinue: true` when any built-in
// or extension continuation was scheduled. Clawd commits the candidate only on
// the following non-continuing `agent_end`. This preserves session_stop's
// main-agent/subagent boundary without announcing completion before another
// extension's continuation decision is known.
//
// Difference 2: `session_switch` and `session_branch` are reported. OMP can move
// an interactive session without a shutdown/start pair, and without these the
// entry in Clawd keeps pointing at the conversation the user left.
const DEFAULT_EVENT_BINDINGS = Object.freeze([
  Object.freeze(["session_start", "SessionStart", "idle"]),
  Object.freeze(["session_switch", "SessionStart", "idle"]),
  Object.freeze(["session_branch", "SessionStart", "idle"]),
  Object.freeze(["before_agent_start", "UserPromptSubmit", "thinking"]),
  Object.freeze(["session_before_compact", "PreCompact", "sweeping"]),
  Object.freeze(["session_compact", "PostCompact", "attention"]),
  Object.freeze(["session_shutdown", "SessionEnd", "sleeping"]),
]);

function scopedSessionId(ctx) {
  return `${OMP_AGENT_ID}:${readSessionId(ctx)}`;
}

function basename(value) {
  const text = safeString(value, "");
  if (!text) return "";
  const parts = text.split(/[/\\]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : text;
}

// Difference 3: a title is always sent. Several interactive OMP sessions
// legitimately share one working directory, and Clawd falls back to the folder
// name — so without this the list (and every jump target in it) shows the same
// label several times over. OMP's own session name is preferred; the folder is
// only the fallback.
function readSessionTitle(ctx) {
  const manager = ctx && ctx.sessionManager;
  const named = safeString(
    safeCall(manager && manager.getSessionName && manager.getSessionName.bind(manager)),
    ""
  );
  const label = named || basename(ctx && ctx.cwd);
  return label ? `OMP · ${label}` : "OMP";
}

function buildPayload(options = {}) {
  const ctx = options.ctx || {};
  return buildBasePayload(
    {
      agentId: OMP_AGENT_ID,
      hookSource: OMP_HOOK_SOURCE,
      sessionTitle: readSessionTitle(ctx),
    },
    options
  );
}

// Sessions deliver on independent chains, which is right for ordinary events:
// one slow session must not hold up another. A shutdown is different — it is
// the last thing the process will say. Awaiting only the shutting-down
// session's chain lets the process exit with another chain still queued,
// including the synthetic SessionEnd for the conversation this terminal
// switched away from, which lives on the *old* session's chain. Clawd would
// then keep a live row for a session nothing will ever report on again. So the
// shutdown awaits every tail the extension still owes. Tails are read after
// the shutdown itself is enqueued, and each tail already carries its own
// predecessors.
function drainDeliveries(chains) {
  return Promise.all([...new Set(chains.values())]).then(() => undefined);
}

function attach(omp, deps = {}) {
  if (!omp || typeof omp.on !== "function") {
    throw new Error("OMP extension API missing on()");
  }

  const shouldReportFn = typeof deps.shouldReport === "function" ? deps.shouldReport : shouldReport;
  const buildPayloadFn = typeof deps.buildPayload === "function" ? deps.buildPayload : buildPayload;
  const postStateFn = typeof deps.postState === "function" ? deps.postState : () => false;
  const deliveryChains = new Map();
  const pendingCompletions = new Map();
  // The last payload reported for the live session, used only to close it out
  // when OMP switches away. Cleared on a real SessionEnd so a shutdown is never
  // followed by a second, synthetic one.
  let current = null;

  function deliver(payload, waitForDelivery, drainAll = false) {
    const sessionKey =
      payload && payload.session_id ? payload.session_id : `${OMP_AGENT_ID}:default`;
    const task = () => Promise.resolve(postStateFn(payload));
    const tail = chainDelivery(deliveryChains, sessionKey, task);
    if (!waitForDelivery) return true;
    return drainAll ? drainDeliveries(deliveryChains) : tail;
  }

  function preparePayload(state, event, nativeEvent, ctx) {
    let report;
    try {
      report = shouldReportFn(ctx);
    } catch {
      report = false;
    }
    if (!report) return null;
    try {
      return buildPayloadFn({ state, event, nativeEvent, ctx });
    } catch {
      return null;
    }
  }

  function dispatchPayload(payload, waitForDelivery = false, drainAll = false) {
    // session_switch / session_branch move the terminal to another
    // conversation without a shutdown for the one being left. Retire it
    // explicitly, or Clawd keeps a live row for a session nothing will report
    // on again.
    if (current && payload && current.session_id !== payload.session_id) {
      deliver({ ...current, event: "SessionEnd", state: "sleeping" }, false);
    }
    current = payload && payload.event === "SessionEnd" ? null : payload;

    return deliver(payload, waitForDelivery, drainAll);
  }

  function send(state, event, nativeEvent, ctx, waitForDelivery = false, drainAll = false) {
    const payload = preparePayload(state, event, nativeEvent, ctx);
    if (!payload) return waitForDelivery ? Promise.resolve(false) : false;
    return dispatchPayload(payload, waitForDelivery, drainAll);
  }

  for (const [nativeName, clawdEvent, state] of DEFAULT_EVENT_BINDINGS) {
    // A shutdown is the last thing a session says; await delivery so the
    // process cannot exit with it still queued, and drain every other session's
    // tail — see drainDeliveries.
    const wait = nativeName === "session_shutdown";
    const drainAll = nativeName === "session_shutdown";
    omp.on(nativeName, (nativeEvent, ctx) => {
      if (nativeName === "session_shutdown") pendingCompletions.delete(scopedSessionId(ctx));
      return send(state, clawdEvent, nativeEvent, ctx, wait, drainAll);
    });
  }

  // session_stop handlers run before OMP knows whether a later extension will
  // request a hidden continuation. Keep a candidate but return no result — a
  // state-reporting extension must never influence OMP's continuation union.
  omp.on("session_stop", (nativeEvent, ctx) => {
    const payload = preparePayload("attention", "Stop", nativeEvent, ctx);
    if (payload && payload.session_id) pendingCompletions.set(payload.session_id, payload);
    return undefined;
  });

  // OMP emits this after aggregating session_stop and every other automatic
  // continuation source. A continuing boundary cancels the candidate; a real
  // terminal settle commits it once. agent_end without a main-session
  // session_stop candidate (including subagents) is deliberately ignored.
  omp.on("agent_end", (nativeEvent, ctx) => {
    let report;
    try {
      report = shouldReportFn(ctx);
    } catch {
      report = false;
    }
    if (!report) return undefined;

    // Do not build a second payload here. The real builder resolves process
    // metadata synchronously; agent_end is frequent and usually has no
    // main-session completion candidate. The OMP session id is sufficient to
    // correlate the already-built session_stop payload.
    const sessionKey = scopedSessionId(ctx);
    const candidate = pendingCompletions.get(sessionKey);
    if (!candidate) return undefined;
    pendingCompletions.delete(sessionKey);
    if (nativeEvent && nativeEvent.willContinue === true) return undefined;

    // A switch/branch may have retired this session between session_stop and
    // agent_end. Never let the delayed candidate retire or overwrite the new
    // live session, and do not reopen the session that was just retired.
    if (current && current.session_id !== candidate.session_id) return undefined;
    current = candidate;
    return deliver(candidate, true);
  });

  omp.on("tool_call", (nativeEvent, ctx) => {
    try {
      send("working", "PreToolUse", nativeEvent, ctx);
    } catch {}
    return undefined;
  });

  omp.on("tool_result", (nativeEvent, ctx) => {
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

  return { deliveryChains, send, getCurrent: () => current };
}

const api = {
  DEFAULT_EVENT_BINDINGS,
  OMP_AGENT_ID,
  OMP_HOOK_SOURCE,
  attach,
  buildPayload,
  isInteractiveMode,
  parseMode,
  pickSourcePid,
  readSessionTitle,
  shouldReport,
};

module.exports = api;
module.exports.default = api;
