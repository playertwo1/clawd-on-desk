// OpenCode / MiMo V1 plugin factory extracted from core.mjs.

import { execFileSync } from "child_process";
import { randomBytes, timingSafeEqual } from "crypto";
import { createServer as createHttpServer } from "http";
import { platform } from "os";
import { join, posix, win32 } from "path";
import {
  CLAWD_SERVER_HEADER,
  CLAWD_SERVER_ID,
  CONTEXT_LIMIT_CACHE_MS,
  createClientContextLimitResolver,
  createDebugLogger,
  createStatePostTransport,
  STATE_POST_MAX_PENDING,
} from "./runtime-transport.mjs";
import {
  createSessionIdHelpers,
  getEventParentSessionId,
  getEventSessionId,
  getEventSessionInfo,
  shouldDropMappedEventWithoutSessionId,
} from "./session-ids.mjs";

const MAX_CONTEXT_USAGE_ENTRIES = 1024;
const CONTEXT_HISTORY_LIMIT = 20;
const CONTEXT_BOOTSTRAP_LIMIT = 20;
const CONTEXT_HISTORY_TIMEOUT_MS = 2000;
const CONTEXT_HISTORY_RETRY_MS = 30 * 1000;
const CONTEXT_HISTORY_MAX_CONCURRENT = 4;
const PERMISSION_LIFECYCLE_MAX_ATTEMPTS = 3;
const PERMISSION_LIFECYCLE_RETRY_DELAYS_MS = [100, 400];
const BRIDGE_MAX_BODY_BYTES = 64 * 1024;

export function createOpencodeFamilyPluginImpl(config, deps) {
  const {
    clawdDir: CLAWD_DIR,
    runtimeConfigPath: RUNTIME_CONFIG_PATH,
    coreMetaUrl: CORE_META_URL,
    orcaPaneKeyFromEnv,
    readPermissionRuntimePort,
    normalizeServerUrl,
    readClientBaseUrl,
    resolveWindowsStableProcess,
    getWindowsProcessSnapshot,
    resolveLoopbackBaseUrl,
    extractContextUsageUsed,
    evaluateManagedLayoutGate,
    resolveOpencodeServeAttachUrl,
    TERMINAL_NAMES_WIN,
    TERMINAL_NAMES_MAC,
    TERMINAL_NAMES_LINUX,
    SYSTEM_BOUNDARY_WIN,
    SYSTEM_BOUNDARY_MAC,
    SYSTEM_BOUNDARY_LINUX,
    EDITOR_MAP_WIN,
    EDITOR_MAP_MAC,
    EDITOR_MAP_LINUX,
  } = deps;
  const { agentId, hookSource, logFileName, sessionIdPrefix } = config || {};
  for (const [key, value] of Object.entries({
    agentId,
    hookSource,
    logFileName,
    sessionIdPrefix,
  })) {
    if (typeof value !== "string" || !value) {
      throw new Error(`createOpencodeFamilyPlugin: ${key} is required`);
    }
  }

  const AGENT_ID = agentId;
  const HOOK_SOURCE = hookSource;
  const DEBUG_LOG_PATH = join(CLAWD_DIR, logFileName);
  const { DEFAULT_SESSION_ID, normalizeSessionId, resolveSessionId, isChildSessionId } =
    createSessionIdHelpers(sessionIdPrefix);

  // Per entry-module factory state (scoped to one host process). OpenCode may
  // invoke this same plugin function once per directory Instance, so every
  // handler returned by those invocations shares this closure.
  let _cachedPort = null;
  // Per-session last-state tracking. Keyed by sessionId so that subagent
  // sessions (spawned by the `task` tool) don't clobber the root session's
  // dedup state. Each value is the last Clawd state sent for that session.
  const _lastStatePerSession = new Map();
  // Per-session /state delivery tails. State bodies are serialized when they
  // are enqueued, then delivered in causal order for that canonical session.
  // Different sessions remain concurrent and /permission never enters this
  // queue.
  const _statePostTailBySession = new Map();
  // Explicit queue state keeps retained work inspectable and bounded. Promise
  // chaining alone looks bounded in the Map while every old closure/payload is
  // still retained by the tail.
  const _statePostQueueBySession = new Map();
  // Fallback session ID for legacy permission.asked events that omit sessionID.
  // Updated on every session.* / message.part.updated event so it stays fresh.
  // Not used for state dedup.
  let _lastSeenSessionId = null;
  let _reqCounter = 0;
  // Phase 3: host subtasks are full child sessions (not subtask parts). When
  // session.created carries event.properties.info.parentID, Clawd treats the
  // child as background/headless work owned by its parent: no HUD/focus/fanout,
  // and child session.idle maps to SessionEnd instead of the root happy path.
  // Root session fallback used for legacy idle/permission association.
  // Child/headless detection is explicit: _sessionParentById is populated
  // from event.properties.info.parentID on session.created.
  let _rootSessionId = null;
  // Phase 3 headless: maps child sessionID → parentID. Populated on
  // session.created (from event.properties.info.parentID), cleaned on
  // session.deleted / server.instance.disposed. Used by buildStateBody()
  // to set headless: true for child sessions and by translateEvent() to
  // map child session.idle → SessionEnd instead of Stop.
  const _sessionParentById = new Map();
  // Authoritative session directory learned from session lifecycle info.
  // Shared by every directory handler returned from this factory product.
  const _sessionDirectoryById = new Map();
  // Fallback ownership for events that omit info.directory. Disposal always
  // consumes this handler binding, including mixed modern/legacy payloads;
  // outbound cwd consumes it only until the host's info-directory latch proves
  // map misses must fail closed.
  const _sessionInstanceDirectoryById = new Map();
  const _attachTargetBySession = new Map();
  // Authoritative session title learned from session lifecycle info.
  // Shared by every handler returned from this factory product.
  const _sessionTitleById = new Map();
  // Compatibility latch: old hosts that never emit info.directory keep the
  // latest-init fallback. Once this host proves it emits bindable session info,
  // a map miss omits cwd rather than forwarding a potentially stale directory.
  let _hostEmitsSessionInfo = false;
  // Process tree walk results — populated once by getStablePid() at init, then
  // read by every POST to /state and /permission. null until first resolution.
  let _stablePid = null;
  let _pidChain = [];
  let _detectedEditor = null;
  let _tmuxSocket = null;
  let _tmuxClient = null;
  // Most recently initialized directory across this shared factory closure.
  // This is only a legacy-host fallback, never authoritative session truth.
  let _lastInitDirectory = "";
  let _instanceTokenCounter = 0;
  const _activeInstanceDirectoryByToken = new Map();
  // #830 context state is scoped to the initialized SDK client/directory
  // instance. A factory product can serve multiple OpenCode Instances whose
  // provider/model IDs overlap but whose configured limits differ.
  const _contextStateByInstance = new Map();
  const _contextLimitCacheByClient = new WeakMap();
  let _contextGenerationCounter = 0;
  // Permission requests outlive the event callback: Clawd replies later over
  // the reverse bridge. OpenCode invokes this factory once per directory, so
  // bind each request to the exact SDK client + directory that emitted it.
  // Using the most recently initialized client here routes interleaved replies
  // into the wrong Instance and produces PermissionNotFound/502.
  const _permissionTargetByRequestId = new Map();
  // asked/replied share one causal delivery tail per request. A Map.delete()
  // cannot cancel a live promise, so tails remove themselves only after
  // settlement and only when their identity is still current.
  const _permissionPostTailByRequestId = new Map();
  // OpenCode V2 loads one plugin instance per location and fans every event
  // out to all of them, so the same permission.asked arrives once per
  // instance. A request must produce exactly ONE Clawd bubble: the first
  // delivery owns it and later duplicates are dropped. Completion delivery
  // stays untouched — a duplicate permission.replied is an idempotent cleanup
  // delivery by contract (see opencode-family-bridge.test.js).
  const _permissionAskedSeen = new Set();
  const PERMISSION_SEEN_LIMIT = 256;
  const _questionsById = new Map();
  const _questionSettledIds = new Set();
  // Reverse bridge state. Set by startBridge() at plugin init. Clawd receives
  // _bridgeUrl + _bridgeToken with every /permission forward and POSTs back.
  let _bridgeUrl = "";
  let _bridgeTokenHex = "";
  let _bridgeTokenBuf = null;
  let _bridgeServer = null;
  let _bridgeRuntime = "";
  let _bridgeStartPromise = null;

  // Debug log is reset on plugin init so each host startup gets a clean
  // file. message.part.updated ignores are filtered out at the event-handler
  // level to keep volume low, but we still write via a batched async flush
  // (libuv threadpool) so even a burst of MAP/SEND/POST lines from a single
  // event tick never blocks the host TUI main thread.
  const { debugLog, resetDebugLog, flushDebugLog } = createDebugLogger(DEBUG_LOG_PATH, CLAWD_DIR);

  // Walks past the first terminal match to pick the OUTERMOST terminal —
  // matters for Electron terminals like Antigravity where the chain shows
  // renderer→main and we want the main process so Clawd activates the right
  // window. Cached after first call.
  function getStablePid() {
    if (_stablePid) return _stablePid;
    const isWin = platform() === "win32";
    const isMac = platform() === "darwin";
    const terminalNames = isWin
      ? TERMINAL_NAMES_WIN
      : isMac
        ? TERMINAL_NAMES_MAC
        : TERMINAL_NAMES_LINUX;
    const systemBoundary = isWin
      ? SYSTEM_BOUNDARY_WIN
      : isMac
        ? SYSTEM_BOUNDARY_MAC
        : SYSTEM_BOUNDARY_LINUX;
    const editorMap = isWin ? EDITOR_MAP_WIN : isMac ? EDITOR_MAP_MAC : EDITOR_MAP_LINUX;

    _pidChain = [];
    _detectedEditor = null;

    const winSnapshot = isWin ? getWindowsProcessSnapshot() : null;
    if (isWin) {
      const identity = resolveWindowsStableProcess(process.pid, winSnapshot);
      _stablePid = identity.stablePid;
      _pidChain = identity.pidChain;
      _detectedEditor = identity.detectedEditor;
    } else {
      const procs = new Map();
      try {
        const table = execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], {
          encoding: "utf8",
          timeout: 1000,
        });
        for (const line of String(table || "").split("\n")) {
          const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/);
          if (!m) continue;
          const comm = m[3];
          procs.set(Number(m[1]), {
            ppid: Number(m[2]),
            comm,
            name: comm.split("/").pop().toLowerCase(),
          });
        }
      } catch {}
      let pid = process.pid;
      let lastGoodPid = pid;
      let terminalPid = null;
      for (let i = 0; i < 10 && pid && pid > 1; i++) {
        const info = procs.get(pid);
        if (!info) break;
        const name = info.name;
        const parentPid = info.ppid || 0;
        // macOS: VS Code binary is "Electron" — check full comm path for editor detection
        if (!_detectedEditor) {
          const fullLower = info.comm.toLowerCase();
          if (fullLower.includes("visual studio code")) _detectedEditor = "code";
          else if (fullLower.includes("cursor.app")) _detectedEditor = "cursor";
        }
        _pidChain.push(pid);
        if (!_detectedEditor && editorMap[name]) _detectedEditor = editorMap[name];
        // Hit system process — stop before escaping the user's session boundary.
        if (systemBoundary.has(name)) break;
        // Record but don't break: outermost terminal wins (handles Electron
        // terminals like Antigravity where renderer→main share the same name).
        if (terminalNames.has(name)) terminalPid = pid;
        lastGoodPid = pid;
        if (!parentPid || parentPid === pid || parentPid <= 1) break;
        pid = parentPid;
      }
      _stablePid = terminalPid || lastGoodPid;
    }

    _tmuxSocket = null;
    _tmuxClient = null;
    if (process.env.TMUX) {
      const socketPath = process.env.TMUX.split(",")[0];
      if (
        typeof socketPath === "string" &&
        socketPath.startsWith("/") &&
        socketPath.length <= 4096 &&
        !/[\0\r\n]/.test(socketPath)
      ) {
        _tmuxSocket = socketPath;
      }
      if (process.env.TMUX_PANE) {
        try {
          const raw = execFileSync(
            "tmux",
            ["list-clients", "-t", process.env.TMUX_PANE, "-F", "#{client_tty}"],
            { encoding: "utf8", timeout: 500 }
          );
          const target =
            raw
              .split("\n")
              .map((s) => s.trim())
              .find(Boolean) || "";
          if (
            target &&
            target.length <= 256 &&
            !target.startsWith("-") &&
            /^[\w./:-]+$/.test(target)
          ) {
            _tmuxClient = target;
          }
        } catch {}
      }
    }

    debugLog(
      `PID resolved stable=${_stablePid} editor=${_detectedEditor || "none"} chain=[${_pidChain.join(",")}]`
    );
    return _stablePid;
  }

  function captureSessionDirectory(event) {
    if (!event) return null;
    switch (event.type) {
      case "session.created":
      case "session.updated":
      case "session.deleted":
        break;
      default:
        return null;
    }

    const metadata = getEventSessionInfo(event);
    const eventSessionId = normalizeSessionId(metadata.eventSessionId);
    const infoSessionId = normalizeSessionId(metadata.infoSessionId);
    if (eventSessionId && infoSessionId && eventSessionId !== infoSessionId) {
      debugLog(`SESSION_DIR skip session=${eventSessionId} reason=id-mismatch`);
      return null;
    }

    const sessionId = infoSessionId || eventSessionId;
    if (!sessionId) {
      debugLog("SESSION_DIR skip session=none reason=no-session-id");
      return null;
    }
    if (!metadata.directory) {
      debugLog(`SESSION_DIR skip session=${sessionId} reason=invalid-directory`);
      return null;
    }

    _sessionDirectoryById.set(sessionId, metadata.directory);
    _sessionInstanceDirectoryById.delete(sessionId);
    _hostEmitsSessionInfo = true;
    debugLog(`SESSION_DIR capture session=${sessionId} source=info`);
    return sessionId;
  }

  function resolveSessionDirectory(sessionId) {
    const normalized = normalizeSessionId(sessionId);
    if (normalized && _sessionDirectoryById.has(normalized)) {
      return {
        directory: _sessionDirectoryById.get(normalized),
        source: "session-info",
      };
    }
    if (!_hostEmitsSessionInfo && normalized && _sessionInstanceDirectoryById.has(normalized)) {
      return {
        directory: _sessionInstanceDirectoryById.get(normalized),
        source: "instance-handler",
      };
    }
    if (!_hostEmitsSessionInfo && _lastInitDirectory) {
      return {
        directory: _lastInitDirectory,
        source: "legacy-init-fallback",
      };
    }
    return { directory: null, source: "none" };
  }

  function captureSessionInstanceDirectory(event, instanceDirectory) {
    const sessionId = normalizeSessionId(getEventSessionId(event));
    if (!sessionId || typeof instanceDirectory !== "string" || !instanceDirectory.trim()) {
      return null;
    }
    if (_sessionDirectoryById.has(sessionId)) return sessionId;
    _sessionInstanceDirectoryById.set(sessionId, instanceDirectory);
    return sessionId;
  }

  function registerInstanceDirectory(instanceDirectory) {
    const token = ++_instanceTokenCounter;
    const directory =
      typeof instanceDirectory === "string" && instanceDirectory.trim() ? instanceDirectory : "";
    _activeInstanceDirectoryByToken.set(token, directory);
    if (directory) _lastInitDirectory = directory;
    return token;
  }

  function unregisterInstanceDirectory(token) {
    _activeInstanceDirectoryByToken.delete(token);
    _lastInitDirectory = "";
    for (const directory of _activeInstanceDirectoryByToken.values()) {
      if (directory) _lastInitDirectory = directory;
    }
  }

  // Directory text stays byte-identical in _sessionDirectoryById and outbound
  // cwd bodies. This derived key exists only for ownership comparisons during
  // server.instance.disposed cleanup.
  function normalizeDirectoryOwnershipKey(value, hostPlatform = platform()) {
    if (typeof value !== "string" || !value.trim()) return null;
    // Do not trim the actual path: spaces are valid path characters on POSIX.
    // trim() above is only the empty-value guard.
    const raw = value;
    const pathFlavor = hostPlatform === "win32" ? win32 : posix;
    if (!pathFlavor.isAbsolute(raw)) return null;

    let normalized = pathFlavor.normalize(raw);
    const root = pathFlavor.parse(normalized).root;
    const endsWithSeparator =
      hostPlatform === "win32"
        ? (text) => text.endsWith("\\") || text.endsWith("/")
        : (text) => text.endsWith("/");
    while (normalized.length > root.length && endsWithSeparator(normalized)) {
      normalized = normalized.slice(0, -1);
    }
    return hostPlatform === "win32" ? normalized.toLowerCase() : normalized;
  }

  function captureSessionTitle(event) {
    if (!event) return null;
    switch (event.type) {
      case "session.created":
      case "session.updated":
        break;
      default:
        return null;
    }

    const metadata = getEventSessionInfo(event);
    const eventSessionId = normalizeSessionId(metadata.eventSessionId);
    const infoSessionId = normalizeSessionId(metadata.infoSessionId);
    if (eventSessionId && infoSessionId && eventSessionId !== infoSessionId) {
      return null;
    }

    const sessionId = infoSessionId || eventSessionId;
    if (!sessionId) return null;
    if (!metadata.title) return null;

    const prevTitle = _sessionTitleById.get(sessionId);
    // OpenCode assigns a placeholder title ("New session") at creation and
    // later replaces it with the real summary-based title via session.updated.
    // That event maps to no Clawd state, so without an explicit push the HUD
    // keeps showing the placeholder forever. Forward a title change as a
    // metadata-only POST — the server updates sessionTitle without disturbing
    // the lifecycle state (mirrors how clawd-hook statusline refreshes work).
    // If no session exists yet the server drops the metadata POST safely
    // (metadata-only never creates a session), so the first redundant push is
    // harmless — and it covers the "created with no title, titled later" case.
    if (prevTitle !== metadata.title) {
      _sessionTitleById.set(sessionId, metadata.title);
      // Log only non-content metadata: the title is user/LLM-derived and
      // embedded control chars/newlines could forge diagnostic log lines.
      debugLog(`SESSION_TITLE session=${sessionId} changed=true len=${metadata.title.length}`);
      const body = {
        state: "idle",
        session_id: sessionId,
        event: "SessionUpdate",
        agent_id: AGENT_ID,
        hook_source: HOOK_SOURCE,
        metadata_only: true,
        session_title: metadata.title,
      };
      postStateToClawd(body);
    }
    return sessionId;
  }

  function contextInstanceToken(instanceToken) {
    return Number.isInteger(instanceToken) && instanceToken > 0 ? instanceToken : 0;
  }

  function getContextSessionMap(instanceToken, create = false) {
    const token = contextInstanceToken(instanceToken);
    let sessions = _contextStateByInstance.get(token);
    if (!sessions && create) {
      sessions = new Map();
      _contextStateByInstance.set(token, sessions);
    }
    return sessions || null;
  }

  function getContextState(instanceToken, sessionId, create = false, activityObserved = true) {
    const normalized = normalizeSessionId(sessionId);
    if (!normalized) return null;
    const sessions = getContextSessionMap(instanceToken, create);
    if (!sessions) return null;
    let state = sessions.get(normalized);
    if (!state && create) {
      state = {
        generation: ++_contextGenerationCounter,
        sequence: 0,
        latestSequence: 0,
        inFlight: new Map(),
        delivered: null,
        liveRevision: 0,
        hydration: null,
        nextHydrationAt: 0,
        pendingHydration: null,
        undeliveredContext: null,
        historyController: null,
        wakeHydration: null,
        activityObserved,
      };
      sessions.set(normalized, state);
      if (sessions.size > MAX_CONTEXT_USAGE_ENTRIES) {
        // Prefer an unserved bootstrap candidate over an explicit selection.
        const oldest =
          [...sessions].find(
            ([id, entry]) => id !== normalized && !entry.activityObserved && entry.pendingHydration
          )?.[0] || sessions.keys().next().value;
        if (oldest !== normalized) {
          invalidateContextHydration(sessions.get(oldest));
          sessions.delete(oldest);
        }
      }
    }
    if (state && create && activityObserved) state.activityObserved = true;
    return state || null;
  }

  function invalidateContextHydration(state) {
    if (!state) return;
    state.pendingHydration = null;
    state.undeliveredContext = null;
    state.historyController?.abort();
    state.wakeHydration?.();
  }

  function resetContextSession(sessionId, instanceToken) {
    const normalized = normalizeSessionId(sessionId);
    if (!normalized) return;
    const sessions = getContextSessionMap(instanceToken);
    if (!sessions) return;
    invalidateContextHydration(sessions.get(normalized));
    sessions.delete(normalized);
    if (sessions.size === 0) _contextStateByInstance.delete(contextInstanceToken(instanceToken));
  }

  function collectContextSessionIds(instanceToken = null) {
    const ids = new Set();
    const maps =
      instanceToken == null
        ? _contextStateByInstance.values()
        : [getContextSessionMap(instanceToken)].filter(Boolean);
    for (const sessions of maps) {
      for (const [sessionId, state] of sessions) {
        if (state.activityObserved) ids.add(sessionId);
      }
    }
    return ids;
  }

  function cleanupContextState(sessionIds, options = {}) {
    if (options.clearAll === true) {
      for (const sessions of _contextStateByInstance.values()) {
        for (const state of sessions.values()) invalidateContextHydration(state);
      }
      _contextStateByInstance.clear();
      return;
    }
    if (options.clearInstance === true && options.instanceToken != null) {
      for (const state of getContextSessionMap(options.instanceToken)?.values() || []) {
        invalidateContextHydration(state);
      }
      _contextStateByInstance.delete(contextInstanceToken(options.instanceToken));
      return;
    }

    const ids = sessionIds instanceof Set ? sessionIds : new Set(sessionIds || []);
    const maps =
      options.instanceToken == null
        ? _contextStateByInstance.values()
        : [getContextSessionMap(options.instanceToken)].filter(Boolean);
    for (const sessions of maps) {
      for (const sessionId of ids) {
        invalidateContextHydration(sessions.get(sessionId));
        sessions.delete(sessionId);
      }
    }
    for (const [token, sessions] of _contextStateByInstance) {
      if (sessions.size === 0) _contextStateByInstance.delete(token);
    }
  }

  function collectKnownSessionIds() {
    const ids = new Set([
      ..._sessionDirectoryById.keys(),
      ..._sessionInstanceDirectoryById.keys(),
      ..._sessionTitleById.keys(),
      ..._lastStatePerSession.keys(),
      ..._sessionParentById.keys(),
      ..._sessionParentById.values(),
      // A bootstrap-only metadata queue cannot create a session and must not
      // manufacture SessionEnd ownership during a global disposal.
      ...[..._statePostQueueBySession]
        .filter(
          ([, queue]) =>
            (queue.active && queue.active.body.metadata_only !== true) ||
            queue.pending.some((entry) => entry.body.metadata_only !== true)
        )
        .map(([sessionId]) => sessionId),
    ]);
    for (const sessionId of collectContextSessionIds()) ids.add(sessionId);
    const root = normalizeSessionId(_rootSessionId);
    const latest = normalizeSessionId(_lastSeenSessionId);
    if (root) ids.add(root);
    if (latest) ids.add(latest);
    for (const target of _permissionTargetByRequestId.values()) {
      const targetSessionId = normalizeSessionId(target && target.sessionId);
      if (targetSessionId) ids.add(targetSessionId);
    }
    return ids;
  }

  function cleanupSessionState(sessionIds, options = {}) {
    const ids = sessionIds instanceof Set ? sessionIds : new Set(sessionIds || []);
    const clearAll = options.clearAll === true;
    const directoryKey = options.directoryKey || null;

    for (const sessionId of ids) {
      _sessionDirectoryById.delete(sessionId);
      _sessionInstanceDirectoryById.delete(sessionId);
      _sessionTitleById.delete(sessionId);
      _attachTargetBySession.delete(sessionId);
      _lastStatePerSession.delete(sessionId);
    }

    for (const [childId, parentId] of _sessionParentById) {
      if (clearAll || ids.has(childId) || ids.has(parentId)) {
        _sessionParentById.delete(childId);
      }
    }

    if (clearAll || ids.has(normalizeSessionId(_rootSessionId))) {
      _rootSessionId = null;
    }
    if (clearAll || ids.has(normalizeSessionId(_lastSeenSessionId))) {
      _lastSeenSessionId = null;
    }

    for (const [requestId, target] of _permissionTargetByRequestId) {
      const targetSessionId = normalizeSessionId(target && target.sessionId);
      const targetDirectoryKey = normalizeDirectoryOwnershipKey(target && target.directory);
      if (
        clearAll ||
        ids.has(targetSessionId) ||
        (directoryKey && targetDirectoryKey === directoryKey)
      ) {
        _permissionTargetByRequestId.delete(requestId);
      }
    }

    cleanupContextState(ids, {
      clearAll,
      clearInstance: options.clearInstanceContext === true,
      instanceToken: options.instanceToken,
    });

    // Never delete an active delivery tail here: Map.delete cannot cancel its
    // promise and would let a later body with the same id overtake it. Every
    // tail removes itself with an identity guard after it settles.
  }

  function enqueueDisposedSessionEnds(sessionIds) {
    for (const sessionId of sessionIds) {
      const body = buildStateBody("sleeping", "SessionEnd", sessionId);
      if (body) postStateToClawd(body);
    }
  }

  function disposedDirectoryScope(event, instanceDirectory) {
    const props =
      event && event.properties && typeof event.properties === "object" ? event.properties : {};
    const eventKey = normalizeDirectoryOwnershipKey(props.directory);
    if (eventKey) return { key: eventKey, source: "event" };
    const instanceKey = normalizeDirectoryOwnershipKey(instanceDirectory);
    if (instanceKey) return { key: instanceKey, source: "instance-fallback" };
    return null;
  }

  function cleanupSessionDirectory(event, phase, instanceDirectory = "", instanceToken = null) {
    if (!event || typeof event.type !== "string") return;

    if (event.type === "server.instance.disposed" && phase === "before-send") {
      const scope = disposedDirectoryScope(event, instanceDirectory);
      if (!scope) {
        const allIds = collectKnownSessionIds();
        enqueueDisposedSessionEnds(allIds);
        cleanupSessionState(allIds, { clearAll: true });
        debugLog(`SESSION_DISPOSE scope=global reason=no-usable-directory sessions=${allIds.size}`);
        return;
      }

      const disposedIds = new Set();
      for (const [sessionId, directory] of _sessionDirectoryById) {
        if (normalizeDirectoryOwnershipKey(directory) === scope.key) {
          disposedIds.add(sessionId);
        }
      }
      for (const [sessionId, directory] of _sessionInstanceDirectoryById) {
        if (normalizeDirectoryOwnershipKey(directory) === scope.key) {
          disposedIds.add(sessionId);
        }
      }
      // A message.updated event can arrive before lifecycle directory metadata
      // is observed. The handler token is still authoritative for that
      // instance, so include its context sessions in the final cleanup set.
      if (instanceToken != null) {
        for (const sessionId of collectContextSessionIds(instanceToken)) disposedIds.add(sessionId);
      }

      // A state request may already be in flight when the Instance disappears.
      // Queue a targeted final body behind that session's exact FIFO tail so a
      // late state cannot recreate a ghost session after local ownership is
      // cleared. This is never an anonymous or cross-directory SessionEnd.
      enqueueDisposedSessionEnds(disposedIds);
      cleanupSessionState(disposedIds, {
        directoryKey: scope.key,
        instanceToken,
        clearInstanceContext: instanceToken != null,
      });
      debugLog(`SESSION_DISPOSE scope=${scope.source} sessions=${disposedIds.size}`);
      return;
    }

    if (event.type === "session.deleted" && phase === "after-send") {
      const normalized = normalizeSessionId(getEventSessionId(event));
      if (normalized) cleanupSessionState(new Set([normalized]), { instanceToken });
    }
  }

  // Snapshot mutable request data synchronously. session.deleted cleanup runs
  // immediately after enqueue, so cwd/title/process fields must already be
  // frozen before a queued delivery waits behind an older request.
  function snapshotPost(body, logTag, contextDirectory) {
    const outbound = { ...(body || {}) };
    // Enrich every outbound body with process-tree fields. Cached after first
    // call so this is just a few object assignments per POST.
    if (_stablePid) {
      outbound.source_pid = _stablePid;
      if (_pidChain.length) outbound.pid_chain = _pidChain.slice();
      if (_detectedEditor) outbound.editor = _detectedEditor;
      if (_tmuxSocket) outbound.tmux_socket = _tmuxSocket;
      if (_tmuxClient) outbound.tmux_client = _tmuxClient;
    }
    // Outside the _stablePid gate on purpose: the pane key owes nothing to the
    // process walk, and Orca's detached daemon is precisely the case where the
    // walk finds no terminal to report.
    const orcaPaneKey = orcaPaneKeyFromEnv();
    if (orcaPaneKey) outbound.orca_pane_key = orcaPaneKey;
    const cwd =
      contextDirectory === undefined
        ? resolveSessionDirectory(outbound.session_id)
        : { directory: contextDirectory, source: "context-instance" };
    if (cwd.directory) outbound.cwd = cwd.directory;
    else delete outbound.cwd;
    outbound.agent_pid = process.pid;
    if (AGENT_ID === "opencode" && logTag.startsWith("STATE")) {
      const attach = _attachTargetBySession.get(normalizeSessionId(outbound.session_id));
      outbound.opencode_attach_url =
        !outbound.headless && attach && !attach.instance.disposed ? attach.url : null;
    }
    const payload = JSON.stringify(outbound);
    return {
      body: outbound,
      payload,
      logTag,
      cwdSource: cwd.source,
      reqId: ++_reqCounter,
    };
  }

  const { deliverPost, postStateToClawd } = createStatePostTransport({
    runtimeConfigPath: RUNTIME_CONFIG_PATH,
    getCachedPort: () => _cachedPort,
    setCachedPort: (port) => {
      _cachedPort = port;
    },
    debugLog,
    normalizeSessionId,
    defaultSessionId: DEFAULT_SESSION_ID,
    createSnapshot: (body, contextDirectory) =>
      snapshotPost(body, `STATE state=${body && body.state}`, contextDirectory),
    maxPending: STATE_POST_MAX_PENDING,
    checkMetadataAccepted: true,
    pruneStaleContext: true,
    settleWithBoolean: true,
    mergeMetadataInPlace: false,
    evictMetadataFirst: true,
    statePostQueueBySession: _statePostQueueBySession,
    statePostTailBySession: _statePostTailBySession,
    logStartAndElapsed: true,
  });

  function waitForPermissionRetry(delayMs) {
    return new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  async function deliverPermissionSnapshot(snapshot, lifecycle) {
    const maxAttempts = lifecycle ? PERMISSION_LIFECYCLE_MAX_ATTEMPTS : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const result = await deliverPost("/permission", snapshot);
      if (result.recognized) return true;
      if (attempt >= maxAttempts) break;
      const delayMs = PERMISSION_LIFECYCLE_RETRY_DELAYS_MS[attempt - 1] || 0;
      debugLog(
        `POST[${snapshot.reqId}] ${snapshot.logTag} retry=${attempt + 1}/${maxAttempts} delay=${delayMs}ms`
      );
      if (delayMs > 0) await waitForPermissionRetry(delayMs);
    }
    return false;
  }

  function enqueuePermissionPost(requestId, body, options = {}) {
    const lifecycle = options.lifecycle === true;
    const logTag = lifecycle
      ? `PERM lifecycle=replied req=${requestId}`
      : `PERM tool=${body && body.tool_name} req=${requestId}`;
    const snapshot = snapshotPost(body, logTag);
    const previous = _permissionPostTailByRequestId.get(requestId) || Promise.resolve(true);
    const current = previous
      .catch(() => false)
      .then(() => deliverPermissionSnapshot(snapshot, lifecycle))
      .catch((err) => {
        debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} UNCAUGHT ${err && err.message}`);
        return false;
      });
    _permissionPostTailByRequestId.set(requestId, current);
    void current.finally(() => {
      if (_permissionPostTailByRequestId.get(requestId) === current) {
        _permissionPostTailByRequestId.delete(requestId);
      }
    });
    return current;
  }

  // Fire-and-forget permission forward. Clawd decides allow/deny/always in its
  // bubble UI and replies through the reverse bridge (POST /reply with the
  // request_id + decision). The event hook never awaits this settled promise;
  // it is returned for ordering and deterministic tests only.
  function postPermissionToClawd(body, options = {}) {
    const requestId = body && typeof body.request_id === "string" ? body.request_id : "";
    if (!requestId) return Promise.resolve(false);
    return enqueuePermissionPost(requestId, body, options);
  }

  // Native question APIs are independent from permission replies. Event hooks
  // return immediately; this request-scoped long poll never blocks the host bus.
  function supportedQuestionVersion(version) {
    const match =
      typeof version === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
    if (!match) return false;
    const [major, minor, patch] = match.slice(1).map(Number);
    if (![major, minor, patch].every(Number.isSafeInteger)) return false;
    return AGENT_ID === "opencode"
      ? major === 1 && (minor > 18 || (minor === 18 && patch >= 31))
      : AGENT_ID === "mimocode" && major === 0 && minor === 1 && patch >= 15;
  }

  function settleQuestion(requestId, sessionId, nativeResolved = true) {
    const target = _questionsById.get(requestId);
    if (target && target.request.sessionID !== sessionId) return;
    rememberPermissionEvent(_questionSettledIds, requestId);
    if (target) {
      target.nativeResolved = nativeResolved;
      // question.reply publishes question.replied before completing its tool
      // waiter. Do not abort our own in-flight native RPC on that notification.
      // The host arbitrates any concurrent native reply by request ID.
      if (!target.submitting) target.controller.abort();
      _questionsById.delete(requestId);
    }
  }

  function cancelInstanceQuestions(instance, sessionId = null) {
    for (const [id, target] of _questionsById) {
      if (target.instance === instance && (!sessionId || target.request.sessionID === sessionId)) {
        settleQuestion(id, target.request.sessionID, false);
      }
    }
  }

  function questionAnswersValid(request, answers) {
    return (
      Array.isArray(answers) &&
      answers.length === request.questions.length &&
      answers.every(
        (answer, i) =>
          Array.isArray(answer) &&
          answer.length > 0 &&
          answer.length <= 6 &&
          (request.questions[i].multiple === true || answer.length === 1) &&
          new Set(answer).size === answer.length &&
          answer.filter(
            (value) => !request.questions[i].options.some((option) => option.label === value)
          ).length <= 1 &&
          answer.every(
            (value) =>
              typeof value === "string" &&
              !!value.trim() &&
              value.length <= 4000 &&
              (request.questions[i].custom !== false ||
                request.questions[i].options.some((option) => option.label === value))
          )
      )
    );
  }

  function sameQuestionSchema(left, right) {
    const canonical = (value) =>
      Array.isArray(value)
        ? value.map(canonical)
        : value && typeof value === "object"
          ? Object.fromEntries(
              Object.keys(value)
                .sort()
                .map((key) => [key, canonical(value[key])])
            )
          : value;
    return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
  }

  function startQuestion(event, instance) {
    const p = event?.properties;
    if (
      !p ||
      typeof p.id !== "string" ||
      !/^que[A-Za-z0-9_-]{1,124}$/.test(p.id) ||
      typeof p.sessionID !== "string" ||
      !/^ses[A-Za-z0-9_-]{1,124}$/.test(p.sessionID) ||
      !p.tool ||
      typeof p.tool.messageID !== "string" ||
      typeof p.tool.callID !== "string" ||
      !Array.isArray(p.questions) ||
      !p.questions.length ||
      p.questions.length > 5 ||
      _questionsById.has(p.id) ||
      _questionSettledIds.has(p.id) ||
      _questionsById.size >= 32 ||
      !instance.directory ||
      instance.disposed ||
      !instance.client?._client?.get ||
      !instance.client?._client?.post ||
      isChildSessionId(normalizeSessionId(p.sessionID), _sessionParentById)
    )
      return;
    let request;
    try {
      const serialized = JSON.stringify(p);
      if (Buffer.byteLength(serialized) > BRIDGE_MAX_BODY_BYTES) return;
      request = JSON.parse(serialized);
    } catch {
      return;
    }
    const controller = new AbortController();
    const target = {
      request,
      instance,
      controller,
      submitting: false,
      nativeResolved: false,
      observedNativeReply: null,
      instanceId: randomBytes(16).toString("hex"),
      completion: null,
    };
    _questionsById.set(request.id, target);
    const current = () =>
      !instance.disposed && !controller.signal.aborted && _questionsById.get(request.id) === target;
    const nativeOptions = () => {
      const baseUrl = resolveLoopbackBaseUrl(instance.client);
      return {
        ...(baseUrl ? { baseUrl } : {}),
        query: { directory: instance.directory },
        signal: controller.signal,
      };
    };
    const stillPending = async () => {
      const result = await instance.client._client.get({ url: "/question", ...nativeOptions() });
      return (
        current() &&
        !result?.error &&
        Array.isArray(result?.data) &&
        result.data.some(
          (item) =>
            item.id === request.id &&
            item.sessionID === request.sessionID &&
            item.tool?.messageID === request.tool.messageID &&
            item.tool?.callID === request.tool.callID &&
            sameQuestionSchema(item.questions, request.questions)
        )
      );
    };
    const timer = setTimeout(() => controller.abort(), 590 * 1000);
    timer.unref?.();
    let confirmationToken = null;
    let ownerPort = null;
    let packet = null;
    let outcome = "native-fallback";
    target.completion = (async () => {
      const health = await instance.client._client.get({
        url: "/global/health",
        ...nativeOptions(),
      });
      if (
        !current() ||
        health?.error ||
        health?.data?.healthy !== true ||
        !supportedQuestionVersion(health.data.version) ||
        !(await stillPending())
      )
        return;
      // Sensitive payloads only go to the live owner-only runtime target, never
      // the cached/scanned state responder or an arbitrary host URL.
      const port = readPermissionRuntimePort();
      if (!port || !current()) return;
      ownerPort = port;
      packet = {
        agent_id: AGENT_ID,
        hook_source: HOOK_SOURCE,
        question_protocol: "clawd.question.v1",
        host_version: health.data.version,
        question_instance_id: target.instanceId,
        request,
      };
      const body = JSON.stringify(packet);
      if (Buffer.byteLength(body) > BRIDGE_MAX_BODY_BYTES - 256) return;
      const response = await fetch(`http://127.0.0.1:${port}/question`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal: controller.signal,
        redirect: "error",
      });
      if (response.status !== 200 || response.headers?.get(CLAWD_SERVER_HEADER) !== CLAWD_SERVER_ID)
        return;
      const headerToken = response.headers?.get("x-clawd-question-confirmation");
      if (typeof headerToken === "string" && /^[a-f0-9]{64}$/.test(headerToken))
        confirmationToken = headerToken;
      if (!current()) return;
      const reply = await response.json();
      if (
        !confirmationToken ||
        reply?.confirmation_token !== confirmationToken ||
        !current() ||
        !questionAnswersValid(request, reply?.answers) ||
        !(await stillPending())
      )
        return;
      // One native POST only. Unknown delivery is never retried; 404 means the
      // native UI won the race. Native pending removal is the final arbiter.
      if (!current()) return;
      target.submitting = true;
      const nativeResult = await instance.client._client.post({
        url: "/question/{requestID}/reply",
        path: { requestID: request.id },
        body: { answers: reply.answers },
        ...nativeOptions(),
        headers: { "Content-Type": "application/json" },
      });
      if (AGENT_ID === "opencode") {
        // OpenCode v1's reply handler returns true only after delivery and 404
        // for an absent request. Event delivery can lag behind this RPC.
        if (!nativeResult?.error && nativeResult?.data === true) outcome = "accepted";
        else if (nativeResult?.response?.status === 404) outcome = "resolved-elsewhere";
        else outcome = nativeResult?.error ? "native-fallback" : "unknown";
      } else {
        // MiMo also returns true for an absent request, so its exact replied
        // event remains necessary to confirm the selected answers.
        if (
          !nativeResult?.error &&
          nativeResult?.data === true &&
          JSON.stringify(target.observedNativeReply) === JSON.stringify(reply.answers)
        )
          outcome = "accepted";
        else if (target.nativeResolved || nativeResult?.response?.status === 404)
          outcome = "resolved-elsewhere";
        else outcome = nativeResult?.error ? "native-fallback" : "unknown";
      }
    })()
      .catch(() => {
        // No answer on transport errors, schema errors or cancellation. The
        // original native question remains available; never call reject().
        debugLog("QUESTION native fallback");
        outcome = target.submitting ? "unknown" : "native-fallback";
      })
      .finally(async () => {
        clearTimeout(timer);
        if (confirmationToken && packet && ownerPort) {
          if (
            outcome !== "accepted" &&
            target.nativeResolved &&
            (!target.submitting || AGENT_ID !== "opencode")
          )
            outcome = "resolved-elsewhere";
          const receiptController = new AbortController();
          const receiptTimer = setTimeout(() => receiptController.abort(), 2000);
          receiptTimer.unref?.();
          try {
            await fetch(`http://127.0.0.1:${ownerPort}/question`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              redirect: "error",
              body: JSON.stringify({
                ...packet,
                question_result: outcome,
                confirmation_token: confirmationToken,
              }),
              signal: receiptController.signal,
            });
          } catch {
            /* Main's bounded confirmation timeout shows native fallback. */
          } finally {
            clearTimeout(receiptTimer);
          }
        }
        if (_questionsById.get(request.id) === target) _questionsById.delete(request.id);
        rememberPermissionEvent(_questionSettledIds, request.id);
      });
  }

  function buildStateBody(state, eventName, sessionId) {
    if (!state || !eventName) return null;
    const clawdSessionId = normalizeSessionId(sessionId) || DEFAULT_SESSION_ID;
    const body = {
      state,
      session_id: clawdSessionId,
      event: eventName,
      agent_id: AGENT_ID,
      hook_source: HOOK_SOURCE,
    };
    // Phase 3 headless: child sessions (identified by parentID in
    // _sessionParentById) get headless: true so downstream session
    // handling can distinguish child sessions.
    if (isChildSessionId(clawdSessionId, _sessionParentById)) {
      body.headless = true;
    }
    // Session title from OpenCode's own session-info title field. Mirrors the
    // pattern used by other agents (clawd-hook, workbuddy-hook) that
    // include session_title in their state POST body. The server reads
    // this and stores it as sessionTitle, which sessionDisplayTitle()
    // then uses before falling back to path.basename(cwd).
    const sessionTitle = _sessionTitleById.get(clawdSessionId);
    if (sessionTitle) body.session_title = sessionTitle;
    return body;
  }

  // Clawd uses PascalCase event names matching Claude Code's hook vocabulary so
  // state.js transition rules (e.g. SubagentStop → working whitelist) are
  // reusable across agents.
  const TOOL_LIFECYCLE_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);

  // Bounded memory of delivered tool lifecycle identities. Plugin instances
  // (and plugin reloads) share this closure state, so exactly one POST per
  // (call, phase) reaches /state no matter how many of them observe the
  // event — recap counts tool calls from these POSTs.
  const _toolEventSeen = new Set();
  const TOOL_EVENT_SEEN_LIMIT = 512;

  function toolEventIdentity(part, phase) {
    return part && typeof part.id === "string" && part.id ? `${part.id}\0${phase}` : null;
  }

  function rememberToolEventKey(key) {
    _toolEventSeen.add(key);
    if (_toolEventSeen.size > TOOL_EVENT_SEEN_LIMIT) {
      const oldest = _toolEventSeen.values().next().value;
      if (oldest) _toolEventSeen.delete(oldest);
    }
  }

  function sendState(state, eventName, sessionId, identity = null) {
    const body = buildStateBody(state, eventName, sessionId);
    if (!body) return;

    const lastState = _lastStatePerSession.get(body.session_id) || null;

    // Per-session dedup: skip only if the SAME session repeats the SAME state.
    // Tool lifecycle events are data, not visuals — recap counts tool calls
    // from them (src/recap-metrics.js) and parallel tools repeat the same
    // working state — so they bypass the state dedup but are delivered once
    // per (call, phase) identity instead.
    if (TOOL_LIFECYCLE_EVENTS.has(body.event)) {
      if (identity) {
        const key = `${body.session_id}\0${identity}`;
        if (_toolEventSeen.has(key)) return;
        rememberToolEventKey(key);
      }
    } else if (body.state === lastState) {
      return;
    }

    debugLog(
      `SEND ${lastState || "null"} → ${body.state} event=${body.event} session=${body.session_id}`
    );
    _lastStatePerSession.set(body.session_id, body.state);

    postStateToClawd(body);
  }

  // Translate a host event into a Clawd (state, eventName) pair, or null
  // if Clawd should ignore it. Event shape (from runtime dumps):
  //   { type: "session.status", properties: { sessionID, status: { type } } }
  //   { type: "message.part.updated", properties: { part: { type, tool, state: { status } } } }
  function translateEvent(event) {
    if (!event || typeof event.type !== "string") return null;
    const props = event.properties || {};
    const sessionId = getEventSessionId(event);

    switch (event.type) {
      case "session.created":
        return { state: "idle", event: "SessionStart" };

      case "session.status": {
        // Only busy drives thinking. Runtime observations show session.status
        // carries type=busy during activity; session-idle is delivered as a
        // separate "session.idle" event, not as status.type=idle (the latter
        // does appear occasionally but is redundant and safely ignored).
        const type = props.status && props.status.type;
        if (type === "busy") return { state: "thinking", event: "UserPromptSubmit" };
        return null;
      }

      case "message.part.updated": {
        const part = props.part;
        if (!part || typeof part !== "object") return null;

        if (part.type === "tool") {
          // pending → running → completed fires back-to-back; dedup absorbs the
          // repeat so only the first transition actually POSTs.
          const status = part.state && part.state.status;
          if (status === "running")
            return {
              state: "working",
              event: "PreToolUse",
              identity: toolEventIdentity(part, "running"),
            };
          if (status === "completed")
            return {
              state: "working",
              event: "PostToolUse",
              identity: toolEventIdentity(part, "completed"),
            };
          if (status === "error")
            return {
              state: "error",
              event: "PostToolUseFailure",
              identity: toolEventIdentity(part, "error"),
            };
          return null;
        }

        if (part.type === "compaction") {
          return { state: "sweeping", event: "PreCompact" };
        }

        return null;
      }

      case "session.compacted":
        return { state: "sweeping", event: "PreCompact" };

      case "session.idle": {
        // Phase 3 headless: child sessions (identified by parentID in
        // _sessionParentById) end with SessionEnd so Clawd removes them
        // from its tracking map — no happy flash, no menu pollution.
        if (isChildSessionId(sessionId, _sessionParentById)) {
          return { state: "sleeping", event: "SessionEnd" };
        }
        return { state: "attention", event: "Stop" };
      }

      case "session.error":
        return { state: "error", event: "StopFailure" };

      case "session.deleted":
      case "server.instance.disposed":
        return { state: "sleeping", event: "SessionEnd" };

      default:
        return null;
    }
  }

  // Test-only internals. Attached to the default export at the bottom of this
  // factory — NOT a named export of the ENTRY module. The host's plugin loader
  // runs getLegacyPlugins() over Object.values(mod) and throws "Plugin export
  // is not a function" on ANY non-function module export, which silently kills
  // the whole plugin. The entry module must therefore expose exactly one
  // export: the default function. See #413.
  const { resolveContextLimit } = createClientContextLimitResolver({
    resolveLoopbackBaseUrl,
    debugLog,
    cacheByClient: _contextLimitCacheByClient,
    cacheTtlMs: CONTEXT_LIMIT_CACHE_MS,
  });

  const __testInternals = {
    evaluateManagedLayoutGate,
    buildStateBody,
    translateEvent,
    captureSessionDirectory,
    captureSessionInstanceDirectory,
    captureSessionTitle,
    resolveSessionDirectory,
    cleanupSessionDirectory,
    normalizeDirectoryOwnershipKey,
    postStateToClawd,
    postPermissionToClawd,
    readPermissionRuntimePort,
    handleContextUsageEvent,
    buildContextUsageBody,
    resolveContextLimit,
    resetContextSession,
    cleanupContextState,
    get _sessionParentById() {
      return _sessionParentById;
    },
    get _sessionDirectoryById() {
      return _sessionDirectoryById;
    },
    get _sessionInstanceDirectoryById() {
      return _sessionInstanceDirectoryById;
    },
    get _sessionTitleById() {
      return _sessionTitleById;
    },
    get _hostEmitsSessionInfo() {
      return _hostEmitsSessionInfo;
    },
    get _rootSessionId() {
      return _rootSessionId;
    },
    set _rootSessionId(v) {
      _rootSessionId = v;
    },
    get _lastSeenSessionId() {
      return _lastSeenSessionId;
    },
    get _lastInitDirectory() {
      return _lastInitDirectory;
    },
    get _lastContextUsageBySession() {
      return getContextUsageDebugView();
    },
    get _contextStateByInstance() {
      return _contextStateByInstance;
    },
    get _contextLimitCacheByClient() {
      return _contextLimitCacheByClient;
    },
    flushDebugLog,
    // Instance-isolation probes (family-core tests). Live views into the
    // closure — a hardcoded log path or accidentally-shared state bag must
    // fail the isolation suite, not pass silently.
    get _debugLogPath() {
      return DEBUG_LOG_PATH;
    },
    get _lastStatePerSession() {
      return _lastStatePerSession;
    },
    get _statePostTailBySession() {
      return _statePostTailBySession;
    },
    get _statePostQueueBySession() {
      return _statePostQueueBySession;
    },
    get _statePostMaxPending() {
      return STATE_POST_MAX_PENDING;
    },
    get _permissionTargetByRequestId() {
      return _permissionTargetByRequestId;
    },
    get _permissionPostTailByRequestId() {
      return _permissionPostTailByRequestId;
    },
    get _questionsById() {
      return _questionsById;
    },
    handlePermissionReplied,
    enqueuePermissionPost,
    get _cachedPort() {
      return _cachedPort;
    },
    set _cachedPort(v) {
      _cachedPort = v;
    },
    get _bridgeUrl() {
      return _bridgeUrl;
    },
    get _bridgeTokenHex() {
      return _bridgeTokenHex;
    },
    get _bridgeRuntime() {
      return _bridgeRuntime;
    },
    get _bridgeAddress() {
      return _bridgeRuntime === "node" &&
        _bridgeServer &&
        typeof _bridgeServer.address === "function"
        ? _bridgeServer.address()
        : null;
    },
    get _bridgeErrorListenerCount() {
      return _bridgeRuntime === "node" &&
        _bridgeServer &&
        typeof _bridgeServer.listenerCount === "function"
        ? _bridgeServer.listenerCount("error")
        : 0;
    },
    closeBridgeForTest,
    get _pidChain() {
      return _pidChain;
    },
  };

  // #830 context usage — session-level token totals from message.updated
  // summary events. The state is scoped by initialized Instance and fenced by
  // session generation/event sequence so stale SDK lookups cannot publish.

  // Fire-and-forget metadata POST of { used, limit } — mirrors
  // antigravity-context-usage.js / claude-statusline.js quota reporting
  // (source stamped here so the route can attribute the telemetry stream).
  function buildContextUsageBody(sessionId, used, limit) {
    return {
      agent_id: AGENT_ID,
      hook_source: HOOK_SOURCE,
      session_id: sessionId,
      metadata_only: true,
      context_usage: {
        used,
        limit: Number.isFinite(limit) ? limit : null,
        source: "opencode",
      },
    };
  }

  function isCurrentContextSample(instanceToken, sessionId, state, generation, sequence) {
    const current = getContextState(instanceToken, sessionId);
    return (
      current === state &&
      current &&
      current.generation === generation &&
      current.latestSequence === sequence
    );
  }

  function isSameDeliveredContextSample(previous, next) {
    // A null/unavailable limit is not a stable baseline. Repeated null samples
    // must retry lookup so a later provider refresh can recover the percentage.
    return (
      !!previous &&
      Number.isFinite(previous.limit) &&
      previous.limit > 0 &&
      previous.used === next.used &&
      previous.providerID === next.providerID &&
      previous.modelID === next.modelID &&
      previous.limit === next.limit
    );
  }

  function getContextUsageDebugView() {
    const view = new Map();
    for (const sessions of _contextStateByInstance.values()) {
      for (const [sessionId, state] of sessions) {
        if (state.delivered) view.set(sessionId, state.delivered.used);
      }
    }
    return view;
  }

  // message.updated handler: the session message rides on properties.info
  // (assistant role, tokens populated after the step finishes). The event hook
  // never awaits this path; its returned promise is intentionally detached.
  function handleContextUsageEvent(event, instance, hydration = null) {
    try {
      // MiMo uses this shared core but its SDK/event contract is not proven to
      // match OpenCode's message.updated/provider.list contract. Keep #830
      // explicitly scoped until a real MiMo compatibility fixture exists.
      if (AGENT_ID !== "opencode") return;

      const props =
        event && event.properties && typeof event.properties === "object" ? event.properties : {};
      const info = props.info;
      if (!info || typeof info !== "object" || Array.isArray(info)) {
        debugLog("CTX skip reason=invalid-info");
        return;
      }
      if (info.role !== "assistant") {
        debugLog("CTX skip reason=non-assistant-message");
        return;
      }

      const instanceToken = contextInstanceToken(instance && instance.instanceToken);
      const clawdSessionId = normalizeSessionId(getEventSessionId(event));
      if (!clawdSessionId) {
        debugLog("CTX skip reason=no-session-id");
        return;
      }
      const previousState = getContextState(instanceToken, clawdSessionId);
      // Even an unfinished assistant update supersedes a historical read.
      // Keep the existing valid-sample sequence independent: zero-token live
      // updates must not change the real-time pipeline's calculation/dedup.
      if (!hydration && previousState) {
        previousState.liveRevision += 1;
        invalidateContextHydration(previousState);
      }
      const used = extractContextUsageUsed(info.tokens);
      if (!Number.isFinite(used) || used <= 0) {
        debugLog(`CTX skip reason=${Number.isFinite(used) ? "zero-tokens" : "no-tokens"}`);
        return;
      }
      const state = getContextState(
        instanceToken,
        clawdSessionId,
        true,
        hydration?.activityObserved !== false
      );
      if (!hydration && !previousState) state.liveRevision += 1;

      const sequence = ++state.sequence;
      state.latestSequence = sequence;
      const generation = state.generation;
      state.inFlight.set(sequence, { used });
      const providerID = info.providerID || null;
      const modelID = info.modelID || null;
      return resolveContextLimit(providerID, modelID, instance && instance.client)
        .then((limit) => {
          if (
            !isCurrentContextSample(instanceToken, clawdSessionId, state, generation, sequence) ||
            (hydration && state.liveRevision !== hydration.liveRevision)
          ) {
            debugLog(`CTX discard session=${clawdSessionId} seq=${sequence} reason=stale`);
            return null;
          }

          const sample = {
            used,
            providerID,
            modelID,
            limit: Number.isFinite(limit) && limit > 0 ? limit : null,
          };
          debugLog(
            `CTX resolved used=${used} limit=${sample.limit ?? "unknown"} session=${clawdSessionId} provider=${providerID || "?"} model=${modelID || "unknown"} seq=${sequence} gen=${generation}`
          );
          if (isSameDeliveredContextSample(state.delivered, sample)) {
            debugLog(`CTX skip session=${clawdSessionId} seq=${sequence} reason=delivered`);
            return null;
          }

          // Same serialized metadata delivery as the session-title push
          // (#841): state/event scaffolding is inert on the route side because
          // metadata_only short-circuits lifecycle handling.
          const packet = { sample, generation, sequence, liveRevision: hydration?.liveRevision };
          if (hydration) state.undeliveredContext = packet;
          return deliverContextSample(
            instanceToken,
            clawdSessionId,
            state,
            packet,
            hydration ? instance.directory : undefined
          );
        })
        .catch((err) => {
          debugLog(`CTX handler ASYNC THROW msg=${err && err.message}`);
        })
        .finally(() => {
          state.inFlight.delete(sequence);
          state.wakeHydration?.();
        });
    } catch (err) {
      debugLog(`CTX handler THROW msg=${err && err.message}`);
    }
  }

  function deliverContextSample(instanceToken, sessionId, state, packet, directory) {
    const current = () =>
      isCurrentContextSample(instanceToken, sessionId, state, packet.generation, packet.sequence) &&
      (packet.liveRevision === undefined || state.liveRevision === packet.liveRevision);
    if (!current()) return Promise.resolve();
    const body = buildContextUsageBody(sessionId, packet.sample.used, packet.sample.limit);
    body.state = "idle";
    body.event = "SessionUpdate";
    return postStateToClawd(
      body,
      directory,
      packet.liveRevision === undefined ? null : current
    ).then((delivered) => {
      if (delivered && current()) {
        state.delivered = packet.sample;
        if (state.undeliveredContext === packet) state.undeliveredContext = null;
      }
    });
  }

  function hydrateContextUsage(event, instance) {
    if (
      AGENT_ID !== "opencode" ||
      !instance.directory ||
      ![
        "session.created",
        "session.updated",
        "session.status",
        "session.idle",
        "tui.session.select",
      ].includes(event.type) ||
      typeof instance.client?.session?.messages !== "function"
    )
      return;

    const rawId = getEventSessionId(event);
    const sessionId = normalizeSessionId(rawId);
    if (!sessionId) return;
    if (event.type === "session.created" || event.type === "session.updated") {
      const info = getEventSessionInfo(event);
      if (
        (info.infoSessionId && normalizeSessionId(info.infoSessionId) !== sessionId) ||
        (info.directory &&
          normalizeDirectoryOwnershipKey(info.directory) !==
            normalizeDirectoryOwnershipKey(instance.directory))
      )
        return;
    }
    return hydrateContextSession(rawId, instance);
  }

  // Both list and message reads are cancellable and bounded even if an SDK
  // ignores AbortSignal. Register before yielding so a burst of events cannot
  // exceed the per-Instance request limit.
  async function readContextHistory(instance, read, state = null) {
    const controller = new AbortController();
    if (state) state.historyController = controller;
    instance.historyRequests.add(controller);
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(new Error("context history cancelled"));
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    const timer = setTimeout(() => controller.abort(), CONTEXT_HISTORY_TIMEOUT_MS);
    try {
      return await Promise.race([Promise.resolve().then(() => read(controller.signal)), aborted]);
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", onAbort);
      instance.historyRequests.delete(controller);
      if (state?.historyController === controller) state.historyController = null;
      scheduleContextHydration(instance);
    }
  }

  function hydrateContextSession(rawId, instance, activityObserved = true) {
    if (instance.disposed) return;
    const sessionId = normalizeSessionId(rawId);
    const state = getContextState(instance.instanceToken, sessionId, true, activityObserved);
    if (!state) return;
    state.wakeHydration = () => scheduleContextHydration(instance);
    // A signal is an intent, not a best-effort attempt to acquire a slot. Keep
    // one per state so deletion/eviction also bounds all retained work.
    state.pendingHydration = {
      rawId,
      liveRevision: state.liveRevision,
      activityObserved: activityObserved || state.pendingHydration?.activityObserved === true,
    };
    scheduleContextHydration(instance);
  }

  function scheduleContextHydration(instance) {
    if (instance.disposed || instance.hydrationDrainQueued) return;
    instance.hydrationDrainQueued = true;
    // The originating event must enqueue its lifecycle POST first.
    queueMicrotask(() => {
      instance.hydrationDrainQueued = false;
      if (!instance.disposed) drainContextHydration(instance);
    });
  }

  function drainContextHydration(instance) {
    clearTimeout(instance.hydrationTimer);
    instance.hydrationTimer = null;
    const sessions = getContextSessionMap(instance.instanceToken);
    if (!sessions) return;
    let nextWake = Infinity;
    const now = Date.now();
    const pending = [...sessions]
      .filter(([, state]) => state.pendingHydration)
      .sort(
        ([, a], [, b]) =>
          Number(b.pendingHydration.activityObserved) - Number(a.pendingHydration.activityObserved)
      );
    for (const [sessionId, state] of pending) {
      const intent = state.pendingHydration;
      if (
        state.liveRevision !== intent.liveRevision ||
        (state.delivered && Number.isFinite(state.delivered.limit) && state.delivered.limit > 0)
      ) {
        state.pendingHydration = null;
        continue;
      }
      if (state.hydration || state.inFlight.size > 0) continue;
      if (state.undeliveredContext) {
        state.pendingHydration = null;
        state.hydration = deliverContextSample(
          instance.instanceToken,
          sessionId,
          state,
          state.undeliveredContext,
          instance.directory
        ).finally(() => {
          state.hydration = null;
          scheduleContextHydration(instance);
        });
        continue;
      }
      if (now < state.nextHydrationAt) {
        nextWake = Math.min(nextWake, state.nextHydrationAt);
        continue;
      }
      if (instance.historyRequests.size >= CONTEXT_HISTORY_MAX_CONCURRENT) continue;
      state.pendingHydration = null;
      startContextHydration(intent.rawId, instance, state, intent.activityObserved);
    }
    if (Number.isFinite(nextWake)) {
      instance.hydrationTimer = setTimeout(
        () => scheduleContextHydration(instance),
        Math.max(1, nextWake - Date.now())
      );
      instance.hydrationTimer.unref?.();
    }
  }

  function startContextHydration(rawId, instance, state, activityObserved) {
    const sessionId = normalizeSessionId(rawId);
    const liveRevision = state.liveRevision;
    const current = () =>
      !instance.disposed &&
      getContextState(instance.instanceToken, sessionId) === state &&
      state.liveRevision === liveRevision;
    const id = rawId.startsWith(sessionIdPrefix) ? rawId.slice(sessionIdPrefix.length) : rawId;
    state.nextHydrationAt = Date.now() + CONTEXT_HISTORY_RETRY_MS;
    // #1065: when the host listens on a wildcard address, per-call baseUrl keeps
    // the history read on loopback (see resolveLoopbackBaseUrl).
    const loopbackBaseUrl = resolveLoopbackBaseUrl(instance.client);
    // Defer SDK entry until after the current event enqueues its lifecycle
    // POST. Hydrated metadata must never race ahead of that session creation.
    state.hydration = readContextHistory(
      instance,
      (signal) =>
        current()
          ? instance.client.session.messages({
              ...(loopbackBaseUrl ? { baseUrl: loopbackBaseUrl } : {}),
              path: { id },
              query: { directory: instance.directory, limit: CONTEXT_HISTORY_LIMIT },
              signal,
            })
          : null,
      state
    )
      .then(async (result) => {
        if (!current()) return;
        const messages = Array.isArray(result) ? result : result?.data;
        if (!Array.isArray(messages)) return;
        // The SDK returns a chronological page. Use the message timestamp/id
        // to select the newest usable assistant, never the largest token sum
        // (compaction can reduce usage). Reject foreign/malformed identities.
        let latest = null;
        for (const message of messages.slice(-CONTEXT_HISTORY_LIMIT)) {
          const info = message?.info;
          if (
            info?.role !== "assistant" ||
            info.sessionID !== id ||
            typeof info.id !== "string" ||
            !info.id ||
            !Number.isFinite(info.time?.created) ||
            !(extractContextUsageUsed(info.tokens) > 0)
          )
            continue;
          if (
            !latest ||
            info.time.created > latest.time.created ||
            (info.time.created === latest.time.created && info.id > latest.id)
          )
            latest = info;
        }
        if (latest) {
          await handleContextUsageEvent(
            { type: "message.updated", properties: { info: latest } },
            instance,
            { liveRevision, activityObserved }
          );
        }
      })
      .catch(() => {
        // A missing/unsupported SDK route or a timeout leaves usage unknown.
        // A later resume signal may retry; errors never become lifecycle events.
        debugLog(`CTX history unavailable session=${sessionId}`);
      })
      .finally(() => {
        state.hydration = null;
        scheduleContextHydration(instance);
      });
    return state.hydration;
  }

  async function bootstrapContextUsage(instance) {
    if (
      AGENT_ID !== "opencode" ||
      !instance.directory ||
      typeof instance.client?.session?.list !== "function" ||
      typeof instance.client?.session?.messages !== "function"
    )
      return;
    const revision = instance.lifecycleRevision;
    const current = () => !instance.disposed && instance.lifecycleRevision === revision;
    // #1065: keep the bootstrap read on loopback for wildcard listen addresses.
    const loopbackBaseUrl = resolveLoopbackBaseUrl(instance.client);
    try {
      const result = await readContextHistory(instance, (signal) =>
        instance.client.session.list({
          ...(loopbackBaseUrl ? { baseUrl: loopbackBaseUrl } : {}),
          query: { directory: instance.directory, limit: CONTEXT_BOOTSTRAP_LIMIT, roots: true },
          signal,
        })
      );
      if (!current()) return;
      const sessions = Array.isArray(result) ? result : result?.data;
      if (!Array.isArray(sessions)) return;
      const candidates = sessions
        .filter(
          (info) =>
            typeof info?.id === "string" &&
            info.id.trim() &&
            info.id.trim() === info.id &&
            !info.parentID &&
            !info.time?.archived &&
            normalizeDirectoryOwnershipKey(info.directory) ===
              normalizeDirectoryOwnershipKey(instance.directory)
        )
        .sort((a, b) => (b.time?.updated || 0) - (a.time?.updated || 0))
        .slice(0, CONTEXT_BOOTSTRAP_LIMIT);
      for (const info of candidates) {
        if (!current()) break;
        // Existing state may own a pending selection, an active query or a
        // live sample. All pending work now belongs to the same scheduler.
        const id = normalizeSessionId(info.id);
        if (
          getContextState(instance.instanceToken, id) ||
          _sessionDirectoryById.has(id) ||
          _sessionInstanceDirectoryById.has(id)
        )
          continue;
        hydrateContextSession(info.id, instance, false);
      }
    } catch {
      // Hosts without this query contract retain event-driven hydration.
      debugLog("CTX bootstrap unavailable");
    }
  }

  // Handle v2 permission.asked event — see Phase 2 Spike in
  // docs/plans/plan-opencode-integration.md. Current wire payloads carry a
  // sessionID; legacy hosts may omit it, in which case we retain the existing
  // _lastSeenSessionId → _rootSessionId fallback.
  // Phase 1 dedup/state machine logic does not run for permission events — they
  // ride a parallel channel and never translate to a Clawd state transition.
  // Bound the duplicate-ask memory without deleting history: entries only
  // matter while a request is pending or shortly after it was resolved, so
  // dropping the oldest past the cap cannot resurrect a bubble.
  function rememberPermissionEvent(seen, requestId) {
    seen.add(requestId);
    if (seen.size > PERMISSION_SEEN_LIMIT) {
      const oldest = seen.values().next().value;
      if (oldest) seen.delete(oldest);
    }
  }

  function handlePermissionAsked(event, instance) {
    const p = (event && event.properties) || {};
    const requestId = p.id;
    if (!requestId) {
      debugLog(`PERM skip: no request id in permission.asked`);
      return;
    }
    if (_permissionAskedSeen.has(requestId)) {
      debugLog(`PERM skip duplicate ask req=${boundedPermissionRequestId(requestId)}`);
      return;
    }
    rememberPermissionEvent(_permissionAskedSeen, requestId);
    const sessionId = resolveSessionId(
      getEventSessionId(event),
      _lastSeenSessionId || _rootSessionId
    );
    const sessionDirectory = resolveSessionDirectory(sessionId).directory;
    _permissionTargetByRequestId.delete(requestId);
    _permissionTargetByRequestId.set(requestId, {
      client: instance.client,
      directory: sessionDirectory || instance.directory,
      sessionId,
    });
    // A permission can remain pending forever if the user closes its native
    // prompt. Keep the process-lifetime map bounded without deleting history.
    if (_permissionTargetByRequestId.size > 256) {
      const oldest = _permissionTargetByRequestId.keys().next().value;
      if (oldest) _permissionTargetByRequestId.delete(oldest);
    }
    postPermissionToClawd({
      agent_id: AGENT_ID,
      hook_source: HOOK_SOURCE,
      tool_name: p.permission || "unknown",
      tool_input: p.metadata || {},
      patterns: Array.isArray(p.patterns) ? p.patterns : [],
      always: Array.isArray(p.always) ? p.always : [],
      session_id: sessionId,
      request_id: requestId,
      server_url: instance.serverUrl, // debug only, not used for replies
      bridge_url: _bridgeUrl, // ← Clawd POSTs decisions here
      bridge_token: _bridgeTokenHex, // ← and authenticates with this
    });
  }

  function permissionShapeKeys(properties) {
    if (!properties || typeof properties !== "object" || Array.isArray(properties)) return [];
    return Object.keys(properties)
      .filter((key) => /^[A-Za-z0-9_.-]{1,64}$/.test(key))
      .slice(0, 12);
  }

  function boundedPermissionRequestId(value) {
    if (typeof value !== "string") return "(invalid)";
    // biome-ignore lint/suspicious/noControlCharactersInRegex: pre-existing
    const clean = value.replace(/[\u0000-\u001F\u007F-\u009F]/g, " ").trim();
    if (!clean) return "(empty)";
    return clean.length > 120 ? `${clean.slice(0, 119)}…` : clean;
  }

  // Current OpenCode/MiMo completion contract:
  // { sessionID, requestID, reply }. Older permissionID/response shapes belong
  // to a different upstream generation and intentionally fail closed.
  function handlePermissionReplied(event) {
    const properties =
      event && event.properties && typeof event.properties === "object" ? event.properties : {};
    const requestId =
      typeof properties.requestID === "string" && properties.requestID.trim()
        ? properties.requestID
        : null;
    if (!requestId) {
      debugLog(
        `PERM lifecycle skip reason=unsupported-shape keys=[${permissionShapeKeys(properties).join(",")}]`
      );
      return Promise.resolve(false);
    }

    const target = _permissionTargetByRequestId.get(requestId) || null;
    const targetSessionId = normalizeSessionId(target && target.sessionId);
    const eventSessionId = normalizeSessionId(properties.sessionID);
    const sessionId = targetSessionId || eventSessionId;
    const logRequestId = boundedPermissionRequestId(requestId);

    if (targetSessionId && eventSessionId && targetSessionId !== eventSessionId) {
      debugLog(
        `PERM lifecycle session mismatch req=${logRequestId} target=${boundedPermissionRequestId(targetSessionId)} event=${boundedPermissionRequestId(eventSessionId)}`
      );
    }

    // Native resolution makes the reverse bridge target stale immediately.
    // Delete before any network wait so a late Clawd click receives 404 and
    // never calls the host SDK a second time.
    _permissionTargetByRequestId.delete(requestId);

    if (!sessionId) {
      debugLog(`PERM lifecycle skip reason=missing-session req=${logRequestId}`);
      return Promise.resolve(false);
    }
    if (!_bridgeUrl || !_bridgeTokenHex) {
      debugLog(`PERM lifecycle skip reason=bridge-unavailable req=${logRequestId}`);
      return Promise.resolve(false);
    }

    return postPermissionToClawd(
      {
        agent_id: AGENT_ID,
        hook_source: HOOK_SOURCE,
        permission_event: "replied",
        session_id: sessionId,
        request_id: requestId,
        lifecycle_bridge_url: _bridgeUrl,
        lifecycle_bridge_token: _bridgeTokenHex,
      },
      { lifecycle: true }
    );
  }

  // Constant-time token comparison to thwart timing oracle attacks on the
  // bridge auth. Any local process can see 127.0.0.1 binds so the token is
  // the only thing keeping untrusted code from rubber-stamping tool calls.
  function verifyBridgeToken(headerValue) {
    if (!headerValue || !_bridgeTokenBuf) return false;
    const m = /^Bearer\s+([a-f0-9]+)$/i.exec(headerValue);
    if (!m) return false;
    let candidate;
    try {
      candidate = Buffer.from(m[1], "hex");
    } catch {
      return false;
    }
    if (candidate.length !== _bridgeTokenBuf.length) return false;
    try {
      return timingSafeEqual(candidate, _bridgeTokenBuf);
    } catch {
      return false;
    }
  }

  // #1065: turn the SDK's non-2xx `error` payload into a single-line, bounded
  // diagnostic. HeyApi sets `error` to the parsed body ({} for an empty body, an
  // object for JSON, a string for text), so the old `String(error)` degraded to
  // `[object Object]` and hid the real failure. Known string fields are redacted
  // on a best-effort basis, unrecognized objects expose only their key names,
  // and the bridge token is redacted verbatim. Percent-encoded credentials are
  // not decoded, so encoded secrets are not recognized.
  function boundedBridgeError(value) {
    const clean = String(value)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: pre-existing
      .replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return clean.length > 300 ? `${clean.slice(0, 299)}…` : clean;
  }

  // Read a property that may be a throwing getter without ever surfacing the
  // throw. undefined means "not readable".
  function safeRead(target, key) {
    try {
      return target == null ? undefined : target[key];
    } catch {
      return undefined;
    }
  }

  function safeErrorString(target, key) {
    const value = safeRead(target, key);
    if (value == null) return "";
    try {
      return typeof value === "string" ? value : String(value);
    } catch {
      return "";
    }
  }

  // #1065: upstream hosts and proxies can echo credentials, query strings or
  // userinfo, and Doctor uploads these logs without redaction, so strip them
  // before the text is logged or returned. The bridge token is never sent
  // upstream, but it is redacted too as defense in depth. Header keys may be
  // written with JSON/escaped quotes, so the separator tolerates quotes and
  // backslashes before `:` / `=`.
  function redactBridgeErrorText(value) {
    let text = String(value);
    if (_bridgeTokenHex) text = text.split(_bridgeTokenHex).join("[redacted]");
    text = text.replace(
      /\b(authorization|proxy-authorization|cookie|set-cookie)\b(["'\\]*\s*[:=]\s*)[^\r\n]*/gi,
      "$1$2[redacted]"
    );
    text = text.replace(/\b(Basic|Bearer|Digest)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]");
    text = text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, "$1[redacted]@");
    text = text.replace(/\?[^\s"'<>#]*=[^\s"'<>#]*/g, "?[redacted]");
    return text;
  }

  // #1065: bound before redacting so pathological inputs (many "?" without "=",
  // many "a." without "://") cannot drive the redaction regexes quadratic on the
  // host's event loop. Only the first 1024 chars are considered; when the input
  // is longer, the truncated tail segment (the trailing run with no whitespace)
  // is dropped so a secret split by the cut cannot be partially recognized, and
  // a trailing " [truncated]" marker records that the source was cut. The
  // remaining text is redacted and then capped at 300 chars for output.
  function normalizeBridgeText(value) {
    const raw = String(value);
    if (raw.length > 1024) {
      const bounded = raw.slice(0, 1024).replace(/\S*$/, "");
      return boundedBridgeError(`${redactBridgeErrorText(bounded)} [truncated]`);
    }
    return boundedBridgeError(redactBridgeErrorText(raw));
  }

  // #1065: a field name, stripped of control characters and capped at 40 chars.
  function boundedErrorKey(key) {
    const clean = String(key)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: pre-existing
      .replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return clean.length > 40 ? `${clean.slice(0, 39)}…` : clean;
  }

  function bridgeErrorDetail(error) {
    if (typeof error === "string") return error;
    if (error && typeof error === "object") {
      const data = safeRead(error, "data");
      const dataMessage = data && typeof data === "object" ? safeRead(data, "message") : undefined;
      if (typeof dataMessage === "string" && dataMessage) return dataMessage;
      const message = safeRead(error, "message");
      if (typeof message === "string" && message) return message;
      const tag = safeRead(error, "_tag");
      if (typeof tag === "string" && tag) return tag;
      const name = safeRead(error, "name");
      if (typeof name === "string" && name) return name;
      // An unrecognized object can hold arbitrary values under arbitrary keys,
      // and redaction regexes cannot recognize every spelling, so expose only
      // the key names (bounded) and never the values.
      let keys;
      try {
        keys = Object.keys(error);
      } catch {
        return "unserializable error body";
      }
      if (keys.length === 0) return "";
      return `unrecognized error body (keys: ${keys.slice(0, 5).map(boundedErrorKey).join(", ")})`;
    }
    return error == null ? "" : String(error);
  }

  function describeBridgeError(error, status, statusText) {
    const numericStatus = Number.isFinite(status) ? status : 0;
    try {
      const prefix = `HTTP ${numericStatus}${statusText ? ` ${statusText}` : ""}`;
      const detail = bridgeErrorDetail(error);
      const message = detail && detail.trim() ? detail : "empty response body";
      return normalizeBridgeText(`${prefix}: ${message}`);
    } catch {
      return `HTTP ${numericStatus}: unreadable error body`;
    }
  }

  // #1065: the transport itself failed (DNS, connection refused, socket reset).
  // Keep the thrown name/code so permission-debug.log shows a connection-layer
  // failure rather than an upstream error response.
  function describeBridgeThrow(err) {
    try {
      const parts = ["request failed:"];
      const name = safeRead(err, "name");
      const code = safeRead(err, "code");
      const message = safeRead(err, "message");
      if (name) parts.push(String(name));
      if (code) parts.push(String(code));
      if (message) parts.push(String(message));
      return normalizeBridgeText(parts.join(" "));
    } catch {
      return "request failed: unreadable error";
    }
  }

  // Handle POST /reply from Clawd. Reads { request_id, reply } and forwards to
  // the host via ctx.client._client.post(). The default TUI forwards in-process;
  // `serve` / `web` make this a real HTTP request to the host's listening
  // address, subject to the host process's HTTP_PROXY / NO_PROXY, so a wildcard
  // baseUrl is rewritten to loopback per call (resolveLoopbackBaseUrl). Return
  // 200 on success (the host's own route returned 2xx), 4xx on auth/shape
  // errors, 502 when the upstream call returns an error or throws — the error
  // body carries { ok:false, status, error } with the upstream status and a
  // readable message.
  async function handleBridgeRequest(req) {
    const url = new URL(req.url);
    if (req.method !== "POST" || url.pathname !== "/reply") {
      return new Response("not found", { status: 404 });
    }
    if (!verifyBridgeToken(req.headers.get("authorization"))) {
      debugLog(`BRIDGE auth fail from=${req.headers.get("x-forwarded-for") || "local"}`);
      return new Response("unauthorized", { status: 401 });
    }
    let body;
    try {
      body = await req.json();
    } catch {
      return new Response("bad json", { status: 400 });
    }
    const requestId = body && typeof body.request_id === "string" ? body.request_id : "";
    const reply = body && typeof body.reply === "string" ? body.reply : "";
    if (!requestId || !["once", "always", "reject"].includes(reply)) {
      debugLog(`BRIDGE bad payload requestId=${requestId} reply=${reply}`);
      return new Response("bad payload", { status: 400 });
    }
    const target = _permissionTargetByRequestId.get(requestId);
    if (!target || !target.client || !target.client._client) {
      debugLog(`BRIDGE no request target requestId=${requestId}`);
      return new Response("permission request not found", { status: 404 });
    }

    debugLog(`BRIDGE → ${AGENT_ID} permission reply requestId=${requestId} reply=${reply}`);
    // #1065: log only the target origin (no path/query) so a wildcard→loopback
    // rewrite is visible without leaking the full URL. On rewrite, include the
    // original origin so the log cannot be mistaken for a real localhost target.
    const configuredBaseUrl = readClientBaseUrl(target.client);
    const loopbackBaseUrl = resolveLoopbackBaseUrl(target.client);
    const targetOrigin = loopbackBaseUrl || configuredBaseUrl;
    if (targetOrigin) {
      try {
        const origin = new URL(targetOrigin).origin;
        const configuredOrigin =
          loopbackBaseUrl && configuredBaseUrl ? new URL(configuredBaseUrl).origin : null;
        debugLog(
          `BRIDGE reply target=${origin}${configuredOrigin ? ` (rewritten from ${configuredOrigin})` : ""}`
        );
      } catch {
        /* malformed config keeps the reply path */
      }
    }
    try {
      // HeyApi v1's raw client accepts the v2 route plus an explicit query.
      // The directory is intentionally explicit even though the originating
      // client also carries x-opencode-directory: this pins workspace routing
      // to the permission's owning Instance across multi-directory warmup.
      const result = await target.client._client.post({
        url: `/permission/${encodeURIComponent(requestId)}/reply`,
        ...(loopbackBaseUrl ? { baseUrl: loopbackBaseUrl } : {}),
        query: target.directory ? { directory: target.directory } : undefined,
        body: { reply },
        headers: { "Content-Type": "application/json" },
      });
      // HeyApi returns { data, error, request, response } by default. `error`
      // is only set on non-2xx responses; successful reply just has `data`.
      const status =
        result && result.response && Number.isFinite(result.response.status)
          ? result.response.status
          : 0;
      const statusText =
        result && result.response && typeof result.response.statusText === "string"
          ? result.response.statusText
          : "";
      const hasError = result && result.error != null;
      const errorText = hasError ? describeBridgeError(result.error, status, statusText) : "";
      debugLog(
        `BRIDGE reply done requestId=${requestId} status=${status} hasError=${hasError}${hasError ? ` error=${errorText}` : ""}`
      );
      if (hasError) {
        return new Response(JSON.stringify({ ok: false, status, error: errorText }), {
          status: 502,
          headers: { "Content-Type": "application/json" },
        });
      }
      _permissionTargetByRequestId.delete(requestId);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (err) {
      const throwText = describeBridgeThrow(err);
      debugLog(`BRIDGE reply THROW requestId=${requestId} status=0 error=${throwText}`);
      return new Response(JSON.stringify({ ok: false, status: 0, error: throwText }), {
        status: 502,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  function resetBridgeState() {
    _bridgeServer = null;
    _bridgeRuntime = "";
    _bridgeUrl = "";
    _bridgeTokenHex = "";
    _bridgeTokenBuf = null;
  }

  async function writeNodeBridgeResponse(res, response) {
    if (res.headersSent || res.destroyed) return;
    res.statusCode = response.status;
    for (const [name, value] of response.headers.entries()) {
      res.setHeader(name, value);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    res.end(bytes);
  }

  async function handleNodeBridgeRequest(req, res) {
    try {
      const requestUrl = new URL(req.url || "/", "http://127.0.0.1");
      const authorization = Array.isArray(req.headers.authorization)
        ? req.headers.authorization[0]
        : req.headers.authorization;

      // Reject unauthenticated POSTs before consuming a body. The shared Web
      // handler repeats this check so the Bun and Node paths have one security
      // boundary even if this fast path changes later.
      if (
        req.method === "POST" &&
        requestUrl.pathname === "/reply" &&
        !verifyBridgeToken(authorization)
      ) {
        await writeNodeBridgeResponse(res, new Response("unauthorized", { status: 401 }));
        req.resume();
        return;
      }

      const contentLength = Number(req.headers["content-length"] || 0);
      if (Number.isFinite(contentLength) && contentLength > BRIDGE_MAX_BODY_BYTES) {
        await writeNodeBridgeResponse(res, new Response("payload too large", { status: 413 }));
        req.resume();
        return;
      }

      const chunks = [];
      let size = 0;
      let tooLarge = false;
      for await (const chunk of req) {
        if (tooLarge) continue;
        size += chunk.length;
        if (size > BRIDGE_MAX_BODY_BYTES) {
          tooLarge = true;
          chunks.length = 0;
          continue;
        }
        chunks.push(chunk);
      }
      if (tooLarge) {
        await writeNodeBridgeResponse(res, new Response("payload too large", { status: 413 }));
        return;
      }

      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) {
          for (const item of value) headers.append(name, item);
        } else if (value !== undefined) {
          headers.set(name, value);
        }
      }
      const method = req.method || "GET";
      const init = { method, headers };
      if (method !== "GET" && method !== "HEAD" && size > 0) {
        init.body = Buffer.concat(chunks, size);
      }
      const response = await handleBridgeRequest(new Request(requestUrl, init));
      await writeNodeBridgeResponse(res, response);
    } catch (err) {
      debugLog(
        `BRIDGE node request THROW: ${normalizeBridgeText(safeErrorString(err, "message"))}`
      );
      if (!res.headersSent && !res.destroyed) {
        res.statusCode = 500;
        res.end("internal error");
      }
    }
  }

  function listenNodeBridge() {
    return new Promise((resolve, reject) => {
      const server = createHttpServer((req, res) => {
        void handleNodeBridgeRequest(req, res);
      });
      const onError = (err) => {
        server.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        server.on("error", (err) => {
          debugLog(`BRIDGE node server ERROR: ${err && err.message}`);
        });
        resolve(server);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen({ host: "127.0.0.1", port: 0 });
    });
  }

  // Start one reverse bridge on a random loopback port. OpenCode may initialize
  // the same factory concurrently for several directories, so every caller
  // awaits the same in-flight start before it publishes bridge coordinates.
  async function startBridge() {
    if (_bridgeServer && _bridgeUrl && _bridgeTokenBuf) return;
    if (_bridgeStartPromise) return _bridgeStartPromise;

    _bridgeStartPromise = (async () => {
      try {
        _bridgeTokenBuf = randomBytes(32);
        _bridgeTokenHex = _bridgeTokenBuf.toString("hex");
        if (typeof Bun !== "undefined" && Bun.serve) {
          _bridgeRuntime = "bun";
          _bridgeServer = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            fetch: handleBridgeRequest,
          });
        } else {
          _bridgeRuntime = "node";
          _bridgeServer = await listenNodeBridge();
        }
        const address =
          _bridgeRuntime === "bun" ? { port: _bridgeServer.port } : _bridgeServer.address();
        const port = address && typeof address === "object" ? address.port : null;
        if (!Number.isInteger(port) || port <= 0) throw new Error("bridge did not receive a port");
        _bridgeUrl = `http://127.0.0.1:${port}`;
        debugLog(
          `BRIDGE listening runtime=${_bridgeRuntime} on ${_bridgeUrl} (token ${_bridgeTokenHex.slice(0, 8)}…)`
        );
      } catch (err) {
        debugLog(`BRIDGE start THROW: ${err && err.message}`);
        if (
          _bridgeRuntime === "node" &&
          _bridgeServer &&
          typeof _bridgeServer.close === "function"
        ) {
          try {
            _bridgeServer.close();
          } catch {}
        }
        resetBridgeState();
      }
    })();

    try {
      await _bridgeStartPromise;
    } finally {
      _bridgeStartPromise = null;
    }
  }

  async function closeBridgeForTest() {
    if (_bridgeStartPromise) await _bridgeStartPromise;
    const server = _bridgeServer;
    const runtime = _bridgeRuntime;
    resetBridgeState();
    if (!server) return;
    if (runtime === "bun") {
      if (typeof server.stop === "function") server.stop(true);
      return;
    }
    if (typeof server.close !== "function") return;
    await new Promise((resolve) => server.close(() => resolve()));
  }

  // Plugin entrypoint (the host loads this via the entry's default export).
  const plugin = async (ctx) => {
    // #1026 orphan inert gate: must run before every side effect (log reset,
    // PID walk, bridge startup, handler registration). Returns an empty
    // handler object so a stale managed copy can never emit state/permission.
    const managedGate = evaluateManagedLayoutGate(CORE_META_URL, {
      agentId: AGENT_ID,
      pluginDirName: HOOK_SOURCE,
    });
    if (managedGate.mode === "inert") {
      return { dispose: async () => {}, event: async () => {} };
    }
    resetDebugLog();
    const instanceServerUrl = normalizeServerUrl(ctx && ctx.serverUrl);
    const instanceClient = ctx && ctx.client ? ctx.client : null;
    const instanceDirectory =
      ctx && typeof ctx.directory === "string" && ctx.directory.trim() ? ctx.directory : "";
    const instanceToken = registerInstanceDirectory(instanceDirectory);
    const contextInstance = {
      attachUrl: resolveOpencodeServeAttachUrl(AGENT_ID, process.argv, ctx && ctx.serverUrl),
      client: instanceClient,
      instanceToken,
      directory: instanceDirectory,
      historyRequests: new Set(),
      lifecycleRevision: 0,
      disposed: false,
      hydrationTimer: null,
      hydrationDrainQueued: false,
    };
    let instanceDisposed = false;
    debugLog(
      `INIT directory=${instanceDirectory} serverUrl=${instanceServerUrl} pid=${process.pid} hasClient=${!!instanceClient}`
    );
    // Sync init blocks the TUI boot path; later POSTs hit the cached result.
    getStablePid();
    await startBridge();
    // Never await SDK requests during plugin initialization: the host router
    // may itself be waiting for this initializer to return.
    queueMicrotask(() => {
      void bootstrapContextUsage(contextInstance);
    });

    function disposeInstance(event) {
      if (instanceDisposed) return;
      instanceDisposed = true;
      contextInstance.disposed = true;
      cancelInstanceQuestions(contextInstance);
      clearTimeout(contextInstance.hydrationTimer);
      contextInstance.hydrationTimer = null;
      for (const controller of contextInstance.historyRequests) controller.abort();
      cleanupSessionDirectory(event, "before-send", instanceDirectory, instanceToken);
      unregisterInstanceDirectory(instanceToken);
    }

    return {
      // Newer hosts invoke dispose() instead of delivering the legacy event.
      dispose: async () =>
        disposeInstance({
          type: "server.instance.disposed",
          properties: { directory: instanceDirectory },
        }),
      event: async ({ event }) => {
        try {
          if (!event || typeof event.type !== "string") return;
          if (instanceDisposed) return;

          if (event.type === "question.replied" || event.type === "question.rejected") {
            const p = event.properties;
            if (p && typeof p.requestID === "string" && typeof p.sessionID === "string") {
              const target = _questionsById.get(p.requestID);
              if (
                event.type === "question.replied" &&
                target?.request.sessionID === p.sessionID &&
                Array.isArray(p.answers)
              )
                target.observedNativeReply = p.answers;
              settleQuestion(p.requestID, p.sessionID);
            }
            return;
          }
          if (event.type === "question.asked") {
            startQuestion(event, contextInstance);
            return;
          }
          if (
            event.type === "session.deleted" ||
            event.type === "session.error" ||
            event.type === "session.idle"
          ) {
            const rawId = getEventSessionId(event);
            if (rawId)
              cancelInstanceQuestions(
                contextInstance,
                rawId.replace(new RegExp(`^${AGENT_ID}:`), "")
              );
          }

          // Completion is cleanup-only. Handle it before session-directory and
          // root/last-seen capture so a standalone permission.replied cannot
          // pollute the fallback used by a later legacy permission.asked.
          if (event.type === "permission.replied") {
            void handlePermissionReplied(event);
            return;
          }

          // Phase 3: capture the root session on first sighting. Any later
          // sessionID is a subtask spawned by the parent's `task` tool, and
          // its session.idle will be downgraded to SessionEnd in translateEvent.
          // The session ID may be in event.properties.sessionID (most events)
          // or event.sessionID (session.created in some runtimes).
          const sid = getEventSessionId(event);

          // #796: lifecycle info is the only authoritative session-directory
          // source. Capture before translate/drop because session.updated does
          // not map to a Clawd state and info-only deleted events need its id.
          if (event.type === "server.instance.disposed") {
            disposeInstance(event);
            // Instance disposal is cleanup-only. Some host versions may attach
            // a session id, but it must never revive fallback pointers or
            // synthesize a SessionEnd for that (possibly unrelated) session.
            return;
          }
          if (event.type === "session.created" || event.type === "session.deleted") {
            contextInstance.lifecycleRevision += 1;
          }
          captureSessionDirectory(event);
          captureSessionInstanceDirectory(event, instanceDirectory);
          if (AGENT_ID === "opencode" && sid) {
            const key = normalizeSessionId(sid);
            const directory = resolveSessionDirectory(key).directory;
            if (
              normalizeDirectoryOwnershipKey(directory) ===
                normalizeDirectoryOwnershipKey(instanceDirectory) &&
              normalizeDirectoryOwnershipKey(instanceDirectory)
            ) {
              _attachTargetBySession.set(key, {
                url: contextInstance.attachUrl,
                instance: contextInstance,
              });
            }
          }
          captureSessionTitle(event);

          if (sid && !_rootSessionId) {
            _rootSessionId = sid;
            debugLog(`ROOT session captured id=${sid}`);
          }
          if (sid) _lastSeenSessionId = sid;

          // Phase 3 headless: on session.created, read parentID from
          // event.properties.info.parentID (opencode SDK ≥1.15.13) and store
          // in _sessionParentById. Child sessions get headless: true in
          // buildStateBody().
          if (event.type === "session.created" && sid) {
            // A reused session ID is a new context generation. Invalidate any
            // old provider lookup still completing for the prior incarnation.
            resetContextSession(sid, instanceToken);
            const parentID = getEventParentSessionId(event);
            if (parentID) {
              // Store with normalized keys so lookups from buildStateBody()
              // (which uses clawdSessionId = normalizeSessionId(sessionId))
              // match consistently regardless of raw vs prefixed form.
              const normChild = normalizeSessionId(sid);
              const normParent = normalizeSessionId(parentID);
              if (normChild && normParent) {
                _sessionParentById.set(normChild, normParent);
                debugLog(`CHILD session id=${normChild} parentId=${normParent}`);
              }
            }
          }

          // permission.asked rides a parallel channel and shares a request FIFO
          // with permission.replied. Clawd replies through the reverse bridge
          // only when its own bubble wins the race.
          if (event.type === "permission.asked") {
            handlePermissionAsked(event, {
              client: instanceClient,
              directory: instanceDirectory,
              serverUrl: instanceServerUrl,
            });
            return;
          }

          // #830: message.updated (turn-finished summary update) carries the
          // session message on event.properties.info, whose assistant tokens
          // hold the session-level totals. Forward as a metadata-only
          // contextUsage POST (same dedup/no-decision semantics as the
          // agents/antigravity plugin path). The event itself never maps to a
          // Clawd state transition.
          if (event.type === "message.updated") {
            handleContextUsageEvent(event, { client: instanceClient, instanceToken });
            return;
          }

          const mapped = translateEvent(event);
          if (mapped?.event !== "SessionEnd") hydrateContextUsage(event, contextInstance);
          if (!mapped) {
            // Log ignored session.* events only — they are low-frequency and
            // occasionally useful for diagnosis. message.part.updated ignores
            // are skipped because they would trigger a sync fsync on every
            // text/reasoning/step streaming update (tens per session).
            if (event.type.startsWith("session.")) {
              const statusType =
                event.properties && event.properties.status && event.properties.status.type;
              debugLog(`IGNORE ${event.type}${statusType ? ` status=${statusType}` : ""}`);
            }
            return;
          }
          if (shouldDropMappedEventWithoutSessionId(event, mapped)) {
            debugLog(`DROP ${event.type} event=${mapped.event} reason=no-session-id`);
            return;
          }

          const sessionId = resolveSessionId(
            getEventSessionId(event),
            _lastSeenSessionId || _rootSessionId
          );

          debugLog(`MAP ${event.type} → state=${mapped.state} event=${mapped.event}`);
          sendState(mapped.state, mapped.event, sessionId, mapped.identity);
          // Unified cleanup happens only after postStateToClawd synchronously
          // snapshots the final SessionEnd body. This preserves cwd, title and
          // child/headless ownership while the queued network delivery waits.
          cleanupSessionDirectory(event, "after-send", instanceDirectory, instanceToken);
        } catch (err) {
          debugLog(`ERROR in event hook: ${err && err.message}`);
        }
      },
    };
  };

  // Expose test internals on the returned function rather than anywhere the
  // ENTRY module's namespace could see — see the note on __testInternals and
  // issue #413. Non-enumerable as hygiene: it's a private test backdoor,
  // never part of the plugin surface.
  Object.defineProperty(plugin, "__test", { value: __testInternals });

  return plugin;
}
