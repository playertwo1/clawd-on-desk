"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const { getAgentDescriptors } = require("./doctor-detectors/agent-descriptors");
const { normalizePathList } = require("./prefs");
const copilot = require("../hooks/copilot-install");
const hermes = require("../hooks/hermes-install");
const reasonix = require("../hooks/reasonix-install");
const dsh = require("../hooks/dsh-install");
const zcode = require("../hooks/zcode-install");
const codebuddy = require("../hooks/codebuddy-install");
const openclaw = require("../hooks/openclaw-install");
const grok = require("../hooks/grok-install");
const qoder = require("../hooks/qoder-install");
const { commandMatchesMarker } = require("../hooks/json-utils");
const { identifyCustomApplication, isLaunchable } = require("./custom-applications");

// Agents whose detector parent dir the DEFAULT startup sync creates on its own,
// before the agent has left any evidence of its own. For those, "the directory
// exists" only proves Clawd ran, so they are excluded from local detection.
//
// #895: this used to be the whole default-integration list, on the assumption
// that Clawd creates both ~/.claude and ~/.codex. Only the first is true —
// hooks/install.js writes ~/.claude/settings.json into a missing directory,
// while hooks/codex-install-utils.js bails out when ~/.codex is absent and
// writes nothing. Codex was therefore excluded on a false premise, and Settings
// could never report a genuinely installed Codex.
//
// The test is specifically the default auto-sync, not "any install path can
// create it": an explicit Pi install does create ~/.pi from scratch, but Pi
// ships integrationInstalled=false so nothing syncs it unattended, and its
// directory remains real evidence.
const DEFAULT_AUTO_SYNC_CREATED_PARENT_DIR_AGENT_IDS = new Set(["claude-code"]);
const LOW_CONFIDENCE = "low";
// Gemini CLI v0.55.1, commit 41327e407da58aa01c409ef6685b7b5d379f295e,
// packages/core/src/config/storage.ts. Keep this closed: ~/.gemini is shared
// with Antigravity and settings.json is a shared hook registry, so neither an
// arbitrary child nor a settings key is product proof. Credential/token files
// and read-only extension directories are deliberately excluded.
const GEMINI_PRODUCT_ARTIFACT_FILES = Object.freeze(["installation_id", "projects.json"]);

// Product-owned artifacts for the hook-config agents whose settings file is
// also the registry Clawd writes into (#958 ruled the file alone out as
// evidence). Each list is closed: files or directories that only the product
// creates — auth stores and runtime data — never anything Clawd or a generic
// tool would write. Sources:
// - ZCode: official FAQ (zcode-ai.com/newdocs/qa) — ~/.zcode/v2/ holds the
//   per-device credentials.json, telemetry-state.json and provider config;
//   ~/.zcode/cli/exec/ stores terminal command output and "ZCode recreates it
//   as needed".
// - Qoder: the CLI device-flow auth store lives at ~/.qoder/.auth/ (user
//   credential file inside); projects/, logs/, bin/ and state.json are
//   runtime data the CLI maintains itself. Clawd only ever writes
//   ~/.qoder/settings.json.
// - CodeBuddy: official docs (codebuddy.ai/docs/cli/codebuddy-dir) mark
//   logs/, projects/, sessions/, history.jsonl, traces/, shell-snapshots/,
//   local_storage/, usage-data/, debug/, tasks/, teams/, blobs/, channels/,
//   computer-use/ and file-history/ as "maintained automatically by
//   CodeBuddy Code". Clawd only ever writes ~/.codebuddy/settings.json.
// Pin the documented file/directory kinds as well as the names: a directory
// named credentials.json or a file named logs is not that product artifact.
// null retains the existing kind compatibility where the contract is unpinned;
// in particular, do not infer Qoder .auth's kind from the leading dot/name.
// Artifact symlinks retain their existing acceptance policy independently.
const HOOK_CONFIG_AGENT_PRODUCT_ARTIFACTS = Object.freeze({
  qoder: Object.freeze({
    ".auth": null,
    projects: "dir",
    logs: "dir",
    bin: "dir",
    "state.json": "file",
  }),
  zcode: Object.freeze({
    [path.join("v2", "credentials.json")]: "file",
    [path.join("v2", "telemetry-state.json")]: "file",
    [path.join("v2", "config.json")]: "file",
    [path.join("cli", "exec")]: "dir",
  }),
  codebuddy: Object.freeze({
    projects: "dir",
    sessions: "dir",
    logs: "dir",
    "history.jsonl": "file",
    "file-history": "dir",
    traces: "dir",
    "shell-snapshots": "dir",
    local_storage: "dir",
    "usage-data": "dir",
    debug: "dir",
    tasks: "dir",
    teams: "dir",
    blobs: "dir",
    channels: "dir",
    "computer-use": "dir",
  }),
});

function dirExists(fsImpl, dirPath) {
  if (!dirPath) return false;
  try {
    return fsImpl.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function fileExists(fsImpl, filePath) {
  if (!filePath) return false;
  try {
    return fsImpl.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function statPath(fsImpl, filePath) {
  if (!filePath) return null;
  try {
    const stat = fsImpl.statSync(filePath);
    if (stat.isDirectory()) return "dir";
    if (stat.isFile()) return "file";
    return "other";
  } catch {
    return null;
  }
}

function lstatPath(fsImpl, filePath) {
  if (!filePath) return { kind: "missing", size: 0 };
  try {
    const stat = fsImpl.lstatSync(filePath);
    if (stat.isSymbolicLink()) return { kind: "symlink", size: stat.size };
    if (stat.isDirectory()) return { kind: "dir", size: stat.size };
    if (stat.isFile()) return { kind: "file", size: stat.size };
    return { kind: "other", size: stat.size };
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      return { kind: "missing", size: 0 };
    }
    return { kind: "unreadable", size: 0 };
  }
}

function readText(fsImpl, filePath) {
  try {
    return fsImpl.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function listDir(fsImpl, dirPath) {
  try {
    return fsImpl.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function checkedAtValue(now) {
  if (typeof now === "function") {
    const value = now();
    return Number.isFinite(value) ? value : Date.now();
  }
  return Number.isFinite(now) ? now : Date.now();
}

function rebaseHomePath(value, homeDir) {
  if (typeof value !== "string" || !value || typeof homeDir !== "string" || !homeDir) {
    return value;
  }
  const currentHome = path.resolve(os.homedir());
  const resolved = path.resolve(value);
  if (resolved === currentHome) return homeDir;
  if (resolved.startsWith(`${currentHome}${path.sep}`)) {
    return path.join(homeDir, path.relative(currentHome, resolved));
  }
  return value;
}

function pathForHome(homeDir, ...parts) {
  return path.join(homeDir || os.homedir(), ...parts);
}

function uniqueStrings(values) {
  return [
    ...new Set(
      values
        .filter((value) => typeof value === "string" && value.trim())
        .map((value) => value.trim())
    ),
  ];
}

function finalizeAgentPaths(descriptor, paths, options) {
  return {
    ...paths,
    commandPaths: uniqueStrings(paths.commandPaths || []),
    customDiscoveryPaths: customDiscoveryPathsForAgent(options, descriptor.agentId),
  };
}

function resolveOpenClawPaths(options) {
  const env = options.env || process.env;
  const stateDir =
    typeof env.OPENCLAW_STATE_DIR === "string" && env.OPENCLAW_STATE_DIR.trim()
      ? env.OPENCLAW_STATE_DIR
      : pathForHome(options.homeDir, ".openclaw");
  const configPath =
    typeof env.OPENCLAW_CONFIG_PATH === "string" && env.OPENCLAW_CONFIG_PATH.trim()
      ? env.OPENCLAW_CONFIG_PATH
      : path.join(stateDir, "openclaw.json");
  return { stateDir, configPath };
}

function hermesCommandPaths(hermesHome, platform, env = {}) {
  if (platform === "win32") {
    const paths = [path.join(hermesHome, "hermes-agent", "venv", "Scripts", "hermes.exe")];
    if (typeof env.LOCALAPPDATA === "string" && env.LOCALAPPDATA.trim()) {
      paths.push(
        path.join(env.LOCALAPPDATA, "hermes", "hermes-agent", "venv", "Scripts", "hermes.exe")
      );
    }
    return paths;
  }
  return [path.join(hermesHome, "hermes-agent", "venv", "bin", "hermes")];
}

function resolveAgentPaths(descriptor, options) {
  const homeDir = options.homeDir || os.homedir();
  const env = options.env || process.env;
  const platform = options.platform || process.platform;

  if (descriptor.agentId === "qoder") {
    const configTargets = qoder.resolveQoderConfigTargets({ homeDir, env, platform });
    const primary =
      configTargets.find((target) => dirExists(options.fs || fs, target.parentDir)) ||
      configTargets[0];
    return finalizeAgentPaths(descriptor, { ...primary, configTargets }, options);
  }

  if (descriptor.agentId === "copilot-cli") {
    const parentDir = copilot.resolveCopilotHome({ homeDir, env });
    return finalizeAgentPaths(
      descriptor,
      {
        parentDir,
        configPath: copilot.resolveCopilotHooksPath({ homeDir, env }),
        settingsPath: copilot.resolveCopilotSettingsPath({ homeDir, env }),
      },
      options
    );
  }

  if (descriptor.agentId === "openclaw") {
    const { stateDir, configPath } = resolveOpenClawPaths({ homeDir, env });
    return finalizeAgentPaths(
      descriptor,
      {
        parentDir: stateDir,
        stateDir,
        configPath,
      },
      options
    );
  }

  if (descriptor.agentId === "hermes") {
    const hermesHome = hermes.resolveHermesHome({ homeDir, env, platform });
    return finalizeAgentPaths(
      descriptor,
      {
        parentDir: hermesHome,
        hermesHome,
        configPath: path.join(hermesHome, "plugins", hermes.PLUGIN_ID),
        configFilePath: path.join(hermesHome, "config.yaml"),
        commandPaths: hermesCommandPaths(hermesHome, platform, env),
      },
      options
    );
  }

  if (descriptor.agentId === "deepseek-harness") {
    const dshHome =
      typeof env.DSH_HOME === "string" && env.DSH_HOME.trim()
        ? path.resolve(env.DSH_HOME.trim())
        : path.join(homeDir, ".dsh");
    return finalizeAgentPaths(
      descriptor,
      {
        parentDir: dshHome,
        configPath: dsh.resolveDshProfileDir(dshHome),
        commandPaths: dsh.dshCommandPathsSync({ fs: options.fs, env, platform }),
      },
      options
    );
  }

  if (descriptor.agentId === "grok-build") {
    // Dynamic GROK_HOME path + structured ownership both come from the shared
    // inspector so Doctor, the installation detector, and the installer agree.
    const inspected = grok.inspectGrokHookFile({ fs: options.fs, env, homeDir });
    return finalizeAgentPaths(
      descriptor,
      {
        parentDir: inspected.grokHome,
        configPath: inspected.configPath,
      },
      options
    );
  }

  if (descriptor.agentId === "reasonix") {
    const configTargets = reasonix.resolveReasonixConfigTargets({
      env,
      platform,
      userHomeDir: homeDir,
    });
    const primary = configTargets[0];
    return finalizeAgentPaths(
      descriptor,
      {
        parentDir: primary ? primary.parentDir : "",
        configPath: primary ? primary.configPath : "",
        configTargets,
      },
      options
    );
  }

  const parentDir = rebaseHomePath(descriptor.parentDir, homeDir);
  const configPath = rebaseHomePath(descriptor.configPath, homeDir);
  const paths = { parentDir, configPath };
  if (descriptor.settingsPath)
    paths.settingsPath = rebaseHomePath(descriptor.settingsPath, homeDir);
  if (descriptor.configFilePath)
    paths.configFilePath = rebaseHomePath(descriptor.configFilePath, homeDir);
  if (Array.isArray(descriptor.configTargets)) {
    paths.configTargets = descriptor.configTargets.map((target) => ({
      ...target,
      parentDir: rebaseHomePath(target.parentDir, homeDir),
      configPath: rebaseHomePath(target.configPath, homeDir),
    }));
  }
  return finalizeAgentPaths(descriptor, paths, options);
}

function customDiscoveryPathsForAgent(options, agentId) {
  const fromOption = options.customDiscoveryPaths && options.customDiscoveryPaths[agentId];
  const agents = options.snapshot && options.snapshot.agents;
  const fromPrefs =
    agentId === "custom"
      ? options.snapshot && options.snapshot.customToolDiscoveryPaths
      : agents && agents[agentId] && agents[agentId].customDiscoveryPaths;
  const legacyCustom =
    agentId === "custom" && agents && agents.custom && agents.custom.customDiscoveryPaths;
  return normalizePathList([
    ...normalizePathList(fromOption),
    ...normalizePathList(fromPrefs),
    ...normalizePathList(legacyCustom),
  ]);
}

function installationResult(detectedInstalled, confidence, reason, detail) {
  return { detectedInstalled, confidence, reason, detail };
}

function notFound(detail = "No local installation signal found") {
  return installationResult(false, LOW_CONFIDENCE, "not-found", detail);
}

function insufficient(
  detail = "Local files exist, but no accepted product installation signal was found"
) {
  return installationResult(null, LOW_CONFIDENCE, "insufficient-evidence", detail);
}

function hasClawdMarkerText(text, marker) {
  if (typeof text !== "string" || typeof marker !== "string" || !marker) return false;
  if (commandMatchesMarker(text, marker)) return true;

  let parsed;
  try {
    parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return false;
  }

  const containsCommandMarker = (value) => {
    if (!value || typeof value !== "object") return false;
    if (Array.isArray(value)) return value.some((entry) => containsCommandMarker(entry));
    for (const [key, entry] of Object.entries(value)) {
      if (key === "command" && commandMatchesMarker(entry, marker)) return true;
      if (containsCommandMarker(entry)) return true;
    }
    return false;
  };
  return containsCommandMarker(parsed);
}

function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseExactJsonObject(fsImpl, configPath) {
  const pathInfo = lstatPath(fsImpl, configPath);
  if (pathInfo.kind !== "file") return { pathInfo, raw: null, parsed: null, status: pathInfo.kind };
  if (pathInfo.size === 0) return { pathInfo, raw: "", parsed: null, status: "empty" };
  const raw = readText(fsImpl, configPath);
  if (raw === null) return { pathInfo, raw: null, parsed: null, status: "unreadable" };
  try {
    const parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    if (!isObject(parsed)) return { pathInfo, raw, parsed: null, status: "invalid-shape" };
    return { pathInfo, raw, parsed, status: "parsed" };
  } catch {
    return { pathInfo, raw, parsed: null, status: "parse-failed" };
  }
}

function hookTreeHasForeignEntry(value, isOwnedHook) {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value))
    return value.some((entry) => hookTreeHasForeignEntry(entry, isOwnedHook));
  const owned = isOwnedHook(value);
  if (
    !owned &&
    (typeof value.command === "string" ||
      typeof value.url === "string" ||
      typeof value.type === "string")
  ) {
    return true;
  }
  // Ownership subtracts this hook leaf, not the whole object. Keep traversing
  // in case a malformed/shared wrapper also carries a foreign nested hook.
  return Object.values(value).some((entry) => hookTreeHasForeignEntry(entry, isOwnedHook));
}

function isOwnedZcodeHook(entry) {
  if (zcode.isClawdZcodeHook(entry)) return true;
  if (zcode.isClaudeHookCommand(entry && entry.command)) return true;
  // ZCode can import Claude process hooks with the marker in args rather than
  // command. Those are still Clawd residue and must not become product proof.
  try {
    return hasClawdMarkerText(JSON.stringify(entry), zcode.CLAUDE_MARKER);
  } catch {
    return false;
  }
}

function isOwnedQoderHook(entry, marker) {
  return !!(entry && commandMatchesMarker(entry.command, marker));
}

function isOwnedCodeBuddyHook(entry, marker) {
  if (entry && commandMatchesMarker(entry.command, marker)) return true;
  return !!(entry && codebuddy.isManagedPermissionHook(entry));
}

function hookConfigHasProductContent(agentId, parsed, marker) {
  if (Object.keys(parsed).some((key) => key !== "hooks")) return true;
  if (!isObject(parsed.hooks)) return false;

  if (agentId === "zcode") {
    if (Object.keys(parsed.hooks).some((key) => key !== "enabled" && key !== "events")) return true;
    return hookTreeHasForeignEntry(parsed.hooks.events, isOwnedZcodeHook);
  }
  if (agentId === "qoder") {
    return hookTreeHasForeignEntry(parsed.hooks, (entry) => isOwnedQoderHook(entry, marker));
  }
  return hookTreeHasForeignEntry(parsed.hooks, (entry) => isOwnedCodeBuddyHook(entry, marker));
}

function detectOwnedHookConfigInstallation(descriptor, paths, options) {
  const fsImpl = options.fs;
  const parentInfo = lstatPath(fsImpl, paths.parentDir);
  if (parentInfo.kind === "missing") return notFound();
  if (parentInfo.kind !== "dir") {
    return insufficient(`${paths.parentDir} exists but is not a regular directory`);
  }

  const classified = parseExactJsonObject(fsImpl, paths.configPath);
  if (
    classified.status === "parsed" &&
    hookConfigHasProductContent(descriptor.agentId, classified.parsed, descriptor.marker)
  ) {
    return installationResult(
      true,
      "high",
      "config-file",
      `${paths.configPath} contains product configuration`
    );
  }

  // Second evidence path (#1203 follow-up to the #958 review): auth stores and
  // runtime data that only the product itself creates. An empty or Clawd-only
  // settings file no longer hides a genuinely used product, while a folder
  // that only appeared because some tool created it empty stays insufficient.
  for (const [artifact, expectedKind] of Object.entries(
    HOOK_CONFIG_AGENT_PRODUCT_ARTIFACTS[descriptor.agentId] || {}
  )) {
    const artifactPath = path.join(paths.parentDir, artifact);
    const artifactInfo = lstatPath(fsImpl, artifactPath);
    if (
      artifactInfo.kind === "symlink" ||
      artifactInfo.kind === expectedKind ||
      (expectedKind === null && (artifactInfo.kind === "dir" || artifactInfo.kind === "file"))
    ) {
      return installationResult(
        true,
        "high",
        "product-artifact",
        `${artifactPath} is product-owned ${descriptor.agentName} data`
      );
    }
  }
  return insufficient(
    `${paths.parentDir} exists without accepted ${descriptor.agentName} product evidence`
  );
}

function openClawConfigHasProductContent(parsed) {
  if (Object.keys(parsed).some((key) => key !== "plugins")) return true;
  if (!isObject(parsed.plugins)) return false;
  if (Object.keys(parsed.plugins).some((key) => key !== "entries" && key !== "load")) return true;

  const entries = parsed.plugins.entries;
  if (isObject(entries) && Object.keys(entries).some((key) => key !== openclaw.PLUGIN_ID))
    return true;

  const load = parsed.plugins.load;
  if (isObject(load) && Object.keys(load).some((key) => key !== "paths")) return true;
  if (isObject(load) && Array.isArray(load.paths)) {
    const pluginDir = openclaw.resolvePluginDir();
    if (load.paths.some((entry) => !openclaw.isManagedPluginPath(entry, pluginDir))) return true;
  }
  return false;
}

function detectOpenClawInstallation(paths, options) {
  const fsImpl = options.fs;
  const env = options.env || {};
  const hasExplicitConfig =
    typeof env.OPENCLAW_CONFIG_PATH === "string" && !!env.OPENCLAW_CONFIG_PATH.trim();
  const stateInfo = lstatPath(fsImpl, paths.stateDir);

  // A default config below a symlinked state root is not exact local evidence.
  // An explicit config is terminal and is classified independently.
  if (!hasExplicitConfig && stateInfo.kind === "symlink") {
    return insufficient(
      `${paths.stateDir} is a symbolic link and was not followed for product detection`
    );
  }

  const classified = parseExactJsonObject(fsImpl, paths.configPath);
  if (classified.status === "parsed" && openClawConfigHasProductContent(classified.parsed)) {
    return installationResult(
      true,
      "high",
      "config-file",
      `${paths.configPath} contains OpenClaw configuration`
    );
  }

  if (classified.status === "missing" && stateInfo.kind === "missing") return notFound();
  return insufficient(
    `${paths.stateDir} or ${paths.configPath} exists without accepted OpenClaw product evidence`
  );
}

function detectGeminiInstallation(_descriptor, paths, options) {
  const fsImpl = options.fs;
  const parentInfo = lstatPath(fsImpl, paths.parentDir);
  if (parentInfo.kind === "missing") return notFound();
  if (parentInfo.kind !== "dir") {
    return insufficient(`${paths.parentDir} exists but is not a regular directory`);
  }

  for (const artifact of GEMINI_PRODUCT_ARTIFACT_FILES) {
    const artifactPath = path.join(paths.parentDir, artifact);
    const artifactInfo = lstatPath(fsImpl, artifactPath);
    if (artifactInfo.kind === "file" && artifactInfo.size > 0) {
      return installationResult(
        true,
        "high",
        "product-artifact",
        `${artifactPath} is a non-empty Gemini CLI product artifact`
      );
    }
  }
  return insufficient(`${paths.parentDir} exists without an accepted Gemini CLI product artifact`);
}

function detectHermesInstallation(paths, options) {
  const fsImpl = options.fs;
  if (fileExists(fsImpl, paths.configFilePath)) {
    return installationResult(true, "high", "config-file", `${paths.configFilePath} exists`);
  }
  if ((paths.commandPaths || []).some((candidate) => fileExists(fsImpl, candidate))) {
    return installationResult(true, "high", "cli-path", "Hermes CLI runtime was found");
  }
  if (dirExists(fsImpl, paths.hermesHome)) {
    return installationResult(true, "low", "parent-dir", `${paths.hermesHome} exists`);
  }
  return notFound();
}

function dshDesktopDiscoveryForAgent(options = {}) {
  // Static on purpose: detectors must never spawn PowerShell. Windows reads the
  // registry cache that the startup / Doctor preheat fills.
  return dsh.discoverDshDesktopSync({
    fs: options.fs || fs,
    platform: options.platform,
    env: options.env,
    homeDir: options.homeDir,
    desktopDiscovery: options.dshDesktopDiscovery,
    windowsRegistrySnapshot: options.windowsRegistrySnapshot,
  });
}

function detectInstallation(descriptor, paths, options) {
  const fsImpl = options.fs;
  const custom = detectCustomDiscoveryPath(paths.customDiscoveryPaths, options);
  if (custom) return custom;
  switch (descriptor.agentId) {
    case "gemini-cli":
      return detectGeminiInstallation(descriptor, paths, options);
    case "antigravity-cli":
      if (dirExists(fsImpl, paths.parentDir))
        return installationResult(true, "medium", "parent-dir", `${paths.parentDir} exists`);
      return notFound();
    case "kimi-cli": {
      // #563: two valid generations — ~/.kimi-code (Kimi Code) and ~/.kimi
      // (legacy CLI). Either directory counts as installed; report which one
      // matched so doctor/UI can tell the generations apart.
      for (const target of paths.configTargets || []) {
        if (dirExists(fsImpl, target.parentDir)) {
          return installationResult(true, "high", "parent-dir", `${target.parentDir} exists`);
        }
      }
      if (dirExists(fsImpl, paths.parentDir))
        return installationResult(true, "high", "parent-dir", `${paths.parentDir} exists`);
      return notFound();
    }
    case "workbuddy":
      for (const target of paths.configTargets || []) {
        const isLegacy = target.label === "legacy";
        if (
          (!isLegacy && dirExists(fsImpl, target.parentDir)) ||
          (isLegacy && fileExists(fsImpl, target.configPath))
        ) {
          return installationResult(true, "high", "parent-dir", `${target.parentDir} exists`);
        }
      }
      if (dirExists(fsImpl, paths.parentDir))
        return installationResult(true, "high", "parent-dir", `${paths.parentDir} exists`);
      return notFound();
    case "grok-build":
      if (dirExists(fsImpl, paths.parentDir))
        return installationResult(true, "high", "parent-dir", `${paths.parentDir} exists`);
      return notFound();
    case "copilot-cli":
    case "cursor-agent":
    case "qwen-code":
    case "codewhale":
    case "opencode":
    case "mimocode":
    case "qoderwork":
    case "traecode":
    case "qwenwork":
    case "minimax":
      if (dirExists(fsImpl, paths.parentDir))
        return installationResult(true, "high", "parent-dir", `${paths.parentDir} exists`);
      return notFound();
    case "zcode":
    case "codebuddy":
      return detectOwnedHookConfigInstallation(descriptor, paths, options);
    case "qoder": {
      const results = paths.configTargets.map((target) =>
        detectOwnedHookConfigInstallation(descriptor, target, options)
      );
      return (
        results.find((result) => result.detectedInstalled === true) ||
        results.find((result) => result.detectedInstalled === null) ||
        results[0]
      );
    }
    case "reasonix":
      for (const target of paths.configTargets || []) {
        if (dirExists(fsImpl, target.parentDir)) {
          return installationResult(true, "medium", "parent-dir", `${target.parentDir} exists`);
        }
      }
      return notFound();
    case "kiro-desktop": {
      const homeDir = options.homeDir || os.homedir();
      if ((options.platform || process.platform) === "darwin") {
        const applications = [
          "/Applications/Kiro.app",
          path.join(homeDir, "Applications", "Kiro.app"),
        ];
        const application = applications.find((filename) => dirExists(fsImpl, filename));
        if (application)
          return installationResult(true, "high", "desktop-app", `${application} exists`);
      }
      const sessionsDir = path.join(homeDir, ".kiro", "sessions");
      if (dirExists(fsImpl, sessionsDir))
        return installationResult(true, "medium", "sessions-dir", `${sessionsDir} exists`);
      return notFound();
    }
    case "kiro-cli":
      if (dirExists(fsImpl, paths.parentDir))
        return installationResult(true, "high", "parent-dir", `${paths.parentDir} exists`);
      if (dirExists(fsImpl, paths.configPath))
        return installationResult(true, "medium", "config-dir", `${paths.configPath} exists`);
      return notFound();
    case "pi":
    case "omp":
      if (dirExists(fsImpl, paths.parentDir))
        return installationResult(true, "high", "parent-dir", `${paths.parentDir} exists`);
      return notFound();
    case "openclaw":
      return detectOpenClawInstallation(paths, options);
    case "hermes":
      return detectHermesInstallation(paths, options);
    case "deepseek-harness":
      for (const commandPath of paths.commandPaths || []) {
        if (fileExists(fsImpl, commandPath)) {
          return installationResult(true, "high", "command-path", `${commandPath} exists`);
        }
      }
      // A desktop-only user has no ~/.dsh and no global CLI; the app bundle is
      // the only signal. Static discovery reads the cache on Windows.
      if (dshDesktopDiscoveryForAgent(options).status === "found") {
        return installationResult(
          true,
          "high",
          "desktop-app",
          "DeepSeek Harness desktop app found"
        );
      }
      if (dirExists(fsImpl, paths.parentDir)) {
        const home = paths.parentDir;
        const isDshHome = ["profiles", "sessions", "storages"].some((name) =>
          dirExists(fsImpl, path.join(home, name))
        );
        if (isDshHome) return installationResult(true, "high", "parent-dir", `${home} exists`);
      }
      return notFound();
    default:
      if (dirExists(fsImpl, paths.parentDir))
        return installationResult(true, "medium", "parent-dir", `${paths.parentDir} exists`);
      return notFound();
  }
}

function detectCustomDiscoveryPath(paths, options) {
  const fsImpl = options.fs;
  for (const candidate of normalizePathList(paths)) {
    const kind = statPath(fsImpl, candidate);
    if (!kind) continue;
    return installationResult(
      true,
      "medium",
      "custom-path",
      `User-provided path exists: ${candidate} (${kind})`
    );
  }
  return null;
}

function detectCustomTools(options = {}) {
  const fsImpl = options.fs || fs;
  const paths = customDiscoveryPathsForAgent({ ...options, fs: fsImpl }, "custom");
  const addedIds = new Set(
    ((options.snapshot && options.snapshot.customApplications) || []).map(
      (entry) => entry && entry.id
    )
  );
  return paths.map((candidate) => {
    const kind = statPath(fsImpl, candidate);
    const application = kind
      ? identifyCustomApplication(candidate, { ...options, fs: fsImpl })
      : null;
    return {
      path: candidate,
      detectedInstalled: !!kind,
      confidence: application ? "high" : kind ? "low" : LOW_CONFIDENCE,
      reason: application ? "application-recognized" : kind ? "no-application" : "not-found",
      detail: application
        ? `Recognized ${application.name}`
        : kind
          ? "No launchable application was recognized"
          : "Path was not found",
      kind: kind || null,
      application: application ? { ...application, added: addedIds.has(application.id) } : null,
    };
  });
}

function detectCustomAgents(options = {}) {
  const fsImpl = options.fs || fs;
  const platform = options.platform || process.platform;
  const applications = Array.isArray(options.snapshot && options.snapshot.customApplications)
    ? options.snapshot.customApplications
    : [];
  return applications
    .map((application) => {
      const agentId = application && typeof application.id === "string" ? application.id : "";
      const executablePath =
        application && typeof application.executablePath === "string"
          ? application.executablePath
          : "";
      const kind = executablePath ? statPath(fsImpl, executablePath) : null;
      let launchable = false;
      if (kind === "file") {
        try {
          launchable = isLaunchable(
            executablePath,
            fsImpl.statSync(executablePath),
            platform,
            path,
            fsImpl
          );
        } catch {}
      }
      const reason = launchable
        ? "registered-executable"
        : kind === "file"
          ? "not-executable"
          : kind
            ? "not-file"
            : "not-found";
      const detail = launchable
        ? `Registered executable exists: ${executablePath} (${kind})`
        : reason === "not-executable"
          ? `Registered executable is not launchable: ${executablePath}`
          : reason === "not-file"
            ? `Registered executable path is not a regular file: ${executablePath} (${kind})`
            : `Registered executable was not found: ${executablePath}`;
      return {
        agentId,
        executablePath,
        detectedInstalled: launchable,
        confidence: launchable ? "high" : LOW_CONFIDENCE,
        reason,
        detail,
      };
    })
    .filter((entry) => entry.agentId && entry.executablePath);
}

function markerInDirectoryFiles(fsImpl, dirPath, marker, options = {}) {
  if (!dirExists(fsImpl, dirPath)) return false;
  const maxFiles = Number.isFinite(options.maxFiles) ? options.maxFiles : 100;
  let checked = 0;
  for (const entry of listDir(fsImpl, dirPath)) {
    if (!entry || !entry.isFile || !entry.isFile()) continue;
    if (checked >= maxFiles) break;
    checked++;
    const text = readText(fsImpl, path.join(dirPath, entry.name));
    if (hasClawdMarkerText(text, marker)) return true;
  }
  return false;
}

function detectClawdIntegration(descriptor, paths, options) {
  const fsImpl = options.fs;
  if (descriptor.agentId === "deepseek-harness") {
    const base = {
      fs: fsImpl,
      dshHome: paths.parentDir,
      managedRoot: options.dshManagedRoot,
      homeDir: options.homeDir,
      env: options.env,
      platform: options.platform,
    };
    const webHealth = dsh.inspectDeepSeekHarnessDiskSync({
      ...base,
      profile: "web",
      dshInstallRoot: options.dshInstallRoot,
    });
    const desktopDiscovery = dshDesktopDiscoveryForAgent(options);
    const desktopHealth = dsh.inspectDeepSeekHarnessDiskSync({
      ...base,
      profile: "desktop",
      dshInstallRoot: null,
      hostVersion: desktopDiscovery.status === "found" ? desktopDiscovery.staticVersion : null,
    });
    const webHealthy = webHealth.status === "healthy";
    const desktopHealthy = desktopHealth.status === "healthy";
    // desktopProfileDir is always present; desktopPluginDir only once verified.
    const desktopPaths = {
      ...(desktopHealth.profileDir ? { desktopProfileDir: desktopHealth.profileDir } : {}),
      ...(desktopHealthy && desktopHealth.resolved
        ? { desktopPluginDir: desktopHealth.resolved.packageDir }
        : {}),
    };
    if (webHealthy || desktopHealthy) {
      const pluginHealth = webHealthy ? webHealth : desktopHealth;
      return {
        detected: true,
        reason: "managed-plugin",
        detail: `${pluginHealth.profileDir} contains the verified Clawd bridge`,
        paths: {
          profileDir: webHealth.profileDir,
          pluginDir: pluginHealth.resolved && pluginHealth.resolved.packageDir,
          ...desktopPaths,
        },
      };
    }
    // Neither side is healthy: report web's status, unless web has no Clawd
    // state at all while desktop still does (then desktop's status says more).
    const webHasState = webHealth.status !== "absent" && webHealth.status !== "profile-missing";
    const desktopHasState =
      desktopHealth.status !== "absent" && desktopHealth.status !== "profile-missing";
    const chosen = !webHasState && desktopHasState ? desktopHealth : webHealth;
    return {
      detected: false,
      reason: chosen.status,
      detail: `DeepSeek Harness bridge is ${chosen.status}`,
      paths: { profileDir: webHealth.profileDir, ...desktopPaths },
    };
  }
  if (descriptor.agentId === "pi" || descriptor.agentId === "omp") {
    const label = descriptor.agentId === "omp" ? "OMP" : "Pi";
    const markerPath = path.join(paths.configPath, descriptor.markerFile || ".clawd-managed.json");
    return fileExists(fsImpl, markerPath)
      ? {
          detected: true,
          reason: "marker-file",
          detail: `${markerPath} exists`,
          paths: { markerPath },
        }
      : {
          detected: false,
          reason: "not-found",
          detail: `No Clawd-managed ${label} extension marker found`,
        };
  }
  if (descriptor.agentId === "hermes") {
    const files = Array.isArray(descriptor.managedFiles) ? descriptor.managedFiles : [];
    const found = files.some((file) => fileExists(fsImpl, path.join(paths.configPath, file)));
    return found
      ? {
          detected: true,
          reason: "managed-files",
          detail: `${paths.configPath} contains Clawd plugin files`,
          paths: { pluginDir: paths.configPath },
        }
      : {
          detected: false,
          reason: "not-found",
          detail: "No Clawd-managed Hermes plugin files found",
        };
  }
  if (descriptor.configMode === "grok-hooks") {
    const inspected = grok.inspectGrokHookFile({
      fs: fsImpl,
      env: options.env,
      homeDir: options.homeDir,
      grokHome: paths.parentDir,
      configPath: paths.configPath,
    });
    if (inspected.health === "healthy") {
      return {
        detected: true,
        reason: "structured-marker",
        detail: `${inspected.configPath} contains the verified Clawd handler marker`,
        paths: { configPath: inspected.configPath },
        stalePreview: inspected.stalePreview,
        warnings: inspected.warnings,
      };
    }
    return {
      detected: false,
      reason: inspected.health,
      detail: inspected.detail || `Grok Build hook file is ${inspected.health}`,
      paths: { configPath: inspected.configPath },
      stalePreview: inspected.stalePreview,
      warnings: inspected.warnings,
    };
  }
  if (descriptor.configMode === "dir") {
    return markerInDirectoryFiles(fsImpl, paths.configPath, descriptor.marker)
      ? {
          detected: true,
          reason: "marker-found",
          detail: `${paths.configPath} contains ${descriptor.marker}`,
          paths: { configPath: paths.configPath },
        }
      : { detected: false, reason: "not-found", detail: `No ${descriptor.marker} marker found` };
  }
  // Multi-generation agents (#563: kimi legacy + kimi-code) may carry the
  // marker in any generation's config; report the first hit.
  if (Array.isArray(paths.configTargets)) {
    for (const target of paths.configTargets) {
      const targetText = readText(fsImpl, target.configPath);
      if (hasClawdMarkerText(targetText, descriptor.marker)) {
        return {
          detected: true,
          reason: "marker-found",
          detail: `${target.configPath} contains ${descriptor.marker}`,
          paths: { configPath: target.configPath },
        };
      }
    }
  }
  const text = readText(fsImpl, paths.configPath);
  if (hasClawdMarkerText(text, descriptor.marker)) {
    return {
      detected: true,
      reason: "marker-found",
      detail: `${paths.configPath} contains ${descriptor.marker}`,
      paths: { configPath: paths.configPath },
    };
  }
  return {
    detected: false,
    reason: "not-found",
    detail: `No ${descriptor.marker || "Clawd"} marker found`,
  };
}

function detectAgentInstallation(descriptor, options = {}) {
  const fsImpl = options.fs || fs;
  const normalizedOptions = {
    ...options,
    fs: fsImpl,
    env: options.env || process.env,
    platform: options.platform || process.platform,
    homeDir: options.homeDir || os.homedir(),
  };
  const paths = resolveAgentPaths(descriptor, normalizedOptions);
  const installation = detectInstallation(descriptor, paths, normalizedOptions);
  return {
    agentId: descriptor.agentId,
    agentName: descriptor.agentName,
    detectedInstalled: installation.detectedInstalled,
    confidence: installation.confidence,
    reason: installation.reason,
    detail: installation.detail,
    paths,
    clawdIntegration: detectClawdIntegration(descriptor, paths, normalizedOptions),
  };
}

// ── Detection cache ─────────────────────────────────────────────────
// WSL detection is expensive (spawn per agent × distro). Cache permanently
// in the module; invalidate on explicit refresh or after Pair.
// Non-Windows platforms never need WSL detection — mark detected immediately
// so the UI never sees wslPending and never auto-triggers a scan.

let _cachedWslAgents = [];
let _cachedWslDistros = [];
let _cachedDetected = process.platform !== "win32";
let _wslRefreshGeneration = 0;
let _wslRefreshCommitted = 0;

function detectAgentInstallations(options = {}) {
  const descriptors = Array.isArray(options.descriptors)
    ? options.descriptors
    : getAgentDescriptors();
  const skippedAgentIds = [];
  const agents = [];
  const skipDefaultIntegrations = options.skipDefaultIntegrations !== false;
  for (const descriptor of descriptors) {
    if (!descriptor || typeof descriptor.agentId !== "string") continue;
    if (
      skipDefaultIntegrations &&
      DEFAULT_AUTO_SYNC_CREATED_PARENT_DIR_AGENT_IDS.has(descriptor.agentId)
    ) {
      skippedAgentIds.push(descriptor.agentId);
      continue;
    }
    agents.push(detectAgentInstallation(descriptor, options));
  }

  // WSL: return cached results (populated by the Agents-tab scan). Before the
  // first scan this is empty with wslPending set so the UI shows a spinner
  // and triggers the scan.
  return {
    checkedAt: checkedAtValue(options.now),
    agents,
    customAgents: detectCustomAgents(options),
    customTools: detectCustomTools(options),
    skippedAgentIds,
    wslAgents: _cachedWslAgents,
    wslDistros: _cachedWslDistros,
    wslPending: !_cachedDetected,
    // Lets the UI always offer a manual Scan on Windows, even after a failed
    // startup scan left the cache empty (no rows, no pending flag).
    wslSupported: process.platform === "win32",
  };
}

// Async WSL scan — runs on the first Settings→Agents visit and on explicit
// user action (Scan button, after Pair/Unpair). Deliberately NOT run at app
// startup: probing a distro boots its VM, and launch must not wake every
// stopped distro. Populates module-level cache so subsequent reads are instant.
//
// Uses a committed-generation counter: successful results are only
// overwritten by a newer scan that actually completes. If a newer scan
// fails (timeout, broken wsl.exe), the previous results survive.
// Also batches dir-exists checks into one wsl.exe spawn per distro
// instead of one per (distro × agent).
const HERMES_WSL_HOME_SENTINEL = "CLAWD_HERMES_HOME_V1=";

function parseHermesWslHome(stdout) {
  const lines = (typeof stdout === "string" ? stdout : "")
    .split(/\r?\n/)
    .filter((line) => line.startsWith(HERMES_WSL_HOME_SENTINEL));
  if (lines.length !== 1) return null;
  const value = lines[0].slice(HERMES_WSL_HOME_SENTINEL.length);
  if (
    !value.startsWith("/") ||
    value.includes("\0") ||
    value.includes("\r") ||
    value.includes("\n") ||
    value.includes("\\")
  ) {
    return null;
  }
  if (path.posix.normalize(value) !== value) return null;
  return value;
}

const WSL_HOME_SENTINEL = "CLAWD_WSL_HOME_V1=";
const WSL_DISTRO_SCAN_CONCURRENCY = 4;

function parseWslHomeSentinel(stdout) {
  if (typeof stdout !== "string" || !stdout) return null;
  let found = null;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith(WSL_HOME_SENTINEL)) continue;
    if (found !== null) return null; // duplicate sentinel is ambiguous
    found = line.slice(WSL_HOME_SENTINEL.length).trim();
  }
  if (
    !found ||
    !found.startsWith("/") ||
    found.includes("\0") ||
    found.includes("\r") ||
    found.includes("\n")
  ) {
    return null;
  }
  return found;
}

function extractHomeRelativePosixSuffix(value, winHome) {
  if (typeof value !== "string" || !value) return null;
  const currentHome = path.resolve(winHome || os.homedir());
  const resolved = path.resolve(value);
  if (resolved === currentHome) return { kind: "home", rel: "" };
  if (resolved.startsWith(`${currentHome}${path.sep}`)) {
    const rel = path.relative(currentHome, resolved).split(path.sep).join("/");
    return { kind: "home", rel };
  }
  return { kind: "literal", value };
}

function buildWslDistroProbeScript(checks, supportsHermes) {
  const lines = [`CLAWD_HOME="\${HOME%/}"`, `printf '${WSL_HOME_SENTINEL}%s\\n' "$CLAWD_HOME"`];
  if (supportsHermes) {
    // Resolve HERMES_HOME inside a guarded interactive login bash subshell with
    // a 15-second timeout so user profiles run without letting profile noise or
    // failure abort the outer probe or corrupt markers.
    const innerCmd = `printf '${HERMES_WSL_HOME_SENTINEL}%s\\n' "\\\${HERMES_HOME:-\\\$HOME/.hermes}"`;
    lines.push(
      `CLAWD_HERMES_RAW=$( (command -v timeout >/dev/null 2>&1 && timeout 15 bash -l -i -c "${innerCmd}" || bash -l -i -c "${innerCmd}") 2>/dev/null | grep -m1 '^${HERMES_WSL_HOME_SENTINEL}' || true )`,
      `if [ -n "$CLAWD_HERMES_RAW" ]; then printf '%s\\n' "$CLAWD_HERMES_RAW"; CLAWD_HERMES_HOME="\${CLAWD_HERMES_RAW#${HERMES_WSL_HOME_SENTINEL}}"; else CLAWD_HERMES_HOME="\${CLAWD_HOME}/.hermes"; fi`
    );
  }
  for (let i = 0; i < checks.length; i++) {
    const check = checks[i];
    if (check.isHermes) {
      lines.push(`test -d "$CLAWD_HERMES_HOME" && echo "OK ${i}" || echo "NO ${i}"`);
    } else if (check.pathSpec.kind === "home") {
      const suffix = check.pathSpec.rel ? `/${check.pathSpec.rel}` : "";
      const escapedSuffix = suffix.replace(/'/g, "'\\''");
      lines.push(`test -d "\${CLAWD_HOME}"'${escapedSuffix}' && echo "OK ${i}" || echo "NO ${i}"`);
    } else {
      const escaped = check.pathSpec.value.replace(/'/g, "'\\''");
      lines.push(`test -d '${escaped}' && echo "OK ${i}" || echo "NO ${i}"`);
    }
  }
  for (let i = 0; i < checks.length; i++) {
    const check = checks[i];
    if (check.integrationEvidence !== "hermes-plugin-files") continue;
    lines.push(
      `CLAWD_HERMES_TRIM="\${CLAWD_HERMES_HOME%/}"; if { test -f "$CLAWD_HERMES_TRIM/plugins/clawd-on-desk/plugin.yaml" || ` +
        `test -f "$CLAWD_HERMES_TRIM/plugins/clawd-on-desk/__init__.py" || ` +
        `find "$CLAWD_HERMES_TRIM/profiles" -mindepth 4 -maxdepth 4 -type f ` +
        `\\( -path '*/plugins/clawd-on-desk/plugin.yaml' -o -path '*/plugins/clawd-on-desk/__init__.py' \\) ` +
        `-print -quit 2>/dev/null | grep -q .; }; then echo "INTFILE ${i} 1"; else echo "INTFILE ${i} 0"; fi`
    );
  }
  lines.push(
    `test -f "\${CLAWD_HOME}/.claude/hooks/clawd-hook.js" && echo "DEPFILE 1" || echo "DEPFILE 0"`,
    `grep -q clawd-hook.js "\${CLAWD_HOME}/.claude/settings.json" 2>/dev/null && echo "DEPREG 1" || echo "DEPREG 0"`
  );
  return lines.join("; ");
}

async function refreshWslDetection(options = {}) {
  if (process.platform !== "win32") {
    _cachedDetected = true;
    return detectAgentInstallations(options);
  }

  const generation = ++_wslRefreshGeneration;

  try {
    const { getWslDistributions, execInWsl, rebaseHomePathPosix } = require("./wsl-utils");
    const { getAgentInstallScriptName } = require("./wsl-deploy");
    const descriptors = Array.isArray(options.descriptors)
      ? options.descriptors
      : getAgentDescriptors();

    const homeDir = options.homeDir || os.homedir();
    const skipDefaultIntegrations = options.skipDefaultIntegrations !== false;
    const distros = await getWslDistributions({ excludeDistros: options.excludeDistros });
    // null = wsl.exe failed (as opposed to "no distros"). Throw so the catch
    // branch below keeps the previous cache instead of committing emptiness.
    if (distros === null) {
      throw new Error("WSL distro enumeration failed (wsl.exe error or timeout)");
    }

    // Preserve a distro's previous entries when this scan cannot produce
    // trustworthy results for it — a stopped distro or a mid-batch timeout
    // must not demote previously detected agents to "not found".
    const previousEntriesForDistro = (distroName) =>
      _cachedWslAgents.filter((e) => e && e.distro === distroName);

    // Precompute descriptor checks once in Node before spawning wsl.exe.
    const supportsHermes = descriptors.some(
      (descriptor) =>
        descriptor &&
        descriptor.agentId === "hermes" &&
        (!skipDefaultIntegrations ||
          !DEFAULT_AUTO_SYNC_CREATED_PARENT_DIR_AGENT_IDS.has("hermes")) &&
        getAgentInstallScriptName("hermes")
    );
    const checks = [];
    for (const descriptor of descriptors) {
      if (!descriptor || typeof descriptor.agentId !== "string") continue;
      if (
        skipDefaultIntegrations &&
        DEFAULT_AUTO_SYNC_CREATED_PARENT_DIR_AGENT_IDS.has(descriptor.agentId)
      )
        continue;
      if (!getAgentInstallScriptName(descriptor.agentId)) continue;
      const isHermes = descriptor.agentId === "hermes" && supportsHermes;
      const pathSpec = isHermes
        ? null
        : extractHomeRelativePosixSuffix(descriptor.parentDir, homeDir);
      if (!isHermes && !pathSpec) continue;
      checks.push({
        descriptor,
        isHermes,
        pathSpec,
        integrationEvidence: descriptor.agentId === "hermes" ? "hermes-plugin-files" : null,
      });
    }

    const probeScript =
      checks.length > 0 ? buildWslDistroProbeScript(checks, supportsHermes) : null;

    const probeDistro = async (distro) => {
      if (!probeScript) return [];

      let batchResult;
      try {
        batchResult = await execInWsl(
          distro.name,
          probeScript,
          { timeout: 30000 } // fixed 30s — test -d is sub-ms, only distro boot/hang justifies a timeout
        );
      } catch (err) {
        console.warn(
          "Clawd: WSL batch dir check failed in",
          distro.name,
          "—",
          err && err.message ? err.message : err
        );
        return previousEntriesForDistro(distro.name);
      }

      // A failed or timed-out batch has no trustworthy per-agent results;
      // keep whatever the previous scan knew about this distro.
      if (!batchResult || batchResult.error || batchResult.code !== 0) {
        console.warn(
          "Clawd: WSL batch dir check failed in",
          distro.name,
          "—",
          (batchResult &&
            (batchResult.error ? batchResult.error.message : `exit ${batchResult.code}`)) ||
            "no result"
        );
        return previousEntriesForDistro(distro.name);
      }

      const stdout = (batchResult && batchResult.stdout) || "";
      const wslHome = parseWslHomeSentinel(stdout);
      if (!wslHome) {
        console.warn("Clawd: WSL home sentinel was missing or invalid in", distro.name);
        return previousEntriesForDistro(distro.name);
      }

      const parsedHermesHome = supportsHermes ? parseHermesWslHome(stdout) : null;
      const hermesWslHome = supportsHermes
        ? {
            path: parsedHermesHome || `${wslHome.replace(/\/+$/, "")}/.hermes`,
            customHomeUnknown: !parsedHermesHome,
          }
        : null;

      // Parse every expected marker strictly. Truncated, duplicate, or
      // conflicting output is not a trustworthy negative result.
      const dirStates = new Map();
      const integrationStates = new Map();
      let hooksFilesPresent = null;
      let hooksRegistered = null;
      let markerError = false;
      for (const line of stdout.split("\n")) {
        const trimmed = line.trim();
        let match = trimmed.match(/^(OK|NO) (\d+)$/);
        if (match) {
          const index = parseInt(match[2], 10);
          const value = match[1] === "OK";
          if (dirStates.has(index)) markerError = true;
          else dirStates.set(index, value);
          continue;
        }
        match = trimmed.match(/^INTFILE (\d+) ([01])$/);
        if (match) {
          const index = parseInt(match[1], 10);
          const value = match[2] === "1";
          if (integrationStates.has(index)) markerError = true;
          else integrationStates.set(index, value);
          continue;
        }
        if (trimmed === "DEPFILE 1" || trimmed === "DEPFILE 0") {
          if (hooksFilesPresent !== null) markerError = true;
          else hooksFilesPresent = trimmed.endsWith("1");
        } else if (trimmed === "DEPREG 1" || trimmed === "DEPREG 0") {
          if (hooksRegistered !== null) markerError = true;
          else hooksRegistered = trimmed.endsWith("1");
        }
      }

      if (
        dirStates.size !== checks.length ||
        hooksFilesPresent === null ||
        hooksRegistered === null
      )
        markerError = true;
      for (let i = 0; i < checks.length; i++) {
        if (!dirStates.has(i)) markerError = true;
        if (checks[i].integrationEvidence && !integrationStates.has(i)) markerError = true;
      }
      if (markerError) {
        console.warn("Clawd: WSL batch marker output was incomplete or ambiguous in", distro.name);
        return previousEntriesForDistro(distro.name);
      }

      const entries = [];
      for (let i = 0; i < checks.length; i++) {
        const { descriptor, isHermes, integrationEvidence } = checks[i];
        const wslParentDir =
          isHermes && hermesWslHome
            ? hermesWslHome.path
            : rebaseHomePathPosix(descriptor.parentDir, wslHome, homeDir);
        const customHomeUnknown =
          isHermes && hermesWslHome ? hermesWslHome.customHomeUnknown : false;
        const hasParentDir = dirStates.get(i) === true;
        const entry = {
          agentId: descriptor.agentId,
          agentName: descriptor.agentName,
          distro: distro.name,
          detectedInstalled: hasParentDir,
          confidence: hasParentDir ? "high" : "low",
          reason: hasParentDir ? "parent-dir" : "not-found",
          detail: hasParentDir
            ? `${wslParentDir} exists in WSL ${distro.name}`
            : `${wslParentDir} not found in WSL ${distro.name}`,
          wslHome,
          wslParentDir,
          hooksDeployed: hooksFilesPresent && hooksRegistered,
          hooksFilesPresent,
        };
        if (integrationEvidence) {
          entry.integrationFilesPresent = integrationStates.get(i) === true;
          entry.hermesHomeResolutionUnknown = customHomeUnknown;
        }
        entries.push(entry);
      }
      return entries;
    };

    // Probe distinct distros concurrently with a bounded worker pool while
    // reassembling wslAgents in the original distros order.
    const distroResults = new Array(distros.length);
    let nextDistroIdx = 0;
    const runDistroWorker = async () => {
      while (nextDistroIdx < distros.length) {
        const idx = nextDistroIdx++;
        distroResults[idx] = await probeDistro(distros[idx]);
      }
    };
    const workerCount = Math.min(WSL_DISTRO_SCAN_CONCURRENCY, distros.length);
    await Promise.all(Array.from({ length: workerCount }, () => runDistroWorker()));
    const wslAgents = [];
    for (const entries of distroResults) {
      if (entries && entries.length) wslAgents.push(...entries);
    }

    // Only overwrite cache if no newer scan has already committed.
    // This preserves results from this scan even if a newer scan started
    // concurrently and subsequently failed (generation > committed).
    if (generation <= _wslRefreshCommitted) return detectAgentInstallations(options);

    _cachedWslAgents = wslAgents;
    _cachedWslDistros = distros;
    _cachedDetected = true;
    _wslRefreshCommitted = generation;
  } catch (err) {
    // If a newer scan already committed, don't touch the cache.
    if (generation <= _wslRefreshCommitted) return detectAgentInstallations(options);

    console.warn("Clawd: WSL detection scan failed:", err && err.message ? err.message : err);
    _cachedDetected = true;
    // A failed scan must NOT claim the committed slot: _wslRefreshCommitted
    // tracks the newest scan that committed DATA. If a failure bumped it, a
    // concurrent older scan that later succeeds would see itself as outdated
    // and discard valid results in favor of the stale/empty cache.

    const result = detectAgentInstallations(options);
    result.wslError = err && err.message ? err.message : String(err);
    return result;
  }

  return detectAgentInstallations(options);
}

module.exports = {
  detectAgentInstallation,
  detectAgentInstallations,
  refreshWslDetection,
  resolveAgentPaths,
};
