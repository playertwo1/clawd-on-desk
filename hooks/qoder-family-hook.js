"use strict";
// Shared state-only hook runtime for Qoder-family integrations
// (Qoder, QoderWork, QwenWork).
//
// Each agent entrypoint supplies its own HOOK_MAP, process resolver,
// session-title extractor, and optional lifecycle callbacks while sharing
// payload fingerprinting, PID cache context, state body assembly, HTTP
// posting, and CLI entry handling here.

const crypto = require("crypto");
const { postStateToRunningServer, readHostPrefix, applyWslSourceFields } = require("./server-config");
const { readStdinJson, applyOrcaPaneKey } = require("./shared-process");

const NO_DECISION_OUTPUT = "{}";
const TOOL_MATCH_STRING_MAX = 240;
const TOOL_MATCH_ARRAY_MAX = 16;
const TOOL_MATCH_OBJECT_KEYS_MAX = 32;
const TOOL_MATCH_DEPTH_MAX = 6;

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

function normalizeToolUseId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function normalizeToolMatchValue(value, depth = 0) {
  if (depth > TOOL_MATCH_DEPTH_MAX) return null;
  if (Array.isArray(value)) {
    return value
      .slice(0, TOOL_MATCH_ARRAY_MAX)
      .map((entry) => normalizeToolMatchValue(entry, depth + 1));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort().slice(0, TOOL_MATCH_OBJECT_KEYS_MAX)) {
      out[key] = normalizeToolMatchValue(value[key], depth + 1);
    }
    return out;
  }
  if (typeof value === "string") {
    return value.length > TOOL_MATCH_STRING_MAX
      ? `${value.slice(0, Math.max(0, TOOL_MATCH_STRING_MAX - 3))}...`
      : value;
  }
  return value;
}

function buildToolInputFingerprint(toolInput) {
  if (!toolInput || typeof toolInput !== "object") return null;
  const normalized = normalizeToolMatchValue(toolInput);
  return crypto
    .createHash("sha1")
    .update(JSON.stringify(normalized))
    .digest("hex");
}

function resolveHookName(payload, argvEvent) {
  return (payload && typeof payload.hook_event_name === "string" && payload.hook_event_name)
    || (typeof argvEvent === "string" ? argvEvent : "")
    || "";
}

function applyLocalProcessFields(body, pidMeta) {
  // Before the pidMeta gate: the pane key comes from the environment, so it has
  // to survive the events where shouldResolvePid skips the process snapshot.
  applyOrcaPaneKey(body);
  if (!pidMeta || typeof pidMeta !== "object") return;
  if (Number.isFinite(pidMeta.stablePid) && pidMeta.stablePid > 0) body.source_pid = Math.floor(pidMeta.stablePid);
  if (pidMeta.detectedEditor) body.editor = pidMeta.detectedEditor;
  if (Number.isFinite(pidMeta.agentPid) && pidMeta.agentPid > 0) body.agent_pid = Math.floor(pidMeta.agentPid);
  if (Array.isArray(pidMeta.pidChain) && pidMeta.pidChain.length) body.pid_chain = pidMeta.pidChain;
  if (pidMeta.tmuxSocket) body.tmux_socket = pidMeta.tmuxSocket;
  if (pidMeta.tmuxClient) body.tmux_client = pidMeta.tmuxClient;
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

// Session title extraction shared by QoderWork and QwenWork: only set from
// high-quality sources (never cwd fallback, which the server resolves from
// path.basename(session.cwd) when no title is stored).
// Priority: session_title -> prompt first line -> parent_business_info.name.
function extractWorkSessionTitle(hookName, payload) {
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

function createQoderFamilyHook({
  agentId,
  namespace = agentId,
  sessionPrefix,
  hookMap,
  pidResolutionSkipEvents = null,
  defaultResolve,
  extractSessionTitle,
  onAfterSend,
  onError,
}) {
  const prefix = sessionPrefix.endsWith(":") ? sessionPrefix : `${sessionPrefix}:`;
  const skipEvents = pidResolutionSkipEvents && typeof pidResolutionSkipEvents.has === "function"
    ? pidResolutionSkipEvents
    : null;

  // Raw hook session IDs are namespaced as `<prefix><raw>`. The
  // `local|agent|session` shape is for session-alias keys (src/session-alias.js),
  // NOT raw hook IDs.
  function normalizeSessionId(value) {
    const raw = value != null && value !== "" ? String(value) : "default";
    return raw.startsWith(prefix) ? raw : `${prefix}${raw}`;
  }

  function shouldResolvePid(hookName, env = process.env) {
    return !!hookMap[hookName]
      && !(skipEvents && skipEvents.has(hookName))
      && !env.CLAWD_REMOTE;
  }

  // cacheable keys off the RAW session id — normalizeSessionId prefixes, so its
  // `<prefix>default` fallback would defeat the #583 same-key guard — and
  // rejects a literal "default" id for the same reason.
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

    const sessionTitle = typeof extractSessionTitle === "function"
      ? extractSessionTitle(hookName, payload)
      : null;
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
    normalizeToolUseId,
    normalizeToolMatchValue,
    buildToolInputFingerprint,
    resolveHookName,
    shouldResolvePid,
    applyLocalProcessFields,
    pidCacheContext,
    maybeAddToolMetadata,
    buildStateBody,
    sendHookEvent,
    main,
  };
}

module.exports = {
  NO_DECISION_OUTPUT,
  normalizeToolUseId,
  normalizeToolMatchValue,
  buildToolInputFingerprint,
  resolveHookName,
  applyLocalProcessFields,
  maybeAddToolMetadata,
  extractWorkSessionTitle,
  createQoderFamilyHook,
};
