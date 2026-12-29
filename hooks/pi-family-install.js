"use strict";

// Shared installer factory for Pi-family extensions (Pi and OMP / oh-my-pi).
//
// Stages the shared sibling modules (pi-family-extension-runtime.js and
// pi-family-extension-core.js) atomically before updating index.ts and the
// agent core file so each installed extension directory is self-contained and
// never breaks an in-flight session. Per-agent wrappers (pi-install.js,
// omp-install.js) preserve their legacy named exports, return shapes, and CLI
// entrypoints.

const fs = require("fs");
const path = require("path");
const childProcess = require("child_process");
const { asarUnpackedPath, writeJsonAtomic } = require("./json-utils");
const { resolveNodeBin, resolveNodeBinAsync } = require("./server-config");

const EXTENSION_DIR_NAME = "clawd-on-desk";
const EXTENSION_FILE = "index.ts";
const RUNTIME_FILE = "pi-family-extension-runtime.js";
const FAMILY_CORE_FILE = "pi-family-extension-core.js";
const SHARED_FILES = Object.freeze([RUNTIME_FILE, FAMILY_CORE_FILE]);
const MARKER_FILE = ".clawd-managed.json";

function resolveSourcePath(fileName, baseDir = __dirname) {
  return asarUnpackedPath(path.resolve(baseDir, fileName));
}

function writeTextAtomic(filePath, text) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${Date.now()}.tmp`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(tmpPath, text, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function fileExists(filePath, fsImpl = fs) {
  try {
    return fsImpl.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function dirExists(dirPath, fsImpl = fs) {
  try {
    return fsImpl.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function readJsonIfPresent(filePath, fsImpl = fs) {
  try {
    const raw = fsImpl.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isManagedMarkerFor(integrationId, value) {
  return !!(
    value &&
    value.app === "clawd-on-desk" &&
    value.integration === integrationId &&
    value.managed === true
  );
}

function buildMarkerFor(integrationId) {
  return {
    app: "clawd-on-desk",
    integration: integrationId,
    managed: true,
    version: 1,
    installedAt: new Date().toISOString(),
  };
}

function commandExists(command, args, options = {}) {
  const execFileSync = options.execFileSync || childProcess.execFileSync;
  try {
    const timeout = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 1500;
    const raw = execFileSync(command, args, {
      encoding: "utf8",
      timeout,
      windowsHide: true,
    });
    return String(raw || "").trim().length > 0;
  } catch {
    return false;
  }
}

function executableExists(filePath, platform, accessSync = fs.accessSync) {
  try {
    accessSync(filePath, platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function hasCliCommand(commandName, overrideOptionKey, options = {}) {
  if (typeof options[overrideOptionKey] === "boolean") return options[overrideOptionKey];
  if (typeof options[overrideOptionKey] === "function") return !!options[overrideOptionKey]();

  const platform = options.platform || process.platform;
  const accessSync = options.accessSync || fs.accessSync;
  const execFileSync = options.execFileSync || childProcess.execFileSync;
  const nodeBin = Object.prototype.hasOwnProperty.call(options, "nodeBin")
    ? options.nodeBin
    : resolveNodeBin({ platform, execFileSync, accessSync });

  if (nodeBin && nodeBin !== "node") {
    const nodeDir = path.dirname(nodeBin);
    const candidates =
      platform === "win32"
        ? [`${commandName}.cmd`, `${commandName}.exe`, `${commandName}.ps1`]
        : [commandName];
    if (
      candidates.some((name) => executableExists(path.join(nodeDir, name), platform, accessSync))
    ) {
      return true;
    }
  }

  if (platform === "win32") {
    return commandExists("where", [commandName], { execFileSync });
  }

  for (const shell of ["/bin/zsh", "/bin/bash"]) {
    if (commandExists(shell, ["-lic", `command -v ${commandName}`], { execFileSync })) return true;
  }
  return commandExists("sh", ["-lc", `command -v ${commandName}`], { execFileSync });
}

function commandExistsAsync(command, args, options = {}) {
  const execFile =
    options.execFile ||
    ((cmd, cmdArgs, execOptions) =>
      new Promise((resolve, reject) => {
        childProcess.execFile(cmd, cmdArgs, execOptions, (err, stdout, stderr) => {
          if (err) reject(err);
          else resolve({ stdout, stderr });
        });
      }));
  const timeout = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 1500;
  return Promise.resolve()
    .then(() =>
      execFile(command, args, {
        encoding: "utf8",
        timeout,
        windowsHide: true,
      })
    )
    .then((out) => {
      const raw =
        typeof out === "string" ? out : out && typeof out.stdout === "string" ? out.stdout : "";
      return String(raw || "").trim().length > 0;
    })
    .catch(() => false);
}

async function executableExistsAsync(
  filePath,
  platform,
  access = fs.promises.access.bind(fs.promises)
) {
  try {
    await access(filePath, platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function hasCliCommandAsync(commandName, overrideOptionKey, options = {}) {
  if (typeof options[overrideOptionKey] === "boolean") return options[overrideOptionKey];
  if (typeof options[overrideOptionKey] === "function")
    return !!(await options[overrideOptionKey]());

  const platform = options.platform || process.platform;
  const access = options.access || fs.promises.access.bind(fs.promises);
  const execFile = options.execFile;
  const nodeBin = Object.prototype.hasOwnProperty.call(options, "nodeBin")
    ? options.nodeBin
    : await resolveNodeBinAsync({ platform, execFile, access });

  if (nodeBin && nodeBin !== "node") {
    const nodeDir = path.dirname(nodeBin);
    const candidates =
      platform === "win32"
        ? [`${commandName}.cmd`, `${commandName}.exe`, `${commandName}.ps1`]
        : [commandName];
    for (const name of candidates) {
      if (await executableExistsAsync(path.join(nodeDir, name), platform, access)) {
        return true;
      }
    }
  }

  if (platform === "win32") {
    return await commandExistsAsync("where", [commandName], {
      execFile,
      timeoutMs: options.timeoutMs,
    });
  }

  for (const shell of ["/bin/zsh", "/bin/bash"]) {
    if (
      await commandExistsAsync(shell, ["-lic", `command -v ${commandName}`], {
        execFile,
        timeoutMs: options.timeoutMs,
      })
    ) {
      return true;
    }
  }
  return await commandExistsAsync("sh", ["-lc", `command -v ${commandName}`], {
    execFile,
    timeoutMs: options.timeoutMs,
  });
}

function makePiFamilyInstaller(config) {
  const {
    integrationId,
    displayName,
    commandName,
    commandAvailableOption,
    notFoundReason,
    extensionSourceFile,
    coreFile,
    resolveParentDir,
    resolveExtensionDir,
    beforeInstall,
  } = config;

  function isManagedMarker(value) {
    return isManagedMarkerFor(integrationId, value);
  }

  function buildMarker() {
    return buildMarkerFor(integrationId);
  }

  function hasCommand(options = {}) {
    return hasCliCommand(commandName, commandAvailableOption, options);
  }

  function hasCommandAsync(options = {}) {
    return hasCliCommandAsync(commandName, commandAvailableOption, options);
  }

  function readSourceFiles(options = {}) {
    const sourceDir = options.sourceDir || __dirname;
    const runtimePath = options.runtimeSourcePath || resolveSourcePath(RUNTIME_FILE, sourceDir);
    const familyCorePath =
      options.familyCoreSourcePath || resolveSourcePath(FAMILY_CORE_FILE, sourceDir);
    const extensionPath =
      options.extensionSourcePath || resolveSourcePath(extensionSourceFile, sourceDir);
    const corePath = options.coreSourcePath || resolveSourcePath(coreFile, sourceDir);
    return {
      runtimePath,
      familyCorePath,
      extensionPath,
      corePath,
      runtimeText: fs.readFileSync(runtimePath, "utf8"),
      familyCoreText: fs.readFileSync(familyCorePath, "utf8"),
      extensionText: fs.readFileSync(extensionPath, "utf8"),
      coreText: fs.readFileSync(corePath, "utf8"),
    };
  }

  function finishExtensionRegistration(
    options,
    fsImpl,
    parentDir,
    extensionDir,
    markerPath,
    runtimePath,
    familyCorePath,
    extensionPath,
    corePath
  ) {
    if (typeof beforeInstall === "function") {
      const earlyResult = beforeInstall({
        options,
        fsImpl,
        parentDir,
        extensionDir,
        markerPath,
        isManagedMarker,
      });
      if (earlyResult) return earlyResult;
    }

    const extensionExists = dirExists(extensionDir, fsImpl);
    if (extensionExists && !isManagedMarker(readJsonIfPresent(markerPath, fsImpl))) {
      if (!options.silent) {
        console.log(`Clawd: ${extensionDir} exists but is not Clawd-managed - skipping`);
      }
      return {
        installed: false,
        skipped: true,
        updated: false,
        reason: "unmanaged-existing-extension",
        extensionDir,
      };
    }

    const { runtimeText, familyCoreText, extensionText, coreText } = readSourceFiles(options);
    const previousRuntime = fileExists(runtimePath, fsImpl)
      ? fsImpl.readFileSync(runtimePath, "utf8")
      : null;
    const previousFamilyCore = fileExists(familyCorePath, fsImpl)
      ? fsImpl.readFileSync(familyCorePath, "utf8")
      : null;
    const previousExtension = fileExists(extensionPath, fsImpl)
      ? fsImpl.readFileSync(extensionPath, "utf8")
      : null;
    const previousCore = fileExists(corePath, fsImpl)
      ? fsImpl.readFileSync(corePath, "utf8")
      : null;
    const updated =
      previousRuntime !== runtimeText ||
      previousFamilyCore !== familyCoreText ||
      previousExtension !== extensionText ||
      previousCore !== coreText;

    fsImpl.mkdirSync(extensionDir, { recursive: true });
    // Stage shared sibling modules before updating index.ts and the agent core
    // so an in-flight session never resolves missing sibling imports.
    writeTextAtomic(runtimePath, runtimeText);
    writeTextAtomic(familyCorePath, familyCoreText);
    writeTextAtomic(extensionPath, extensionText);
    writeTextAtomic(corePath, coreText);
    writeJsonAtomic(markerPath, buildMarker());

    if (!options.silent) {
      console.log(`Clawd ${displayName} extension -> ${extensionDir}`);
      console.log(updated ? "  Installed or updated" : "  Already up to date");
    }

    return { installed: true, skipped: false, updated, extensionDir };
  }

  function registerExtension(options = {}) {
    const fsImpl = options.fs || fs;
    const parentDir = resolveParentDir(options);
    const extensionDir = resolveExtensionDir(options);
    const markerPath = path.join(extensionDir, MARKER_FILE);
    const runtimePath = path.join(extensionDir, RUNTIME_FILE);
    const familyCorePath = path.join(extensionDir, FAMILY_CORE_FILE);
    const extensionPath = path.join(extensionDir, EXTENSION_FILE);
    const corePath = path.join(extensionDir, coreFile);

    const parentExists = dirExists(parentDir, fsImpl);
    if (!parentExists && !hasCommand(options)) {
      if (!options.silent) {
        console.log(
          `Clawd: ${displayName} not found - skipping ${displayName} extension registration`
        );
      }
      return {
        installed: false,
        skipped: true,
        updated: false,
        reason: notFoundReason,
        extensionDir,
      };
    }

    return finishExtensionRegistration(
      options,
      fsImpl,
      parentDir,
      extensionDir,
      markerPath,
      runtimePath,
      familyCorePath,
      extensionPath,
      corePath
    );
  }

  async function registerExtensionAsync(options = {}) {
    const fsImpl = options.fs || fs;
    const parentDir = resolveParentDir(options);
    const extensionDir = resolveExtensionDir(options);
    const markerPath = path.join(extensionDir, MARKER_FILE);
    const runtimePath = path.join(extensionDir, RUNTIME_FILE);
    const familyCorePath = path.join(extensionDir, FAMILY_CORE_FILE);
    const extensionPath = path.join(extensionDir, EXTENSION_FILE);
    const corePath = path.join(extensionDir, coreFile);

    const parentExists = dirExists(parentDir, fsImpl);
    if (!parentExists && !(await hasCommandAsync(options))) {
      if (!options.silent) {
        console.log(
          `Clawd: ${displayName} not found - skipping ${displayName} extension registration`
        );
      }
      return {
        installed: false,
        skipped: true,
        updated: false,
        reason: notFoundReason,
        extensionDir,
      };
    }

    return finishExtensionRegistration(
      options,
      fsImpl,
      parentDir,
      extensionDir,
      markerPath,
      runtimePath,
      familyCorePath,
      extensionPath,
      corePath
    );
  }

  function unregisterExtension(options = {}) {
    const fsImpl = options.fs || fs;
    const extensionDir = resolveExtensionDir(options);
    const markerPath = path.join(extensionDir, MARKER_FILE);
    const marker = readJsonIfPresent(markerPath, fsImpl);
    if (!dirExists(extensionDir, fsImpl)) {
      if (!options.silent) console.log(`Clawd: ${displayName} extension is not installed`);
      return { removed: false, skipped: true, reason: "missing", extensionDir };
    }
    if (!isManagedMarker(marker)) {
      if (!options.silent)
        console.log(`Clawd: ${extensionDir} is not Clawd-managed - skipping uninstall`);
      return {
        removed: false,
        skipped: true,
        reason: "unmanaged-existing-extension",
        extensionDir,
      };
    }
    fsImpl.rmSync(extensionDir, { recursive: true, force: true });
    if (!options.silent)
      console.log(`Clawd: removed ${displayName} extension from ${extensionDir}`);
    return { removed: true, skipped: false, extensionDir };
  }

  return {
    buildMarker,
    hasCommand,
    hasCommandAsync,
    isManagedMarker,
    readSourceFiles,
    registerExtension,
    registerExtensionAsync,
    unregisterExtension,
  };
}

module.exports = {
  EXTENSION_DIR_NAME,
  EXTENSION_FILE,
  FAMILY_CORE_FILE,
  MARKER_FILE,
  RUNTIME_FILE,
  SHARED_FILES,
  buildMarkerFor,
  commandExists,
  commandExistsAsync,
  dirExists,
  executableExists,
  executableExistsAsync,
  fileExists,
  hasCliCommand,
  hasCliCommandAsync,
  isManagedMarkerFor,
  makePiFamilyInstaller,
  readJsonIfPresent,
  resolveSourcePath,
  writeTextAtomic,
};
