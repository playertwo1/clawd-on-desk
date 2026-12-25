"use strict";

const fs = require("fs");
const { isAgentEnabled, isAgentIntegrationInstalled } = require("../agent-gate");
const { getAgentDescriptors } = require("./agent-descriptors");
const { validateHookCommand, validateHookTarget } = require("./agent-node-bin-parser");
const parsers = require("./agent-integrations/config-parsers");
const notices = require("./agent-integrations/notices-and-fixes");
const fileValidators = require("./agent-integrations/file-validators");
const tomlAndDir = require("./agent-integrations/toml-and-dir-validators");
const pluginAndExt = require("./agent-integrations/plugin-and-extension-validators");

const { dirExists, fileExists, parseYamlPluginEnabled } = parsers;
const {
  makeDetail,
  statusLevel,
  withAgentBubbleNote,
  withClaudeHookGuardNotice,
  withClaudeConfigDirChecks,
  withTraeCodeEnableNotice,
  withMinimaxEnableNotice,
  withKimiLegacyPermissionModeSupplement,
  withOmpProfileNotice,
  withAgentFixAction,
} = notices;
const {
  validateCommandList,
  findAntigravityHookCommandsForEvent,
  checkFileMode,
  checkCopilotHooksMode,
  checkAntigravityHooksMode,
  checkKiroDesktopHooks,
  checkGrokHooksMode,
} = fileValidators;
const {
  checkTomlTextMode,
  codewhaleHooksExplicitlyDisabled,
  checkCodewhaleHooksTomlMode,
  checkKiroDirMode,
} = tomlAndDir;
const {
  checkPluginDirMode,
  checkMinimaxPluginMode,
  findOpencodePluginEntry,
  findOpenClawPluginEntry,
  checkOpenClawPluginMode,
  checkExtensionMode,
  isExtensionConfigMode,
  checkDshPluginMode,
} = pluginAndExt;

function checkAgent(descriptor, options) {
  const prefs = options.prefs || {};
  if (!isAgentIntegrationInstalled(prefs, descriptor.agentId)) {
    return makeDetail(descriptor, "not-managed", {
      level: "info",
      detail: "This integration is not installed in Settings",
    });
  }

  if (!isAgentEnabled(prefs, descriptor.agentId)) {
    return makeDetail(descriptor, "disabled", {
      level: "info",
      detail: "You disabled this agent in Settings",
    });
  }

  if (descriptor.agentId === "claude-code" && prefs.manageClaudeHooksAutomatically === false) {
    return makeDetail(descriptor, "manual-managed", {
      level: "info",
      detail: "Automatic Claude hook management is disabled",
    });
  }

  if (descriptor.configMode === "none-global") {
    return makeDetail(descriptor, "manual-only", {
      level: "info",
      detail: "This agent does not use a host-managed config file",
      scriptPath: descriptor.scriptPath || null,
      scriptExists: descriptor.scriptPath ? fileExists(options.fs, descriptor.scriptPath) : null,
    });
  }

  if (descriptor.configMode === "dsh-plugin") {
    return checkDshPluginMode(descriptor, options, prefs);
  }

  if (descriptor.configMode === "grok-hooks") {
    // Dynamic GROK_HOME path + structured ownership are resolved by the shared
    // inspector, so this branch must not rely on the static descriptor path or
    // the generic parent-dir check below.
    const grokDetail = checkGrokHooksMode(descriptor, options);
    return withAgentFixAction(
      withAgentBubbleNote(grokDetail, prefs, descriptor.agentId),
      descriptor
    );
  }

  // Multi-home agents declare ordered configTargets. Most use the first
  // existing directory; WorkBuddy's legacy target requires a real config file,
  // while Reasonix mirrors its own compatibility loader by preferring an
  // existing current/legacy settings file before a bare home.
  const configTargets = Array.isArray(descriptor.configTargets) ? descriptor.configTargets : [];
  if (descriptor.agentId === "qoder" && configTargets.length) {
    // Both editions can be installed at once. A healthy international config
    // must not hide missing/broken hooks in the CN config (or vice versa).
    const checks = configTargets
      .filter((target) => dirExists(options.fs, target.parentDir))
      .map((target) => checkFileMode({ ...descriptor, ...target }, options));
    if (checks.length) {
      const detail = checks.find((check) => check.status !== "ok") || checks[0];
      const fixable = checks
        .map((check) => withAgentFixAction(check, descriptor))
        .find((check) => check.fixAction);
      return {
        ...detail,
        detail: checks.map((check) => check.detail).join("; "),
        configTargets: checks.map(({ configPath, status }) => ({ configPath, status })),
        commandCount: checks.reduce((count, check) => count + (check.commandCount || 0), 0),
        ...(fixable ? { fixAction: fixable.fixAction } : {}),
      };
    }
  }
  const activeTarget = descriptor.preferExistingConfigFile
    ? configTargets.find((target) => fileExists(options.fs, target.configPath)) ||
      configTargets.find((target) => dirExists(options.fs, target.parentDir))
    : configTargets.find((target) => {
        if (descriptor.agentId === "workbuddy" && target.label === "legacy") {
          return fileExists(options.fs, target.configPath);
        }
        return dirExists(options.fs, target.parentDir);
      });
  const effectiveDescriptor = activeTarget
    ? { ...descriptor, parentDir: activeTarget.parentDir, configPath: activeTarget.configPath }
    : descriptor;

  const parentDirExists = effectiveDescriptor.parentDir
    ? dirExists(options.fs, effectiveDescriptor.parentDir)
    : false;
  if (!parentDirExists) {
    return makeDetail(descriptor, "not-installed", {
      level: "info",
      parentDirExists: false,
      configPath: descriptor.configPath,
      detail: Array.isArray(descriptor.configTargets)
        ? `${descriptor.configTargets.map((target) => target.parentDir).join(" / ")} missing`
        : `${descriptor.parentDir} missing`,
    });
  }
  descriptor = effectiveDescriptor;

  let detail;
  if (descriptor.configMode === "kiro-ide-hooks") {
    detail = checkKiroDesktopHooks(descriptor, options);
  } else if (descriptor.configMode === "file") {
    detail = checkFileMode(descriptor, options);
  } else if (descriptor.configMode === "copilot-hooks") {
    detail = checkCopilotHooksMode(descriptor, options);
  } else if (descriptor.configMode === "toml-text") {
    detail = checkTomlTextMode(descriptor, options);
  } else if (descriptor.configMode === "codewhale-hooks-toml") {
    detail = checkCodewhaleHooksTomlMode(descriptor, options);
  } else if (descriptor.configMode === "dir") {
    detail = checkKiroDirMode(descriptor, options);
  } else if (isExtensionConfigMode(descriptor.configMode)) {
    detail = checkExtensionMode(descriptor, options);
  } else if (descriptor.configMode === "openclaw-plugin") {
    detail = checkOpenClawPluginMode(descriptor, options);
  } else if (descriptor.configMode === "plugin-dir") {
    detail = checkPluginDirMode(descriptor, options);
  } else if (descriptor.configMode === "minimax-plugin") {
    detail = checkMinimaxPluginMode(descriptor, options);
  } else if (descriptor.configMode === "antigravity-hooks") {
    detail = checkAntigravityHooksMode(descriptor, options);
  } else {
    detail = makeDetail(descriptor, "manual-only", {
      level: "info",
      detail: `Unsupported config mode: ${descriptor.configMode}`,
    });
  }

  if (descriptor.agentId === "kimi-cli") {
    detail = withKimiLegacyPermissionModeSupplement(detail, descriptor, options);
  }
  if (descriptor.agentId === "omp") {
    detail = withOmpProfileNotice(detail, options);
  }
  detail = withClaudeHookGuardNotice(detail, descriptor, options);
  detail = withTraeCodeEnableNotice(detail, descriptor);
  detail = withMinimaxEnableNotice(detail, descriptor);
  return withAgentFixAction(withAgentBubbleNote(detail, prefs, descriptor.agentId), descriptor);
}

function summarize(details) {
  const counts = {};
  for (const detail of details) {
    counts[detail.status] = (counts[detail.status] || 0) + 1;
  }
  const warningCount = details.filter((detail) => statusLevel(detail.status) === "warning").length;
  const okCount = counts.ok || 0;
  let status = "pass";
  let level = null;
  if (warningCount > 0) {
    status = "warning";
    level = "warning";
  }
  // An all-info aggregate (every integration disabled / manual-managed / not
  // installed) is a deliberate user or environment choice, not a fault, so the
  // summary stays green (#490). The "nothing is wired up" hint is surfaced as
  // info-level UI copy instead, and a genuinely broken local server is still
  // flagged red by the separate local-server check.
  return { status, level, counts, okCount, warningCount };
}

function checkAgentIntegrations(options = {}) {
  const detectorOptions = {
    fs: options.fs || fs,
    platform: options.platform || process.platform,
    env: options.env || process.env,
    prefs: options.prefs || {},
    server: options.server || null,
    validateCommand: options.validateCommand || validateHookCommand,
    validateTarget: options.validateTarget || validateHookTarget,
    dshInstallRoot: options.dshInstallRoot,
    dshManagedRoot: options.dshManagedRoot,
    // Static desktop discovery for tests; production reads the Windows registry
    // cache that the Doctor preheat fills.
    dshDesktopDiscovery: options.dshDesktopDiscovery,
    windowsRegistrySnapshot: options.windowsRegistrySnapshot,
    homeDir: options.homeDir,
    // opencode v2 host verdict for the managed inspector (upstream PR #1045
    // review); undefined in production → the inspector probes the real binary.
    v2Host: options.v2Host,
  };
  const descriptors = options.descriptors || getAgentDescriptors();
  const details = descriptors.map((descriptor) =>
    withClaudeConfigDirChecks(
      checkAgent(descriptor, detectorOptions),
      descriptor,
      detectorOptions,
      checkFileMode
    )
  );
  const summary = summarize(details);
  return {
    id: "agent-integrations",
    ...summary,
    details,
  };
}

module.exports = {
  checkAgentIntegrations,
  checkAgent,
  findOpenClawPluginEntry,
  findOpencodePluginEntry,
  summarize,
  __test: {
    checkFileMode,
    checkKiroDirMode,
    checkOpenClawPluginMode,
    checkExtensionMode,
    checkPluginDirMode,
    checkAntigravityHooksMode,
    findAntigravityHookCommandsForEvent,
    parseYamlPluginEnabled,
    codewhaleHooksExplicitlyDisabled,
    checkTomlTextMode,
    validateCommandList,
  },
};
