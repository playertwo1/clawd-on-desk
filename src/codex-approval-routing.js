"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { readStats, toNumberStats, fileIdentity } = require("../hooks/file-identity");

const HEAD_LIMIT = 256 * 1024;
const SCAN_CHUNK_BYTES = 1024 * 1024;
const MAX_SCAN_BYTES = 32 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 64;
const RECORD_TYPE_PREFIX_BYTES = 128;
const TURN_CONTEXT_BYTES = Buffer.from("turn_context");
const EVENT_MSG_BYTES = Buffer.from("event_msg");
const ALLOWED_APPROVAL_POLICIES = new Set(["on-request", "untrusted", "on-failure"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HUMAN_TOOLS = new Set(["Bash", "apply_patch"]);
const delegate = (reason) => ({ owner: "codex", reason });

// Bounded LRU cache keyed by canonical transcript file path.
// Stores only metadata and active turn_context state (never raw transcript buffers).
const routeCache = new Map();

function getCachedEntry(file) {
  const entry = routeCache.get(file);
  if (!entry) return null;
  routeCache.delete(file);
  routeCache.set(file, entry);
  return entry;
}

function setCachedEntry(file, entry) {
  if (routeCache.has(file)) {
    routeCache.delete(file);
  } else if (routeCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = routeCache.keys().next().value;
    if (oldestKey !== undefined) routeCache.delete(oldestKey);
  }
  routeCache.set(file, entry);
}

function clearCodexApprovalRouteCache() {
  routeCache.clear();
}

function inside(root, file) {
  const relative = path.relative(root, file);
  return (
    relative !== "" &&
    !relative.startsWith(".." + path.sep) &&
    relative !== ".." &&
    !path.isAbsolute(relative)
  );
}

function readHead(fd, size) {
  const chunks = [];
  let offset = 0;
  while (offset < Math.min(size, HEAD_LIMIT)) {
    const buffer = Buffer.allocUnsafe(Math.min(8192, size - offset, HEAD_LIMIT - offset));
    const count = fs.readSync(fd, buffer, 0, buffer.length, offset);
    if (!count) return null;
    const newline = buffer.subarray(0, count).indexOf(10);
    if (newline !== -1) {
      chunks.push(buffer.subarray(0, newline));
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }
    chunks.push(buffer.subarray(0, count));
    offset += count;
  }
  return null;
}

async function readHeadAsync(handle, size) {
  const limit = Math.min(size, HEAD_LIMIT);
  const chunks = [];
  let offset = 0;
  while (offset < limit) {
    const buffer = Buffer.allocUnsafe(Math.min(8192, limit - offset));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    if (!bytesRead) return null;
    const newline = buffer.subarray(0, bytesRead).indexOf(10);
    if (newline !== -1) {
      chunks.push(buffer.subarray(0, newline));
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }
    chunks.push(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return null;
}

function extractMetaId(head) {
  return head && head.type === "session_meta" && head.payload
    ? head.payload.session_id || head.payload.id
    : null;
}

function isApprovalRecordPrefix(prefix) {
  const type = prefix.match(/"type"\s*:\s*"([^"]+)"/);
  return !!(type && (type[1] === "turn_context" || type[1] === "event_msg"));
}

function readApprovalRecord(buffer, start, end) {
  if (end <= start) return null;
  // Codex writes the outer type before payload, within the first 128 bytes
  // (the observed maximum was byte 98).
  // Quotes inside JSON string values are escaped, so they cannot mimic a type field.
  const prefixSlice = buffer.subarray(start, Math.min(end, start + RECORD_TYPE_PREFIX_BYTES));
  if (
    prefixSlice.indexOf(TURN_CONTEXT_BYTES) === -1 &&
    prefixSlice.indexOf(EVENT_MSG_BYTES) === -1
  ) {
    return null;
  }
  const prefix = prefixSlice.toString("utf8");
  if (!isApprovalRecordPrefix(prefix)) return null;
  return JSON.parse(buffer.subarray(start, end).toString("utf8"));
}

function readApprovalRecordParts(parts) {
  if (!parts || parts.length === 0) return null;
  if (parts.length === 1) {
    return readApprovalRecord(parts[0], 0, parts[0].length);
  }
  let totalLen = 0;
  for (let i = 0; i < parts.length; i++) totalLen += parts[i].length;
  if (totalLen === 0) return null;

  let prefix;
  if (parts[0].length >= RECORD_TYPE_PREFIX_BYTES) {
    prefix = parts[0].subarray(0, RECORD_TYPE_PREFIX_BYTES).toString("utf8");
  } else {
    const prefixLen = Math.min(RECORD_TYPE_PREFIX_BYTES, totalLen);
    const prefixBuf = Buffer.allocUnsafe(prefixLen);
    let written = 0;
    for (let i = 0; i < parts.length && written < prefixLen; i++) {
      const part = parts[i];
      const copyLen = Math.min(part.length, prefixLen - written);
      part.copy(prefixBuf, written, 0, copyLen);
      written += copyLen;
    }
    prefix = prefixBuf.toString("utf8");
  }
  if (!isApprovalRecordPrefix(prefix)) return null;
  return JSON.parse(Buffer.concat(parts, totalLen).toString("utf8"));
}

function isValidTurnContextRecord(record) {
  return !!(
    record &&
    record.type === "turn_context" &&
    record.payload &&
    typeof record.payload === "object"
  );
}

// Tracks the transcript's active turn_context state independent of the
// requested turn_id so cached state can be safely reused across requests.
function applyApprovalRecord(context, record) {
  if (!record) return context;
  const payload = record.payload;
  if (!payload || typeof payload !== "object") return context;
  if (record.type === "turn_context") {
    return payload;
  }
  if (record.type === "event_msg" && payload.type === "thread_settings_applied") {
    const settings = payload.thread_settings;
    // Repeated settings keep evidence only when both approval fields match.
    // Policy can be an object, so compare its contents rather than its identity.
    if (
      !context ||
      !settings ||
      typeof settings !== "object" ||
      !Object.hasOwn(settings, "approvals_reviewer") ||
      !Object.hasOwn(settings, "approval_policy") ||
      settings.approvals_reviewer !== context.approvals_reviewer ||
      !isDeepStrictEqual(settings.approval_policy, context.approval_policy)
    ) {
      return null;
    }
    return context;
  }
  if (
    context &&
    record.type === "event_msg" &&
    (payload.type === "task_complete" ||
      payload.type === "turn_aborted" ||
      (payload.type === "task_started" && payload.turn_id !== context.turn_id))
  ) {
    return null;
  }
  return context;
}

function evaluateActiveContext(activeContext, turnId) {
  if (
    !activeContext ||
    activeContext.turn_id !== turnId ||
    activeContext.approvals_reviewer !== "user" ||
    !ALLOWED_APPROVAL_POLICIES.has(activeContext.approval_policy)
  ) {
    return delegate("automatic-or-unknown-reviewer");
  }
  return { owner: "clawd", reason: "current-human-reviewer" };
}

function scanChunkBackward(slice, isFileStart, carryParts) {
  const records = [];
  let foundContext = false;
  const firstNl = slice.indexOf(10);

  if (firstNl === -1) {
    if (isFileStart) {
      const parts =
        carryParts && carryParts.length > 0 ? [slice, ...carryParts.slice().reverse()] : [slice];
      const record = readApprovalRecordParts(parts);
      if (record) {
        records.push(record);
        if (isValidTurnContextRecord(record)) foundContext = true;
      }
      return { records, foundContext, nextCarryParts: null };
    }
    const nextCarry = carryParts ? carryParts.slice() : [];
    nextCarry.push(Buffer.from(slice));
    return { records, foundContext, nextCarryParts: nextCarry };
  }

  const lastNl = slice.lastIndexOf(10);
  let pos = isFileStart ? 0 : firstNl + 1;
  while (pos <= lastNl) {
    const end = slice.indexOf(10, pos);
    const record = readApprovalRecord(slice, pos, end);
    if (record) {
      records.push(record);
      if (isValidTurnContextRecord(record)) foundContext = true;
    }
    pos = end + 1;
  }

  if (carryParts !== null) {
    const rightTail = slice.subarray(lastNl + 1);
    const parts =
      rightTail.length > 0
        ? [rightTail, ...carryParts.slice().reverse()]
        : carryParts.slice().reverse();
    const record = readApprovalRecordParts(parts);
    if (record) {
      records.push(record);
      if (isValidTurnContextRecord(record)) foundContext = true;
    }
  }

  if (isFileStart) {
    return { records, foundContext, nextCarryParts: null };
  }
  const leftHead = slice.subarray(0, firstNl);
  const nextCarryParts = leftHead.length > 0 ? [Buffer.from(leftHead)] : [];
  return { records, foundContext, nextCarryParts };
}

function replayBackwardBatches(batches) {
  let context = null;
  for (let i = batches.length - 1; i >= 0; i--) {
    const records = batches[i];
    for (let j = 0; j < records.length; j++) {
      context = applyApprovalRecord(context, records[j]);
    }
  }
  return context;
}

function validateCodexRouteInputs(data, options) {
  if (!HUMAN_TOOLS.has(data.tool_name)) {
    return { error: delegate("request-reviewer-unavailable") };
  }
  if (isNonlocalCodexRequest(data)) return { error: delegate("nonlocal") };
  if (data.permission_mode !== "default") {
    return { error: delegate("noninteractive-or-unknown-mode") };
  }
  const session = typeof data.session_id === "string" ? data.session_id.replace(/^codex:/, "") : "";
  if (
    !UUID.test(session) ||
    typeof data.turn_id !== "string" ||
    !data.turn_id ||
    data.turn_id.length > 128
  ) {
    return { error: delegate("missing-identity") };
  }
  if (typeof data.transcript_path !== "string" || !path.isAbsolute(data.transcript_path)) {
    return { error: delegate("missing-transcript") };
  }
  const configuredHome =
    options.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  if (!path.isAbsolute(configuredHome)) return { error: delegate("nonabsolute-codex-home") };
  const budget = Math.max(1, Math.min(MAX_SCAN_BYTES, options.maxScanBytes || MAX_SCAN_BYTES));
  return { session, configuredHome, budget };
}

function hasTranscriptChanged(before, after, current) {
  const beforeIdentity = fileIdentity(before);
  const currentIdentity = fileIdentity(current);
  return (
    beforeIdentity === null ||
    currentIdentity === null ||
    beforeIdentity !== currentIdentity ||
    before.size !== after.size ||
    before.mtimeMs !== after.mtimeMs ||
    after.size !== current.size ||
    after.mtimeMs !== current.mtimeMs
  );
}

function realpathNativeAsync(target) {
  return new Promise((resolve, reject) => {
    fs.realpath.native(target, (err, resolved) => {
      if (err) reject(err);
      else resolve(resolved);
    });
  });
}

async function readExactAsync(handle, buffer, length, position) {
  let total = 0;
  while (total < length) {
    const { bytesRead } = await handle.read(buffer, total, length - total, position + total);
    if (!bytesRead) break;
    total += bytesRead;
  }
  return total;
}

// Wire-level source classification, not authentication: a local sender that
// includes `host` looks remote here too, exactly like the pre-existing
// Bash/apply_patch routing. Remote SSH identity still comes from ingress.
function isNonlocalCodexRequest(data) {
  return !!(data && (data.host || data.wsl_distro || data.wsl_sourced === true));
}

// The transcript is advisory evidence for shell/file approval only. MCP and
// app invocations can override the turn's reviewer; they always stay native.
// Unknown evidence delegates without deciding, so detection cannot grant access.
function resolveCodexApprovalRoute(data = {}, options = {}) {
  const validated = validateCodexRouteInputs(data, options);
  if (validated.error) return validated.error;
  const { session, configuredHome, budget } = validated;

  let fd;
  try {
    // Windows Codex supplies \\?\ paths. Node's JS realpath walker can
    // fail on their drive root (EISDIR on "C:"); the native API resolves the
    // same file/junction identity without weakening the containment checks.
    const home = fs.realpathSync.native(configuredHome);
    const file = fs.realpathSync.native(data.transcript_path);
    const roots = ["sessions", "archived_sessions"].flatMap((name) => {
      try {
        return [fs.realpathSync.native(path.join(home, name))];
      } catch {
        return [];
      }
    });
    if (!roots.some((root) => inside(root, file))) return delegate("foreign-transcript");
    fd = fs.openSync(file, "r");
    const before = readStats(fs.fstatSync, fd);
    if (!before.isFile()) return delegate("not-a-file");
    const head = readHead(fd, before.size);
    const metaId = extractMetaId(head);
    if (typeof metaId !== "string" || metaId.toLowerCase() !== session.toLowerCase()) {
      return delegate("session-mismatch");
    }
    const length = Math.min(before.size, budget);
    if (!length) return delegate("partial-record");
    const start = before.size - length;
    const chunkBuf = Buffer.allocUnsafe(Math.min(SCAN_CHUNK_BYTES, length));
    let readOffset = length;
    let carryParts = null;
    let foundContext = false;
    const batches = [];
    while (readOffset > 0 && !foundContext) {
      const count = Math.min(SCAN_CHUNK_BYTES, readOffset);
      readOffset -= count;
      if (fs.readSync(fd, chunkBuf, 0, count, start + readOffset) !== count) {
        return delegate("incomplete-read");
      }
      const slice = chunkBuf.subarray(0, count);
      // A partial final record could be a settings change, so it invalidates
      // rather than reuses older evidence.
      if (carryParts === null && slice[count - 1] !== 10) return delegate("partial-record");
      const chunkResult = scanChunkBackward(slice, start + readOffset === 0, carryParts);
      if (chunkResult.records.length > 0) batches.push(chunkResult.records);
      if (chunkResult.foundContext) foundContext = true;
      carryParts = chunkResult.nextCarryParts;
    }
    const activeContext = replayBackwardBatches(batches);
    const after = readStats(fs.fstatSync, fd);
    const current = readStats(fs.statSync, file);
    if (hasTranscriptChanged(before, after, current)) {
      return delegate("transcript-changed");
    }
    return evaluateActiveContext(activeContext, data.turn_id);
  } catch {
    return delegate("unreadable-transcript");
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

async function resolveCodexApprovalRouteAsync(data = {}, options = {}) {
  const validated = validateCodexRouteInputs(data, options);
  if (validated.error) return validated.error;
  const { session, configuredHome, budget } = validated;

  let file;
  let handle;
  try {
    const [home, canonicalFile] = await Promise.all([
      realpathNativeAsync(configuredHome),
      realpathNativeAsync(data.transcript_path),
    ]);
    file = canonicalFile;
    const rootResults = await Promise.all(
      ["sessions", "archived_sessions"].map((name) =>
        realpathNativeAsync(path.join(home, name)).catch(() => null)
      )
    );
    const roots = rootResults.filter(Boolean);
    if (!roots.some((root) => inside(root, file))) return delegate("foreign-transcript");

    const cached = getCachedEntry(file);
    if (cached && cached.budget === budget) {
      const currentStat = toNumberStats(await fs.promises.stat(file, { bigint: true }));
      if (!currentStat.isFile()) {
        routeCache.delete(file);
        return delegate("not-a-file");
      }
      const currentIdentity = fileIdentity(currentStat);
      if (currentIdentity === null) {
        routeCache.delete(file);
        return delegate("transcript-changed");
      }
      if (
        cached.fileIdentity === currentIdentity &&
        cached.size === currentStat.size &&
        cached.mtimeMs === currentStat.mtimeMs
      ) {
        if (cached.metaId.toLowerCase() !== session.toLowerCase()) {
          return delegate("session-mismatch");
        }
        return evaluateActiveContext(cached.activeContext, data.turn_id);
      }
    }

    handle = await fs.promises.open(file, "r");
    const before = toNumberStats(await handle.stat({ bigint: true }));
    if (!before.isFile()) {
      routeCache.delete(file);
      return delegate("not-a-file");
    }
    const beforeIdentity = fileIdentity(before);

    // Append-only fast path: same inode, compatible budget, and bounded growth.
    if (
      cached &&
      cached.budget === budget &&
      beforeIdentity !== null &&
      cached.fileIdentity === beforeIdentity &&
      before.size > cached.size &&
      before.size - cached.size <= budget
    ) {
      if (cached.metaId.toLowerCase() !== session.toLowerCase()) {
        return delegate("session-mismatch");
      }
      let activeContext = cached.activeContext;
      const deltaLength = before.size - cached.size;
      const chunkBuf = Buffer.allocUnsafe(Math.min(SCAN_CHUNK_BYTES, deltaLength));
      let pos = cached.size;
      let carryParts = [];
      while (pos < before.size) {
        const count = Math.min(SCAN_CHUNK_BYTES, before.size - pos);
        if ((await readExactAsync(handle, chunkBuf, count, pos)) !== count) {
          routeCache.delete(file);
          return delegate("incomplete-read");
        }
        const slice = chunkBuf.subarray(0, count);
        const isLastChunk = pos + count === before.size;
        if (isLastChunk && slice[count - 1] !== 10) {
          routeCache.delete(file);
          return delegate("partial-record");
        }
        let lineStart = 0;
        while (lineStart < count) {
          const nl = slice.indexOf(10, lineStart);
          if (nl === -1) {
            carryParts.push(Buffer.from(slice.subarray(lineStart, count)));
            break;
          }
          let record;
          if (carryParts.length > 0) {
            if (nl > lineStart) carryParts.push(slice.subarray(lineStart, nl));
            record = readApprovalRecordParts(carryParts);
            carryParts = [];
          } else {
            record = readApprovalRecord(slice, lineStart, nl);
          }
          if (record) activeContext = applyApprovalRecord(activeContext, record);
          lineStart = nl + 1;
        }
        pos += count;
      }

      const [afterRaw, currentRaw] = await Promise.all([
        handle.stat({ bigint: true }),
        fs.promises.stat(file, { bigint: true }),
      ]);
      const after = toNumberStats(afterRaw);
      const current = toNumberStats(currentRaw);
      if (hasTranscriptChanged(before, after, current)) {
        routeCache.delete(file);
        return delegate("transcript-changed");
      }

      setCachedEntry(file, {
        fileIdentity: beforeIdentity,
        size: before.size,
        mtimeMs: before.mtimeMs,
        metaId: cached.metaId,
        activeContext,
        budget,
      });
      return evaluateActiveContext(activeContext, data.turn_id);
    }

    // Cold bounded tail scan (cache miss, truncation, inode change, or large growth).
    routeCache.delete(file);
    const head = await readHeadAsync(handle, before.size);
    const metaId = extractMetaId(head);
    if (typeof metaId !== "string" || metaId.toLowerCase() !== session.toLowerCase()) {
      return delegate("session-mismatch");
    }
    const length = Math.min(before.size, budget);
    if (!length) return delegate("partial-record");
    const start = before.size - length;
    const chunkBuf = Buffer.allocUnsafe(Math.min(SCAN_CHUNK_BYTES, length));
    let readOffset = length;
    let carryParts = null;
    let foundContext = false;
    const batches = [];
    while (readOffset > 0 && !foundContext) {
      const count = Math.min(SCAN_CHUNK_BYTES, readOffset);
      readOffset -= count;
      if ((await readExactAsync(handle, chunkBuf, count, start + readOffset)) !== count) {
        return delegate("incomplete-read");
      }
      const slice = chunkBuf.subarray(0, count);
      if (carryParts === null && slice[count - 1] !== 10) return delegate("partial-record");
      const chunkResult = scanChunkBackward(slice, start + readOffset === 0, carryParts);
      if (chunkResult.records.length > 0) batches.push(chunkResult.records);
      if (chunkResult.foundContext) foundContext = true;
      carryParts = chunkResult.nextCarryParts;
    }
    const activeContext = replayBackwardBatches(batches);
    const [afterRaw, currentRaw] = await Promise.all([
      handle.stat({ bigint: true }),
      fs.promises.stat(file, { bigint: true }),
    ]);
    const after = toNumberStats(afterRaw);
    const current = toNumberStats(currentRaw);
    if (hasTranscriptChanged(before, after, current)) {
      return delegate("transcript-changed");
    }

    setCachedEntry(file, {
      fileIdentity: beforeIdentity,
      size: before.size,
      mtimeMs: before.mtimeMs,
      metaId,
      activeContext,
      budget,
    });
    return evaluateActiveContext(activeContext, data.turn_id);
  } catch {
    if (file) routeCache.delete(file);
    return delegate("unreadable-transcript");
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {}
    }
  }
}

function canInspectCodexTranscript(data = {}, options = {}) {
  return !validateCodexRouteInputs(data, options).error;
}

module.exports = {
  isNonlocalCodexRequest,
  canInspectCodexTranscript,
  resolveCodexApprovalRoute,
  resolveCodexApprovalRouteAsync,
  clearCodexApprovalRouteCache,
};
