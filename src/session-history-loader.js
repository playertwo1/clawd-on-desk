"use strict";

// Main-process reader for the durable session history store.
//
// hooks/session-history.js owns the on-disk format and stays dependency-free
// so it can run inside a hook. This module adds the two things only the main
// process can know: which sessions are already on screen, and whether Claude
// Code still holds a transcript for a row we are about to offer to resume.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { loadSessionHistoryAsync, normalizeClaudeProfile } = require("../hooks/session-history");
const { normalizeClaudeSessionId } = require("../hooks/claude-session-id");
const { extractPromptTitle } = require("../hooks/cursor-session-title");

const DEFAULT_HISTORY_LIMIT = 25;
const DEFAULT_IO_CONCURRENCY = 12;
const DEFAULT_TRANSCRIPT_INDEX_TTL_MS = 5_000;
const DEFAULT_MAX_INDEX_DIRS = 128;
const DEFAULT_MAX_INDEX_ENTRIES = 10_000;
const MAX_TRANSCRIPT_INDEX_CACHE_KEYS = 32;

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  if (items.length === 0) return results;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  async function runWorker() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await worker(items[index], index);
    }
  }
  const workers = [];
  for (let i = 0; i < limit; i++) workers.push(runWorker());
  await Promise.all(workers);
  return results;
}

function resolveIoConcurrency(options = {}) {
  return Number.isFinite(options.ioConcurrency) && options.ioConcurrency > 0
    ? Math.floor(options.ioConcurrency)
    : DEFAULT_IO_CONCURRENCY;
}

// Claude Code stores transcripts at
//   ~/.claude/projects/<encoded cwd>/<sessionId>.jsonl
// where the encoding replaces every character outside [A-Za-z0-9-] with "-".
// The mapping is lossy and therefore one-way, which is all a lookup needs.
function encodeClaudeProjectDir(cwd) {
  if (typeof cwd !== "string" || !cwd) return null;
  return cwd.replace(/[^A-Za-z0-9-]/g, "-");
}

function getClaudeProjectsDir(profile, options = {}) {
  const normalizedProfile = normalizeClaudeProfile(profile);
  if (!normalizedProfile) return null;
  if (normalizedProfile.kind === "default") {
    if (typeof options.claudeProjectsDir === "string" && options.claudeProjectsDir) {
      return path.resolve(options.claudeProjectsDir);
    }
    return path.join(os.homedir(), ".claude", "projects");
  }
  return path.join(normalizedProfile.configDir, "projects");
}

/**
 * Does Claude Code still hold a transcript for this row?
 *
 * Deliberately fails open. The directory layout above is Claude Code's private
 * detail, so an unrecognized shape must read as "unknown", never as "gone" —
 * hiding a session the user could actually resume is the worse error.
 *
 * When the transcript is not in the recorded cwd's project directory — or the
 * cwd maps to no project directory at all — the session is still looked up by
 * id across the other project directories, because that is what
 * `claude --resume <id>` itself does; a worktree or moved checkout keeps a
 * resumable transcript under a different directory. "Confidently missing"
 * therefore means, per path: (a) the cwd's project directory exists, the
 * transcript is absent from it, and the cross-directory scan completed
 * without finding the id; (b) the cwd has no project directory and the scan
 * completed without finding the id — in that branch a miss still reads as
 * "unknown", because a moved checkout makes where the transcript should live
 * itself uncertain. An unreadable projects root or subdirectory, or a scan
 * truncated by directory/entry budget, keeps every verdict at "unknown".
 *
 * Returns Promise<true (present) | false (confidently missing) | null (unknown)>.
 */
async function probeTranscript(
  agentId,
  sessionId,
  cwd,
  profile,
  options = {},
  projectEntriesCache = null
) {
  return (await locateTranscript(agentId, sessionId, cwd, profile, options, projectEntriesCache))
    .present;
}

// Same verdict as probeTranscript, plus the path and lstat metadata of the
// transcript that earned a "present" verdict: the file that passed the
// regular-file / not-a-symlink / non-empty check, in whichever project
// directory the lookup found it. The path and stat are null unless
// present === true, so callers never read a file the probe did not vouch for.
async function locateTranscript(
  agentId,
  sessionId,
  cwd,
  profile,
  options = {},
  projectEntriesCache = null
) {
  const unknown = { present: null, path: null, stat: null };
  if (agentId !== "claude-code") return unknown;
  try {
    if (!sessionId || normalizeClaudeSessionId(sessionId) !== sessionId) return unknown;
  } catch {
    return unknown;
  }
  const dirName = encodeClaudeProjectDir(cwd);
  if (!dirName) return unknown;
  const projectsDir = getClaudeProjectsDir(profile, options);
  if (!projectsDir) return unknown;
  const projectDir = path.join(projectsDir, dirName);
  try {
    const stat = await fs.promises.lstat(projectDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return unknown;
  } catch {
    const located = await findTranscriptAcrossProjects(
      projectsDir,
      sessionId,
      projectEntriesCache,
      options
    );
    return located.present === true ? located : unknown;
  }
  try {
    const transcript = path.join(projectDir, `${sessionId}.jsonl`);
    const stat = await fs.promises.lstat(transcript);
    if (stat.isFile() && !stat.isSymbolicLink() && stat.size > 0) {
      return {
        present: true,
        path: transcript,
        stat: { mtimeMs: stat.mtimeMs, size: stat.size },
      };
    }
    return { present: false, path: null, stat: null };
  } catch (err) {
    if (!err || err.code !== "ENOENT") return unknown;
    return findTranscriptAcrossProjects(projectsDir, sessionId, projectEntriesCache, options);
  }
}

// `projectEntriesCache` lets one loadResumableSessionHistory pass share its
// directory listings and in-flight index build instead of re-reading the
// filesystem per row. Across rapid Dashboard refreshes, `transcriptIndexCache`
// also caches completed/bounded index snapshots for a short TTL keyed by
// projects root and scan budget.
const TRANSCRIPT_INDEX_KEY = "\0transcript-index";
const transcriptIndexCache = new Map();

function clearTranscriptIndexCache() {
  transcriptIndexCache.clear();
}

function getTranscriptIndexBudget(options = {}) {
  const maxDirs =
    Number.isFinite(options.maxTranscriptIndexDirs) && options.maxTranscriptIndexDirs >= 0
      ? Math.floor(options.maxTranscriptIndexDirs)
      : DEFAULT_MAX_INDEX_DIRS;
  const maxEntries =
    Number.isFinite(options.maxTranscriptIndexEntries) && options.maxTranscriptIndexEntries >= 0
      ? Math.floor(options.maxTranscriptIndexEntries)
      : DEFAULT_MAX_INDEX_ENTRIES;
  const ttlMs =
    Number.isFinite(options.transcriptIndexTtlMs) && options.transcriptIndexTtlMs >= 0
      ? options.transcriptIndexTtlMs
      : DEFAULT_TRANSCRIPT_INDEX_TTL_MS;
  const cacheNow = typeof options.cacheNow === "function" ? options.cacheNow : Date.now;
  return { maxDirs, maxEntries, ttlMs, cacheNow };
}

function pruneTranscriptIndexCache(nowMs) {
  for (const [key, entry] of transcriptIndexCache) {
    if (entry.expiresAt <= nowMs) transcriptIndexCache.delete(key);
  }
  while (transcriptIndexCache.size > MAX_TRANSCRIPT_INDEX_CACHE_KEYS) {
    const oldestKey = transcriptIndexCache.keys().next().value;
    transcriptIndexCache.delete(oldestKey);
  }
}

// Returns { present: true, path, stat } when a verified copy is found,
// { present: false, path: null, stat: null } when every project directory was
// scanned within budget and the id is nowhere, or
// { present: null, path: null, stat: null } when the scan cannot claim absence
// (the projects root or a subdirectory is unreadable, or the scan hit its
// directory/entry budget).
async function findTranscriptAcrossProjects(
  projectsDir,
  sessionId,
  projectEntriesCache,
  options = {}
) {
  const cache = projectEntriesCache || new Map();
  const resolvedRoot = path.resolve(projectsDir);
  const { maxDirs, maxEntries, ttlMs, cacheNow } = getTranscriptIndexBudget(options);
  const indexKey = `${resolvedRoot}${TRANSCRIPT_INDEX_KEY}:${maxDirs}:${maxEntries}`;

  let indexPromise = cache.get(indexKey);
  if (indexPromise === undefined) {
    const nowMs = cacheNow();
    if (ttlMs > 0) {
      const cached = transcriptIndexCache.get(indexKey);
      if (cached && cached.expiresAt > nowMs) {
        indexPromise = cached.promise;
      } else if (cached) {
        transcriptIndexCache.delete(indexKey);
      }
    }
    if (indexPromise === undefined) {
      indexPromise = buildTranscriptIndex(projectsDir, cache, options, { maxDirs, maxEntries });
      if (ttlMs > 0) {
        pruneTranscriptIndexCache(nowMs);
        const entry = { promise: indexPromise, expiresAt: nowMs + ttlMs };
        transcriptIndexCache.set(indexKey, entry);
        // Never cache a failed root scan (null) across refreshes.
        indexPromise
          .then((result) => {
            if (!result && transcriptIndexCache.get(indexKey) === entry) {
              transcriptIndexCache.delete(indexKey);
            }
          })
          .catch(() => {
            if (transcriptIndexCache.get(indexKey) === entry) {
              transcriptIndexCache.delete(indexKey);
            }
          });
      }
    }
    cache.set(indexKey, indexPromise);
  }

  const index = await indexPromise;
  if (!index) return { present: null, path: null, stat: null };
  const dirs = index.files.get(`${sessionId}.jsonl`);
  if (!dirs) return { present: index.complete ? false : null, path: null, stat: null };
  for (const dir of dirs) {
    // The name matches; verify it is a real transcript before claiming it.
    const candidate = path.join(dir, `${sessionId}.jsonl`);
    try {
      const stat = await fs.promises.lstat(candidate);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size > 0) {
        return {
          present: true,
          path: candidate,
          stat: { mtimeMs: stat.mtimeMs, size: stat.size },
        };
      }
    } catch {
      /* keep scanning the other project directories */
    }
  }
  return { present: null, path: null, stat: null }; // named in the index, but no copy could be verified
}

// One bounded pass over the projects root: every scanned subdirectory's file
// names folded into Map<fileName, dirPath[]>. `complete` records whether every
// directory could be listed within the configured directory and entry budgets
// — an unreadable directory or budget truncation means the scan cannot claim
// absence.
async function buildTranscriptIndex(projectsDir, cache, options = {}, budget = null) {
  const { maxDirs, maxEntries } = budget || getTranscriptIndexBudget(options);
  const concurrency = resolveIoConcurrency(options);

  let subdirsPromise = cache.get(projectsDir);
  if (subdirsPromise === undefined) {
    subdirsPromise = fs.promises
      .readdir(projectsDir, { withFileTypes: true })
      .then((entries) =>
        entries
          .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
          .map((entry) => entry.name)
      )
      .catch(() => null);
    cache.set(projectsDir, subdirsPromise);
  }
  const subdirs = await subdirsPromise;
  if (!subdirs) return null;

  let complete = true;
  let subdirsToScan = subdirs;
  if (subdirs.length > maxDirs) {
    complete = false;
    subdirsToScan = subdirs.slice(0, maxDirs);
  }

  const files = new Map();
  let entriesScanned = 0;

  await mapWithConcurrency(subdirsToScan, concurrency, async (name) => {
    if (entriesScanned >= maxEntries) {
      complete = false;
      return;
    }
    const dir = path.join(projectsDir, name);
    let fileNamesPromise = cache.get(dir);
    if (fileNamesPromise === undefined) {
      fileNamesPromise = fs.promises.readdir(dir).catch(() => null);
      cache.set(dir, fileNamesPromise);
    }
    const fileNames = await fileNamesPromise;
    if (!fileNames) {
      complete = false;
      return;
    }
    for (const fileName of fileNames) {
      if (entriesScanned >= maxEntries) {
        complete = false;
        break;
      }
      entriesScanned += 1;
      const known = files.get(fileName);
      if (known) known.push(dir);
      else files.set(fileName, [dir]);
    }
  });

  return { files, complete };
}

/**
 * History rows ready for the Dashboard's resume list.
 *
 * Sessions already present in the live snapshot are filtered out: the
 * Dashboard shows those in its own list, and offering "resume" for a
 * conversation that is running would invite a duplicate process.
 *
 * Every stored record is probed, not just the first `limit`: the store keeps
 * up to 200 files and ranks them by recency, so records whose cwd never held
 * a transcript (daemon-born rows, vanished worktrees) must not be able to
 * crowd resumable sessions out of the visible list before the probe runs.
 * Rows split into two groups instead:
 *   - "confirmed": the transcript probe says present. These keep the recency
 *     ranking and fill the visible list up to `limit`.
 *   - "other": probe false, unknown, or a v1 profile that cannot be probed.
 *     Every one of them is still returned, behind the confirmed rows, for the
 *     Dashboard's collapsed group — the probe is a hint, never a gate.
 */
async function loadResumableSessionHistory(options = {}) {
  const limit =
    Number.isFinite(options.limit) && options.limit > 0 ? options.limit : DEFAULT_HISTORY_LIMIT;
  const concurrency = resolveIoConcurrency(options);
  const activeRawSessionIds =
    options.activeRawSessionIds instanceof Set ? options.activeRawSessionIds : new Set();

  const records = await loadSessionHistoryAsync({ ...options, limit: undefined });
  const candidateRecords = records.filter((record) => !activeRawSessionIds.has(record.sessionId));
  const projectEntriesCache = new Map();
  const existingDirCache = new Map();

  function checkExistingDirectoryCached(cwd) {
    let cached = existingDirCache.get(cwd);
    if (cached === undefined) {
      cached = isExistingDirectory(cwd);
      existingDirCache.set(cwd, cached);
    }
    return cached;
  }

  // The transcript a row's probe verified (plus its lstat metadata), kept out
  // of the returned object: those rows travel over IPC to the Dashboard, and
  // the path must not.
  const locatedTranscripts = new Map();

  const probedRows = await mapWithConcurrency(candidateRecords, concurrency, async (record) => {
    const profileVerified = record.version >= 2 && !!normalizeClaudeProfile(record.profile);
    const located = profileVerified
      ? await locateTranscript(
          record.agentId,
          record.sessionId,
          record.cwd,
          record.profile,
          options,
          projectEntriesCache
        )
      : { present: null, path: null, stat: null };
    const transcript = located.present;
    const cwdExists =
      profileVerified && transcript === true
        ? await checkExistingDirectoryCached(record.cwd)
        : false;
    const row = {
      agentId: record.agentId,
      sessionId: record.sessionId,
      historyKey: record.historyKey,
      cwd: record.cwd,
      title: record.title || null,
      lastState: record.lastState,
      firstSeenAt: record.firstSeenAt,
      lastEventAt: record.lastEventAt,
      endedAt: record.endedAt,
      interrupted: record.interrupted,
      // null means "could not determine" — the row is still offered.
      transcriptPresent: transcript,
      resumeDisabledReason: profileVerified ? null : "profile-unverified",
      // A row leads the visible list only when a resume from it can work:
      // the transcript must be present AND the recorded cwd must still exist
      // (resolveResumeTarget refuses vanished folders, so leading with them
      // would offer a resume that always fails). Rows that fail either check
      // still render, folded, with their button untouched.
      group: profileVerified && transcript === true && cwdExists ? "confirmed" : "other",
    };
    if (transcript === true) {
      locatedTranscripts.set(row, { path: located.path, stat: located.stat });
    }
    return row;
  });

  const confirmed = [];
  const other = [];
  for (const row of probedRows) {
    (row.group === "confirmed" ? confirmed : other).push(row);
  }

  // Titles are read only for the rows that actually reach the Dashboard: the
  // confirmed head is capped at `limit` first, so a transcript outside the
  // visible list is never opened. "other" rows with a present transcript (the
  // cwd is gone but the file survives) are shown folded and still named; the
  // rest have no verified file to read.
  const visible = [...confirmed.slice(0, limit), ...other];
  const needsTitle = visible.filter(
    (row) => !row.title && row.transcriptPresent === true && locatedTranscripts.has(row)
  );
  await mapWithConcurrency(needsTitle, concurrency, async (row) => {
    const info = locatedTranscripts.get(row);
    if (info && info.path) {
      row.title = await extractTitleFromTranscript(info.path, info.stat);
    }
  });
  return visible;
}

// resolveResumeTarget's folder check, shared with the confirmed grouping: a
// resume target must be an absolute path to a directory that still exists.
async function isExistingDirectory(candidate) {
  if (typeof candidate !== "string" || !candidate || !path.isAbsolute(candidate)) return false;
  try {
    const stat = await fs.promises.lstat(candidate);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Most sessions never carry a title in their hook payloads, so the resume
 * list shows opaque session ids. The first thing the user actually typed
 * names the session better than anything else clawd has: read it from the
 * transcript's head — a growing window with a hard cap, never the whole
 * file — and only for rows whose transcript the probe already confirmed,
 * because a vanished file has nothing to name. The prompt-to-title rule
 * is exactly the live one (extractPromptTitle): first non-empty line, no
 * title when that line is secret-shaped, capped at 40 chars.
 */
// Dashboard refreshes re-run extraction for the same unchanged files; the
// cache makes the second pass cost zero extra stats or opens when lstat
// metadata is reused from locateTranscript. A null result is cached too:
// "could not name it" will not change until the file does.
const titleCache = new Map();

function clearTitleExtractionCache() {
  titleCache.clear();
}

async function extractTitleFromTranscript(transcriptPath, knownStat = null) {
  let stat = knownStat;
  if (!stat || !Number.isFinite(stat.mtimeMs) || !Number.isFinite(stat.size)) {
    try {
      stat = await fs.promises.stat(transcriptPath);
    } catch {
      return null;
    }
  }
  const cacheKey = `${stat.mtimeMs}:${stat.size}`;
  const cached = titleCache.get(transcriptPath);
  if (cached && cached.key === cacheKey) return cached.title;
  let title = null;
  try {
    title = await readTitleFromTranscript(transcriptPath, stat.size);
  } catch {
    // Transcript lines are Claude Code's private shape; one malformed row
    // must never take the whole resume list down with it.
    title = null;
  }
  titleCache.set(transcriptPath, { key: cacheKey, title });
  return title;
}

async function readTitleFromTranscript(transcriptPath, size) {
  let command = null; // first slash command, the fallback if no prompt is real
  let handle = null;
  try {
    handle = await fs.promises.open(transcriptPath, "r");
    for (const window of [16 * 1024, 64 * 1024, 256 * 1024, 1024 * 1024]) {
      const read = Math.min(window, size);
      let text;
      try {
        const buf = Buffer.alloc(read);
        const { bytesRead } = await handle.read(buf, 0, read, 0);
        text = buf.toString("utf8", 0, bytesRead);
      } catch {
        return null;
      }
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue; // a line cut off by the window, or a huge single record
        }
        if (!entry || entry.type !== "user" || entry.isMeta || entry.isSidechain) continue;
        const content = entry.message && entry.message.content;
        // A real tool result is a typed block in the content array; a user who
        // merely types the word "tool_result" is not one.
        if (Array.isArray(content) && content.some((part) => part && part.type === "tool_result"))
          continue;
        const raw =
          typeof content === "string"
            ? content
            : Array.isArray(content)
              ? (content.find((part) => part && part.type === "text") || {}).text || ""
              : "";
        const clean = String(raw).trim();
        const slash = clean.match(/^<command-message>([\w:-]+)/);
        if (slash) {
          if (!command) command = `/${slash[1]}`;
          continue;
        }
        if (clean.startsWith("<")) continue; // other machine-generated wrappers
        // The live prompt-title rule (extractPromptTitle): first non-empty line,
        // no title when that line is secret-shaped, capped at 40 chars. The
        // verdict is final — a secret opening line means "no safe name", not
        // "keep looking at later prompts".
        return extractPromptTitle(clean);
      }
      if (read >= size) return command; // whole file scanned, no plain prompt
    }
    return command; // head capped short of the file end; keep the command found
  } catch {
    return null;
  } finally {
    // A read error must not leak the descriptor it was opened with.
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        /* the read result decides */
      }
    }
  }
}

/**
 * Resolve a resume request coming from the Dashboard back to a trusted row.
 *
 * The renderer sends only an agent id and opaque history key. Everything the launcher
 * acts on — above all the working directory — is read back from the store here
 * rather than taken from the message, so a renderer cannot choose the folder a
 * session is relaunched in.
 */
async function resolveResumeTarget(agentId, historyKey, options = {}) {
  if (
    agentId !== "claude-code" ||
    typeof historyKey !== "string" ||
    !/^[a-f0-9]{32}$/.test(historyKey)
  )
    return null;
  const records = await loadSessionHistoryAsync({ ...options, limit: undefined });
  const match = records.find(
    (record) => record.agentId === agentId && record.historyKey === historyKey
  );
  if (!match) return null;
  const profile = match.version >= 2 ? normalizeClaudeProfile(match.profile) : null;
  if (!profile) return null;
  if (!(await isExistingDirectory(match.cwd))) {
    return null; // the project folder is gone; resuming there would fail anyway.
  }
  return {
    agentId: match.agentId,
    sessionId: match.sessionId,
    historyKey: match.historyKey,
    cwd: match.cwd,
    profile,
  };
}

module.exports = {
  DEFAULT_HISTORY_LIMIT,
  DEFAULT_IO_CONCURRENCY,
  DEFAULT_TRANSCRIPT_INDEX_TTL_MS,
  DEFAULT_MAX_INDEX_DIRS,
  DEFAULT_MAX_INDEX_ENTRIES,
  encodeClaudeProjectDir,
  getClaudeProjectsDir,
  probeTranscript,
  loadResumableSessionHistory,
  clearTitleExtractionCache,
  clearTranscriptIndexCache,
  resolveResumeTarget,
};
