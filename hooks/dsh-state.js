"use strict";

// DeepSeek Harness disk inspection, generation staging/promotion, mutation locking, latches, and repair markers.

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const crypto = require("crypto");
const {
  BRIDGE_PACKAGE_NAME,
  BRIDGE_PROTOCOL_VERSION,
  DEFAULT_OPERATION_TIMEOUT_MS,
  DESKTOP_PROFILE_NAME,
  DSH_PROFILE_NAMES,
  MANAGED_OWNER,
  MANIFEST_FILE,
  MANIFEST_SCHEMA_VERSION,
  MANUAL_GENERATION_REFERENCE_SCHEMA_VERSION,
  MAX_MUTATION_LOCK_OPERATION_TIMEOUT_MS,
  MUTATION_LOCK_SCHEMA_VERSION,
  MUTATION_LOCK_STALE_MULTIPLIER,
  PREFERRED_DSH_CONTRACT,
  SOURCE_AUDIT_BASELINE_COMMIT,
  VERIFIED_DSH_ARTIFACTS,
  WEB_PROFILE_NAME,
  computeExpectedSourceHashesSync,
  dependencySourcePath,
  dshContractForMarker,
  exists,
  hashBridgeDirectory,
  inspectResolvedPackage,
  inspectResolvedPackageSync,
  inspectionLatchPath,
  isIntactManaged,
  isManagedGenerationRecord,
  isMarkerOwned,
  isPathWithin,
  isSupportedDshVersion,
  isValidManualGenerationReference,
  isValidRepairOperation,
  managedProfileRemovalResidueLocation,
  manualGenerationReferenceError,
  manualGenerationReferencePath,
  normalizeDshProfileName,
  packagePath,
  parseDshVersion,
  parseInspectionLatch,
  readJson,
  readJsonSync,
  repairOperationPath,
  resolveBridgeSourceDir,
  resolveDshHome,
  resolveDshInstallRootSync,
  resolveDshProfileDir,
  resolveManagedRoot,
  sameManualGenerationReference,
  sameResolvedPath,
  sourceClawdVersion,
  supportedDshRangeLabel,
} = require("./dsh-contracts");

let mutationTail = Promise.resolve();

function listManagedProfileRemovalResiduesSync(fsImpl, options = {}) {
  const { dir, prefix } = managedProfileRemovalResidueLocation(options);
  try {
    return {
      paths: fsImpl
        .readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.name.startsWith(prefix))
        .map((entry) => path.join(dir, entry.name))
        .sort(),
      unreadableError: null,
    };
  } catch (err) {
    if (err && err.code === "ENOENT") return { paths: [], unreadableError: null };
    return {
      paths: [],
      unreadableError: err || new Error("DSH profile link directory is unreadable"),
    };
  }
}

async function listManagedProfileRemovalResidues(options = {}) {
  const { dir, prefix } = managedProfileRemovalResidueLocation(options);
  try {
    return {
      paths: (await fsp.readdir(dir, { withFileTypes: true }))
        .filter((entry) => entry.name.startsWith(prefix))
        .map((entry) => path.join(dir, entry.name))
        .sort(),
      unreadableError: null,
    };
  } catch (err) {
    if (err && err.code === "ENOENT") return { paths: [], unreadableError: null };
    return {
      paths: [],
      unreadableError: err || new Error("DSH profile link directory is unreadable"),
    };
  }
}

function managedProfileRemovalResidueHealth(scan, options = {}) {
  if (!scan || (!scan.unreadableError && scan.paths.length === 0)) return null;
  const dshHome = options.dshHome || resolveDshHome(options.env);
  const profile = normalizeDshProfileName(options.profile);
  return {
    status: "inspection-required",
    healthReason: "profile-removal-residue",
    dshHome,
    profile,
    profileDir: resolveDshProfileDir(dshHome, profile),
    diskStatus: null,
    dependencyPresent: false,
    bundlePresent: false,
    owned: false,
    resolved: null,
    residuePath: scan.paths[0] || managedProfileRemovalResidueLocation(options).dir,
    residuePaths: scan.paths,
    residueScanFailed: !!scan.unreadableError,
    manualInspectionRequired: true,
  };
}

function readInspectionLatchSync(fsImpl, options = {}) {
  const filePath = inspectionLatchPath(options);
  let stat;
  try {
    stat = fsImpl.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    return { invalid: true, reason: "inspection-latch-unreadable" };
  }
  if (!stat.isFile() || (typeof stat.isSymbolicLink === "function" && stat.isSymbolicLink())) {
    return { invalid: true, reason: "inspection-latch-invalid" };
  }
  let raw;
  try {
    raw = fsImpl.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    return { invalid: true, reason: "inspection-latch-unreadable" };
  }
  return parseInspectionLatch(raw) || { invalid: true, reason: "inspection-latch-invalid" };
}

function classifyDeepSeekHarnessProfile({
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
  expectedHashes,
  fs: fsImpl,
  platform,
}) {
  const dependencies =
    profileManifest.dependencies && typeof profileManifest.dependencies === "object"
      ? profileManifest.dependencies
      : {};
  const bundles =
    profileManifest.dsh &&
    profileManifest.dsh.profile &&
    Array.isArray(profileManifest.dsh.profile.bundles)
      ? profileManifest.dsh.profile.bundles
      : [];
  const dependencySpec = dependencies[BRIDGE_PACKAGE_NAME] || null;
  const dependencyPresent = Object.prototype.hasOwnProperty.call(dependencies, BRIDGE_PACKAGE_NAME);
  const bundlePresent = bundles.includes(BRIDGE_PACKAGE_NAME);
  // Official bundle resolution is ordered, not a quorum: installation first,
  // then the profile-local package, then Node's parent-walk flat fallback only
  // when the profile-local package is absent. A stale/foreign lower-priority
  // fallback must not poison a healthy profile-local winner.
  const effectiveFallbackResolved = profileResolved ? null : fallbackResolved;
  const resolved = installationResolved || profileResolved || effectiveFallbackResolved;
  const profileOwned = isIntactManaged(profileResolved);
  const fallbackOwned = isIntactManaged(effectiveFallbackResolved);
  const ownershipOptions = { fs: fsImpl, platform };
  const sourceOwned = isManagedGenerationRecord(sourceResolved, managedRoot, ownershipOptions);
  const managedGenerationOwned = isManagedGenerationRecord(
    managedGenerationResolved,
    managedRoot,
    ownershipOptions
  );
  const ownershipRecord = sourceOwned
    ? sourceResolved
    : managedGenerationOwned
      ? managedGenerationResolved
      : null;
  const owned = !!ownershipRecord;
  const marker =
    (resolved && resolved.clawdManifest) ||
    (ownershipRecord && ownershipRecord.clawdManifest) ||
    null;
  const markerContract = marker ? dshContractForMarker(marker) : null;
  let status = "absent";

  if (dependencyPresent || bundlePresent) {
    if (installationResolved) {
      status = "profile-entry-foreign-or-conflicting";
    } else if (profileResolved && !isMarkerOwned(profileResolved)) {
      status = "profile-entry-foreign-or-conflicting";
    } else if (profileResolved && isMarkerOwned(profileResolved) && !profileOwned) {
      status = "generation-integrity-failed";
    } else if (effectiveFallbackResolved && !isMarkerOwned(effectiveFallbackResolved)) {
      status = "profile-entry-foreign-or-conflicting";
    } else if (
      effectiveFallbackResolved &&
      isMarkerOwned(effectiveFallbackResolved) &&
      !fallbackOwned
    ) {
      status = "generation-integrity-failed";
    } else if (sourceResolved && !isMarkerOwned(sourceResolved)) {
      status = "profile-entry-foreign-or-conflicting";
    } else if (
      sourceResolved &&
      isMarkerOwned(sourceResolved) &&
      !isIntactManaged(sourceResolved)
    ) {
      status = "generation-integrity-failed";
    } else if (sourceResolved && !sourceOwned) {
      status = "profile-entry-foreign-or-conflicting";
    } else if (dependencyPresent && !sourcePath) {
      status = "profile-entry-foreign-or-conflicting";
    } else if (dependencyPresent !== bundlePresent) {
      status = owned ? "profile-entry-incomplete" : "profile-entry-foreign-or-conflicting";
    } else if (
      (!profileResolved && !effectiveFallbackResolved) ||
      (sourcePath && !sourceResolved)
    ) {
      status = owned ? "managed-bundle-missing" : "profile-entry-foreign-or-conflicting";
    } else if (!profileOwned && !fallbackOwned) {
      status = "profile-entry-foreign-or-conflicting";
    } else if (!markerContract) {
      status = "version-unsupported";
    } else if (
      expectedHashes &&
      marker.bundleHash !== expectedHashes[markerContract.supportedDshRange]
    ) {
      status = "generation-mismatch";
    } else {
      status = "healthy";
    }
  } else if (owned && profileResolved && isMarkerOwned(profileResolved)) {
    status = isIntactManaged(profileResolved) ? "managed-residue" : "generation-integrity-failed";
  }

  return {
    status,
    dshHome,
    profile,
    profileDir,
    profileManifest,
    dependencySpec,
    dependencySourcePath: sourcePath || null,
    dependencyPresent,
    bundlePresent,
    installationResolved,
    profileResolved,
    fallbackResolved,
    sourceResolved,
    managedGenerationResolved,
    resolved,
    owned,
    managedRoot,
    marker,
  };
}

function inspectDeepSeekHarnessDiskSync(options = {}) {
  const fsImpl = options.fs || fs;
  const profile = normalizeDshProfileName(options.profile);
  const isDesktop = profile === DESKTOP_PROFILE_NAME;
  const dshHome = options.dshHome || resolveDshHome(options.env);
  const profileDir = resolveDshProfileDir(dshHome, profile);
  const removalResidueHealth = managedProfileRemovalResidueHealth(
    listManagedProfileRemovalResiduesSync(fsImpl, options),
    options
  );
  if (removalResidueHealth) return removalResidueHealth;
  const profileManifestPath = path.join(profileDir, "package.json");
  const profileManifest = readJsonSync(fsImpl, profileManifestPath);
  if (!profileManifest) {
    let profileManifestExists = false;
    try {
      profileManifestExists = fsImpl.statSync(profileManifestPath).isFile();
    } catch {}
    const latch = readInspectionLatchSync(fsImpl, options);
    const rawStatus = profileManifestExists ? "profile-corrupt" : "profile-missing";
    return {
      status: latch ? "inspection-required" : rawStatus,
      diskStatus: rawStatus,
      dshHome,
      profile,
      profileDir,
      dependencyPresent: false,
      bundlePresent: false,
      owned: false,
      resolved: null,
      ...(latch ? { inspectionLatch: latch } : {}),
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
  // The desktop app ships its dependency inside app.asar, which a plain Node
  // process cannot read, so there is no npm install root to inspect. The caller
  // passes the version it read from the app bundle instead.
  const dshInstallRoot = isDesktop
    ? null
    : options.dshInstallRoot !== undefined
      ? options.dshInstallRoot
      : resolveDshInstallRootSync({ ...options, fs: fsImpl });
  const dshPackageManifest = dshInstallRoot
    ? readJsonSync(fsImpl, path.join(dshInstallRoot, "package.json"))
    : null;
  const detectedDshVersion = isDesktop
    ? typeof options.hostVersion === "string"
      ? parseDshVersion(options.hostVersion)
      : null
    : dshPackageManifest && typeof dshPackageManifest.version === "string"
      ? parseDshVersion(dshPackageManifest.version)
      : null;
  const installationManifest = dshInstallRoot
    ? packagePath(dshInstallRoot, BRIDGE_PACKAGE_NAME)
    : null;
  const installationResolved = inspectResolvedPackageSync(
    fsImpl,
    installationManifest,
    "installation"
  );
  const profileResolved = inspectResolvedPackageSync(
    fsImpl,
    packagePath(profileDir, BRIDGE_PACKAGE_NAME),
    "profile"
  );
  const fallbackResolved = inspectResolvedPackageSync(
    fsImpl,
    packagePath(path.join(dshHome, "profiles"), BRIDGE_PACKAGE_NAME),
    "profiles-fallback"
  );
  const sourceResolved = inspectResolvedPackageSync(
    fsImpl,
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
      ? inspectResolvedPackageSync(
          fsImpl,
          path.join(managedRoot, "generations", visibleMarker.bundleHash, "package.json"),
          "managed-generation"
        )
      : null;
  const verifyCurrentSource = options.verifyCurrentSource !== false;
  const expectedHashes =
    options.expectedHashes !== undefined
      ? options.expectedHashes
      : verifyCurrentSource
        ? computeExpectedSourceHashesSync(
            fsImpl,
            options.sourceDir || resolveBridgeSourceDir(options.baseDir)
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
    expectedHashes,
    fs: fsImpl,
    platform: options.platform,
  });
  const sourceAwareHealth =
    verifyCurrentSource && !expectedHashes && health.owned
      ? { ...health, status: "source-unavailable" }
      : health;
  const immutableConflict = new Set([
    "profile-entry-foreign-or-conflicting",
    "generation-integrity-failed",
    "source-unavailable",
  ]).has(sourceAwareHealth.status);
  const compatibilityAwareHealth =
    detectedDshVersion && !isSupportedDshVersion(detectedDshVersion) && !immutableConflict
      ? { ...sourceAwareHealth, status: "host-version-unsupported" }
      : sourceAwareHealth;
  compatibilityAwareHealth.profile = profile;
  // The raw classification before the source, host-version and latch layers
  // replace it; registration is derived from this, not from the overrides.
  compatibilityAwareHealth.diskStatus = health.status;
  compatibilityAwareHealth.detectedDshVersion = detectedDshVersion;
  compatibilityAwareHealth.supportedDshRange = supportedDshRangeLabel();
  compatibilityAwareHealth.supportedDshVersions = VERIFIED_DSH_ARTIFACTS.map(
    (entry) => entry.version
  );
  const latch = readInspectionLatchSync(fsImpl, options);
  if (!latch) return compatibilityAwareHealth;
  const latchBlockedByHigherPriority =
    immutableConflict || compatibilityAwareHealth.status === "host-version-unsupported";
  return {
    ...compatibilityAwareHealth,
    status: latchBlockedByHigherPriority ? compatibilityAwareHealth.status : "inspection-required",
    // The latch replaces the whole status; keep the real one for callers that
    // need to classify ownership behind a pending inspection.
    statusBeforeLatch: compatibilityAwareHealth.status,
    inspectionLatch: latch,
  };
}

async function promoteGeneration(bundle, options = {}) {
  const contract = options.contract || bundle.contract || PREFERRED_DSH_CONTRACT;
  const managedRoot = resolveManagedRoot(options);
  const generationsDir = path.join(managedRoot, "generations");
  const generationDir = path.join(generationsDir, bundle.bundleHash);
  const version = await sourceClawdVersion(options);
  await fsp.mkdir(generationsDir, { recursive: true });
  const existing = await readJson(path.join(generationDir, MANIFEST_FILE));
  const existingContract = existing ? dshContractForMarker(existing) : null;
  const existingHash =
    existing && existingContract
      ? await hashBridgeDirectory(generationDir, existingContract)
      : null;
  if (
    existing &&
    existing.owner === MANAGED_OWNER &&
    existing.schemaVersion === MANIFEST_SCHEMA_VERSION &&
    existing.protocolVersion === BRIDGE_PROTOCOL_VERSION &&
    existing.bundleHash === bundle.bundleHash &&
    existingContract &&
    existingContract.supportedDshRange === contract.supportedDshRange &&
    existingHash === bundle.bundleHash
  ) {
    return {
      managedRoot,
      generationDir,
      bundleHash: bundle.bundleHash,
      created: false,
      manifest: existing,
    };
  }
  if (await exists(generationDir)) {
    throw new Error(`DSH generation path exists without a matching marker: ${generationDir}`);
  }
  const stagingDir = path.join(generationsDir, `.staging-${process.pid}-${crypto.randomUUID()}`);
  await fsp.mkdir(stagingDir, { recursive: false });
  try {
    for (const file of bundle.files) {
      const target = path.join(stagingDir, ...file.relativePath.split("/"));
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, file.content, { flag: "wx" });
    }
    const manifest = {
      owner: MANAGED_OWNER,
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      packageName: BRIDGE_PACKAGE_NAME,
      bundleHash: bundle.bundleHash,
      sourceClawdVersion: version,
      supportedDshRange: contract.supportedDshRange,
      installedDshVersion: options.dshVersion || contract.artifactVersion || contract.version,
      installedDshVersionAssumedAtStaging: options.dshVersionAssumed === true,
      verifiedDshArtifact: contract.verifiedDshArtifact,
      verifiedDshArtifactIntegrity: contract.verifiedDshArtifactIntegrity,
      sourceAuditBaselineCommit: SOURCE_AUDIT_BASELINE_COMMIT,
      installedAt: new Date().toISOString(),
    };
    await fsp.writeFile(
      path.join(stagingDir, MANIFEST_FILE),
      `${JSON.stringify(manifest, null, 2)}\n`,
      { flag: "wx", mode: 0o600 }
    );
    try {
      await fsp.rename(stagingDir, generationDir);
    } catch (err) {
      if (!err || (err.code !== "EEXIST" && err.code !== "ENOTEMPTY")) throw err;
      const raced = await readJson(path.join(generationDir, MANIFEST_FILE));
      const racedHash = raced ? await hashBridgeDirectory(generationDir, contract) : null;
      if (
        !raced ||
        raced.owner !== MANAGED_OWNER ||
        raced.bundleHash !== bundle.bundleHash ||
        racedHash !== bundle.bundleHash
      )
        throw err;
      await fsp.rm(stagingDir, { recursive: true, force: true });
      return {
        managedRoot,
        generationDir,
        bundleHash: bundle.bundleHash,
        created: false,
        manifest: raced,
      };
    }
    return { managedRoot, generationDir, bundleHash: bundle.bundleHash, created: true, manifest };
  } catch (err) {
    if (path.resolve(stagingDir).startsWith(`${path.resolve(generationsDir)}${path.sep}`)) {
      try {
        await fsp.rm(stagingDir, { recursive: true, force: true });
      } catch {}
    }
    throw err;
  }
}

function mutationLockOperationTimeoutMs(options = {}) {
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    return DEFAULT_OPERATION_TIMEOUT_MS;
  }
  const timeoutMs = Math.ceil(options.timeoutMs);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs > MAX_MUTATION_LOCK_OPERATION_TIMEOUT_MS) {
    throw new RangeError("DeepSeek Harness mutation timeout is outside the supported lock range");
  }
  return timeoutMs;
}

function mutationLockStaleMs(owner) {
  return owner.operationTimeoutMs * MUTATION_LOCK_STALE_MULTIPLIER;
}

function isValidMutationLockOwner(owner) {
  return !!(
    owner &&
    owner.owner === MANAGED_OWNER &&
    owner.schemaVersion === MUTATION_LOCK_SCHEMA_VERSION &&
    typeof owner.token === "string" &&
    owner.token.length > 0 &&
    owner.token.length <= 200 &&
    Number.isSafeInteger(owner.pid) &&
    owner.pid > 0 &&
    Number.isSafeInteger(owner.operationTimeoutMs) &&
    owner.operationTimeoutMs > 0 &&
    owner.operationTimeoutMs <= MAX_MUTATION_LOCK_OPERATION_TIMEOUT_MS &&
    typeof owner.createdAt === "string" &&
    Number.isFinite(Date.parse(owner.createdAt))
  );
}

function sameMutationLockOwner(left, right) {
  return (
    isValidMutationLockOwner(left) &&
    isValidMutationLockOwner(right) &&
    left.owner === right.owner &&
    left.schemaVersion === right.schemaVersion &&
    left.token === right.token &&
    left.pid === right.pid &&
    left.operationTimeoutMs === right.operationTimeoutMs &&
    left.createdAt === right.createdAt
  );
}

function mutationLockError(lockDir, owner, detail = "") {
  const pidDetail = owner && Number.isSafeInteger(owner.pid) ? ` (pid ${owner.pid})` : "";
  const suffix = detail ? `; ${detail}` : "";
  const err = new Error(
    `DeepSeek Harness integration mutation is already locked${pidDetail}; lock path: ${lockDir}${suffix}`
  );
  err.code = "DSH_MUTATION_LOCKED";
  err.lockPath = lockDir;
  return err;
}

function mutationLockProcessState(pid, options = {}) {
  const processKill =
    typeof options.processKill === "function" ? options.processKill : process.kill.bind(process);
  try {
    processKill(pid, 0);
    return "alive";
  } catch (err) {
    // ESRCH is the only portable proof that the recorded owner no longer
    // exists. EPERM and every unknown Windows error remain fail-closed.
    return err && err.code === "ESRCH" ? "dead" : "unknown";
  }
}

async function cleanupQuarantinedMutationLock(quarantineDir, expectedOwner) {
  try {
    const ownerPath = path.join(quarantineDir, "owner.json");
    const owner = await readJson(ownerPath);
    if (!sameMutationLockOwner(owner, expectedOwner)) return false;
    await fsp.unlink(ownerPath);
    await fsp.rmdir(quarantineDir);
    return true;
  } catch {
    // A quarantine sibling never blocks the canonical lock path. Do not use a
    // recursive fallback if unexpected contents appeared after the rename.
    return false;
  }
}

async function quarantineStaleMutationLock(lockDir, options = {}) {
  const owner = await readJson(path.join(lockDir, "owner.json"));
  if (!isValidMutationLockOwner(owner)) {
    if (!(await exists(lockDir))) return { retry: true, quarantineDir: null, owner: null };
    throw mutationLockError(
      lockDir,
      owner,
      "owner metadata is invalid; manual inspection required"
    );
  }
  const nowMs = typeof options.nowMs === "function" ? options.nowMs() : Date.now();
  const createdAtMs = Date.parse(owner.createdAt);
  if (nowMs < createdAtMs || nowMs - createdAtMs < mutationLockStaleMs(owner)) {
    throw mutationLockError(lockDir, owner, "the lock has not exceeded its stale threshold");
  }
  const processState = mutationLockProcessState(owner.pid, options);
  if (processState !== "dead") {
    throw mutationLockError(
      lockDir,
      owner,
      processState === "alive" ? "the owner process is still alive" : "owner liveness is unknown"
    );
  }

  const quarantineDir = `${lockDir}.stale-${crypto.randomUUID()}`;
  try {
    await fsp.rename(lockDir, quarantineDir);
  } catch (err) {
    if (err && err.code === "ENOENT") return { retry: true, quarantineDir: null, owner: null };
    throw mutationLockError(lockDir, owner, "another process won the stale-lock takeover race");
  }
  const movedOwner = await readJson(path.join(quarantineDir, "owner.json"));
  if (!sameMutationLockOwner(movedOwner, owner)) {
    try {
      await fsp.rename(quarantineDir, lockDir);
    } catch {}
    throw mutationLockError(lockDir, movedOwner, "lock ownership changed during stale takeover");
  }
  return { retry: false, quarantineDir, owner };
}

async function acquireMutationLock(options = {}) {
  const managedRoot = resolveManagedRoot(options);
  const lockDir = path.join(managedRoot, "mutation.lock");
  const token = crypto.randomUUID();
  const operationTimeoutMs = mutationLockOperationTimeoutMs(options);
  let quarantined = null;
  await fsp.mkdir(managedRoot, { recursive: true });
  try {
    await fsp.mkdir(lockDir);
  } catch (err) {
    if (err && err.code === "EEXIST") {
      quarantined = await quarantineStaleMutationLock(lockDir, options);
      try {
        await fsp.mkdir(lockDir);
      } catch (retryErr) {
        if (quarantined.quarantineDir) {
          await cleanupQuarantinedMutationLock(quarantined.quarantineDir, quarantined.owner);
        }
        const owner = await readJson(path.join(lockDir, "owner.json"));
        throw mutationLockError(
          lockDir,
          owner,
          retryErr && retryErr.code === "EEXIST"
            ? "another process acquired the lock during recovery"
            : "the lock could not be recreated after recovery"
        );
      }
    } else {
      throw err;
    }
  }
  const expectedOwner = {
    owner: MANAGED_OWNER,
    schemaVersion: MUTATION_LOCK_SCHEMA_VERSION,
    token,
    pid: process.pid,
    operationTimeoutMs,
    createdAt: new Date().toISOString(),
  };
  try {
    if (
      options.__testMutationLockHooks &&
      typeof options.__testMutationLockHooks.beforeOwnerWrite === "function"
    ) {
      await options.__testMutationLockHooks.beforeOwnerWrite({
        lockDir,
        expectedOwner: { ...expectedOwner },
      });
    }
    await fsp.writeFile(
      path.join(lockDir, "owner.json"),
      `${JSON.stringify(expectedOwner, null, 2)}\n`,
      { flag: "wx", mode: 0o600 }
    );
  } catch (err) {
    // Only an empty directory remains provably ours after an owner-file write
    // failure. Unexpected contents may have appeared concurrently, so never
    // recurse through the canonical lock path.
    try {
      await fsp.rmdir(lockDir);
      throw err;
    } catch (cleanupErr) {
      if (cleanupErr === err) throw err;
      const locked = mutationLockError(
        lockDir,
        await readJson(path.join(lockDir, "owner.json")),
        "owner metadata write failed and the lock is not empty; manual inspection required"
      );
      locked.cause = err;
      throw locked;
    }
  }
  if (quarantined && quarantined.quarantineDir) {
    await cleanupQuarantinedMutationLock(quarantined.quarantineDir, quarantined.owner);
  }
  return {
    lockPath: lockDir,
    async release() {
      const ownerPath = path.join(lockDir, "owner.json");
      const owner = await readJson(ownerPath);
      if (!sameMutationLockOwner(owner, expectedOwner)) {
        throw mutationLockError(
          lockDir,
          owner,
          "lock ownership changed; manual inspection required"
        );
      }
      if (
        options.__testMutationLockHooks &&
        typeof options.__testMutationLockHooks.beforeReleaseOwnerMove === "function"
      ) {
        await options.__testMutationLockHooks.beforeReleaseOwnerMove({
          lockDir,
          expectedOwner: { ...expectedOwner },
        });
      }
      const releaseOwnerPath = path.join(lockDir, `owner.release-${token}.json`);
      try {
        await fsp.rename(ownerPath, releaseOwnerPath);
      } catch (err) {
        const locked = mutationLockError(
          lockDir,
          await readJson(ownerPath),
          "lock owner could not be isolated for release"
        );
        locked.cause = err;
        throw locked;
      }
      const isolatedOwner = await readJson(releaseOwnerPath);
      if (!sameMutationLockOwner(isolatedOwner, expectedOwner)) {
        throw mutationLockError(
          lockDir,
          isolatedOwner,
          "lock ownership changed during release; manual inspection required"
        );
      }
      try {
        await fsp.unlink(releaseOwnerPath);
        await fsp.rmdir(lockDir);
      } catch (err) {
        const locked = mutationLockError(
          lockDir,
          isolatedOwner,
          "unexpected lock contents prevented exact release; manual inspection required"
        );
        locked.cause = err;
        throw locked;
      }
    },
  };
}

// Mirrors inspectionLatchEvidenceSync: a missing node is "no record", while an
// invalid node (non-file, symlink, unreadable, wrong schema) is returned as an
// invalid record so every caller treats it conservatively. A plain existence
// check would follow symlinks and fold read errors into "absent", letting a
// broken record slip past the shared generation cleanup.
async function readInspectionLatch(options = {}) {
  const filePath = inspectionLatchPath(options);
  let stat;
  try {
    stat = await fsp.lstat(filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    return { invalid: true, reason: "inspection-latch-unreadable" };
  }
  if (!stat.isFile() || (typeof stat.isSymbolicLink === "function" && stat.isSymbolicLink())) {
    return { invalid: true, reason: "inspection-latch-invalid" };
  }
  let raw;
  try {
    raw = await fsp.readFile(filePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    return { invalid: true, reason: "inspection-latch-unreadable" };
  }
  return parseInspectionLatch(raw) || { invalid: true, reason: "inspection-latch-invalid" };
}

async function writeInspectionLatch(reason, detail, options = {}) {
  const filePath = inspectionLatchPath(options);
  const current = await readInspectionLatch(options);
  if (
    current &&
    (current.invalid || current.owner !== MANAGED_OWNER || current.schemaVersion !== 1)
  ) {
    throw new Error(
      "DeepSeek Harness inspection latch ownership is invalid; manual inspection required"
    );
  }
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(
    filePath,
    `${JSON.stringify(
      {
        owner: MANAGED_OWNER,
        schemaVersion: 1,
        reason,
        detail: typeof detail === "string" ? detail.slice(0, 2000) : "",
        createdAt: new Date().toISOString(),
      },
      null,
      2
    )}\n`,
    { mode: 0o600 }
  );
}

// Only a valid record may be removed. A non-file/symlink/unreadable/invalid
// latch is evidence we cannot prove is ours, and the cleanup blocker is already
// paused on it; deleting the node would lift that pause.
async function clearInspectionLatch(options = {}) {
  const filePath = inspectionLatchPath(options);
  const current = await readInspectionLatch(options);
  if (!current) return;
  if (current.invalid) {
    throw new Error(
      "DeepSeek Harness inspection latch ownership is invalid; manual inspection required"
    );
  }
  await fsp.rm(filePath, { force: false });
}

// Distinguishes "missing", "valid", "invalid", "unreadable" like the manual
// reference reader, so the caller can fail closed on the last two.
async function readRepairOperation(options = {}) {
  const filePath = repairOperationPath(options);
  let stat;
  try {
    stat = await fsp.lstat(filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    return { invalid: true, reason: "repair-record-unreadable", repairPath: filePath };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return { invalid: true, reason: "repair-record-invalid", repairPath: filePath };
  }
  let raw;
  try {
    raw = await fsp.readFile(filePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    return { invalid: true, reason: "repair-record-unreadable", repairPath: filePath };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
  } catch {
    return { invalid: true, reason: "repair-record-invalid", repairPath: filePath };
  }
  if (!isValidRepairOperation(parsed)) {
    return { invalid: true, reason: "repair-record-invalid", repairPath: filePath };
  }
  return parsed;
}

function repairOperationEvidenceSync(fsImpl, options) {
  const filePath = repairOperationPath(options);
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
  try {
    const parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    return isValidRepairOperation(parsed) ? "present" : "invalid";
  } catch {
    return "invalid";
  }
}

// Refuse to overwrite a record we cannot prove is ours.
async function writeRepairOperation(record, options = {}) {
  const filePath = repairOperationPath(options);
  const current = await readRepairOperation(options);
  if (current && current.invalid) {
    throw new Error(
      "DeepSeek Harness repair operation record ownership is invalid; manual inspection required"
    );
  }
  if (
    options.__testRepairOperationHooks &&
    typeof options.__testRepairOperationHooks.beforeWrite === "function"
  ) {
    await options.__testRepairOperationHooks.beforeWrite({ filePath, record });
  }
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
}

async function clearRepairOperation(options = {}) {
  const filePath = repairOperationPath(options);
  const current = await readRepairOperation(options);
  if (!current) return false;
  if (current.invalid) {
    throw new Error(
      "DeepSeek Harness repair operation record ownership is invalid; manual inspection required"
    );
  }
  await fsp.rm(filePath, { force: false });
  return true;
}

// A valid record keeps its target generation alive; an invalid or unreadable
// record is treated conservatively, same as the manual reference anchor.
async function repairRecordReferencesGeneration(generationDir, options = {}) {
  const hash = path.basename(generationDir);
  for (const profileName of DSH_PROFILE_NAMES) {
    const record = await readRepairOperation({ ...options, profile: profileName });
    if (record && record.invalid) return true;
    if (
      record &&
      isValidRepairOperation(record) &&
      record.targetBundleHash === hash &&
      sameResolvedPath(generationDir, record.targetGenerationDir, options.platform)
    )
      return true;
  }
  return false;
}

async function listManualGenerationReferenceResidues(options = {}) {
  const filePath = manualGenerationReferencePath(options);
  const dir = path.dirname(filePath);
  const prefix = `${path.basename(filePath)}.`;
  try {
    const readdir =
      options.__testManualGenerationReferenceHooks &&
      typeof options.__testManualGenerationReferenceHooks.readdirResidues === "function"
        ? options.__testManualGenerationReferenceHooks.readdirResidues
        : fsp.readdir.bind(fsp);
    const entries = await readdir(dir, { withFileTypes: true });
    return {
      paths: entries
        .filter((entry) => entry.name.startsWith(prefix))
        .map((entry) => path.join(dir, entry.name))
        .sort(),
      unreadableError: null,
    };
  } catch (err) {
    if (err && err.code === "ENOENT") return { paths: [], unreadableError: null };
    return {
      paths: [],
      unreadableError: err || new Error("manual reference directory is unreadable"),
    };
  }
}

async function readManualGenerationReference(options = {}) {
  const filePath = manualGenerationReferencePath(options);
  const scanBefore = await listManualGenerationReferenceResidues(options);
  if (scanBefore.unreadableError) {
    return {
      invalid: true,
      referencePath: path.dirname(filePath),
      reason: "reference-directory-unreadable",
    };
  }
  const residuesBefore = scanBefore.paths;
  let stat;
  try {
    stat = await fsp.lstat(filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      if (residuesBefore.length) {
        return {
          invalid: true,
          referencePath: residuesBefore[0],
          residuePaths: residuesBefore,
          reason: "reference-residue",
        };
      }
      return null;
    }
    return { invalid: true, referencePath: filePath, reason: "reference-unreadable" };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return { invalid: true, referencePath: filePath, reason: "reference-not-regular-file" };
  }
  const reference = await readJson(filePath);
  if (!isValidManualGenerationReference(reference)) {
    return { invalid: true, referencePath: filePath, reason: "reference-invalid" };
  }
  const scanAfter = await listManualGenerationReferenceResidues(options);
  if (scanAfter.unreadableError) {
    return {
      invalid: true,
      referencePath: path.dirname(filePath),
      reason: "reference-directory-unreadable",
    };
  }
  const residues = [...new Set([...residuesBefore, ...scanAfter.paths])];
  if (residues.length) {
    return {
      invalid: true,
      referencePath: residues[0],
      residuePaths: residues,
      reason: "reference-residue",
    };
  }
  return reference;
}

function listManualGenerationReferenceResiduesSync(fsImpl, options = {}) {
  const filePath = manualGenerationReferencePath(options);
  const dir = path.dirname(filePath);
  const prefix = `${path.basename(filePath)}.`;
  try {
    return {
      paths: fsImpl
        .readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.name.startsWith(prefix))
        .map((entry) => path.join(dir, entry.name))
        .sort(),
      unreadableError: null,
    };
  } catch (err) {
    if (err && err.code === "ENOENT") return { paths: [], unreadableError: null };
    return {
      paths: [],
      unreadableError: err || new Error("manual reference directory is unreadable"),
    };
  }
}

// Synchronous twin of readManualGenerationReference, for the static target
// inspection. It keeps the same distinguishable outcomes (missing, valid,
// residue, invalid, unreadable) so role reasons can tell them apart.
function readManualGenerationReferenceSync(fsImpl, options = {}) {
  const filePath = manualGenerationReferencePath(options);
  const scanBefore = listManualGenerationReferenceResiduesSync(fsImpl, options);
  if (scanBefore.unreadableError) {
    return {
      invalid: true,
      referencePath: path.dirname(filePath),
      reason: "reference-directory-unreadable",
    };
  }
  const residuesBefore = scanBefore.paths;
  let stat;
  try {
    stat = fsImpl.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      if (residuesBefore.length) {
        return {
          invalid: true,
          referencePath: residuesBefore[0],
          residuePaths: residuesBefore,
          reason: "reference-residue",
        };
      }
      return null;
    }
    return { invalid: true, referencePath: filePath, reason: "reference-unreadable" };
  }
  if (!stat.isFile() || (typeof stat.isSymbolicLink === "function" && stat.isSymbolicLink())) {
    return { invalid: true, referencePath: filePath, reason: "reference-not-regular-file" };
  }
  const reference = readJsonSync(fsImpl, filePath);
  if (!isValidManualGenerationReference(reference)) {
    return { invalid: true, referencePath: filePath, reason: "reference-invalid" };
  }
  const scanAfter = listManualGenerationReferenceResiduesSync(fsImpl, options);
  if (scanAfter.unreadableError) {
    return {
      invalid: true,
      referencePath: path.dirname(filePath),
      reason: "reference-directory-unreadable",
    };
  }
  const residues = [...new Set([...residuesBefore, ...scanAfter.paths])];
  if (residues.length) {
    return {
      invalid: true,
      referencePath: residues[0],
      residuePaths: residues,
      reason: "reference-residue",
    };
  }
  return reference;
}

async function writeManualGenerationReference(generation, options = {}) {
  const managedRoot = resolveManagedRoot(options);
  const expectedGeneration = path.join(managedRoot, "generations", generation.bundleHash);
  if (!sameResolvedPath(generation.generationDir, expectedGeneration, options.platform)) {
    throw new Error("Refusing to reference a manual DSH generation outside the managed namespace");
  }
  const marker = await readJson(path.join(expectedGeneration, MANIFEST_FILE));
  const markerContract = dshContractForMarker(marker);
  const actualHash = markerContract
    ? await hashBridgeDirectory(expectedGeneration, markerContract)
    : null;
  if (
    !marker ||
    !markerContract ||
    marker.owner !== MANAGED_OWNER ||
    marker.bundleHash !== generation.bundleHash ||
    actualHash !== generation.bundleHash
  ) {
    throw new Error(
      "Refusing to reference a manual DSH generation whose marker or bytes are invalid"
    );
  }
  const filePath = manualGenerationReferencePath(options);
  const existing = await readManualGenerationReference(options);
  if (existing && existing.invalid) throw manualGenerationReferenceError(existing, options);
  if (existing) {
    if (existing.bundleHash === generation.bundleHash) return false;
    const err = new Error(
      `A different DeepSeek Harness manual generation is still referenced; inspect it before replacement: ${filePath}`
    );
    err.code = "DSH_MANUAL_GENERATION_REFERENCE_ACTIVE";
    err.referencePath = filePath;
    throw err;
  }
  const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  try {
    await fsp.writeFile(
      tempPath,
      `${JSON.stringify(
        {
          owner: MANAGED_OWNER,
          schemaVersion: MANUAL_GENERATION_REFERENCE_SCHEMA_VERSION,
          packageName: BRIDGE_PACKAGE_NAME,
          bundleHash: generation.bundleHash,
          reason: "manual-npx-add",
          createdAt: new Date().toISOString(),
        },
        null,
        2
      )}\n`,
      { flag: "wx", mode: 0o600 }
    );
    try {
      // Linking the completed temp file into the canonical name is an atomic
      // create-if-absent operation on the same filesystem. A concurrent or
      // malformed anchor is never overwritten (POSIX rename would overwrite).
      await fsp.link(tempPath, filePath);
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
      const raced = await readManualGenerationReference(options);
      if (raced && !raced.invalid && raced.bundleHash === generation.bundleHash) return false;
      if (raced && raced.invalid) throw manualGenerationReferenceError(raced, options);
      const conflict = new Error(
        `A different DeepSeek Harness manual generation reference appeared concurrently: ${filePath}`
      );
      conflict.code = "DSH_MANUAL_GENERATION_REFERENCE_ACTIVE";
      conflict.referencePath = filePath;
      throw conflict;
    }
    return true;
  } catch (err) {
    throw err;
  } finally {
    try {
      await fsp.unlink(tempPath);
    } catch {}
  }
}

async function clearManualGenerationReference(options = {}) {
  const filePath = manualGenerationReferencePath(options);
  const reference = await readManualGenerationReference(options);
  if (!reference) return false;
  if (reference.invalid) throw manualGenerationReferenceError(reference, options);
  if (
    options.__testManualGenerationReferenceHooks &&
    typeof options.__testManualGenerationReferenceHooks.beforeClearMove === "function"
  ) {
    await options.__testManualGenerationReferenceHooks.beforeClearMove({
      filePath,
      reference: { ...reference },
    });
  }
  const isolatedPath = `${filePath}.clearing-${crypto.randomUUID()}`;
  try {
    await fsp.rename(filePath, isolatedPath);
  } catch (err) {
    const changed = manualGenerationReferenceError({ referencePath: filePath }, options);
    changed.message = `DeepSeek Harness manual generation reference changed before cleanup; manual inspection required: ${filePath}`;
    changed.cause = err;
    throw changed;
  }
  const isolated = await readJson(isolatedPath);
  if (!sameManualGenerationReference(isolated, reference)) {
    try {
      if (
        options.__testManualGenerationReferenceHooks &&
        typeof options.__testManualGenerationReferenceHooks.beforeRestore === "function"
      ) {
        await options.__testManualGenerationReferenceHooks.beforeRestore({
          filePath,
          isolatedPath,
          reference: isolated,
        });
      }
      await fsp.link(isolatedPath, filePath);
      await fsp.unlink(isolatedPath);
    } catch {}
    const changed = manualGenerationReferenceError({ referencePath: filePath }, options);
    changed.message = `DeepSeek Harness manual generation reference changed during cleanup; manual inspection required: ${filePath}`;
    throw changed;
  }
  if (
    options.__testManualGenerationReferenceHooks &&
    typeof options.__testManualGenerationReferenceHooks.afterClearMove === "function"
  ) {
    await options.__testManualGenerationReferenceHooks.afterClearMove({
      filePath,
      isolatedPath,
      reference: { ...reference },
    });
  }
  try {
    if (
      options.__testManualGenerationReferenceHooks &&
      typeof options.__testManualGenerationReferenceHooks.beforeIsolatedUnlink === "function"
    ) {
      await options.__testManualGenerationReferenceHooks.beforeIsolatedUnlink({
        filePath,
        isolatedPath,
        reference: isolated,
      });
    }
    await fsp.unlink(isolatedPath);
  } catch (err) {
    const changed = manualGenerationReferenceError({ referencePath: isolatedPath }, options);
    changed.message = `DeepSeek Harness manual generation reference residue could not be removed; manual inspection required: ${isolatedPath}`;
    changed.cause = err;
    throw changed;
  }
  const replacement = await readManualGenerationReference(options);
  if (replacement) {
    const changed = manualGenerationReferenceError({ referencePath: filePath }, options);
    changed.message = `A new DeepSeek Harness manual generation reference appeared during cleanup; manual inspection required: ${filePath}`;
    throw changed;
  }
  return true;
}

function hasMutableManagedState(health) {
  if (!health) return false;
  if (health.status === "absent" || health.status === "profile-missing") return true;
  if (!health.owned || !health.marker) return false;
  return new Set([
    "healthy",
    "generation-mismatch",
    "version-unsupported",
    "profile-entry-incomplete",
    "managed-bundle-missing",
    "managed-residue",
  ]).has(health.status);
}

async function unlinkManagedProfileResidue(health, options = {}) {
  if (
    !health ||
    health.status !== "managed-residue" ||
    health.dependencyPresent ||
    health.bundlePresent ||
    health.installationResolved ||
    !health.profileResolved ||
    !health.marker ||
    !isIntactManaged(health.profileResolved)
  ) {
    return { removed: false, reason: "not-exact-managed-residue" };
  }
  const managedRoot = resolveManagedRoot(options);
  const expectedGeneration =
    typeof options.residueExpectedGeneration === "string"
      ? options.residueExpectedGeneration
      : path.join(managedRoot, "generations", health.marker.bundleHash);
  // The remote deployment uses generationId directories under its own root;
  // callers can supply the exact ownership predicate without reimplementing
  // the safe isolate/verify/unlink sequence below.
  const generationOwned =
    typeof options.residueGenerationCheck === "function"
      ? options.residueGenerationCheck(health.profileResolved, expectedGeneration)
      : isManagedGenerationRecord(health.profileResolved, managedRoot, options) &&
        sameResolvedPath(health.profileResolved.packageDir, expectedGeneration, options.platform);
  if (!generationOwned) {
    return { removed: false, reason: "residue-target-mismatch" };
  }
  const profileDir =
    health.profileDir || resolveDshProfileDir(options.dshHome || resolveDshHome(options.env));
  const linkDir = path.dirname(packagePath(profileDir, BRIDGE_PACKAGE_NAME));
  let stat;
  let realTarget;
  try {
    stat = await fsp.lstat(linkDir);
    if (!stat.isSymbolicLink()) {
      return { removed: false, reason: "residue-not-link" };
    }
    realTarget = await fsp.realpath(linkDir);
  } catch (err) {
    return { removed: false, reason: "residue-inspection-failed", error: err };
  }
  if (!sameResolvedPath(realTarget, expectedGeneration, options.platform)) {
    return { removed: false, reason: "residue-link-target-mismatch" };
  }
  if (
    options.__testManagedProfileResidueHooks &&
    typeof options.__testManagedProfileResidueHooks.beforeIsolateMove === "function"
  ) {
    await options.__testManagedProfileResidueHooks.beforeIsolateMove({
      linkDir,
      expectedGeneration,
    });
  }
  const isolatedPath = `${linkDir}.clawd-removing-${crypto.randomUUID()}`;
  try {
    await fsp.rename(linkDir, isolatedPath);
  } catch (err) {
    return { removed: false, reason: "residue-isolation-failed", error: err };
  }
  let isolatedStat;
  let isolatedTarget;
  try {
    isolatedStat = await fsp.lstat(isolatedPath);
    isolatedTarget = await fsp.realpath(isolatedPath);
  } catch (err) {
    return {
      removed: false,
      reason: "residue-isolation-inspection-failed",
      residuePath: isolatedPath,
      error: err,
    };
  }
  if (
    !isolatedStat.isSymbolicLink() ||
    !sameResolvedPath(isolatedTarget, expectedGeneration, options.platform)
  ) {
    const restored = await restoreIsolatedProfileSymlink(isolatedPath, linkDir, options);
    return {
      removed: false,
      reason: restored ? "residue-target-changed" : "residue-isolation-changed",
      residuePath: restored ? null : isolatedPath,
    };
  }
  try {
    const unlink = options.unlinkManagedProfileLink || fsp.unlink.bind(fsp);
    await unlink(isolatedPath);
  } catch (err) {
    const restored = await restoreIsolatedProfileSymlink(isolatedPath, linkDir, options);
    return {
      removed: false,
      reason: restored ? "residue-unlink-failed" : "residue-unlink-restore-failed",
      residuePath: restored ? null : isolatedPath,
      error: err,
    };
  }
  return { removed: true, linkDir };
}

async function restoreIsolatedProfileSymlink(isolatedPath, linkDir, options = {}) {
  let target;
  try {
    target = await fsp.readlink(isolatedPath);
  } catch {
    return false;
  }
  try {
    await fsp.symlink(
      target,
      linkDir,
      (options.platform || process.platform) === "win32" ? "junction" : undefined
    );
  } catch {
    return false;
  }
  try {
    await fsp.unlink(isolatedPath);
    return true;
  } catch {
    return false;
  }
}

function enqueueMutation(operation) {
  const run = mutationTail.then(operation, operation);
  mutationTail = run.catch(() => {});
  return run;
}

// The generations/ tree is shared by both profiles, so any unresolved state on
// either side pauses deletion of every generation. Returns a short reason code
// or null. This never blocks that side's own install/verify work.
async function dshGenerationCleanupBlocker(options = {}) {
  const dshHome = options.dshHome || resolveDshHome(options.env);
  const profilesDir = path.join(dshHome, "profiles");
  // 1. profiles/ unreadable (missing is fine: there is nothing to protect).
  try {
    if (options.__testKeepaliveHooks && options.__testKeepaliveHooks.readdirProfilesError) {
      throw options.__testKeepaliveHooks.readdirProfilesError;
    }
    await fsp.readdir(profilesDir, { withFileTypes: true });
  } catch (err) {
    if (!(err && err.code === "ENOENT")) return "profiles-unreadable";
  }
  for (const profileName of DSH_PROFILE_NAMES) {
    const scoped = { ...options, profile: profileName };
    const profileDir = resolveDshProfileDir(dshHome, profileName);
    // 2. A symlinked profile directory cannot be trusted to identify its own package.
    let stat;
    try {
      stat = await fsp.lstat(profileDir);
    } catch (err) {
      if (err && err.code === "ENOENT") stat = null;
      else return `${profileName}:profile-unreadable`;
    }
    if (stat && stat.isSymbolicLink()) return `${profileName}:profile-symlink`;
    // 3. A present but unreadable or unparseable manifest is unresolved state.
    const manifestPath = path.join(profileDir, "package.json");
    let raw = null;
    try {
      raw = await fsp.readFile(manifestPath, "utf8");
    } catch (err) {
      if (!(err && err.code === "ENOENT")) return `${profileName}:manifest-unreadable`;
    }
    if (raw !== null) {
      try {
        JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
      } catch {
        return `${profileName}:manifest-invalid`;
      }
    }
    // 4. Interrupted profile-link removal or an unreadable residue directory.
    const residues = await listManagedProfileRemovalResidues(scoped);
    if (residues.unreadableError) return `${profileName}:residue-unreadable`;
    if (residues.paths.length) return `${profileName}:removal-residue`;
    // 5. A single inspection record, valid or not, fences the shared cleanup
    // until that side's target is re-verified and the record is cleared.
    if (await readInspectionLatch(scoped)) return `${profileName}:inspection-latch`;
    // 6. A broken repair record cannot be used to keep generations alive.
    const record = await readRepairOperation(scoped);
    if (record && record.invalid) return `${profileName}:${record.reason}`;
  }
  // 7. The web manual reference anchor is web-owned; unresolved means pause.
  const manualReference = await readManualGenerationReference(options);
  if (manualReference && manualReference.invalid) {
    const unreadable =
      manualReference.reason === "reference-directory-unreadable" ||
      manualReference.reason === "reference-unreadable";
    return `web:${unreadable ? "manual-reference-unreadable" : "manual-reference-invalid"}`;
  }
  return null;
}

async function cleanUnreferencedGenerations(activeHash, options = {}) {
  const blocked = await dshGenerationCleanupBlocker(options);
  if (blocked) return { paused: true, reason: blocked };
  const generationsDir = path.join(resolveManagedRoot(options), "generations");
  let entries;
  try {
    entries = await fsp.readdir(generationsDir, { withFileTypes: true });
  } catch {
    return { paused: false, removed: [] };
  }
  const removed = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === activeHash || entry.name.startsWith(".staging-"))
      continue;
    const candidate = path.join(generationsDir, entry.name);
    const marker = await readJson(path.join(candidate, MANIFEST_FILE));
    if (!marker || marker.owner !== MANAGED_OWNER || marker.bundleHash !== entry.name) continue;
    if (await isGenerationReferenced(candidate, options)) continue;
    await fsp.rm(candidate, { recursive: true, force: false });
    removed.push(entry.name);
  }
  return { paused: false, removed };
}

async function isGenerationReferenced(generationDir, options = {}) {
  const manualReference = await readManualGenerationReference(options);
  // An invalid anchor has lost the information needed to identify its one
  // protected generation. Conservatively retain every generation until the
  // user inspects the exact reference path.
  if (manualReference && manualReference.invalid) return true;
  if (
    isValidManualGenerationReference(manualReference) &&
    manualReference.bundleHash === path.basename(generationDir) &&
    sameResolvedPath(
      generationDir,
      path.join(resolveManagedRoot(options), "generations", manualReference.bundleHash),
      options.platform
    )
  )
    return true;
  // A pending two-step repair keeps its target generation alive; both profiles
  // share the managed namespace.
  if (await repairRecordReferencesGeneration(generationDir, options)) return true;
  const dshHome = options.dshHome || resolveDshHome(options.env);
  const profilesDir = path.join(dshHome, "profiles");
  let profiles = [];
  try {
    profiles = await fsp.readdir(profilesDir, { withFileTypes: true });
  } catch {}
  for (const profile of profiles) {
    if (!profile.isDirectory() || profile.name === "node_modules") continue;
    const profileDir = path.join(profilesDir, profile.name);
    const manifest = await readJson(path.join(profileDir, "package.json"));
    const spec = manifest && manifest.dependencies && manifest.dependencies[BRIDGE_PACKAGE_NAME];
    const sourcePath = dependencySourcePath(spec, profileDir);
    if (sourcePath && isPathWithin(sourcePath, generationDir)) return true;
    const materialized = await inspectResolvedPackage(
      packagePath(profileDir, BRIDGE_PACKAGE_NAME),
      "reference-check"
    );
    if (
      isIntactManaged(materialized) &&
      materialized.clawdManifest.bundleHash === path.basename(generationDir)
    )
      return true;
  }
  // The shared profiles/node_modules tree is DSH's application dependency
  // closure, not a Clawd ownership anchor. A flat fallback must not retain a
  // generation after the real profile reference is gone. Check both profiles.
  for (const root of [
    resolveDshProfileDir(dshHome, WEB_PROFILE_NAME),
    resolveDshProfileDir(dshHome, DESKTOP_PROFILE_NAME),
  ]) {
    const manifestPath = packagePath(root, BRIDGE_PACKAGE_NAME);
    try {
      const realPackageDir = path.dirname(await fsp.realpath(manifestPath));
      if (isPathWithin(realPackageDir, generationDir)) return true;
    } catch {}
    const materialized = await inspectResolvedPackage(manifestPath, "reference-check");
    if (
      isIntactManaged(materialized) &&
      materialized.clawdManifest.bundleHash === path.basename(generationDir)
    )
      return true;
  }
  return false;
}

async function discardCreatedGenerationIfUnreferenced(generation, _health, options = {}) {
  if (!generation || generation.created !== true) return { paused: false };
  const blocked = await dshGenerationCleanupBlocker(options);
  if (blocked) return { paused: true, reason: blocked };
  const generationsDir = path.join(resolveManagedRoot(options), "generations");
  const candidate = path.resolve(generation.generationDir);
  if (!candidate.startsWith(`${path.resolve(generationsDir)}${path.sep}`)) return { paused: false };
  const marker = await readJson(path.join(candidate, MANIFEST_FILE));
  if (!marker || marker.owner !== MANAGED_OWNER || marker.bundleHash !== generation.bundleHash)
    return { paused: false };
  // Inspect the exact generation rather than trusting a health record that may
  // describe the previous managed version. A manifest row referencing this
  // candidate counts even when pnpm did not materialize the package yet.
  if (await isGenerationReferenced(candidate, options)) return { paused: false };
  await fsp.rm(candidate, { recursive: true, force: false });
  return { paused: false, removed: true };
}

module.exports = {
  acquireMutationLock,
  classifyDeepSeekHarnessProfile,
  cleanUnreferencedGenerations,
  clearInspectionLatch,
  clearManualGenerationReference,
  clearRepairOperation,
  discardCreatedGenerationIfUnreferenced,
  enqueueMutation,
  hasMutableManagedState,
  inspectDeepSeekHarnessDiskSync,
  isGenerationReferenced,
  listManagedProfileRemovalResidues,
  listManagedProfileRemovalResiduesSync,
  managedProfileRemovalResidueHealth,
  promoteGeneration,
  readInspectionLatch,
  readInspectionLatchSync,
  readManualGenerationReference,
  readManualGenerationReferenceSync,
  readRepairOperation,
  repairOperationEvidenceSync,
  unlinkManagedProfileResidue,
  writeInspectionLatch,
  writeManualGenerationReference,
  writeRepairOperation,
};
