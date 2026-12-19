#!/usr/bin/env node
// Clawd — Qoder hook (Phase 1: state-only).
//
// Registered in Qoder / Qoder CN settings.json by hooks/qoder-install.js. Reads the
// hook payload from stdin (JSON with hook_event_name), POSTs a state event to
// the running Clawd server, and ALWAYS writes `{}` to stdout. Clawd never
// answers a Qoder permission decision in Phase 1, so PermissionRequest /
// PermissionDenied are observed as passive `notification` state only and
// Qoder's native permission flow stays in control.

const { createPidResolver, getPlatformConfig } = require("./shared-process");
const {
  NO_DECISION_OUTPUT,
  normalizeSessionTitle,
  resolveQoderSessionTitle,
  createQoderFamilyHook,
} = require("./qoder-family-hook");

// Qoder hook event → { state, event } for the Clawd state machine. Every
// event returns `{}` (no gating) in Phase 1.
const HOOK_MAP = {
  SessionStart:       { state: "idle",         event: "SessionStart" },
  UserPromptSubmit:   { state: "thinking",     event: "UserPromptSubmit" },
  PreToolUse:         { state: "working",      event: "PreToolUse" },
  PostToolUse:        { state: "working",      event: "PostToolUse" },
  // A failed call is per-tool progress, so working avoids flashing the pet's
  // error animation and briefly marking the row as error. A subsequent Stop
  // marks the turn done. Without another event, the working timeout can leave
  // it interrupted.
  PostToolUseFailure: { state: "working",      event: "PostToolUseFailure" },
  Stop:               { state: "attention",    event: "Stop" },
  Notification:       { state: "notification", event: "Notification" },
  // State-only: Qoder's permission events are surfaced as a passive Clawd
  // Notification (event: "Notification"), NOT as a Clawd PermissionRequest.
  PermissionRequest:  { state: "notification", event: "Notification" },
  PermissionDenied:   { state: "notification", event: "Notification" },
  SessionEnd:         { state: "sleeping",     event: "SessionEnd" },
};

// Match `qoder` / `qodercli` / `qoder-cli` as an executable token (bounded by
// path separators, quotes, or whitespace) instead of a bare `includes("qoder")`
// substring, so a node process running inside an unrelated `~/qoder-notes/`
// repo is not misattributed to the Qoder agent.
function isQoderAgentCommandLine(cmd) {
  if (typeof cmd !== "string") return false;
  const normalized = cmd.toLowerCase().replace(/\\/g, "/");
  return normalized.includes("node_modules/.bin/qodercli")
    || normalized.includes("node_modules/.bin/qoder")
    || /(^|[\s"'/])qoder(cn|cli(?:cn)?|-cli)?(\.(?:js|exe|cmd))?($|[\s"'/])/.test(normalized);
}

const config = getPlatformConfig();
const defaultResolve = createPidResolver({
  agentNames: {
    win: new Set(["qoder.exe", "qodercli.exe", "qoder-cli.exe", "qoder cn.exe", "qodercn.exe", "qoderclicn.exe"]),
    mac: new Set(["qoder", "qodercli", "qoder-cli", "qoder cn", "qodercn", "qoderclicn"]),
    linux: new Set(["qoder", "qodercli", "qoder-cli", "qoder cn", "qodercn", "qoderclicn"]),
  },
  agentCmdlineCheck: isQoderAgentCommandLine,
  platformConfig: config,
});

const adapter = createQoderFamilyHook({
  agentId: "qoder",
  namespace: "qoder",
  hookMap: HOOK_MAP,
  defaultResolve,
  resolveSessionTitle: resolveQoderSessionTitle,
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
  normalizeSessionTitle,
  isQoderAgentCommandLine,
  resolveHookName: adapter.resolveHookName,
  shouldResolvePid: adapter.shouldResolvePid,
  main: adapter.main,
};
