"use strict";

const path = require("path");
const { findHookCommands } = require("../../../hooks/json-utils");
const { findKimiHookCommands } = require("../../../hooks/kimi-install");
const {
  parseTomlSections: parseCodewhaleTomlSections,
} = require("../../../hooks/codewhale-install");
const { commandContainsFragment } = require("../agent-node-bin-parser");
const { dirExists, fileExists, readJson, tomlAssignmentValue } = require("./config-parsers");
const { makeDetail } = require("./notices-and-fixes");
const { validateCommandList } = require("./file-validators");

function checkTomlTextMode(descriptor, options) {
  if (!fileExists(options.fs, descriptor.configPath)) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      parentDirExists: true,
      configFileExists: false,
      configPath: descriptor.configPath,
      detail: `${descriptor.configPath} missing`,
    });
  }

  let text;
  try {
    text = options.fs.readFileSync(descriptor.configPath, "utf8");
  } catch (err) {
    return makeDetail(descriptor, "config-corrupt", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: descriptor.configPath,
      detail: err && err.message ? err.message : "config read failed",
    });
  }

  return {
    ...validateCommandList(descriptor, findKimiHookCommands(text, descriptor.marker), options),
    parentDirExists: true,
    configFileExists: true,
    configPath: descriptor.configPath,
  };
}

function findCodewhaleHookCommandsForEvent(text, eventName, descriptor) {
  if (typeof text !== "string" || !text) return [];
  const sectionMarker = descriptor.marker;
  const commandMarker = descriptor.commandMarker || "codewhale-hook.js";
  return parseCodewhaleTomlSections(text)
    .filter((section) => section.header === "hooks.hooks")
    .filter((section) => section.lines.some((line) => commandContainsFragment(line, sectionMarker)))
    .filter((section) => tomlAssignmentValue(section.lines, "event") === eventName)
    .map((section) => tomlAssignmentValue(section.lines, "command"))
    .filter(
      (command) => typeof command === "string" && commandContainsFragment(command, commandMarker)
    );
}

function codewhaleHooksExplicitlyDisabled(text) {
  const hooksSection = parseCodewhaleTomlSections(text).find(
    (section) => section.header === "hooks"
  );
  if (!hooksSection) return false;
  return tomlAssignmentValue(hooksSection.lines, "enabled") === "false";
}

function validateCodewhaleHookEvents(descriptor, text, options) {
  const events = Array.isArray(descriptor.hookEvents) ? descriptor.hookEvents : [];
  const missingEvents = [];
  let commandCount = 0;
  let firstOk = null;
  let firstFailure = null;

  if (codewhaleHooksExplicitlyDisabled(text)) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      detail: "CodeWhale hooks are disabled in config.toml; Clawd will not receive hook events",
      supplementary: {
        key: "codewhale_hooks",
        value: "disabled",
        detail: "[hooks].enabled is false",
      },
      commandCount: 0,
    });
  }

  for (const eventName of events) {
    const commands = findCodewhaleHookCommandsForEvent(text, eventName, descriptor);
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
      detail: `${descriptor.configPath} missing CodeWhale hook event(s): ${missingEvents.join(", ")}`,
      commandCount,
      missingCodewhaleHookEvents: missingEvents,
    });
  }

  if (firstFailure) {
    const first = firstFailure.result;
    return makeDetail(descriptor, "broken-path", {
      level: "warning",
      detail: `CodeWhale hook command failed validation for ${firstFailure.eventName}: ${first.issue || "parse-failed"}`,
      commandCount,
      hookCommandIssue: first.issue || "parse-failed",
      nodeBin: first.nodeBin || null,
      scriptPath: first.scriptPath || null,
      commandFragment: first.fragment || String(firstFailure.command || "").slice(0, 128),
      brokenCodewhaleHookEvent: firstFailure.eventName,
    });
  }

  return makeDetail(descriptor, "ok", {
    level: null,
    detail: `${descriptor.configPath} CodeWhale hooks registered for ${events.length} events, scriptPath verified`,
    commandCount,
    scriptPath: firstOk && firstOk.scriptPath ? firstOk.scriptPath : null,
  });
}

function checkCodewhaleHooksTomlMode(descriptor, options) {
  if (!fileExists(options.fs, descriptor.configPath)) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      parentDirExists: true,
      configFileExists: false,
      configPath: descriptor.configPath,
      detail: `${descriptor.configPath} missing`,
    });
  }

  let text;
  try {
    text = options.fs.readFileSync(descriptor.configPath, "utf8");
  } catch (err) {
    return makeDetail(descriptor, "config-corrupt", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: descriptor.configPath,
      detail: err && err.message ? err.message : "CodeWhale config read failed",
    });
  }

  return {
    ...validateCodewhaleHookEvents(descriptor, text, options),
    parentDirExists: true,
    configFileExists: true,
    configPath: descriptor.configPath,
  };
}

function checkKiroDirMode(descriptor, options) {
  const agentsDir = descriptor.configPath;
  if (!dirExists(options.fs, agentsDir)) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      parentDirExists: true,
      configFileExists: false,
      configPath: agentsDir,
      detail: `${agentsDir} missing`,
      kiroScan: { fullyValidFiles: [], brokenFiles: [], noMarkerFiles: [], corruptFiles: [] },
    });
  }

  let entries = [];
  try {
    entries = options.fs.readdirSync(agentsDir);
  } catch (err) {
    return makeDetail(descriptor, "config-corrupt", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: agentsDir,
      detail: err && err.message ? err.message : "agents dir unreadable",
    });
  }

  const jsonFiles = entries
    .filter((file) => file.endsWith(".json") && !file.endsWith(".example.json"))
    .slice(0, 50);
  const scan = {
    fullyValidFiles: [],
    brokenFiles: [],
    noMarkerFiles: [],
    corruptFiles: [],
  };
  let firstIssue = null;

  for (const file of jsonFiles) {
    const filePath = path.join(agentsDir, file);
    let settings;
    try {
      settings = readJson(options.fs, filePath);
    } catch {
      scan.corruptFiles.push(file);
      continue;
    }

    const commands = findHookCommands(settings, descriptor.marker, {
      nested: !!descriptor.nested,
      flatArray: !!descriptor.flatArray,
    });
    if (!commands.length) {
      scan.noMarkerFiles.push(file);
      continue;
    }
    const results = commands.map((command) =>
      options.validateCommand(command, {
        platform: options.platform,
        fs: options.fs,
      })
    );
    if (results.some((result) => result.ok)) {
      scan.fullyValidFiles.push(file);
    } else {
      scan.brokenFiles.push(file);
      if (!firstIssue) firstIssue = results[0] || { issue: "parse-failed" };
    }
  }

  if (scan.fullyValidFiles.length > 0) {
    return makeDetail(descriptor, "ok", {
      level: null,
      parentDirExists: true,
      configFileExists: true,
      configPath: agentsDir,
      detail: `${scan.fullyValidFiles.length} hooked agent(s). Use 'kiro-cli --agent clawd' to activate.`,
      kiroScan: scan,
    });
  }
  if (scan.brokenFiles.length > 0) {
    return makeDetail(descriptor, "broken-path", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: agentsDir,
      detail: `Kiro hook command failed validation in ${scan.brokenFiles[0]}`,
      hookCommandIssue: firstIssue && firstIssue.issue ? firstIssue.issue : "parse-failed",
      nodeBin: firstIssue && firstIssue.nodeBin ? firstIssue.nodeBin : null,
      scriptPath: firstIssue && firstIssue.scriptPath ? firstIssue.scriptPath : null,
      kiroScan: scan,
    });
  }
  if (scan.corruptFiles.length > 0 && scan.noMarkerFiles.length === 0) {
    return makeDetail(descriptor, "config-corrupt", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: agentsDir,
      detail: `Kiro agent config could not be parsed: ${scan.corruptFiles[0]}`,
      kiroScan: scan,
    });
  }
  return makeDetail(descriptor, "not-connected", {
    level: "warning",
    parentDirExists: true,
    configFileExists: true,
    configPath: agentsDir,
    detail: "No Kiro agent config contains a valid Clawd hook",
    kiroScan: scan,
  });
}

module.exports = {
  checkTomlTextMode,
  codewhaleHooksExplicitlyDisabled,
  validateCodewhaleHookEvents,
  checkCodewhaleHooksTomlMode,
  checkKiroDirMode,
};
