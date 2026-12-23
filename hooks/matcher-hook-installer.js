// Shared helpers for Group A matcher-array JSON hook installers
// (Gemini CLI, Qwen Code, Reasonix, ZCode).
// Keep Node 14 compatible (no Object.hasOwn) because hooks/ may run on Node >= 14.

const {
  readJsonFile,
  writeJsonAtomicWithBackup,
  removeMatchingCommandHooks,
} = require("./json-utils");

function replaceEntry(target, source) {
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, source);
}

function normalizeNestedHookEntries(entries, { matchesHook, buildEntry, isDesiredEntry }) {
  if (!Array.isArray(entries)) return { matched: false, changed: false };

  let matched = false;
  let changed = false;
  let dedicatedIndex = -1;

  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!entry || typeof entry !== "object") continue;

    if (matchesHook(entry)) {
      matched = true;
      if (dedicatedIndex === -1) {
        replaceEntry(entry, buildEntry());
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
    let matchedHookCount = 0;
    for (const hook of entry.hooks) {
      if (matchesHook(hook)) matchedHookCount++;
      else otherHooks.push(hook);
    }
    if (matchedHookCount === 0) continue;

    matched = true;
    if (otherHooks.length > 0) {
      entry.hooks = otherHooks;
      changed = true;
      continue;
    }

    if (dedicatedIndex === -1) {
      if (!isDesiredEntry(entry)) {
        replaceEntry(entry, buildEntry());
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
    entries.push(buildEntry());
    return { matched: true, changed: true };
  }

  const dedicatedEntry = entries[dedicatedIndex];
  if (!isDesiredEntry(dedicatedEntry)) {
    replaceEntry(dedicatedEntry, buildEntry());
    changed = true;
  }
  return { matched: true, changed };
}

function normalizeFlatHookEntries(entries, { matchesCommand, buildEntry, normalizeEntry }) {
  if (!Array.isArray(entries)) return { matched: false, changed: false };

  let matched = false;
  let changed = false;
  let dedicatedIndex = -1;

  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!entry || typeof entry !== "object") continue;

    if (matchesCommand(entry.command)) {
      matched = true;
      if (dedicatedIndex === -1) {
        if (normalizeEntry(entry)) changed = true;
        dedicatedIndex = index;
      } else {
        entries.splice(index, 1);
        index--;
        changed = true;
      }
    }
  }

  if (!matched) return { matched: false, changed: false };

  if (dedicatedIndex === -1) {
    entries.push(buildEntry());
    return { matched: true, changed: true };
  }

  return { matched: true, changed };
}

function readSettingsJson(settingsPath, options = {}) {
  const label = (options && options.label) || "settings.json";
  try {
    return readJsonFile(settingsPath);
  } catch (err) {
    if (err.code === "ENOENT") {
      return options && options.returnNullOnMissing ? null : {};
    }
    throw new Error(`Failed to read ${label}: ${err.message}`);
  }
}

function removeMatchingHookObjects(entries, predicate) {
  if (!Array.isArray(entries)) return { entries, removed: 0, changed: false };

  let removed = 0;
  let changed = false;
  const nextEntries = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") {
      nextEntries.push(entry);
      continue;
    }
    if (predicate(entry)) {
      removed++;
      changed = true;
      continue;
    }
    if (!Array.isArray(entry.hooks)) {
      nextEntries.push(entry);
      continue;
    }
    const nextHooks = entry.hooks.filter((hook) => {
      if (!predicate(hook)) return true;
      removed++;
      changed = true;
      return false;
    });
    if (nextHooks.length === entry.hooks.length) {
      nextEntries.push(entry);
    } else if (nextHooks.length > 0) {
      nextEntries.push({ ...entry, hooks: nextHooks });
    }
  }
  return { entries: nextEntries, removed, changed };
}

function unregisterEventHooksAtPath(
  settingsPath,
  {
    events,
    label = "settings.json",
    getContainer = (settings) =>
      settings.hooks && typeof settings.hooks === "object" ? settings.hooks : null,
    matchesCommand,
    matchesHook,
    afterEvents,
    logLabel,
    options = {},
  }
) {
  const settings = readSettingsJson(settingsPath, { label, returnNullOnMissing: true });
  if (settings === null) return { removed: 0, changed: false, settingsPath };

  const container = getContainer(settings);
  if (!container || typeof container !== "object") {
    return { removed: 0, changed: false, settingsPath };
  }

  let removed = 0;
  let changed = false;
  for (const event of events) {
    const entries = container[event];
    if (!Array.isArray(entries)) continue;
    const result =
      typeof matchesHook === "function"
        ? removeMatchingHookObjects(entries, matchesHook)
        : removeMatchingCommandHooks(entries, matchesCommand);
    if (!result.changed) continue;
    removed += result.removed;
    changed = true;
    if (result.entries.length > 0) container[event] = result.entries;
    else delete container[event];
  }

  if (typeof afterEvents === "function") {
    const extra = afterEvents(settings, container, { removed, changed });
    if (extra) {
      if (typeof extra.removed === "number") removed += extra.removed;
      if (extra.changed) changed = true;
    }
  }

  let backupPath = null;
  if (changed) backupPath = writeJsonAtomicWithBackup(settingsPath, settings, options);
  if (!options.silent && logLabel) console.log(`${logLabel} removed: ${removed}`);
  const result = { removed, changed, settingsPath };
  if (options.backup === true) result.backupPath = backupPath;
  return result;
}

module.exports = {
  replaceEntry,
  normalizeNestedHookEntries,
  normalizeFlatHookEntries,
  readSettingsJson,
  removeMatchingHookObjects,
  unregisterEventHooksAtPath,
};
