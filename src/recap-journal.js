"use strict";

const fs = require("fs");
const path = require("path");
const { StringDecoder } = require("string_decoder");
const { isValidCodexProfileId } = require("./codex-profiles");
const { createCanonicalRecapEvent } = require("./recap-event");
const { getMetricSupport } = require("./recap-metrics");
const {
  addLocalDays,
  compareLocalDates,
  freezeLocalTime,
  getSystemTimeZone,
  isValidTimeZone,
  parseLocalDate,
} = require("./recap-time");
const { EVENT_RETENTION_DAYS } = require("./recap-store");

const MAX_PERSISTED_RECORD_BYTES = 2048;
const DEFAULT_FLUSH_DELAY_MS = 30;
const DEFAULT_FLUSH_BATCH_COUNT = 64;
const DEFAULT_FLUSH_BATCH_BYTES = 64 * 1024;
const DEFAULT_MAX_PENDING_LINES = 10000;
const DEFAULT_MAX_PENDING_BYTES = 8 * 1024 * 1024;
// Bounds on one startup reconciliation. The async reader hands each accepted
// record to its caller instead of collecting them, so these cap the read and
// compute work and the size of the dedupe key tables. The record cap is the
// only guard against floods of blank or corrupt lines, which are short enough
// to fit many more under the byte cap.
const MAX_RETAINED_RESTORE_BYTES = 256 * 1024 * 1024;
const MAX_RETAINED_RESTORE_RECORDS = 1000000;
const RESTORE_READ_CHUNK_BYTES = 64 * 1024;
const HASH_PATTERN = /^hmac:[A-Za-z0-9_-]{40,64}$/;
const PREPARED_RECORDS = new WeakMap();

function validHash(value) {
  return typeof value === "string" && HASH_PATTERN.test(value);
}

function normalizeSupport(value) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    typeof value.sessionsStarted !== "boolean" ||
    typeof value.turnsCompleted !== "boolean" ||
    typeof value.toolCalls !== "boolean"
  )
    return null;
  return {
    sessionsStarted: value.sessionsStarted,
    turnsCompleted: value.turnsCompleted,
    toolCalls: value.toolCalls,
  };
}

function matchesPreparedRecord(record, prepared) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return false;
  const expected = prepared.snapshot;
  if (
    record.schemaVersion !== expected.schemaVersion ||
    record.occurredAt !== expected.occurredAt ||
    record.timeZoneId !== expected.timeZoneId ||
    record.utcOffsetMinutes !== expected.utcOffsetMinutes ||
    record.localDate !== expected.localDate ||
    record.localHour !== expected.localHour ||
    record.agentId !== expected.agentId ||
    record.scope !== expected.scope ||
    record.scopeKeyHash !== expected.scopeKeyHash ||
    record.sessionKeyHash !== expected.sessionKeyHash ||
    record.dedupeKeyHash !== expected.dedupeKeyHash ||
    record.sessionStartPartial !== expected.sessionStartPartial
  )
    return false;
  if (
    !record.support ||
    record.support.sessionsStarted !== expected.support.sessionsStarted ||
    record.support.turnsCompleted !== expected.support.turnsCompleted ||
    record.support.toolCalls !== expected.support.toolCalls
  )
    return false;
  if (!Array.isArray(record.metrics) || record.metrics.length !== expected.metrics.length)
    return false;
  for (let i = 0; i < expected.metrics.length; i += 1) {
    if (record.metrics[i] !== expected.metrics[i]) return false;
  }
  return true;
}

function serializePersistedRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  let canonical;
  try {
    canonical = createCanonicalRecapEvent(value);
    parseLocalDate(value.localDate);
  } catch {
    return null;
  }
  if (
    !isValidTimeZone(value.timeZoneId) ||
    !Number.isInteger(value.utcOffsetMinutes) ||
    value.utcOffsetMinutes < -24 * 60 ||
    value.utcOffsetMinutes > 24 * 60 ||
    !Number.isInteger(value.localHour) ||
    value.localHour < 0 ||
    value.localHour > 23 ||
    !validHash(value.scopeKeyHash) ||
    (value.sessionKeyHash !== undefined && !validHash(value.sessionKeyHash)) ||
    (value.dedupeKeyHash !== undefined && !validHash(value.dedupeKeyHash)) ||
    (value.sessionStartPartial !== undefined && typeof value.sessionStartPartial !== "boolean")
  )
    return null;

  const frozen = freezeLocalTime(canonical.occurredAt, value.timeZoneId);
  const support = normalizeSupport(value.support);
  if (
    frozen.localDate !== value.localDate ||
    frozen.localHour !== value.localHour ||
    frozen.utcOffsetMinutes !== value.utcOffsetMinutes ||
    !support
  )
    return null;

  const record = {
    schemaVersion: 1,
    occurredAt: canonical.occurredAt,
    timeZoneId: value.timeZoneId,
    utcOffsetMinutes: value.utcOffsetMinutes,
    localDate: value.localDate,
    localHour: value.localHour,
    agentId: canonical.agentId,
    scope: canonical.scope,
    scopeKeyHash: value.scopeKeyHash,
    metrics: [...canonical.metrics],
    support,
  };
  if (value.sessionKeyHash) record.sessionKeyHash = value.sessionKeyHash;
  if (value.dedupeKeyHash) record.dedupeKeyHash = value.dedupeKeyHash;
  if (value.sessionStartPartial === true) record.sessionStartPartial = true;
  const serialized = JSON.stringify(record);
  const byteLength = Buffer.byteLength(serialized, "utf8");
  if (byteLength > MAX_PERSISTED_RECORD_BYTES) return null;
  return { record, serialized, byteLength };
}

function normalizePersistedRecord(value) {
  const result = serializePersistedRecord(value);
  return result ? result.record : null;
}

function createRecapJournal(options = {}) {
  if (!options.store) throw new Error("createRecapJournal requires store");
  const store = options.store;
  const now = options.now || Date.now;
  const getTimeZone = options.getTimeZone || getSystemTimeZone;
  const logWarn = options.logWarn || console.warn;
  const setTimer = options.setTimeout || setTimeout;
  const clearTimer = options.clearTimeout || clearTimeout;
  const flushDelayMs =
    Number.isFinite(options.flushDelayMs) && options.flushDelayMs >= 0
      ? options.flushDelayMs
      : DEFAULT_FLUSH_DELAY_MS;
  const flushBatchCount =
    Number.isSafeInteger(options.flushBatchCount) && options.flushBatchCount > 0
      ? options.flushBatchCount
      : DEFAULT_FLUSH_BATCH_COUNT;
  const flushBatchBytes =
    Number.isSafeInteger(options.flushBatchBytes) && options.flushBatchBytes > 0
      ? options.flushBatchBytes
      : DEFAULT_FLUSH_BATCH_BYTES;
  const maxPendingLines =
    Number.isSafeInteger(options.maxPendingLines) && options.maxPendingLines > 0
      ? options.maxPendingLines
      : DEFAULT_MAX_PENDING_LINES;
  const maxPendingBytes =
    Number.isSafeInteger(options.maxPendingBytes) && options.maxPendingBytes > 0
      ? options.maxPendingBytes
      : DEFAULT_MAX_PENDING_BYTES;
  // Keep only the same rolling window as the files themselves. A process can
  // run for months, so a process-lifetime Set would leak memory and reject a
  // legitimately reused upstream id long after its journal record expired.
  const seenDedupe = new Map();
  const pendingQueues = new Map();
  const knownFileSizes = new Map();
  let pendingLines = 0;
  let pendingBytes = 0;
  let flushTimer = null;
  let flushTimerImmediate = false;
  let activeFlushPromise = null;
  let inFlightBatch = null;
  let queueOverflowWarned = false;
  let memoryGeneration = 0;

  function rememberDedupe(hash, localDate) {
    if (!hash) return;
    const existingDate = seenDedupe.get(hash);
    if (!existingDate || compareLocalDates(existingDate, localDate) < 0) {
      seenDedupe.set(hash, localDate);
    }
  }

  function warn(message, err) {
    try {
      logWarn(message, err && err.message ? err.message : err);
    } catch {}
  }

  function eventPath(localDate) {
    parseLocalDate(localDate);
    return store.childPath("events", `${localDate}.jsonl`);
  }

  async function eventPathAsync(localDate) {
    parseLocalDate(localDate);
    if (typeof store.childPathAsync === "function") {
      return store.childPathAsync("events", `${localDate}.jsonl`);
    }
    return store.childPath("events", `${localDate}.jsonl`);
  }

  function cancelFlushTimer() {
    if (flushTimer) clearTimer(flushTimer);
    flushTimer = null;
    flushTimerImmediate = false;
  }

  function scheduleFlush(immediate = false) {
    if (pendingLines === 0) return;
    if (flushTimer && (!immediate || flushTimerImmediate)) return;
    if (flushTimer) clearTimer(flushTimer);
    flushTimerImmediate = immediate;
    flushTimer = setTimer(
      () => {
        flushTimer = null;
        flushTimerImmediate = false;
        startDrain().catch((err) => {
          warn("Clawd: recap journal write failed", err);
        });
      },
      immediate ? 0 : flushDelayMs
    );
    if (flushTimer && typeof flushTimer.unref === "function") flushTimer.unref();
  }

  function evictOldestIfOverBound(incomingBytes) {
    let evicted = false;
    while (
      pendingQueues.size > 0 &&
      (pendingLines >= maxPendingLines || pendingBytes + incomingBytes > maxPendingBytes)
    ) {
      const firstEntry = pendingQueues.entries().next().value;
      if (!firstEntry) break;
      const [oldestDate, queue] = firstEntry;
      const dropped = queue.lines.shift();
      const droppedBytes = queue.lineBytes.shift();
      queue.bytes -= droppedBytes;
      pendingLines -= 1;
      pendingBytes -= droppedBytes;
      if (queue.lines.length === 0) pendingQueues.delete(oldestDate);
      if (dropped !== undefined) evicted = true;
    }
    if (evicted && !queueOverflowWarned) {
      queueOverflowWarned = true;
      warn("Clawd: recap journal queue exceeded limit; dropping oldest pending event");
    }
  }

  function enqueueLine(localDate, serialized, byteLength) {
    const lineBytes = byteLength + 1;
    evictOldestIfOverBound(lineBytes);
    let queue = pendingQueues.get(localDate);
    if (!queue) {
      queue = { lines: [], lineBytes: [], bytes: 0 };
      pendingQueues.set(localDate, queue);
    }
    queue.lines.push(serialized);
    queue.lineBytes.push(lineBytes);
    queue.bytes += lineBytes;
    pendingLines += 1;
    pendingBytes += lineBytes;
    const hitBatchThreshold = pendingLines >= flushBatchCount || pendingBytes >= flushBatchBytes;
    scheduleFlush(hitBatchThreshold);
  }

  function prependClaimedBatch(batch) {
    let queue = pendingQueues.get(batch.localDate);
    if (!queue) {
      queue = { lines: [], lineBytes: [], bytes: 0 };
      pendingQueues.set(batch.localDate, queue);
    }
    queue.lines.unshift(...batch.lines);
    queue.lineBytes.unshift(...batch.lineBytes);
    queue.bytes += batch.bytes;
    pendingLines += batch.lines.length;
    pendingBytes += batch.bytes;
  }

  function writeBatchSync(localDate, lines) {
    const filePath = eventPath(localDate);
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    let currentSize = 0;
    let prefix = "";
    try {
      const stat = fs.statSync(filePath);
      currentSize = stat.size;
      if (stat.size > 0) {
        const trackedSize = knownFileSizes.get(localDate);
        if (trackedSize === undefined || stat.size !== trackedSize) {
          const fd = fs.openSync(filePath, "r");
          try {
            const last = Buffer.alloc(1);
            fs.readSync(fd, last, 0, 1, stat.size - 1);
            if (last[0] !== 0x0a) prefix = "\n";
          } finally {
            fs.closeSync(fd);
          }
        }
      }
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
    const data = `${prefix}${lines.join("\n")}\n`;
    try {
      fs.appendFileSync(filePath, data, {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch (err) {
      knownFileSizes.delete(localDate);
      throw err;
    }
    knownFileSizes.set(localDate, currentSize + Buffer.byteLength(data, "utf8"));
  }

  async function writeBatchAsync(batch) {
    if (batch.generation !== memoryGeneration || batch.claimedBySync) return;
    const filePath = await eventPathAsync(batch.localDate);
    if (batch.generation !== memoryGeneration || batch.claimedBySync) return;
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    if (batch.generation !== memoryGeneration || batch.claimedBySync) return;
    let currentSize = 0;
    let prefix = "";
    try {
      const stat = await fs.promises.stat(filePath);
      currentSize = stat.size;
      if (stat.size > 0) {
        const trackedSize = knownFileSizes.get(batch.localDate);
        if (trackedSize === undefined || stat.size !== trackedSize) {
          const handle = await fs.promises.open(filePath, "r");
          try {
            const last = Buffer.alloc(1);
            await handle.read(last, 0, 1, stat.size - 1);
            if (last[0] !== 0x0a) prefix = "\n";
          } finally {
            await handle.close();
          }
        }
      }
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
    if (batch.generation !== memoryGeneration || batch.claimedBySync) return;
    batch.writeStarted = true;
    const data = `${prefix}${batch.lines.join("\n")}\n`;
    try {
      await fs.promises.appendFile(filePath, data, {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch (err) {
      knownFileSizes.delete(batch.localDate);
      throw err;
    }
    if (batch.generation === memoryGeneration) {
      knownFileSizes.set(batch.localDate, currentSize + Buffer.byteLength(data, "utf8"));
    }
  }

  async function drainQueueAsync() {
    while (pendingQueues.size > 0) {
      const generation = memoryGeneration;
      const nextEntry = pendingQueues.entries().next().value;
      if (!nextEntry) break;
      const [localDate, queue] = nextEntry;
      pendingQueues.delete(localDate);
      pendingLines -= queue.lines.length;
      pendingBytes -= queue.bytes;
      const batch = {
        localDate,
        lines: queue.lines,
        lineBytes: queue.lineBytes,
        bytes: queue.bytes,
        generation,
        claimedBySync: false,
        writeStarted: false,
      };
      inFlightBatch = batch;
      try {
        await writeBatchAsync(batch);
      } catch (err) {
        knownFileSizes.delete(localDate);
        throw err;
      } finally {
        if (inFlightBatch === batch) inFlightBatch = null;
      }
      if (generation !== memoryGeneration) break;
    }
    if (pendingLines === 0) queueOverflowWarned = false;
  }

  function startDrain() {
    if (!activeFlushPromise) {
      activeFlushPromise = drainQueueAsync().finally(() => {
        activeFlushPromise = null;
      });
    }
    return activeFlushPromise;
  }

  function flushSync() {
    cancelFlushTimer();
    if (
      inFlightBatch &&
      inFlightBatch.generation === memoryGeneration &&
      !inFlightBatch.claimedBySync &&
      !inFlightBatch.writeStarted
    ) {
      inFlightBatch.claimedBySync = true;
      prependClaimedBatch(inFlightBatch);
    }
    while (pendingQueues.size > 0) {
      const nextEntry = pendingQueues.entries().next().value;
      if (!nextEntry) break;
      const [localDate, queue] = nextEntry;
      pendingQueues.delete(localDate);
      pendingLines -= queue.lines.length;
      pendingBytes -= queue.bytes;
      writeBatchSync(localDate, queue.lines);
    }
    queueOverflowWarned = false;
  }

  async function flush() {
    cancelFlushTimer();
    while (activeFlushPromise || pendingQueues.size > 0) {
      await startDrain();
    }
  }

  function buildRecord(event, identity = {}) {
    const canonical = createCanonicalRecapEvent(event);
    const requestedTimeZone = getTimeZone();
    const timeZoneId = isValidTimeZone(requestedTimeZone) ? requestedTimeZone : "UTC";
    const local = freezeLocalTime(canonical.occurredAt, timeZoneId);
    const support = normalizeSupport(getMetricSupport(canonical.agentId));
    if (!support) throw new TypeError("recap record could not be persisted safely");
    // Historically all local sessions share one scope hash. Keep that exact
    // default while allowing internally verified extra Codex profiles to
    // namespace otherwise identical upstream session/tool IDs. Persist only
    // HMACs, never the raw profile identifier.
    const localCodexProfileScope =
      canonical.agentId === "codex" &&
      typeof identity.scopeId === "string" &&
      identity.scopeId.startsWith("codex-profile:") &&
      isValidCodexProfileId(identity.scopeId.slice("codex-profile:".length));
    const scopeId =
      canonical.scope === "local"
        ? localCodexProfileScope
          ? identity.scopeId
          : "local"
        : identity.scopeId || canonical.scope;
    const scopeKeyHash = store.hmac("scope", canonical.scope, scopeId);
    if (!validHash(scopeKeyHash)) throw new TypeError("recap record could not be persisted safely");
    const metrics = [...canonical.metrics];
    const record = {
      schemaVersion: 1,
      occurredAt: canonical.occurredAt,
      timeZoneId: local.timeZoneId,
      utcOffsetMinutes: local.utcOffsetMinutes,
      localDate: local.localDate,
      localHour: local.localHour,
      agentId: canonical.agentId,
      scope: canonical.scope,
      scopeKeyHash,
      metrics,
      support,
    };
    if (identity.sessionId) {
      const sessionKeyHash = store.hmac(
        "session",
        canonical.agentId,
        canonical.scope,
        scopeId,
        identity.sessionId
      );
      if (!validHash(sessionKeyHash))
        throw new TypeError("recap record could not be persisted safely");
      record.sessionKeyHash = sessionKeyHash;
    }
    if (identity.dedupeId) {
      const dedupeKeyHash = store.hmac(
        "dedupe",
        canonical.agentId,
        canonical.scope,
        scopeId,
        identity.sessionId || "",
        identity.dedupeId
      );
      if (!validHash(dedupeKeyHash))
        throw new TypeError("recap record could not be persisted safely");
      record.dedupeKeyHash = dedupeKeyHash;
    }
    if (identity.sessionStartPartial === true) record.sessionStartPartial = true;
    if (
      !Number.isInteger(record.utcOffsetMinutes) ||
      record.utcOffsetMinutes < -24 * 60 ||
      record.utcOffsetMinutes > 24 * 60 ||
      !Number.isInteger(record.localHour) ||
      record.localHour < 0 ||
      record.localHour > 23
    )
      throw new TypeError("recap record could not be persisted safely");
    const serialized = JSON.stringify(record);
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (byteLength > MAX_PERSISTED_RECORD_BYTES) {
      throw new TypeError("recap record could not be persisted safely");
    }
    PREPARED_RECORDS.set(record, {
      serialized,
      byteLength,
      snapshot: {
        schemaVersion: record.schemaVersion,
        occurredAt: record.occurredAt,
        timeZoneId: record.timeZoneId,
        utcOffsetMinutes: record.utcOffsetMinutes,
        localDate: record.localDate,
        localHour: record.localHour,
        agentId: record.agentId,
        scope: record.scope,
        scopeKeyHash: record.scopeKeyHash,
        sessionKeyHash: record.sessionKeyHash,
        dedupeKeyHash: record.dedupeKeyHash,
        sessionStartPartial: record.sessionStartPartial,
        metrics: metrics.slice(),
        support: { ...support },
      },
    });
    return record;
  }

  function append(record) {
    let normalized = record;
    let serialized;
    let byteLength;
    const prepared = record && typeof record === "object" ? PREPARED_RECORDS.get(record) : null;
    if (prepared && matchesPreparedRecord(record, prepared)) {
      serialized = prepared.serialized;
      byteLength = prepared.byteLength;
    } else {
      const validated = serializePersistedRecord(record);
      if (!validated) throw new TypeError("invalid recap journal record");
      normalized = validated.record;
      serialized = validated.serialized;
      byteLength = validated.byteLength;
    }
    if (normalized.dedupeKeyHash && seenDedupe.has(normalized.dedupeKeyHash)) return false;
    rememberDedupe(normalized.dedupeKeyHash, normalized.localDate);
    enqueueLine(normalized.localDate, serialized, byteLength);
    return true;
  }

  function readDate(localDate) {
    flushSync();
    let contents;
    try {
      contents = fs.readFileSync(eventPath(localDate), "utf8");
    } catch (err) {
      if (err && err.code === "ENOENT") return [];
      throw err;
    }
    const records = [];
    const dedupeKeys = new Map();
    let warnedInvalid = false;
    for (const line of contents.split("\n")) {
      const result = normalizeLine(
        line,
        localDate,
        (record) => records.push(record),
        dedupeKeys,
        !warnedInvalid
      );
      if (result === "invalid") warnedInvalid = true;
    }
    return records;
  }

  function normalizeLine(line, localDate, accept, dedupeKeys = null, warnInvalid = true) {
    if (!line.trim()) return "blank";
    if (Buffer.byteLength(line, "utf8") > MAX_PERSISTED_RECORD_BYTES) {
      if (warnInvalid) warn("Clawd: ignored oversized recap journal line");
      return "invalid";
    }
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (warnInvalid) warn("Clawd: ignored corrupt recap journal line");
      return "invalid";
    }
    const normalized = normalizePersistedRecord(parsed);
    if (!normalized || normalized.localDate !== localDate) {
      if (warnInvalid) warn("Clawd: ignored invalid recap journal record");
      return "invalid";
    }
    if (normalized.dedupeKeyHash && dedupeKeys) {
      if (dedupeKeys.has(normalized.dedupeKeyHash)) return "duplicate";
      dedupeKeys.set(normalized.dedupeKeyHash, normalized.localDate);
    }
    accept(normalized);
    return "accepted";
  }

  function retainedDates(anchorDate) {
    parseLocalDate(anchorDate);
    return Array.from({ length: EVENT_RETENTION_DAYS }, (_, index) =>
      addLocalDays(anchorDate, -(EVENT_RETENTION_DAYS - 1 - index))
    );
  }

  function loadRetained(anchorDate = freezeLocalTime(now(), getTimeZone()).localDate) {
    flushSync();
    memoryGeneration += 1;
    seenDedupe.clear();
    const records = retainedDates(anchorDate).flatMap(readDate);
    for (const record of records) {
      rememberDedupe(record.dedupeKeyHash, record.localDate);
    }
    return records;
  }

  async function forEachRetainedAsync(anchorDate, onRecord, optionsValue = {}) {
    if (typeof onRecord !== "function") {
      throw new TypeError("forEachRetainedAsync requires an onRecord callback");
    }
    flushSync();
    const dates = retainedDates(anchorDate);
    const snapshots = [];
    const generation = ++memoryGeneration;
    let totalBytes = 0;
    const maxBytes =
      Number.isSafeInteger(optionsValue.maxBytes) && optionsValue.maxBytes >= 0
        ? optionsValue.maxBytes
        : MAX_RETAINED_RESTORE_BYTES;
    const maxRecords =
      Number.isSafeInteger(optionsValue.maxRecords) && optionsValue.maxRecords >= 0
        ? optionsValue.maxRecords
        : MAX_RETAINED_RESTORE_RECORDS;
    // Validate the managed root and events directory once per hydration call
    // rather than repeating root/events lstatSync + realpathSync per daily file.
    const eventsDir = store.childPath("events");
    for (const localDate of dates) {
      parseLocalDate(localDate);
      const filePath = path.join(eventsDir, `${localDate}.jsonl`);
      try {
        const stat = fs.lstatSync(filePath);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          const err = new Error("recap journal path must be a regular file");
          err.code = "RECAP_UNSAFE_LINK";
          throw err;
        }
        totalBytes += stat.size;
        snapshots.push({ localDate, filePath, size: stat.size });
      } catch (err) {
        if (!err || err.code !== "ENOENT") throw err;
      }
    }

    if (totalBytes > maxBytes) return { dates, truncated: true };

    // Hash -> local date of the first accepted occurrence. Reads run from the
    // earliest date forward, so this is the disk copy a restart keeps. The
    // caller uses it to skip live replays of tickets already projected here.
    const restoredDedupeKeys = new Map();
    const yieldEvery =
      Number.isSafeInteger(optionsValue.yieldEvery) && optionsValue.yieldEvery > 0
        ? optionsValue.yieldEvery
        : 250;
    const yieldToMain =
      optionsValue.yieldToMain || (() => new Promise((resolve) => setImmediate(resolve)));
    const chunkBuffer = Buffer.allocUnsafe(RESTORE_READ_CHUNK_BYTES);
    let processed = 0;
    let warnedInvalid = false;
    for (const snapshot of snapshots) {
      if (snapshot.size <= 0) continue;
      let pending = "";
      let discardingOversizedLine = false;
      let position = 0;
      const decoder = new StringDecoder("utf8");
      while (position < snapshot.size) {
        if (generation !== memoryGeneration) {
          return { dates, truncated: false, aborted: true };
        }
        const requested = Math.min(RESTORE_READ_CHUNK_BYTES, snapshot.size - position);
        let bytesRead = 0;
        let handle = null;
        try {
          handle = await fs.promises.open(snapshot.filePath, "r");
          if (generation !== memoryGeneration) {
            return { dates, truncated: false, aborted: true };
          }
          const readResult = await handle.read(chunkBuffer, 0, requested, position);
          bytesRead = readResult.bytesRead;
          if (generation !== memoryGeneration) {
            return { dates, truncated: false, aborted: true };
          }
        } catch (err) {
          if (generation !== memoryGeneration) {
            return { dates, truncated: false, aborted: true };
          }
          throw err;
        } finally {
          if (handle) await handle.close();
        }
        if (bytesRead <= 0) break;
        position += bytesRead;
        let chunk = decoder.write(chunkBuffer.subarray(0, bytesRead));
        if (discardingOversizedLine) {
          const newline = chunk.indexOf("\n");
          if (newline === -1) {
            await yieldToMain();
            if (generation !== memoryGeneration) {
              return { dates, truncated: false, aborted: true };
            }
            continue;
          }
          chunk = chunk.slice(newline + 1);
          discardingOversizedLine = false;
        }
        pending += chunk;
        const lines = pending.split("\n");
        pending = lines.pop() || "";
        for (const line of lines) {
          processed += 1;
          if (processed > maxRecords) {
            return { dates, truncated: true };
          }
          if (line.trim()) {
            const result = normalizeLine(
              line,
              snapshot.localDate,
              onRecord,
              restoredDedupeKeys,
              !warnedInvalid
            );
            if (result === "invalid") warnedInvalid = true;
          }
          if (processed % yieldEvery === 0) {
            await yieldToMain();
            if (generation !== memoryGeneration) {
              return { dates, truncated: false, aborted: true };
            }
          }
        }
        if (Buffer.byteLength(pending, "utf8") > MAX_PERSISTED_RECORD_BYTES) {
          processed += 1;
          if (processed > maxRecords) return { dates, truncated: true };
          if (!warnedInvalid) warn("Clawd: ignored oversized recap journal line");
          warnedInvalid = true;
          pending = "";
          discardingOversizedLine = true;
        }
        // Handles are always closed before yielding, so Clear can remove the
        // events directory on Windows and resetMemory can abort promptly.
        await yieldToMain();
        if (generation !== memoryGeneration) {
          return { dates, truncated: false, aborted: true };
        }
      }
      pending += decoder.end();
      if (!discardingOversizedLine && pending.trim()) {
        processed += 1;
        if (processed > maxRecords) return { dates, truncated: true };
        const result = normalizeLine(
          pending,
          snapshot.localDate,
          onRecord,
          restoredDedupeKeys,
          !warnedInvalid
        );
        if (result === "invalid") warnedInvalid = true;
      }
      await yieldToMain();
      if (generation !== memoryGeneration) {
        return { dates, truncated: false, aborted: true };
      }
    }
    if (generation === memoryGeneration) {
      for (const [hash, localDate] of restoredDedupeKeys) {
        rememberDedupe(hash, localDate);
      }
    }
    return { dates, truncated: false, restoredDedupeKeys };
  }

  function resetMemory() {
    memoryGeneration += 1;
    seenDedupe.clear();
    cancelFlushTimer();
    pendingQueues.clear();
    pendingLines = 0;
    pendingBytes = 0;
    knownFileSizes.clear();
    queueOverflowWarned = false;
  }

  function prune(anchorDate = freezeLocalTime(now(), getTimeZone()).localDate) {
    flushSync();
    const oldest = addLocalDays(anchorDate, -(EVENT_RETENTION_DAYS - 1));
    const dirPath = store.childPath("events");
    let names = [];
    try {
      names = fs.readdirSync(dirPath);
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
    for (const name of names) {
      const match = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
      if (!match) continue;
      try {
        if (compareLocalDates(match[1], oldest) < 0) {
          fs.unlinkSync(store.childPath("events", name));
          knownFileSizes.delete(match[1]);
        }
      } catch (err) {
        if (!err || err.code !== "ENOENT") warn("Clawd: recap event retention failed", err);
      }
    }
    for (const [hash, localDate] of seenDedupe) {
      if (compareLocalDates(localDate, oldest) < 0) seenDedupe.delete(hash);
    }
  }

  return Object.freeze({
    append,
    buildRecord,
    eventPath,
    flush,
    flushSync,
    forEachRetainedAsync,
    loadRetained,
    prune,
    readDate,
    resetMemory,
    retainedDates,
  });
}

module.exports = {
  DEFAULT_FLUSH_BATCH_BYTES,
  DEFAULT_FLUSH_BATCH_COUNT,
  DEFAULT_FLUSH_DELAY_MS,
  DEFAULT_MAX_PENDING_BYTES,
  DEFAULT_MAX_PENDING_LINES,
  MAX_PERSISTED_RECORD_BYTES,
  MAX_RETAINED_RESTORE_BYTES,
  MAX_RETAINED_RESTORE_RECORDS,
  RESTORE_READ_CHUNK_BYTES,
  createRecapJournal,
  normalizePersistedRecord,
};
