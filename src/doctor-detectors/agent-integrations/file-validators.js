"use strict";

const { commandMatchesMarker, findHookCommands } = require("../../../hooks/json-utils");
const { isOwnedKiroDesktopCommand } = require("../../../hooks/kiro-desktop-install");
const { isOwnedKiroCrewCommand } = require("../../../hooks/kirocrew-command");
const { GEMINI_HOOK_EVENTS } = require("../../../hooks/gemini-install");
const {
  ANTIGRAVITY_HOOK_EVENTS,
  HOOK_GROUP_ID: ANTIGRAVITY_HOOK_GROUP_ID,
} = require("../../../hooks/antigravity-install");
const cursor = require("../../../hooks/cursor-install");
const {
  hasUserPermissionHookInOtherFiles,
  hasUserPermissionHookInSettingsJson,
  isCopilotPermissionRegistrable,
} = require("../../../hooks/copilot-install");
const { commandContainsFragment } = require("../agent-node-bin-parser");
const { checkCodexHookTrust, checkCodexHooksFeature } = require("../codex-features-check");
const { inspectStableCodexHookCommand } = require("../../../hooks/codex-install-utils");
const { inspectGrokHookFile } = require("../../../hooks/grok-install");
const { fileExists, readJson, readJsonc, checkMergedJsoncConfig } = require("./config-parsers");
const { makeDetail, REPAIRABLE_AGENT_STATUSES } = require("./notices-and-fixes");
const { checkOpencodeSettings } = require("./plugin-and-extension-validators");

const GEMINI_HOOKS_DISABLED_DETAIL =
  "Gemini hooks are disabled in settings.json; Clawd preserves this user setting and will not receive hook events";
const ANTIGRAVITY_HOOKS_DISABLED_DETAIL =
  "Antigravity Clawd hooks are disabled in hooks.json; Clawd preserves this user setting and will not receive hook events";
const QWEN_HOOKS_DISABLED_DETAIL =
  "Qwen Code hooks are disabled in settings.json; Clawd preserves this user setting and will not receive hook events";

function resolveCodexPlatformCommand(hook, platform) {
  if (!hook || typeof hook !== "object") return null;
  const windowsVariant = typeof hook.commandWindows === "string" ? hook.commandWindows : null;
  const base = typeof hook.command === "string" ? hook.command : null;
  return platform === "win32" ? windowsVariant || base : base;
}

function findCodexPlatformHookCommands(settings, marker, platform) {
  if (!settings || !settings.hooks || typeof settings.hooks !== "object") return [];
  const commands = [];
  const push = (hook) => {
    const resolved = resolveCodexPlatformCommand(hook, platform);
    if (resolved && commandMatchesMarker(resolved, marker)) commands.push(resolved);
  };
  for (const entries of Object.values(settings.hooks)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      if (Array.isArray(entry.hooks)) {
        for (const hook of entry.hooks) push(hook);
      }
      push(entry);
    }
  }
  return commands;
}

function validateCodexCommandList(descriptor, commands, options) {
  if (!commands.length) return validateCommandList(descriptor, commands, options);
  const results = commands.map((command) => {
    const stable = inspectStableCodexHookCommand(command, {
      platform: options.platform,
      fs: options.fs,
      codexDir: descriptor.parentDir,
    });
    if (!stable.matched) {
      return options.validateCommand(command, { platform: options.platform, fs: options.fs });
    }
    if (!stable.ok) {
      return {
        ok: false,
        issue: stable.issue,
        scriptPath: stable.launcherPath || null,
      };
    }
    const result = options.validateTarget(
      {
        nodeBin: stable.nodeBin,
        scriptPath: stable.scriptPath,
      },
      {
        platform: options.platform,
        fs: options.fs,
        requireNodeExecutable: true,
      }
    );
    return { ...result, stableExecution: result.ok === true };
  });
  const ok = results.find((result) => result.ok);
  if (ok) {
    return makeDetail(descriptor, "ok", {
      level: null,
      detail: ok.stableExecution
        ? `${descriptor.configPath} hook registered, stable execution target verified`
        : `${descriptor.configPath} hook registered, scriptPath verified`,
      commandCount: commands.length,
      scriptPath: ok.scriptPath,
    });
  }
  const first = results[0] || { issue: "parse-failed" };
  return makeDetail(descriptor, "broken-path", {
    level: "warning",
    detail: `hook command failed validation: ${first.issue}`,
    detailKey: "doctorAgentSummaryBrokenPath",
    hookCommandIssue: first.issue || "parse-failed",
    nodeBin: first.nodeBin || null,
    scriptPath: first.scriptPath || null,
    commandFragment: String(commands[0] || "").slice(0, 128),
  });
}

function validateCommandList(descriptor, commands, options) {
  if (!commands.length) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      detail: `${descriptor.configPath} has no ${descriptor.marker} command`,
      detailKey: "doctorAgentSummaryNotConnected",
    });
  }

  const results = commands.map((command) =>
    options.validateCommand(command, {
      platform: options.platform,
      fs: options.fs,
    })
  );
  const ok = results.find((result) => result.ok);
  if (ok) {
    return makeDetail(descriptor, "ok", {
      level: null,
      detail: `${descriptor.configPath} hook registered, scriptPath verified`,
      commandCount: commands.length,
      scriptPath: ok.scriptPath,
    });
  }

  const first = results[0] || { issue: "parse-failed" };
  return makeDetail(descriptor, "broken-path", {
    level: "warning",
    detail: `hook command failed validation: ${first.issue}`,
    detailKey: "doctorAgentSummaryBrokenPath",
    hookCommandIssue: first.issue || "parse-failed",
    nodeBin: first.nodeBin || null,
    scriptPath: first.scriptPath || null,
    commandFragment: first.fragment || String(commands[0] || "").slice(0, 128),
  });
}

function validateCursorCommandList(descriptor, settings, options) {
  const runtime = cursor.resolveCursorHookRuntime(
    {
      platform: options.platform || process.platform,
      processEnv: options.env,
      homeDir: options.homeDir,
      sourceScript: descriptor.scriptPath || cursor.resolveCursorHookScript(),
      fs: options.fs,
    },
    { materialize: false }
  );
  if (!runtime.ok) {
    return makeDetail(descriptor, "needs-review", {
      level: "warning",
      detail: `Cursor hook runtime could not be resolved: ${runtime.message || runtime.reason}`,
      hookCommandIssue: runtime.reason || "cursor-hook-runtime-unavailable",
    });
  }
  const records = [];
  if (settings && settings.hooks && typeof settings.hooks === "object") {
    for (const [event, entries] of Object.entries(settings.hooks)) {
      if (!Array.isArray(entries)) continue;
      entries.forEach((entry, index) => {
        if (!entry || typeof entry.command !== "string") return;
        const verdict = cursor.classifyCursorHookCommand(
          entry.command,
          runtime.target,
          options.platform || process.platform,
          { homeDir: options.homeDir, materializedRoot: runtime.materializedRoot }
        );
        records.push({ event, index, command: entry.command, ...verdict });
      });
    }
  }
  const ambiguous = records.filter((record) => record.classification === "ambiguous");
  if (ambiguous.length) {
    const first = ambiguous[0];
    return makeDetail(descriptor, "needs-review", {
      level: "warning",
      detail: `${descriptor.configPath} has ${ambiguous.length} Cursor hook command(s) with ambiguous ownership`,
      hookCommandIssue: "cursor-hook-conflict",
      commandFragment: String(first.command || "").slice(0, 128),
      conflictingHookEvent: first.event,
    });
  }
  const owned = records
    .filter((record) => record.classification === "owned")
    .map((record) => record.command);
  return validateCommandList(descriptor, owned, options);
}

function findHookCommandsForEvent(settings, eventName, marker, options) {
  if (!settings || !settings.hooks || typeof marker !== "string" || !marker) return [];
  // Most agents keep per-event arrays directly under settings.hooks.<Event>
  // (the Claude Code / Qwen settings.json schema). ZCode config-file hooks nest
  // one level deeper under settings.hooks.events.<Event>; descriptor.hookEventsContainer
  // selects the container path (defaults to ["hooks"]).
  const containerPath =
    options && Array.isArray(options.hookEventsContainer) && options.hookEventsContainer.length
      ? options.hookEventsContainer
      : ["hooks"];
  let container = settings;
  for (const key of containerPath) {
    if (!container || typeof container !== "object") return [];
    container = container[key];
  }
  const entries = container ? container[eventName] : null;
  if (!Array.isArray(entries)) return [];

  const nested = options && options.nested;
  const commands = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (nested && Array.isArray(entry.hooks)) {
      for (const hook of entry.hooks) {
        if (
          hook &&
          typeof hook.command === "string" &&
          commandContainsFragment(hook.command, marker)
        ) {
          commands.push(hook.command);
        }
      }
    }
    if (typeof entry.command === "string" && commandContainsFragment(entry.command, marker)) {
      commands.push(entry.command);
    }
  }
  return commands;
}

function zcodeHookContainsMarker(hook, marker) {
  if (!hook || typeof hook !== "object") return false;
  if (typeof hook.command === "string" && commandContainsFragment(hook.command, marker)) {
    return true;
  }
  return !!(
    Array.isArray(hook.args) &&
    hook.args.some((arg) => typeof arg === "string" && arg.includes(marker))
  );
}

function findZcodeHooksForEvent(settings, eventName, marker, options) {
  if (!settings || !settings.hooks || typeof marker !== "string" || !marker) return [];
  const containerPath =
    options && Array.isArray(options.hookEventsContainer) && options.hookEventsContainer.length
      ? options.hookEventsContainer
      : ["hooks", "events"];
  let container = settings;
  for (const key of containerPath) {
    if (!container || typeof container !== "object") return [];
    container = container[key];
  }
  const entries = container ? container[eventName] : null;
  if (!Array.isArray(entries)) return [];

  const hooks = [];
  const push = (hook) => {
    if (!zcodeHookContainsMarker(hook, marker)) return;
    if (hook.type === "process" && typeof hook.command === "string" && Array.isArray(hook.args)) {
      const scriptPath = hook.args.find((arg) => typeof arg === "string" && arg.includes(marker));
      hooks.push({
        kind: "process",
        nodeBin: hook.command,
        scriptPath,
        args: hook.args,
        timeoutMs: hook.timeoutMs,
        fragment: JSON.stringify({
          type: hook.type,
          command: hook.command,
          args: hook.args,
          timeoutMs: hook.timeoutMs,
        }).slice(0, 128),
      });
      return;
    }
    if (typeof hook.command === "string") {
      hooks.push({
        kind: "command",
        command: hook.command,
        fragment: hook.command.slice(0, 128),
      });
    }
  };

  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (Array.isArray(entry.hooks)) {
      for (const hook of entry.hooks) push(hook);
    }
    push(entry);
  }
  return hooks;
}

function validateZcodeProcessHook(hook, eventName, descriptor, options) {
  const args = hook.args;
  // Timeouts are per-event (PermissionRequest blocks on the bubble at 600s,
  // state events stay at 8s), so the zcode descriptor carries a resolver
  // (processHookTimeoutMsForEvent) instead of a single value.
  const expectedTimeoutMs = descriptor.processHookTimeoutMsForEvent(eventName);
  if (
    !Array.isArray(args) ||
    args.length !== 2 ||
    typeof args[0] !== "string" ||
    !args[0].includes(descriptor.marker) ||
    args[1] !== eventName ||
    hook.timeoutMs !== expectedTimeoutMs
  ) {
    return {
      ok: false,
      issue: "process-shape-invalid",
      nodeBin: hook.nodeBin || null,
      scriptPath: hook.scriptPath || null,
    };
  }
  return options.validateTarget(
    {
      nodeBin: hook.nodeBin,
      scriptPath: hook.scriptPath,
    },
    {
      platform: options.platform,
      fs: options.fs,
      requireAbsoluteNode: true,
      requireNodeExecutable: true,
    }
  );
}

function validateZcodeHookEvents(descriptor, settings, options) {
  const events = descriptor.hookEvents;
  const agentName = descriptor.agentName || descriptor.agentId;
  const missingEvents = [];
  let commandCount = 0;
  let firstOk = null;
  let firstFailure = null;

  for (const eventName of events) {
    const hooks = findZcodeHooksForEvent(settings, eventName, descriptor.marker, {
      hookEventsContainer: descriptor.hookEventsContainer,
    });
    commandCount += hooks.length;
    if (!hooks.length) {
      missingEvents.push(eventName);
      continue;
    }
    const results = hooks.map((hook) =>
      hook.kind === "process"
        ? validateZcodeProcessHook(hook, eventName, descriptor, options)
        : options.validateCommand(hook.command, {
            platform: options.platform,
            fs: options.fs,
          })
    );
    const ok = results.find((result) => result.ok);
    if (ok) {
      if (!firstOk) firstOk = ok;
      continue;
    }
    if (!firstFailure) {
      firstFailure = {
        eventName,
        result: results[0] || { issue: "parse-failed" },
        hook: hooks[0],
      };
    }
  }

  if (missingEvents.length) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      detail: `${descriptor.configPath} missing ${agentName} hook event(s): ${missingEvents.join(", ")}`,
      commandCount,
      missingHookEvents: missingEvents,
    });
  }
  if (firstFailure) {
    const first = firstFailure.result;
    return makeDetail(descriptor, "broken-path", {
      level: "warning",
      detail: `${agentName} hook command failed validation for ${firstFailure.eventName}: ${first.issue || "parse-failed"}`,
      commandCount,
      hookCommandIssue: first.issue || "parse-failed",
      nodeBin: first.nodeBin || null,
      scriptPath: first.scriptPath || null,
      commandFragment: first.fragment || firstFailure.hook.fragment,
      brokenHookEvent: firstFailure.eventName,
    });
  }
  return makeDetail(descriptor, "ok", {
    level: null,
    detail: `${descriptor.configPath} ${agentName} hooks registered for ${events.length} events, scriptPath verified`,
    commandCount,
    scriptPath: firstOk && firstOk.scriptPath ? firstOk.scriptPath : null,
  });
}

function validateGeminiHookEvents(descriptor, settings, options) {
  const missingEvents = [];
  let commandCount = 0;
  let firstOk = null;
  let firstFailure = null;

  for (const eventName of GEMINI_HOOK_EVENTS) {
    const commands = findHookCommandsForEvent(settings, eventName, descriptor.marker, {
      nested: !!descriptor.nested,
      hookEventsContainer: descriptor.hookEventsContainer,
    });
    commandCount += commands.length;
    if (!commands.length) {
      missingEvents.push(eventName);
      continue;
    }

    const results = commands.map((command) =>
      options.validateCommand(command, {
        platform: options.platform,
        fs: options.fs,
      })
    );
    const ok = results.find((result) => result.ok);
    if (ok) {
      if (!firstOk) firstOk = ok;
      continue;
    }
    if (!firstFailure) {
      firstFailure = {
        eventName,
        result: results[0] || { issue: "parse-failed" },
        command: commands[0],
      };
    }
  }

  if (missingEvents.length) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      detail: `${descriptor.configPath} missing Gemini hook event(s): ${missingEvents.join(", ")}`,
      commandCount,
      missingGeminiHookEvents: missingEvents,
    });
  }

  if (firstFailure) {
    const first = firstFailure.result;
    return makeDetail(descriptor, "broken-path", {
      level: "warning",
      detail: `Gemini hook command failed validation for ${firstFailure.eventName}: ${first.issue || "parse-failed"}`,
      commandCount,
      hookCommandIssue: first.issue || "parse-failed",
      nodeBin: first.nodeBin || null,
      scriptPath: first.scriptPath || null,
      commandFragment: first.fragment || String(firstFailure.command || "").slice(0, 128),
      brokenGeminiHookEvent: firstFailure.eventName,
    });
  }

  return makeDetail(descriptor, "ok", {
    level: null,
    detail: `${descriptor.configPath} Gemini hooks registered for ${GEMINI_HOOK_EVENTS.length} events, scriptPath verified`,
    commandCount,
    scriptPath: firstOk && firstOk.scriptPath ? firstOk.scriptPath : null,
  });
}

function validateFileHookEvents(descriptor, settings, options) {
  const events = descriptor.hookEvents;
  const agentName = descriptor.agentName || descriptor.agentId;
  const missingKey =
    descriptor.agentId === "qwen-code" ? "missingQwenHookEvents" : "missingHookEvents";
  const brokenKey = descriptor.agentId === "qwen-code" ? "brokenQwenHookEvent" : "brokenHookEvent";
  const missingEvents = [];
  const disabledEvents = [];
  let commandCount = 0;
  let firstOk = null;
  let firstFailure = null;

  for (const eventName of events) {
    let commands;
    if (descriptor.flatArrayHookEvents) {
      const entries =
        settings && Array.isArray(settings.hooks)
          ? settings.hooks.filter(
              (entry) =>
                entry &&
                typeof entry === "object" &&
                entry.event === eventName &&
                typeof entry.command === "string" &&
                (descriptor.agentId === "kirocrew"
                  ? isOwnedKiroCrewCommand(entry.command)
                  : commandContainsFragment(entry.command, descriptor.marker))
            )
          : [];
      const active = entries.filter((entry) => entry.enabled !== false);
      if (!active.length) {
        if (entries.length) disabledEvents.push(eventName);
        else missingEvents.push(eventName);
      }
      commands = active.map((entry) => entry.command);
    } else {
      commands = findHookCommandsForEvent(settings, eventName, descriptor.marker, {
        nested: !!descriptor.nested,
        hookEventsContainer: descriptor.hookEventsContainer,
      });
    }
    commandCount += commands.length;
    if (!commands.length && !descriptor.flatArrayHookEvents) {
      missingEvents.push(eventName);
      continue;
    }
    if (!commands.length) continue;

    const results = commands.map((command) =>
      options.validateCommand(command, {
        platform: options.platform,
        fs: options.fs,
      })
    );
    const ok = results.find((result) => result.ok);
    if (ok) {
      if (!firstOk) firstOk = ok;
      continue;
    }
    if (!firstFailure) {
      firstFailure = {
        eventName,
        result: results[0] || { issue: "parse-failed" },
        command: commands[0],
      };
    }
  }

  if (missingEvents.length || disabledEvents.length) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      detail: `${descriptor.configPath} ${[
        missingEvents.length
          ? `missing ${agentName} hook event(s): ${missingEvents.join(", ")}`
          : null,
        disabledEvents.length
          ? `disabled ${agentName} hook event(s): ${disabledEvents.join(", ")}`
          : null,
      ]
        .filter(Boolean)
        .join("; ")}`,
      commandCount,
      [missingKey]: missingEvents,
      ...(descriptor.flatArrayHookEvents ? { disabledHookEvents: disabledEvents } : {}),
    });
  }

  if (firstFailure) {
    const first = firstFailure.result;
    return makeDetail(descriptor, "broken-path", {
      level: "warning",
      detail: `${agentName} hook command failed validation for ${firstFailure.eventName}: ${first.issue || "parse-failed"}`,
      commandCount,
      hookCommandIssue: first.issue || "parse-failed",
      nodeBin: first.nodeBin || null,
      scriptPath: first.scriptPath || null,
      commandFragment: first.fragment || String(firstFailure.command || "").slice(0, 128),
      [brokenKey]: firstFailure.eventName,
    });
  }

  return makeDetail(descriptor, "ok", {
    level: null,
    detail: `${descriptor.configPath} ${agentName} hooks registered for ${events.length} events, scriptPath verified`,
    commandCount,
    scriptPath: firstOk && firstOk.scriptPath ? firstOk.scriptPath : null,
  });
}

// Copilot CLI's hooks.json entries store the command in per-platform `bash` /
// `powershell` fields (not the single `command` field used by Claude/Cursor/
// Gemini). Generic findHookCommandsForEvent would miss them, so scan all three
// fields and let the validator decide which is platform-appropriate.
function findCopilotHookCommandsForEvent(settings, eventName, marker) {
  if (!settings || !settings.hooks || typeof marker !== "string" || !marker) return [];
  const entries = settings.hooks[eventName];
  if (!Array.isArray(entries)) return [];
  const commands = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    for (const field of ["bash", "powershell", "command"]) {
      const cmd = entry[field];
      if (typeof cmd === "string" && commandContainsFragment(cmd, marker)) {
        commands.push(cmd);
      }
    }
  }
  return commands;
}

function validateCopilotHookEvents(descriptor, settings, settingsJson, options) {
  // disableAllHooks short-circuit — check both hooks.json (file-scoped) and
  // settings.json (global). Either being true means hooks won't run.
  if (settings && settings.disableAllHooks === true) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      detail: `${descriptor.configPath} has disableAllHooks=true; Clawd hooks will not run`,
      supplementary: { key: "copilot_hooks", value: "disabled-file" },
    });
  }
  if (settingsJson && settingsJson.disableAllHooks === true) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      detail: `${descriptor.settingsPath || "settings.json"} has disableAllHooks=true; Clawd hooks will not run`,
      supplementary: { key: "copilot_hooks", value: "disabled-global" },
    });
  }

  // Safe-v1 cross-file check. Mirrors hooks/copilot-install.js so the
  // installer's silent skip is visible to the user via the doctor pane:
  //   - in-file: another (non-Clawd) entry in hooks.json's permissionRequest
  //   - cross-file: any sibling *.json in the same hooks/ dir declares the event
  // When triggered, permissionRequest is removed from the per-event validation
  // pass and the result is annotated with `permission-user-hook`. The Fix
  // button is suppressed at attachFixAction() so the user cannot trigger an
  // install that the installer itself will reject. Without this layer the
  // doctor reports "missing permissionRequest" and offers a Fix that never
  // does anything.
  const inFileArr =
    settings && settings.hooks && Array.isArray(settings.hooks.permissionRequest)
      ? settings.hooks.permissionRequest
      : [];
  const hasInFileUserHook = !isCopilotPermissionRegistrable(inFileArr);
  const hooksDirForScan = descriptor.configPath
    ? require("path").dirname(descriptor.configPath)
    : null;
  const hasCrossFileUserHook = hooksDirForScan
    ? hasUserPermissionHookInOtherFiles(hooksDirForScan, descriptor.configPath, { fs: options.fs })
    : false;
  // settings.json inline `hooks` block also merges into Copilot's hook chain.
  // Doctor only covers installer-time signals here — repo-level
  // .github/hooks/*.json is checked at request time by copilot-hook.js.
  const hasInlineSettingsHook = descriptor.settingsPath
    ? hasUserPermissionHookInSettingsJson(descriptor.settingsPath, { fs: options.fs })
    : false;
  const permissionOwnedByUser = hasInFileUserHook || hasCrossFileUserHook || hasInlineSettingsHook;

  const events = (Array.isArray(descriptor.hookEvents) ? descriptor.hookEvents : []).filter(
    (e) => !(permissionOwnedByUser && e === "permissionRequest")
  );
  const missingEvents = [];
  let commandCount = 0;
  let firstOk = null;
  let firstFailure = null;

  for (const eventName of events) {
    const commands = findCopilotHookCommandsForEvent(settings, eventName, descriptor.marker);
    commandCount += commands.length;
    if (!commands.length) {
      missingEvents.push(eventName);
      continue;
    }

    const results = commands.map((command) =>
      options.validateCommand(command, {
        platform: options.platform,
        fs: options.fs,
      })
    );
    const ok = results.find((result) => result.ok);
    if (ok) {
      if (!firstOk) firstOk = ok;
      continue;
    }
    if (!firstFailure) {
      firstFailure = {
        eventName,
        result: results[0] || { issue: "parse-failed" },
        command: commands[0],
      };
    }
  }

  if (missingEvents.length) {
    const detail = {
      level: "warning",
      detail: `${descriptor.configPath} missing Copilot hook event(s): ${missingEvents.join(", ")}`,
      commandCount,
      missingCopilotHookEvents: missingEvents,
    };
    if (permissionOwnedByUser) {
      detail.supplementary = { key: "copilot_hooks", value: "permission-user-hook" };
      detail.permissionUserHook = true;
    }
    return makeDetail(descriptor, "not-connected", detail);
  }

  if (firstFailure) {
    const first = firstFailure.result;
    return makeDetail(descriptor, "broken-path", {
      level: "warning",
      detail: `Copilot hook command failed validation for ${firstFailure.eventName}: ${first.issue || "parse-failed"}`,
      commandCount,
      hookCommandIssue: first.issue || "parse-failed",
      nodeBin: first.nodeBin || null,
      scriptPath: first.scriptPath || null,
      commandFragment: first.fragment || String(firstFailure.command || "").slice(0, 128),
      brokenCopilotHookEvent: firstFailure.eventName,
    });
  }

  if (permissionOwnedByUser) {
    return makeDetail(descriptor, "ok", {
      level: "warning",
      detail: `${descriptor.configPath} Copilot state hooks registered; permissionRequest left to user hook`,
      commandCount,
      scriptPath: firstOk && firstOk.scriptPath ? firstOk.scriptPath : null,
      supplementary: { key: "copilot_hooks", value: "permission-user-hook" },
      permissionUserHook: true,
    });
  }

  return makeDetail(descriptor, "ok", {
    level: null,
    detail: `${descriptor.configPath} Copilot hooks registered for ${events.length} events, scriptPath verified`,
    commandCount,
    scriptPath: firstOk && firstOk.scriptPath ? firstOk.scriptPath : null,
  });
}

function findAntigravityHookCommandsForEvent(settings, eventName, marker) {
  if (!settings || typeof settings !== "object" || typeof marker !== "string" || !marker) return [];
  const commands = [];

  for (const hookGroup of Object.values(settings)) {
    if (!hookGroup || typeof hookGroup !== "object") continue;
    const entries = hookGroup[eventName];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      if (typeof entry.command === "string" && commandContainsFragment(entry.command, marker)) {
        commands.push(entry.command);
      }
      if (!Array.isArray(entry.hooks)) continue;
      for (const hook of entry.hooks) {
        if (
          hook &&
          typeof hook.command === "string" &&
          commandContainsFragment(hook.command, marker)
        ) {
          commands.push(hook.command);
        }
      }
    }
  }

  return commands;
}

function validateAntigravityHookEvents(descriptor, settings, options) {
  const events = Array.isArray(descriptor.hookEvents)
    ? descriptor.hookEvents
    : ANTIGRAVITY_HOOK_EVENTS;
  const missingEvents = [];
  let commandCount = 0;
  let firstOk = null;
  let firstFailure = null;

  for (const eventName of events) {
    const commands = findAntigravityHookCommandsForEvent(settings, eventName, descriptor.marker);
    commandCount += commands.length;
    if (!commands.length) {
      missingEvents.push(eventName);
      continue;
    }

    const results = commands.map((command) =>
      options.validateCommand(command, {
        platform: options.platform,
        fs: options.fs,
      })
    );
    const ok = results.find((result) => result.ok);
    if (ok) {
      if (!firstOk) firstOk = ok;
      continue;
    }
    if (!firstFailure) {
      firstFailure = {
        eventName,
        result: results[0] || { issue: "parse-failed" },
        command: commands[0],
      };
    }
  }

  if (missingEvents.length) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      detail: `${descriptor.configPath} missing Antigravity hook event(s): ${missingEvents.join(", ")}`,
      commandCount,
      missingAntigravityHookEvents: missingEvents,
    });
  }

  if (firstFailure) {
    const first = firstFailure.result;
    return makeDetail(descriptor, "broken-path", {
      level: "warning",
      detail: `Antigravity hook command failed validation for ${firstFailure.eventName}: ${first.issue || "parse-failed"}`,
      commandCount,
      hookCommandIssue: first.issue || "parse-failed",
      nodeBin: first.nodeBin || null,
      scriptPath: first.scriptPath || null,
      commandFragment: first.fragment || String(firstFailure.command || "").slice(0, 128),
      brokenAntigravityHookEvent: firstFailure.eventName,
    });
  }

  return makeDetail(descriptor, "ok", {
    level: null,
    detail: `${descriptor.configPath} Antigravity hooks registered for ${events.length} events, scriptPath verified`,
    commandCount,
    scriptPath: firstOk && firstOk.scriptPath ? firstOk.scriptPath : null,
  });
}

function applyCodexSupplementary(detail, descriptor, options, settings) {
  if (!descriptor.supplementary || descriptor.supplementary.key !== "hooks") return detail;

  const supplementary = checkCodexHooksFeature(descriptor.supplementary.configPath, {
    fs: options.fs,
  });
  if (
    supplementary.value === "disabled" &&
    (detail.status === "ok" || REPAIRABLE_AGENT_STATUSES.has(detail.status))
  ) {
    return {
      ...detail,
      status: "not-connected",
      level: "warning",
      supplementary: {
        key: "hooks",
        value: supplementary.value,
        detail: supplementary.detail,
      },
      detail: "Codex hooks feature is disabled",
      detailKey: "doctorAgentDetailCodexHooksDisabled",
    };
  }
  if (detail.status !== "ok") return detail;
  const codexHookTrust = checkCodexHookTrust(
    descriptor.supplementary.configPath,
    settings,
    descriptor.configPath,
    {
      fs: options.fs,
      marker: descriptor.marker,
      platform: options.platform,
    }
  );
  const next = {
    ...detail,
    supplementary: {
      key: "hooks",
      value: supplementary.value,
      detail: supplementary.detail,
    },
    codexHookTrust,
  };
  if (codexHookTrust.value === "needs-review") {
    return {
      ...next,
      status: "needs-review",
      level: "warning",
      detail: "Codex hooks are installed but need review in Codex /hooks before they can run",
      detailKey: "doctorAgentDetailCodexHooksNeedReview",
      textHint: "Run /hooks in Codex CLI to review and activate Clawd hooks.",
      hintKey: "doctorAgentHintCodexHooksReview",
    };
  }
  return next;
}

function getGeminiHooksSupplementary(settings, descriptor) {
  const hooksConfig = settings && typeof settings === "object" ? settings.hooksConfig : null;
  if (!hooksConfig || typeof hooksConfig !== "object") {
    return {
      key: "gemini_hooks",
      value: "enabled",
      detail: "hooksConfig allows Clawd Gemini hooks",
    };
  }

  if (hooksConfig.enabled === false) {
    return {
      key: "gemini_hooks",
      value: "disabled-global",
      detail: "hooksConfig.enabled is false",
    };
  }

  const disabled = Array.isArray(hooksConfig.disabled) ? hooksConfig.disabled : [];
  if (disabled.includes("clawd")) {
    return {
      key: "gemini_hooks",
      value: "disabled-clawd",
      detail: 'hooksConfig.disabled includes "clawd"',
    };
  }

  return {
    key: "gemini_hooks",
    value: "enabled",
    detail: "hooksConfig allows Clawd Gemini hooks",
  };
}

function applyGeminiSupplementary(detail, descriptor, settings) {
  if (descriptor.agentId !== "gemini-cli") return detail;

  const supplementary = getGeminiHooksSupplementary(settings, descriptor);
  if (supplementary.value !== "enabled") {
    return {
      ...detail,
      status: "not-connected",
      level: "warning",
      detail: GEMINI_HOOKS_DISABLED_DETAIL,
      supplementary,
    };
  }
  return {
    ...detail,
    supplementary,
  };
}

function applyDisabledHookGroup(detail, descriptor, settings) {
  if (!descriptor.hookGroupId) return detail;
  const hooksConfig = settings && typeof settings === "object" ? settings.hooksConfig : null;
  if (!hooksConfig || typeof hooksConfig !== "object") return detail;

  let supplementary = null;
  if (hooksConfig.enabled === false) {
    supplementary = {
      key: "hook_group",
      value: "disabled-global",
      detail: "hooksConfig.enabled is false",
    };
  } else if (
    Array.isArray(hooksConfig.disabled) &&
    hooksConfig.disabled.includes(descriptor.hookGroupId)
  ) {
    supplementary = {
      key: "hook_group",
      value: `disabled-${descriptor.hookGroupId}`,
      detail: `hooksConfig.disabled includes "${descriptor.hookGroupId}"`,
    };
  }
  if (!supplementary) return detail;
  return {
    ...detail,
    status: "not-connected",
    level: "warning",
    detail: `${descriptor.agentName} hooks are disabled in settings.json; Clawd preserves this user setting and will not receive hook events`,
    supplementary,
  };
}

function getQwenHooksSupplementary(settings) {
  if (settings && typeof settings === "object" && settings.disableAllHooks === true) {
    return {
      key: "qwen_hooks",
      value: "disabled-global",
      detail: "disableAllHooks is true",
    };
  }
  return {
    key: "qwen_hooks",
    value: "enabled",
    detail: "settings.json allows Clawd Qwen hooks",
  };
}

function applyQwenSupplementary(detail, descriptor, settings) {
  if (descriptor.agentId !== "qwen-code") return detail;

  const supplementary = getQwenHooksSupplementary(settings);
  if (supplementary.value !== "enabled") {
    return {
      ...detail,
      status: "not-connected",
      level: "warning",
      detail: QWEN_HOOKS_DISABLED_DETAIL,
      supplementary,
    };
  }
  return {
    ...detail,
    supplementary,
  };
}

function getZcodeHooksSupplementary(settings, descriptor) {
  const hooks = settings && typeof settings === "object" ? settings.hooks : null;
  if (!hooks || typeof hooks !== "object" || hooks.enabled !== true) {
    if (hooks && hooks.enabled === false) {
      return {
        key: "zcode_hooks",
        value: "disabled-global",
        detail: "hooks.enabled is false",
      };
    }
    return {
      key: "zcode_hooks",
      value: "needs-enable",
      detail: "hooks.enabled must be true for config-file hooks",
    };
  }

  const events = hooks.events && typeof hooks.events === "object" ? hooks.events : {};
  const disabledEvents = [];
  const invalidWrapperEvents = [];
  for (const eventName of descriptor.hookEvents || []) {
    const entries = Array.isArray(events[eventName]) ? events[eventName] : [];
    let managedCount = 0;
    let activeCount = 0;
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      // Flat command entries are legacy/invalid for current ZCode, but the
      // generic validator still reports their path issue. Do not interpret an
      // unsupported entry-level enabled flag as a valid user opt-out.
      if (zcodeHookContainsMarker(entry, descriptor.marker)) {
        managedCount++;
        activeCount++;
        invalidWrapperEvents.push(eventName);
      }
      if (!Array.isArray(entry.hooks)) continue;
      const managedNestedHooks = entry.hooks.filter((hook) =>
        zcodeHookContainsMarker(hook, descriptor.marker)
      );
      if (
        managedNestedHooks.length > 0 &&
        Object.keys(entry).some((key) => key !== "matcher" && key !== "hooks")
      ) {
        invalidWrapperEvents.push(eventName);
      }
      for (const hook of managedNestedHooks) {
        managedCount++;
        if (hook.enabled !== false) activeCount++;
        const allowedFields =
          hook.type === "process"
            ? new Set(["type", "command", "args", "enabled", "timeoutMs"])
            : new Set(["type", "command", "shell", "async", "enabled", "timeout", "timeoutMs"]);
        if (Object.keys(hook).some((key) => !allowedFields.has(key))) {
          invalidWrapperEvents.push(eventName);
        }
      }
    }
    if (managedCount > 0 && activeCount === 0) disabledEvents.push(eventName);
  }

  if (disabledEvents.length > 0) {
    // Order is intentional: explicit user opt-outs (enabled=false) are
    // reported before a foreign PermissionRequest conflict — under a full
    // opt-out Clawd's own hooks (the would-be conflicting side) are inactive,
    // so the disabled-events report is the actionable one.
    return {
      key: "zcode_hooks",
      value: "disabled-events",
      detail: `Clawd hooks have enabled=false for: ${disabledEvents.join(", ")}`,
      disabledEvents,
    };
  }
  if (invalidWrapperEvents.length > 0) {
    const uniqueEvents = [...new Set(invalidWrapperEvents)];
    return {
      key: "zcode_hooks",
      value: "invalid-wrapper",
      detail: `Clawd hook wrapper has unsupported fields for: ${uniqueEvents.join(", ")}`,
      invalidWrapperEvents: uniqueEvents,
    };
  }

  // Foreign PermissionRequest conflict (mirrors the installer gate in
  // hooks/zcode-install.js): ZCode runs same-event hooks serially with
  // last-wins decisions, so a non-Clawd hook owning PermissionRequest means
  // Clawd's blocking hook must stay unregistered — and a Fix that silently
  // created the overlap would let one hook override the other's deny.
  const permissionEntries = Array.isArray(events.PermissionRequest) ? events.PermissionRequest : [];
  let foreignPermissionHook = false;
  let managedPermissionHook = false;
  for (const entry of permissionEntries) {
    if (!entry || typeof entry !== "object") continue;
    if (zcodeHookContainsMarker(entry, descriptor.marker)) managedPermissionHook = true;
    else if (typeof entry.command === "string") foreignPermissionHook = true;
    if (!Array.isArray(entry.hooks)) continue;
    for (const hook of entry.hooks) {
      if (!hook || typeof hook !== "object") continue;
      if (zcodeHookContainsMarker(hook, descriptor.marker)) managedPermissionHook = true;
      // Mirror hooks/zcode-install.js exactly: any nested non-Clawd object is
      // a foreign owner. Limiting this to command hooks makes Doctor offer a
      // Fix that the installer can never complete for imported HTTP entries.
      else foreignPermissionHook = true;
    }
  }
  if (foreignPermissionHook) {
    return {
      key: "zcode_hooks",
      value: "permission-conflict",
      detail: managedPermissionHook
        ? "a foreign PermissionRequest hook coexists with Clawd's; ZCode executes same-event hooks with last-wins decisions — keep exactly one owner for PermissionRequest"
        : "a foreign PermissionRequest hook owns the event; Clawd's blocking permission hook is intentionally not registered (last-wins would override the existing hook's deny)",
    };
  }

  return {
    key: "zcode_hooks",
    value: "enabled",
    detail: "config.json allows Clawd ZCode hooks",
  };
}

function applyZcodeSupplementary(detail, descriptor, settings) {
  if (descriptor.agentId !== "zcode") return detail;

  const supplementary = getZcodeHooksSupplementary(settings, descriptor);
  if (supplementary.value === "disabled-global") {
    return {
      ...detail,
      status: "not-connected",
      level: "warning",
      detail:
        "ZCode config-file hooks are disabled globally; Clawd preserves hooks.enabled=false and will not receive hook events",
      supplementary,
    };
  }
  if (supplementary.value === "disabled-events") {
    return {
      ...detail,
      status: "not-connected",
      level: "warning",
      detail: `Clawd ZCode hooks are disabled for ${supplementary.disabledEvents.join(", ")}; Clawd preserves each enabled=false setting`,
      supplementary,
    };
  }
  if (supplementary.value === "needs-enable") {
    return {
      ...detail,
      status: "not-connected",
      level: "warning",
      detail: "ZCode config-file hooks require hooks.enabled=true before Clawd can receive events",
      supplementary,
    };
  }
  if (supplementary.value === "invalid-wrapper") {
    return {
      ...detail,
      status: "not-connected",
      level: "warning",
      detail: `ZCode rejected unsupported fields on Clawd hook wrappers for ${supplementary.invalidWrapperEvents.join(", ")}`,
      supplementary,
    };
  }
  if (supplementary.value === "permission-conflict") {
    // Deliberately no fixAction: any automated Fix would either create the
    // last-wins overlap or delete a user's own hook. The generic validator's
    // missing-event Fix must not leak through here either.
    return {
      ...detail,
      status: "not-connected",
      level: "warning",
      detail: supplementary.detail,
      supplementary,
      fixAction: undefined,
    };
  }
  return {
    ...detail,
    supplementary,
  };
}

function getAntigravityHooksSupplementary(settings) {
  const hookGroup =
    settings && typeof settings === "object" ? settings[ANTIGRAVITY_HOOK_GROUP_ID] : null;
  if (hookGroup && typeof hookGroup === "object" && hookGroup.enabled === false) {
    return {
      key: "antigravity_hooks",
      value: "disabled-clawd",
      detail: `${ANTIGRAVITY_HOOK_GROUP_ID}.enabled is false`,
    };
  }
  return {
    key: "antigravity_hooks",
    value: "enabled",
    detail: "hooks.json allows Clawd Antigravity hooks",
  };
}

function applyAntigravitySupplementary(detail, descriptor, settings) {
  if (descriptor.agentId !== "antigravity-cli") return detail;

  const supplementary = getAntigravityHooksSupplementary(settings);
  if (supplementary.value !== "enabled") {
    return {
      ...detail,
      status: "not-connected",
      level: "warning",
      detail: ANTIGRAVITY_HOOKS_DISABLED_DETAIL,
      supplementary,
    };
  }
  return {
    ...detail,
    supplementary,
  };
}

// MiMo-style merged config (descriptor.configCandidates, highest-priority
// first): EVERY existing candidate loads, each parsed as JSONC exactly like
// the host's own loader, and the "plugin" array is REPLACED by the
// highest-priority file that declares it. The doctor must validate that
// EFFECTIVE view — checking one fixed file would bless a masked entry or
// miss the live one (#607 review). Only opencode-family JSONC members set
// configCandidates, so this always funnels into checkOpencodeSettings.

function checkKiroDesktopHooks(descriptor, options) {
  if (!fileExists(options.fs, descriptor.configPath)) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      detail: `${descriptor.configPath} missing`,
    });
  }
  let settings;
  try {
    settings = readJson(options.fs, descriptor.configPath);
  } catch (err) {
    return makeDetail(descriptor, "config-corrupt", { level: "warning", detail: err.message });
  }
  if (
    !settings ||
    !Array.isArray(settings.hooks) ||
    (settings.version !== undefined && settings.version !== "v1")
  ) {
    return makeDetail(descriptor, "config-corrupt", {
      level: "warning",
      detail: "Expected Kiro IDE v1 hooks array",
    });
  }
  const entries = settings.hooks.filter(
    (entry) => entry?.action?.type === "command" && isOwnedKiroDesktopCommand(entry.action.command)
  );
  const missing = descriptor.hookEvents.filter(
    (trigger) => !entries.some((entry) => entry.trigger === trigger)
  );
  if (missing.length) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      missingHookEvents: missing,
      detail: `Missing Kiro IDE hooks: ${missing.join(", ")}`,
    });
  }
  for (const entry of entries) {
    const result = options.validateCommand(entry.action.command, {
      platform: options.platform,
      fs: options.fs,
    });
    if (!result.ok)
      return makeDetail(descriptor, "broken-path", {
        level: "warning",
        detail: result.issue,
        hookCommandIssue: result.issue,
        scriptPath: result.scriptPath,
      });
  }
  return makeDetail(descriptor, "ok", {
    level: null,
    commandCount: entries.length,
    detail: "Kiro IDE hooks registered, scriptPath verified",
  });
}

function checkFileMode(descriptor, options) {
  if (Array.isArray(descriptor.configCandidates) && descriptor.configCandidates.length) {
    return checkMergedJsoncConfig(descriptor, options, { makeDetail, checkOpencodeSettings });
  }
  if (!fileExists(options.fs, descriptor.configPath)) {
    return makeDetail(descriptor, descriptor.autoInstall ? "not-connected" : "manual-only", {
      level: descriptor.autoInstall ? "warning" : "info",
      parentDirExists: true,
      configFileExists: false,
      configPath: descriptor.configPath,
      detail: `${descriptor.configPath} missing`,
    });
  }

  let settings;
  try {
    settings = descriptor.configJsonc
      ? readJsonc(options.fs, descriptor.configPath)
      : readJson(options.fs, descriptor.configPath);
  } catch (err) {
    return makeDetail(descriptor, "config-corrupt", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: descriptor.configPath,
      detail: err && err.message ? err.message : "config parse failed",
    });
  }

  if (descriptor.detection === "opencode-plugin") {
    return checkOpencodeSettings(descriptor, settings, options);
  }

  let detail;
  if (descriptor.agentId === "gemini-cli") {
    detail = validateGeminiHookEvents(descriptor, settings, options);
  } else if (
    descriptor.hookExecutorShape === "zcode-process" &&
    Array.isArray(descriptor.hookEvents) &&
    descriptor.hookEvents.length
  ) {
    detail = validateZcodeHookEvents(descriptor, settings, options);
  } else if (Array.isArray(descriptor.hookEvents) && descriptor.hookEvents.length) {
    detail = validateFileHookEvents(descriptor, settings, options);
  } else if (descriptor.agentId === "codex") {
    detail = validateCodexCommandList(
      descriptor,
      findCodexPlatformHookCommands(
        settings,
        descriptor.marker,
        options.platform || process.platform
      ),
      options
    );
  } else if (descriptor.agentId === "cursor-agent") {
    detail = validateCursorCommandList(descriptor, settings, options);
  } else {
    detail = validateCommandList(
      descriptor,
      findHookCommands(settings, descriptor.marker, {
        nested: !!descriptor.nested,
        flatArray: !!descriptor.flatArray,
        claude: descriptor.agentId === "claude-code",
      }),
      options
    );
  }
  detail = {
    ...detail,
    parentDirExists: true,
    configFileExists: true,
    configPath: descriptor.configPath,
  };
  detail = applyCodexSupplementary(detail, descriptor, options, settings);
  detail = applyDisabledHookGroup(detail, descriptor, settings);
  detail = applyGeminiSupplementary(detail, descriptor, settings);
  detail = applyQwenSupplementary(detail, descriptor, settings);
  return applyZcodeSupplementary(detail, descriptor, settings);
}

function checkCopilotHooksMode(descriptor, options) {
  if (!fileExists(options.fs, descriptor.configPath)) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      parentDirExists: true,
      configFileExists: false,
      configPath: descriptor.configPath,
      detail: `${descriptor.configPath} missing`,
    });
  }

  let hooksJson;
  try {
    hooksJson = readJson(options.fs, descriptor.configPath);
  } catch (err) {
    return makeDetail(descriptor, "config-corrupt", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: descriptor.configPath,
      detail: err && err.message ? err.message : "hooks.json parse failed",
    });
  }

  // settings.json is optional and auxiliary — its only doctor signal is the
  // disableAllHooks flag. Parse errors are ignored so a malformed
  // settings.json never blocks hooks.json validation (see the matching
  // "ignores parse errors in settings.json" test case).
  let settingsJson = null;
  if (descriptor.settingsPath && fileExists(options.fs, descriptor.settingsPath)) {
    try {
      settingsJson = readJson(options.fs, descriptor.settingsPath);
    } catch {
      // ignore parse errors; settings.json is auxiliary
    }
  }

  const detail = validateCopilotHookEvents(descriptor, hooksJson, settingsJson, options);
  return {
    ...detail,
    parentDirExists: true,
    configFileExists: true,
    configPath: descriptor.configPath,
  };
}

// Grok Build uses a dedicated inspector: the resolved path depends on
// GROK_HOME, and ownership is the structured handler marker in `env`, not a
// filename substring. Doctor and the installation detector share this verdict,
// so a misreported state can never send Fix to a different path than Install.
function checkGrokHooksMode(descriptor, options) {
  const inspected = inspectGrokHookFile({
    fs: options.fs,
    env: options.env,
    homeDir: options.homeDir,
  });
  const base = {
    parentDirExists: inspected.parentDirExists,
    configFileExists: inspected.configFileExists,
    configPath: inspected.configPath,
    grokHealth: inspected.health,
  };
  let detail;
  if (inspected.health === "healthy") {
    detail = makeDetail(descriptor, "ok", {
      level: null,
      detail: `Verified structured Clawd handler in ${inspected.configPath}`,
      ...base,
    });
  } else if (inspected.health === "incomplete") {
    // Re-running the installer repairs a partial or non-canonical managed set,
    // so this stays a repairable "broken-path" (with a Fix action).
    detail = makeDetail(descriptor, "broken-path", {
      level: "warning",
      detail: inspected.detail || "Clawd-managed Grok handlers are incomplete",
      ...base,
    });
  } else if (inspected.health === "needs-review") {
    // Stale PR-preview `clawd.json`: Clawd must not mutate either file, so no
    // Fix action is offered. Settings Install is blocked by the installer's
    // needs-review result.
    detail = makeDetail(descriptor, "needs-review", {
      level: "warning",
      detail: inspected.detail || "A stale PR-preview Grok hook file requires manual review",
      ...base,
      supplementary: { key: "grok_hooks", value: "stale-preview" },
      stalePreviewPath: inspected.previewPath,
    });
  } else if (inspected.health === "foreign-file") {
    detail = makeDetail(descriptor, "needs-review", {
      level: "warning",
      detail: `${inspected.configPath} exists but is not owned by Clawd; Clawd will not modify it`,
      ...base,
      supplementary: { key: "grok_hooks", value: "foreign-file" },
    });
  } else if (inspected.health === "config-corrupt") {
    detail = makeDetail(descriptor, "config-corrupt", {
      level: "warning",
      detail: inspected.detail || `${inspected.configPath} could not be parsed`,
      ...base,
      supplementary: { key: "grok_hooks", value: "config-corrupt" },
    });
  } else if (inspected.health === "not-connected") {
    detail = makeDetail(descriptor, "not-connected", {
      level: "warning",
      detail: `${inspected.configPath} missing`,
      ...base,
    });
  } else {
    detail = makeDetail(descriptor, "not-installed", {
      level: "info",
      detail: `${inspected.grokHome} missing`,
      ...base,
    });
  }
  if (inspected.stalePreview) {
    detail = {
      ...detail,
      stalePreview: true,
      stalePreviewPath: inspected.previewPath,
      detail: `${detail.detail}. ${inspected.warnings.join(" ")}`.trim(),
    };
  }
  return detail;
}

function checkAntigravityHooksMode(descriptor, options) {
  if (!fileExists(options.fs, descriptor.configPath)) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      parentDirExists: true,
      configFileExists: false,
      configPath: descriptor.configPath,
      detail: `${descriptor.configPath} missing`,
    });
  }

  let settings;
  try {
    settings = readJson(options.fs, descriptor.configPath);
  } catch (err) {
    return makeDetail(descriptor, "config-corrupt", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: descriptor.configPath,
      detail: err && err.message ? err.message : "Antigravity hooks.json parse failed",
    });
  }

  const detail = {
    ...validateAntigravityHookEvents(descriptor, settings, options),
    parentDirExists: true,
    configFileExists: true,
    configPath: descriptor.configPath,
  };
  return applyAntigravitySupplementary(detail, descriptor, settings);
}

module.exports = {
  validateCommandList,
  findHookCommandsForEvent,
  findAntigravityHookCommandsForEvent,
  checkFileMode,
  checkCopilotHooksMode,
  checkAntigravityHooksMode,
  checkKiroDesktopHooks,
  checkGrokHooksMode,
};
