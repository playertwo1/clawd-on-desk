#!/usr/bin/env node
// Clawd — QwenWork hook (Phase 1: state-only).
//
// Registered in ~/.QwenWorkCN/settings.json by hooks/qwenwork-install.js.
// Reads the hook payload from stdin (JSON with hook_event_name), POSTs a
// state event to the running Clawd server, and ALWAYS writes `{}` to stdout.
// Clawd never answers a QwenWork permission decision in Phase 1, so
// PermissionRequest / PermissionDenied are observed as passive `working`
// state only and QwenWork's native permission flow stays in control.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createPidResolver, getPlatformConfig } = require("./shared-process");
const {
  NO_DECISION_OUTPUT,
  resolveWorkSessionTitle,
  createQoderFamilyHook,
} = require("./qoder-family-hook");

const DEFAULT_HOOK_DEBUG_MAX_BYTES = 256 * 1024;
const HOOK_DEBUG_FIELDS_MAX = 64;
const HOOK_DEBUG_FIELD_NAME_MAX = 64;
const HOOK_DEBUG_DIR_MODE = 0o700;
const HOOK_DEBUG_FILE_MODE = 0o600;

// ── Debug logging ────────────────────────────────────────────────────────────
// QwenWork's stdin payload shape is not fully documented, so troubleshooting
// needs to see what actually arrived. There are TWO levels:
//   CLAWD_QWENWORK_HOOK_DEBUG=1      → summary only (field names + type/length)
//   CLAWD_QWENWORK_HOOK_DEBUG_RAW=1  → adds `rawPayload` (verbatim payload)
function readHookDebugMaxBytes(env = process.env) {
  const raw = env.CLAWD_QWENWORK_HOOK_DEBUG_MAX_BYTES;
  if (typeof raw !== "string" || !raw.trim()) return DEFAULT_HOOK_DEBUG_MAX_BYTES;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_HOOK_DEBUG_MAX_BYTES;
  return parsed;
}

function hookDebugMode(env = process.env) {
  if (!env || env.CLAWD_QWENWORK_HOOK_DEBUG !== "1") return "off";
  return env.CLAWD_QWENWORK_HOOK_DEBUG_RAW === "1" ? "raw" : "summary";
}

function describeDebugValue(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return `array(len=${value.length})`;
  const type = typeof value;
  if (type === "string") return `string(len=${value.length})`;
  if (type === "object") return `object(keys=${Object.keys(value).length})`;
  return type;
}

function summarizeHookPayload(payload) {
  if (payload === undefined || payload === null) return { present: false };
  if (typeof payload !== "object" || Array.isArray(payload)) {
    return { present: true, shape: describeDebugValue(payload) };
  }
  const keys = Object.keys(payload).sort();
  const fields = {};
  for (const key of keys.slice(0, HOOK_DEBUG_FIELDS_MAX)) {
    const name = key.length > HOOK_DEBUG_FIELD_NAME_MAX
      ? `${key.slice(0, HOOK_DEBUG_FIELD_NAME_MAX)}...`
      : key;
    fields[name] = describeDebugValue(payload[key]);
  }
  const summary = { present: true, shape: "object", keyCount: keys.length, fields };
  if (keys.length > HOOK_DEBUG_FIELDS_MAX) summary.fieldsTruncated = true;
  return summary;
}

function describeDebugError(err, mode) {
  const out = { name: (err && err.name) || "Error" };
  if (err && typeof err.code === "string" && err.code) out.code = err.code;
  if (mode === "raw") out.message = err && err.message ? String(err.message) : String(err);
  return out;
}

function ensureDebugDir(dir) {
  const created = fs.mkdirSync(dir, { recursive: true, mode: HOOK_DEBUG_DIR_MODE });
  if (created) {
    try { fs.chmodSync(created, HOOK_DEBUG_DIR_MODE); } catch {}
  }
}

function inspectDebugTarget(debugPath) {
  try {
    const stat = fs.lstatSync(debugPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return { writable: false };
    return { writable: true, exists: true, size: stat.size || 0, mode: stat.mode };
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { writable: true, exists: false, size: 0, mode: null };
    }
    return { writable: false };
  }
}

function appendHookDebug(entry, env = process.env) {
  const mode = hookDebugMode(env);
  if (mode === "off") return;
  const debugPath = env.CLAWD_QWENWORK_HOOK_DEBUG_PATH
    || path.join(os.homedir(), ".clawd", "qwenwork-hook-debug.jsonl");
  try {
    const record = { ...(entry && typeof entry === "object" ? entry : {}) };
    if (Object.prototype.hasOwnProperty.call(record, "payload")) {
      const payload = record.payload;
      delete record.payload;
      record.payloadSummary = summarizeHookPayload(payload);
      if (mode === "raw") record.rawPayload = payload === undefined ? null : payload;
    }
    if (Object.prototype.hasOwnProperty.call(record, "error")) {
      record.error = describeDebugError(record.error, mode);
    }

    const line = `${JSON.stringify(record)}\n`;
    const lineBytes = Buffer.byteLength(line);
    const maxBytes = readHookDebugMaxBytes(env);
    const target = inspectDebugTarget(debugPath);
    if (!target.writable) return;
    if (maxBytes > 0 && target.size + lineBytes > maxBytes) return;

    ensureDebugDir(path.dirname(debugPath));
    const noFollow = process.platform !== "win32" && Number.isInteger(fs.constants.O_NOFOLLOW)
      ? fs.constants.O_NOFOLLOW
      : 0;
    const flags = fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | noFollow;
    let fd;
    try {
      fd = fs.openSync(debugPath, flags, HOOK_DEBUG_FILE_MODE);
      const liveStat = fs.fstatSync(fd);
      if (!liveStat.isFile()) return;
      if (maxBytes > 0 && (liveStat.size || 0) + lineBytes > maxBytes) return;

      if (process.platform !== "win32" && (liveStat.mode & 0o077) !== 0) {
        fs.fchmodSync(fd, HOOK_DEBUG_FILE_MODE);
      }
      fs.writeSync(fd, line, null, "utf8");
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  } catch {}
}

// QwenWork hook event → { state, event } for the Clawd state machine. Every
// event returns `{}` (no gating) in Phase 1.
const HOOK_MAP = {
  SessionStart:       { state: "idle",         event: "SessionStart" },
  UserPromptSubmit:   { state: "thinking",     event: "UserPromptSubmit" },
  PreToolUse:         { state: "working",      event: "PreToolUse" },
  PostToolUse:        { state: "working",      event: "PostToolUse" },
  PostToolUseFailure: { state: "error",        event: "PostToolUseFailure" },
  Stop:               { state: "attention",    event: "Stop" },
  Notification:       { state: "notification", event: "Notification" },
  PermissionRequest:  { state: "working",      event: "PreToolUse" },
  PermissionDenied:   { state: "working",      event: "PreToolUse" },
  SessionEnd:         { state: "sleeping",     event: "SessionEnd" },
};

const PID_RESOLUTION_SKIP_EVENTS = new Set(["PermissionRequest", "PermissionDenied"]);

// Match `QwenWorkCN` as an executable token (bounded by path separators,
// quotes, or whitespace). On macOS the process name is "千问办公" (Chinese),
// so we also match the lowercase "qwenworkcn" for the executable path.
function isQwenWorkAgentCommandLine(cmd) {
  if (typeof cmd !== "string") return false;
  const normalized = cmd.toLowerCase().replace(/\\/g, "/");
  return /(^|[\s"'/])qwenworkcn(\.exe)?($|[\s"'/])/.test(normalized);
}

const config = getPlatformConfig();
const defaultResolve = createPidResolver({
  agentNames: {
    win: new Set(["qwenworkcn.exe"]),
    mac: new Set(["qwenworkcn"]),
    linux: new Set(),
  },
  agentCmdlineCheck: isQwenWorkAgentCommandLine,
  platformConfig: config,
});

const adapter = createQoderFamilyHook({
  agentId: "qwenwork",
  namespace: "qwenwork",
  hookMap: HOOK_MAP,
  defaultResolve,
  pidResolutionSkipEvents: PID_RESOLUTION_SKIP_EVENTS,
  resolveSessionTitle: resolveWorkSessionTitle,
  onMainResult: ({ argvEvent, payload, result }, env) => {
    appendHookDebug({
      argvEvent,
      payload: payload === undefined ? null : payload,
      resolvedHookName: result.hookName,
      posted: result.posted,
      port: result.port,
      bodyState: result.body && result.body.state,
      bodyEvent: result.body && result.body.event,
    }, env);
  },
  onMainError: ({ argvEvent, error }, env) => {
    appendHookDebug({ argvEvent, error }, env);
  },
});

if (require.main === module) {
  adapter.main().then(() => process.exit(0), () => {
    process.stdout.write(`${NO_DECISION_OUTPUT}\n`);
    process.exit(0);
  });
}

module.exports = {
  DEFAULT_HOOK_DEBUG_MAX_BYTES,
  HOOK_MAP: adapter.HOOK_MAP,
  NO_DECISION_OUTPUT: adapter.NO_DECISION_OUTPUT,
  appendHookDebug,
  hookDebugMode,
  summarizeHookPayload,
  buildStateBody: adapter.buildStateBody,
  sendHookEvent: adapter.sendHookEvent,
  normalizeSessionId: adapter.normalizeSessionId,
  normalizeToolMatchValue: adapter.normalizeToolMatchValue,
  buildToolInputFingerprint: adapter.buildToolInputFingerprint,
  isQwenWorkAgentCommandLine,
  resolveHookName: adapter.resolveHookName,
  shouldResolvePid: adapter.shouldResolvePid,
  main: adapter.main,
};
