#!/usr/bin/env node
// Merge Clawd QwenWork hooks into ~/.QwenWorkCN/settings.json (append-only, idempotent).
//
// Phase 1 is state-only: the registered hook script posts state to Clawd and
// always returns `{}`, so QwenWork's native permission flow stays in control.

const path = require("path");
const os = require("os");
const { createQoderFamilyInstaller } = require("./qoder-family-install");

const MARKER = "qwenwork-hook.js";
// QwenWork stores its user data home at ~/.QwenWorkCN (macOS; case-insensitive
// "~/.qwenworkcn"), NOT the ~/.qwenwork path its hooks docs mention. The app
// created ~/.QwenWorkCN with the same layout as QoderWork's ~/.qoderwork.
const DEFAULT_PARENT_DIR = path.join(os.homedir(), ".QwenWorkCN");
const DEFAULT_CONFIG_PATH = path.join(DEFAULT_PARENT_DIR, "settings.json");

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

const {
  buildHookCommand: buildQwenWorkHookCommand,
  registerHooks: registerQwenWorkHooks,
  unregisterHooks: unregisterQwenWorkHooks,
} = createQoderFamilyInstaller({
  displayName: "QwenWork",
  marker: MARKER,
  events: QWENWORK_HOOK_EVENTS,
  defaultDirName: ".QwenWorkCN",
  validateSettings: true,
  backupOnUninstall: true,
  detailedUninstallResult: true,
});

module.exports = {
  MARKER,
  DEFAULT_PARENT_DIR,
  DEFAULT_CONFIG_PATH,
  QWENWORK_HOOK_EVENTS,
  buildQwenWorkHookCommand,
  registerQwenWorkHooks,
  unregisterQwenWorkHooks,
};

if (require.main === module) {
  try {
    if (process.argv.includes("--uninstall")) unregisterQwenWorkHooks({});
    else registerQwenWorkHooks({});
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
