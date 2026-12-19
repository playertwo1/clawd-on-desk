"use strict";
// Shared settings installer helpers for Qoder-family integrations
// (Qoder, QoderWork, QwenWork).
//
// Reuses commandMatchesMarker and removeMatchingCommandHooks from
// hooks/json-utils.js and expresses per-agent differences (multi-target
// resolution, top-level settings validation, backup-on-uninstall, and
// uninstall return shape) through explicit configuration options.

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

// Qoder-family CLI/desktop backends execute command hooks through a POSIX
// shell (Git Bash) on Windows (#597), so use the portable form (unquoted
// forward-slash node token + double-quoted args) that parses under bash and
// cmd alike.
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

function normalizeHookEntries(entries, desiredCommand, marker) {
  if (!Array.isArray(entries)) return { matched: false, changed: false };

  let matched = false;
  let changed = false;
  let dedicatedIndex = -1;

  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!entry || typeof entry !== "object") continue;

    // Legacy flat Clawd entry ({ command }) — normalize into the nested shape.
    if (commandMatchesMarker(entry.command, marker)) {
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
      if (hook && commandMatchesMarker(hook.command, marker)) {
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

// `hooksConfig.disabled` can name a hook group by id ("clawd") or by raw
// command. Collapse Clawd command references into the "clawd" id and
// de-duplicate so Doctor can reliably see whether our group is disabled.
function normalizeDisabledHooks(settings, marker) {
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

function registerHooksFile(settingsPath, config, options = {}) {
  const {
    displayName,
    marker,
    events,
    validateSettings = false,
  } = config;

  const settings = readSettings(settingsPath);
  if (validateSettings) {
    if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
      throw new Error(`Invalid ${displayName} settings.json: top level must be an object`);
    }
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

  if (validateSettings) {
    if (settings.hooks == null) {
      settings.hooks = {};
    } else if (typeof settings.hooks !== "object" || Array.isArray(settings.hooks)) {
      throw new Error(`Invalid ${displayName} settings.json: hooks must be an object keyed by event name`);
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
    console.log(`Clawd ${displayName} hooks → ${settingsPath}`);
    console.log(`  Added: ${added}, updated: ${updated}, skipped: ${skipped}`);
  }

  return { added, skipped, updated };
}

function unregisterHooksFile(settingsPath, config, options = {}) {
  const {
    displayName,
    marker,
    validateSettings = false,
    backupOnUninstall = false,
    detailedUninstallResult = false,
  } = config;

  const formatResult = (removed, changed, backupPath) => {
    if (!detailedUninstallResult) return { removed };
    const result = { removed, changed, settingsPath };
    if (options.backup === true) result.backupPath = backupPath;
    return result;
  };

  let settings;
  try {
    settings = readJsonFile(settingsPath);
  } catch (err) {
    if (err.code === "ENOENT") return formatResult(0, false, null);
    throw new Error(`Failed to read settings.json: ${err.message}`);
  }

  if (
    !settings
    || !settings.hooks
    || typeof settings.hooks !== "object"
    || (validateSettings && Array.isArray(settings.hooks))
  ) {
    return formatResult(0, false, null);
  }

  let removed = 0;
  let changed = false;
  const matchesClawdCommand = (command) => commandMatchesMarker(command, marker);

  for (const event of Object.keys(settings.hooks)) {
    const arr = settings.hooks[event];
    if (!Array.isArray(arr)) continue;

    const res = removeMatchingCommandHooks(arr, matchesClawdCommand);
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

  if (!options.silent) console.log(`Clawd ${displayName} hooks removed: ${removed}`);
  return formatResult(removed, changed, backupPath);
}

function createQoderFamilyInstaller(config) {
  const {
    displayName,
    defaultDirName,
    resolveTargets,
  } = config;

  function registerHooks(options = {}) {
    if (typeof resolveTargets === "function") {
      if (!options.settingsPath) {
        const result = { added: 0, skipped: 0, updated: 0 };
        const errors = [];
        for (const target of resolveTargets(options)) {
          if (!fs.existsSync(target.parentDir)) continue;
          try {
            const counts = registerHooksFile(target.configPath, config, {
              ...options,
              settingsPath: target.configPath,
            });
            for (const key of Object.keys(result)) result[key] += counts[key];
          } catch (err) {
            errors.push(`${target.configPath}: ${err.message}`);
          }
        }
        if (errors.length) throw new Error(`${displayName} hook registration failed: ${errors.join("; ")}`);
        return result;
      }
      return registerHooksFile(options.settingsPath, config, options);
    }

    const homeDir = options.homeDir || os.homedir();
    const settingsPath = options.settingsPath || path.join(homeDir, defaultDirName, "settings.json");

    const parentDir = path.dirname(settingsPath);
    if (!options.settingsPath && !fs.existsSync(parentDir)) {
      if (!options.silent) {
        console.log(`Clawd: ~/${defaultDirName}/ not found — skipping ${displayName} hook registration`);
      }
      return { added: 0, skipped: 0, updated: 0 };
    }

    return registerHooksFile(settingsPath, config, options);
  }

  function unregisterHooks(options = {}) {
    if (typeof resolveTargets === "function") {
      if (!options.settingsPath) {
        let removed = 0;
        const errors = [];
        for (const target of resolveTargets(options)) {
          try {
            removed += unregisterHooksFile(target.configPath, config, {
              ...options,
              settingsPath: target.configPath,
            }).removed;
          } catch (err) {
            errors.push(`${target.configPath}: ${err.message}`);
          }
        }
        if (errors.length) throw new Error(`${displayName} hook removal failed: ${errors.join("; ")}`);
        return { removed };
      }
      return unregisterHooksFile(options.settingsPath, config, options);
    }

    const homeDir = options.homeDir || os.homedir();
    const settingsPath = options.settingsPath || path.join(homeDir, defaultDirName, "settings.json");
    return unregisterHooksFile(settingsPath, config, options);
  }

  return {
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
  registerHooksFile,
  unregisterHooksFile,
  createQoderFamilyInstaller,
};
