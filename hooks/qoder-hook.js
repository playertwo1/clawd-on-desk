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
const { createQoderFamilyHook } = require("./qoder-family-hook");

const SESSION_TITLE_CONTROL_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitizer
  /[\u0000-\u001F\u007F-\u009F\u061C\u200E-\u200F\u202A-\u202E\u2066-\u2069]+/g;
const SESSION_TITLE_MAX = 80;

// Qoder hook event → { state, event } for the Clawd state machine. Every
// event returns `{}` (no gating) in Phase 1.
const HOOK_MAP = {
  SessionStart: { state: "idle", event: "SessionStart" },
  UserPromptSubmit: { state: "thinking", event: "UserPromptSubmit" },
  PreToolUse: { state: "working", event: "PreToolUse" },
  PostToolUse: { state: "working", event: "PostToolUse" },
  // A failed call is per-tool progress, so working avoids flashing the pet's
  // error animation and briefly marking the row as error. A subsequent Stop
  // marks the turn done. Without another event, the working timeout can leave
  // it interrupted.
  PostToolUseFailure: { state: "working", event: "PostToolUseFailure" },
  Stop: { state: "attention", event: "Stop" },
  Notification: { state: "notification", event: "Notification" },
  // State-only: Qoder's permission events are surfaced as a passive Clawd
  // Notification (event: "Notification"), NOT as a Clawd PermissionRequest.
  // That keeps them on the normal notification path so they (a) honor the
  // per-agent notification-hook mute toggle in state.js and (b) write session
  // bookkeeping consistently — Clawd never answers the decision and the hook
  // still returns `{}`. Phase 1 does not distinguish the originating Qoder
  // event, so both collapse to a single Notification cue.
  PermissionRequest: { state: "notification", event: "Notification" },
  PermissionDenied: { state: "notification", event: "Notification" },
  SessionEnd: { state: "sleeping", event: "SessionEnd" },
};

function normalizeSessionTitle(value) {
  if (typeof value !== "string") return null;
  const collapsed = value.replace(SESSION_TITLE_CONTROL_RE, " ").replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  const characters = Array.from(collapsed);
  return characters.length > SESSION_TITLE_MAX
    ? `${characters.slice(0, SESSION_TITLE_MAX - 1).join("")}\u2026`
    : collapsed;
}

// Match `qoder` / `qodercli` / `qoder-cli` as an executable token (bounded by
// path separators, quotes, or whitespace) instead of a bare `includes("qoder")`
// substring, so a node process running inside an unrelated `~/qoder-notes/`
// repo is not misattributed to the Qoder agent. `qodercli` is the official CLI
// binary (npm @qoder-ai/qodercli); `qoder-cli` is kept as a defensive alias.
function isQoderAgentCommandLine(cmd) {
  if (typeof cmd !== "string") return false;
  const normalized = cmd.toLowerCase().replace(/\\/g, "/");
  return (
    normalized.includes("node_modules/.bin/qodercli") ||
    normalized.includes("node_modules/.bin/qoder") ||
    /(^|[\s"'/])qoder(cn|cli(?:cn)?|-cli)?(\.(?:js|exe|cmd))?($|[\s"'/])/.test(normalized)
  );
}

const config = getPlatformConfig();
const defaultResolve = createPidResolver({
  agentNames: {
    win: new Set([
      "qoder.exe",
      "qodercli.exe",
      "qoder-cli.exe",
      "qoder cn.exe",
      "qodercn.exe",
      "qoderclicn.exe",
    ]),
    mac: new Set(["qoder", "qodercli", "qoder-cli", "qoder cn", "qodercn", "qoderclicn"]),
    linux: new Set(["qoder", "qodercli", "qoder-cli", "qoder cn", "qodercn", "qoderclicn"]),
  },
  agentCmdlineCheck: isQoderAgentCommandLine,
  platformConfig: config,
});

const hook = createQoderFamilyHook({
  agentId: "qoder",
  namespace: "qoder",
  sessionPrefix: "qoder:",
  hookMap: HOOK_MAP,
  defaultResolve,
  extractSessionTitle(_hookName, payload) {
    return (
      normalizeSessionTitle(payload && payload.session_title) ||
      normalizeSessionTitle(payload && payload.sessionTitle) ||
      normalizeSessionTitle(payload && payload.session_name) ||
      normalizeSessionTitle(payload && payload.sessionName)
    );
  },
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
  normalizeSessionTitle,
  isQoderAgentCommandLine,
  resolveHookName: hook.resolveHookName,
  shouldResolvePid: hook.shouldResolvePid,
  main: hook.main,
};
