#!/usr/bin/env node
// Clawd — QoderWork hook (Phase 1: state-only).
//
// Registered in ~/.qoderwork/settings.json by hooks/qoderwork-install.js.
// Reads the hook payload from stdin (JSON with hook_event_name), POSTs a
// state event to the running Clawd server, and ALWAYS writes `{}` to stdout.
// Clawd never answers a QoderWork permission decision in Phase 1, so
// PermissionRequest / PermissionDenied are observed as passive `working`
// state only and QoderWork's native permission flow stays in control.

const { createPidResolver, getPlatformConfig } = require("./shared-process");
const {
  NO_DECISION_OUTPUT,
  resolveWorkSessionTitle,
  createQoderFamilyHook,
} = require("./qoder-family-hook");

// QoderWork hook event → { state, event } for the Clawd state machine. Every
// event returns `{}` (no gating) in Phase 1.
const HOOK_MAP = {
  SessionStart:       { state: "idle",         event: "SessionStart" },
  UserPromptSubmit:   { state: "thinking",     event: "UserPromptSubmit" },
  PreToolUse:         { state: "working",      event: "PreToolUse" },
  PostToolUse:        { state: "working",      event: "PostToolUse" },
  PostToolUseFailure: { state: "error",        event: "PostToolUseFailure" },
  Stop:               { state: "attention",    event: "Stop" },
  Notification:       { state: "notification", event: "Notification" },
  // State-only: QoderWork's permission events are part of its normal working
  // flow (file reads, command execution, etc.), NOT user-facing notifications.
  PermissionRequest:  { state: "working",      event: "PreToolUse" },
  PermissionDenied:   { state: "working",      event: "PreToolUse" },
  SessionEnd:         { state: "sleeping",     event: "SessionEnd" },
};

// PermissionRequest / PermissionDenied fire 40+ times per task and QoderWork
// waits on the hook's stdout before continuing its native permission flow, so
// skip the process-tree walk (PowerShell snapshot on Windows) for them.
const PID_RESOLUTION_SKIP_EVENTS = new Set(["PermissionRequest", "PermissionDenied"]);

// Match `QoderWork` as an executable token (bounded by path separators,
// quotes, or whitespace). We deliberately do NOT match `qodercli` here
// because it is shared with Qoder IDE and cannot be attributed to
// QoderWork specifically.
function isQoderWorkAgentCommandLine(cmd) {
  if (typeof cmd !== "string") return false;
  const normalized = cmd.toLowerCase().replace(/\\/g, "/");
  return /(^|[\s"'/])qoderwork(\.exe)?($|[\s"'/])/.test(normalized);
}

const config = getPlatformConfig();
const defaultResolve = createPidResolver({
  agentNames: {
    // Only match QoderWork IDE process — `qodercli` is shared with Qoder IDE
    // and would cause cross-agent mis-attribution.
    win: new Set(["qoderwork.exe"]),
    mac: new Set(["qoderwork"]),
    linux: new Set(["qoderwork"]),
  },
  agentCmdlineCheck: isQoderWorkAgentCommandLine,
  platformConfig: config,
});

const adapter = createQoderFamilyHook({
  agentId: "qoderwork",
  namespace: "qoderwork",
  hookMap: HOOK_MAP,
  defaultResolve,
  pidResolutionSkipEvents: PID_RESOLUTION_SKIP_EVENTS,
  resolveSessionTitle: resolveWorkSessionTitle,
});

if (require.main === module) {
  adapter.main().then(() => process.exit(0), () => {
    process.stdout.write(`${NO_DECISION_OUTPUT}\n`);
    process.exit(0);
  });
}

module.exports = {
  HOOK_MAP: adapter.HOOK_MAP,
  NO_DECISION_OUTPUT: adapter.NO_DECISION_OUTPUT,
  buildStateBody: adapter.buildStateBody,
  sendHookEvent: adapter.sendHookEvent,
  normalizeSessionId: adapter.normalizeSessionId,
  normalizeToolMatchValue: adapter.normalizeToolMatchValue,
  buildToolInputFingerprint: adapter.buildToolInputFingerprint,
  isQoderWorkAgentCommandLine,
  resolveHookName: adapter.resolveHookName,
  shouldResolvePid: adapter.shouldResolvePid,
  main: adapter.main,
};
