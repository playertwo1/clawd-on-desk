"use strict";

// DeepSeek Harness local profile repair, sync, uninstall, diagnostics, and notice application.

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const { applyDshNoticeOutcome } = require("./dsh-notices");
const {
  BRIDGE_PACKAGE_NAME,
  DESKTOP_PROFILE_NAME,
  MANAGED_OWNER,
  MANIFEST_FILE,
  PREFERRED_DSH_FAMILY,
  REPAIR_OPERATION_SCHEMA_VERSION,
  WEB_PROFILE_NAME,
  buildManualDshCommand,
  compareVersions,
  dshCleanupPausedWarning,
  dshContractForMarker,
  dshDiagnoseMessage,
  dshFailureWarning,
  dshFamilyForVersion,
  dshMarkerIdentity,
  dshNoticeOutcome,
  dshOutcome,
  dshOwnershipFailureResult,
  dshRegistrationAfterFromTarget,
  dshSuccessMessage,
  dshTargetContract,
  dshTargetsMap,
  dshUninstallConclusionFields,
  dshUnsupportedVersionResult,
  exists,
  freezeDshOperationOptions,
  healthFingerprint,
  inspectResolvedPackage,
  inspectionLatchResult,
  isIntactManaged,
  isManagedGenerationRecord,
  isSupportedDshVersion,
  isUnknownCommandResult,
  managedProfileRemovalResidueResult,
  manualGenerationReferenceResult,
  pluginDisabledInDshResult,
  readFileStateHash,
  readJson,
  readSourceBundle,
  repairNeedsInspectionResult,
  repairOperationPath,
  repairRecordResult,
  resolveDshHome,
  resolveDshProfileDir,
  resolveManagedRoot,
  sourceClawdVersion,
  summarizeDshInstallResults,
  supportedDshRangeLabel,
} = require("./dsh-contracts");
const {
  acquireMutationLock,
  cleanUnreferencedGenerations,
  clearInspectionLatch,
  clearManualGenerationReference,
  clearRepairOperation,
  discardCreatedGenerationIfUnreferenced,
  enqueueMutation,
  hasMutableManagedState,
  listManagedProfileRemovalResidues,
  managedProfileRemovalResidueHealth,
  promoteGeneration,
  readInspectionLatch,
  readManualGenerationReference,
  readRepairOperation,
  unlinkManagedProfileResidue,
  writeInspectionLatch,
  writeManualGenerationReference,
  writeRepairOperation,
} = require("./dsh-state");
const {
  discoverDshDesktop,
  discoverDshDesktopSync,
  inspectDeepSeekHarnessIntegration,
  inspectDshTargetsSync,
  isDshInstalled,
  readDshVersion,
  resolveDshTargets,
  resolvePnpmRuntime,
  runDshCommand,
} = require("./dsh-discovery");

async function cleanLockedManagedProfileResidue(locked, commandInfo, lockedLatch, options = {}) {
  // An invalid/unreadable record is itself pausing shared cleanup; stop before
  // unlinking anything, or the cleanup would lift its own pause.
  if (lockedLatch && lockedLatch.invalid) return inspectionLatchResult(lockedLatch);
  const cleanup = await unlinkManagedProfileResidue(locked, options);
  if (!cleanup.removed) {
    await writeInspectionLatch("plugin-remove-residue-cleanup-failed", cleanup.reason, options);
    return {
      status: "error",
      reason: "inspection-required",
      healthReason: locked.status,
      cleanupReason: cleanup.reason,
      residuePath: cleanup.residuePath || null,
      message: "The DSH profile retains a managed package link that could not be safely removed",
      manualInspectionRequired: true,
    };
  }
  const recovered = await inspectDeepSeekHarnessIntegration({ ...options, commandInfo });
  if (recovered.status !== "absent" && recovered.status !== "profile-missing") {
    await writeInspectionLatch("plugin-remove-verification-failed", recovered.status, options);
    return {
      status: "error",
      reason: "inspection-required",
      healthReason: recovered.status,
      message: "The DSH profile still resolves the managed bridge after exact link cleanup",
      manualInspectionRequired: true,
    };
  }
  // manual reference is web-owned, so residue cleanup on desktop never touches it.
  if ((options.profile || WEB_PROFILE_NAME) === WEB_PROFILE_NAME) {
    await clearManualGenerationReference(options);
  }
  // Clear this side's resolved latch and record first, so they do not pause the
  // shared cleanup they themselves just satisfied.
  if (lockedLatch) await clearInspectionLatch(options);
  // Registration is gone, so a pending repair record no longer protects anything.
  try {
    await clearRepairOperation(options);
  } catch {}
  const generationCleanup = await cleanUnreferencedGenerations(null, options);
  const warning = dshCleanupPausedWarning(generationCleanup);
  return {
    status: "ok",
    removed: true,
    updated: true,
    ...(warning ? { warnings: [warning] } : {}),
  };
}

// A real `dsh plugin remove` deletes the dependency and bundle row but leaves
// the profile-local link behind (a symlink on macOS, a junction on Windows). It
// is Clawd's exact link, so clear it and let the caller re-inspect; anything
// that is not our exact link stays as reportable state.
async function clearRepairResidualLink(health, options = {}) {
  if (!health || health.status !== "managed-residue") return false;
  const cleanup = await unlinkManagedProfileResidue(health, options);
  return cleanup.removed === true;
}

// Classify the record target's marker with lstat, not a following read: only a
// marker node that truly does not exist means the record is stale. Anything
// else (bad JSON, foreign owner, unreadable, symlink/non-file) is an anomaly a
// fresh generation must not silently decide for.
async function inspectRepairTargetMarker(generationDir) {
  // Look at the target directory itself before its marker. A path below a
  // non-directory is ENOENT on Windows and ENOTDIR on POSIX, so a marker-only
  // lookup would read a file-shaped target as "record is stale" on Windows and
  // silently fall back to a fresh generation. Only a directory can hold a
  // marker; a file, symlink or junction is an anomaly.
  let dirStat;
  try {
    dirStat = await fsp.lstat(generationDir);
  } catch (err) {
    return err && err.code === "ENOENT" ? "missing" : "unreadable";
  }
  if (!dirStat.isDirectory()) return "invalid";
  const markerPath = path.join(generationDir, MANIFEST_FILE);
  let stat;
  try {
    stat = await fsp.lstat(markerPath);
  } catch (err) {
    return err && err.code === "ENOENT" ? "missing" : "unreadable";
  }
  if (!stat.isFile() || (typeof stat.isSymbolicLink === "function" && stat.isSymbolicLink())) {
    return "invalid";
  }
  let raw;
  try {
    raw = await fsp.readFile(markerPath, "utf8");
  } catch (err) {
    return err && err.code === "ENOENT" ? "missing" : "unreadable";
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
  } catch {
    return "invalid";
  }
  return parsed && parsed.owner === MANAGED_OWNER ? "present" : "invalid";
}

// Fully verify a managed generation before it is used as a repair target. The
// operation record only points at a candidate; an unverified or corrupt one
// must not authorize the destructive remove. Reuses the same marker/ownership/
// hash checks as the generation-integrity classification.
async function verifyRepairTargetGeneration(generationDir, bundleHash, contract, options = {}) {
  if (!generationDir || !bundleHash || !contract) return false;
  const record = await inspectResolvedPackage(
    path.join(generationDir, "package.json"),
    "repair-target"
  );
  if (!record || !record.clawdManifest) return false;
  if (record.clawdManifest.owner !== MANAGED_OWNER) return false;
  if (record.clawdManifest.bundleHash !== bundleHash) return false;
  if (!isIntactManaged(record)) return false;
  if (!isManagedGenerationRecord(record, resolveManagedRoot(options), options)) return false;
  const markerContract = dshContractForMarker(record.clawdManifest);
  return !!markerContract && markerContract.supportedDshRange === contract.supportedDshRange;
}

// Explicit two-step repair for a plugin DSH disabled (dependency present, bundle
// entry missing). Upstream add never re-enables an existing dependency, so the
// plugin must be removed first. All steps run under the caller's mutation lock.
async function repairDisabledDshProfile(options, scoped, locked, record, runtime) {
  const profile = scoped.profile;
  const { commandInfo, pnpmRuntime, silent, hostVersion } = runtime;

  // The per-target latch is only checked by the ordinary sync path after this
  // repair is dispatched. Read it here so an invalid/unreadable record stops
  // before the first command, staging, or cleanup. It is already pausing shared
  // cleanup, and we cannot prove a broken node is ours.
  const lockedLatch = await readInspectionLatch(scoped);
  if (lockedLatch && lockedLatch.invalid) return inspectionLatchResult(lockedLatch);

  // Recompute the target contract from the current host version on every resume.
  const family = dshFamilyForVersion(hostVersion);
  if (!family) {
    return {
      status: "error",
      reason: "version-unsupported",
      message: `DeepSeek Harness ${hostVersion || "unknown"} is unsupported; this bridge supports ${supportedDshRangeLabel()}`,
      detectedVersion: hostVersion,
      supportedRange: supportedDshRangeLabel(),
    };
  }
  const contract = dshTargetContract(family, hostVersion);
  const bundle = await readSourceBundle({ ...scoped, contract });
  const generation = await promoteGeneration(bundle, {
    ...options,
    contract,
    dshVersion: hostVersion,
  });
  let targetBundleHash = generation.bundleHash;
  let targetGenerationDir = generation.generationDir;
  if (record) {
    const recordFamily = dshFamilyForVersion(record.hostVersion);
    if (recordFamily && recordFamily.family !== family.family) {
      return {
        status: "error",
        reason: "version-unsupported",
        message: `The pending DeepSeek Harness repair targets ${record.hostVersion || "unknown"}; this host is ${hostVersion || "unknown"}`,
        detectedVersion: hostVersion,
        expectedVersion: record.hostVersion,
        supportedRange: supportedDshRangeLabel(),
      };
    }
    // The record's target is only a candidate. Only a marker node that truly
    // does not exist makes the record stale (then fall through to the
    // generation this run prepared from the current source). A marker that
    // exists but is corrupt, foreign, unreadable or otherwise not our valid
    // record means the recorded target is in an unclear state; a fresh
    // generation must not decide for it, so stop before any command.
    const markerState = await inspectRepairTargetMarker(record.targetGenerationDir);
    if (markerState === "invalid" || markerState === "unreadable") {
      return repairNeedsInspectionResult(scoped, `repair-target-marker-${markerState}`);
    }
    if (markerState === "present") {
      if (
        !(await verifyRepairTargetGeneration(
          record.targetGenerationDir,
          record.targetBundleHash,
          contract,
          options
        ))
      ) {
        return repairNeedsInspectionResult(scoped, "repair-target-integrity-failed");
      }
      targetBundleHash = record.targetBundleHash;
      targetGenerationDir = record.targetGenerationDir;
    }
  }
  // Whatever we removed for must itself be intact; otherwise do not touch DSH.
  if (
    !(await verifyRepairTargetGeneration(targetGenerationDir, targetBundleHash, contract, options))
  ) {
    return repairNeedsInspectionResult(scoped, "repair-target-integrity-failed");
  }
  const carrierKind = commandInfo && commandInfo.kind === "desktop" ? "desktop" : "npm";

  // A previous remove (upstream or a prior attempt) can leave our exact profile
  // link behind. It is ours, not damage: clear it and re-inspect so the repair
  // can continue instead of stopping for a human.
  let work = locked;
  if (await clearRepairResidualLink(work, scoped)) {
    work = await inspectDeepSeekHarnessIntegration({ ...scoped, commandInfo });
  }

  const depsGone = work.status === "absent" || work.status === "profile-missing";
  // The profile-local copy still carries our marker even when the source
  // generation directory is gone; that is ours, not a foreign package.
  const profileOwnedMarker = !!(work.profileResolved && isIntactManaged(work.profileResolved));
  const ourRegistrationPresent = (work.owned && !!work.marker) || profileOwnedMarker;
  const isIncomplete = ourRegistrationPresent && work.status === "profile-entry-incomplete";
  const foreignOrConflicting =
    work.status === "profile-entry-foreign-or-conflicting" && !profileOwnedMarker;
  const damagedOrUnclear =
    ourRegistrationPresent &&
    !isIncomplete &&
    work.status !== "healthy" &&
    work.status !== "profile-entry-foreign-or-conflicting";
  const healthyTarget =
    work.status === "healthy" &&
    work.owned &&
    work.marker &&
    work.marker.bundleHash === targetBundleHash;

  // "Already healthy and exactly the recorded target" converges without touching DSH.
  if (healthyTarget) {
    const latch = await readInspectionLatch(scoped);
    if (latch && latch.invalid) return inspectionLatchResult(latch);
    try {
      await clearRepairOperation(scoped);
    } catch {}
    if (latch) await clearInspectionLatch(scoped);
    await cleanUnreferencedGenerations(targetBundleHash, options);
    return { status: "ok", updated: false, health: work, message: dshSuccessMessage(profile) };
  }

  // Foreign, damaged or otherwise unclear state stops for a human. A record is
  // never authorization to overwrite a package we cannot prove is ours.
  if (foreignOrConflicting || (!depsGone && !ourRegistrationPresent) || damagedOrUnclear) {
    return repairNeedsInspectionResult(scoped, work.status);
  }

  // Resume point. "remove-pending" with dependencies already gone means the
  // remove happened before the record was updated.
  let state = record ? record.state : "remove-pending";
  if (state === "remove-pending" && depsGone) state = "removed-add-pending";
  if (state === "removed-add-pending" && !depsGone) {
    return repairNeedsInspectionResult(scoped, "remove-pending-record-with-dependencies");
  }

  const now = () => new Date().toISOString();
  const baseRecord = {
    owner: MANAGED_OWNER,
    schemaVersion: REPAIR_OPERATION_SCHEMA_VERSION,
    profile,
    targetBundleHash,
    targetGenerationDir,
    hostVersion,
    carrierKind,
    createdAt: record && record.createdAt ? record.createdAt : now(),
  };
  const writeState = (stateValue) =>
    writeRepairOperation({ ...baseRecord, state: stateValue, updatedAt: now() }, scoped);

  if (state === "remove-pending") {
    // Persist the intent before the first destructive command; if the record
    // cannot be written, remove is never attempted.
    try {
      await writeState("remove-pending");
    } catch (err) {
      return {
        status: "error",
        reason: "repair-record-unwritable",
        message: err && err.message ? err.message : String(err),
        repairPath: repairOperationPath(scoped),
        manualInspectionRequired: true,
      };
    }
    // Remove, then confirm the dependency is gone and the target generation survived.
    const result = await runDshCommand(
      ["plugin", "--profile", profile, "remove", BRIDGE_PACKAGE_NAME],
      { ...options, commandInfo: pnpmRuntime.commandInfo }
    );
    let afterRemove = await inspectDeepSeekHarnessIntegration({ ...scoped, commandInfo });
    // Upstream remove leaves our exact profile link behind; clear it before
    // deciding the remove failed.
    if (result.code === 0 && (await clearRepairResidualLink(afterRemove, scoped))) {
      afterRemove = await inspectDeepSeekHarnessIntegration({ ...scoped, commandInfo });
    }
    const targetMarker = await readJson(path.join(targetGenerationDir, MANIFEST_FILE));
    const targetIntact = !!(
      targetMarker &&
      targetMarker.owner === MANAGED_OWNER &&
      targetMarker.bundleHash === targetBundleHash
    );
    if (
      result.code !== 0 ||
      (afterRemove.status !== "absent" && afterRemove.status !== "profile-missing") ||
      !targetIntact
    ) {
      await writeInspectionLatch(
        "repair-remove-failed",
        (result.stderr || result.stdout || `remove left state ${afterRemove.status}`).trim(),
        scoped
      );
      return {
        status: "error",
        reason: "repair-remove-failed",
        message:
          "dsh plugin remove did not cleanly remove the disabled plugin; repair can be retried",
        healthReason: afterRemove.status,
      };
    }
    // Re-verify the host version between the two writes.
    const versionAfterRemove = await readDshVersion(commandInfo, options);
    if (versionAfterRemove !== hostVersion) {
      return {
        status: "error",
        reason: "version-changed",
        message: `DeepSeek Harness changed from ${hostVersion} to ${versionAfterRemove} between remove and add; retry after the host version is stable`,
        detectedVersion: versionAfterRemove,
        expectedVersion: hostVersion,
        supportedRange: supportedDshRangeLabel(),
      };
    }
    await writeState("removed-add-pending");
  } else {
    // Resuming after remove: re-verify the version, then pin the record state.
    const versionNow = await readDshVersion(commandInfo, options);
    if (versionNow !== hostVersion) {
      return {
        status: "error",
        reason: "version-changed",
        message: `DeepSeek Harness changed from ${hostVersion} to ${versionNow}; retry after the host version is stable`,
        detectedVersion: versionNow,
        expectedVersion: hostVersion,
        supportedRange: supportedDshRangeLabel(),
      };
    }
    await writeState("removed-add-pending");
  }

  // Re-verify the final target right before the write: an interrupt between
  // remove and add can leave a damaged generation behind.
  if (
    !(await verifyRepairTargetGeneration(targetGenerationDir, targetBundleHash, contract, options))
  ) {
    await writeInspectionLatch(
      "repair-target-integrity-failed",
      "repair target failed verification before add",
      scoped
    );
    return {
      status: "error",
      reason: "repair-target-integrity-failed",
      message:
        "The DeepSeek Harness repair target failed verification before add; manual inspection is required",
      manualInspectionRequired: true,
    };
  }
  // Add the recorded target generation and verify it landed healthy.
  const addResult = await runDshCommand(
    ["plugin", "--profile", profile, "add", targetGenerationDir],
    { ...options, commandInfo: pnpmRuntime.commandInfo }
  );
  if (addResult.code !== 0) {
    await writeInspectionLatch(
      "repair-add-failed",
      (addResult.stderr || addResult.stdout || "dsh plugin add failed during repair").trim(),
      scoped
    );
    return {
      status: "error",
      reason: "repair-add-failed",
      message: "dsh plugin add failed during repair; the operation record is kept for a retry",
    };
  }
  const after = await inspectDeepSeekHarnessIntegration({
    ...scoped,
    commandInfo,
    expectedHashes: { [contract.supportedDshRange]: targetBundleHash },
  });
  if (after.status !== "healthy" || !after.marker || after.marker.bundleHash !== targetBundleHash) {
    await writeInspectionLatch("repair-add-verification-failed", after.status, scoped);
    return {
      status: "error",
      reason: "repair-add-verification-failed",
      healthReason: after.status,
      message: "dsh plugin add completed but the repaired bridge did not verify healthy",
      manualInspectionRequired: true,
    };
  }

  // Converge: clear the record and this side's latch first, then the old
  // generation can be collected.
  // A lock-time invalid record must stop before clearing anything (the record
  // or the manual reference), and before the shared cleanup it pauses.
  const latch = await readInspectionLatch(scoped);
  if (latch && latch.invalid) return inspectionLatchResult(latch);
  try {
    await clearRepairOperation(scoped);
  } catch {}
  if (profile === WEB_PROFILE_NAME) await clearManualGenerationReference(options);
  if (latch) await clearInspectionLatch(scoped);
  await cleanUnreferencedGenerations(targetBundleHash, options);
  if (!silent)
    console.log(
      `Clawd: DeepSeek Harness ${profile} repair ready (${targetBundleHash.slice(0, 12)})`
    );
  const success = {
    status: "ok",
    updated: true,
    generation: targetGenerationDir,
    health: after,
    message: dshSuccessMessage(profile),
  };
  if (profile === DESKTOP_PROFILE_NAME) {
    success.firstInstall = false;
    // A repair replaces the profile link target, which the desktop app only
    // observes on restart.
    success.restartRequired = true;
  }
  return success;
}

async function syncDshProfile(options, target) {
  const profile = target.profile;
  const scoped = { ...options, profile };
  const operation = options.operation || "install";
  const silent = options.silent === true;
  const commandInfo =
    target.carrier && target.carrier.status === "available" ? target.carrier.commandInfo : null;
  try {
    const removalResidueHealth = managedProfileRemovalResidueHealth(
      await listManagedProfileRemovalResidues(scoped),
      scoped
    );
    if (removalResidueHealth) return managedProfileRemovalResidueResult(removalResidueHealth);
    const latch = await readInspectionLatch(scoped);
    if (latch && operation === "startup-sync") return inspectionLatchResult(latch);
    const profileDir = resolveDshProfileDir(
      options.dshHome || resolveDshHome(options.env),
      profile
    );
    if (operation === "startup-sync" && !(await exists(path.join(profileDir, "package.json")))) {
      return {
        status: "error",
        reason: "repair-required",
        message: `DeepSeek Harness ${profile} profile is missing; use Settings Repair to initialize it`,
      };
    }
    const before = await inspectDeepSeekHarnessIntegration({ ...scoped, commandInfo });
    const currentVersion = await sourceClawdVersion(options);
    // manual reference is web-owned; desktop reads nothing here so an install
    // on desktop can never consume or clear web's anchor.
    const manualReference =
      profile === WEB_PROFILE_NAME ? await readManualGenerationReference(options) : null;
    if (manualReference && manualReference.invalid) {
      return manualGenerationReferenceResult(manualReference, scoped);
    }
    // A pending repair record bypasses the ordinary ownership/version fast
    // paths so the repair resume logic runs under the lock.
    const pendingRecord = operation !== "startup-sync" ? await readRepairOperation(scoped) : null;
    if (pendingRecord && pendingRecord.invalid) return repairRecordResult(pendingRecord, scoped);
    if (!pendingRecord && !hasMutableManagedState(before)) {
      return {
        status: "error",
        reason: before.status || "ownership-not-proven",
        message:
          before.status === "generation-integrity-failed"
            ? "The managed DSH bridge bytes no longer match their ownership marker; manual inspection is required"
            : before.status === "profile-corrupt"
              ? `The DeepSeek Harness ${profile} profile manifest is unreadable; Clawd will not rewrite it automatically`
              : "A foreign or conflicting DSH plugin uses the Clawd package name",
        manualInspectionRequired: true,
      };
    }
    // Startup sync never re-enables a plugin the user disabled in DSH: that is
    // a report-only state regardless of Clawd's version or the target hash.
    if (operation === "startup-sync" && before.status === "profile-entry-incomplete") {
      return pluginDisabledInDshResult(before);
    }
    if (!commandInfo) {
      if (profile === DESKTOP_PROFILE_NAME) {
        // desktop is never driven by npx; the orchestrator only sends an
        // available carrier here, so this is a defensive fail-closed.
        return {
          status: "error",
          reason: "carrier-unavailable",
          message: "DeepSeek Harness desktop command is unavailable",
        };
      }
      const markerContract = before.marker ? dshContractForMarker(before.marker) : null;
      if (before.marker && !markerContract) {
        return {
          status: "error",
          reason: "version-unsupported",
          message: `The installed DeepSeek Harness marker targets ${before.marker.installedDshVersion || "an unknown version"}; refusing to stage a manual install for an unlisted contract`,
          detectedVersion: before.marker.installedDshVersion || null,
          supportedRange: supportedDshRangeLabel(),
          manualInspectionRequired: true,
        };
      }
      const targetFamily = before.marker
        ? dshFamilyForVersion(before.marker.installedDshVersion)
        : PREFERRED_DSH_FAMILY;
      const noCliContract = dshTargetContract(
        targetFamily,
        before.marker ? before.marker.installedDshVersion : null
      );
      if (!noCliContract) {
        return {
          status: "error",
          reason: "version-unsupported",
          message: `DeepSeek Harness ${before.marker ? before.marker.installedDshVersion : "unknown"} is unsupported; this bridge supports ${supportedDshRangeLabel()}`,
          detectedVersion: before.marker ? before.marker.installedDshVersion : null,
          supportedRange: supportedDshRangeLabel(),
          manualInspectionRequired: true,
        };
      }
      const assumedVersion = before.marker
        ? before.marker.installedDshVersion
        : noCliContract.artifactVersion;
      const bundle = await readSourceBundle({ ...scoped, contract: noCliContract });
      if (before.status === "healthy" && before.marker.bundleHash === bundle.bundleHash) {
        if (latch) return inspectionLatchResult(latch);
        if (manualReference) {
          const lock = await acquireMutationLock(options);
          try {
            const locked = await inspectDeepSeekHarnessIntegration({
              ...scoped,
              commandInfo: null,
              resolveCommandForInspection: false,
            });
            if (locked.status !== "healthy" || locked.marker.bundleHash !== bundle.bundleHash) {
              return {
                status: "error",
                reason: "ownership-changed",
                message: "DSH plugin state changed while finalizing a manual generation reference",
                manualInspectionRequired: true,
              };
            }
            await clearManualGenerationReference(options);
            await cleanUnreferencedGenerations(locked.marker.bundleHash, options);
            return {
              status: "ok",
              updated: false,
              health: locked,
              message: dshSuccessMessage(profile),
            };
          } finally {
            await lock.release();
          }
        }
        return {
          status: "ok",
          updated: false,
          health: before,
          message: dshSuccessMessage(profile),
        };
      }
      if (operation !== "startup-sync") {
        const lock = await acquireMutationLock(options);
        try {
          const locked = await inspectDeepSeekHarnessIntegration({
            ...scoped,
            commandInfo: null,
            resolveCommandForInspection: false,
          });
          if (!hasMutableManagedState(locked)) {
            return {
              status: "error",
              reason: locked.status || "ownership-changed",
              message: "DSH plugin ownership changed before staging the manual install generation",
              manualInspectionRequired: true,
            };
          }
          if (dshMarkerIdentity(before.marker) !== dshMarkerIdentity(locked.marker)) {
            return {
              status: "error",
              reason: "ownership-changed",
              message: "DSH marker contract changed before staging the manual install generation",
              manualInspectionRequired: true,
            };
          }
          const generation = await promoteGeneration(bundle, {
            ...options,
            contract: noCliContract,
            dshVersion: assumedVersion,
            dshVersionAssumed: true,
          });
          await writeManualGenerationReference(generation, options);
          await cleanUnreferencedGenerations(generation.bundleHash, options);
          // A disabled plugin needs remove-then-add; give both commands, pinned
          // to the same artifact and DSH_HOME.
          const commands = [];
          if (before.status === "profile-entry-incomplete") {
            commands.push(
              buildManualDshCommand(
                [
                  "npx",
                  noCliContract.verifiedDshArtifact,
                  "plugin",
                  "--profile",
                  profile,
                  "remove",
                  BRIDGE_PACKAGE_NAME,
                ],
                options
              )
            );
          }
          commands.push(
            buildManualDshCommand(
              [
                "npx",
                noCliContract.verifiedDshArtifact,
                "plugin",
                "--profile",
                profile,
                "add",
                generation.generationDir,
              ],
              options
            )
          );
          return {
            status: "error",
            reason: "cli-unavailable",
            message:
              before.status === "profile-entry-incomplete"
                ? "DeepSeek Harness was detected, but a global dsh CLI is not available; remove then add the plugin manually"
                : "DeepSeek Harness was detected, but a global dsh CLI is not available",
            manualCommand: commands.join("\n"),
            manualBundleHash: generation.bundleHash,
            manualGenerationReferenced: true,
          };
        } finally {
          await lock.release();
        }
      }
      return {
        status: "error",
        reason: "cli-unavailable",
        message: "DeepSeek Harness CLI is not available",
      };
    }
    const dshVersion = target.carrier.version;
    const family = dshFamilyForVersion(dshVersion);
    if (!family) {
      return {
        status: "error",
        reason: "version-unsupported",
        message: `DeepSeek Harness ${dshVersion || "unknown"} is unsupported; this bridge supports ${supportedDshRangeLabel()}`,
        detectedVersion: dshVersion,
        supportedRange: supportedDshRangeLabel(),
      };
    }
    const contract = dshTargetContract(family, dshVersion);
    const bundle = await readSourceBundle({ ...scoped, contract });
    if (
      !pendingRecord &&
      !latch &&
      !manualReference &&
      before.status === "healthy" &&
      before.marker.bundleHash === bundle.bundleHash
    ) {
      return { status: "ok", updated: false, health: before, message: dshSuccessMessage(profile) };
    }
    if (
      !pendingRecord &&
      before.owned &&
      before.marker &&
      before.marker.bundleHash !== bundle.bundleHash
    ) {
      const order = compareVersions(before.marker.sourceClawdVersion, currentVersion);
      if (order === 1) {
        return {
          status: "skipped",
          reason: "newer-managed-generation",
          message: "A newer Clawd bridge generation is already installed",
        };
      }
      if ((order === 0 || order === null) && operation === "startup-sync") {
        return {
          status: "error",
          reason: "generation-conflict",
          message: "Managed DSH bridge version/hash conflict requires explicit inspection",
        };
      }
    }

    const lock = await acquireMutationLock(options);
    try {
      const locked = await inspectDeepSeekHarnessIntegration({ ...scoped, commandInfo });
      const lockedVersion = await readDshVersion(commandInfo, options);
      if (!isSupportedDshVersion(lockedVersion)) {
        return {
          status: "error",
          reason: "version-unsupported",
          message: `DeepSeek Harness ${lockedVersion || "unknown"} is unsupported; this bridge supports ${supportedDshRangeLabel()}`,
          detectedVersion: lockedVersion,
          supportedRange: supportedDshRangeLabel(),
        };
      }
      if (lockedVersion !== dshVersion) {
        return {
          status: "error",
          reason: "version-changed",
          message: `DeepSeek Harness changed from ${dshVersion} to ${lockedVersion} before mutation; retry after the host version is stable`,
          detectedVersion: lockedVersion,
          expectedVersion: dshVersion,
          supportedRange: supportedDshRangeLabel(),
        };
      }
      // Explicit operations resume or start the two-step repair; startup sync
      // never does (the role already reports repair-pending).
      if (operation !== "startup-sync") {
        const operationRecord = await readRepairOperation(scoped);
        if (operationRecord && operationRecord.invalid) {
          return repairRecordResult(operationRecord, scoped);
        }
        const ourIncomplete = locked.owned && locked.status === "profile-entry-incomplete";
        if (operationRecord || ourIncomplete) {
          const repairPnpm = await resolvePnpmRuntime(commandInfo, options);
          if (!repairPnpm.available) {
            return {
              status: "error",
              reason: "pnpm-unavailable",
              message: "pnpm is required by dsh plugin repair",
            };
          }
          return await repairDisabledDshProfile(options, scoped, locked, operationRecord, {
            commandInfo,
            pnpmRuntime: repairPnpm,
            silent,
            hostVersion: lockedVersion,
          });
        }
      }
      if (!hasMutableManagedState(locked)) {
        return {
          status: "error",
          reason: locked.status || "ownership-changed",
          message: "DSH plugin ownership or managed bytes changed before mutation",
          manualInspectionRequired: true,
        };
      }
      if (operation === "startup-sync" && locked.status === "profile-entry-incomplete") {
        return pluginDisabledInDshResult(locked);
      }
      const lockedLatch = await readInspectionLatch(scoped);
      // A lock-time re-read can see a record the pre-lock scan did not. If it
      // is invalid or unreadable, stop before any write or cleanup: the record
      // is what pauses shared cleanup, and we cannot prove it is ours.
      if (lockedLatch && lockedLatch.invalid) return inspectionLatchResult(lockedLatch);
      if (locked.status === "healthy" && locked.marker.bundleHash === bundle.bundleHash) {
        // Clear this side's latch before cleanup so it does not pause it.
        if (lockedLatch) await clearInspectionLatch(scoped);
        if (manualReference) {
          await clearManualGenerationReference(options);
          await cleanUnreferencedGenerations(locked.marker.bundleHash, options);
        }
        return {
          status: "ok",
          updated: false,
          health: locked,
          message: dshSuccessMessage(profile),
        };
      }
      const pnpmRuntime = await resolvePnpmRuntime(commandInfo, options);
      if (!pnpmRuntime.available) {
        return {
          status: "error",
          reason: "pnpm-unavailable",
          message: "pnpm is required by dsh plugin add",
        };
      }
      if (locked.owned && locked.marker) {
        const lockedOrder = compareVersions(locked.marker.sourceClawdVersion, currentVersion);
        if (lockedOrder === 1) {
          return {
            status: "skipped",
            reason: "newer-managed-generation",
            message: "A newer Clawd bridge generation is already installed",
          };
        }
        if ((lockedOrder === 0 || lockedOrder === null) && operation === "startup-sync") {
          return {
            status: "error",
            reason: "generation-conflict",
            message: "Managed DSH bridge version/hash conflict requires explicit inspection",
          };
        }
      }
      const generation = await promoteGeneration(bundle, { ...options, contract, dshVersion });
      // Snapshot the two files a failed add can partially rewrite. The health
      // fingerprint does not include pnpm-lock.yaml, so a lock-only rewrite
      // would otherwise look like a clean failure. This only catches a write
      // that already happened when add returned; a later write is found by the
      // next startup sync / Doctor (e.g. as plugin-disabled-in-dsh).
      const lockfilePath = path.join(profileDir, "pnpm-lock.yaml");
      const manifestPath = path.join(profileDir, "package.json");
      const beforeAdd = {
        manifest: await readFileStateHash(manifestPath),
        lockfile: await readFileStateHash(lockfilePath),
      };
      const result = await runDshCommand(
        ["plugin", "--profile", profile, "add", generation.generationDir],
        { ...options, commandInfo: pnpmRuntime.commandInfo }
      );
      if (result.code !== 0) {
        const failedHealth = await inspectDeepSeekHarnessIntegration({ ...scoped, commandInfo });
        const unknown = isUnknownCommandResult(result);
        const changed = healthFingerprint(failedHealth) !== healthFingerprint(locked);
        const afterAdd = {
          manifest: await readFileStateHash(manifestPath),
          lockfile: await readFileStateHash(lockfilePath),
        };
        // A changed or unreadable manifest/lock is proof of a partial mutation
        // even when the health fingerprint still matches.
        const fileMutated =
          beforeAdd.manifest !== afterAdd.manifest ||
          beforeAdd.lockfile !== afterAdd.lockfile ||
          afterAdd.manifest === "unreadable" ||
          afterAdd.lockfile === "unreadable";
        if (unknown || changed || fileMutated) {
          await writeInspectionLatch(
            unknown ? "plugin-add-unknown" : "plugin-add-partial-mutation",
            (result.stderr || result.stdout || "dsh plugin add failed").trim(),
            scoped
          );
          return {
            status: "error",
            reason: "inspection-required",
            message: (
              result.stderr ||
              result.stdout ||
              "dsh plugin add had an unknown or partial result"
            ).trim(),
            manualCommand: buildManualDshCommand(
              ["dsh", "plugin", "--profile", profile, "add", generation.generationDir],
              options
            ),
            manualBundleHash: generation.bundleHash,
            manualInspectionRequired: true,
          };
        }
        const discarded = await discardCreatedGenerationIfUnreferenced(
          generation,
          failedHealth,
          options
        );
        return {
          status: "error",
          reason: "plugin-add-failed",
          message: (result.stderr || result.stdout || "dsh plugin add failed").trim(),
          // The command only helps if the staged generation still exists; a
          // discarded generation would point the user at a deleted directory.
          ...(discarded && discarded.removed
            ? {}
            : {
                manualCommand: buildManualDshCommand(
                  ["dsh", "plugin", "--profile", profile, "add", generation.generationDir],
                  options
                ),
                manualBundleHash: generation.bundleHash,
              }),
        };
      }
      const after = await inspectDeepSeekHarnessIntegration({
        ...scoped,
        commandInfo,
        expectedHashes: { [contract.supportedDshRange]: generation.bundleHash },
      });
      if (after.status !== "healthy") {
        await writeInspectionLatch("plugin-add-verification-failed", after.status, scoped);
        return {
          status: "error",
          reason: "inspection-required",
          healthReason: after.status,
          message: "dsh plugin add completed but the managed bridge did not verify healthy",
          manualInspectionRequired: true,
        };
      }
      if (profile === WEB_PROFILE_NAME) await clearManualGenerationReference(options);
      // Clear this side's latch before cleanup so it does not pause it.
      if (lockedLatch) await clearInspectionLatch(scoped);
      await cleanUnreferencedGenerations(generation.bundleHash, options);
      if (!silent)
        console.log(
          `Clawd: DeepSeek Harness ${profile} bridge ready (${generation.bundleHash.slice(0, 12)})`
        );
      const success = {
        status: "ok",
        updated: true,
        generation: generation.generationDir,
        health: after,
        message: dshSuccessMessage(profile),
      };
      // Step 5 turns these into the desktop notice; a same-generation check
      // (updated:false) above returns before them.
      if (profile === DESKTOP_PROFILE_NAME) {
        success.firstInstall = !before.owned;
        success.restartRequired = before.owned === true;
      }
      return success;
    } finally {
      await lock.release();
    }
  } catch (err) {
    if (err && err.code === "DSH_MANUAL_GENERATION_REFERENCE_INVALID") {
      return manualGenerationReferenceResult({ referencePath: err.referencePath }, scoped);
    }
    throw err;
  }
}

async function uninstallDshProfile(options, target) {
  const profile = target.profile;
  const scoped = { ...options, profile };
  const commandInfo =
    target.carrier && target.carrier.status === "available" ? target.carrier.commandInfo : null;
  try {
    const removalResidueHealth = managedProfileRemovalResidueHealth(
      await listManagedProfileRemovalResidues(scoped),
      scoped
    );
    if (removalResidueHealth) return managedProfileRemovalResidueResult(removalResidueHealth);
    const latch = await readInspectionLatch(scoped);
    // An invalid/unreadable record stops the uninstall before any command: it
    // is pausing shared cleanup and cannot be proven ours.
    if (latch && latch.invalid) return inspectionLatchResult(latch);
    // manual reference is web-owned; desktop must never clear or rewrite it.
    const manualReference =
      profile === WEB_PROFILE_NAME ? await readManualGenerationReference(options) : null;
    if (manualReference && manualReference.invalid) {
      return manualGenerationReferenceResult(manualReference, scoped);
    }
    const before = await inspectDeepSeekHarnessIntegration({ ...scoped, commandInfo });
    if (before.status === "absent" || before.status === "profile-missing") {
      if (!latch) {
        const lock = await acquireMutationLock(options);
        try {
          const locked = await inspectDeepSeekHarnessIntegration({ ...scoped, commandInfo });
          if (locked.status !== "absent" && locked.status !== "profile-missing") {
            return {
              status: "error",
              reason: "ownership-changed",
              message: "DSH plugin state changed while cleaning unreferenced managed generations",
              manualInspectionRequired: true,
            };
          }
          if (profile === WEB_PROFILE_NAME) await clearManualGenerationReference(options);
          try {
            await clearRepairOperation(scoped);
          } catch {}
          const cleanup = await cleanUnreferencedGenerations(null, options);
          const warning = dshCleanupPausedWarning(cleanup);
          return {
            status: "skipped",
            reason: "bridge-not-installed",
            ...(warning ? { warnings: [warning] } : {}),
          };
        } finally {
          await lock.release();
        }
      }
      if (!commandInfo) return inspectionLatchResult(latch);
      const dshVersion = target.carrier.version;
      if (!isSupportedDshVersion(dshVersion)) {
        return {
          status: "error",
          reason: "version-unsupported",
          message: `DeepSeek Harness ${dshVersion || "unknown"} is unsupported; refusing to clear removal state (supported: ${supportedDshRangeLabel()})`,
          detectedVersion: dshVersion,
          supportedRange: supportedDshRangeLabel(),
          manualInspectionRequired: true,
        };
      }
      const lock = await acquireMutationLock(options);
      try {
        const locked = await inspectDeepSeekHarnessIntegration({ ...scoped, commandInfo });
        const lockedVersion = await readDshVersion(commandInfo, options);
        if (!isSupportedDshVersion(lockedVersion)) {
          return {
            status: "error",
            reason: "version-unsupported",
            message: `DeepSeek Harness ${lockedVersion || "unknown"} is unsupported; refusing to clear removal state (supported: ${supportedDshRangeLabel()})`,
            detectedVersion: lockedVersion,
            supportedRange: supportedDshRangeLabel(),
            manualInspectionRequired: true,
          };
        }
        if (locked.status !== "absent" && locked.status !== "profile-missing") {
          return {
            status: "error",
            reason: "ownership-changed",
            message: "DSH plugin state changed while verifying a previous removal",
            manualInspectionRequired: true,
          };
        }
        const lockedLatch = await readInspectionLatch(scoped);
        if (lockedLatch && lockedLatch.invalid) return inspectionLatchResult(lockedLatch);
        if (profile === WEB_PROFILE_NAME) await clearManualGenerationReference(options);
        if (lockedLatch) await clearInspectionLatch(scoped);
        try {
          await clearRepairOperation(scoped);
        } catch {}
        const cleanup = await cleanUnreferencedGenerations(null, options);
        const warning = dshCleanupPausedWarning(cleanup);
        return {
          status: "skipped",
          reason: "bridge-not-installed",
          ...(warning ? { warnings: [warning] } : {}),
        };
      } finally {
        await lock.release();
      }
    }
    if (!hasMutableManagedState(before) || !before.owned || !before.marker) {
      return {
        status: "error",
        reason: "ownership-not-proven",
        message: "Refusing to remove a DSH plugin whose Clawd ownership is not fully verified",
      };
    }
    if (!commandInfo) {
      if (profile === DESKTOP_PROFILE_NAME) {
        // desktop is never removed with npx; the orchestrator only sends an
        // available carrier here, so this is a defensive fail-closed.
        return {
          status: "error",
          reason: "carrier-unavailable",
          message: "DeepSeek Harness desktop command is unavailable",
        };
      }
      const removalContract = dshContractForMarker(before.marker);
      if (!removalContract) {
        return {
          status: "error",
          reason: "version-unsupported",
          message: `The installed DeepSeek Harness marker targets ${before.marker.installedDshVersion || "an unknown version"}; refusing to build a manual uninstall command for an unlisted contract`,
          detectedVersion: before.marker.installedDshVersion || null,
          supportedRange: supportedDshRangeLabel(),
          manualInspectionRequired: true,
        };
      }
      const removalTarget = dshTargetContract(
        dshFamilyForVersion(before.marker.installedDshVersion),
        before.marker.installedDshVersion
      );
      if (!removalTarget) {
        return {
          status: "error",
          reason: "version-unsupported",
          message: `DeepSeek Harness ${before.marker.installedDshVersion || "unknown"} is unsupported; refusing to build a manual uninstall command for an unlisted contract`,
          detectedVersion: before.marker.installedDshVersion || null,
          supportedRange: supportedDshRangeLabel(),
          manualInspectionRequired: true,
        };
      }
      if (before.status === "managed-residue") {
        const lock = await acquireMutationLock(options);
        try {
          const locked = await inspectDeepSeekHarnessIntegration({ ...scoped, commandInfo });
          if (
            locked.status !== "managed-residue" ||
            !hasMutableManagedState(locked) ||
            !locked.owned ||
            !locked.marker ||
            locked.marker.bundleHash !== before.marker.bundleHash
          ) {
            return {
              status: "error",
              reason: "ownership-changed",
              message: "DSH plugin ownership changed before managed residue cleanup",
            };
          }
          const lockedContract = dshContractForMarker(locked.marker);
          if (!lockedContract) {
            return {
              status: "error",
              reason: "version-unsupported",
              message: `The installed DeepSeek Harness marker targets ${locked.marker.installedDshVersion || "an unknown version"}; refusing to clean a managed residue for an unlisted contract`,
              detectedVersion: locked.marker.installedDshVersion || null,
              supportedRange: supportedDshRangeLabel(),
              manualInspectionRequired: true,
            };
          }
          if (dshMarkerIdentity(locked.marker) !== dshMarkerIdentity(before.marker)) {
            return {
              status: "error",
              reason: "ownership-changed",
              message: "DSH plugin contract changed before managed residue cleanup",
            };
          }
          const lockedLatch = await readInspectionLatch(scoped);
          return await cleanLockedManagedProfileResidue(locked, commandInfo, lockedLatch, scoped);
        } finally {
          await lock.release();
        }
      }
      return {
        status: "error",
        reason: "cli-unavailable",
        message: "DeepSeek Harness CLI is unavailable; the managed plugin was left installed",
        manualCommand: buildManualDshCommand(
          [
            "npx",
            removalTarget.verifiedDshArtifact,
            "plugin",
            "--profile",
            profile,
            "remove",
            BRIDGE_PACKAGE_NAME,
          ],
          options
        ),
        manualBundleHash: before.marker.bundleHash,
      };
    }
    const dshVersion = target.carrier.version;
    if (!isSupportedDshVersion(dshVersion)) {
      return {
        status: "error",
        reason: "version-unsupported",
        message: `DeepSeek Harness ${dshVersion || "unknown"} is unsupported; refusing to mutate it with a removal contract for an unlisted version (supported: ${supportedDshRangeLabel()})`,
        detectedVersion: dshVersion,
        supportedRange: supportedDshRangeLabel(),
        manualInspectionRequired: true,
      };
    }
    const lock = await acquireMutationLock(options);
    try {
      const locked = await inspectDeepSeekHarnessIntegration({ ...scoped, commandInfo });
      const lockedVersion = await readDshVersion(commandInfo, options);
      if (!isSupportedDshVersion(lockedVersion)) {
        return {
          status: "error",
          reason: "version-unsupported",
          message: `DeepSeek Harness ${lockedVersion || "unknown"} is unsupported; refusing to mutate it with a removal contract for an unlisted version (supported: ${supportedDshRangeLabel()})`,
          detectedVersion: lockedVersion,
          supportedRange: supportedDshRangeLabel(),
          manualInspectionRequired: true,
        };
      }
      // An uninstall must also confirm the host version did not move while the
      // lock was acquired; the removal contract depends on the exact version.
      if (lockedVersion !== dshVersion) {
        return {
          status: "error",
          reason: "version-changed",
          message: `DeepSeek Harness changed from ${dshVersion} to ${lockedVersion} before removal; retry after the host version is stable`,
          detectedVersion: lockedVersion,
          expectedVersion: dshVersion,
          supportedRange: supportedDshRangeLabel(),
        };
      }
      if (
        !hasMutableManagedState(locked) ||
        !locked.owned ||
        !locked.marker ||
        locked.marker.bundleHash !== before.marker.bundleHash
      ) {
        return {
          status: "error",
          reason: "ownership-changed",
          message: "DSH plugin ownership changed before removal",
        };
      }
      const lockedLatch = await readInspectionLatch(scoped);
      if (lockedLatch && lockedLatch.invalid) return inspectionLatchResult(lockedLatch);
      if (locked.status === "managed-residue") {
        return await cleanLockedManagedProfileResidue(locked, commandInfo, lockedLatch, scoped);
      }
      const pnpmRuntime = await resolvePnpmRuntime(commandInfo, options);
      if (!pnpmRuntime.available) {
        return {
          status: "error",
          reason: "pnpm-unavailable",
          message: "pnpm is required by dsh plugin remove",
        };
      }
      const result = await runDshCommand(
        ["plugin", "--profile", profile, "remove", BRIDGE_PACKAGE_NAME],
        { ...options, commandInfo: pnpmRuntime.commandInfo }
      );
      if (result.code !== 0) {
        const failedHealth = await inspectDeepSeekHarnessIntegration({ ...scoped, commandInfo });
        const unknown = isUnknownCommandResult(result);
        const changed = healthFingerprint(failedHealth) !== healthFingerprint(locked);
        if (unknown || changed) {
          await writeInspectionLatch(
            unknown ? "plugin-remove-unknown" : "plugin-remove-partial-mutation",
            (result.stderr || result.stdout || "dsh plugin remove failed").trim(),
            scoped
          );
          return {
            status: "error",
            reason: "inspection-required",
            message: (
              result.stderr ||
              result.stdout ||
              "dsh plugin remove had an unknown or partial result"
            ).trim(),
            manualInspectionRequired: true,
          };
        }
        return {
          status: "error",
          reason: "plugin-remove-failed",
          message: (result.stderr || result.stdout || "dsh plugin remove failed").trim(),
        };
      }
      let after = await inspectDeepSeekHarnessIntegration({ ...scoped, commandInfo });
      if (after.status === "managed-residue") {
        const cleanup = await unlinkManagedProfileResidue(after, scoped);
        if (!cleanup.removed) {
          await writeInspectionLatch(
            "plugin-remove-residue-cleanup-failed",
            cleanup.reason,
            scoped
          );
          return {
            status: "error",
            reason: "inspection-required",
            healthReason: after.status,
            cleanupReason: cleanup.reason,
            message:
              "dsh plugin remove left a profile-local package residue that could not be safely unlinked",
            manualInspectionRequired: true,
          };
        }
        after = await inspectDeepSeekHarnessIntegration({ ...scoped, commandInfo });
      }
      if (after.status !== "absent" && after.status !== "profile-missing") {
        await writeInspectionLatch("plugin-remove-verification-failed", after.status, scoped);
        return {
          status: "error",
          reason: "inspection-required",
          healthReason: after.status,
          message: "dsh plugin remove completed but profile entries or a resolved package remain",
          manualInspectionRequired: true,
        };
      }
      if (profile === WEB_PROFILE_NAME) await clearManualGenerationReference(options);
      // Clear this side's resolved latch and record before the shared cleanup.
      if (lockedLatch) await clearInspectionLatch(scoped);
      try {
        await clearRepairOperation(scoped);
      } catch {}
      const cleanup = await cleanUnreferencedGenerations(null, options);
      const warning = dshCleanupPausedWarning(cleanup);
      return {
        status: "ok",
        removed: true,
        updated: true,
        ...(warning ? { warnings: [warning] } : {}),
      };
    } finally {
      await lock.release();
    }
  } catch (err) {
    if (err && err.code === "DSH_MANUAL_GENERATION_REFERENCE_INVALID") {
      return manualGenerationReferenceResult({ referencePath: err.referencePath }, scoped);
    }
    throw err;
  }
}

// A diagnose target is reported without running its profile flow. For states
// the old single-profile flow also diagnosed, reuse its result functions so
// web's reason/message/fields do not change; the role table's reason code is
// kept separately in targetReason for logs and later steps.
async function dshDiagnoseResult(target, options, kind) {
  const profile = target.profile;
  const scoped = { ...options, profile };
  const reason = target.reason;
  let result;
  if (reason === "residue-unreadable" || reason === "removal-residue") {
    result = managedProfileRemovalResidueResult(target.health);
  } else if (
    reason === "latch-unreadable" ||
    reason === "latch-invalid" ||
    reason === "inspection-required"
  ) {
    result = inspectionLatchResult((target.health && target.health.inspectionLatch) || null);
  } else if (reason === "manual-reference-unreadable" || reason === "manual-reference-invalid") {
    result = manualGenerationReferenceResult(await readManualGenerationReference(scoped), scoped);
  } else if (reason === "version-unsupported") {
    result = dshUnsupportedVersionResult(target, profile, kind);
  } else if (reason === "web-profile-uninitialized") {
    result = {
      status: "error",
      reason: "repair-required",
      message: `DeepSeek Harness ${profile} profile is missing; use Settings Repair to initialize it`,
    };
  } else if (
    (reason === "registration-unknown" ||
      reason === "foreign-package" ||
      reason === "integrity-failed") &&
    target.evidence &&
    target.evidence.operationRecord === "present"
  ) {
    // A repair was in progress; a foreign or unprovable package must not be
    // "repaired" from the record alone, so report and keep the record.
    result = {
      status: "error",
      reason: "repair-needs-inspection",
      message:
        "A DeepSeek Harness repair is in progress but this profile is now owned by something else or cannot be confirmed; manual inspection is required",
      repairPath: repairOperationPath(scoped),
      manualInspectionRequired: true,
    };
  } else if (
    reason === "foreign-package" ||
    reason === "integrity-failed" ||
    reason === "registration-unknown" ||
    reason === "profile-corrupt" ||
    reason === "profile-unreadable" ||
    reason === "profile-symlink" ||
    reason === "source-unavailable"
  ) {
    result = dshOwnershipFailureResult(target, profile, kind);
  } else if (reason === "repair-record-invalid" || reason === "repair-record-unreadable") {
    result = {
      status: "error",
      reason,
      message:
        "The DeepSeek Harness repair operation record cannot be used; manual inspection is required",
      repairPath: repairOperationPath(scoped),
      manualInspectionRequired: true,
    };
  } else if (reason === "repair-pending") {
    result = {
      status: "error",
      reason: "repair-pending",
      message: "A DeepSeek Harness two-step repair is pending; use Settings Repair to resume it",
      repairPath: repairOperationPath(scoped),
    };
  } else {
    // desktop-only reasons plus carrier-failed / version-invalid keep the role code.
    result = { status: "error", reason, message: dshDiagnoseMessage(target) };
  }
  return { ...result, targetReason: reason };
}

// One target runs its profile flow only when it is mutable, or when web can
// fall back to the manual npx path. Everything else is reported, not run.
async function runDshTarget(options, operation, target, kind) {
  const runsFlow =
    target.role === "mutable" ||
    (target.profile === WEB_PROFILE_NAME &&
      target.role === "diagnose" &&
      target.manualFallback === true);
  let entry;
  if (!runsFlow) {
    const result =
      target.role === "diagnose" ? await dshDiagnoseResult(target, options, kind) : null;
    entry = { profile: target.profile, role: target.role, reason: target.reason, result, target };
  } else {
    try {
      const result =
        kind === "uninstall"
          ? await uninstallDshProfile(options, target)
          : await syncDshProfile(options, target);
      entry = { profile: target.profile, role: target.role, reason: target.reason, result, target };
    } catch (err) {
      // A failure on one side never stops the other side from being processed.
      const result = {
        status: "error",
        reason: "unexpected-error",
        message: err && err.message ? err.message : String(err),
      };
      if (err && typeof err.lockPath === "string") result.lockPath = err.lockPath;
      entry = { profile: target.profile, role: target.role, reason: target.reason, result, target };
    }
  }
  // Whether the profile flow actually ran (mutable or web manual fallback). The
  // notices use this to tell a finished flow from a report-only diagnose.
  entry.ranFlow = runsFlow;
  return entry;
}

// The single place an uninstall conclusion is read. Per-side reads are not
// enough: the desktop flow can be long, so web's conclusion can already be
// stale by the time the whole operation returns. This only corrects staleness
// inside this operation's window; writes after this read are out of scope.
function attachDshRegistrationAfter(options, entries) {
  const targets = inspectDshTargetsSync(options, { operation: "uninstall" });
  for (const entry of entries) {
    const registrationAfter = dshRegistrationAfterFromTarget(targets[entry.profile]);
    entry.registrationAfter = registrationAfter;
    if (entry.result) entry.result.registrationAfter = registrationAfter;
  }
}

async function runDshTargets(options, operation, targets, kind) {
  return {
    web: await runDshTarget(options, operation, targets.web, kind),
    desktop: await runDshTarget(options, operation, targets.desktop, kind),
  };
}

function summarizeDshUninstallResults(entries) {
  const targets = dshTargetsMap(entries);
  // Every profile participates in the conclusion: the pre-operation role only
  // decides whether a flow ran and whether its warnings are collected, not
  // whether its final disk state counts.
  const warnings = [];
  let unremoved = null;
  let unconfirmed = null;
  for (const entry of entries) {
    if (entry.role !== "not-applicable" && entry.result) {
      if (Array.isArray(entry.result.warnings)) {
        for (const line of entry.result.warnings) warnings.push(`${entry.profile}: ${line}`);
      }
      if (dshOutcome(entry.result) === "failed") warnings.push(dshFailureWarning(entry));
    }
    if (entry.registrationAfter === "present") {
      if (!unremoved) unremoved = entry;
    } else if (entry.registrationAfter !== "removed") {
      if (!unconfirmed) unconfirmed = entry;
    }
  }
  if (unremoved) {
    return {
      status: "error",
      registrationRemoved: false,
      ...dshUninstallConclusionFields(unremoved),
      ...(warnings.length ? { warnings } : {}),
      targets,
    };
  }
  if (unconfirmed) {
    return {
      status: "error",
      registrationRemoved: null,
      ...dshUninstallConclusionFields(unconfirmed),
      ...(warnings.length ? { warnings } : {}),
      targets,
    };
  }
  const participants = entries.filter((entry) => entry.role !== "not-applicable");
  const anyFailed = participants.some((entry) => dshOutcome(entry.result) === "failed");
  const removedSomething = participants.some(
    (entry) => entry.result && entry.result.status === "ok"
  );
  if (removedSomething) {
    return {
      status: "ok",
      registrationRemoved: true,
      removed: true,
      updated: true,
      ...(warnings.length ? { warnings } : {}),
      targets,
    };
  }
  if (anyFailed) {
    // Our registration is gone on every side; only secondary cleanup failed.
    return {
      status: "ok",
      registrationRemoved: true,
      ...(warnings.length ? { warnings } : {}),
      targets,
    };
  }
  return {
    status: "skipped",
    reason: "bridge-not-installed",
    registrationRemoved: true,
    ...(warnings.length ? { warnings } : {}),
    targets,
  };
}

// Apply notices for every resolved target inside the caller's enqueueMutation so
// notice writes stay serialized with the operation itself. A notice failure is
// secondary: it adds a warning but never changes the operation status.
async function applyDshNotices(frozen, operation, entries, result) {
  const managedRoot = resolveManagedRoot(frozen);
  const warnings = [];
  for (const entry of entries) {
    const outcome = dshNoticeOutcome(operation, entry);
    try {
      const applied = await applyDshNoticeOutcome(managedRoot, entry.profile, outcome);
      if (applied && applied.error)
        warnings.push(`${entry.profile}: notice write skipped (${applied.error})`);
    } catch (err) {
      warnings.push(
        `${entry.profile}: notice write skipped (${err && err.message ? err.message : err})`
      );
    }
  }
  if (!warnings.length) return result;
  return { ...result, warnings: [...(result.warnings || []), ...warnings] };
}

async function syncDeepSeekHarnessIntegration(options = {}) {
  const operation = options.operation || "install";
  try {
    return await enqueueMutation(async () => {
      const frozen = freezeDshOperationOptions(options);
      let desktopDiscovery = null;
      if (!(await isDshInstalled(frozen))) {
        if (typeof frozen.dshInstalled === "boolean") {
          return {
            status: "skipped",
            reason: "dsh-not-found",
            message: "DeepSeek Harness is not installed",
          };
        }
        // Keep isDshInstalled() scoped to DSH home/CLI for its unit contract;
        // a found desktop then lets resolveDshTargets classify an unlaunched profile.
        if (operation === "startup-sync") {
          // Startup already preheats the Windows registry cache.
          desktopDiscovery = discoverDshDesktopSync(frozen);
        }
        if (!desktopDiscovery || desktopDiscovery.reason === "windows-discovery-pending") {
          desktopDiscovery = await discoverDshDesktop(frozen);
        }
        if (!desktopDiscovery || desktopDiscovery.status !== "found") {
          if (desktopDiscovery && desktopDiscovery.status === "ambiguous") {
            return {
              status: "skipped",
              reason: "multiple-desktop-installs",
              message: "Multiple DeepSeek Harness desktop installations were found",
            };
          }
          if (desktopDiscovery && desktopDiscovery.status === "unknown") {
            return {
              status: "skipped",
              reason: "desktop-unverifiable",
              message: "DeepSeek Harness desktop installation could not be verified",
            };
          }
          return {
            status: "skipped",
            reason: "dsh-not-found",
            message: "DeepSeek Harness is not installed",
          };
        }
      }
      const targetOptions = desktopDiscovery
        ? Object.freeze({ ...frozen, desktopDiscovery })
        : frozen;
      const targets = await resolveDshTargets(targetOptions, { operation });
      const run = await runDshTargets(frozen, operation, targets, "sync");
      const entries = [run.web, run.desktop];
      const result = summarizeDshInstallResults(entries);
      return await applyDshNotices(frozen, operation, entries, result);
    });
  } catch (err) {
    if (err && err.code === "DSH_MANUAL_GENERATION_REFERENCE_INVALID") {
      return manualGenerationReferenceResult({ referencePath: err.referencePath }, options);
    }
    throw err;
  }
}

async function uninstallDeepSeekHarnessBridge(options = {}) {
  try {
    return await enqueueMutation(async () => {
      const frozen = freezeDshOperationOptions(options);
      const targets = await resolveDshTargets(frozen, { operation: "uninstall" });
      const run = await runDshTargets(frozen, "uninstall", targets, "uninstall");
      const entries = [run.web, run.desktop];
      // One final read after both flows, so neither side's conclusion is stale.
      attachDshRegistrationAfter(frozen, entries);
      const result = summarizeDshUninstallResults(entries);
      return await applyDshNotices(frozen, "uninstall", entries, result);
    });
  } catch (err) {
    if (err && err.code === "DSH_MANUAL_GENERATION_REFERENCE_INVALID") {
      return manualGenerationReferenceResult({ referencePath: err.referencePath }, options);
    }
    throw err;
  }
}

// ── Remote SSH deployment ────────────────────────────────────────────────────
//
// A remote Windows deployment keeps its own immutable generations under
// <remote-root>/<installId>/homes/<sha(DSH_HOME)>/generations/<generationId>.
// Only `desktop` is touched: the web profile stays linked to whatever local
// generation it used before, and the shared mutation lock still lives under
// the remote account's default local managed root so an installed local Clawd
// and this deployment can never mutate the same DSH profile concurrently.

module.exports = {
  syncDeepSeekHarnessIntegration,
  uninstallDeepSeekHarnessBridge,
};
