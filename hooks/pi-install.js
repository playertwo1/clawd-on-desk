#!/usr/bin/env node
"use strict";

const os = require("os");
const path = require("path");
const {
  EXTENSION_DIR_NAME,
  EXTENSION_FILE,
  FAMILY_CORE_FILE,
  MARKER_FILE,
  RUNTIME_FILE,
  SHARED_FILES,
  makePiFamilyInstaller,
  resolveSourcePath,
  writeTextAtomic,
} = require("./pi-family-install");

const CORE_FILE = "pi-extension-core.js";
const DEFAULT_PARENT_DIR = path.join(os.homedir(), ".pi", "agent");
const DEFAULT_EXTENSIONS_DIR = path.join(DEFAULT_PARENT_DIR, "extensions");
const DEFAULT_EXTENSION_DIR = path.join(DEFAULT_EXTENSIONS_DIR, EXTENSION_DIR_NAME);

function resolveExtensionDir(options = {}) {
  return (
    options.extensionDir ||
    path.join(options.parentDir || DEFAULT_PARENT_DIR, "extensions", EXTENSION_DIR_NAME)
  );
}

const installer = makePiFamilyInstaller({
  integrationId: "pi",
  displayName: "Pi",
  commandName: "pi",
  commandAvailableOption: "piCommandAvailable",
  notFoundReason: "pi-not-found",
  extensionSourceFile: "pi-extension.ts",
  coreFile: CORE_FILE,
  resolveParentDir: (options = {}) => options.parentDir || DEFAULT_PARENT_DIR,
  resolveExtensionDir,
});

module.exports = {
  CORE_FILE,
  DEFAULT_EXTENSION_DIR,
  DEFAULT_EXTENSIONS_DIR,
  DEFAULT_PARENT_DIR,
  EXTENSION_DIR_NAME,
  EXTENSION_FILE,
  FAMILY_CORE_FILE,
  MARKER_FILE,
  RUNTIME_FILE,
  SHARED_FILES,
  buildMarker: installer.buildMarker,
  hasPiCommand: installer.hasCommand,
  hasPiCommandAsync: installer.hasCommandAsync,
  isManagedMarker: installer.isManagedMarker,
  registerPiExtension: installer.registerExtension,
  registerPiExtensionAsync: installer.registerExtensionAsync,
  resolveExtensionDir,
  resolveSourcePath,
  unregisterPiExtension: installer.unregisterExtension,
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
