// Shared helpers for Group B Claude-format JSON hook installers
// (CodeBuddy, WorkBuddy).
// Keep Node 14 compatible (no Object.hasOwn) because hooks/ may run on Node >= 14.

const {
  readJsonFile,
  writeJsonAtomicWithBackup,
  commandMatchesMarker,
  extractExistingNodeBin,
  removeMatchingCommandHooks,
  removeMatchingHttpHooks,
} = require("./json-utils");

function reconcileClaudeCompatCommandHooks(
  settings,
  { events, marker, hookScript, nodeBin: explicitNodeBin, resolveNodeBin }
) {
  // Resolve node path; if detection fails, preserve existing absolute path
  const resolved =
    explicitNodeBin !== undefined
      ? explicitNodeBin
      : typeof resolveNodeBin === "function"
        ? resolveNodeBin()
        : null;
  const nodeBin = resolved || extractExistingNodeBin(settings, marker, { nested: true }) || "node";
  const desiredCommand = `"${nodeBin}" "${hookScript}"`;

  if (!settings.hooks || typeof settings.hooks !== "object") settings.hooks = {};

  let added = 0;
  let skipped = 0;
  let updated = 0;
  let changed = false;

  for (const event of events) {
    if (!Array.isArray(settings.hooks[event])) {
      settings.hooks[event] = [];
      changed = true;
    }

    const arr = settings.hooks[event];
    let found = false;
    let stalePath = false;

    for (const entry of arr) {
      if (!entry || typeof entry !== "object") continue;
      // Check nested hooks array (Claude Code format)
      const innerHooks = entry.hooks;
      if (Array.isArray(innerHooks)) {
        for (const h of innerHooks) {
          if (!h || !h.command) continue;
          if (!commandMatchesMarker(h.command, marker)) continue;
          found = true;
          if (h.command !== desiredCommand) {
            h.command = desiredCommand;
            stalePath = true;
          }
          break;
        }
      }
      // Also check flat format for migration (in-place update without changing entry structure)
      if (!found && entry.command && commandMatchesMarker(entry.command, marker)) {
        found = true;
        if (entry.command !== desiredCommand) {
          entry.command = desiredCommand;
          stalePath = true;
        }
      }
      if (found) break;
    }

    if (found) {
      if (stalePath) {
        updated++;
        changed = true;
      } else {
        skipped++;
      }
      continue;
    }

    // Add in Claude Code-compatible nested format
    arr.push({
      matcher: "",
      hooks: [{ type: "command", command: desiredCommand }],
    });
    added++;
    changed = true;
  }

  return { added, skipped, updated, changed, nodeBin, desiredCommand };
}

function unregisterClaudeCompatHooksAtPath(
  settingsPath,
  { events, marker, tagInvalidJson = false, removePermissionHook, logLabel, options = {} }
) {
  let settings = {};
  try {
    settings = readJsonFile(settingsPath);
  } catch (err) {
    if (err.code === "ENOENT") return { removed: 0, changed: false, settingsPath };
    const wrapped = new Error(`Failed to read settings.json: ${err.message}`);
    if (tagInvalidJson) {
      wrapped.code = err instanceof SyntaxError ? "INVALID_JSON" : err.code;
      wrapped.settingsPath = settingsPath;
    }
    throw wrapped;
  }

  if (!settings.hooks || typeof settings.hooks !== "object") {
    return { removed: 0, changed: false, settingsPath };
  }

  let removed = 0;
  let changed = false;
  for (const event of events) {
    const entries = settings.hooks[event];
    if (!Array.isArray(entries)) continue;
    const result = removeMatchingCommandHooks(entries, (command) =>
      commandMatchesMarker(command, marker)
    );
    if (!result.changed) continue;
    removed += result.removed;
    changed = true;
    if (result.entries.length > 0) settings.hooks[event] = result.entries;
    else delete settings.hooks[event];
  }

  if (
    typeof removePermissionHook === "function" &&
    Array.isArray(settings.hooks.PermissionRequest)
  ) {
    const result = removeMatchingHttpHooks(settings.hooks.PermissionRequest, removePermissionHook);
    if (result.changed) {
      removed += result.removed;
      changed = true;
      if (result.entries.length > 0) settings.hooks.PermissionRequest = result.entries;
      else delete settings.hooks.PermissionRequest;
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
  reconcileClaudeCompatCommandHooks,
  unregisterClaudeCompatHooksAtPath,
};
