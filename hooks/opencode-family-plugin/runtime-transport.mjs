// Shared runtime plumbing for opencode-family V1 and V2 plugin factories:
//   - runtime.json port discovery and owner-only permission-port validation
//   - batched async debug logging
//   - parameterized per-session HTTP /state post delivery & coalescing queue
//   - shared model context-limit lookup & caching helpers

import { promises as fsp, lstatSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { homedir, platform } from "os";
import { join } from "path";

export const SERVER_PORTS = [23333, 23334, 23335, 23336, 23337];
export const STATE_PATH = "/state";
export const CLAWD_SERVER_HEADER = "x-clawd-server";
export const CLAWD_SERVER_ID = "clawd-on-desk";
export const CLAWD_METADATA_ACCEPTED_HEADER = "x-clawd-metadata-accepted";
// Provider limit lookups are in-process HTTP roundtrips to the host's own
// server; cache positive model limits so per-message resolution never spams
// the host router (60s TTL matches antigravity-context-usage.js).
export const CONTEXT_LIMIT_CACHE_MS = 60 * 1000;
// Fire-and-forget: the IIFE never blocks the event hook's return value, so a
// generous timeout is safe. 200ms was too tight when Clawd's IPC roundtrip
// (main -> renderer -> main) ran under load and silently timed out.
export const POST_TIMEOUT_MS = 1000;
// Keep one in-flight request plus a bounded pending suffix for each session.
export const STATE_POST_MAX_PENDING = 32;

export function getDefaultClawdDir() {
  return join(homedir(), ".clawd");
}

export function getDefaultRuntimeConfigPath() {
  return join(getDefaultClawdDir(), "runtime.json");
}

// Runtime-port readers are shared verbatim by the v1 event-hook runtime and the
// v2 service runtime. Any change here must keep satisfying the
// opencode-family-core.test.js owner-only / live-owner fail-closed matrix.
export function normalizeLocalPort(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !/^[1-9][0-9]{0,4}$/.test(value)))
    return null;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

export function readRuntimePort(runtimeConfigPath = getDefaultRuntimeConfigPath()) {
  try {
    const raw = JSON.parse(readFileSync(runtimeConfigPath, "utf8"));
    const port = normalizeLocalPort(raw && raw.port);
    if (raw?.app === CLAWD_SERVER_ID && port) return port;
  } catch {}
  return null;
}

// Permission payloads contain the one-time reverse-bridge bearer token (v1)
// and an awaited blocking decision (v2). A full port scan is acceptable for
// state telemetry, but must never disclose either to an arbitrary listener
// which merely copies Clawd's static response header. Pin permission delivery
// to the runtime identity written by a live Clawd process, and require
// owner-only bytes on POSIX.
export function readPermissionRuntimePort(runtimeConfigPath = getDefaultRuntimeConfigPath()) {
  try {
    const stats = lstatSync(runtimeConfigPath);
    if (!stats.isFile() || stats.isSymbolicLink()) return null;
    if (platform() !== "win32") {
      if (typeof process.getuid === "function" && stats.uid !== process.getuid()) return null;
      if ((stats.mode & 0o077) !== 0) return null;
    }

    const raw = JSON.parse(readFileSync(runtimeConfigPath, "utf8"));
    const port = normalizeLocalPort(raw && raw.port);
    const ownerPid = raw && raw.ownerPid;
    if (raw?.app !== CLAWD_SERVER_ID) return null;
    if (!port) return null;
    if (!Number.isInteger(ownerPid) || ownerPid <= 0) return null;
    try {
      process.kill(ownerPid, 0);
    } catch (err) {
      // EPERM still proves that a process owns the PID; ESRCH/unknown does
      // not prove the runtime writer is alive, so fail closed.
      if (!err || err.code !== "EPERM") return null;
    }
    return port;
  } catch {}
  return null;
}

// Yield the cache before reading disk. A failed cached request resumes here,
// rereads runtime in the SAME delivery, then scans only the legacy ports.
export function* localPortCandidates(cached, runtimeConfigPath = getDefaultRuntimeConfigPath()) {
  const seen = new Set();
  const first = normalizeLocalPort(cached);
  if (first) {
    seen.add(first);
    yield first;
  }
  for (const port of [readRuntimePort(runtimeConfigPath), ...SERVER_PORTS]) {
    if (port && !seen.has(port)) {
      seen.add(port);
      yield port;
    }
  }
}

export function getPortCandidates(cachedPort, runtimeConfigPath = getDefaultRuntimeConfigPath()) {
  return localPortCandidates(cachedPort, runtimeConfigPath);
}

export function getPermissionPortCandidates(runtimeConfigPath = getDefaultRuntimeConfigPath()) {
  const port = readPermissionRuntimePort(runtimeConfigPath);
  return port ? [port] : [];
}

// Batched async debug logger (libuv threadpool) so even a burst of MAP/SEND/POST
// lines from a single event tick never blocks the host TUI main thread.
export function createDebugLogger(debugLogPath, clawdDir = getDefaultClawdDir()) {
  const buffer = [];
  let flushing = false;

  function scheduleFlush() {
    if (flushing || buffer.length === 0) return;
    flushing = true;
    setImmediate(async () => {
      const chunk = buffer.join("");
      buffer.length = 0;
      try {
        await fsp.appendFile(debugLogPath, chunk, "utf8");
      } catch {}
      flushing = false;
      if (buffer.length > 0) scheduleFlush();
    });
  }

  function debugLog(msg) {
    buffer.push(`[${new Date().toISOString()}] ${msg}\n`);
    scheduleFlush();
  }

  function resetDebugLog() {
    try {
      mkdirSync(clawdDir, { recursive: true });
      writeFileSync(debugLogPath, "", "utf8");
    } catch {}
  }

  // Test-only observability for the already-asynchronous debug writer.
  function flushDebugLog() {
    return new Promise((resolve) => {
      const check = () => {
        if (!flushing && buffer.length === 0) {
          resolve();
          return;
        }
        setImmediate(check);
      };
      check();
    });
  }

  return { debugLog, resetDebugLog, flushDebugLog };
}

export function isReplaceableStateSnapshot(snapshot) {
  const body = snapshot && snapshot.body;
  // Replaceable = visual-only repeats a newer snapshot can supersede. Tool
  // lifecycle events are deliberately absent: coalescing them would silently
  // drop tool calls that recap counts.
  return (
    !!body && body.metadata_only !== true && ["UserPromptSubmit", "PreCompact"].includes(body.event)
  );
}

export function isMetadataStateSnapshot(snapshot) {
  return !!(snapshot && snapshot.body && snapshot.body.metadata_only === true);
}

export function metadataFieldKinds(snapshot) {
  const body = snapshot && snapshot.body;
  if (!body || body.metadata_only !== true) return new Set();
  const kinds = new Set();
  if (Object.hasOwn(body, "session_title")) kinds.add("title");
  if (Object.hasOwn(body, "context_usage")) kinds.add("context");
  return kinds;
}

export function refreshSnapshotPayload(snapshot) {
  snapshot.payload = JSON.stringify(snapshot.body);
  return snapshot;
}

export function pruneStaleContextSnapshot(snapshot) {
  if (!snapshot.contextIsCurrent || snapshot.contextIsCurrent()) return true;
  delete snapshot.body.context_usage;
  snapshot.contextIsCurrent = null;
  snapshot.waiters = (snapshot.waiters || []).filter((waiter) => {
    if (!waiter.kinds.has("context")) return true;
    waiter.resolve(false);
    return false;
  });
  refreshSnapshotPayload(snapshot);
  // A title may share this queued POST. Drop only the stale context field
  // and its acknowledgement waiter, not the independent title update.
  return metadataFieldKinds(snapshot).size > 0;
}

// Parameterized per-session HTTP /state post delivery & coalescing queue.
// Supports both V1 semantics (metadata-acceptance header checks, stale-context
// pruning, per-waiter boolean completion, metadata-preferential overflow
// eviction, and _statePostTailBySession tracking) and V2 semantics (void
// settlement, in-place metadata merge, FIFO overflow eviction).
export function createStatePostTransport({
  runtimeConfigPath = getDefaultRuntimeConfigPath(),
  getCachedPort,
  setCachedPort,
  debugLog,
  normalizeSessionId,
  defaultSessionId,
  createSnapshot,
  maxPending = STATE_POST_MAX_PENDING,
  checkMetadataAccepted = false,
  pruneStaleContext = false,
  settleWithBoolean = true,
  mergeMetadataInPlace = false,
  evictMetadataFirst = true,
  statePostQueueBySession = new Map(),
  statePostTailBySession = null,
  logStartAndElapsed = true,
}) {
  function getPortCandidatesForTransport() {
    return getPortCandidates(getCachedPort(), runtimeConfigPath);
  }

  function getPermissionPortCandidatesForTransport() {
    return getPermissionPortCandidates(runtimeConfigPath);
  }

  async function deliverPost(urlPath, snapshot) {
    const candidates =
      urlPath === "/permission"
        ? getPermissionPortCandidatesForTransport()
        : getPortCandidatesForTransport();
    if (logStartAndElapsed) {
      debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} cwdSource=${snapshot.cwdSource} start`);
    }

    for (const port of candidates) {
      if (pruneStaleContext && urlPath === STATE_PATH && !pruneStaleContextSnapshot(snapshot)) {
        return { recognized: false, metadataAccepted: false };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
      const t0 = Date.now();
      try {
        const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: snapshot.payload,
          signal: controller.signal,
        });
        const elapsed = Date.now() - t0;
        const header = res.headers.get(CLAWD_SERVER_HEADER);
        const metadataAccepted =
          header === CLAWD_SERVER_ID && res.headers.get(CLAWD_METADATA_ACCEPTED_HEADER) === "1";
        if (logStartAndElapsed) {
          debugLog(
            `POST[${snapshot.reqId}] ${snapshot.logTag} port=${port} status=${res.status} header=${header} metadataAccepted=${metadataAccepted} elapsed=${elapsed}ms`
          );
        }
        // Port range is unprivileged so another app could answer — require the
        // Clawd identity header before trusting the response.
        if (header === CLAWD_SERVER_ID) {
          setCachedPort(port);
          try {
            await res.text();
          } catch {}
          if (logStartAndElapsed) {
            debugLog(
              `POST[${snapshot.reqId}] ${snapshot.logTag} OK port=${port} metadataAccepted=${metadataAccepted}`
            );
          } else {
            debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} OK port=${port}`);
          }
          return { recognized: true, metadataAccepted };
        }
      } catch (err) {
        const elapsed = Date.now() - t0;
        if (logStartAndElapsed) {
          debugLog(
            `POST[${snapshot.reqId}] ${snapshot.logTag} port=${port} ERR ${err && err.name}/${err && err.message} elapsed=${elapsed}ms`
          );
        } else {
          debugLog(
            `POST[${snapshot.reqId}] ${snapshot.logTag} port=${port} ERR ${err && err.name}/${err && err.message}`
          );
        }
      } finally {
        clearTimeout(timer);
      }
    }
    // All candidates failed — drop the cache so next call re-reads runtime.json.
    setCachedPort(null);
    debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} EXHAUSTED all candidates failed`);
    return { recognized: false, metadataAccepted: false };
  }

  function attachCompletion(snapshot) {
    let resolve;
    snapshot.completion = new Promise((done) => {
      resolve = done;
    });
    snapshot.waiters = [{ resolve, kinds: metadataFieldKinds(snapshot) }];
    return snapshot;
  }

  function settleSnapshot(snapshot, delivered) {
    if (!snapshot || snapshot.settled) return;
    snapshot.settled = true;
    for (const waiter of snapshot.waiters || []) {
      if (settleWithBoolean) waiter.resolve(delivered);
      else waiter.resolve();
    }
    snapshot.waiters = [];
  }

  function mergeQueuedMetadataSnapshot(existing, incoming) {
    const incomingKinds = metadataFieldKinds(incoming);
    if (!incomingKinds.has("context")) incoming.contextIsCurrent = existing.contextIsCurrent;
    const mergedBody = { ...existing.body, ...incoming.body };
    incoming.body = mergedBody;
    refreshSnapshotPayload(incoming);

    const retained = [];
    for (const waiter of existing.waiters || []) {
      const superseded = [...incomingKinds].some((kind) => waiter.kinds.has(kind));
      if (superseded) {
        if (settleWithBoolean) waiter.resolve(false);
        else waiter.resolve();
      } else {
        retained.push(waiter);
      }
    }
    incoming.waiters = [...retained, ...(incoming.waiters || [])];
    existing.waiters = [];
    return incoming;
  }

  function createQueue(sessionId) {
    let resolve;
    const settled = new Promise((done) => {
      resolve = done;
    });
    const queue = {
      active: null,
      pending: [],
      settled,
      resolve,
      draining: false,
    };
    statePostQueueBySession.set(sessionId, queue);
    if (statePostTailBySession) statePostTailBySession.set(sessionId, settled);
    return queue;
  }

  function makeRoom(queue, incoming) {
    if (queue.pending.length < maxPending) return;
    let index = 0;
    if (evictMetadataFirst) {
      const incomingMetadata = isMetadataStateSnapshot(incoming);
      index = incomingMetadata
        ? queue.pending.findIndex((snapshot) => isMetadataStateSnapshot(snapshot))
        : queue.pending.findIndex(
            (snapshot) => isReplaceableStateSnapshot(snapshot) || isMetadataStateSnapshot(snapshot)
          );
      if (index < 0) index = 0;
    }
    const [dropped] = queue.pending.splice(index, 1);
    settleSnapshot(dropped, false);
    debugLog(
      `POST[${incoming.reqId}] ${incoming.logTag} overflow=dropped-old req=${dropped.reqId}`
    );
  }

  async function drainQueue(sessionId, queue) {
    let allRecognized = true;
    while (queue.pending.length > 0 || (queue.active && queue.active.done)) {
      if (queue.active && queue.active.done) {
        await queue.active.done;
        continue;
      }
      const snapshot = queue.pending.shift();
      queue.active = snapshot;
      let snapshotSucceeded = false;
      try {
        const result = await deliverPost(STATE_PATH, snapshot);
        const transportSucceeded = result.recognized;
        snapshotSucceeded =
          checkMetadataAccepted && isMetadataStateSnapshot(snapshot)
            ? result.recognized && result.metadataAccepted
            : result.recognized;
        snapshot.ok = snapshotSucceeded;
        if (!transportSucceeded) allRecognized = false;
      } catch (err) {
        allRecognized = false;
        snapshot.ok = false;
        debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} UNCAUGHT ${err && err.message}`);
      } finally {
        queue.active = null;
        settleSnapshot(snapshot, snapshotSucceeded);
      }
    }

    queue.draining = false;
    if (statePostQueueBySession.get(sessionId) === queue) {
      statePostQueueBySession.delete(sessionId);
    }
    if (statePostTailBySession && statePostTailBySession.get(sessionId) === queue.settled) {
      statePostTailBySession.delete(sessionId);
    }
    queue.resolve(allRecognized);
  }

  function postStateToClawd(body, contextDirectory, contextIsCurrent = null) {
    const sessionId = normalizeSessionId(body && body.session_id) || defaultSessionId;
    const snapshot = attachCompletion(createSnapshot(body, contextDirectory));
    snapshot.contextIsCurrent = contextIsCurrent;
    const replaceable = isReplaceableStateSnapshot(snapshot);
    const metadata = isMetadataStateSnapshot(snapshot);
    const terminal = !!body && body.event === "SessionEnd";
    let queue = statePostQueueBySession.get(sessionId);

    if (!queue) queue = createQueue(sessionId);

    const activeTerminal = !!(
      queue.active &&
      queue.active.body &&
      queue.active.body.event === "SessionEnd"
    );
    const queuedTerminal = queue.pending.some(
      (entry) => entry.body && entry.body.event === "SessionEnd"
    );
    if (!terminal && (activeTerminal || queuedTerminal)) {
      settleSnapshot(snapshot, false);
      debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} dropped=after-terminal`);
      return snapshot.completion;
    }

    if (terminal) {
      for (const pending of queue.pending.splice(0)) settleSnapshot(pending, false);
      queue.pending.push(snapshot);
      debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} coalesced=terminal`);
    } else {
      const last = queue.pending.at(-1);
      if (metadata && isMetadataStateSnapshot(last)) {
        if (mergeMetadataInPlace) {
          Object.assign(last.body, snapshot.body);
          refreshSnapshotPayload(last);
          settleSnapshot(snapshot, false);
          debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} coalesced=metadata-fields`);
          return snapshot.completion;
        }
        queue.pending[queue.pending.length - 1] = mergeQueuedMetadataSnapshot(last, snapshot);
        debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} coalesced=metadata-fields`);
      } else if (replaceable && isReplaceableStateSnapshot(last)) {
        settleSnapshot(last, false);
        queue.pending[queue.pending.length - 1] = snapshot;
        debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} coalesced=latest-state`);
      } else {
        makeRoom(queue, snapshot);
        queue.pending.push(snapshot);
      }
    }

    if (!queue.draining) {
      queue.draining = true;
      void drainQueue(sessionId, queue);
    }
    return snapshot.completion;
  }

  return {
    getPortCandidates: getPortCandidatesForTransport,
    getPermissionPortCandidates: getPermissionPortCandidatesForTransport,
    deliverPost,
    postStateToClawd,
  };
}

export function extractModelContextLimit(model) {
  return model && model.limit && Number.isFinite(model.limit.context) && model.limit.context > 0
    ? model.limit.context
    : null;
}

export function unwrapProviderListResult(result) {
  // The default SDK client returns { data, request, response }. A caller
  // using responseStyle:"data" receives the payload directly, so unwrap
  // only an object-valued data field before inspecting provider fields.
  if (
    result &&
    typeof result === "object" &&
    !Array.isArray(result) &&
    result.data &&
    typeof result.data === "object" &&
    !Array.isArray(result.data)
  ) {
    return result.data;
  }
  return result;
}

export function normalizeProviderListResult(result) {
  const payload = unwrapProviderListResult(result);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  if (Array.isArray(payload.all)) return payload.all;
  if (Array.isArray(payload.providers)) return payload.providers;
  return null;
}

// V1 per-client WeakMap TTL + lookupGeneration context-limit resolver.
export function createClientContextLimitResolver({
  resolveLoopbackBaseUrl,
  debugLog,
  cacheByClient = new WeakMap(),
  cacheTtlMs = CONTEXT_LIMIT_CACHE_MS,
}) {
  function getContextLimitCache(client) {
    if (!client || (typeof client !== "object" && typeof client !== "function")) return null;
    let cache = cacheByClient.get(client);
    if (!cache) {
      cache = new Map();
      cacheByClient.set(client, cache);
    }
    return cache;
  }

  async function resolveContextLimit(providerID, modelID, client) {
    if (
      !modelID ||
      !client ||
      typeof client.provider !== "object" ||
      typeof client.provider.list !== "function"
    ) {
      return null;
    }
    const cache = getContextLimitCache(client);
    if (!cache) return null;
    const cacheKey = `${providerID || ""}::${modelID}`;
    const cached = cache.get(cacheKey);
    if (
      cached &&
      Number.isFinite(cached.limit) &&
      cached.limit > 0 &&
      Date.now() - cached.at < cacheTtlMs
    ) {
      return cached.limit;
    }
    const lookupGeneration = Number.isSafeInteger(cached && cached.lookupGeneration)
      ? cached.lookupGeneration + 1
      : 1;
    cache.set(cacheKey, {
      limit: Number.isFinite(cached && cached.limit) && cached.limit > 0 ? cached.limit : null,
      at: Number.isFinite(cached && cached.at) ? cached.at : 0,
      lookupGeneration,
    });
    let limit = null;
    try {
      const loopbackBaseUrl = resolveLoopbackBaseUrl(client);
      const providers = normalizeProviderListResult(
        loopbackBaseUrl
          ? await client.provider.list({ baseUrl: loopbackBaseUrl })
          : await client.provider.list()
      );
      if (Array.isArray(providers)) {
        const provider = (providerID && providers.find((p) => p && p.id === providerID)) || null;
        const models = provider && provider.models;
        let model = null;
        if (Array.isArray(models)) {
          model = models.find((m) => m && m.id === modelID) || null;
        } else if (models && typeof models.get === "function") {
          model = models.get(modelID) || null;
        } else if (models) {
          model = models[modelID] || null;
        }
        limit = extractModelContextLimit(model);
      }
    } catch (err) {
      debugLog(`CTX limit THROW provider=${providerID} model=${modelID} msg=${err && err.message}`);
    }
    if (Number.isFinite(limit) && limit > 0) {
      const current = cache.get(cacheKey);
      if (current && current.lookupGeneration === lookupGeneration) {
        cache.set(cacheKey, { limit, at: Date.now(), lookupGeneration });
      }
    }
    return limit;
  }

  return { getContextLimitCache, resolveContextLimit };
}

// V2 flat model-registry context-limit resolver with positive-only caching.
export function createRegistryModelLimitResolver({ listModels, debugLog, cache = new Map() }) {
  function modelKey(model) {
    return `${model.providerID || ""}\u0000${model.modelID}`;
  }

  function getCachedModelLimit(model) {
    if (!model || !model.modelID) return null;
    const value = cache.get(modelKey(model));
    return value == null ? null : value;
  }

  async function resolveModelLimit(model) {
    if (!model || !model.modelID) return null;
    const key = modelKey(model);
    if (cache.has(key)) return cache.get(key);
    let limit = null;
    try {
      const registry = await listModels();
      const models = Array.isArray(registry) ? registry : (registry && registry.data) || [];
      const match = models.find(
        (entry) =>
          entry &&
          (entry.id === model.modelID || entry.modelID === model.modelID) &&
          (!model.providerID || entry.providerID === model.providerID)
      );
      limit = extractModelContextLimit(match);
    } catch (err) {
      debugLog(`CTX limit lookup failed: ${err && err.message}`);
    }
    // Misses are not cached: a later registry reload may resolve the model.
    if (limit == null) return null;
    cache.set(key, limit);
    return limit;
  }

  return { cache, getCachedModelLimit, resolveModelLimit };
}
