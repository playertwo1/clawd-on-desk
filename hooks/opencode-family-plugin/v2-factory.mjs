// OpenCode V2 plugin factory extracted from core.mjs.
import { join } from "path";
import {
  CLAWD_SERVER_HEADER,
  CLAWD_SERVER_ID,
  createDebugLogger,
  createRegistryModelLimitResolver,
  createStatePostTransport,
  STATE_PATH,
} from "./runtime-transport.mjs";
import { createSessionIdHelpers } from "./session-ids.mjs";

const V2_PERMISSION_BLOCKING_TIMEOUT_MS = 590 * 1000;
// /permission bodies carry raw tool resources (shell commands, file paths).
// Same fail-closed budget as the zcode hook: over budget → skip the POST and
// leave the effect untouched so the native prompt takes over.
const V2_PERMISSION_MAX_BODY_BYTES = 512 * 1024;
const V2_STATE_POST_MAX_PENDING = 32;
const V2_ALWAYS_ALLOW_MAX_ENTRIES = 128;
// Upper bound on awaiting a host hook registration's dispose(). Upstream
// opencode v2.0.15 register/dispose are Effect.runPromise calls expected to
// settle immediately; 2s is generous for a slow service while still bounding
// plugin unload. A timeout only logs — the local teardown already happened.
const V2_REGISTRATION_DISPOSE_TIMEOUT_MS = 2000;

/**
 * Create the opencode v2 plugin definition for a specific agent.
 *
 * Identity params MUST stay aligned with agents/opencode-family.js and the v1
 * entry (drift-lock tests). `markerPluginDirName` is the directory name of the
 * owner record's activeSourceMarker — the v2 entry shares the v1 generation and
 * its owner.json, whose marker still points at the v1 entry directory.
 *
 * @param {object} config
 * @param {string} config.agentId             e.g. "opencode"
 * @param {string} config.hookSource          e.g. "opencode-plugin-v2"
 * @param {string} config.logFileName         e.g. "opencode-plugin-v2.log"
 * @param {string} config.sessionIdPrefix     e.g. "opencode:"
 * @param {string} config.pluginId            stable v2 loader id, e.g. "clawd-on-desk-opencode"
 * @param {string} config.markerPluginDirName e.g. "opencode-plugin"
 * @returns {object} `{ id, setup }` — the definition form v2's loader requires
 */
export function createOpencodeFamilyPluginV2Impl(config, deps) {
  const {
    clawdDir: CLAWD_DIR,
    runtimeConfigPath: RUNTIME_CONFIG_PATH,
    coreMetaUrl: CORE_META_URL,
    extractContextUsageUsed,
    evaluateManagedLayoutGate,
    readRuntimePort,
    readPermissionRuntimePort,
  } = deps;
  const { agentId, hookSource, logFileName, sessionIdPrefix, pluginId, markerPluginDirName } =
    config || {};
  for (const [key, value] of Object.entries({
    agentId,
    hookSource,
    logFileName,
    sessionIdPrefix,
    pluginId,
    markerPluginDirName,
  })) {
    if (typeof value !== "string" || !value) {
      throw new Error(`createOpencodeFamilyPluginV2: ${key} is required`);
    }
  }

  const AGENT_ID = agentId;
  const HOOK_SOURCE = hookSource;
  const DEBUG_LOG_PATH = join(CLAWD_DIR, logFileName);
  const { DEFAULT_SESSION_ID, normalizeSessionId } = createSessionIdHelpers(sessionIdPrefix);

  // Per-definition runtime state. The v2 service loads this module once; a host
  // reload() re-runs setup, so every map here must stay consistent with the
  // single-subscription invariant enforced below.
  let _cachedPort = null;
  const _lastStatePerSession = new Map();
  const _statePostQueueBySession = new Map();
  const _sessionTitleById = new Map();
  const _sessionCwdById = new Map();
  // "Always allow" decisions: key `${sessionId}\u0000${action}`. Insertion-
  // ordered; the oldest entry is evicted at the cap.
  const _alwaysAllowedBySessionAction = new Map();
  const _blockingPermissionsBySession = new Map();

  function abortV2BlockingPermissions(sessionId) {
    const pending = _blockingPermissionsBySession.get(sessionId);
    if (!pending) return;
    _blockingPermissionsBySession.delete(sessionId);
    for (const item of pending) {
      item.snapshot.cancelled = true;
      item.controller.abort();
    }
  }
  let _reqCounter = 0;
  let _permissionReqCounter = 0;

  // Child-session classification (parent map) and per-session model, both
  // seeded from session.created / session.step.started and — for sessions
  // that predate this plugin load — from a bounded identity hydration.
  const _sessionParentById = new Map();
  const _sessionModelById = new Map();
  // Tool lifecycle identity dedup: recap counts tool calls from these POSTs,
  // parallel tools repeat the same working state, and every module copy
  // observes the same events — each (call, phase) is delivered exactly once.
  const _toolEventSeen = new Set();
  const TOOL_EVENT_SEEN_LIMIT = 512;
  // Model -> context limit lookups (ctx.model registry), cached per model.
  const _modelLimitCache = new Map();
  // Identity hydration is best-effort, bounded, and never retried after a
  // failure so one unreachable session cannot stall or hammer the service.
  const _hydrationState = new Map();
  const HYDRATION_TIMEOUT_MS = 3000;
  // Token per in-flight hydration attempt. A live session.created (or a
  // reload/dispose) deletes the token, so a late ctx.session.get result can
  // never overwrite identity that already arrived on the event stream.
  const _hydrationAttemptBySession = new Map();
  // Per-session identity gate queue: mapped lifecycle/tool events staged while
  // a recovered session's parent classification is unknown or still draining.
  // The queue exists for the whole gate lifetime (even while empty), so any
  // event arrives through the same ordered door until the gate closes.
  const _pendingIdentityBySession = new Map();
  // sessionId -> the queue array currently being drained (single-drain guard).
  const _identityDrainingBySession = new Map();
  const V2_IDENTITY_PENDING_MAX = 64;
  // Bumped on reload/dispose so an in-flight gate drain stops immediately.
  let _identityRecoveryGeneration = 0;
  let _ctx = null;

  const { debugLog, resetDebugLog, flushDebugLog } = createDebugLogger(DEBUG_LOG_PATH, CLAWD_DIR);

  // Stable per-(call, phase) identity for tool lifecycle dedup. Null when the
  // host event carries no call id — such events fall back to permissive
  // sending rather than risking a dropped tool report.
  function toolEventIdentity(data, phase) {
    return data && typeof data.id === "string" && data.id ? `${data.id}\0${phase}` : null;
  }

  // Translate a v2 event (type + data) into a Clawd (state, eventName) pair,
  // or null when Clawd should ignore it. Pure so tests can lock the mapping
  // against the evidence table in docs/investigations/opencode-v2-e1-evidence.md.
  function translateV2Event(type, data) {
    if (typeof type !== "string") return null;
    switch (type) {
      case "session.created":
        return { state: "idle", event: "SessionStart" };

      case "session.status": {
        // Defensive: documented v2 vocabulary (session.idle is deprecated in
        // favor of status.type). Shape not yet observed on a real stream; any
        // mismatch falls through to null and is ignored.
        const statusType = data && data.status && data.status.type;
        if (statusType === "idle") return { state: "attention", event: "Stop" };
        if (statusType === "busy") return { state: "thinking", event: "UserPromptSubmit" };
        return null;
      }

      case "session.step.started":
      case "session.reasoning.started":
      case "session.text.started":
        return { state: "thinking", event: "UserPromptSubmit" };

      case "session.tool.called":
        return {
          state: "working",
          event: "PreToolUse",
          identity: toolEventIdentity(data, "running"),
        };

      case "session.tool.success":
        return {
          state: "working",
          event: "PostToolUse",
          identity: toolEventIdentity(data, "completed"),
        };

      // v2.0.15's contract names this `session.tool.failed`; accept the older
      // `session.tool.error` spelling too so either host shape maps.
      case "session.tool.failed":
      case "session.tool.error":
        return {
          state: "error",
          event: "PostToolUseFailure",
          identity: toolEventIdentity(data, "error"),
        };

      case "session.step.ended":
        // Per-step teardown only ends the turn when the model stopped on its
        // own; "tool-calls" steps continue into the next step.
        return data && data.finish === "stop" ? { state: "attention", event: "Stop" } : null;

      case "session.execution.succeeded":
        return { state: "attention", event: "Stop" };

      // Interruption ends the turn WITHOUT completing it: StopFailure is the
      // vocabulary's cancellation terminal (deriveSessionBadge maps it to the
      // "interrupted" badge and it is not a done event), so a cancelled turn
      // never increments completed turns while active state still clears.
      case "session.execution.interrupted":
        return { state: "error", event: "StopFailure" };

      case "session.execution.failed":
      case "session.error":
        return { state: "error", event: "StopFailure" };

      case "session.deleted":
        return { state: "sleeping", event: "SessionEnd" };

      default:
        return null;
    }
  }

  function snapshotV2Post(body, logTag) {
    const outbound = { ...(body || {}) };
    // The plugin runs inside the shared background service (ppid=1 on macOS):
    // the process tree belongs to the service, not to the user's terminal, so
    // source_pid / pid_chain / editor / tmux / orca are omitted rather than
    // reporting values that would focus the wrong window. agent_pid stays —
    // it truthfully identifies the opencode service process.
    outbound.agent_pid = process.pid;
    return {
      body: outbound,
      payload: JSON.stringify(outbound),
      logTag,
      reqId: ++_reqCounter,
    };
  }

  const {
    getPortCandidates,
    getPermissionPortCandidates,
    deliverPost: deliverV2PostRaw,
    postStateToClawd: postStateToClawdV2,
  } = createStatePostTransport({
    runtimeConfigPath: RUNTIME_CONFIG_PATH,
    getCachedPort: () => _cachedPort,
    setCachedPort: (port) => {
      _cachedPort = port;
    },
    debugLog,
    normalizeSessionId,
    defaultSessionId: DEFAULT_SESSION_ID,
    createSnapshot: (body) => {
      const metadata = !!(body && body.metadata_only === true);
      return snapshotV2Post(body, `STATE ${body.event}→${body.state}${metadata ? " meta" : ""}`);
    },
    maxPending: V2_STATE_POST_MAX_PENDING,
    checkMetadataAccepted: false,
    pruneStaleContext: false,
    settleWithBoolean: false,
    mergeMetadataInPlace: true,
    evictMetadataFirst: false,
    statePostQueueBySession: _statePostQueueBySession,
    statePostTailBySession: null,
    logStartAndElapsed: false,
  });

  async function deliverV2StatePost(snapshot) {
    const result = await deliverV2PostRaw(STATE_PATH, snapshot);
    return result.recognized;
  }

  const V2_TOOL_LIFECYCLE_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);

  function sendStateV2(state, eventName, sessionId, cwd, identity = null) {
    if (!state || !eventName) return undefined;
    const clawdSessionId = normalizeSessionId(sessionId) || DEFAULT_SESSION_ID;
    const body = {
      state,
      session_id: clawdSessionId,
      event: eventName,
      agent_id: AGENT_ID,
      hook_source: HOOK_SOURCE,
    };
    const title = _sessionTitleById.get(clawdSessionId);
    if (title) body.session_title = title;
    if (cwd) body.cwd = cwd;
    // v1 parity: child sessions stay out of the HUD and their completion is a
    // SessionEnd, not a root Stop.
    if (_sessionParentById.has(clawdSessionId)) body.headless = true;

    const lastState = _lastStatePerSession.get(clawdSessionId) || null;
    if (V2_TOOL_LIFECYCLE_EVENTS.has(eventName)) {
      // Tool lifecycle events bypass the same-state dedup (parallel tools
      // repeat "working") but deliver once per (call, phase) identity — the
      // recap tool-call counter reads these POSTs.
      if (identity) {
        const key = `${clawdSessionId}\0${identity}`;
        if (_toolEventSeen.has(key)) return undefined;
        _toolEventSeen.add(key);
        if (_toolEventSeen.size > TOOL_EVENT_SEEN_LIMIT) {
          const oldest = _toolEventSeen.values().next().value;
          if (oldest) _toolEventSeen.delete(oldest);
        }
      }
    } else if (body.state === lastState) {
      return undefined;
    }
    debugLog(
      `SEND ${lastState || "null"} → ${body.state} event=${body.event} session=${clawdSessionId}`
    );
    _lastStatePerSession.set(clawdSessionId, body.state);
    return postStateToClawdV2(body);
  }

  function sendMetadataV2(sessionId, fields) {
    const clawdSessionId = normalizeSessionId(sessionId);
    if (!clawdSessionId) return;
    const body = {
      state: "idle",
      session_id: clawdSessionId,
      event: "SessionUpdate",
      agent_id: AGENT_ID,
      hook_source: HOOK_SOURCE,
      metadata_only: true,
      ...fields,
    };
    postStateToClawdV2(body);
  }

  function captureV2Title(sessionId, title) {
    const normalized = normalizeSessionId(sessionId);
    if (!normalized || typeof title !== "string" || !title.trim()) return null;
    const prev = _sessionTitleById.get(normalized);
    if (prev === title) return null;
    _sessionTitleById.set(normalized, title);
    debugLog(`SESSION_TITLE session=${normalized} changed=true len=${title.length}`);
    return normalized;
  }

  // Recovered-session identity gate. The first event a session emits after a
  // service restart can be a tool call or a turn end, and the answer to "is
  // this a child session?" only arrives asynchronously from ctx.session.get.
  // Reporting it immediately as a root lifecycle is the bug: a child's Stop
  // would notify completion and its tool calls would enter recap. The gate
  // therefore owns the session's mapped lifecycle/tool events from the moment
  // hydration starts until its queue (including events appended while draining)
  // is fully delivered:
  //   - while hydration is pending, events accumulate in the gate queue;
  //   - once identity settles (success, failure, timeout, live session.created)
  //     the queue drains one event at a time, awaiting each delivery, so a late
  //     terminal cannot coalesce an event that has not been dispatched yet;
  //   - events arriving mid-drain append to the same queue and keep arrival
  //     order; only an empty queue (and a settled lookup) closes the gate.
  // Metadata (title, context usage) never depends on the parent map and keeps
  // flowing immediately. The gate is per session (one hung lookup cannot hold
  // another session back), hard-capped, and fail-open: a failed, timed-out or
  // unavailable lookup drains the staged events as root instead of wedging.
  function dispatchV2MappedEvent(sessionId, mapped, cwd) {
    const child = _sessionParentById.has(sessionId);
    // v1 parity: a child session's turn end is a SessionEnd, never a root Stop,
    // and its reports stay headless (sendStateV2 reads the parent map).
    if (child && mapped.event === "Stop") {
      return sendStateV2("sleeping", "SessionEnd", sessionId, cwd);
    }
    return sendStateV2(mapped.state, mapped.event, sessionId, cwd, mapped.identity);
  }

  function invalidateV2Hydration(sessionId) {
    // Deleting the token makes any in-flight continuation observe a mismatch
    // and bail before touching identity maps or draining its queue.
    _hydrationAttemptBySession.delete(sessionId);
  }

  function dropV2IdentityRecovery() {
    // Reload/dispose must be atomic: invalidate in-flight lookups, stop any
    // drain (the generation guard does that), discard the queues, and reset
    // every pending hydration state — including sessions whose lookup started
    // from an ignored/metadata-only event and never staged anything. done /
    // known / failed are kept, so identity already learned survives.
    _identityRecoveryGeneration += 1;
    for (const [sessionId, state] of _hydrationState) {
      if (state === "pending") _hydrationState.delete(sessionId);
    }
    _hydrationAttemptBySession.clear();
    _pendingIdentityBySession.clear();
    _identityDrainingBySession.clear();
  }

  // Serial per-session drain: dispatch one staged event, await its delivery,
  // then take the next (including events appended while waiting). A terminal
  // is therefore never dispatched ahead of an earlier staged event, so
  // postStateToClawdV2's terminal coalescing cannot swallow it.
  async function drainIdentityGate(sessionId) {
    const queue = _pendingIdentityBySession.get(sessionId);
    if (!queue || _identityDrainingBySession.has(sessionId)) return;
    _identityDrainingBySession.set(sessionId, queue);
    const generation = _identityRecoveryGeneration;
    try {
      while (true) {
        if (generation !== _identityRecoveryGeneration) return;
        const record = queue.shift();
        if (!record) break;
        try {
          const cwd = record.envelopeCwd || _sessionCwdById.get(sessionId) || null;
          const completion = dispatchV2MappedEvent(sessionId, record.mapped, cwd);
          if (completion && typeof completion.then === "function") await completion;
        } catch (err) {
          debugLog(`IDENTITY-GATE replay failed session=${sessionId}: ${err && err.message}`);
        }
      }
    } finally {
      if (_identityDrainingBySession.get(sessionId) === queue) {
        _identityDrainingBySession.delete(sessionId);
      }
      // Close the gate only when this drain is still current, its queue is
      // empty and the lookup is no longer pending; otherwise leave it open so
      // appended events keep arriving through the same ordered door.
      if (
        generation === _identityRecoveryGeneration &&
        _pendingIdentityBySession.get(sessionId) === queue &&
        queue.length === 0 &&
        _hydrationState.get(sessionId) !== "pending"
      ) {
        _pendingIdentityBySession.delete(sessionId);
      }
    }
  }

  // Append a mapped lifecycle/tool event to an open gate. The caller only
  // reaches here while the gate exists; the cap is a hard backstop with an
  // explicit drop-oldest overflow so the queue can never grow without bound.
  function enqueueIdentityGateEvent(queue, sessionId, mapped, envelopeCwd) {
    if (queue.length >= V2_IDENTITY_PENDING_MAX) {
      const dropped = queue.shift();
      debugLog(
        `IDENTITY-GATE overflow=dropped-old session=${sessionId} drop=${dropped.mapped.event}`
      );
    }
    queue.push({ mapped, envelopeCwd });
  }

  function handleV2Event(envelope) {
    if (!envelope || typeof envelope.type !== "string") return;
    const type = envelope.type;
    const data = envelope.data && typeof envelope.data === "object" ? envelope.data : {};
    const rawSessionId =
      typeof data.sessionID === "string" && data.sessionID
        ? data.sessionID
        : envelope.durable && typeof envelope.durable.aggregateID === "string"
          ? envelope.durable.aggregateID
          : "";
    const sessionId = normalizeSessionId(rawSessionId) || null;
    if (
      sessionId &&
      [
        "session.execution.interrupted",
        "session.execution.failed",
        "session.execution.succeeded",
        "session.deleted",
      ].includes(type)
    ) {
      abortV2BlockingPermissions(sessionId);
    }

    // Per-event cwd from the envelope location (authoritative for v2 —
    // ctx.location is the service-level directory, never a session cwd).
    const envelopeCwd =
      envelope.location &&
      typeof envelope.location.directory === "string" &&
      envelope.location.directory.trim()
        ? envelope.location.directory
        : null;
    if (sessionId && envelopeCwd) _sessionCwdById.set(sessionId, envelopeCwd);

    // Session identity side captures — no lifecycle is invented for them.
    if (type === "session.created" && sessionId) {
      const parentID =
        typeof data.parentID === "string" && data.parentID.trim()
          ? normalizeSessionId(data.parentID)
          : null;
      if (parentID) _sessionParentById.set(sessionId, parentID);
      if (data.model && typeof data.model === "object") {
        _sessionModelById.set(sessionId, {
          providerID: typeof data.model.providerID === "string" ? data.model.providerID : null,
          modelID: typeof data.model.id === "string" ? data.model.id : null,
        });
      }
      // A live creation carries the session identity; only sessions that
      // predate this load need the ctx.session.get hydration below. It also
      // supersedes any in-flight recovery lookup: invalidate the token so the
      // late result cannot overwrite this live identity. The event itself is
      // mapped (SessionStart) and enters the same gate in arrival order below;
      // the gate settles and drains once this handler reaches its tail.
      if (_hydrationState.get(sessionId) === "pending") invalidateV2Hydration(sessionId);
      _hydrationState.set(sessionId, "known");
    }

    if (
      type === "session.step.started" &&
      sessionId &&
      data.model &&
      typeof data.model === "object"
    ) {
      _sessionModelById.set(sessionId, {
        providerID: typeof data.model.providerID === "string" ? data.model.providerID : null,
        modelID: typeof data.model.id === "string" ? data.model.id : null,
      });
    }

    if (type === "session.step.ended" && sessionId) {
      // Context usage is the step's own token accounting (context occupancy).
      // session.usage.updated carries the session's cumulative billing totals
      // and must never feed it (it pins any percentage at 100%).
      reportV2ContextUsage(sessionId, data);
    }

    if (sessionId) ensureV2SessionHydration(rawSessionId);

    if (type === "session.renamed") {
      const titled = captureV2Title(sessionId, data.title);
      if (titled) sendMetadataV2(titled, { session_title: data.title });
      return;
    }

    // Defensive capture: if a future minor reintroduces session-info payloads
    // (info.directory / info.title on created/updated), honor them like v1 did.
    const info = data.info && typeof data.info === "object" ? data.info : null;
    if (info && sessionId) {
      if (typeof info.title === "string" && info.title.trim()) {
        const titled = captureV2Title(sessionId, info.title);
        if (titled) sendMetadataV2(titled, { session_title: info.title });
      }
      if (typeof info.directory === "string" && info.directory.trim() && !envelopeCwd) {
        _sessionCwdById.set(sessionId, info.directory);
      }
    }

    const mapped = translateV2Event(type, data);
    if (!mapped) {
      // Log ignored session.* events only — low-frequency and diagnostic; the
      // streaming text/reasoning delta events never reach translateV2Event's
      // mapped path but still hit this branch, so gate the log on frequency.
      if (type.startsWith("session.") && !type.endsWith(".delta")) {
        debugLog(`IGNORE ${type}`);
      }
      return;
    }
    if (!sessionId) {
      debugLog(`DROP ${type} event=${mapped.event} reason=no-session-id`);
      return;
    }
    // While the identity gate is open (lookup pending or drain in progress),
    // every mapped lifecycle/tool event enters the same ordered queue so it is
    // classified with the resolved parent and cannot overtake an earlier event.
    const gateQueue = _pendingIdentityBySession.get(sessionId);
    if (gateQueue) {
      enqueueIdentityGateEvent(gateQueue, sessionId, mapped, envelopeCwd);
      // A settled gate may need a kick (hydration continuation also kicks it);
      // while pending we wait for that continuation.
      if (_hydrationState.get(sessionId) !== "pending") void drainIdentityGate(sessionId);
      return;
    }
    dispatchV2MappedEvent(sessionId, mapped, envelopeCwd || _sessionCwdById.get(sessionId) || null);
  }

  // Context usage is the step's own token accounting (context occupancy).
  // The model limit resolves from the ctx.model registry in the background:
  // the sample ships immediately with what is known and is re-pushed once the
  // limit lands, so nothing blocks the shared event consumption path and a
  // first-observed sample does not keep a missing limit forever.
  const _lastUsedBySession = new Map();

  const { resolveModelLimit: resolveV2ModelLimit } = createRegistryModelLimitResolver({
    listModels: () =>
      _ctx && _ctx.model && typeof _ctx.model.list === "function" ? _ctx.model.list() : null,
    debugLog,
    cache: _modelLimitCache,
  });

  function pushV2ContextUsage(sessionId) {
    const used = _lastUsedBySession.get(sessionId);
    if (used == null) return;
    const model = _sessionModelById.get(sessionId) || null;
    const cachedLimit = model
      ? _modelLimitCache.get(`${model.providerID || ""}\u0000${model.modelID}`)
      : null;
    sendMetadataV2(sessionId, {
      context_usage: { used, limit: cachedLimit == null ? null : cachedLimit, source: "opencode" },
    });
    if (model && cachedLimit == null) {
      void resolveV2ModelLimit(model).then((limit) => {
        if (limit != null) pushV2ContextUsage(sessionId);
      });
    }
  }

  function reportV2ContextUsage(sessionId, data) {
    const used = extractContextUsageUsed(data && data.tokens);
    if (used == null) return;
    _lastUsedBySession.set(sessionId, used);
    pushV2ContextUsage(sessionId);
  }

  // First-seen sessions (for example after a service restart) carry their
  // identity in ctx.session.get, not in any event. Hydrate once per session
  // in the background: bounded, off the shared consumption path, never
  // retried after a failure, and it only fills maps — no lifecycle event is
  // invented for the recovered session. The gate queue is opened here, before
  // the lookup settles, so every event that arrives meanwhile (including
  // ignored/metadata-only events that never stage) is owned by the gate; every
  // terminal outcome (success, failure, timeout, invalidation) settles it.
  function ensureV2SessionHydration(rawSessionId) {
    const sessionId = normalizeSessionId(rawSessionId);
    if (!sessionId || _hydrationState.has(sessionId)) return;
    const sessionApi =
      _ctx && _ctx.session && typeof _ctx.session.get === "function" ? _ctx.session : null;
    if (!sessionApi) {
      _hydrationState.set(sessionId, "failed");
      return;
    }
    _hydrationState.set(sessionId, "pending");
    if (!_pendingIdentityBySession.has(sessionId)) _pendingIdentityBySession.set(sessionId, []);
    const attempt = {};
    _hydrationAttemptBySession.set(sessionId, attempt);
    void (async () => {
      let info;
      try {
        const timeout = new Promise((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error("hydration timeout")),
            HYDRATION_TIMEOUT_MS
          );
          if (timer && typeof timer.unref === "function") timer.unref();
        });
        // The host API speaks raw session ids; only internal maps use the
        // namespaced form.
        info = await Promise.race([sessionApi.get({ sessionID: rawSessionId }), timeout]);
      } catch (err) {
        if (_hydrationAttemptBySession.get(sessionId) !== attempt) return;
        _hydrationAttemptBySession.delete(sessionId);
        _hydrationState.set(sessionId, "failed");
        debugLog(`HYDRATE session=${sessionId} failed: ${err && err.message}`);
        // Fail-open, bounded: drain the staged events as root rather than
        // leaving them (or the session) wedged forever.
        void drainIdentityGate(sessionId);
        return;
      }
      // A live session.created, reload or dispose may have invalidated this
      // lookup while it was in flight; never let it overwrite live identity.
      if (_hydrationAttemptBySession.get(sessionId) !== attempt) return;
      _hydrationAttemptBySession.delete(sessionId);
      _hydrationState.set(sessionId, "done");
      if (info && typeof info === "object") {
        const parentID =
          typeof info.parentID === "string" && info.parentID.trim()
            ? normalizeSessionId(info.parentID)
            : null;
        if (parentID) _sessionParentById.set(sessionId, parentID);
        if (info.model && typeof info.model === "object" && !_sessionModelById.has(sessionId)) {
          _sessionModelById.set(sessionId, {
            providerID: typeof info.model.providerID === "string" ? info.model.providerID : null,
            modelID: typeof info.model.id === "string" ? info.model.id : null,
          });
        }
        const directory =
          info.location &&
          typeof info.location.directory === "string" &&
          info.location.directory.trim()
            ? info.location.directory
            : null;
        // The per-event envelope cwd is authoritative; only fill a gap.
        if (directory && !_sessionCwdById.has(sessionId)) _sessionCwdById.set(sessionId, directory);
        const titled = captureV2Title(sessionId, info.title);
        if (titled) sendMetadataV2(titled, { session_title: info.title });
        if (_lastUsedBySession.has(sessionId)) pushV2ContextUsage(sessionId);
      }
      void drainIdentityGate(sessionId);
    })();
  }

  function rememberAlwaysAllow(sessionId, action) {
    const normalized = normalizeSessionId(sessionId);
    if (!normalized || typeof action !== "string" || !action) return;
    const key = `${normalized}\u0000${action}`;
    _alwaysAllowedBySessionAction.delete(key);
    _alwaysAllowedBySessionAction.set(key, true);
    while (_alwaysAllowedBySessionAction.size > V2_ALWAYS_ALLOW_MAX_ENTRIES) {
      const oldest = _alwaysAllowedBySessionAction.keys().next().value;
      if (oldest == null) break;
      _alwaysAllowedBySessionAction.delete(oldest);
    }
  }

  // Forward every resource verbatim (objects as JSON strings). The whole-body
  // byte budget checked by the caller is the ONLY truncation boundary: an
  // "allow" decides the whole ask, so a silently dropped or clipped resource
  // would approve something the user never saw.
  function normalizeV2Resources(value) {
    const resources = Array.isArray(value) ? value : [];
    return resources.map((item) =>
      typeof item === "string"
        ? item
        : item && typeof item === "object"
          ? JSON.stringify(item)
          : String(item)
    );
  }

  function buildV2PermissionBody(event, requestId) {
    const sessionId =
      normalizeSessionId(typeof event.sessionID === "string" ? event.sessionID : "") ||
      DEFAULT_SESSION_ID;
    const action = typeof event.action === "string" && event.action ? event.action : "unknown";
    const forwardedResources = normalizeV2Resources(event.resources);
    const body = {
      agent_id: AGENT_ID,
      hook_source: HOOK_SOURCE,
      tool_name: action,
      tool_input:
        forwardedResources.length === 1
          ? { resource: forwardedResources[0] }
          : { resources: forwardedResources },
      // v2 has no host-side pattern persistence; the single always-candidate is
      // the action itself and resolves to a session-scoped in-plugin rule.
      patterns: [],
      always: [action],
      session_id: sessionId,
      request_id: requestId,
    };
    // Best-effort cwd learned from the event envelope (location.directory) —
    // improves the bubble's session folder; omitted when unknown.
    const cwd = _sessionCwdById.get(sessionId);
    if (cwd) body.cwd = cwd;
    const metadata = event.metadata;
    if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
      body.permission_metadata = metadata;
    }
    return body;
  }

  // Decision contract with Clawd's v2 blocking adapter (server-route-permission
  // opencode-v2 branch): 200 + identity header + JSON { decision, message? }
  // resolves the await; every other status (including 204), identity mismatch,
  // unparseable body, timeout and transport error all mean "no decision" and
  // leave the effect untouched.
  async function deliverV2BlockingPermission(snapshot) {
    const candidates = getPermissionPortCandidates();
    for (const port of candidates) {
      if (snapshot.cancelled) return { decision: null };
      const controller = new AbortController();
      const sessionId = snapshot.body.session_id;
      let pending = _blockingPermissionsBySession.get(sessionId);
      if (!pending) {
        pending = new Set();
        _blockingPermissionsBySession.set(sessionId, pending);
      }
      const item = { controller, snapshot };
      pending.add(item);
      const timer = setTimeout(() => controller.abort(), V2_PERMISSION_BLOCKING_TIMEOUT_MS);
      try {
        const res = await fetch(`http://127.0.0.1:${port}/permission`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: snapshot.payload,
          signal: controller.signal,
        });
        const header = res.headers.get(CLAWD_SERVER_HEADER);
        if (header !== CLAWD_SERVER_ID) {
          debugLog(`PERM[${snapshot.reqId}] port=${port} identity-mismatch header=${header}`);
          continue;
        }
        if (res.status === 204) {
          try {
            await res.text();
          } catch {}
          return { decision: null };
        }
        const text = await res.text();
        // Only a 200 carries Clawd's decision. A 403/500 body that happens to
        // contain a valid JSON decision must never be honoured — drain it and
        // treat it as no-decision so the native prompt takes over.
        if (res.status !== 200) {
          debugLog(`PERM[${snapshot.reqId}] port=${port} status=${res.status} no-decision`);
          return { decision: null };
        }
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {}
        const decision = parsed && typeof parsed.decision === "string" ? parsed.decision : null;
        if (decision !== "allow" && decision !== "always" && decision !== "deny") {
          debugLog(`PERM[${snapshot.reqId}] port=${port} unsupported-decision`);
          return { decision: null };
        }
        return {
          decision,
          message: parsed && typeof parsed.message === "string" ? parsed.message : "",
        };
      } catch (err) {
        debugLog(
          `PERM[${snapshot.reqId}] port=${port} ERR ${err && err.name}/${err && err.message}`
        );
      } finally {
        clearTimeout(timer);
        pending.delete(item);
        if (pending.size === 0 && _blockingPermissionsBySession.get(sessionId) === pending) {
          _blockingPermissionsBySession.delete(sessionId);
        }
      }
    }
    return { decision: null };
  }

  // evaluate-hook callback. Runs for host-configured allow AND ask effects;
  // configured deny is final and never reaches the hook (upstream docs). Any
  // failure path leaves `event.effect` untouched so the native prompt wins —
  // this hook must never throw into the host.
  async function handleV2PermissionEvaluate(event) {
    if (!event || typeof event !== "object") return;
    if (event.effect !== "ask") return;

    const sessionId = normalizeSessionId(
      typeof event.sessionID === "string" ? event.sessionID : ""
    );
    const action = typeof event.action === "string" && event.action ? event.action : "unknown";
    const alwaysKey = `${sessionId}\u0000${action}`;
    if (_alwaysAllowedBySessionAction.has(alwaysKey)) {
      event.effect = "allow";
      debugLog(`PERM always-hit session=${sessionId || "(default)"} action=${action}`);
      return;
    }

    const toolCallId =
      event.source && typeof event.source.id === "string" && event.source.id
        ? event.source.id
        : `req${++_permissionReqCounter}`;
    // `request_id` stays tool-call-scoped: E1/E2 evidence shows one tool call
    // can raise SEVERAL distinct asks (external_directory + edit) that all share
    // source.id and this request_id, so it is NOT an ask identity. Every ask is
    // forwarded independently — residual hooks are removed by disposing their
    // registration (see setup), never by collapsing content here.
    const requestId = `v2:${toolCallId}`;
    const body = buildV2PermissionBody(event, requestId);
    const payload = JSON.stringify(body);
    if (Buffer.byteLength(payload, "utf8") > V2_PERMISSION_MAX_BODY_BYTES) {
      debugLog(
        `PERM skip action=${action} reason=body-over-budget bytes=${Buffer.byteLength(payload, "utf8")}`
      );
      return;
    }

    const snapshot = {
      body,
      payload,
      reqId: ++_reqCounter,
      logTag: `PERM action=${action} req=${requestId}`,
    };
    debugLog(`PERM forward action=${action} session=${sessionId || "(default)"} req=${requestId}`);
    const outcome = await deliverV2BlockingPermission(snapshot);
    if (snapshot.cancelled) return;
    if (outcome.decision === "allow") {
      event.effect = "allow";
      debugLog(`PERM resolved allow req=${requestId}`);
    } else if (outcome.decision === "always") {
      rememberAlwaysAllow(sessionId, action);
      event.effect = "allow";
      debugLog(`PERM resolved always req=${requestId}`);
    } else if (outcome.decision === "deny") {
      event.effect = "deny";
      if (outcome.message) event.message = outcome.message;
      debugLog(`PERM resolved deny req=${requestId}`);
    } else {
      debugLog(`PERM no-decision → native prompt req=${requestId}`);
    }
  }

  // Plugin definition (the object form v2's loader requires). setup runs when
  // the service loads the plugin and returns its cleanup function.
  const definition = {
    id: pluginId,
    async setup(ctx) {
      // #1026 orphan inert gate — before every side effect, exactly like v1.
      const managedGate = evaluateManagedLayoutGate(CORE_META_URL, {
        agentId: AGENT_ID,
        pluginDirName: markerPluginDirName,
      });
      if (managedGate.mode === "inert") {
        return () => {};
      }
      resetDebugLog();
      _ctx = ctx;
      const app = ctx && ctx.app && typeof ctx.app === "object" ? ctx.app : {};
      debugLog(
        `INIT v2 pid=${process.pid} app=${app.name || "?"}@${app.version || "?"} gate=${managedGate.mode}`
      );

      // Reload idempotency: a host reload() re-runs setup. Tear down the
      // previous generation so exactly one event loop and one evaluate hook stay
      // live. The teardown is captured locally (not read off the shared field at
      // call time) so a later, superseded cleanup cannot touch this generation.
      const controller = new AbortController();
      const instance = { disposed: false, registration: null };
      const disposeRegistration = (registration) => {
        if (!registration) return undefined;
        if (typeof registration === "function") return registration();
        if (typeof registration.dispose === "function") return registration.dispose();
        return undefined;
      };
      // Bounded wrapper: a host whose registration.dispose() hangs must not
      // wedge reload or plugin unload. The bound only logs; local teardown has
      // already run by the time this is called.
      const disposeRegistrationBounded = (registration) => {
        let pending;
        try {
          pending = disposeRegistration(registration);
        } catch (err) {
          debugLog(`EVALUATE dispose-failed: ${err && err.message}`);
          return Promise.resolve();
        }
        if (!pending || typeof pending.then !== "function") return Promise.resolve(pending);
        return new Promise((resolve) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            debugLog(`EVALUATE dispose-timeout ms=${V2_REGISTRATION_DISPOSE_TIMEOUT_MS}`);
            resolve();
          }, V2_REGISTRATION_DISPOSE_TIMEOUT_MS);
          if (timer && typeof timer.unref === "function") timer.unref();
          pending.then(
            () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resolve();
            },
            (err) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              debugLog(`EVALUATE dispose-failed: ${err && err.message}`);
              resolve();
            }
          );
        });
      };
      // Local teardown is SYNCHRONOUS and runs BEFORE the (possibly slow)
      // registration dispose: a superseded generation must not clear the next
      // instance's identity-recovery state when its dispose finally resolves.
      const disposeThisInstance = () => {
        instance.disposed = true;
        for (const sessionId of _blockingPermissionsBySession.keys())
          abortV2BlockingPermissions(sessionId);
        controller.abort();
        dropV2IdentityRecovery();
        const registration = instance.registration;
        instance.registration = null;
        return disposeRegistrationBounded(registration);
      };

      // Publish THIS instance's dispose BEFORE any await. A reload that starts
      // while we are still setting up can then retire us, and the registration
      // is disposed the moment it resolves instead of leaving a live hook.
      const previousDispose = definition._dispose;
      definition._dispose = disposeThisInstance;
      if (previousDispose) {
        try {
          const pending = previousDispose();
          // NEVER await the previous generation's registration dispose: a slow
          // or hung host dispose must not delay this generation's subscription.
          // Its own promise is already bounded and never rejects.
          if (pending && typeof pending.catch === "function") pending.catch(() => {});
        } catch {}
      }
      if (instance.disposed) {
        return async () => {};
      }

      // Event subscription FIRST — state reporting must never wait on the
      // permission-hook registration (a host that never resolves hook() would
      // otherwise leave Clawd blind to all v2 events).
      if (ctx && ctx.event && typeof ctx.event.subscribe === "function") {
        void (async () => {
          for await (const envelope of ctx.event.subscribe({ signal: controller.signal })) {
            try {
              handleV2Event(envelope);
            } catch (err) {
              debugLog(`ERROR in v2 event handler: ${err && err.message}`);
            }
          }
          debugLog("EVENT stream ended");
        })().catch((err) => {
          // Intentional disposal aborts the iterator; anything else is an
          // unexpected subscription failure and must stay visible.
          const aborted =
            controller.signal.aborted ||
            (err && (err.name === "AbortError" || err.code === "ABORT_ERR"));
          if (aborted) {
            debugLog("EVENT stream aborted by dispose");
          } else {
            debugLog(`EVENT stream error: ${err && err.message}`);
          }
        });
        debugLog("EVENT subscription started");
      } else {
        debugLog("EVENT subscribe unavailable");
      }

      // Hook registration is DETACHED: setup never blocks on it. opencode
      // upstream v2.0.15 (packages/plugin/src/promise/registration.ts) returns
      // Promise<Registration>; a synchronous function / { dispose() } object is
      // tolerated too.
      if (ctx && ctx.permission && typeof ctx.permission.hook === "function") {
        let registrationPromise;
        try {
          registrationPromise = ctx.permission.hook("evaluate", (event) => {
            // opencode upstream v2.0.15 (packages/core/src/plugin/hooks.ts)
            // trigger() calls every still-registered callback in sequence with
            // the SAME mutable event, and our own registration.dispose() is
            // async — so during a reload window the retired generation's
            // callback can still fire. It must do nothing: otherwise it would
            // forward an ask the current generation then forwards again.
            if (instance.disposed) return;
            // Never throw into the host: a rejected evaluate callback must not
            // wedge the permission pipeline.
            return handleV2PermissionEvaluate(event).catch((err) => {
              debugLog(`PERM hook error: ${err && err.message}`);
            });
          });
        } catch (err) {
          debugLog(`EVALUATE register-failed: ${err && err.message}`);
          registrationPromise = null;
        }
        if (registrationPromise) {
          Promise.resolve(registrationPromise).then(
            (registration) => {
              if (instance.disposed) {
                // Retired while the registration was in flight: dispose it now.
                return disposeRegistrationBounded(registration);
              }
              instance.registration = registration || null;
              debugLog("EVALUATE hook registered");
              return undefined;
            },
            (err) => {
              // A rejected registration must not fail setup or leak an unhandled
              // rejection; event handling continues without a live hook.
              debugLog(`EVALUATE register-failed: ${err && err.message}`);
            }
          );
        }
      } else {
        debugLog("EVALUATE unavailable: no ctx.permission.hook");
      }

      return async () => {
        // Only dispose if this cleanup's generation is still the active one. A
        // cleanup that fires after a newer setup replaced it must leave the new
        // subscription and identity-recovery state completely untouched.
        if (definition._dispose !== disposeThisInstance) return;
        definition._dispose = null;
        try {
          await disposeThisInstance();
        } catch {}
      };
    },
  };

  const __testInternalsV2 = {
    buildStateBody: (state, eventName, sessionId) => {
      const clawdSessionId = normalizeSessionId(sessionId) || DEFAULT_SESSION_ID;
      const body = {
        state,
        session_id: clawdSessionId,
        event: eventName,
        agent_id: AGENT_ID,
        hook_source: HOOK_SOURCE,
      };
      const title = _sessionTitleById.get(clawdSessionId);
      if (title) body.session_title = title;
      return body;
    },
    translateV2Event,
    handleV2Event,
    handleV2PermissionEvaluate,
    buildV2PermissionBody,
    deliverV2BlockingPermission,
    deliverV2StatePost: (snapshot) => deliverV2StatePost(snapshot),
    postStateToClawdV2,
    sendStateV2,
    sendMetadataV2,
    reportV2ContextUsage,
    pushV2ContextUsage,
    ensureV2SessionHydration,
    resolveV2ModelLimit,
    rememberAlwaysAllow,
    captureV2Title,
    getPortCandidates,
    getPermissionPortCandidates,
    readRuntimePort,
    readPermissionRuntimePort,
    flushDebugLog,
    get _debugLogPath() {
      return DEBUG_LOG_PATH;
    },
    get _cachedPort() {
      return _cachedPort;
    },
    set _cachedPort(v) {
      _cachedPort = v;
    },
    get _lastStatePerSession() {
      return _lastStatePerSession;
    },
    get _sessionTitleById() {
      return _sessionTitleById;
    },
    get _sessionCwdById() {
      return _sessionCwdById;
    },
    get _sessionParentById() {
      return _sessionParentById;
    },
    get _sessionModelById() {
      return _sessionModelById;
    },
    get _lastUsedBySession() {
      return _lastUsedBySession;
    },
    get _toolEventSeen() {
      return _toolEventSeen;
    },
    get _hydrationState() {
      return _hydrationState;
    },
    get _pendingIdentityBySession() {
      return _pendingIdentityBySession;
    },
    get _hydrationAttemptBySession() {
      return _hydrationAttemptBySession;
    },
    get _identityDrainingBySession() {
      return _identityDrainingBySession;
    },
    get _identityPendingMax() {
      return V2_IDENTITY_PENDING_MAX;
    },
    get _alwaysAllowedBySessionAction() {
      return _alwaysAllowedBySessionAction;
    },
    get _statePostQueueBySession() {
      return _statePostQueueBySession;
    },
  };
  Object.defineProperty(definition, "__test", { value: __testInternalsV2 });

  return definition;
}
