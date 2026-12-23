#!/usr/bin/env node
// Merge Clawd Qwen Code hooks into ~/.qwen/settings.json.

const fs = require("fs");
const path = require("path");
const os = require("os");
const { resolveNodeBin } = require("./server-config");
const {
  writeJsonAtomic,
  asarUnpackedPath,
  commandMatchesMarker,
  extractExistingNodeBin,
  formatNodeHookCommand,
} = require("./json-utils");
const {
  normalizeNestedHookEntries,
  readSettingsJson,
  unregisterEventHooksAtPath,
} = require("./matcher-hook-installer");

const MARKER = "qwen-code-hook.js";
const DEFAULT_PARENT_DIR = path.join(os.homedir(), ".qwen");
const DEFAULT_CONFIG_PATH = path.join(DEFAULT_PARENT_DIR, "settings.json");

const QWEN_CODE_HOOK_EVENTS = [
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Stop",
  "Notification",
  "PermissionRequest",
];

const MATCHERLESS_EVENTS = new Set(["UserPromptSubmit", "Stop"]);

function timeoutForQwenCodeEvent(event) {
  return event === "PermissionRequest" ? 600000 : 30000;
}

function matcherForQwenCodeEvent(event) {
  return MATCHERLESS_EVENTS.has(event) ? null : "*";
}

// Qwen Code 0.16.1 runs hook commands via `cmd.exe /d /s /c <command>` on
// Windows (chunk-BAZDG3QU.js:99770 / :118463). cmd's /s flag strips the
// outer quotes off the command string, which mangles any path containing
// a space (e.g. `"C:\Program Files\nodejs\node.exe"` → `C:\Program`).
// Mirror the Antigravity Windows fix (c2f2bfd): wrap the command as
// PowerShell -EncodedCommand so cmd just hands the base64 blob to
// powershell.exe and the parser never sees our node path.
function buildQwenCodeHookCommand(nodeBin, hookScript, event, options = {}) {
  return formatNodeHookCommand(nodeBin, hookScript, {
    ...options,
    args: [event],
    windowsWrapper: "encoded",
  });
}

function buildQwenCodeHookEntry(command, event) {
  const matcher = matcherForQwenCodeEvent(event);
  const entry = {
    hooks: [
      {
        name: "clawd",
        type: "command",
        command,
        timeout: timeoutForQwenCodeEvent(event),
      },
    ],
  };
  if (matcher !== null) entry.matcher = matcher;
  return entry;
}

function isDesiredQwenCodeHookEntry(entry, desiredCommand, event) {
  if (!entry || typeof entry !== "object") return false;
  const matcher = matcherForQwenCodeEvent(event);
  if (matcher === null) {
    if (Object.prototype.hasOwnProperty.call(entry, "matcher")) return false;
  } else if (entry.matcher !== matcher) {
    return false;
  }
  return !!(
    Array.isArray(entry.hooks) &&
    entry.hooks.length === 1 &&
    entry.hooks[0] &&
    entry.hooks[0].name === "clawd" &&
    entry.hooks[0].type === "command" &&
    entry.hooks[0].command === desiredCommand &&
    entry.hooks[0].timeout === timeoutForQwenCodeEvent(event)
  );
}

function registerQwenCodeHooks(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const settingsPath = options.settingsPath || path.join(homeDir, ".qwen", "settings.json");
  const qwenDir = path.dirname(settingsPath);

  if (!options.settingsPath && !fs.existsSync(qwenDir)) {
    if (!options.silent) console.log("Clawd: ~/.qwen/ not found - skipping Qwen hook registration");
    return { added: 0, skipped: 0, updated: 0, warnings: [] };
  }

  const settings = readSettingsJson(settingsPath);
  const warnings = [];
  if (settings && settings.disableAllHooks === true) {
    warnings.push(
      "settings.json has disableAllHooks=true; Clawd Qwen hooks will not fire until that flag is removed."
    );
  }

  const hookScript = asarUnpackedPath(path.resolve(__dirname, MARKER).replace(/\\/g, "/"));
  const resolved = options.nodeBin !== undefined ? options.nodeBin : resolveNodeBin();
  const nodeBin = resolved || extractExistingNodeBin(settings, MARKER, { nested: true }) || "node";

  if (!settings.hooks || typeof settings.hooks !== "object") settings.hooks = {};

  let added = 0;
  let skipped = 0;
  let updated = 0;
  let changed = false;

  for (const event of QWEN_CODE_HOOK_EVENTS) {
    const desiredCommand = buildQwenCodeHookCommand(nodeBin, hookScript, event, {
      platform: options.platform || process.platform,
    });

    if (!Array.isArray(settings.hooks[event])) {
      settings.hooks[event] = [];
      changed = true;
    }

    const result = normalizeNestedHookEntries(settings.hooks[event], {
      matchesHook: (hook) => !!(hook && commandMatchesMarker(hook.command, MARKER)),
      buildEntry: () => buildQwenCodeHookEntry(desiredCommand, event),
      isDesiredEntry: (entry) => isDesiredQwenCodeHookEntry(entry, desiredCommand, event),
    });
    if (result.changed) changed = true;

    if (result.matched) {
      if (result.changed) updated++;
      else skipped++;
      continue;
    }

    settings.hooks[event].push(buildQwenCodeHookEntry(desiredCommand, event));
    added++;
    changed = true;
  }

  if (changed) writeJsonAtomic(settingsPath, settings);

  if (!options.silent) {
    console.log(`Clawd Qwen hooks -> ${settingsPath}`);
    console.log(`  Added: ${added}, updated: ${updated}, skipped: ${skipped}`);
    for (const warning of warnings) console.warn(`  Warning: ${warning}`);
  }

  return { added, skipped, updated, warnings };
}

function unregisterQwenCodeHooks(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const settingsPath = options.settingsPath || path.join(homeDir, ".qwen", "settings.json");
  return unregisterEventHooksAtPath(settingsPath, {
    events: QWEN_CODE_HOOK_EVENTS,
    matchesCommand: (command) => commandMatchesMarker(command, MARKER),
    logLabel: "Clawd Qwen hooks",
    options,
  });
}

module.exports = {
  DEFAULT_PARENT_DIR,
  DEFAULT_CONFIG_PATH,
  MARKER,
  QWEN_CODE_HOOK_EVENTS,
  buildQwenCodeHookCommand,
  matcherForQwenCodeEvent,
  registerQwenCodeHooks,
  unregisterQwenCodeHooks,
  timeoutForQwenCodeEvent,
};

if (require.main === module) {
  try {
    if (process.argv.includes("--uninstall")) unregisterQwenCodeHooks({});
    else registerQwenCodeHooks({});
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
