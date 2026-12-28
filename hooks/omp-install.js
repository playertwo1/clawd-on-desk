#!/usr/bin/env node
"use strict";

// Installs the Clawd <-> OMP (oh-my-pi) extension into
// ~/.omp/agent/extensions/clawd-on-desk/. Thin wrapper over the shared
// Pi-family installer (hooks/pi-family-install.js) that preserves OMP-specific
// profile resolution and community standalone bridge checks.

const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  EXTENSION_DIR_NAME,
  EXTENSION_FILE,
  FAMILY_CORE_FILE,
  MARKER_FILE,
  RUNTIME_FILE,
  SHARED_FILES,
  dirExists,
  fileExists,
  makePiFamilyInstaller,
  readJsonIfPresent,
  resolveSourcePath,
  writeTextAtomic,
} = require("./pi-family-install");

const CORE_FILE = "omp-extension-core.js";
// The community bridge (github.com/Crosery/clawd-on-desk-omp) installs as a
// single sibling file in the same extensions directory and reports the same
// lifecycle events through Clawd's custom-application channel. OMP would load
// both and POST twice per event, so its presence blocks this installer.
const STANDALONE_BRIDGE_FILE = "clawd-on-desk-omp.ts";
const OMP_CONFIG_DIR_NAME = ".omp";
const PROFILES_DIR_NAME = "profiles";
const AGENT_DIR_NAME = "agent";
const EXTENSIONS_DIR_NAME = "extensions";
const DEFAULT_PARENT_DIR = path.join(os.homedir(), OMP_CONFIG_DIR_NAME, AGENT_DIR_NAME);
const DEFAULT_EXTENSIONS_DIR = path.join(DEFAULT_PARENT_DIR, EXTENSIONS_DIR_NAME);
const DEFAULT_EXTENSION_DIR = path.join(DEFAULT_EXTENSIONS_DIR, EXTENSION_DIR_NAME);

// OMP resolves user extensions through the ACTIVE agent directory, not a fixed
// path: the config root is <home>/<PI_CONFIG_DIR or ".omp">, a named profile
// selected by the PRESENCE of OMP_PROFILE (falling back to PI_PROFILE only when
// it is undefined) lives under profiles/<name>, and PI_CODING_AGENT_DIR
// relocates the profile-less default. OMP treats "default" as the default
// profile sentinel. Mirroring those details here keeps install, uninstall, the
// installation detector and Doctor pointing at the directory OMP actually
// loads. A directory OMP never reads would otherwise report a successful
// install.
//
// A profile name is a validated slug. OMP's module-load resolver catches an
// invalid value and uses the default profile, so this non-CLI installer does the
// same rather than throwing before Settings can report a result.
const PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_NAME_PATTERN = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$/i;

function normalizeOmpProfileName(value) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name === "default") return null;
  if (name === "." || name === ".." || name.endsWith(".")) return null;
  if (!PROFILE_NAME_PATTERN.test(name)) return null;
  if (WINDOWS_RESERVED_NAME_PATTERN.test(name)) return null;
  return name;
}

function resolveOmpEnvironment(options = {}) {
  const env = options.env && typeof options.env === "object" ? options.env : process.env;
  const homeDir =
    typeof options.homeDir === "string" && options.homeDir ? options.homeDir : os.homedir();
  const configuredRoot = typeof env.PI_CONFIG_DIR === "string" ? env.PI_CONFIG_DIR : "";
  // OMP always joins the name under the home directory, even when the value
  // looks absolute, so an absolute-looking value must not escape it here.
  const root = path.join(homeDir, configuredRoot || OMP_CONFIG_DIR_NAME);
  const rawProfile = env.OMP_PROFILE !== undefined ? env.OMP_PROFILE : env.PI_PROFILE;
  const profile = normalizeOmpProfileName(rawProfile);
  return {
    env,
    homeDir,
    root,
    profile,
    configRoot: profile ? path.join(root, PROFILES_DIR_NAME, profile) : root,
  };
}

// The agent directory OMP would load extensions from for this environment.
function resolveOmpAgentDir(options = {}) {
  if (typeof options.parentDir === "string" && options.parentDir) return options.parentDir;
  const { env, root, configRoot, profile } = resolveOmpEnvironment(options);
  const defaultAgentDir = path.join(configRoot, AGENT_DIR_NAME);
  // An active profile owns its directory outright: OMP ignores
  // PI_CODING_AGENT_DIR while one is set.
  if (profile) return defaultAgentDir;
  let override = typeof env.PI_CODING_AGENT_DIR === "string" ? env.PI_CODING_AGENT_DIR : "";
  // setProfile("work") exports PI_PROFILE=work together with the derived
  // PI_CODING_AGENT_DIR. A child can explicitly select the default profile via
  // OMP_PROFILE=default/empty while inheriting both legacy values. OMP detects
  // that derived override and discards it; otherwise default mode would keep
  // loading the profile directory it explicitly bypassed.
  const legacyProfile = normalizeOmpProfileName(env.PI_PROFILE);
  const legacyProfileAgentDir = legacyProfile
    ? path.join(root, PROFILES_DIR_NAME, legacyProfile, AGENT_DIR_NAME)
    : null;
  if (legacyProfileAgentDir && override === legacyProfileAgentDir) override = "";
  return override ? path.resolve(override) : defaultAgentDir;
}

// Every OTHER loadable profile on this machine, i.e. the agent directories
// this installation does NOT manage. Clawd resolves exactly one, so a machine
// that runs OMP under a profile loads nothing from it; Doctor says so rather
// than reporting bare "verified".
function listOtherOmpProfileAgentDirs(options = {}) {
  const fsImpl = options.fs || fs;
  const { root } = resolveOmpEnvironment(options);
  const managed = path.resolve(resolveOmpAgentDir(options));
  const dirs = [];
  const defaultAgentDir = path.join(root, AGENT_DIR_NAME);
  if (path.resolve(defaultAgentDir) !== managed && dirExists(defaultAgentDir, fsImpl)) {
    dirs.push({ profile: "default", agentDir: defaultAgentDir });
  }
  const profilesDir = path.join(root, PROFILES_DIR_NAME);
  let entries;
  try {
    entries = fsImpl.readdirSync(profilesDir, { withFileTypes: true });
  } catch {
    // No profiles directory (the common case) or an fs double without
    // readdirSync: the default profile above may still need reporting.
    return dirs;
  }
  for (const entry of entries) {
    if (!entry || typeof entry.isDirectory !== "function" || !entry.isDirectory()) continue;
    const profile = normalizeOmpProfileName(entry.name);
    // normalizeOmpProfileName mirrors OMP's env parser, which trims names.
    // A filesystem entry such as "work " can therefore never be selected as
    // that directory: OMP resolves OMP_PROFILE="work " to profiles/work.
    if (!profile || profile !== entry.name) continue;
    const agentDir = path.join(profilesDir, entry.name, AGENT_DIR_NAME);
    if (path.resolve(agentDir) === managed) continue;
    if (!dirExists(agentDir, fsImpl)) continue;
    dirs.push({ profile, agentDir });
  }
  // readdir order is filesystem-defined; the Doctor detail renders this list,
  // so pin it to a stable order instead of whatever the directory happens to
  // return.
  return dirs.sort((a, b) => a.profile.localeCompare(b.profile));
}

function resolveExtensionsDir(options = {}) {
  if (options.extensionDir) return path.dirname(options.extensionDir);
  return path.join(resolveOmpAgentDir(options), EXTENSIONS_DIR_NAME);
}

// Path of the standalone bridge if the user already runs it, else null.
function findStandaloneBridge(options = {}) {
  const fsImpl = options.fs || fs;
  const candidate = path.join(resolveExtensionsDir(options), STANDALONE_BRIDGE_FILE);
  return fileExists(candidate, fsImpl) ? candidate : null;
}

function resolveExtensionDir(options = {}) {
  return options.extensionDir || path.join(resolveExtensionsDir(options), EXTENSION_DIR_NAME);
}

const installer = makePiFamilyInstaller({
  integrationId: "omp",
  displayName: "OMP",
  commandName: "omp",
  commandAvailableOption: "ompCommandAvailable",
  notFoundReason: "omp-not-found",
  extensionSourceFile: "omp-extension.ts",
  coreFile: CORE_FILE,
  resolveParentDir: resolveOmpAgentDir,
  resolveExtensionDir,
  beforeInstall({ options, fsImpl, extensionDir, markerPath, isManagedMarker }) {
    const standaloneBridge = findStandaloneBridge({ ...options, extensionDir });
    if (!standaloneBridge) return null;

    // Clawd may have installed first, with the bridge added afterwards. The
    // bridge owns the same lifecycle events, so leaving Clawd's copy in place
    // makes OMP load BOTH and report every event twice. Retire only the copy
    // this installer verifiably wrote; a foreign directory stays untouched.
    const oursHere =
      dirExists(extensionDir, fsImpl) && isManagedMarker(readJsonIfPresent(markerPath, fsImpl));
    let removedOwnCopy = false;
    if (oursHere) {
      fsImpl.rmSync(extensionDir, { recursive: true, force: true });
      removedOwnCopy = true;
    }
    if (!options.silent) {
      console.log(`Clawd: ${standaloneBridge} already bridges OMP - skipping`);
      if (removedOwnCopy) {
        console.log(
          `  Removed Clawd's own copy at ${extensionDir} so OMP does not report every event twice`
        );
      }
      console.log("  Remove it first if you want Clawd to manage the integration instead.");
    }
    return {
      installed: false,
      skipped: true,
      updated: false,
      reason: "standalone-bridge-present",
      extensionDir,
      standaloneBridge,
      removedOwnCopy,
    };
  },
});

module.exports = {
  CORE_FILE,
  STANDALONE_BRIDGE_FILE,
  findStandaloneBridge,
  resolveExtensionsDir,
  DEFAULT_EXTENSION_DIR,
  DEFAULT_EXTENSIONS_DIR,
  DEFAULT_PARENT_DIR,
  EXTENSION_DIR_NAME,
  EXTENSIONS_DIR_NAME,
  EXTENSION_FILE,
  FAMILY_CORE_FILE,
  MARKER_FILE,
  RUNTIME_FILE,
  SHARED_FILES,
  buildMarker: installer.buildMarker,
  hasOmpCommand: installer.hasCommand,
  hasOmpCommandAsync: installer.hasCommandAsync,
  isManagedMarker: installer.isManagedMarker,
  listOtherOmpProfileAgentDirs,
  registerOmpExtension: installer.registerExtension,
  registerOmpExtensionAsync: installer.registerExtensionAsync,
  resolveExtensionDir,
  resolveOmpAgentDir,
  resolveOmpEnvironment,
  resolveSourcePath,
  unregisterOmpExtension: installer.unregisterExtension,
  writeTextAtomic,
};

if (require.main === module) {
  try {
    if (process.argv.includes("--uninstall")) {
      installer.unregisterExtension({});
    } else {
      installer.registerExtension({});
    }
  } catch (err) {
    console.error(err && err.message ? err.message : err);
    process.exit(1);
  }
}
