"use strict";

// hooks/qoder-family-install.js — Shared settings.json hook installer factory
// for Qoder, QoderWork, and QwenWork.
// Zero third-party dependencies — Node built-ins + sibling hooks/ modules only.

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
  commandMatchesMarker,
  removeMatchingCommandHooks,
} = require("./json-utils");

function buildHookEntry(command) {
  return {
    matcher: "*",
    hooks: [{ name: "clawd", type: "command", command }],
  };
}

// Qoder, QoderWork, and QwenWork execute command hooks through a POSIX shell
// (Git Bash) on Windows — use the portable form (unquoted forward-slash node
// token + double-quoted args), which parses under bash and cmd alike.
function buildHookCommand(nodeBin, hookScript, event, options = {}) {
  return formatNodeHookCommand(nodeBin, hookScript, {
    ...options,
    args: [event],
    windowsWrapper: "portable",
  });
}

function replaceEntry(target, source) {
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, source);
}

function isDesiredHookEntry(entry, desiredCommand) {
  return !!(
    entry &&
    typeof entry === "object" &&
    entry.matcher === "*" &&
    Array.isArray(entry.hooks) &&
    entry.hooks.length === 1 &&
    entry.hooks[0] &&
    entry.hooks[0].name === "clawd" &&
    entry.hooks[0].type === "command" &&
    entry.hooks[0].command === desiredCommand
  );
}

function normalizeHookEntries(entries, desiredCommand, marker) {
  if (!Array.isArray(entries)) return { matched: false, changed: false };
  const isClawdCommand = (cmd) => commandMatchesMarker(cmd, marker);

  let matched = false;
  let changed = false;
  let dedicatedIndex = -1;

  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!entry || typeof entry !== "object") continue;

    // Legacy flat Clawd entry ({ command }) — normalize into the nested shape.
    if (isClawdCommand(entry.command)) {
      matched = true;
      if (dedicatedIndex === -1) {
        replaceEntry(entry, buildHookEntry(desiredCommand));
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
      if (hook && isClawdCommand(hook.command)) {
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
      if (!isDesiredHookEntry(entry, desiredCommand)) {
        replaceEntry(entry, buildHookEntry(desiredCommand));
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
    entries.push(buildHookEntry(desiredCommand));
    return { matched: true, changed: true };
  }

  const dedicatedEntry = entries[dedicatedIndex];
  if (!isDesiredHookEntry(dedicatedEntry, desiredCommand)) {
    replaceEntry(dedicatedEntry, buildHookEntry(desiredCommand));
    changed = true;
  }
  return { matched: true, changed };
}

// Collapse Clawd command references in `hooksConfig.disabled` into the "clawd"
// id and de-duplicate so Doctor can reliably see whether our group is disabled.
function normalizeDisabledHooks(settings, marker) {
  const hooksConfig = settings && typeof settings === "object" ? settings.hooksConfig : null;
  if (!hooksConfig || typeof hooksConfig !== "object" || !Array.isArray(hooksConfig.disabled))
    return false;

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

    if (commandMatchesMarker(entry, marker)) {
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

function readSettings(settingsPath) {
  try {
    return readJsonFile(settingsPath);
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw new Error(`Failed to read settings.json: ${err.message}`);
  }
}

function createQoderFamilyInstaller(config) {
  const {
    label,
    marker,
    defaultParentDirName,
    events,
    resolveTargets = null,
    validateTopLevelSettings = false,
    backupOnUninstall = false,
    detailedUninstallResult = false,
    missingDirLogMessage = null,
  } = config;

  const DEFAULT_PARENT_DIR = path.join(os.homedir(), defaultParentDirName);
  const DEFAULT_CONFIG_PATH = path.join(DEFAULT_PARENT_DIR, "settings.json");

  function registerSingleFile(settingsPath, options = {}) {
    const settings = readSettings(settingsPath);
    if (validateTopLevelSettings) {
      if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
        throw new Error(`Invalid ${label} settings.json: top level must be an object`);
      }
    }

    const hookScript = asarUnpackedPath(path.resolve(__dirname, marker).replace(/\\/g, "/"));

    // Resolve node path; if detection fails, preserve any existing absolute path.
    const resolved = options.nodeBin !== undefined ? options.nodeBin : resolveNodeBin();
    const nodeBin =
      resolved || extractExistingNodeBin(settings, marker, { nested: true }) || "node";

    let added = 0;
    let skipped = 0;
    let updated = 0;
    let changed = false;

    if (validateTopLevelSettings) {
      if (settings.hooks == null) {
        settings.hooks = {};
      } else if (typeof settings.hooks !== "object" || Array.isArray(settings.hooks)) {
        throw new Error(
          `Invalid ${label} settings.json: hooks must be an object keyed by event name`
        );
      }
    } else if (!settings.hooks || typeof settings.hooks !== "object") {
      settings.hooks = {};
    }

    if (normalizeDisabledHooks(settings, marker)) changed = true;

    for (const event of events) {
      const desiredCommand = buildHookCommand(nodeBin, hookScript, event, {
        platform: options.platform || process.platform,
      });
      if (!Array.isArray(settings.hooks[event])) {
        settings.hooks[event] = [];
        changed = true;
      }

      const result = normalizeHookEntries(settings.hooks[event], desiredCommand, marker);
      if (result.changed) changed = true;

      if (result.matched) {
        if (result.changed) updated++;
        else skipped++;
        continue;
      }

      settings.hooks[event].push(buildHookEntry(desiredCommand));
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

  function registerHooks(options = {}) {
    if (typeof resolveTargets === "function" && !options.settingsPath) {
      const result = { added: 0, skipped: 0, updated: 0 };
      const errors = [];
      for (const target of resolveTargets(options)) {
        if (!fs.existsSync(target.parentDir)) continue;
        try {
          const counts = registerSingleFile(target.configPath, options);
          for (const key of Object.keys(result)) result[key] += counts[key];
        } catch (err) {
          errors.push(`${target.configPath}: ${err.message}`);
        }
      }
      if (errors.length) throw new Error(`${label} hook registration failed: ${errors.join("; ")}`);
      return result;
    }

    const homeDir = options.homeDir || os.homedir();
    const settingsPath =
      options.settingsPath || path.join(homeDir, defaultParentDirName, "settings.json");

    if (!options.settingsPath && !fs.existsSync(path.dirname(settingsPath))) {
      if (!options.silent && missingDirLogMessage) console.log(missingDirLogMessage);
      return { added: 0, skipped: 0, updated: 0 };
    }

    return registerSingleFile(settingsPath, options);
  }

  function makeUninstallResult(removed, changed, settingsPath, backupPath, options) {
    if (!detailedUninstallResult) return { removed };
    const result = { removed, changed, settingsPath };
    if (options.backup === true) result.backupPath = backupPath;
    return result;
  }

  function unregisterSingleFile(settingsPath, options = {}) {
    let settings;
    try {
      settings = readJsonFile(settingsPath);
    } catch (err) {
      if (err.code === "ENOENT") {
        return makeUninstallResult(0, false, settingsPath, null, options);
      }
      throw new Error(`Failed to read settings.json: ${err.message}`);
    }

    if (!settings.hooks || typeof settings.hooks !== "object" || Array.isArray(settings.hooks)) {
      return makeUninstallResult(0, false, settingsPath, null, options);
    }

    let removed = 0;
    let changed = false;
    const isClawdCommand = (cmd) => commandMatchesMarker(cmd, marker);

    for (const event of Object.keys(settings.hooks)) {
      const arr = settings.hooks[event];
      if (!Array.isArray(arr)) continue;

      const res = removeMatchingCommandHooks(arr, isClawdCommand);
      if (res.changed) {
        settings.hooks[event] = res.entries;
        removed += res.removed;
        changed = true;
      }
    }

    let backupPath = null;
    if (changed) {
      if (backupOnUninstall) {
        backupPath = writeJsonAtomicWithBackup(settingsPath, settings, options);
      } else {
        writeJsonAtomic(settingsPath, settings);
      }
    }
    if (!options.silent) console.log(`Clawd ${label} hooks removed: ${removed}`);
    return makeUninstallResult(removed, changed, settingsPath, backupPath, options);
  }

  function unregisterHooks(options = {}) {
    if (typeof resolveTargets === "function" && !options.settingsPath) {
      let removed = 0;
      const errors = [];
      for (const target of resolveTargets(options)) {
        try {
          removed += unregisterSingleFile(target.configPath, options).removed;
        } catch (err) {
          errors.push(`${target.configPath}: ${err.message}`);
        }
      }
      if (errors.length) throw new Error(`${label} hook removal failed: ${errors.join("; ")}`);
      return { removed };
    }

    const homeDir = options.homeDir || os.homedir();
    const settingsPath =
      options.settingsPath || path.join(homeDir, defaultParentDirName, "settings.json");
    return unregisterSingleFile(settingsPath, options);
  }

  return {
    MARKER: marker,
    DEFAULT_PARENT_DIR,
    DEFAULT_CONFIG_PATH,
    HOOK_EVENTS: events,
    buildHookCommand,
    registerHooks,
    unregisterHooks,
  };
}

module.exports = {
  buildHookEntry,
  buildHookCommand,
  replaceEntry,
  isDesiredHookEntry,
  normalizeHookEntries,
  normalizeDisabledHooks,
  readSettings,
  createQoderFamilyInstaller,
};
