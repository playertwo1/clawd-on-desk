"use strict";

// DeepSeek Harness command execution, PATH/desktop discovery, Windows registry cache, and target resolution.

const fs = require("fs");
const fsp = fs.promises;
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { resolveNodeBinAsync } = require("./server-config");
const {
  BRIDGE_PACKAGE_NAME,
  DEFAULT_OPERATION_TIMEOUT_MS,
  DESKTOP_PROFILE_NAME,
  DSH_DESKTOP_VERSION_TIMEOUT_MS,
  DSH_NPM_VERSION_TIMEOUT_MS,
  DSH_WINDOWS_POWERSHELL_TIMEOUT_MS,
  DSH_WRITE_TIMEOUT_MS,
  MAX_COMMAND_OUTPUT_BYTES,
  POSIX_DISCOVERABLE_COMMANDS,
  WEB_PROFILE_NAME,
  dependencySourcePath,
  dshCommandPathsSync,
  exists,
  extractDshBinCandidates,
  inspectResolvedPackage,
  inspectionLatchPath,
  isDirectory,
  isSupportedDshVersion,
  isValidManualGenerationReference,
  normalizeDshProfileName,
  packagePath,
  parseDshVersion,
  parseInspectionLatch,
  physicalFileSystem,
  readJson,
  resolveDshHome,
  resolveDshProfileDir,
  resolveManagedRoot,
} = require("./dsh-contracts");
const {
  classifyDeepSeekHarnessProfile,
  inspectDeepSeekHarnessDiskSync,
  listManagedProfileRemovalResidues,
  listManagedProfileRemovalResiduesSync,
  managedProfileRemovalResidueHealth,
  readManualGenerationReferenceSync,
  repairOperationEvidenceSync,
} = require("./dsh-state");

function normalizeCommandResult(result) {
  if (!result || typeof result !== "object") return { code: 1, stdout: "", stderr: "" };
  return {
    code: Number.isInteger(result.code)
      ? result.code
      : Number.isInteger(result.status)
        ? result.status
        : 1,
    stdout: typeof result.stdout === "string" ? result.stdout : String(result.stdout || ""),
    stderr: typeof result.stderr === "string" ? result.stderr : String(result.stderr || ""),
    signal: result.signal || null,
    timedOut: result.timedOut === true,
    outputLimited: result.outputLimited === true,
  };
}

function runCommand(command, args, options = {}) {
  if (typeof options.runCommand === "function") {
    return Promise.resolve(options.runCommand(command, args, options)).then(normalizeCommandResult);
  }
  return new Promise((resolve) => {
    let child;
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let settled = false;
    let timedOut = false;
    let outputLimited = false;
    const timeoutMs = Number.isFinite(options.timeoutMs)
      ? options.timeoutMs
      : DEFAULT_OPERATION_TIMEOUT_MS;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(normalizeCommandResult({ ...result, stdout, stderr, timedOut, outputLimited }));
    };
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env || process.env,
        windowsHide: true,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ code: 1, stdout: "", stderr: err && err.message ? err.message : String(err) });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {}
    }, timeoutMs);
    const collect = (kind) => (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_COMMAND_OUTPUT_BYTES) {
        outputLimited = true;
        try {
          child.kill();
        } catch {}
        return;
      }
      if (kind === "stdout") stdout += chunk.toString("utf8");
      else stderr += chunk.toString("utf8");
    };
    child.stdout.on("data", collect("stdout"));
    child.stderr.on("data", collect("stderr"));
    child.on("error", (err) =>
      finish({ code: 1, stderr: err && err.message ? err.message : String(err) })
    );
    child.on("close", (code, signal) =>
      finish({ code: Number.isInteger(code) ? code : 1, signal })
    );
  });
}

async function whereCommands(command, options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== "win32") return [command];
  const result = await runCommand("where.exe", [command], { ...options, timeoutMs: 5000 });
  if (result.code !== 0) return [];
  return [
    ...new Set(
      result.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    ),
  ];
}

async function whereCommand(command, options = {}) {
  return (await whereCommands(command, options))[0] || null;
}

function posixShellCandidates(options = {}) {
  const candidates = [];
  const add = (value) => {
    const candidate = typeof value === "string" ? value.trim() : "";
    if (!candidate || !path.posix.isAbsolute(candidate) || candidates.includes(candidate)) return;
    candidates.push(candidate);
  };
  add(options.shellPath);
  add(options.env && options.env.SHELL);
  add(process.env.SHELL);
  add("/bin/zsh");
  add("/bin/bash");
  add("/bin/sh");
  return candidates;
}

async function executablePathFromShellOutput(raw, options = {}) {
  const access = options.access || fsp.access.bind(fsp);
  const lines = String(raw || "").split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const candidate = lines[index].trim();
    if (!candidate || !path.posix.isAbsolute(candidate) || candidate.includes("\0")) continue;
    try {
      await access(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

async function resolvePosixExecutable(command, options = {}) {
  if (!POSIX_DISCOVERABLE_COMMANDS.has(command)) return null;
  for (const shell of posixShellCandidates(options)) {
    for (const shellMode of ["-lc", "-lic"]) {
      const located = await runCommand(shell, [shellMode, `command -v ${command}`], {
        ...options,
        timeoutMs: 5000,
      });
      if (located.code !== 0) continue;
      const resolved = await executablePathFromShellOutput(located.stdout, options);
      if (resolved) return resolved;
    }
  }
  return null;
}

function buildPosixCommandEnv(options = {}, commandInfo = null, executables = []) {
  const env = {
    ...(options.env || process.env),
    ...((commandInfo && commandInfo.env) || {}),
  };
  const currentEntries =
    typeof env.PATH === "string"
      ? env.PATH.split(path.delimiter)
          .map((entry) => entry.trim())
          .filter(Boolean)
      : [];
  const preferredEntries = executables
    .filter((entry) => typeof entry === "string" && path.posix.isAbsolute(entry))
    .map((entry) => path.posix.dirname(entry));
  env.PATH = [...new Set([...preferredEntries, ...currentEntries])].join(path.delimiter);
  return env;
}

function commandExecutionOptions(commandInfo, options = {}) {
  if (!commandInfo || (!commandInfo.env && !commandInfo.cwd)) return options;
  const next = { ...options };
  if (commandInfo.env) {
    // A desktop command carries a complete, sanitized env; merging the caller's
    // env would re-introduce the ELECTRON_* / NODE_OPTIONS keys it removed.
    const completeEnv = commandInfo.envIsComplete === true || commandInfo.kind === "desktop";
    next.env = completeEnv
      ? { ...commandInfo.env }
      : { ...(options.env || process.env), ...commandInfo.env };
  }
  // A caller-provided cwd wins; otherwise use the command's own cwd.
  if (options.cwd === undefined && commandInfo.cwd) next.cwd = commandInfo.cwd;
  return next;
}

async function readShimBinCandidates(shim, platform) {
  if (/\.exe$/i.test(shim)) return [];
  try {
    const stat = await fsp.stat(shim);
    if (!stat.isFile() || stat.size > 256 * 1024) return [];
    return extractDshBinCandidates(shim, await fsp.readFile(shim, "utf8"), platform);
  } catch {
    return [];
  }
}

async function resolveNodeRunner(options = {}) {
  if (typeof options.nodeBin === "string" && options.nodeBin.trim()) return options.nodeBin.trim();
  if (typeof options.resolveNodeBinAsyncImpl === "function") {
    return options.resolveNodeBinAsyncImpl(options);
  }
  return resolveNodeBinAsync(options);
}

async function resolveDshCommand(options = {}) {
  if (options.commandInfo && typeof options.commandInfo === "object") {
    return options.commandInfo;
  }
  if (options.dshCommand === false || options.dshCommand === null) return null;
  if (options.dshCommand && typeof options.dshCommand === "object") {
    return {
      command: options.dshCommand.command,
      prefixArgs: Array.isArray(options.dshCommand.prefixArgs) ? options.dshCommand.prefixArgs : [],
      installRoot: options.dshCommand.installRoot || null,
    };
  }
  if (typeof options.dshCommand === "string" && options.dshCommand.trim()) {
    return { command: options.dshCommand.trim(), prefixArgs: [], installRoot: null };
  }
  const platform = options.platform || process.platform;
  if (platform !== "win32") {
    const bin = await resolvePosixExecutable("dsh", options);
    if (!bin) return null;
    let realBin = bin;
    try {
      realBin = await fsp.realpath(bin);
    } catch {}
    const normalized = realBin.replace(/\\/g, "/");
    // On macOS "Manage dsh Command" symlinks /usr/local/bin/dsh to the app
    // launcher; reuse the verified desktop carrier instead of the generic path.
    const desktopAppRoot = desktopAppRootForLauncher(realBin);
    if (desktopAppRoot) {
      const bundle = readDesktopBundleSync(options.fs || fs, desktopAppRoot);
      if (bundle.ok) {
        const desktop = desktopCommandInfo(
          {
            status: "found",
            appRoot: desktopAppRoot,
            launcherPath: bundle.launcherPath,
            staticVersion: bundle.staticVersion,
            checkedPaths: [desktopAppRoot],
            reason: null,
          },
          options
        );
        if (desktop.commandInfo) return desktop.commandInfo;
      }
    }
    let binJs = normalized.endsWith("/lib/bin.js") ? realBin : null;
    if (!binJs) {
      const parsed = await readShimBinCandidates(bin, platform);
      for (const candidate of parsed) {
        if (await exists(candidate)) {
          binJs = candidate;
          break;
        }
      }
    }
    const installRoot = binJs ? path.dirname(path.dirname(binJs)) : null;
    const nodeRunner = await resolveNodeRunner(options);
    const env = buildPosixCommandEnv(options, null, [nodeRunner, bin]);
    if (nodeRunner && binJs) {
      return { command: nodeRunner, prefixArgs: [binJs], installRoot, env };
    }
    return { command: bin, prefixArgs: [], installRoot, env };
  }
  const shims = await whereCommands("dsh", options);
  if (shims.length === 0) return null;
  // When the first PATH entry is the desktop dsh.cmd, web reuses that verified
  // carrier. A later dsh.cmd is not trusted here; a first npm shim keeps the
  // existing behavior below.
  if (path.win32.basename(shims[0]).toLowerCase() === DSH_DESKTOP_CMD_NAME) {
    const desktop = parseDesktopDshCmd(shims[0], options);
    if (desktop.commandInfo) return desktop.commandInfo;
  }
  const candidates = [];
  for (const shim of shims) {
    candidates.push(
      path.join(path.dirname(shim), "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js")
    );
    candidates.push(...(await readShimBinCandidates(shim, platform)));
  }
  const nodeRunner = await resolveNodeRunner(options);
  if (nodeRunner) {
    for (const binJs of [...new Set(candidates)]) {
      if (!(await exists(binJs))) continue;
      const packageRoot = path.dirname(path.dirname(binJs));
      return { command: nodeRunner, prefixArgs: [binJs], installRoot: packageRoot };
    }
  }
  const executable = shims.find((shim) => /\.exe$/i.test(shim));
  if (executable) return { command: executable, prefixArgs: [], installRoot: null };
  return null;
}

const DSH_DESKTOP_CMD_NAME = "dsh.cmd";

const DSH_DESKTOP_LAUNCHER_POSIX_SUFFIX = "/Contents/Resources/runtime/cli/bin/dsh";

// Upstream's apps/desktop/cli/dsh.cmd, line for line. It is strict on purpose:
// Clawd runs the exe directly instead of going through cmd.exe, where % ^ & "
// in user-supplied arguments would be unsafe.
const DSH_DESKTOP_CMD_TEMPLATE = Object.freeze([
  "@echo off",
  "setlocal DisableDelayedExpansion",
  'set "ELECTRON_RUN_AS_NODE=1"',
  '"%~dp0..\\..\\..\\..\\DeepSeek Harness.exe" --expose-internals "%~dp0..\\..\\..\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" %*',
  "exit /b %errorlevel%",
]);

const DSH_DESKTOP_CMD_EXE_RELATIVE = "..\\..\\..\\..\\DeepSeek Harness.exe";

const DSH_DESKTOP_CMD_CLI_RELATIVE =
  "..\\..\\..\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js";

function desktopCommandCwd(options = {}) {
  return typeof options.homeDir === "string" && options.homeDir.trim()
    ? options.homeDir
    : os.homedir();
}

// A desktop child is Electron run as Node. Inherited ELECTRON_* variables and
// NODE_OPTIONS can change how it boots, so drop them and set the one flag the
// bundled CLI needs. DSH_HOME is intentionally carried through unchanged.
function buildDesktopCommandEnv(options = {}) {
  const platform = options.platform || process.platform;
  const source = options.env || process.env;
  const env = {};
  for (const key of Object.keys(source)) {
    if (platform === "win32") {
      const upper = key.toUpperCase();
      if (upper.startsWith("ELECTRON_") || upper === "NODE_OPTIONS") continue;
    } else if (key.startsWith("ELECTRON_") || key === "NODE_OPTIONS") {
      continue;
    }
    env[key] = source[key];
  }
  env.ELECTRON_RUN_AS_NODE = "1";
  return env;
}

function desktopLauncherCommandInfo(launcherPath, options = {}) {
  return {
    command: launcherPath,
    prefixArgs: [],
    installRoot: null,
    env: buildDesktopCommandEnv(options),
    envIsComplete: true,
    cwd: desktopCommandCwd(options),
    kind: "desktop",
    bundledPackageManager: true,
  };
}

function desktopAppRootForLauncher(launcherPath) {
  const normalized = String(launcherPath || "").replace(/\\/g, "/");
  if (!normalized.endsWith(DSH_DESKTOP_LAUNCHER_POSIX_SUFFIX)) return null;
  const appRoot = normalized.slice(0, -DSH_DESKTOP_LAUNCHER_POSIX_SUFFIX.length);
  return appRoot || null;
}

// Read the Windows launcher by comparing it to the one known template, then
// compute the exe and cli.js paths. app.asar contents are invisible to a plain
// Node process, so cli.js is never fs-checked; only the exe is.
function parseDesktopDshCmd(cmdPath, options = {}) {
  const fsImpl = options.fs || fs;
  let raw;
  try {
    raw = fsImpl.readFileSync(cmdPath, "utf8");
  } catch {
    return { commandInfo: null, reason: "launcher-unrecognized" };
  }
  const lines = String(raw)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""));
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  if (lines.length !== DSH_DESKTOP_CMD_TEMPLATE.length) {
    return { commandInfo: null, reason: "launcher-unrecognized" };
  }
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index] !== DSH_DESKTOP_CMD_TEMPLATE[index]) {
      return { commandInfo: null, reason: "launcher-unrecognized" };
    }
  }
  const binDir = path.win32.dirname(cmdPath);
  const command = path.win32.normalize(path.win32.join(binDir, DSH_DESKTOP_CMD_EXE_RELATIVE));
  const cliJs = path.win32.normalize(path.win32.join(binDir, DSH_DESKTOP_CMD_CLI_RELATIVE));
  let exeStat = null;
  try {
    exeStat = fsImpl.statSync(command);
  } catch {}
  if (!exeStat || !exeStat.isFile()) {
    return { commandInfo: null, reason: "launcher-target-missing" };
  }
  return {
    commandInfo: {
      command,
      prefixArgs: ["--expose-internals", cliJs],
      installRoot: null,
      env: buildDesktopCommandEnv(options),
      envIsComplete: true,
      cwd: desktopCommandCwd(options),
      kind: "desktop",
      bundledPackageManager: true,
    },
    reason: null,
  };
}

// The desktop launcher is Clawd's verified desktop carrier. Success returns the
// resolveDshCommand shape plus kind / bundledPackageManager; failure returns no
// commandInfo and a launcher-* reason for the caller to report.
function desktopCommandInfo(discovery, options = {}) {
  if (!discovery || discovery.status !== "found") {
    return { commandInfo: null, reason: "launcher-missing" };
  }
  if ((options.platform || process.platform) === "win32") {
    return parseDesktopDshCmd(discovery.launcherPath, options);
  }
  return { commandInfo: desktopLauncherCommandInfo(discovery.launcherPath, options), reason: null };
}

function dshVersionTimeoutMs(commandInfo) {
  return commandInfo && commandInfo.kind === "desktop"
    ? DSH_DESKTOP_VERSION_TIMEOUT_MS
    : DSH_NPM_VERSION_TIMEOUT_MS;
}

async function readDshVersion(commandInfo, options = {}) {
  if (typeof options.dshVersion === "string") return parseDshVersion(options.dshVersion);
  if (!commandInfo) return null;
  const result = await runCommand(commandInfo.command, [...commandInfo.prefixArgs, "--version"], {
    ...commandExecutionOptions(commandInfo, options),
    timeoutMs: dshVersionTimeoutMs(commandInfo),
  });
  if (result.code !== 0) return null;
  return parseDshVersion(`${result.stdout}\n${result.stderr}`);
}

// Operation-mode carrier probe. The three failure kinds stay separate so the
// caller can report "could not run it", "the output was not a version" and
// "the version is not admitted" as distinct reasons.
async function probeDshCarrier(commandInfo, options = {}) {
  if (!commandInfo) return { status: "failed", reason: "carrier-failed", detail: "no dsh command" };
  // Tests and callers may pin the version instead of running the host; keep the
  // same shortcut readDshVersion uses.
  if (typeof options.dshVersion === "string") {
    const pinned = parseDshVersion(options.dshVersion);
    if (!pinned) return { status: "failed", reason: "version-invalid", detail: options.dshVersion };
    if (!isSupportedDshVersion(pinned))
      return { status: "failed", reason: "version-unsupported", version: pinned };
    return { status: "available", version: pinned };
  }
  const result = await runCommand(commandInfo.command, [...commandInfo.prefixArgs, "--version"], {
    ...commandExecutionOptions(commandInfo, options),
    timeoutMs: dshVersionTimeoutMs(commandInfo),
  });
  if (result.code !== 0 || result.timedOut || result.signal) {
    return {
      status: "failed",
      reason: "carrier-failed",
      detail: (result.stderr || result.stdout || "dsh --version failed").trim(),
    };
  }
  const version = parseDshVersion(`${result.stdout}\n${result.stderr}`);
  if (!version) {
    return {
      status: "failed",
      reason: "version-invalid",
      detail: (result.stdout || result.stderr || "").trim(),
    };
  }
  if (!isSupportedDshVersion(version)) {
    return { status: "failed", reason: "version-unsupported", version };
  }
  return { status: "available", version };
}

async function hasDshCommand(options = {}) {
  if (typeof options.dshCommandAvailable === "boolean") return options.dshCommandAvailable;
  const command = await resolveDshCommand(options);
  if (!command) return false;
  const result = await runCommand(command.command, [...command.prefixArgs, "--version"], {
    ...commandExecutionOptions(command, options),
    timeoutMs: dshVersionTimeoutMs(command),
  });
  return result.code === 0;
}

async function resolvePnpmRuntime(commandInfo, options = {}) {
  // The desktop CLI bundles its own package manager, so no global pnpm needed.
  if (commandInfo && commandInfo.bundledPackageManager) {
    return { available: true, commandInfo };
  }
  if (typeof options.pnpmAvailable === "boolean") {
    return { available: options.pnpmAvailable, commandInfo };
  }
  if ((options.platform || process.platform) === "win32") {
    return { available: !!(await whereCommand("pnpm", options)), commandInfo };
  }
  const pnpmCommand = await resolvePosixExecutable("pnpm", options);
  if (!pnpmCommand) return { available: false, commandInfo };
  const nodeRunner = await resolveNodeRunner(options);
  const env = buildPosixCommandEnv(options, commandInfo, [pnpmCommand, nodeRunner]);
  const result = await runCommand(pnpmCommand, ["--version"], {
    ...options,
    env,
    timeoutMs: 5000,
  });
  return {
    available: result.code === 0,
    commandInfo: commandInfo ? { ...commandInfo, env } : commandInfo,
  };
}

async function isDshInstalled(options = {}) {
  if (typeof options.dshInstalled === "boolean") return options.dshInstalled;
  const home = options.dshHome || resolveDshHome(options.env);
  if (await isDirectory(home)) {
    for (const name of ["profiles", "sessions", "storages"]) {
      if (await isDirectory(path.join(home, name))) return true;
    }
  }
  return hasDshCommand(options);
}

async function runDshCommand(args, options = {}) {
  try {
    if (typeof options.runDshCommand === "function") {
      return normalizeCommandResult(await options.runDshCommand(args, options));
    }
    const command = await resolveDshCommand(options);
    if (!command) return { code: 127, stdout: "", stderr: "dsh command is not available" };
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DSH_WRITE_TIMEOUT_MS;
    return runCommand(command.command, [...command.prefixArgs, ...args], {
      ...commandExecutionOptions(command, options),
      timeoutMs,
    });
  } catch (err) {
    return {
      code: 1,
      stdout: "",
      stderr: err && err.message ? err.message : String(err),
    };
  }
}

async function inspectDeepSeekHarnessIntegration(options = {}) {
  const profile = normalizeDshProfileName(options.profile);
  const isDesktop = profile === DESKTOP_PROFILE_NAME;
  const dshHome = options.dshHome || resolveDshHome(options.env);
  const profileDir = resolveDshProfileDir(dshHome, profile);
  const removalResidueHealth = managedProfileRemovalResidueHealth(
    await listManagedProfileRemovalResidues(options),
    options
  );
  if (removalResidueHealth) return removalResidueHealth;
  const profileManifestPath = path.join(profileDir, "package.json");
  const profileManifest = await readJson(profileManifestPath);
  if (!profileManifest) {
    const rawStatus = (await exists(profileManifestPath)) ? "profile-corrupt" : "profile-missing";
    return {
      status: rawStatus,
      diskStatus: rawStatus,
      dshHome,
      profile,
      profileDir,
      dependencyPresent: false,
      bundlePresent: false,
      owned: false,
      resolved: null,
    };
  }
  const dependencies =
    profileManifest.dependencies && typeof profileManifest.dependencies === "object"
      ? profileManifest.dependencies
      : {};
  const dependencySpec = dependencies[BRIDGE_PACKAGE_NAME] || null;
  const sourcePath = dependencySourcePath(
    dependencySpec,
    profileDir,
    options.platform || process.platform
  );

  let commandInfo = options.commandInfo || null;
  if (!commandInfo && options.resolveCommandForInspection !== false) {
    commandInfo = await resolveDshCommand(options);
  }
  // The desktop app's dependency lives inside app.asar, so it has no npm
  // install root to inspect; only the profile-side copies are checked.
  const installationManifest =
    !isDesktop && commandInfo && commandInfo.installRoot
      ? packagePath(commandInfo.installRoot, BRIDGE_PACKAGE_NAME)
      : null;
  const profilePackageManifest = packagePath(profileDir, BRIDGE_PACKAGE_NAME);
  const installationResolved = await inspectResolvedPackage(installationManifest, "installation");
  const profileResolved = await inspectResolvedPackage(profilePackageManifest, "profile");
  const fallbackResolved = await inspectResolvedPackage(
    packagePath(path.join(dshHome, "profiles"), BRIDGE_PACKAGE_NAME),
    "profiles-fallback"
  );
  const sourceResolved = await inspectResolvedPackage(
    sourcePath ? path.join(sourcePath, "package.json") : null,
    "dependency-source"
  );
  const managedRoot = resolveManagedRoot(options);
  const visibleMarker =
    (profileResolved && profileResolved.clawdManifest) ||
    (sourceResolved && sourceResolved.clawdManifest) ||
    null;
  const managedGenerationResolved =
    visibleMarker && typeof visibleMarker.bundleHash === "string"
      ? await inspectResolvedPackage(
          path.join(managedRoot, "generations", visibleMarker.bundleHash, "package.json"),
          "managed-generation"
        )
      : null;
  const health = classifyDeepSeekHarnessProfile({
    dshHome,
    profile,
    profileDir,
    profileManifest,
    installationResolved,
    profileResolved,
    fallbackResolved,
    sourceResolved,
    managedGenerationResolved,
    sourcePath,
    managedRoot,
    expectedHashes: options.expectedHashes,
    platform: options.platform,
  });
  health.diskStatus = health.status;
  return health;
}

const DSH_DESKTOP_BUNDLE_ID = "com.deepseek.dsh";

const DSH_DESKTOP_APP_NAME = "DeepSeek Harness.app";

const DSH_DESKTOP_LAUNCHER_RELATIVE = "Contents/Resources/runtime/cli/bin/dsh";

const DSH_DESKTOP_EXE_NAME = "DeepSeek Harness.exe";

const DESKTOP_DISCOVERY_UNSUPPORTED_REASON = "unsupported-platform";

const DESKTOP_DISCOVERY_UNCONFIRMED_REASON = "app-bundle-unconfirmed";

const DESKTOP_DISCOVERY_REGISTRY_REASON = "registry-unreadable";

const DESKTOP_DISCOVERY_AMBIGUOUS_REASON = "multiple-desktop-installs";

// Read HKCU with PowerShell instead of reg.exe: reg.exe's output encoding
// follows the console code page, so non-ASCII install paths come back garbled,
// while PowerShell can emit UTF-8 JSON and expands REG_EXPAND_SZ for free.
// Any read error exits non-zero and the caller reports unknown, so a partial
// registry view is never mistaken for "no desktop install".
const DSH_WINDOWS_REGISTRY_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "try {",
  "  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "  $uninstallRoot = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'",
  "  $entries = @()",
  "  if (Test-Path -LiteralPath $uninstallRoot) {",
  "    foreach ($key in Get-ChildItem -LiteralPath $uninstallRoot) {",
  "      $props = Get-ItemProperty -LiteralPath $key.PSPath",
  "      if ($props.DisplayName -is [string] -and ($props.DisplayName -eq 'DeepSeek Harness' -or $props.DisplayName.StartsWith('DeepSeek Harness '))) {",
  "        $guid = $key.PSChildName",
  "        $guidInstall = $null",
  "        $guidPath = 'HKCU:\\Software\\' + $guid",
  "        if (Test-Path -LiteralPath $guidPath) { $guidInstall = (Get-ItemProperty -LiteralPath $guidPath).InstallLocation }",
  "        $entries += [pscustomobject]@{ guid = $guid; displayName = $props.DisplayName; displayVersion = $props.DisplayVersion; installLocation = $props.InstallLocation; guidInstallLocation = $guidInstall }",
  "      }",
  "    }",
  "  }",
  "  $commandDirectory = $null",
  "  $commandPath = 'HKCU:\\Software\\DeepSeekHarness\\Command'",
  "  if (Test-Path -LiteralPath $commandPath) { $commandDirectory = (Get-ItemProperty -LiteralPath $commandPath).Directory }",
  "  [pscustomobject]@{ uninstall = @($entries); commandDirectory = $commandDirectory } | ConvertTo-Json -Depth 6 -Compress",
  "  exit 0",
  "} catch {",
  "  exit 1",
  "}",
].join("\n");

// Only the async entry point fills this. Static discovery just reads it, so a
// synchronous Doctor / detector call can never spawn PowerShell.
let windowsRegistryCache = { key: null, snapshot: null };

// In-flight registry reads, keyed so concurrent readers of the same
// environment share one PowerShell instead of racing to start several.
let windowsRegistryRefresh = new Map();

function windowsSystemRoot(options = {}) {
  const env = options.env || process.env;
  return String(env.SystemRoot || env.SYSTEMROOT || "C:\\Windows");
}

function windowsRegistryCacheKey(options = {}) {
  const env = options.env || process.env;
  const localAppData = env.LOCALAPPDATA || env.LocalAppData || "";
  return `${windowsSystemRoot(options)}\0${localAppData}`;
}

function buildWindowsRegistryCommand(options = {}) {
  const powershell = path.win32.join(
    windowsSystemRoot(options),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe"
  );
  const encoded = Buffer.from(DSH_WINDOWS_REGISTRY_SCRIPT, "utf16le").toString("base64");
  return {
    command: powershell,
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      encoded,
    ],
  };
}

function parseWindowsRegistryOutput(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout || ""));
  } catch {
    return null;
  }
  return parsed && typeof parsed === "object" ? parsed : null;
}

function windowsRegistryUnknownResult() {
  return {
    status: "unknown",
    appRoot: null,
    launcherPath: null,
    staticVersion: null,
    checkedPaths: [],
    reason: DESKTOP_DISCOVERY_REGISTRY_REASON,
  };
}

function windowsDiscoveryPendingResult() {
  return {
    status: "unknown",
    appRoot: null,
    launcherPath: null,
    staticVersion: null,
    checkedPaths: [],
    reason: "windows-discovery-pending",
  };
}

async function readWindowsRegistry(options = {}) {
  if (options.windowsRegistrySnapshot !== undefined) {
    if (options.windowsRegistrySnapshot instanceof Error) throw options.windowsRegistrySnapshot;
    return options.windowsRegistrySnapshot;
  }
  const { command, args } = buildWindowsRegistryCommand(options);
  const result = await runCommand(command, args, {
    ...options,
    timeoutMs: DSH_WINDOWS_POWERSHELL_TIMEOUT_MS,
  });
  if (result.code !== 0 || result.timedOut || result.signal) {
    throw new Error("DeepSeek Harness registry is unreadable");
  }
  const parsed = parseWindowsRegistryOutput(result.stdout);
  if (!parsed) throw new Error("DeepSeek Harness registry output is not JSON");
  return parsed;
}

function cachedWindowsRegistrySnapshot(options = {}) {
  const key = windowsRegistryCacheKey(options);
  if (!windowsRegistryCache.snapshot || windowsRegistryCache.key !== key) return null;
  return windowsRegistryCache.snapshot;
}

function resetWindowsRegistryCache() {
  windowsRegistryCache = { key: null, snapshot: null };
  windowsRegistryRefresh = new Map();
}

function windowsRootKey(root) {
  const resolved = path.win32.resolve(String(root));
  const stripped = resolved.length > 3 ? resolved.replace(/[\\/]+$/, "") : resolved;
  return stripped.toLowerCase();
}

function verifyWindowsDesktopRoot(root, options = {}) {
  const fsImpl = options.fs || fs;
  const requiredFiles = [
    path.win32.join(root, DSH_DESKTOP_EXE_NAME),
    path.win32.join(root, "resources", "runtime", "cli", "bin", DSH_DESKTOP_CMD_NAME),
  ];
  for (const filePath of requiredFiles) {
    let stat = null;
    try {
      stat = fsImpl.statSync(filePath);
    } catch {}
    if (!stat || !stat.isFile()) return false;
  }
  // Use the physical filesystem for this one probe. Electron's patched fs
  // caches ASAR archives and keeps a handle open, blocking self-update. Only a
  // real injection overrides that: the detector hands over
  // `fs: options.fs || require("fs")`, and require("fs") is a singleton, so
  // the default module means "nothing was injected". Existence is all this can
  // assert: Electron reports app.asar as a directory, plain Node as a file.
  const asarPath = path.win32.join(root, "resources", "app.asar");
  const probeFs = !options.fs || options.fs === fs ? physicalFileSystem() : options.fs;
  let asarStat = null;
  try {
    asarStat = probeFs.statSync(asarPath);
  } catch {}
  return !!asarStat;
}

function windowsDesktopCandidates(registry, options = {}) {
  const candidates = [];
  const add = (value) => {
    if (typeof value === "string" && value.trim()) candidates.push(value.trim());
  };
  const uninstall = registry && Array.isArray(registry.uninstall) ? registry.uninstall : [];
  for (const entry of uninstall) if (entry) add(entry.installLocation);
  for (const entry of uninstall) if (entry) add(entry.guidInstallLocation);
  if (
    registry &&
    typeof registry.commandDirectory === "string" &&
    registry.commandDirectory.trim()
  ) {
    add(path.win32.resolve(registry.commandDirectory.trim(), "..", "..", "..", ".."));
  }
  const env = options.env || process.env;
  const localAppData = env.LOCALAPPDATA || env.LocalAppData;
  if (typeof localAppData === "string" && localAppData.trim()) {
    add(path.win32.join(localAppData, "Programs", "DeepSeek Harness"));
  }
  return candidates;
}

function discoverDshDesktopWindows(options = {}, registry = null) {
  const valid = new Map();
  const checkedPaths = [];
  const uninstall = registry && Array.isArray(registry.uninstall) ? registry.uninstall : [];
  for (const candidate of windowsDesktopCandidates(registry, options)) {
    const root = path.win32.resolve(candidate);
    checkedPaths.push(root);
    if (!verifyWindowsDesktopRoot(root, options)) continue;
    const key = windowsRootKey(root);
    if (valid.has(key)) continue;
    const launcherPath = path.win32.join(
      root,
      "resources",
      "runtime",
      "cli",
      "bin",
      DSH_DESKTOP_CMD_NAME
    );
    const match = uninstall.find(
      (entry) =>
        entry &&
        typeof entry.installLocation === "string" &&
        windowsRootKey(entry.installLocation) === key
    );
    const staticVersion =
      match && typeof match.displayVersion === "string"
        ? parseDshVersion(match.displayVersion)
        : null;
    valid.set(key, { appRoot: root, launcherPath, staticVersion });
  }
  const results = [...valid.values()];
  if (results.length === 0) {
    return {
      status: "not-found",
      appRoot: null,
      launcherPath: null,
      staticVersion: null,
      checkedPaths,
      reason: null,
    };
  }
  if (results.length > 1) {
    return {
      status: "ambiguous",
      appRoot: null,
      launcherPath: null,
      staticVersion: null,
      checkedPaths,
      candidates: results,
      reason: DESKTOP_DISCOVERY_AMBIGUOUS_REASON,
    };
  }
  return {
    status: "found",
    appRoot: results[0].appRoot,
    launcherPath: results[0].launcherPath,
    staticVersion: results[0].staticVersion,
    checkedPaths,
    reason: null,
  };
}

// Static mode never spawns anything: it re-verifies whatever snapshot the
// async entry point last stored, or reports "pending" until one exists.
function discoverDshDesktopWindowsSync(options = {}) {
  const snapshot = cachedWindowsRegistrySnapshot(options);
  if (!snapshot) return windowsDiscoveryPendingResult();
  return discoverDshDesktopWindows(options, snapshot);
}

// The async entry point always re-reads the registry and refreshes the cache.
// refreshDshDesktopDiscovery is the same work under an explicit name, for the
// later startup / Doctor preheat paths.
async function refreshDshDesktopDiscovery(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== "win32") return discoverDshDesktopSync(options);
  if (options.desktopDiscovery) return options.desktopDiscovery;
  if (options.windowsRegistrySnapshot !== undefined) {
    if (options.windowsRegistrySnapshot instanceof Error) return windowsRegistryUnknownResult();
    return discoverDshDesktopWindows(options, options.windowsRegistrySnapshot);
  }
  // Single-flight per cache key: an already-running read for the same
  // environment is shared instead of starting a second PowerShell. Injected
  // discovery / snapshots returned above and never take part.
  const key = windowsRegistryCacheKey(options);
  const inflight = windowsRegistryRefresh.get(key);
  if (inflight) return inflight;
  const promise = (async () => {
    let snapshot;
    try {
      snapshot = await readWindowsRegistry(options);
    } catch {
      return windowsRegistryUnknownResult();
    }
    windowsRegistryCache = { key, snapshot };
    return discoverDshDesktopWindows(options, snapshot);
  })().finally(() => {
    if (windowsRegistryRefresh.get(key) === promise) windowsRegistryRefresh.delete(key);
  });
  windowsRegistryRefresh.set(key, promise);
  return promise;
}

async function discoverDshDesktop(options = {}) {
  if (options.desktopDiscovery) return options.desktopDiscovery;
  const platform = options.platform || process.platform;
  if (platform !== "win32") return discoverDshDesktopSync(options);
  return refreshDshDesktopDiscovery(options);
}

function isXmlPlistText(raw) {
  const head = String(raw || "").slice(0, 1024);
  return /<\?xml/.test(head) || /<plist[\s>]/.test(head);
}

// The bundle identifier is the only thing that proves an .app is DeepSeek
// Harness and not a look-alike, so it is read straight from the Info.plist.
function readXmlPlistString(xml, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`<key>\\s*${escaped}\\s*</key>\\s*<string>([\\s\\S]*?)</string>`).exec(
    xml
  );
  if (!match) return null;
  return match[1]
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();
}

function readDesktopBundleSync(fsImpl, appRoot) {
  let raw;
  try {
    raw = fsImpl.readFileSync(path.join(appRoot, "Contents", "Info.plist"), "utf8");
  } catch {
    return { ok: false, reason: "info-plist-unreadable" };
  }
  if (!isXmlPlistText(raw)) return { ok: false, reason: "info-plist-not-xml" };
  if (readXmlPlistString(raw, "CFBundleIdentifier") !== DSH_DESKTOP_BUNDLE_ID) {
    return { ok: false, reason: "bundle-id-mismatch" };
  }
  const launcherPath = path.join(appRoot, ...DSH_DESKTOP_LAUNCHER_RELATIVE.split("/"));
  let launcherStat;
  try {
    launcherStat = fsImpl.statSync(launcherPath);
  } catch {
    launcherStat = null;
  }
  if (!launcherStat || !launcherStat.isFile()) return { ok: false, reason: "launcher-missing" };
  return {
    ok: true,
    launcherPath,
    staticVersion: parseDshVersion(readXmlPlistString(raw, "CFBundleShortVersionString") || ""),
  };
}

// File-only discovery of the desktop app. macOS reads the bundle; Windows uses
// the last async registry snapshot (never a process) and re-verifies candidate
// roots against disk. It never launches the app or its bundled command.
function discoverDshDesktopSync(options = {}) {
  if (options.desktopDiscovery) return options.desktopDiscovery;
  const platform = options.platform || process.platform;
  const empty = { appRoot: null, launcherPath: null, staticVersion: null };
  if (platform === "win32") {
    if (options.windowsRegistrySnapshot !== undefined) {
      if (options.windowsRegistrySnapshot instanceof Error) return windowsRegistryUnknownResult();
      return discoverDshDesktopWindows(options, options.windowsRegistrySnapshot);
    }
    return discoverDshDesktopWindowsSync(options);
  }
  if (platform !== "darwin") {
    return {
      status: "not-found",
      ...empty,
      checkedPaths: [],
      reason: DESKTOP_DISCOVERY_UNSUPPORTED_REASON,
    };
  }
  const fsImpl = options.fs || fs;
  const homeDir =
    typeof options.homeDir === "string" && options.homeDir.trim() ? options.homeDir : os.homedir();
  const appPaths = Array.isArray(options.desktopAppPaths)
    ? options.desktopAppPaths
    : [
        path.join("/", "Applications", DSH_DESKTOP_APP_NAME),
        path.join(homeDir, "Applications", DSH_DESKTOP_APP_NAME),
      ];
  // Installer callers only need "is it installed", so they keep the first-hit
  // behavior. A caller that is about to launch the app needs to know whether
  // that hit is the only install, hence the opt-in uniqueness check.
  const requireUniqueApp = options.requireUniqueApp === true;
  const checkedPaths = [];
  const found = [];
  const seenRoots = new Set();
  let unconfirmedReason = null;
  for (const appRoot of appPaths) {
    checkedPaths.push(appRoot);
    // A symlinked second location can point at the same bundle; the uniqueness
    // check dedupes by the real path when the fs exposes it, otherwise by the
    // lexical one. Only the uniqueness caller pays for the extra syscall.
    let rootKey = path.resolve(appRoot);
    if (requireUniqueApp && typeof fsImpl.realpathSync === "function") {
      try {
        rootKey = fsImpl.realpathSync(appRoot);
      } catch {
        /* keep the resolved path */
      }
    }
    if (seenRoots.has(rootKey)) continue;
    seenRoots.add(rootKey);
    let dirStat;
    try {
      dirStat = fsImpl.statSync(appRoot);
    } catch (err) {
      // A path that plainly does not exist is not a candidate. Any other stat
      // failure (e.g. EACCES) may still be a DSH install we cannot verify, so
      // the uniqueness caller must not treat it as absent.
      const code = err && err.code;
      if (requireUniqueApp && code !== "ENOENT" && code !== "ENOTDIR") {
        if (!unconfirmedReason) unconfirmedReason = DESKTOP_DISCOVERY_UNCONFIRMED_REASON;
      }
      continue;
    }
    if (!dirStat.isDirectory()) continue;
    const bundle = readDesktopBundleSync(fsImpl, appRoot);
    if (!bundle.ok) {
      // A binary/unreadable Info.plist cannot prove the app is not DSH, and a
      // matching bundle id with no launcher is a DSH app we cannot use; both
      // stay "unknown" instead of being reported as not installed.
      if (bundle.reason === "info-plist-unreadable" || bundle.reason === "info-plist-not-xml") {
        if (!unconfirmedReason) unconfirmedReason = DESKTOP_DISCOVERY_UNCONFIRMED_REASON;
      } else if (bundle.reason === "launcher-missing") {
        if (!unconfirmedReason) unconfirmedReason = "launcher-missing";
      }
      continue;
    }
    const match = {
      appRoot,
      launcherPath: bundle.launcherPath,
      staticVersion: bundle.staticVersion,
    };
    if (!requireUniqueApp) {
      return { status: "found", ...match, checkedPaths, reason: null };
    }
    found.push(match);
  }
  if (requireUniqueApp && found.length > 1) {
    return {
      status: "ambiguous",
      ...empty,
      checkedPaths,
      candidates: found,
      reason: DESKTOP_DISCOVERY_AMBIGUOUS_REASON,
    };
  }
  // A single confirmed install is only unique when nothing else is unresolved:
  // another candidate that cannot be verified may also be DSH, so an unknown
  // candidate outranks the lone found result and blocks an automatic launch.
  if (unconfirmedReason) {
    return { status: "unknown", ...empty, checkedPaths, reason: unconfirmedReason };
  }
  if (requireUniqueApp && found.length === 1) {
    return { status: "found", ...found[0], checkedPaths, reason: null };
  }
  return { status: "not-found", ...empty, checkedPaths, reason: null };
}

// Disk-only evidence for one profile, read independently of the health result
// so a latch cannot hide it. Each value is deliberately one of a small set.
function describeManifestSync(fsImpl, profileDir) {
  let dirStat;
  try {
    dirStat = fsImpl.lstatSync(profileDir);
  } catch (err) {
    if (err && err.code === "ENOENT") return "absent";
    return "unreadable";
  }
  if (typeof dirStat.isSymbolicLink === "function" && dirStat.isSymbolicLink()) return "symlink";
  const manifestPath = path.join(profileDir, "package.json");
  let manifestStat;
  try {
    manifestStat = fsImpl.statSync(manifestPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return "absent";
    return "unreadable";
  }
  if (!manifestStat.isFile()) return "absent";
  let raw;
  try {
    raw = fsImpl.readFileSync(manifestPath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return "absent";
    return "unreadable";
  }
  try {
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    JSON.parse(raw);
    return "present";
  } catch {
    return "corrupt";
  }
}

function inspectionLatchEvidenceSync(fsImpl, options) {
  const filePath = inspectionLatchPath(options);
  let stat;
  try {
    stat = fsImpl.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") return "none";
    return "unknown";
  }
  if (!stat.isFile() || (typeof stat.isSymbolicLink === "function" && stat.isSymbolicLink())) {
    return "invalid";
  }
  let raw;
  try {
    raw = fsImpl.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return "none";
    return "unknown";
  }
  return parseInspectionLatch(raw) ? "present" : "invalid";
}

function manualReferenceEvidence(reference) {
  if (!reference) return "none";
  if (isValidManualGenerationReference(reference)) return "present";
  if (
    reference.reason === "reference-directory-unreadable" ||
    reference.reason === "reference-unreadable"
  ) {
    return "unknown";
  }
  return "invalid";
}

// Ownership is read from the raw classification (diskStatus), not from the
// source/host-version/latch layers that rewrite status afterwards.
function registrationEvidenceFromHealth(manifestEvidence, health) {
  if (manifestEvidence !== "present") {
    return manifestEvidence === "absent" ? "none" : "unknown";
  }
  const status = health ? health.diskStatus : null;
  switch (status) {
    case "absent":
    case "profile-missing":
      return "none";
    case "profile-entry-foreign-or-conflicting":
      return "foreign";
    case "generation-integrity-failed":
      return "damaged";
    case "healthy":
    case "profile-entry-incomplete":
    case "generation-mismatch":
    case "managed-bundle-missing":
    case "managed-residue":
    case "version-unsupported":
      return health && health.owned ? "owned" : "unknown";
    default:
      return "unknown";
  }
}

function dshDiagnose(reason) {
  return { role: "diagnose", reason };
}

function resolveWebDshRole({ evidence, carrier, operation }) {
  if (carrier.status === "unverified") {
    if (evidence.manifest === "present") return { role: "mutable", reason: null };
    if (operation === "install" || operation === "explicit-repair") {
      // Upstream plugin add creates the web profile, so this operation may too.
      return { role: "mutable", reason: null, initializesProfile: true };
    }
    if (operation === "startup-sync") return dshDiagnose("web-profile-uninitialized");
    if (operation === "uninstall") return { role: "mutable", reason: null };
    return dshDiagnose("web-profile-uninitialized");
  }
  if (
    evidence.manifest === "present" ||
    evidence.registration === "owned" ||
    evidence.manualReference === "present" ||
    evidence.latch === "present"
  ) {
    // No command, but Clawd still owns state here: report instead of touching
    // it, and let the existing manual npx fallback handle it later.
    return { role: "diagnose", reason: "cli-unavailable", manualFallback: true };
  }
  return { role: "not-applicable", reason: "web-not-used" };
}

function resolveDesktopDshRole({ evidence, discovery }) {
  // Only Clawd's own registration, latch or residue counts as desktop
  // evidence; a desktop profile we never registered does not. Residue is
  // already resolved above, so it cannot reach this step.
  const ourEvidence = evidence.registration === "owned" || evidence.latch === "present";
  if (discovery.status === "not-found") {
    return ourEvidence
      ? dshDiagnose("carrier-unavailable")
      : { role: "not-applicable", reason: "desktop-not-installed" };
  }
  if (discovery.status === "unknown" || discovery.status === "ambiguous") {
    // "Could not find it" is not "it is gone": any surviving manifest counts.
    // An ambiguous registry answer is treated like unknown, just with a reason
    // that says more than one install was found.
    return ourEvidence || evidence.manifest === "present"
      ? dshDiagnose(
          discovery.status === "ambiguous" ? "multiple-desktop-installs" : "desktop-unverifiable"
        )
      : { role: "not-applicable", reason: "desktop-not-installed" };
  }
  if (evidence.manifest === "absent") {
    return evidence.latch === "present"
      ? dshDiagnose("inspection-required")
      : { role: "not-applicable", reason: "desktop-profile-uninitialized" };
  }
  return { role: "mutable", reason: null };
}

// Ordered role decision, one branch per row of the profile role table. The
// first matching row wins; profile-specific rows are split into the two small
// helpers above.
function resolveDshRole({ profile, evidence, carrier, discovery, health, operation }) {
  if (evidence.manifest === "corrupt") return dshDiagnose("profile-corrupt");
  if (evidence.manifest === "unreadable") return dshDiagnose("profile-unreadable");
  if (evidence.manifest === "symlink") return dshDiagnose("profile-symlink");
  if (evidence.residue === "unknown") return dshDiagnose("residue-unreadable");
  if (evidence.residue === "present") return dshDiagnose("removal-residue");
  if (evidence.latch === "unknown") return dshDiagnose("latch-unreadable");
  if (evidence.latch === "invalid") return dshDiagnose("latch-invalid");
  // A broken two-step repair record fences the target before anything else.
  if (evidence.operationRecord === "unknown") return dshDiagnose("repair-record-unreadable");
  if (evidence.operationRecord === "invalid") return dshDiagnose("repair-record-invalid");
  if (profile === WEB_PROFILE_NAME && evidence.manualReference === "unknown") {
    return dshDiagnose("manual-reference-unreadable");
  }
  if (evidence.registration === "unknown") return dshDiagnose("registration-unknown");
  if (evidence.registration === "foreign") return dshDiagnose("foreign-package");
  if (evidence.registration === "damaged") return dshDiagnose("integrity-failed");
  // The source-unavailable status only exists on the pre-latch status, so read
  // it through statusBeforeLatch when a latch has replaced the status.
  const statusBeforeLatch =
    health && health.status === "inspection-required" && health.statusBeforeLatch
      ? health.statusBeforeLatch
      : health
        ? health.status
        : null;
  if (statusBeforeLatch === "source-unavailable") return dshDiagnose("source-unavailable");
  if (profile === WEB_PROFILE_NAME && evidence.manualReference === "invalid") {
    return dshDiagnose("manual-reference-invalid");
  }
  // A known host version outside every family is decided from the detected
  // version, not from the overridden status.
  if (profile === WEB_PROFILE_NAME) {
    const detected = health && health.detectedDshVersion;
    if (detected && !isSupportedDshVersion(detected)) return dshDiagnose("version-unsupported");
  } else if (
    discovery &&
    discovery.staticVersion &&
    !isSupportedDshVersion(discovery.staticVersion)
  ) {
    return dshDiagnose("version-unsupported");
  }
  if (evidence.latch === "present" && operation === "startup-sync") {
    return dshDiagnose("inspection-required");
  }
  // Startup sync only reports a pending two-step repair; it never resumes it.
  if (evidence.operationRecord === "present" && operation === "startup-sync") {
    return dshDiagnose("repair-pending");
  }
  if (profile === WEB_PROFILE_NAME) return resolveWebDshRole({ evidence, carrier, operation });
  return resolveDesktopDshRole({ evidence, discovery });
}

function inspectWebDshTargetSync(options, operation, fsImpl) {
  const scoped = { ...options, profile: WEB_PROFILE_NAME };
  const dshHome = options.dshHome || resolveDshHome(options.env);
  const profileDir = resolveDshProfileDir(dshHome, WEB_PROFILE_NAME);
  const health = inspectDeepSeekHarnessDiskSync(scoped);
  const manifest = describeManifestSync(fsImpl, profileDir);
  const residueScan = listManagedProfileRemovalResiduesSync(fsImpl, scoped);
  const residue = residueScan.unreadableError
    ? "unknown"
    : residueScan.paths.length
      ? "present"
      : "none";
  const latch = inspectionLatchEvidenceSync(fsImpl, scoped);
  const manualReference = manualReferenceEvidence(
    readManualGenerationReferenceSync(fsImpl, scoped)
  );
  const operationRecord = repairOperationEvidenceSync(fsImpl, scoped);
  const commandCandidates = dshCommandPathsSync(scoped);
  const carrier = commandCandidates.length
    ? { status: "unverified", kind: "npm", path: commandCandidates[0] }
    : { status: "unavailable", kind: "npm", path: null };
  const evidence = {
    manifest,
    registration: registrationEvidenceFromHealth(manifest, health),
    residue,
    latch,
    manualReference,
    operationRecord,
  };
  const role = resolveDshRole({
    profile: WEB_PROFILE_NAME,
    evidence,
    carrier,
    discovery: null,
    health,
    operation,
  });
  return {
    profile: WEB_PROFILE_NAME,
    profileDir,
    health,
    evidence,
    carrier,
    discovery: null,
    role: role.role,
    reason: role.reason,
    manualFallback: role.manualFallback === true,
    initializesProfile: role.initializesProfile === true,
  };
}

function inspectDesktopDshTargetSync(options, operation, fsImpl) {
  const dshHome = options.dshHome || resolveDshHome(options.env);
  const profileDir = resolveDshProfileDir(dshHome, DESKTOP_PROFILE_NAME);
  const discovery = discoverDshDesktopSync(options);
  const hostVersion = discovery && discovery.status === "found" ? discovery.staticVersion : null;
  const scoped = {
    ...options,
    profile: DESKTOP_PROFILE_NAME,
    dshInstallRoot: null,
    hostVersion,
  };
  const health = inspectDeepSeekHarnessDiskSync(scoped);
  const manifest = describeManifestSync(fsImpl, profileDir);
  const residueScan = listManagedProfileRemovalResiduesSync(fsImpl, scoped);
  const residue = residueScan.unreadableError
    ? "unknown"
    : residueScan.paths.length
      ? "present"
      : "none";
  const latch = inspectionLatchEvidenceSync(fsImpl, scoped);
  const operationRecord = repairOperationEvidenceSync(fsImpl, scoped);
  const carrier =
    discovery && discovery.status === "found"
      ? { status: "unverified", kind: "desktop", path: discovery.launcherPath }
      : { status: "unavailable", kind: "desktop", path: null };
  const evidence = {
    manifest,
    registration: registrationEvidenceFromHealth(manifest, health),
    residue,
    latch,
    manualReference: null,
    operationRecord,
  };
  const role = resolveDshRole({
    profile: DESKTOP_PROFILE_NAME,
    evidence,
    carrier,
    discovery,
    health,
    operation,
  });
  return {
    profile: DESKTOP_PROFILE_NAME,
    profileDir,
    health,
    evidence,
    carrier,
    discovery,
    role: role.role,
    reason: role.reason,
    manualFallback: false,
    initializesProfile: false,
  };
}

// Unknown operations are rejected, like unknown profile names, so a typo never
// silently changes which capabilities an operation is granted.
function normalizeDshTargetOperation(operation) {
  const allowed = ["install", "startup-sync", "explicit-repair", "uninstall", "doctor"];
  if (!allowed.includes(operation)) {
    throw new Error(`Unsupported DeepSeek Harness target operation: ${String(operation)}`);
  }
  return operation === "doctor" ? "explicit-repair" : operation;
}

// Static target inspection for Doctor, detectors and Settings. It never spawns
// a process, so the mutable role only means "may be attempted"; the real
// operation mode still has to verify the carrier and re-check under the lock.
function inspectDshTargetsSync(options = {}, { operation } = {}) {
  const fsImpl = options.fs || fs;
  const resolvedOperation = normalizeDshTargetOperation(operation);
  return {
    web: inspectWebDshTargetSync(options, resolvedOperation, fsImpl),
    desktop: inspectDesktopDshTargetSync(options, resolvedOperation, fsImpl),
  };
}

function dshCarrierUnavailable(kind) {
  return { status: "unavailable", kind, path: null };
}

// Operation-mode refinement of one desktop target: only a mutable target is
// actually probed. The probe's version is kept so the caller can re-check it
// under the mutation lock.
async function resolveDshTargetCarrier(
  staticTarget,
  profile,
  options,
  operation,
  desktopDiscovery
) {
  if (staticTarget.role !== "mutable") return staticTarget;
  const desktop = desktopCommandInfo(desktopDiscovery, options);
  if (!desktop.commandInfo) {
    return {
      ...staticTarget,
      role: "diagnose",
      reason: desktop.reason || "launcher-unrecognized",
      carrier: dshCarrierUnavailable("desktop"),
    };
  }
  const probe = await probeDshCarrier(desktop.commandInfo, options);
  if (probe.status === "available") {
    return {
      ...staticTarget,
      role: "mutable",
      reason: null,
      carrier: {
        status: "available",
        kind: "desktop",
        version: probe.version,
        commandInfo: desktop.commandInfo,
      },
    };
  }
  return {
    ...staticTarget,
    role: "diagnose",
    reason: probe.reason,
    carrier: { ...dshCarrierUnavailable("desktop"), version: probe.version || null },
  };
}

// Web always re-resolves its command in operation mode instead of trusting the
// static PATH scan: on macOS the app PATH usually cannot see a login-shell dsh.
// Rows 1-9 of the role table (residue, latch, foreign, ...) are diagnose and
// keep their static decision; only the command/manifest row is re-decided.
async function resolveDshWebTarget(staticTarget, options, operation) {
  // Only the command/manifest row depends on whether a web command exists: a
  // static "no command" verdict can be wrong on macOS, where the app PATH
  // cannot see a login-shell dsh. Rows 1-9 are evidence-based and stay put.
  const roleDependsOnWebCommand =
    staticTarget.role === "mutable" ||
    staticTarget.reason === "web-profile-uninitialized" ||
    staticTarget.reason === "cli-unavailable" ||
    staticTarget.reason === "web-not-used";
  if (!roleDependsOnWebCommand) return staticTarget;
  const commandInfo = await resolveDshCommand(options);
  const kind = commandInfo && commandInfo.kind === "desktop" ? "desktop" : "npm";
  const carrier = commandInfo
    ? { status: "unverified", kind, path: commandInfo.command }
    : { status: "unavailable", kind: "npm", path: null };
  const role = resolveWebDshRole({ evidence: staticTarget.evidence, carrier, operation });
  const rebuilt = {
    ...staticTarget,
    role: role.role,
    reason: role.reason,
    manualFallback: role.manualFallback === true,
    initializesProfile: role.initializesProfile === true,
    carrier,
  };
  if (rebuilt.role !== "mutable" || !commandInfo) return rebuilt;
  const probe = await probeDshCarrier(commandInfo, options);
  if (probe.status === "available") {
    return {
      ...rebuilt,
      role: "mutable",
      reason: null,
      carrier: { status: "available", kind, version: probe.version, commandInfo },
    };
  }
  return {
    ...rebuilt,
    role: "diagnose",
    reason: probe.reason,
    carrier: { ...dshCarrierUnavailable(kind), version: probe.version || null },
  };
}

// Operation-mode target resolution for the later orchestration: re-discover the
// desktop app asynchronously, take the static records, then probe only the
// mutable carriers. diagnose / not-applicable targets are returned untouched.
async function resolveDshTargets(options = {}, { operation } = {}) {
  const resolvedOperation = normalizeDshTargetOperation(operation);
  const desktopDiscovery = await discoverDshDesktop(options);
  const staticTargets = inspectDshTargetsSync(
    { ...options, desktopDiscovery },
    { operation: resolvedOperation }
  );
  return {
    web: await resolveDshWebTarget(staticTargets.web, options, resolvedOperation),
    desktop: await resolveDshTargetCarrier(
      staticTargets.desktop,
      DESKTOP_PROFILE_NAME,
      options,
      resolvedOperation,
      desktopDiscovery
    ),
  };
}

module.exports = {
  DSH_WINDOWS_REGISTRY_SCRIPT,
  buildDesktopCommandEnv,
  buildWindowsRegistryCommand,
  desktopCommandInfo,
  discoverDshDesktop,
  discoverDshDesktopSync,
  hasDshCommand,
  inspectDeepSeekHarnessIntegration,
  inspectDshTargetsSync,
  isDshInstalled,
  parseDesktopDshCmd,
  probeDshCarrier,
  readDshVersion,
  refreshDshDesktopDiscovery,
  resetWindowsRegistryCache,
  resolveDshCommand,
  resolveDshTargetCarrier,
  resolveDshTargets,
  resolveDshWebTarget,
  resolvePnpmRuntime,
  runCommand,
  runDshCommand,
};
