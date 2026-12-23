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
const { createQoderFamilyHook } = require("./qoder-family-hook");

// QoderWork hook event → { state, event } for the Clawd state machine. Every
// event returns `{}` (no gating) in Phase 1.
const HOOK_MAP = {
  SessionStart: { state: "idle", event: "SessionStart" },
  UserPromptSubmit: { state: "thinking", event: "UserPromptSubmit" },
  PreToolUse: { state: "working", event: "PreToolUse" },
  PostToolUse: { state: "working", event: "PostToolUse" },
  PostToolUseFailure: { state: "error", event: "PostToolUseFailure" },
  Stop: { state: "attention", event: "Stop" },
  Notification: { state: "notification", event: "Notification" },
  // State-only: QoderWork's permission events are part of its normal working
  // flow (file reads, command execution, etc.), NOT user-facing notifications.
  // Map to "working" so the pet stays in its working animation instead of
  // flashing notification repeatedly (40+ events per task). The hook still
  // returns `{}` — Clawd never answers the permission decision in Phase 1.
  PermissionRequest: { state: "working", event: "PreToolUse" },
  PermissionDenied: { state: "working", event: "PreToolUse" },
  SessionEnd: { state: "sleeping", event: "SessionEnd" },
};

// PermissionRequest / PermissionDenied fire 40+ times per task and QoderWork
// waits on the hook's stdout before continuing its native permission flow, so
// skip the process-tree walk (PowerShell snapshot on Windows) for them. The
// server keeps a session's existing pids when an event arrives without them,
// and every other lifecycle event still refreshes pid metadata.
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

// Session title: only set from high-quality sources. Do NOT send cwd
// fallback here — the server's state-session-snapshot.js already resolves
// path.basename(session.cwd) when no title is stored.
// Priority: session_title → prompt first line → parent_business_info.name.
function extractSessionTitle(hookName, payload) {
  const rawTitle =
    payload && typeof payload.session_title === "string" ? payload.session_title.trim() : "";
  if (rawTitle) return rawTitle;
  if (hookName === "UserPromptSubmit" && payload && typeof payload.prompt === "string") {
    for (const line of payload.prompt.split(/\r?\n/)) {
      const candidate = line.trim();
      if (candidate) {
        return candidate.length > 60 ? `${candidate.slice(0, 59)}\u2026` : candidate;
      }
    }
  } else if (
    payload &&
    payload.parent_business_info &&
    typeof payload.parent_business_info.name === "string"
  ) {
    const bizName = payload.parent_business_info.name.trim();
    if (bizName) {
      return bizName.length > 60 ? `${bizName.slice(0, 59)}\u2026` : bizName;
    }
  }
  return null;
}

const hook = createQoderFamilyHook({
  agentId: "qoderwork",
  namespace: "qoderwork",
  sessionPrefix: "qoderwork:",
  hookMap: HOOK_MAP,
  pidResolutionSkipEvents: PID_RESOLUTION_SKIP_EVENTS,
  defaultResolve,
  extractSessionTitle,
});

if (require.main === module) {
  hook.main().then(
    () => process.exit(0),
    () => {
      process.stdout.write(`${hook.NO_DECISION_OUTPUT}\n`);
      process.exit(0);
    }
  );
}

module.exports = {
  HOOK_MAP,
  NO_DECISION_OUTPUT: hook.NO_DECISION_OUTPUT,
  buildStateBody: hook.buildStateBody,
  sendHookEvent: hook.sendHookEvent,
  normalizeSessionId: hook.normalizeSessionId,
  normalizeToolMatchValue: hook.normalizeToolMatchValue,
  buildToolInputFingerprint: hook.buildToolInputFingerprint,
  isQoderWorkAgentCommandLine,
  resolveHookName: hook.resolveHookName,
  shouldResolvePid: hook.shouldResolvePid,
  main: hook.main,
};
