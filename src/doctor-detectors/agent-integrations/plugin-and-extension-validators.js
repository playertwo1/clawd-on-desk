"use strict";

const path = require("path");
const { isDeepStrictEqual } = require("util");
const { findStandaloneBridge } = require("../../../hooks/omp-install");
const { SHARED_FILES: EXTENSION_SHARED_FILES } = require("../../../hooks/pi-family-install");
const { validateOpencodeEntry } = require("../opencode-entry-validator");
const { validateOpenClawEntry } = require("../openclaw-entry-validator");
const { hasIncludeDirective } = require("../../../hooks/openclaw-install");
const { inspectDshTargetsSync } = require("../../../hooks/dsh-install");
const minimaxInstall = require("../../../hooks/minimax-install");
const {
  dirExists,
  fileExists,
  readJson,
  readJsonIfPresent,
  parseYamlPluginEnabled,
} = require("./config-parsers");
const { makeDetail, withAgentBubbleNote } = require("./notices-and-fixes");

function checkPluginDirMode(descriptor, options) {
  const pluginDir = descriptor.configPath;
  if (!dirExists(options.fs, pluginDir)) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      parentDirExists: true,
      configFileExists: false,
      configPath: pluginDir,
      detail: `${pluginDir} missing`,
      missingPluginFiles: descriptor.managedFiles || [],
    });
  }

  const managedFiles = Array.isArray(descriptor.managedFiles) ? descriptor.managedFiles : [];
  const missingPluginFiles = managedFiles.filter(
    (file) => !fileExists(options.fs, path.join(pluginDir, file))
  );
  if (missingPluginFiles.length > 0) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: pluginDir,
      detail: `${pluginDir} missing managed file(s): ${missingPluginFiles.join(", ")}`,
      missingPluginFiles,
    });
  }

  const configFilePath = descriptor.configFilePath;
  let pluginEnabled = null;
  if (configFilePath && fileExists(options.fs, configFilePath)) {
    try {
      const text = options.fs.readFileSync(configFilePath, "utf8");
      pluginEnabled = parseYamlPluginEnabled(text, descriptor.marker);
    } catch (err) {
      return makeDetail(descriptor, "config-corrupt", {
        level: "warning",
        parentDirExists: true,
        configFileExists: true,
        configPath: pluginDir,
        pluginConfigPath: configFilePath,
        detail: err && err.message ? err.message : "plugin config read failed",
      });
    }
  }

  if (pluginEnabled === false) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: pluginDir,
      pluginConfigPath: configFilePath,
      pluginEnabled: false,
      detail: `${configFilePath} does not list ${descriptor.marker} as an enabled plugin`,
    });
  }

  if (pluginEnabled === null) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: pluginDir,
      pluginConfigPath: configFilePath || null,
      pluginEnabled: null,
      detail: `${configFilePath || "plugin config"} missing; cannot verify ${descriptor.marker} is enabled`,
    });
  }

  return makeDetail(descriptor, "ok", {
    level: null,
    parentDirExists: true,
    configFileExists: true,
    configPath: pluginDir,
    pluginConfigPath: configFilePath,
    pluginEnabled: true,
    detail: `${pluginDir} plugin files present and enabled`,
  });
}

// True when a handler names an absolute node binary that no longer exists
// (a removed nvm version, an uninstalled Homebrew node).
function minimaxHooksNameMissingNode(hooks, nodeBin, fsImpl) {
  const eventGroups =
    hooks && typeof hooks.hooks === "object" && hooks.hooks !== null && !Array.isArray(hooks.hooks)
      ? Object.values(hooks.hooks)
      : [];
  return eventGroups.some(
    (groups) =>
      Array.isArray(groups) &&
      groups.some(
        (group) =>
          Array.isArray(group && group.hooks) &&
          group.hooks.some(
            (handler) =>
              handler &&
              typeof handler.command === "string" &&
              handler.command !== nodeBin &&
              (path.posix.isAbsolute(handler.command) || path.win32.isAbsolute(handler.command)) &&
              !fileExists(fsImpl, handler.command)
          )
      )
  );
}

// MiniMax Code: verifies the plugin directory against the SAME shared helpers
// the installer uses (hooks/minimax-install.js) instead of just checking that
// files exist. A directory without a valid ownership marker (or with any
// managed path symlinked) is reported as foreign and never offered a Fix:
// re-running the installer fails closed there, so the button would be an
// ineffective loop. An owned directory that is incomplete or drifted from the
// current canonical document (node path, script path, event set, timeout) is
// broken-path with a working Repair: reinstall rewrites the owned directory.
function checkMinimaxPluginMode(descriptor, options) {
  const pluginDir = descriptor.configPath;
  // readOwnership distinguishes "missing" from "cannot be inspected", so a
  // permission error on the root is never reported as an absent plugin with an
  // Install Fix that the installer would then refuse.
  const ownership = minimaxInstall.readOwnership(pluginDir, options.fs);
  if (!ownership.owned && ownership.reason === "missing") {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      parentDirExists: true,
      configFileExists: false,
      configPath: pluginDir,
      detail: `${pluginDir} missing`,
      missingPluginFiles: descriptor.managedFiles || [],
    });
  }
  if (!ownership.owned && ownership.reason === "empty-directory") {
    // An empty directory is unclaimed and Install publishes over it, so from
    // the user's point of view it is the same as no plugin at all.
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      parentDirExists: true,
      configFileExists: false,
      configPath: pluginDir,
      detail: `${pluginDir} is an empty directory`,
      missingPluginFiles: descriptor.managedFiles || [],
    });
  }
  if (!ownership.owned && ownership.reason === "uninspectable-root") {
    return makeDetail(descriptor, "broken-path", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: pluginDir,
      supplementary: { key: "minimax_plugin", value: "uninspectable" },
      detail: `${pluginDir} could not be inspected; Clawd cannot verify the plugin or repair it`,
    });
  }
  if (!ownership.owned) {
    // Still running Clawd's hook without a provable owner (for example a
    // pre-release install written before the ownership marker existed): the
    // only safe recovery is a manual delete followed by Install.
    const runsClawdHook = minimaxInstall.hooksReferenceClawdHook(pluginDir, options.fs) === true;
    return makeDetail(descriptor, "broken-path", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: pluginDir,
      supplementary: { key: "minimax_plugin", value: "foreign" },
      detail: runsClawdHook
        ? `${pluginDir} runs Clawd's hook but Clawd cannot prove it owns the directory (${ownership.reason}); Clawd will not modify or delete it — delete it manually, then use Install`
        : `${pluginDir} exists but is not a verifiably Clawd-managed plugin (${ownership.reason}); Clawd will not modify or delete it. Installation will refuse to write there until you remove or rename that directory`,
    });
  }

  // Ownership is proven at this point, so a missing or corrupt file is simply
  // part of what Repair rewrites (e.g. an install interrupted between writes).
  const readOwnedFile = (relativePath) => {
    try {
      return { value: readJson(options.fs, path.join(pluginDir, relativePath)), problem: null };
    } catch (err) {
      return { value: undefined, problem: err && err.code === "ENOENT" ? "missing" : "unreadable" };
    }
  };
  const manifest = readOwnedFile(path.join(".claude-plugin", "plugin.json"));
  const hooks = readOwnedFile(path.join("hooks", "hooks.json"));
  // Same node-path decision as the installer (including keeping a recorded
  // absolute path when detection fails), so Doctor never flags drift that a
  // Repair would immediately write back.
  const nodeBin = minimaxInstall.resolveDesiredNodeBin({
    existingHooks: hooks.value,
    fs: options.fs,
  });
  const desiredManifest = minimaxInstall.desiredManifest();
  const desiredHooks = minimaxInstall.buildDesiredHooksDocument(
    minimaxInstall.resolveHookScriptPath(),
    nodeBin
  );

  // Spell out what drifted so the user knows what Repair rewrites.
  const drifted = [];
  if (manifest.problem) drifted.push(`manifest ${manifest.problem}`);
  else if (!isDeepStrictEqual(manifest.value, desiredManifest)) drifted.push("manifest");
  if (hooks.problem) drifted.push(`hooks ${hooks.problem}`);
  else if (!isDeepStrictEqual(hooks.value, desiredHooks)) {
    drifted.push(
      minimaxHooksNameMissingNode(hooks.value, nodeBin, options.fs)
        ? "hooks (node path no longer exists)"
        : "hooks"
    );
  }
  if (drifted.length > 0) {
    return makeDetail(descriptor, "broken-path", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: pluginDir,
      supplementary: { key: "minimax_plugin", value: "outdated" },
      detail: `${pluginDir} Clawd plugin files are outdated or were modified (${drifted.join(", ")}); repair rewrites them`,
    });
  }

  return makeDetail(descriptor, "ok", {
    level: null,
    parentDirExists: true,
    configFileExists: true,
    configPath: pluginDir,
    detail: `${pluginDir} Clawd plugin verified (ownership marker, manifest, events, node and script paths)`,
  });
}

function findOpencodePluginEntry(pluginEntries, marker) {
  if (!Array.isArray(pluginEntries)) return null;
  for (const entry of pluginEntries) {
    if (typeof entry !== "string") continue;
    const normalized = entry.replace(/\\/g, "/");
    const isAbsolute = path.posix.isAbsolute(normalized) || path.win32.isAbsolute(normalized);
    if (isAbsolute && path.posix.basename(normalized) === marker) return entry;
  }
  return null;
}

function findOpenClawPluginEntry(pluginPaths, marker) {
  if (!Array.isArray(pluginPaths)) return null;
  for (const entry of pluginPaths) {
    if (typeof entry !== "string") continue;
    const normalized = entry.replace(/\\/g, "/");
    const isAbsolute = path.posix.isAbsolute(normalized) || path.win32.isAbsolute(normalized);
    if (isAbsolute && path.posix.basename(normalized) === marker) return entry;
  }
  return null;
}

function describeOpencodeEntryIssue(reason) {
  switch (reason) {
    case "not-absolute":
      return "the plugin path is not absolute";
    case "directory-missing":
      return "the plugin directory does not exist";
    case "not-a-directory":
      return "the plugin entry is not a directory";
    case "index-mjs-missing":
      return "the plugin directory has no index.mjs";
    case "index-mjs-unreadable":
      return "the plugin index.mjs could not be read";
    case "extra-module-exports":
      return "the module exports more than the default function, so opencode rejects it and loads nothing (#413)";
    case "family-core-missing":
      return "a shared opencode-family file the entry imports is missing (packaging problem)";
    default:
      return reason;
  }
}

function checkOpencodeSettings(descriptor, settings, options) {
  const entry = findOpencodePluginEntry(settings && settings.plugin, descriptor.marker);
  if (!entry) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: descriptor.configPath,
      detail: `${descriptor.configPath} has no ${descriptor.marker} plugin entry`,
    });
  }

  const validation = validateOpencodeEntry(entry, { fs: options.fs });
  if (!validation.ok) {
    // family-core-missing carries WHICH shared file is gone — surface it, or
    // the user sees "packaging problem" with no way to tell core.mjs from
    // session-ids.mjs (the modal renders detail verbatim, no i18n layer).
    const missingSuffix = validation.missing ? ` — missing ${validation.missing}` : "";
    return makeDetail(descriptor, "broken-path", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: descriptor.configPath,
      detail: `opencode plugin entry is invalid: ${describeOpencodeEntryIssue(validation.reason)}${missingSuffix}`,
      opencodeEntryIssue: validation.reason,
      opencodeEntry: entry,
    });
  }

  return makeDetail(descriptor, "ok", {
    level: null,
    parentDirExists: true,
    configFileExists: true,
    configPath: descriptor.configPath,
    detail: `${descriptor.configPath} plugin entry verified`,
    opencodeEntry: entry,
  });
}

function checkOpenClawPluginMode(descriptor, options) {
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
    return makeDetail(descriptor, "needs-review", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: descriptor.configPath,
      detail: `OpenClaw config is not strict JSON; Clawd startup sync will skip direct edits (${err && err.message ? err.message : "parse failed"})`,
    });
  }

  if (hasIncludeDirective(settings)) {
    return makeDetail(descriptor, "needs-review", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: descriptor.configPath,
      detail:
        "OpenClaw config uses include directives; Clawd startup sync will not edit it directly",
    });
  }

  const pluginPaths =
    settings && settings.plugins && settings.plugins.load && settings.plugins.load.paths;
  const entry = findOpenClawPluginEntry(pluginPaths, descriptor.marker);
  if (!entry) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: descriptor.configPath,
      detail: `${descriptor.configPath} has no ${descriptor.marker} plugin path`,
    });
  }

  const pluginConfig =
    settings &&
    settings.plugins &&
    settings.plugins.entries &&
    settings.plugins.entries[descriptor.pluginId || "clawd-on-desk"];
  if (pluginConfig && pluginConfig.enabled === false) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: descriptor.configPath,
      detail: "OpenClaw Clawd plugin is registered but disabled",
      openclawEntry: entry,
    });
  }

  const validation = validateOpenClawEntry(entry, { fs: options.fs });
  if (!validation.ok) {
    return makeDetail(descriptor, "broken-path", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: descriptor.configPath,
      detail: `OpenClaw plugin path is invalid: ${validation.reason}`,
      openclawEntryIssue: validation.reason,
      openclawEntry: entry,
    });
  }

  return makeDetail(descriptor, "ok", {
    level: null,
    parentDirExists: true,
    configFileExists: true,
    configPath: descriptor.configPath,
    detail: `${descriptor.configPath} OpenClaw plugin entry verified`,
    openclawEntry: entry,
  });
}

// Pi and OMP install the same shape: a Clawd-managed directory holding the
// entry file, the core it imports next to it, and an ownership marker. The
// integration id lives in the config mode ("pi-extension" → "pi",
// "omp-extension" → "omp"), so one checker serves both instead of a copy per
// agent. The marker check in particular must not be hard-coded to Pi: an OMP
// install writes `integration: "omp"`, and a Pi-only validator reports that
// healthy install as needs-review forever.
const EXTENSION_CONFIG_MODES = Object.freeze(["pi-extension", "omp-extension"]);

function isExtensionConfigMode(configMode) {
  return EXTENSION_CONFIG_MODES.includes(configMode);
}

function extensionIntegrationId(descriptor) {
  return String(descriptor.configMode || "").replace(/-extension$/, "");
}

function isExtensionManagedMarker(value, integrationId) {
  return !!(
    value &&
    value.app === "clawd-on-desk" &&
    value.integration === integrationId &&
    value.managed === true
  );
}

function checkExtensionMode(descriptor, options) {
  const integrationId = extensionIntegrationId(descriptor);
  const agentName = descriptor.agentName || integrationId;
  const extensionDir = descriptor.configPath;
  const markerPath = path.join(extensionDir, descriptor.markerFile || ".clawd-managed.json");
  const extensionPath = path.join(extensionDir, descriptor.marker || "index.ts");
  const corePath = path.join(
    extensionDir,
    descriptor.coreFile || `${integrationId}-extension-core.js`
  );
  const extensionDirExists = dirExists(options.fs, extensionDir);
  const standaloneBridge =
    integrationId === "omp" ? findStandaloneBridge({ extensionDir, fs: options.fs }) : null;

  if (!extensionDirExists && standaloneBridge) {
    return makeDetail(descriptor, "manual-managed", {
      level: "info",
      parentDirExists: true,
      configFileExists: true,
      configPath: standaloneBridge,
      extensionDir,
      standaloneBridge,
      detail: `${standaloneBridge} community bridge is active; the Clawd-managed OMP extension is intentionally absent`,
    });
  }

  if (!extensionDirExists) {
    return makeDetail(descriptor, "not-connected", {
      level: "warning",
      parentDirExists: true,
      configFileExists: false,
      configPath: extensionDir,
      extensionDir,
      detail: `${extensionDir} missing`,
    });
  }

  const marker = readJsonIfPresent(options.fs, markerPath);
  if (standaloneBridge && isExtensionManagedMarker(marker, integrationId)) {
    return makeDetail(descriptor, "broken-path", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: extensionDir,
      extensionDir,
      markerPath,
      standaloneBridge,
      detail: `${extensionDir} and ${standaloneBridge} are both active; Fix retires Clawd's managed copy to prevent duplicate OMP events`,
    });
  }
  if (!isExtensionManagedMarker(marker, integrationId)) {
    return makeDetail(descriptor, "needs-review", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: extensionDir,
      extensionDir,
      markerPath,
      standaloneBridge,
      detail: standaloneBridge
        ? `${extensionDir} is not Clawd-managed and ${standaloneBridge} also exists; OMP may report duplicate events`
        : `${extensionDir} exists but is not Clawd-managed`,
    });
  }

  const extensionFileExists = fileExists(options.fs, extensionPath);
  const coreFileExists = fileExists(options.fs, corePath);
  const sharedFileNames = Array.isArray(descriptor.sharedFiles)
    ? descriptor.sharedFiles
    : EXTENSION_SHARED_FILES;
  const missingSharedFiles = sharedFileNames.filter(
    (fileName) => !fileExists(options.fs, path.join(extensionDir, fileName))
  );
  const sharedFilesExist = missingSharedFiles.length === 0;
  if (!extensionFileExists || !coreFileExists || !sharedFilesExist) {
    return makeDetail(descriptor, "broken-path", {
      level: "warning",
      parentDirExists: true,
      configFileExists: true,
      configPath: extensionDir,
      extensionDir,
      markerPath,
      extensionPath,
      corePath,
      extensionFileExists,
      coreFileExists,
      sharedFilesExist,
      missingSharedFiles,
      detail: `${agentName} extension files are missing or incomplete`,
    });
  }

  return makeDetail(descriptor, "ok", {
    level: null,
    parentDirExists: true,
    configFileExists: true,
    configPath: extensionDir,
    extensionDir,
    markerPath,
    extensionPath,
    corePath,
    extensionFileExists,
    coreFileExists,
    sharedFilesExist,
    detail: `${extensionDir} extension verified`,
  });
}

// DeepSeek Harness has two independent carriers (web profile and desktop app)
// that share one Doctor row. Each side gets its own status from the static
// target; the row takes the worst side, and the Fix button is decided
// separately so a fixable side is still repairable when the other is foreign.
const DSH_DOCTOR_SIDES = Object.freeze(["web", "desktop"]);
const DSH_DOCTOR_STATUS_RANK = Object.freeze({
  "needs-review": 3,
  "broken-path": 2,
  "not-connected": 1,
  ok: 0,
});
const DSH_DOCTOR_REVIEW_DETAILS = Object.freeze({
  "foreign-package":
    "A foreign or conflicting DeepSeek Harness plugin uses the Clawd bridge package name; Clawd will not replace it",
  "profile-entry-foreign-or-conflicting":
    "A foreign or conflicting DeepSeek Harness plugin uses the Clawd bridge package name; Clawd will not replace it",
  "integrity-failed":
    "The managed DeepSeek Harness bridge bytes no longer match their ownership marker; inspect them manually",
  "generation-integrity-failed":
    "The managed DeepSeek Harness bridge bytes no longer match their ownership marker; inspect them manually",
  "source-unavailable":
    "Clawd's packaged DeepSeek Harness bridge source is unavailable; repair the Clawd installation",
  "profile-corrupt":
    "The DeepSeek Harness {profile} profile manifest is unreadable; Clawd will not rewrite it automatically",
  "carrier-unavailable":
    "The DeepSeek Harness desktop app was not found, but its profile still has a Clawd registration; install or locate the app and Repair",
  "desktop-unverifiable":
    "Clawd could not verify whether the DeepSeek Harness desktop app is installed; manual inspection is required",
  "multiple-desktop-installs":
    "More than one DeepSeek Harness desktop app was found; Clawd will not guess which one to use",
});
const DSH_DOCTOR_NOT_APPLICABLE_DETAILS = Object.freeze({
  "web-not-used": "not used",
  "desktop-not-installed": "desktop app not installed",
  "desktop-profile-uninitialized":
    "open the DeepSeek Harness desktop app once to initialize its profile",
});

// A side is shown from its on-disk health when it may be attempted: a mutable
// target, or web's manual fallback (macOS app PATH often cannot see a login
// shell dsh, so a healthy web is still reported from disk). Any other diagnose
// reason is a review finding.
function dshSideCanAttemptFix(target) {
  return target.role === "mutable" || (target.profile === "web" && target.manualFallback === true);
}

function dshSideStatus(target) {
  if (target.role === "not-applicable") return null;
  if (!dshSideCanAttemptFix(target)) return "needs-review";
  const status = target.health && target.health.status;
  if (status === "healthy") return "ok";
  if (status === "absent" || status === "profile-missing") return "not-connected";
  return "broken-path";
}

function dshSideDetail(target, status) {
  if (status === null) {
    return DSH_DOCTOR_NOT_APPLICABLE_DETAILS[target.reason] || "not used";
  }
  if (status === "ok") {
    return target.profile === "web"
      ? "managed bridge verified on disk; restart any running dsh web process to load a new plugin generation"
      : "managed bridge verified on disk";
  }
  if (status === "not-connected" || status === "broken-path") {
    return `managed bridge is ${target.health && target.health.status}`;
  }
  if (target.reason === "version-unsupported") {
    const detected =
      (target.health && target.health.detectedDshVersion) ||
      (target.discovery && target.discovery.staticVersion) ||
      "or its bridge marker";
    const range = (target.health && target.health.supportedDshRange) || "the supported range";
    return `DeepSeek Harness ${detected} is outside ${range}; Clawd will not activate it automatically`;
  }
  const template = DSH_DOCTOR_REVIEW_DETAILS[target.reason];
  if (template) return template.replace("{profile}", target.profile);
  return `needs manual attention (${target.reason || "unknown"})`;
}

function dshRowStatus(sides) {
  const counted = sides.filter((side) => side.status !== null);
  if (!counted.length) return "not-connected";
  return counted.reduce(
    (worst, side) =>
      DSH_DOCTOR_STATUS_RANK[side.status] > DSH_DOCTOR_STATUS_RANK[worst] ? side.status : worst,
    "ok"
  );
}

function checkDshPluginMode(descriptor, options, prefs) {
  const targets = inspectDshTargetsSync(
    {
      fs: options.fs,
      dshHome: descriptor.parentDir,
      managedRoot: options.dshManagedRoot,
      dshInstallRoot: options.dshInstallRoot,
      homeDir: options.homeDir,
      env: options.env,
      platform: options.platform,
      desktopDiscovery: options.dshDesktopDiscovery,
      windowsRegistrySnapshot: options.windowsRegistrySnapshot,
    },
    { operation: "doctor" }
  );
  const sides = DSH_DOCTOR_SIDES.map((profile) => {
    const target = targets[profile];
    return { profile, target, status: dshSideStatus(target) };
  });
  const byProfile = Object.fromEntries(sides.map((side) => [side.profile, side]));
  const rowStatus = dshRowStatus(sides);
  const counted = sides.filter((side) => side.status !== null);
  // `sides` keeps web first, so the reduce tie-break prefers web as required.
  const deciding = counted.length
    ? counted.reduce((worst, side) =>
        DSH_DOCTOR_STATUS_RANK[side.status] > DSH_DOCTOR_STATUS_RANK[worst.status] ? side : worst
      )
    : byProfile.web;
  const fields = {
    level: rowStatus === "ok" ? null : "warning",
    detail: sides
      .map((side) => `${side.profile}: ${dshSideDetail(side.target, side.status)}`)
      .join("; "),
    bridgeHealth: deciding.target.health ? deciding.target.health.status : null,
    configPath: deciding.target.profileDir,
  };
  if (rowStatus === "ok") {
    const pluginSide = byProfile.web.status !== null ? byProfile.web : byProfile.desktop;
    const resolved = pluginSide.target.health && pluginSide.target.health.resolved;
    if (resolved && resolved.packageDir) fields.pluginPath = resolved.packageDir;
  }
  fields.dshTargets = Object.fromEntries(
    sides.map((side) => [
      side.profile,
      {
        role: side.target.role,
        reason: side.target.reason,
        status: side.status,
      },
    ])
  );
  const detail = makeDetail(descriptor, rowStatus, fields);
  // Fix eligibility is decided from the sides, not from the row status: a
  // foreign side pushes the row to needs-review while the other side is still
  // repairable, so the button must stay even though "needs-review" is not in
  // REPAIRABLE_AGENT_STATUSES.
  const fixable =
    !!descriptor.autoInstall &&
    sides.some(
      (side) => dshSideCanAttemptFix(side.target) && side.status !== null && side.status !== "ok"
    );
  const withFix = fixable
    ? { ...detail, fixAction: { type: "agent-integration", agentId: descriptor.agentId } }
    : detail;
  return withAgentBubbleNote(withFix, prefs, descriptor.agentId);
}

module.exports = {
  checkPluginDirMode,
  checkMinimaxPluginMode,
  findOpencodePluginEntry,
  findOpenClawPluginEntry,
  checkOpencodeSettings,
  checkOpenClawPluginMode,
  checkExtensionMode,
  isExtensionConfigMode,
  checkDshPluginMode,
};
