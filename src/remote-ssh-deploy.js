"use strict";

// ── Remote SSH deploy facade ──
//
// Thin public entrypoint re-exporting the six acyclic subsystem modules under
// src/remote-ssh-deploy/ while preserving every public and __test symbol.

const {
  HOOK_FILES,
  resolveHooksDir,
  verifyLocalHookFiles,
  spawnAndWait,
  buildScpRemoteTarget,
} = require("./remote-ssh-deploy/shared");
const {
  fencedCommand,
  resolveRemoteHome,
  acquireDeployLock,
  releaseDeployLock,
  buildHermesPreflightLines,
  buildClaudePermissionVerifyScript,
  buildOwnershipPreflightScript,
  runOwnershipPreflight,
  buildLegacyMonitorCleanupScript,
  cleanupLegacyMonitor,
  resolveRemoteHermesHome,
  buildRemoteInstallerEnv,
  buildInstallerVerificationCommand,
  buildMonitorVerificationCommand,
} = require("./remote-ssh-deploy/posix-lease");
const {
  probeRemoteCliCapabilities,
  buildWrapperEvidence,
  buildIsolatedWrapper,
  hermesOuterTimeoutMs,
  summarizeHermesTargets,
} = require("./remote-ssh-deploy/isolated-cli");
const { runWindowsDeployOperation } = require("./remote-ssh-deploy/windows-deploy");
const {
  secureDeploy,
  deploy,
  bootstrapIsolatedRuntime,
} = require("./remote-ssh-deploy/posix-deploy");
const {
  hasSecureRemoteOwnership,
  secureMonitorStopCommand,
  secureStartCodexMonitor,
  secureStopCodexMonitor,
  secureUninstallRemoteIntegrations,
  finalizeRetiredRemoteLayout,
  startCodexMonitor,
  stopCodexMonitor,
  uninstallRemoteIntegrations,
} = require("./remote-ssh-deploy/monitor-lifecycle");

module.exports = {
  HOOK_FILES,
  resolveHooksDir,
  verifyLocalHookFiles,
  deploy,
  startCodexMonitor,
  stopCodexMonitor,
  uninstallRemoteIntegrations,
  finalizeRetiredRemoteLayout,
  bootstrapIsolatedRuntime,
  __test: {
    runWindowsDeployOperation,
    spawnAndWait,
    secureDeploy,
    secureStartCodexMonitor,
    secureStopCodexMonitor,
    secureUninstallRemoteIntegrations,
    acquireDeployLock,
    releaseDeployLock,
    buildOwnershipPreflightScript,
    buildClaudePermissionVerifyScript,
    buildHermesPreflightLines,
    resolveRemoteHermesHome,
    hermesOuterTimeoutMs,
    summarizeHermesTargets,
    buildLegacyMonitorCleanupScript,
    buildInstallerVerificationCommand,
    buildMonitorVerificationCommand,
    buildScpRemoteTarget,
    probeRemoteCliCapabilities,
    buildIsolatedWrapper,
    buildWrapperEvidence,
    cleanupLegacyMonitor,
    runOwnershipPreflight,
    buildRemoteInstallerEnv,
    fencedCommand,
    hasSecureRemoteOwnership,
    secureMonitorStopCommand,
    resolveRemoteHome,
  },
};
