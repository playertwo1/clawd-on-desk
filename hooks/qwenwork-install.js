#!/usr/bin/env node
// Merge Clawd QwenWork hooks into ~/.QwenWorkCN/settings.json (append-only, idempotent).
//
// Phase 1 is state-only: the registered hook script posts state to Clawd and
// always returns `{}`, so QwenWork's native permission flow stays in control.

const { createQoderFamilyInstaller } = require("./qoder-family-install");

const MARKER = "qwenwork-hook.js";

const QWENWORK_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "Notification",
  // Phase 1 state-only — observed as passive `working` state (they fire 40+
  // times per task as part of normal tool flow), never answered.
  "PermissionRequest",
  "PermissionDenied",
  "SessionEnd",
];

// QwenWork stores its user data home at ~/.QwenWorkCN (macOS; case-insensitive
// "~/.qwenworkcn"), NOT the ~/.qwenwork path its hooks docs mention. The app
// created ~/.QwenWorkCN with the same layout as QoderWork's ~/.qoderwork.
const installer = createQoderFamilyInstaller({
  label: "QwenWork",
  marker: MARKER,
  defaultParentDirName: ".QwenWorkCN",
  events: QWENWORK_HOOK_EVENTS,
  validateTopLevelSettings: true,
  backupOnUninstall: true,
  detailedUninstallResult: true,
  missingDirLogMessage: "Clawd: ~/.QwenWorkCN/ not found — skipping QwenWork hook registration",
});

module.exports = {
  MARKER,
  DEFAULT_PARENT_DIR: installer.DEFAULT_PARENT_DIR,
  DEFAULT_CONFIG_PATH: installer.DEFAULT_CONFIG_PATH,
  QWENWORK_HOOK_EVENTS,
  buildQwenWorkHookCommand: installer.buildHookCommand,
  registerQwenWorkHooks: installer.registerHooks,
  unregisterQwenWorkHooks: installer.unregisterHooks,
};

if (require.main === module) {
  try {
    if (process.argv.includes("--uninstall")) installer.unregisterHooks({});
    else installer.registerHooks({});
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
