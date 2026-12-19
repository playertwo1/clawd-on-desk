#!/usr/bin/env node
// Merge Clawd QwenWork hooks into ~/.QwenWorkCN/settings.json (append-only, idempotent).
//
// Thin wrapper over hooks/qoder-family-install.js. Phase 1 is state-only: the
// registered hook script posts state to Clawd and always returns `{}`, so
// QwenWork's native permission flow stays in control.

const { createQoderFamilyInstaller } = require("./qoder-family-install");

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
  marker: "qwenwork-hook.js",
  label: "QwenWork",
  defaultDirName: ".QwenWorkCN",
  events: QWENWORK_HOOK_EVENTS,
  strictSettingsValidation: true,
  detailedUnregisterResult: true,
});

module.exports = {
  MARKER: installer.MARKER,
  DEFAULT_PARENT_DIR: installer.DEFAULT_PARENT_DIR,
  DEFAULT_CONFIG_PATH: installer.DEFAULT_CONFIG_PATH,
  QWENWORK_HOOK_EVENTS,
  buildQwenWorkHookCommand: installer.buildHookCommand,
  registerQwenWorkHooks: installer.register,
  unregisterQwenWorkHooks: installer.unregister,
};

if (require.main === module) {
  try {
    if (process.argv.includes("--uninstall")) installer.unregister({});
    else installer.register({});
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
