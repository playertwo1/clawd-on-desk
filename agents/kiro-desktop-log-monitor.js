"use strict";
const fs = require("fs");
const path = require("path");
const os = require("os");
const { toNumberStats, fileIdentity } = require("../hooks/file-identity");

const RECORD_TYPES = Object.freeze({
  PENDING: "pending_interaction",
  RESOLVED: "interaction_resolved",
  TURN_END: "turn_end",
  REBASELINE: "monitor_rebaseline",
  UNTRACKED: "monitor_untracked",
});
const MAX_READ_BYTES = 1024 * 1024;
const MAX_LINE_BYTES = 256 * 1024;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const IDLE_BOUNDARY_WINDOW_MS = 1000;
const DISCOVER_STAT_CONCURRENCY = 16;

async function readStatAsync(target) {
  const raw = await fs.promises.stat(target, { bigint: true });
  const stats = toNumberStats(raw);
  stats.mtimeNs = raw.mtimeNs;
  stats.ctimeNs = raw.ctimeNs;
  return stats;
}

async function readHandleStatAsync(handle) {
  const raw = await handle.stat({ bigint: true });
  const stats = toNumberStats(raw);
  stats.mtimeNs = raw.mtimeNs;
  stats.ctimeNs = raw.ctimeNs;
  return stats;
}

function recordLastStat(file, stat) {
  file.lastStat = {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
  };
}

function parseRecord(line, sessionId, cwd, earliestTimestamp) {
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return null;
  }
  const timestamp =
    typeof record?.timestamp === "number" ? record.timestamp : Date.parse(record?.timestamp);
  if (!Number.isFinite(timestamp) || timestamp < earliestTimestamp) return null;
  const payload = record.payload;
  if (!payload || typeof payload.executionId !== "string" || !payload.executionId) return null;
  const { type, executionId, toolCallId, consentRound } = payload;
  if (type === RECORD_TYPES.TURN_END) {
    if (typeof payload.stopReason !== "string" || typeof payload.boundarySource !== "string")
      return null;
    return {
      type,
      sessionId,
      executionId,
      stopReason: payload.stopReason,
      boundarySource: payload.boundarySource,
    };
  }
  if (
    typeof toolCallId !== "string" ||
    !toolCallId ||
    !Number.isInteger(consentRound) ||
    consentRound < 0
  )
    return null;
  const info = { type, sessionId, executionId, toolCallId, consentRound };
  if (type === RECORD_TYPES.RESOLVED) return info;
  if (type !== RECORD_TYPES.PENDING) return null;
  if (
    !["tool_approval", "user_input"].includes(payload.interactionType) ||
    typeof payload.question !== "string"
  )
    return null;
  return {
    ...info,
    interactionType: payload.interactionType,
    // biome-ignore lint/suspicious/noControlCharactersInRegex: pre-existing
    question: payload.question.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").slice(0, 200),
    cwd,
  };
}

async function runWithConcurrency(items, concurrency, worker) {
  if (!items.length) return;
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      await worker(items[idx]);
    }
  });
  await Promise.all(workers);
}

class KiroDesktopLogMonitor {
  constructor(options = {}) {
    this.sessionsDir = options.sessionsDir || path.join(os.homedir(), ".kiro", "sessions");
    this.now = options.now || Date.now;
    this.onRecord = options.onRecord || (() => {});
    this.log = options.log || (() => {});
    this.setInterval = options.setInterval || setInterval;
    this.clearInterval = options.clearInterval || clearInterval;
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.discoveryIntervalMs = options.discoveryIntervalMs ?? 5000;
    this.files = new Map();
    this.retired = new Map();
    this.timers = [];
    this.running = false;
    this.generation = 0;
    this.discoverInFlight = null;
    this.pollInFlight = null;
    this.initialDiscoveryPromise = null;
  }

  isCurrent(generation) {
    return this.running && this.generation === generation;
  }

  start() {
    if (this.running) return this.initialDiscoveryPromise || Promise.resolve();
    this.running = true;
    this.startedAt = this.now();
    this.firstDiscovery = true;
    const initial = this.discover().catch((err) => {
      this.log(`Kiro IDE session discovery failed: ${err && err.message}`);
    });
    this.initialDiscoveryPromise = initial;
    this.timers.push(
      this.setInterval(() => {
        this.discover().catch((err) => {
          this.log(`Kiro IDE session discovery failed: ${err && err.message}`);
        });
      }, this.discoveryIntervalMs)
    );
    this.timers.push(
      this.setInterval(() => {
        this.poll().catch((err) => {
          this.log(`Kiro IDE session poll failed: ${err && err.message}`);
        });
      }, this.pollIntervalMs)
    );
    return initial;
  }

  stop() {
    this.running = false;
    this.generation += 1;
    this.discoverInFlight = null;
    this.pollInFlight = null;
    this.initialDiscoveryPromise = null;
    for (const timer of this.timers) this.clearInterval(timer);
    this.timers = [];
    this.files.clear();
    this.retired.clear();
  }

  emit(record, generation = this.generation) {
    if (this.isCurrent(generation)) this.onRecord(record);
  }

  async listDirectories(directory) {
    try {
      const entries = await fs.promises.readdir(directory, { withFileTypes: true });
      return entries.filter((entry) => entry.isDirectory());
    } catch {
      return [];
    }
  }

  discover() {
    if (!this.running) return Promise.resolve();
    if (this.discoverInFlight) return this.discoverInFlight;
    const generation = this.generation;
    const run = this._discoverImpl(generation).finally(() => {
      if (this.discoverInFlight === run) this.discoverInFlight = null;
    });
    this.discoverInFlight = run;
    return run;
  }

  async _discoverImpl(generation) {
    if (!this.isCurrent(generation)) return;
    const sessionTargets = [];
    const buckets = await this.listDirectories(this.sessionsDir);
    if (!this.isCurrent(generation)) return;
    for (const bucket of buckets) {
      const bucketDir = path.join(this.sessionsDir, bucket.name);
      const sessions = await this.listDirectories(bucketDir);
      if (!this.isCurrent(generation)) return;
      for (const session of sessions) {
        sessionTargets.push({
          filename: path.join(bucketDir, session.name, "messages.jsonl"),
          sessionId: session.name,
        });
      }
    }

    const candidates = [];
    await runWithConcurrency(sessionTargets, DISCOVER_STAT_CONCURRENCY, async (target) => {
      if (!this.isCurrent(generation)) return;
      try {
        const stat = await readStatAsync(target.filename);
        if (!this.isCurrent(generation)) return;
        if (stat.isFile() && this.now() - stat.mtimeMs <= MAX_AGE_MS) {
          candidates.push({ filename: target.filename, sessionId: target.sessionId, stat });
        }
      } catch {
        /* A session may disappear during discovery. */
      }
    });
    if (!this.isCurrent(generation)) return;

    candidates.sort(
      (a, b) => b.stat.mtimeMs - a.stat.mtimeMs || a.filename.localeCompare(b.filename)
    );
    const selected = candidates.slice(0, 64);
    const selectedPaths = new Set(selected.map((entry) => entry.filename));
    for (const [filename, file] of this.files) {
      if (selectedPaths.has(filename)) continue;
      this.files.delete(filename);
      this.retired.delete(filename);
      this.retired.set(filename, file);
      if (this.retired.size > 500) this.retired.delete(this.retired.keys().next().value);
      this.emit({ type: RECORD_TYPES.UNTRACKED, sessionId: file.sessionId }, generation);
    }
    for (const candidate of selected) {
      if (!this.isCurrent(generation)) return;
      if (this.files.has(candidate.filename)) continue;
      let file = this.retired.get(candidate.filename);
      this.retired.delete(candidate.filename);
      if (!file) {
        file = {
          ...candidate,
          identity: fileIdentity(candidate.stat),
          offset: 0,
          discarding: false,
          lastStat: null,
          workspaceCache: null,
        };
        if (this.firstDiscovery) {
          try {
            await this.baseline(file, candidate.stat);
            if (!this.isCurrent(generation)) return;
          } catch (err) {
            if (!this.isCurrent(generation)) return;
            this.log(`Kiro IDE session baseline failed: ${err.message}`);
            continue;
          }
        }
      }
      if (!this.isCurrent(generation)) return;
      this.files.set(candidate.filename, file);
    }
    if (this.isCurrent(generation)) {
      this.firstDiscovery = false;
    }
  }

  async baseline(file, stat) {
    // Preserve an incomplete tail so a later newline can finish it. A tail
    // larger than the line limit is discarded without retaining its bytes.
    const length = Math.min(stat.size, MAX_LINE_BYTES + 1);
    const buffer = Buffer.alloc(length);
    const handle = await fs.promises.open(file.filename, "r");
    try {
      if (length > 0) {
        await handle.read(buffer, 0, length, stat.size - length);
      }
    } finally {
      await handle.close();
    }
    const newline = buffer.lastIndexOf(10);
    file.offset = newline >= 0 ? stat.size - length + newline + 1 : Math.max(0, stat.size - length);
    file.discarding = newline < 0 && stat.size > MAX_LINE_BYTES;
    if (file.discarding) file.offset = stat.size;
    file.identity = fileIdentity(stat);
    recordLastStat(file, stat);
  }

  async readWorkspace(file) {
    const sessionPath = path.join(path.dirname(file.filename), "session.json");
    try {
      const stat = await fs.promises.stat(sessionPath);
      if (
        file.workspaceCache &&
        file.workspaceCache.mtimeMs === stat.mtimeMs &&
        file.workspaceCache.size === stat.size
      ) {
        return file.workspaceCache.cwd;
      }
      const raw = await fs.promises.readFile(sessionPath, "utf8");
      const data = JSON.parse(raw);
      const cwd = typeof data.workspacePaths?.[0] === "string" ? data.workspacePaths[0] : "";
      file.workspaceCache = { mtimeMs: stat.mtimeMs, size: stat.size, cwd };
      return cwd;
    } catch {
      return "";
    }
  }

  poll() {
    if (!this.running) return Promise.resolve();
    if (this.pollInFlight) return this.pollInFlight;
    const generation = this.generation;
    const run = this._pollImpl(generation).finally(() => {
      if (this.pollInFlight === run) this.pollInFlight = null;
    });
    this.pollInFlight = run;
    return run;
  }

  async _pollImpl(generation) {
    if (this.initialDiscoveryPromise) {
      await this.initialDiscoveryPromise;
      if (!this.isCurrent(generation)) return;
    }
    const snapshot = [...this.files.values()];
    for (const file of snapshot) {
      if (!this.isCurrent(generation)) return;
      if (this.files.get(file.filename) !== file) continue;
      try {
        await this.readFile(file, generation);
      } catch (err) {
        if (!this.isCurrent(generation)) return;
        if (err && err.code === "ENOENT") continue;
        this.log(`Kiro IDE session read failed: ${err.message}`);
      }
    }
  }

  async readFile(file, generation = this.generation) {
    const preStat = await readStatAsync(file.filename);
    if (!this.isCurrent(generation)) return;
    const preIdentity = fileIdentity(preStat);
    const isSettledIdle =
      file.lastStat &&
      file.identity === preIdentity &&
      preStat.size === file.offset &&
      preStat.mtimeNs === file.lastStat.mtimeNs &&
      preStat.ctimeNs === file.lastStat.ctimeNs &&
      this.now() - preStat.mtimeMs > IDLE_BOUNDARY_WINDOW_MS;
    if (isSettledIdle) return;

    const handle = await fs.promises.open(file.filename, "r");
    try {
      const stat = await readHandleStatAsync(handle);
      if (!this.isCurrent(generation)) return;
      let boundaryChanged = false;
      if (file.offset > 0 && file.offset <= stat.size && !file.discarding) {
        const byte = Buffer.alloc(1);
        await handle.read(byte, 0, 1, file.offset - 1);
        if (!this.isCurrent(generation)) return;
        boundaryChanged = byte[0] !== 10;
      }
      if (file.identity !== fileIdentity(stat) || stat.size < file.offset || boundaryChanged) {
        await this.baseline(file, stat);
        if (!this.isCurrent(generation)) return;
        this.emit({ type: RECORD_TYPES.REBASELINE, sessionId: file.sessionId }, generation);
        return;
      }
      const length = Math.min(MAX_READ_BYTES, stat.size - file.offset);
      if (!length) {
        recordLastStat(file, stat);
        return;
      }
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, file.offset);
      if (!this.isCurrent(generation)) return;
      const cwd = await this.readWorkspace(file);
      if (!this.isCurrent(generation)) return;
      let start = 0;
      for (let index = 0; index < bytesRead; index++) {
        if (buffer[index] !== 10) continue;
        if (!file.discarding && index - start <= MAX_LINE_BYTES) {
          const record = parseRecord(
            buffer.subarray(start, index).toString("utf8"),
            file.sessionId,
            cwd,
            this.startedAt - 5000
          );
          if (record) this.emit(record, generation);
        }
        file.discarding = false;
        start = index + 1;
      }
      file.offset += start;
      if (file.discarding || bytesRead - start > MAX_LINE_BYTES) {
        file.discarding = true;
        file.offset += bytesRead - start;
      }
      recordLastStat(file, stat);
    } finally {
      await handle.close();
    }
  }
}

module.exports = { KiroDesktopLogMonitor, RECORD_TYPES, parseRecord, fileIdentity };
