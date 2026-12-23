const fs = require("fs");
const os = require("os");
const path = require("path");

const SESSION_INDEX_READ_MAX_BYTES = 512 * 1024;
const MAX_CACHE_ENTRIES = 8;
const TAIL_SIGNATURE_BYTES = 64;
const RACY_STAT_WINDOW_MS = 100;

const indexCache = new Map();

function getCodexDir() {
  const configured = process.env.CODEX_HOME;
  if (typeof configured === "string" && configured.trim()) {
    return configured.trim();
  }
  return path.join(os.homedir(), ".codex");
}

function bareCodexSessionId(sessionId) {
  if (typeof sessionId !== "string") return null;
  const trimmed = sessionId.trim();
  if (!trimmed) return null;
  return trimmed.startsWith("codex:") ? trimmed.slice("codex:".length) : trimmed;
}

function normalizeThreadName(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function sameFileIdentity(cached, stat) {
  return (
    cached.dev === stat.dev &&
    cached.ino === stat.ino &&
    Object.is(cached.birthtimeMs, stat.birthtimeMs)
  );
}

function isRacilyClean(stat, nowMs) {
  return !(nowMs - stat.mtimeMs >= RACY_STAT_WINDOW_MS);
}

function setCacheEntry(key, entry) {
  indexCache.delete(key);
  indexCache.set(key, entry);
  while (indexCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = indexCache.keys().next().value;
    indexCache.delete(oldestKey);
  }
}

function readRange(filePath, start, length) {
  if (length <= 0) return Buffer.alloc(0);
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const bytesRead = fs.readSync(fd, buf, totalRead, length - totalRead, start + totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    return totalRead === length ? buf : buf.subarray(0, totalRead);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function parseIndexLine(line, offset, entries) {
  if (!line.trim()) return;
  try {
    const entry = JSON.parse(line);
    if (!entry || typeof entry.id !== "string" || !entry.id) return;
    const name = normalizeThreadName(entry.thread_name);
    if (name) entries.set(entry.id, { name, offset });
  } catch {}
}

function parseLinesFromBuffer(buffer, bufferStartOffset, entries) {
  let pos = 0;
  const len = buffer.length;
  while (pos < len) {
    const nl = buffer.indexOf(0x0a, pos);
    if (nl === -1) {
      const trailing = buffer.subarray(pos);
      const trailingOffset = bufferStartOffset + pos;
      parseIndexLine(trailing.toString("utf8"), trailingOffset, entries);
      return {
        trailingFragment: Buffer.from(trailing),
        trailingOffset,
      };
    }
    const lineEnd = nl > pos && buffer[nl - 1] === 0x0d ? nl - 1 : nl;
    if (lineEnd > pos) {
      parseIndexLine(buffer.toString("utf8", pos, lineEnd), bufferStartOffset + pos, entries);
    }
    pos = nl + 1;
  }
  return {
    trailingFragment: Buffer.alloc(0),
    trailingOffset: bufferStartOffset + len,
  };
}

function pruneEntriesBefore(entries, windowStart) {
  if (windowStart <= 0) return;
  for (const [id, record] of entries) {
    if (record.offset < windowStart) {
      entries.delete(id);
    }
  }
}

function computeTailSignature(prevSignature, appended) {
  if (appended.length >= TAIL_SIGNATURE_BYTES) {
    return Buffer.from(appended.subarray(appended.length - TAIL_SIGNATURE_BYTES));
  }
  if (!prevSignature || prevSignature.length === 0) {
    return Buffer.from(appended);
  }
  const combined = Buffer.concat([prevSignature, appended]);
  return combined.length > TAIL_SIGNATURE_BYTES
    ? Buffer.from(combined.subarray(combined.length - TAIL_SIGNATURE_BYTES))
    : combined;
}

function loadCachedIndex(filePath, maxBytes) {
  const key = `${filePath}\0${maxBytes}`;
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    indexCache.delete(key);
    return null;
  }

  const nowMs = Date.now();
  const windowStart = Math.max(0, stat.size - maxBytes);
  const cached = indexCache.get(key);

  if (
    cached &&
    !cached.racilyClean &&
    sameFileIdentity(cached, stat) &&
    cached.size === stat.size &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.ctimeMs === stat.ctimeMs
  ) {
    setCacheEntry(key, cached);
    return { entries: cached.entries, windowStart };
  }

  let fallbackBuf = null;
  if (
    cached &&
    sameFileIdentity(cached, stat) &&
    stat.size > cached.size &&
    cached.readOffset > windowStart
  ) {
    try {
      const sigLen = Math.min(cached.tailSignature.length, cached.readOffset - windowStart);
      const readStart = cached.readOffset - sigLen;
      const expectedLen = stat.size - readStart;
      const chunk = readRange(filePath, readStart, expectedLen);
      const signatureMatches =
        sigLen === 0 ||
        (chunk.length >= sigLen &&
          chunk
            .subarray(0, sigLen)
            .equals(cached.tailSignature.subarray(cached.tailSignature.length - sigLen)));

      if (signatureMatches) {
        const appended = sigLen > 0 ? chunk.subarray(sigLen) : chunk;
        let parseBuf = appended;
        let parseStartOffset = cached.readOffset;
        if (cached.trailingFragment.length > 0) {
          if (cached.trailingOffset < windowStart) {
            const sliceStart = windowStart - cached.trailingOffset;
            const trimmedFragment = cached.trailingFragment.subarray(sliceStart);
            parseBuf =
              trimmedFragment.length > 0 ? Buffer.concat([trimmedFragment, appended]) : appended;
            parseStartOffset = windowStart;
          } else {
            parseBuf = Buffer.concat([cached.trailingFragment, appended]);
            parseStartOffset = cached.trailingOffset;
          }
        }
        const { trailingFragment, trailingOffset } = parseLinesFromBuffer(
          parseBuf,
          parseStartOffset,
          cached.entries
        );
        pruneEntriesBefore(cached.entries, windowStart);
        if (chunk.length < expectedLen) {
          indexCache.delete(key);
          return { entries: cached.entries, windowStart };
        }
        cached.size = stat.size;
        cached.mtimeMs = stat.mtimeMs;
        cached.ctimeMs = stat.ctimeMs;
        cached.racilyClean = isRacilyClean(stat, nowMs);
        cached.readOffset = cached.readOffset + appended.length;
        cached.trailingFragment = trailingFragment;
        cached.trailingOffset = trailingOffset;
        cached.tailSignature = computeTailSignature(cached.tailSignature, appended);
        setCacheEntry(key, cached);
        return { entries: cached.entries, windowStart };
      }

      if (readStart === windowStart) {
        fallbackBuf = chunk;
      }
    } catch {
      indexCache.delete(key);
      return null;
    }
  }

  indexCache.delete(key);
  const entries = new Map();
  const readLen = stat.size - windowStart;
  if (readLen <= 0) {
    setCacheEntry(key, {
      dev: stat.dev,
      ino: stat.ino,
      birthtimeMs: stat.birthtimeMs,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      racilyClean: isRacilyClean(stat, nowMs),
      readOffset: stat.size,
      trailingFragment: Buffer.alloc(0),
      trailingOffset: stat.size,
      tailSignature: Buffer.alloc(0),
      entries,
    });
    return { entries, windowStart };
  }

  try {
    const buf = fallbackBuf !== null ? fallbackBuf : readRange(filePath, windowStart, readLen);
    const { trailingFragment, trailingOffset } = parseLinesFromBuffer(buf, windowStart, entries);
    if (buf.length === readLen) {
      setCacheEntry(key, {
        dev: stat.dev,
        ino: stat.ino,
        birthtimeMs: stat.birthtimeMs,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        racilyClean: isRacilyClean(stat, nowMs),
        readOffset: windowStart + buf.length,
        trailingFragment,
        trailingOffset,
        tailSignature: computeTailSignature(null, buf),
        entries,
      });
    }
    return { entries, windowStart };
  } catch {
    indexCache.delete(key);
    return null;
  }
}

// One bounded index read serves every tracked session in a monitor poll.
function readCodexThreadNames(sessionIds, options = {}) {
  const wanted = new Set(Array.from(sessionIds, bareCodexSessionId).filter(Boolean));
  const names = new Map();
  if (!wanted.size) return names;
  const maxBytes = options.maxBytes === undefined ? SESSION_INDEX_READ_MAX_BYTES : options.maxBytes;
  if (typeof maxBytes !== "number" || !(maxBytes > 0)) return names;
  const codexDir =
    typeof options.codexDir === "string" && options.codexDir ? options.codexDir : getCodexDir();
  const filePath = path.resolve(codexDir, "session_index.jsonl");
  const loaded = loadCachedIndex(filePath, maxBytes);
  if (!loaded) return names;
  for (const id of wanted) {
    const record = loaded.entries.get(id);
    if (record && record.offset >= loaded.windowStart) {
      names.set(id, record.name);
    }
  }
  return names;
}

function readCodexThreadName(sessionId, options = {}) {
  const id = bareCodexSessionId(sessionId);
  return id ? readCodexThreadNames([sessionId], options).get(id) || null : null;
}

async function readRangeAsync(filePath, start, length) {
  if (length <= 0) return Buffer.alloc(0);
  let handle;
  try {
    handle = await fs.promises.open(filePath, "r");
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const { bytesRead } = await handle.read(
        buf,
        totalRead,
        length - totalRead,
        start + totalRead
      );
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    return totalRead === length ? buf : buf.subarray(0, totalRead);
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {}
    }
  }
}

async function loadCachedIndexAsync(filePath, maxBytes) {
  const key = `${filePath}\0${maxBytes}`;
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    indexCache.delete(key);
    return null;
  }

  const nowMs = Date.now();
  const windowStart = Math.max(0, stat.size - maxBytes);
  const cached = indexCache.get(key);

  if (
    cached &&
    !cached.racilyClean &&
    sameFileIdentity(cached, stat) &&
    cached.size === stat.size &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.ctimeMs === stat.ctimeMs
  ) {
    setCacheEntry(key, cached);
    return { entries: cached.entries, windowStart };
  }

  let fallbackBuf = null;
  if (
    cached &&
    sameFileIdentity(cached, stat) &&
    stat.size > cached.size &&
    cached.readOffset > windowStart
  ) {
    try {
      const sigLen = Math.min(cached.tailSignature.length, cached.readOffset - windowStart);
      const readStart = cached.readOffset - sigLen;
      const expectedLen = stat.size - readStart;
      const chunk = await readRangeAsync(filePath, readStart, expectedLen);
      const signatureMatches =
        sigLen === 0 ||
        (chunk.length >= sigLen &&
          chunk
            .subarray(0, sigLen)
            .equals(cached.tailSignature.subarray(cached.tailSignature.length - sigLen)));

      if (signatureMatches) {
        const appended = sigLen > 0 ? chunk.subarray(sigLen) : chunk;
        let parseBuf = appended;
        let parseStartOffset = cached.readOffset;
        if (cached.trailingFragment.length > 0) {
          if (cached.trailingOffset < windowStart) {
            const sliceStart = windowStart - cached.trailingOffset;
            const trimmedFragment = cached.trailingFragment.subarray(sliceStart);
            parseBuf =
              trimmedFragment.length > 0 ? Buffer.concat([trimmedFragment, appended]) : appended;
            parseStartOffset = windowStart;
          } else {
            parseBuf = Buffer.concat([cached.trailingFragment, appended]);
            parseStartOffset = cached.trailingOffset;
          }
        }
        const { trailingFragment, trailingOffset } = parseLinesFromBuffer(
          parseBuf,
          parseStartOffset,
          cached.entries
        );
        pruneEntriesBefore(cached.entries, windowStart);
        if (chunk.length < expectedLen) {
          indexCache.delete(key);
          return { entries: cached.entries, windowStart };
        }
        cached.size = stat.size;
        cached.mtimeMs = stat.mtimeMs;
        cached.ctimeMs = stat.ctimeMs;
        cached.racilyClean = isRacilyClean(stat, nowMs);
        cached.readOffset = cached.readOffset + appended.length;
        cached.trailingFragment = trailingFragment;
        cached.trailingOffset = trailingOffset;
        cached.tailSignature = computeTailSignature(cached.tailSignature, appended);
        setCacheEntry(key, cached);
        return { entries: cached.entries, windowStart };
      }

      if (readStart === windowStart) {
        fallbackBuf = chunk;
      }
    } catch {
      indexCache.delete(key);
      return null;
    }
  }

  indexCache.delete(key);
  const entries = new Map();
  const readLen = stat.size - windowStart;
  if (readLen <= 0) {
    setCacheEntry(key, {
      dev: stat.dev,
      ino: stat.ino,
      birthtimeMs: stat.birthtimeMs,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      racilyClean: isRacilyClean(stat, nowMs),
      readOffset: stat.size,
      trailingFragment: Buffer.alloc(0),
      trailingOffset: stat.size,
      tailSignature: Buffer.alloc(0),
      entries,
    });
    return { entries, windowStart };
  }

  try {
    const buf =
      fallbackBuf !== null ? fallbackBuf : await readRangeAsync(filePath, windowStart, readLen);
    const { trailingFragment, trailingOffset } = parseLinesFromBuffer(buf, windowStart, entries);
    if (buf.length === readLen) {
      setCacheEntry(key, {
        dev: stat.dev,
        ino: stat.ino,
        birthtimeMs: stat.birthtimeMs,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        racilyClean: isRacilyClean(stat, nowMs),
        readOffset: windowStart + buf.length,
        trailingFragment,
        trailingOffset,
        tailSignature: computeTailSignature(null, buf),
        entries,
      });
    }
    return { entries, windowStart };
  } catch {
    indexCache.delete(key);
    return null;
  }
}

async function readCodexThreadNamesAsync(sessionIds, options = {}) {
  const wanted = new Set(Array.from(sessionIds, bareCodexSessionId).filter(Boolean));
  const names = new Map();
  if (!wanted.size) return names;
  const maxBytes = options.maxBytes === undefined ? SESSION_INDEX_READ_MAX_BYTES : options.maxBytes;
  if (typeof maxBytes !== "number" || !(maxBytes > 0)) return names;
  const codexDir =
    typeof options.codexDir === "string" && options.codexDir ? options.codexDir : getCodexDir();
  const filePath = path.resolve(codexDir, "session_index.jsonl");
  const loaded = await loadCachedIndexAsync(filePath, maxBytes);
  if (!loaded) return names;
  for (const id of wanted) {
    const record = loaded.entries.get(id);
    if (record && record.offset >= loaded.windowStart) {
      names.set(id, record.name);
    }
  }
  return names;
}

async function readCodexThreadNameAsync(sessionId, options = {}) {
  const id = bareCodexSessionId(sessionId);
  if (!id) return null;
  const names = await readCodexThreadNamesAsync([sessionId], options);
  return names.get(id) || null;
}

module.exports = {
  bareCodexSessionId,
  readCodexThreadName,
  readCodexThreadNames,
  readCodexThreadNameAsync,
  readCodexThreadNamesAsync,
};
