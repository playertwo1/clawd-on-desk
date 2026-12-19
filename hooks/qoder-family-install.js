"use strict";

// Shared installer factory for the Qoder / QoderWork / QwenWork hook family.
// Modeled on hooks/opencode-family-install.js: per-agent entry scripts supply
// their config paths, event lists, and behavioral flags while sharing nested
// hook entry normalization, disabled-hook cleanup, registration, and removal.

const fs = require("fs");
const path = require("path");
const os = require("os");
const { resolveNodeBin } = require("./server-config");
const {
  readJsonFile,
  writeJsonAtomic,
  writeJsonAtomicWithBackup,
  asarUnpackedPath,
  extractExistingNodeBin,
  formatNodeHookCommand,
  decodeWindowsEncodedCommand,
} = require("./json-utils");

const DEFAULT_FAMILY_HOOK_EVENTS = Object.freeze([
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "Notification",
  "PermissionRequest",
  "PermissionDenied",
  "SessionEnd",
]);

function replaceEntry(target, source) {
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, source);
}

function buildFamilyHookEntry(command) {
  return {
    matcher: "*",
    hooks: [{ name: "clawd", type: "command", command }],
  };
}

function buildFamilyHookCommand(nodeBin, hookScript, event, options = {}) {
  return formatNodeHookCommand(nodeBin, hookScript, {
    ...options,
    args: [event],
    windowsWrapper: "portable",
  });
}

function isDesiredFamilyHookEntry(entry, desiredCommand) {
  return !!(
    entry
    && typeof entry === "object"
    && entry.matcher === "*"
    && Array.isArray(entry.hooks)
    && entry.hooks.length === 1
    && entry.hooks[0]
    && entry.hooks[0].name === "clawd"
    && entry.hooks[0].type === "command"
    && entry.hooks[0].command === desiredCommand
  );
}

function readSettings(settingsPath) {
  try {
    return readJsonFile(settingsPath);
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw new Error(`Failed to read settings.json: ${err.message}`);
  }
}

/**
 * Create a Qoder-family hook installer bound to a specific agent's configuration.
 *
 * @param {object} config
 * @param {string} config.marker - Hook script filename (e.g. "qoder-hook.js")
 * @param {string} config.label - Display name for log/error messages (e.g. "Qoder")
 * @param {string} config.defaultDirName - Default home subdirectory (e.g. ".qoder")
 * @param {string[]} [config.events] - Hook events to register
 * @param {(options?: object) => Array<{ label: string, parentDir: string, configPath: string }>} [config.resolveTargets]
 *   Optional multi-edition target resolver (used by Qoder for ~/.qoder + ~/.qoder-cn).
 * @param {boolean} [config.strictSettingsValidation]
 *   Throw on non-object top-level settings or non-object settings.hooks (used by QwenWork).
 * @param {boolean} [config.detailedUnregisterResult]
 *   Return { removed, changed, settingsPath, backupPath? } and use writeJsonAtomicWithBackup (used by QwenWork).
 */
function createQoderFamilyInstaller(config) {
  const {
    marker,
    label,
    defaultDirName,
    events = [...DEFAULT_FAMILY_HOOK_EVENTS],
    resolveTargets = null,
    strictSettingsValidation = false,
    detailedUnregisterResult = false,
  } = config;

  const DEFAULT_PARENT_DIR = path.join(os.homedir(), defaultDirName);
  const DEFAULT_CONFIG_PATH = path.join(DEFAULT_PARENT_DIR, "settings.json");

  function isClawdHookCommand(command) {
    if (typeof command !== "string") return false;
    if (command.includes(marker)) return true;
    // Legacy Windows installs wrapped the command as PowerShell -EncodedCommand,
    // so the marker lives inside the base64 blob — decode before matching.
    const decoded = decodeWindowsEncodedCommand(command);
    return !!(decoded && decoded.includes(marker));
  }

  function normalizeHookEntries(entries, desiredCommand) {
    if (!Array.isArray(entries)) return { matched: false, changed: false };

    let matched = false;
    let changed = false;
    let dedicatedIndex = -1;

    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      if (!entry || typeof entry !== "object") continue;

      // Legacy flat Clawd entry ({ command }) — normalize into the nested shape.
      if (isClawdHookCommand(entry.command)) {
        matched = true;
        if (dedicatedIndex === -1) {
          replaceEntry(entry, buildFamilyHookEntry(desiredCommand));
          dedicatedIndex = index;
          changed = true;
        } else {
          entries.splice(index, 1);
          index--;
          changed = true;
        }
        continue;
      }

      if (!Array.isArray(entry.hooks)) continue;
      const otherHooks = [];
      let clawdHookCount = 0;
      for (const hook of entry.hooks) {
        if (hook && isClawdHookCommand(hook.command)) {
          clawdHookCount++;
        } else {
          otherHooks.push(hook);
        }
      }
      if (clawdHookCount === 0) continue;

      matched = true;
      // The entry mixes a Clawd hook with user hooks — strip ours, keep theirs.
      if (otherHooks.length > 0) {
        entry.hooks = otherHooks;
        changed = true;
        continue;
      }

      if (dedicatedIndex === -1) {
        if (!isDesiredFamilyHookEntry(entry, desiredCommand)) {
          replaceEntry(entry, buildFamilyHookEntry(desiredCommand));
          changed = true;
        }
        dedicatedIndex = index;
        continue;
      }

      entries.splice(index, 1);
      index--;
      changed = true;
    }

    if (!matched) return { matched: false, changed: false };

    if (dedicatedIndex === -1) {
      entries.push(buildFamilyHookEntry(desiredCommand));
      return { matched: true, changed: true };
    }

    const dedicatedEntry = entries[dedicatedIndex];
    if (!isDesiredFamilyHookEntry(dedicatedEntry, desiredCommand)) {
      replaceEntry(dedicatedEntry, buildFamilyHookEntry(desiredCommand));
      changed = true;
    }
    return { matched: true, changed };
  }

  // `hooksConfig.disabled` can name a hook group by id ("clawd") or by raw
  // command. Collapse Clawd command references into the "clawd" id and
  // de-duplicate so Doctor can reliably see whether our group is disabled.
  function normalizeDisabledHooks(settings) {
    const hooksConfig = settings && typeof settings === "object" ? settings.hooksConfig : null;
    if (!hooksConfig || typeof hooksConfig !== "object" || !Array.isArray(hooksConfig.disabled)) return false;

    let changed = false;
    let sawClawd = false;
    const nextDisabled = [];

    for (const entry of hooksConfig.disabled) {
      if (entry === "clawd") {
        if (sawClawd) {
          changed = true;
          continue;
        }
        sawClawd = true;
        nextDisabled.push(entry);
        continue;
      }

      if (isClawdHookCommand(entry)) {
        if (!sawClawd) {
          nextDisabled.push("clawd");
          sawClawd = true;
        }
        changed = true;
        continue;
      }

      nextDisabled.push(entry);
    }

    if (changed) hooksConfig.disabled = nextDisabled;
    return changed;
  }

  function register(options = {}) {
    if (resolveTargets && !options.settingsPath) {
      const result = { added: 0, skipped: 0, updated: 0 };
      const errors = [];
      for (const target of resolveTargets(options)) {
        if (!fs.existsSync(target.parentDir)) continue;
        try {
          const counts = register({ ...options, settingsPath: target.configPath });
          for (const key of Object.keys(result)) result[key] += counts[key];
        } catch (err) {
          errors.push(`${target.configPath}: ${err.message}`);
        }
      }
      if (errors.length) throw new Error(`${label} hook registration failed: ${errors.join("; ")}`);
      return result;
    }

    const homeDir = options.homeDir || os.homedir();
    const settingsPath = options.settingsPath || path.join(homeDir, defaultDirName, "settings.json");

    if (!resolveTargets) {
      const parentDir = path.dirname(settingsPath);
      if (!options.settingsPath && !fs.existsSync(parentDir)) {
        if (!options.silent) console.log(`Clawd: ~/${defaultDirName}/ not found — skipping ${label} hook registration`);
        return { added: 0, skipped: 0, updated: 0 };
      }
    }

    const settings = readSettings(settingsPath);
    if (strictSettingsValidation && (typeof settings !== "object" || settings === null || Array.isArray(settings))) {
      throw new Error(`Invalid ${label} settings.json: top level must be an object`);
    }

    const hookScript = asarUnpackedPath(path.resolve(__dirname, marker).replace(/\\/g, "/"));

    // Resolve node path; if detection fails, preserve any existing absolute path.
    const resolved = options.nodeBin !== undefined ? options.nodeBin : resolveNodeBin();
    const nodeBin = resolved
      || extractExistingNodeBin(settings, marker, { nested: true })
      || "node";

    let added = 0;
    let skipped = 0;
    let updated = 0;
    let changed = false;

    if (strictSettingsValidation) {
      if (settings.hooks == null) {
        settings.hooks = {};
      } else if (typeof settings.hooks !== "object" || Array.isArray(settings.hooks)) {
        throw new Error(`Invalid ${label} settings.json: hooks must be an object keyed by event name`);
      }
    } else if (!settings.hooks || typeof settings.hooks !== "object") {
      settings.hooks = {};
    }

    if (normalizeDisabledHooks(settings)) changed = true;

    for (const event of events) {
      const desiredCommand = buildFamilyHookCommand(nodeBin, hookScript, event, {
        platform: options.platform || process.platform,
      });
      if (!Array.isArray(settings.hooks[event])) {
        settings.hooks[event] = [];
        changed = true;
      }

      const result = normalizeHookEntries(settings.hooks[event], desiredCommand);
      if (result.changed) changed = true;

      if (result.matched) {
        if (result.changed) updated++;
        else skipped++;
        continue;
      }

      settings.hooks[event].push(buildFamilyHookEntry(desiredCommand));
      added++;
      changed = true;
    }

    if (changed) writeJsonAtomic(settingsPath, settings);

    if (!options.silent) {
      console.log(`Clawd ${label} hooks → ${settingsPath}`);
      console.log(`  Added: ${added}, updated: ${updated}, skipped: ${skipped}`);
    }

    return { added, skipped, updated };
  }

  function unregister(options = {}) {
    if (resolveTargets && !options.settingsPath) {
      let removed = 0;
      const errors = [];
      for (const target of resolveTargets(options)) {
        try {
          removed += unregister({ ...options, settingsPath: target.configPath }).removed;
        } catch (err) {
          errors.push(`${target.configPath}: ${err.message}`);
        }
      }
      if (errors.length) throw new Error(`${label} hook removal failed: ${errors.join("; ")}`);
      return { removed };
    }

    const homeDir = options.homeDir || os.homedir();
    const settingsPath = options.settingsPath || path.join(homeDir, defaultDirName, "settings.json");

    const buildUnregisterResult = (removed, changed, backupPath) => {
      if (!detailedUnregisterResult) return { removed };
      const result = { removed, changed, settingsPath };
      if (options.backup === true) result.backupPath = backupPath;
      return result;
    };

    let settings;
    try {
      settings = readJsonFile(settingsPath);
    } catch (err) {
      if (err.code === "ENOENT") return buildUnregisterResult(0, false, null);
      throw new Error(`Failed to read settings.json: ${err.message}`);
    }

    if (!settings.hooks || typeof settings.hooks !== "object" || (detailedUnregisterResult && Array.isArray(settings.hooks))) {
      return buildUnregisterResult(0, false, null);
    }

    let removed = 0;
    let changed = false;

    for (const event of Object.keys(settings.hooks)) {
      const arr = settings.hooks[event];
      if (!Array.isArray(arr)) continue;

      const next = [];
      for (const entry of arr) {
        if (!entry || typeof entry !== "object") {
          next.push(entry);
          continue;
        }
        // Flat command format.
        if (isClawdHookCommand(entry.command)) {
          removed++;
          changed = true;
          continue;
        }
        // Nested hooks format.
        if (Array.isArray(entry.hooks)) {
          const otherHooks = entry.hooks.filter(
            (hook) => !(hook && typeof hook === "object" && isClawdHookCommand(hook.command))
          );
          removed += entry.hooks.length - otherHooks.length;
          if (otherHooks.length !== entry.hooks.length) {
            changed = true;
            if (otherHooks.length === 0) continue; // drop the whole entry
            entry.hooks = otherHooks;
          }
        }
        next.push(entry);
      }

      if (next.length !== arr.length) {
        settings.hooks[event] = next;
        changed = true;
      }
    }

    let backupPath = null;
    if (changed) {
      if (detailedUnregisterResult) {
        backupPath = writeJsonAtomicWithBackup(settingsPath, settings, options);
      } else {
        writeJsonAtomic(settingsPath, settings);
      }
    }
    if (!options.silent) console.log(`Clawd ${label} hooks removed: ${removed}`);
    return buildUnregisterResult(removed, changed, backupPath);
  }

  return {
    MARKER: marker,
    DEFAULT_PARENT_DIR,
    DEFAULT_CONFIG_PATH,
    HOOK_EVENTS: events,
    buildHookCommand: buildFamilyHookCommand,
    register,
    unregister,
  };
}

module.exports = {
  DEFAULT_FAMILY_HOOK_EVENTS,
  buildFamilyHookCommand,
  createQoderFamilyInstaller,
};
