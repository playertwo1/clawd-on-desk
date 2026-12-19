#!/usr/bin/env node
// Merge Clawd QoderWork hooks into ~/.qoderwork/settings.json (append-only, idempotent).
//
// Phase 1 is state-only: the registered hook script posts state to Clawd and
// always returns `{}`, so QoderWork's native permission flow stays in control.

const path = require("path");
const os = require("os");
const { createQoderFamilyInstaller } = require("./qoder-family-install");

const MARKER = "qoderwork-hook.js";
const DEFAULT_PARENT_DIR = path.join(os.homedir(), ".qoderwork");
const DEFAULT_CONFIG_PATH = path.join(DEFAULT_PARENT_DIR, "settings.json");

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

const {
  buildHookCommand: buildQoderWorkHookCommand,
  registerHooks: registerQoderWorkHooks,
  unregisterHooks: unregisterQoderWorkHooks,
} = createQoderFamilyInstaller({
  displayName: "QoderWork",
  marker: MARKER,
  events: QODERWORK_HOOK_EVENTS,
  defaultDirName: ".qoderwork",
});

module.exports = {
  MARKER,
  DEFAULT_PARENT_DIR,
  DEFAULT_CONFIG_PATH,
  QODERWORK_HOOK_EVENTS,
  buildQoderWorkHookCommand,
  registerQoderWorkHooks,
  unregisterQoderWorkHooks,
};

if (require.main === module) {
  try {
    if (process.argv.includes("--uninstall")) unregisterQoderWorkHooks({});
    else registerQoderWorkHooks({});
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
