"use strict";

// Shared state-only hook adapter factory for the Qoder / QoderWork / QwenWork
// family. Each entry script keeps its own direct PID resolver creation call
// (preserving test/hook-adapter-offline-contract.test.js's static consumer
// guard) and injects the resolver plus per-agent config into this factory.

const { postStateToRunningServer, readHostPrefix, applyWslSourceFields } = require("./server-config");
const { readStdinJson, applyOrcaPaneKey, applyLocalProcessFields } = require("./shared-process");
const { createToolMatchHelpers } = require("./tool-match");

const NO_DECISION_OUTPUT = "{}";
const SESSION_TITLE_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u200E-\u200F\u202A-\u202E\u2066-\u2069]+/g;
const SESSION_TITLE_MAX = 80;

const {
  normalizeToolUseId,
  normalizeToolMatchValue,
  buildToolInputFingerprint,
} = createToolMatchHelpers({ truncationSuffix: "..." });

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
  return (payload && typeof payload.hook_event_name === "string" && payload.hook_event_name)
    || (typeof argvEvent === "string" ? argvEvent : "")
    || "";
}

function normalizeSessionTitle(value) {
  if (typeof value !== "string") return null;
  const collapsed = value
    .replace(SESSION_TITLE_CONTROL_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!collapsed) return null;
  const characters = Array.from(collapsed);
  return characters.length > SESSION_TITLE_MAX
    ? `${characters.slice(0, SESSION_TITLE_MAX - 1).join("")}\u2026`
    : collapsed;
}

function resolveQoderSessionTitle(_hookName, payload) {
  return normalizeSessionTitle(payload && payload.session_title)
    || normalizeSessionTitle(payload && payload.sessionTitle)
    || normalizeSessionTitle(payload && payload.session_name)
    || normalizeSessionTitle(payload && payload.sessionName);
}

// Session title for QoderWork / QwenWork: only set from high-quality sources.
// Priority: session_title → prompt first line → parent_business_info.name.
function resolveWorkSessionTitle(hookName, payload) {
  const rawTitle = payload && typeof payload.session_title === "string" ? payload.session_title.trim() : "";
  if (rawTitle) return rawTitle;
  if (hookName === "UserPromptSubmit" && payload && typeof payload.prompt === "string") {
    for (const line of payload.prompt.split(/\r?\n/)) {
      const candidate = line.trim();
      if (candidate) {
        return candidate.length > 60 ? `${candidate.slice(0, 59)}\u2026` : candidate;
      }
    }
  } else if (payload && payload.parent_business_info && typeof payload.parent_business_info.name === "string") {
    const bizName = payload.parent_business_info.name.trim();
    if (bizName) {
      return bizName.length > 60 ? `${bizName.slice(0, 59)}\u2026` : bizName;
    }
  }
  return null;
}

function maybeAddToolMetadata(body, payload) {
  const toolName = typeof payload.tool_name === "string" && payload.tool_name ? payload.tool_name : null;
  const toolUseId = normalizeToolUseId(payload.tool_use_id ?? payload.toolUseId ?? payload.toolUseID);
  const toolInput = payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : null;
  const toolInputFingerprint = buildToolInputFingerprint(toolInput);
  if (toolName) body.tool_name = toolName;
  if (toolUseId) body.tool_use_id = toolUseId;
  if (toolInputFingerprint) body.tool_input_fingerprint = toolInputFingerprint;
}

/**
 * Create a Qoder-family state-only hook adapter.
 *
 * @param {object} config
 * @param {string} config.agentId - Agent ID and session namespace prefix
 * @param {string} [config.namespace] - PID cache namespace (defaults to agentId)
 * @param {object} config.hookMap - Event name → { state, event } mapping
 * @param {Function} config.defaultResolve - Injected PID resolver from the entry script
 * @param {Set<string>|null} [config.pidResolutionSkipEvents] - Events that skip PID resolution
 * @param {(hookName: string, payload: object) => string|null} [config.resolveSessionTitle]
 * @param {(context: object, env: object) => void} [config.onMainResult]
 * @param {(context: object, env: object) => void} [config.onMainError]
 */
function createQoderFamilyHook(config) {
  const {
    agentId,
    namespace = agentId,
    hookMap,
    defaultResolve,
    pidResolutionSkipEvents = null,
    resolveSessionTitle = resolveQoderSessionTitle,
    onMainResult = null,
    onMainError = null,
  } = config;
  const prefix = `${agentId}:`;

  function normalizeSessionId(value) {
    const raw = value != null && value !== "" ? String(value) : "default";
    return raw.startsWith(prefix) ? raw : `${prefix}${raw}`;
  }

  function shouldResolvePid(hookName, env = process.env) {
    return !!hookMap[hookName]
      && !(pidResolutionSkipEvents && pidResolutionSkipEvents.has(hookName))
      && !env.CLAWD_REMOTE;
  }

  function pidCacheContext(hookName, payload) {
    const raw = payload && payload.session_id != null && payload.session_id !== ""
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

    const sessionTitle = resolveSessionTitle(hookName, payload);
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
        ? (deps.resolvePid ? deps.resolvePid(pidCacheContext(hookName, payload)) : undefined)
        : undefined,
    });

    if (!body) {
      return Promise.resolve({ hookName, stdout: NO_DECISION_OUTPUT, body: null, posted: false, port: null });
    }

    const postState = deps.postState || postStateToRunningServer;
    return new Promise((resolvePost) => {
      postState(JSON.stringify(body), { timeoutMs: 100 }, (posted, port) => {
        resolvePost({ hookName, stdout: NO_DECISION_OUTPUT, body, posted: !!posted, port: port || null });
      });
    });
  }

  async function main(argvEvent = process.argv[2], deps = {}) {
    const env = deps.env || process.env;
    try {
      const payload = deps.payload !== undefined
        ? deps.payload
        : await (deps.readStdinJson || readStdinJson)();
      const result = await sendHookEvent(payload || {}, argvEvent, {
        env,
        postState: deps.postState || postStateToRunningServer,
        readHostPrefix: deps.readHostPrefix || readHostPrefix,
        resolvePid: deps.resolvePid || defaultResolve,
      });
      if (onMainResult) {
        onMainResult({ argvEvent, payload, result }, env);
      }
      process.stdout.write(`${result.stdout}\n`);
    } catch (err) {
      if (onMainError) {
        onMainError({ argvEvent, error: err }, env);
      }
      process.stdout.write(`${NO_DECISION_OUTPUT}\n`);
    }
  }

  return {
    HOOK_MAP: hookMap,
    NO_DECISION_OUTPUT,
    buildStateBody,
    sendHookEvent,
    normalizeSessionId,
    normalizeToolMatchValue,
    buildToolInputFingerprint,
    resolveHookName,
    shouldResolvePid,
    main,
  };
}

module.exports = {
  NO_DECISION_OUTPUT,
  TOOL_METADATA_EVENTS,
  EVENT_TO_LIFECYCLE,
  resolveHookName,
  normalizeSessionTitle,
  resolveQoderSessionTitle,
  resolveWorkSessionTitle,
  normalizeToolMatchValue,
  buildToolInputFingerprint,
  createQoderFamilyHook,
};
