#!/usr/bin/env node
"use strict";

// Thin facade and dual local/remote CLI entrypoint for DeepSeek Harness integration.

const { acknowledgeDshNotice, readDshNotices } = require("./dsh-notices");
const {
  BRIDGE_PACKAGE_NAME,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_SOURCE_FILES,
  DESKTOP_PROFILE_NAME,
  DSH_DESKTOP_VERSION_TIMEOUT_MS,
  DSH_NPM_VERSION_TIMEOUT_MS,
  DSH_RESTART_HINT,
  DSH_RESULT_SCHEMA_VERSION,
  DSH_RESULT_SENTINEL,
  DSH_VERSION_FAMILIES,
  DSH_WRITE_TIMEOUT_MS,
  MANAGED_OWNER,
  PREFERRED_DSH_CONTRACT,
  SUPPORTED_DSH_RANGE,
  SUPPORTED_DSH_VERSION,
  VERIFIED_DSH_ARTIFACT,
  VERIFIED_DSH_ARTIFACTS,
  VERIFIED_DSH_ARTIFACT_INTEGRITY,
  WEB_PROFILE_NAME,
  buildManualDshCommand,
  compareDshVersions,
  compareVersions,
  computeExpectedSourceHashesSync,
  dependencySourcePath,
  digestBridgeFiles,
  dshCommandPathsSync,
  dshContractForMarker,
  dshContractForVersion,
  dshFamilyForVersion,
  dshMarkerIdentity,
  dshTargetContract,
  extractDshVersionToken,
  freezeDshOperationOptions,
  hashBridgeDirectorySync,
  healthFingerprint,
  inspectionLatchPath,
  isSupportedDshVersion,
  manualGenerationReferencePath,
  normalizeDshProfileName,
  packagePath,
  parseDshInstallerResult,
  parseDshVersion,
  parseStrictDshVersion,
  readSourceBundle,
  repairOperationPath,
  resolveBridgeSourceDir,
  resolveCanonicalDshHome,
  resolveDshHome,
  resolveDshInstallRootSync,
  resolveDshProfileDir,
  resolveManagedRoot,
  supportedDshRangeLabel,
} = require("./dsh-contracts");
const {
  acquireMutationLock,
  cleanUnreferencedGenerations,
  clearInspectionLatch,
  clearRepairOperation,
  discardCreatedGenerationIfUnreferenced,
  enqueueMutation,
  inspectDeepSeekHarnessDiskSync,
  isGenerationReferenced,
  promoteGeneration,
  readInspectionLatch,
  readInspectionLatchSync,
  readManualGenerationReference,
  readManualGenerationReferenceSync,
  readRepairOperation,
  unlinkManagedProfileResidue,
  writeRepairOperation,
} = require("./dsh-state");
const {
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
} = require("./dsh-discovery");
const {
  syncDeepSeekHarnessIntegration,
  uninstallDeepSeekHarnessBridge,
} = require("./dsh-lifecycle");
const {
  canonicalRemoteDeployment,
  clearRemoteInspectionLatchForDeployment,
  inspectRemoteDeepSeekHarnessDeployment,
  inspectRemoteDshProfile,
  installRemoteDeepSeekHarnessDeployment,
  isRemoteCliInvocation,
  isRemoteGenerationLocation,
  normalizeRemoteDeployment,
  parseRemoteCliArgs,
  promoteRemoteGeneration,
  readRemoteDeploymentRecord,
  remoteCliOptions,
  remoteGenerationId,
  remoteInstallRoots,
  remoteResidueGenerationCheck,
  runRemoteCli,
  uninstallOwnedRemoteDeepSeekHarnessDeployment,
  writeRemoteDeploymentRecord,
} = require("./dsh-remote-deploy");

// Read the persisted notices for both profiles, for the Settings page.
async function readDeepSeekHarnessNotices(options = {}) {
  const frozen = freezeDshOperationOptions(options);
  const managedRoot = resolveManagedRoot(frozen);
  const web = await readDshNotices(managedRoot, WEB_PROFILE_NAME);
  const desktop = await readDshNotices(managedRoot, DESKTOP_PROFILE_NAME);
  const out = { web: web.notices, desktop: desktop.notices };
  if (web.error || desktop.error) out.errors = { web: web.error, desktop: desktop.error };
  return out;
}

// Acknowledge one notice by id. Serialized with the operation writes so the two
// never clobber each other's notice file.
async function acknowledgeDeepSeekHarnessNotice(options = {}, { profile, id } = {}) {
  const name = normalizeDshProfileName(profile);
  return enqueueMutation(async () => {
    const frozen = freezeDshOperationOptions(options);
    const managedRoot = resolveManagedRoot(frozen);
    const result = await acknowledgeDshNotice(managedRoot, name, id);
    return { found: result.found === true, ...(result.error ? { error: result.error } : {}) };
  });
}

function installDeepSeekHarnessBridge(options = {}) {
  return syncDeepSeekHarnessIntegration({ ...options, operation: options.operation || "install" });
}

function registerDeepSeekHarness(options = {}) {
  return syncDeepSeekHarnessIntegration(options);
}

async function unregisterDeepSeekHarness(options = {}) {
  const result = await uninstallDeepSeekHarnessBridge(options);
  if (result.status === "error") return result;
  if (result.status === "ok") {
    // An idempotent "nothing registered" ok must not count as a removal for
    // the About cleanup pass, which sums removed entries across repeats.
    const removed = result.removed === true;
    return { ...result, removed, skipped: !removed };
  }
  return { ...result, removed: false, skipped: true };
}

async function isBridgeInstalled(options = {}) {
  return (await inspectDeepSeekHarnessIntegration(options)).status === "healthy";
}

module.exports = {
  BRIDGE_PACKAGE_NAME,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_SOURCE_FILES,
  DSH_RESTART_HINT,
  DSH_RESULT_SCHEMA_VERSION,
  DSH_RESULT_SENTINEL,
  DSH_VERSION_FAMILIES,
  MANAGED_OWNER,
  PREFERRED_DSH_CONTRACT,
  SUPPORTED_DSH_RANGE,
  SUPPORTED_DSH_VERSION,
  VERIFIED_DSH_ARTIFACT,
  VERIFIED_DSH_ARTIFACT_INTEGRITY,
  VERIFIED_DSH_ARTIFACTS,
  WEB_PROFILE_NAME,
  DESKTOP_PROFILE_NAME,
  dshContractForMarker,
  dshContractForVersion,
  dshFamilyForVersion,
  dshTargetContract,
  isSupportedDshVersion,
  supportedDshRangeLabel,
  dshCommandPathsSync,
  discoverDshDesktopSync,
  discoverDshDesktop,
  refreshDshDesktopDiscovery,
  desktopCommandInfo,
  probeDshCarrier,
  hasDshCommand,
  installDeepSeekHarnessBridge,
  inspectDeepSeekHarnessDiskSync,
  inspectDeepSeekHarnessIntegration,
  inspectDshTargetsSync,
  resolveDshTargets,
  installRemoteDeepSeekHarnessDeployment,
  inspectRemoteDeepSeekHarnessDeployment,
  uninstallOwnedRemoteDeepSeekHarnessDeployment,
  parseDshInstallerResult,
  clearRemoteInspectionLatchForDeployment,
  readDeepSeekHarnessNotices,
  acknowledgeDeepSeekHarnessNotice,
  isBridgeInstalled,
  isDshInstalled,
  registerDeepSeekHarness,
  resolveBridgeSourceDir,
  resolveDshCommand,
  resolveDshHome,
  resolveDshInstallRootSync,
  resolveDshProfileDir,
  resolveManagedRoot,
  runDshCommand,
  syncDeepSeekHarnessIntegration,
  unregisterDeepSeekHarness,
  uninstallDeepSeekHarnessBridge,
  __test: {
    acquireMutationLock,
    cleanUnreferencedGenerations,
    compareVersions,
    discardCreatedGenerationIfUnreferenced,
    hashBridgeDirectorySync,
    healthFingerprint,
    inspectionLatchPath,
    clearInspectionLatch,
    readInspectionLatch,
    readInspectionLatchSync,
    isGenerationReferenced,
    unlinkManagedProfileResidue,
    dependencySourcePath,
    isRemoteGenerationLocation,
    remoteResidueGenerationCheck,
    manualGenerationReferencePath,
    readManualGenerationReference,
    readManualGenerationReferenceSync,
    discoverDshDesktopSync,
    discoverDshDesktop,
    refreshDshDesktopDiscovery,
    desktopCommandInfo,
    probeDshCarrier,
    parseDesktopDshCmd,
    buildDesktopCommandEnv,
    buildWindowsRegistryCommand,
    resetWindowsRegistryCache,
    resolvePnpmRuntime,
    readDshVersion,
    resolveDshTargetCarrier,
    resolveDshWebTarget,
    repairOperationPath,
    readRepairOperation,
    writeRepairOperation,
    clearRepairOperation,
    DSH_WINDOWS_REGISTRY_SCRIPT,
    DSH_WRITE_TIMEOUT_MS,
    DSH_NPM_VERSION_TIMEOUT_MS,
    DSH_DESKTOP_VERSION_TIMEOUT_MS,
    inspectDshTargetsSync,
    resolveDshTargets,
    buildManualDshCommand,
    computeExpectedSourceHashesSync,
    digestBridgeFiles,
    dshContractForMarker,
    dshContractForVersion,
    dshFamilyForVersion,
    dshMarkerIdentity,
    dshTargetContract,
    compareDshVersions,
    extractDshVersionToken,
    isSupportedDshVersion,
    parseStrictDshVersion,
    resolveCanonicalDshHome,
    packagePath,
    parseDshVersion,
    promoteGeneration,
    readSourceBundle,
    runCommand,
    supportedDshRangeLabel,
    canonicalRemoteDeployment,
    normalizeRemoteDeployment,
    remoteGenerationId,
    remoteInstallRoots,
    promoteRemoteGeneration,
    readRemoteDeploymentRecord,
    writeRemoteDeploymentRecord,
    inspectRemoteDshProfile,
    parseRemoteCliArgs,
    isRemoteCliInvocation,
    remoteCliOptions,
    runRemoteCli,
    clearRemoteInspectionLatchForDeployment,
  },
};

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (isRemoteCliInvocation(argv)) {
    // Every argument is validated before the first write, so a typo cannot
    // fall through to the legacy local installer.
    const parsed = parseRemoteCliArgs(argv);
    if (parsed.errors.length) {
      for (const error of parsed.errors) console.error(error);
      process.exitCode = 1;
    } else {
      runRemoteCli(parsed)
        .then((code) => {
          process.exitCode = code;
        })
        .catch((err) => {
          console.error(err && err.message ? err.message : err);
          process.exitCode = 1;
        });
    }
  } else {
    const uninstall = argv.includes("--uninstall") || argv.includes("--uninstall-bridge");
    const operation = argv.includes("--repair") ? "explicit-repair" : "install";
    Promise.resolve(
      uninstall
        ? unregisterDeepSeekHarness({ silent: false })
        : syncDeepSeekHarnessIntegration({ silent: false, operation })
    )
      .then((result) => {
        if (result && result.status === "error") {
          console.error(result.message || result.reason || "DeepSeek Harness integration failed");
          process.exitCode = 1;
        }
      })
      .catch((err) => {
        console.error(err && err.message ? err.message : err);
        process.exitCode = 1;
      });
  }
}
