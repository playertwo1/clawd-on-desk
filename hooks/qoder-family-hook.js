"use strict";

// hooks/qoder-family-hook.js — Shared state-only hook runtime factory for the
// Qoder, QoderWork, and QwenWork adapters.
// Zero third-party dependencies — Node built-ins + sibling hooks/ modules only.

const {
  postStateToRunningServer,
  readHostPrefix,
  applyWslSourceFields,
} = require("./server-config");
const { readStdinJson, applyOrcaPaneKey, applyLocalProcessFields } = require("./shared-process");
const {
  normalizeToolUseId,
  normalizeToolMatchValue,
  buildToolInputFingerprint,
} = require("./tool-match");

const NO_DECISION_OUTPUT = "{}";

const TOOL_METADATA_EVENTS = new Set([
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "PermissionDenied",
]);

// #634: lifecycle for the shared resolver's cross-process pid cache. Stop is
// deliberately NOT "end" (turn completion); SessionEnd IS a true session end
// and drops the cache.
const EVENT_TO_LIFECYCLE = {
  SessionStart: "start",
  UserPromptSubmit: "prompt",
  SessionEnd: "end",
};

function resolveHookName(payload, argvEvent) {
  return (
    (payload && typeof payload.hook_event_name === "string" && payload.hook_event_name) ||
    (typeof argvEvent === "string" ? argvEvent : "") ||
    ""
  );
}

function maybeAddToolMetadata(body, payload) {
  const toolName =
    typeof payload.tool_name === "string" && payload.tool_name ? payload.tool_name : null;
  const toolUseId = normalizeToolUseId(
    payload.tool_use_id ?? payload.toolUseId ?? payload.toolUseID
  );
  const toolInput =
    payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : null;
  const toolInputFingerprint = buildToolInputFingerprint(toolInput);
  if (toolName) body.tool_name = toolName;
  if (toolUseId) body.tool_use_id = toolUseId;
  if (toolInputFingerprint) body.tool_input_fingerprint = toolInputFingerprint;
}

function createQoderFamilyHook(config) {
  const {
    agentId,
    namespace = agentId,
    sessionPrefix = `${agentId}:`,
    hookMap,
    pidResolutionSkipEvents = null,
    defaultResolve,
    extractSessionTitle,
    onAfterSend = null,
    onError = null,
  } = config;

  function normalizeSessionId(value) {
    const raw = value != null && value !== "" ? String(value) : "default";
    return raw.startsWith(sessionPrefix) ? raw : `${sessionPrefix}${raw}`;
  }

  function shouldResolvePid(hookName, env = process.env) {
    return (
      !!hookMap[hookName] &&
      !(pidResolutionSkipEvents && pidResolutionSkipEvents.has(hookName)) &&
      !env.CLAWD_REMOTE
    );
  }

  function pidCacheContext(hookName, payload) {
    const raw =
      payload && payload.session_id != null && payload.session_id !== ""
        ? String(payload.session_id)
        : "";
    const cwd = payload && typeof payload.cwd === "string" ? payload.cwd : "";
    return {
      namespace,
      sessionId: normalizeSessionId(payload && payload.session_id),
      cacheCwd: cwd,
      lifecycle: EVENT_TO_LIFECYCLE[hookName] || "event",
      cacheable: !!raw && raw !== "default" && !!cwd,
    };
  }

  function buildStateBody(hookName, payload, options = {}) {
    const mapped = hookMap[hookName];
    if (!mapped) return null;

    const body = {
      state: mapped.state,
      session_id: normalizeSessionId(payload && payload.session_id),
      event: mapped.event,
      agent_id: agentId,
    };
    if (hookName === "PermissionRequest" || hookName === "PermissionDenied") {
      body.recap_boundary = "permission";
    }

    if (payload && typeof payload.cwd === "string" && payload.cwd) body.cwd = payload.cwd;
    if (payload && typeof payload.model === "string" && payload.model) body.model = payload.model;
    if (payload && typeof payload.permission_mode === "string" && payload.permission_mode) {
      body.permission_mode = payload.permission_mode;
    }
    if (payload && typeof payload.transcript_path === "string" && payload.transcript_path) {
      body.transcript_path = payload.transcript_path;
    }

    const sessionTitle =
      typeof extractSessionTitle === "function" ? extractSessionTitle(hookName, payload) : null;
    if (sessionTitle) body.session_title = sessionTitle;

    if (payload && TOOL_METADATA_EVENTS.has(hookName)) {
      maybeAddToolMetadata(body, payload);
    }

    if (options.remote) {
      body.host = options.host || readHostPrefix();
      applyWslSourceFields(body, { remote: true });
      applyOrcaPaneKey(body, options.env);
    } else {
      applyWslSourceFields(body);
      applyLocalProcessFields(body, options.pidMeta);
    }

    return body;
  }

  function sendHookEvent(payload, argvEvent, deps = {}) {
    const env = deps.env || process.env;
    const hookName = resolveHookName(payload, argvEvent);
    const remote = !!env.CLAWD_REMOTE;
    const body = buildStateBody(hookName, payload, {
      remote,
      host: remote && deps.readHostPrefix ? deps.readHostPrefix() : undefined,
      pidMeta: shouldResolvePid(hookName, env)
        ? deps.resolvePid
          ? deps.resolvePid(pidCacheContext(hookName, payload))
          : undefined
        : undefined,
    });

    if (!body) {
      return Promise.resolve({
        hookName,
        stdout: NO_DECISION_OUTPUT,
        body: null,
        posted: false,
        port: null,
      });
    }

    const postState = deps.postState || postStateToRunningServer;
    return new Promise((resolvePost) => {
      postState(JSON.stringify(body), { timeoutMs: 100 }, (posted, port) => {
        resolvePost({
          hookName,
          stdout: NO_DECISION_OUTPUT,
          body,
          posted: !!posted,
          port: port || null,
        });
      });
    });
  }

  async function main(argvEvent = process.argv[2], deps = {}) {
    const env = deps.env || process.env;
    try {
      const payload =
        deps.payload !== undefined ? deps.payload : await (deps.readStdinJson || readStdinJson)();

      const result = await sendHookEvent(payload || {}, argvEvent, {
        env,
        postState: deps.postState || postStateToRunningServer,
        readHostPrefix: deps.readHostPrefix || readHostPrefix,
        resolvePid: deps.resolvePid || defaultResolve,
      });
      if (typeof onAfterSend === "function") {
        onAfterSend({ argvEvent, payload, result, env });
      }
      process.stdout.write(`${result.stdout}\n`);
    } catch (err) {
      if (typeof onError === "function") {
        onError({ argvEvent, error: err, env });
      }
      process.stdout.write(`${NO_DECISION_OUTPUT}\n`);
    }
  }

  return {
    NO_DECISION_OUTPUT,
    normalizeSessionId,
    normalizeToolMatchValue,
    buildToolInputFingerprint,
    resolveHookName,
    shouldResolvePid,
    pidCacheContext,
    maybeAddToolMetadata,
    buildStateBody,
    sendHookEvent,
    main,
  };
}

module.exports = {
  NO_DECISION_OUTPUT,
  TOOL_METADATA_EVENTS,
  EVENT_TO_LIFECYCLE,
  normalizeToolUseId,
  normalizeToolMatchValue,
  buildToolInputFingerprint,
  resolveHookName,
  maybeAddToolMetadata,
  createQoderFamilyHook,
};
