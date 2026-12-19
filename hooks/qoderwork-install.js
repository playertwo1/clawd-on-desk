#!/usr/bin/env node
// Merge Clawd QoderWork hooks into ~/.qoderwork/settings.json (append-only, idempotent).
//
// Thin wrapper over hooks/qoder-family-install.js. Phase 1 is state-only: the
// registered hook script posts state to Clawd and always returns `{}`, so
// QoderWork's native permission flow stays in control.

const { createQoderFamilyInstaller } = require("./qoder-family-install");

const QODERWORK_HOOK_EVENTS = [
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

const installer = createQoderFamilyInstaller({
  marker: "qoderwork-hook.js",
  label: "QoderWork",
  defaultDirName: ".qoderwork",
  events: QODERWORK_HOOK_EVENTS,
});

module.exports = {
  MARKER: installer.MARKER,
  DEFAULT_PARENT_DIR: installer.DEFAULT_PARENT_DIR,
  DEFAULT_CONFIG_PATH: installer.DEFAULT_CONFIG_PATH,
  QODERWORK_HOOK_EVENTS,
  buildQoderWorkHookCommand: installer.buildHookCommand,
  registerQoderWorkHooks: installer.register,
  unregisterQoderWorkHooks: installer.unregister,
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
