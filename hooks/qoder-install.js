#!/usr/bin/env node
// Merge Clawd Qoder / Qoder CN hooks into their initialized user settings.
//
// Phase 1 is state-only: the registered hook script posts state to Clawd and
// always returns `{}`, so Qoder's native permission flow stays in control.

const path = require("path");
const os = require("os");
const { createQoderFamilyInstaller } = require("./qoder-family-install");

const MARKER = "qoder-hook.js";
const DEFAULT_PARENT_DIR = path.join(os.homedir(), ".qoder");
const DEFAULT_CONFIG_PATH = path.join(DEFAULT_PARENT_DIR, "settings.json");

// Qoder CN's desktop worker and CLI share ~/.qoder-cn, independently of the
// international edition. Never create an absent edition's home just to wire it.
function resolveQoderConfigTargets(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const env = options.env || process.env;
  const seen = new Set();
  return [
    { label: "qoder", dirname: ".qoder", override: env.QODER_CONFIG_DIR },
    { label: "qoder-cn", dirname: ".qoder-cn", override: env.QODERCN_CONFIG_DIR },
  ].map(({ label, dirname, override }) => {
    const parentDir = typeof override === "string" && override.trim()
      ? path.resolve(override.trim())
      : path.join(homeDir, dirname);
    return { label, parentDir, configPath: path.join(parentDir, "settings.json") };
  }).filter(({ configPath }) => {
    const key = (options.platform || process.platform) === "win32" ? configPath.toLowerCase() : configPath;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const DEFAULT_CONFIG_TARGETS = Object.freeze(
  resolveQoderConfigTargets().map((target) => Object.freeze(target))
);

const QODER_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "Notification",
  // Phase 1 state-only — observed as a passive notification, never answered.
  "PermissionRequest",
  "PermissionDenied",
  "SessionEnd",
];

const {
  buildHookCommand: buildQoderHookCommand,
  registerHooks: registerQoderHooks,
  unregisterHooks: unregisterQoderHooks,
} = createQoderFamilyInstaller({
  displayName: "Qoder",
  marker: MARKER,
  events: QODER_HOOK_EVENTS,
  resolveTargets: resolveQoderConfigTargets,
});

module.exports = {
  MARKER,
  DEFAULT_PARENT_DIR,
  DEFAULT_CONFIG_PATH,
  DEFAULT_CONFIG_TARGETS,
  resolveQoderConfigTargets,
  QODER_HOOK_EVENTS,
  buildQoderHookCommand,
  registerQoderHooks,
  unregisterQoderHooks,
};

if (require.main === module) {
  try {
    if (process.argv.includes("--uninstall")) unregisterQoderHooks({});
    else registerQoderHooks({});
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
