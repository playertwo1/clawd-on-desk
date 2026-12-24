"use strict";

// Settings → Remote SSH profile, deployment, identity-rotation, and runtime-mode commands.
// Transport-agnostic: imports nothing from electron, settings-store, or settings-controller.

const {
  validateProfile: validateRemoteSshProfile,
  sanitizeProfile: sanitizeRemoteSshProfile,
  isValidDetectedRemoteNodeBin,
  isValidDetectedRemoteNodeVersion,
  isValidDetectedRemoteNodeSource,
  deployTargetFingerprint,
  deployTargetDrift,
  normalizeManagedDeployTargets,
  sanitizeManagedDeployTarget,
  remoteAccountKey,
  isValidInstallId,
  sanitizeIsolatedRuntime,
  sanitizeRuntimeModeTxn,
  REMOTE_RUNTIME_MODE_ACCOUNT_DEFAULT,
  REMOTE_RUNTIME_MODE_PROFILE_ISOLATED,
  ACCOUNT_DEFAULT_RUNTIME_KEY,
  REMOTE_LAYOUT_VERSION,
} = require("./remote-ssh-profile");
const {
  createIdentityTxn,
  updateIdentityTxnStep,
  commitIdentityTxn,
  cloneRecoverRemoteSsh,
  forceRevokeOldIdentity,
  abortIdentityTxnToEmergencyNonce,
} = require("./remote-ssh-identity");

// ── Remote SSH profile commands ──
//
// Three commands route through the controller so the IPC layer never writes
// prefs directly. Each returns `{ status, commit }` so the controller can
// atomically validate + write the new `remoteSsh` field.
//
// id semantics: `add` requires the caller to supply an id (the renderer
// generates a uuid). This keeps the renderer in charge of the id it'll later
// reference for connect/disconnect, avoiding a roundtrip race.

function _remoteSshSnapshot(deps) {
  const snap = (deps && deps.snapshot) || {};
  const cur = snap.remoteSsh && typeof snap.remoteSsh === "object" ? snap.remoteSsh : {};
  const profiles = Array.isArray(cur.profiles) ? cur.profiles.slice() : [];
  const out = { profiles };
  if (isValidInstallId(cur.installId)) out.installId = cur.installId;
  return out;
}

const REMOTE_SSH_TRUSTED_PROFILE_FIELDS = Object.freeze([
  "routingNonce",
  "previousNonce",
  "previousExpiresAt",
  "identityTxn",
  "runtimeModeTxn",
  "isolatedActive",
  "runtimeKeyConflict",
  "isolatedRuntime",
]);
const REMOTE_SSH_DEPLOYMENT_METADATA_FIELDS = Object.freeze([
  "remotePlatform",
  "lastDeployedAt",
  "managedDeployTargets",
  "detectedRemoteNodeBin",
  "detectedRemoteNodeVersion",
  "detectedRemoteNodeSource",
  "detectedRemoteNodeAt",
  "remoteHome",
]);

function stripTrustedRemoteProfileFields(profile) {
  for (const field of [
    ...REMOTE_SSH_TRUSTED_PROFILE_FIELDS,
    ...REMOTE_SSH_DEPLOYMENT_METADATA_FIELDS,
  ]) {
    delete profile[field];
  }
}

function preserveTrustedRemoteProfileFields(target, source) {
  for (const field of REMOTE_SSH_TRUSTED_PROFILE_FIELDS) {
    if (source && source[field] !== undefined) target[field] = source[field];
  }
}

function normalizeRemoteNodeDetection(
  input,
  detectedAtFallback = Date.now(),
  remotePlatform = "posix"
) {
  if (!input || typeof input !== "object") return null;
  const nodeBin = input.nodeBin || input.detectedRemoteNodeBin;
  if (!isValidDetectedRemoteNodeBin(nodeBin, remotePlatform)) return null;

  const out = {
    detectedRemoteNodeBin: nodeBin,
  };
  const version = input.version || input.detectedRemoteNodeVersion;
  if (isValidDetectedRemoteNodeVersion(version)) {
    out.detectedRemoteNodeVersion = version;
  }
  const source = input.source || input.detectedRemoteNodeSource;
  if (isValidDetectedRemoteNodeSource(source)) {
    out.detectedRemoteNodeSource = source;
  }
  const detectedAt = Number.isFinite(input.detectedAt)
    ? input.detectedAt
    : Number.isFinite(input.detectedRemoteNodeAt)
      ? input.detectedRemoteNodeAt
      : detectedAtFallback;
  if (Number.isFinite(detectedAt) && detectedAt > 0) {
    out.detectedRemoteNodeAt = detectedAt;
  }
  return out;
}

function copyRemoteNodeDetection(target, source) {
  if (
    !target ||
    !source ||
    !isValidDetectedRemoteNodeBin(source.detectedRemoteNodeBin, target.remotePlatform || "posix")
  )
    return;
  target.detectedRemoteNodeBin = source.detectedRemoteNodeBin;
  if (isValidDetectedRemoteNodeVersion(source.detectedRemoteNodeVersion)) {
    target.detectedRemoteNodeVersion = source.detectedRemoteNodeVersion;
  }
  if (isValidDetectedRemoteNodeSource(source.detectedRemoteNodeSource)) {
    target.detectedRemoteNodeSource = source.detectedRemoteNodeSource;
  }
  if (Number.isFinite(source.detectedRemoteNodeAt) && source.detectedRemoteNodeAt > 0) {
    target.detectedRemoteNodeAt = source.detectedRemoteNodeAt;
  }
}

function remoteSshAddProfile(payload, deps) {
  if (
    payload &&
    payload.tunnelMode !== undefined &&
    payload.tunnelMode !== "reverse" &&
    payload.tunnelMode !== "stdio"
  ) {
    return { status: "error", message: "profile.tunnelMode must be reverse or stdio" };
  }
  const profile = sanitizeRemoteSshProfile(payload);
  if (!profile) {
    const detail = validateRemoteSshProfile(payload || {});
    return {
      status: "error",
      message: detail.status === "error" ? detail.message : "remoteSsh.add: invalid profile",
    };
  }
  const next = _remoteSshSnapshot(deps);
  if (next.profiles.some((p) => p.id === profile.id)) {
    return { status: "error", message: `remoteSsh.add: profile id "${profile.id}" already exists` };
  }
  // Ownership metadata is server-issued only after a successful deploy.
  // Renderer input must never be able to manufacture cleanup authority.
  stripTrustedRemoteProfileFields(profile);
  next.profiles.push(profile);
  return { status: "ok", commit: { remoteSsh: next } };
}

function remoteSshUpdateProfile(payload, deps) {
  if (!payload || typeof payload !== "object") {
    return { status: "error", message: "remoteSsh.update: payload must be an object" };
  }
  if (
    payload &&
    payload.tunnelMode !== undefined &&
    payload.tunnelMode !== "reverse" &&
    payload.tunnelMode !== "stdio"
  ) {
    return { status: "error", message: "profile.tunnelMode must be reverse or stdio" };
  }
  const profile = sanitizeRemoteSshProfile(payload);
  if (!profile) {
    const detail = validateRemoteSshProfile(payload || {});
    return {
      status: "error",
      message: detail.status === "error" ? detail.message : "remoteSsh.update: invalid profile",
    };
  }
  const next = _remoteSshSnapshot(deps);
  const idx = next.profiles.findIndex((p) => p.id === profile.id);
  if (idx === -1) {
    return { status: "error", message: `remoteSsh.update: profile id "${profile.id}" not found` };
  }
  // Preserve original createdAt if caller didn't supply one new.
  const prev = next.profiles[idx];
  if (prev.runtimeModeTxn) {
    return {
      status: "error",
      message: "remoteSsh.update: finish the runtime mode transaction before editing this profile",
    };
  }
  if (Number.isFinite(prev.createdAt) && !Number.isFinite(payload.createdAt)) {
    profile.createdAt = prev.createdAt;
  }
  // Runtime identity is server-owned. A normal profile edit must not switch
  // layouts merely because the renderer omits these hidden fields, and a
  // forged settings command must not bypass the dedicated, confirmation-gated
  // runtime-mode transaction.
  profile.runtimeMode = prev.runtimeMode || REMOTE_RUNTIME_MODE_ACCOUNT_DEFAULT;
  profile.runtimeKey =
    profile.runtimeMode === REMOTE_RUNTIME_MODE_PROFILE_ISOLATED
      ? prev.runtimeKey
      : ACCOUNT_DEFAULT_RUNTIME_KEY;
  profile.layoutVersion = Number.isInteger(prev.layoutVersion)
    ? prev.layoutVersion
    : REMOTE_LAYOUT_VERSION;
  // Preserve lastDeployedAt across cosmetic edits (label, autoStartCodexMonitor,
  // connectOnLaunch). Only clear it when deploy target fields drifted — those
  // changes mean the previous deploy is no longer valid for the new target,
  // so the UI should re-warn "never deployed" until user runs Deploy again.
  // Use deployTargetFingerprint to normalize port-22-vs-undefined and empty
  // optional strings before comparing — naive prev[f] === profile[f] would
  // false-flag "port drift" when prev had port:22 and the UI saveBtn omitted
  // the default 22 from the payload.
  const drift = deployTargetDrift(deployTargetFingerprint(prev), deployTargetFingerprint(profile));
  const transportModeChanged =
    (prev.sshTransportMode || "auto") !== (profile.sshTransportMode || "auto");
  if (
    (drift || transportModeChanged) &&
    typeof deps.isRemoteSshTransportBusy === "function" &&
    deps.isRemoteSshTransportBusy(profile.id)
  ) {
    return {
      status: "error",
      reason: "serialized_transport_busy",
      message: "Disconnect this Remote SSH profile before editing its transport target or mode",
    };
  }
  // Deployment stamps and cleanup ownership are server-issued metadata.
  // Ignore anything supplied by the renderer, then restore only the trusted
  // values already present in the current settings snapshot.
  stripTrustedRemoteProfileFields(profile);
  preserveTrustedRemoteProfileFields(profile, prev);
  // Ownership history is independent of whether the current form still
  // points at the deployed target. Preserve it across A → B edits so delete
  // later cleans the actual managed account(s), never the current guess.
  const managedDeployTargets = normalizeManagedDeployTargets(prev.managedDeployTargets);
  if (managedDeployTargets.length) profile.managedDeployTargets = managedDeployTargets;
  if (drift === null) {
    if (prev.remotePlatform !== undefined) profile.remotePlatform = prev.remotePlatform;
    if (Number.isFinite(prev.lastDeployedAt)) {
      profile.lastDeployedAt = prev.lastDeployedAt;
    }
    if (profile.detectedRemoteNodeBin === undefined) {
      copyRemoteNodeDetection(profile, prev);
    }
    if (typeof prev.remoteHome === "string") profile.remoteHome = prev.remoteHome;
  }
  next.profiles[idx] = profile;
  return { status: "ok", commit: { remoteSsh: next } };
}

function remoteSshApplyInstallationIdentity(payload, deps) {
  const installId = payload && payload.installId;
  if (!isValidInstallId(installId)) {
    return { status: "error", message: "remoteSsh.applyInstallationIdentity.installId is invalid" };
  }
  const current = _remoteSshSnapshot(deps);
  if (payload.cloneRecoveryRequired === true) {
    return {
      status: "ok",
      commit: { remoteSsh: cloneRecoverRemoteSsh(current, installId) },
      cloneRecovered: true,
    };
  }
  return {
    status: "ok",
    commit: { remoteSsh: { ...current, installId } },
  };
}

function remoteSshBeginIdentityRotation(payload, deps) {
  const id = payload && payload.id;
  const next = _remoteSshSnapshot(deps);
  const idx = next.profiles.findIndex((profile) => profile.id === id);
  if (idx === -1)
    return { status: "error", message: "remoteSsh.beginIdentityRotation: profile not found" };
  const current = next.profiles[idx];
  const remotePlatform = payload.remotePlatform || "posix";
  if (
    payload.expectedTarget &&
    (deployTargetDrift(
      deployTargetFingerprint(current),
      deployTargetFingerprint(payload.expectedTarget)
    ) ||
      (current.sshTransportMode || "auto") !== (payload.expectedTarget.sshTransportMode || "auto"))
  ) {
    return {
      status: "error",
      reason: "profile_changed",
      message: "SSH target changed during platform discovery; retry deployment.",
    };
  }
  if (remotePlatform !== "posix" && remotePlatform !== "win32") {
    return { status: "error", message: "remoteSsh.beginIdentityRotation: invalid remote platform" };
  }
  if (current.identityTxn && current.identityTxn.phase !== "committed") {
    if ((current.identityTxn.remotePlatform || "posix") !== remotePlatform) {
      if (
        Object.values(current.identityTxn.steps || {}).some(
          (step) => step.status === "done" || step.status === "failed"
        )
      ) {
        return {
          status: "error",
          reason: "identity_txn_platform_mismatch",
          message:
            "The pending identity transaction belongs to another remote platform; resolve it before deploying.",
        };
      }
      const previousTxn = current.identityTxn;
      // A platform retry continues the original rotation and its grace period.
      // A null source stays revoked; the 1ms expiry is only a schema placeholder.
      const txn = createIdentityTxn(
        { ...current, identityTxn: null, routingNonce: previousTxn.fromNonce },
        {
          remotePlatform,
          now: () => previousTxn.startedAt,
          previousNonceTtlMs: 1,
        }
      );
      if (previousTxn.fromNonce) txn.previousExpiresAt = previousTxn.previousExpiresAt;
      next.profiles[idx] = { ...current, identityTxn: txn };
      return { status: "ok", commit: { remoteSsh: next }, identityTxn: txn };
    }
    return { status: "ok", noop: true, identityTxn: current.identityTxn };
  }
  // Randomness and time sources are main-process authority. Never accept
  // renderer-supplied options here, even though the IPC boundary also blocks
  // this internal command.
  const txn = createIdentityTxn(current, { remotePlatform });
  next.profiles[idx] = { ...current, identityTxn: txn };
  return { status: "ok", commit: { remoteSsh: next }, identityTxn: txn };
}

function remoteSshUpdateIdentityStep(payload, deps) {
  const { id, step, value } = payload || {};
  const next = _remoteSshSnapshot(deps);
  const idx = next.profiles.findIndex((profile) => profile.id === id);
  if (idx === -1)
    return { status: "error", message: "remoteSsh.updateIdentityStep: profile not found" };
  const current = next.profiles[idx];
  if (!current.identityTxn)
    return { status: "error", message: "remoteSsh.updateIdentityStep: no active transaction" };
  const txn = updateIdentityTxnStep(current.identityTxn, step, value, current);
  next.profiles[idx] = { ...current, identityTxn: txn };
  return { status: "ok", commit: { remoteSsh: next }, identityTxn: txn };
}

function remoteSshCommitIdentityRotation(payload, deps) {
  const id = payload && payload.id;
  const next = _remoteSshSnapshot(deps);
  const idx = next.profiles.findIndex((profile) => profile.id === id);
  if (idx === -1)
    return { status: "error", message: "remoteSsh.commitIdentityRotation: profile not found" };
  const current = next.profiles[idx];
  if (!current.identityTxn)
    return { status: "error", message: "remoteSsh.commitIdentityRotation: no active transaction" };
  const committed = commitIdentityTxn(current, current.identityTxn);
  next.profiles[idx] = committed;
  return { status: "ok", commit: { remoteSsh: next }, routingNonce: committed.routingNonce };
}

function remoteSshForceRevoke(payload, deps) {
  const id = payload && payload.id;
  const next = _remoteSshSnapshot(deps);
  const idx = next.profiles.findIndex((profile) => profile.id === id);
  if (idx === -1) return { status: "error", message: "remoteSsh.forceRevoke: profile not found" };
  const current = next.profiles[idx];
  if (!payload || payload.confirmed !== true) {
    return { status: "error", message: "remoteSsh.forceRevoke requires confirmed:true" };
  }
  const mode = payload.mode || "old";
  if (mode !== "old" && mode !== "all") {
    return { status: "error", message: "remoteSsh.forceRevoke.mode must be old or all" };
  }
  const updated =
    mode === "old" ? forceRevokeOldIdentity(current) : abortIdentityTxnToEmergencyNonce(current);
  next.profiles[idx] = updated;
  return {
    status: "ok",
    commit: { remoteSsh: next },
    identityTxn: updated.identityTxn || null,
  };
}

function remoteSshBeginRuntimeModeSwitch(payload, deps) {
  const { id, runtimeMode } = payload || {};
  const next = _remoteSshSnapshot(deps);
  const idx = next.profiles.findIndex((profile) => profile.id === id);
  if (idx === -1)
    return { status: "error", message: "remoteSsh.beginRuntimeModeSwitch: profile not found" };
  if (
    runtimeMode !== REMOTE_RUNTIME_MODE_ACCOUNT_DEFAULT &&
    runtimeMode !== REMOTE_RUNTIME_MODE_PROFILE_ISOLATED
  ) {
    return { status: "error", message: "remoteSsh.beginRuntimeModeSwitch.runtimeMode is invalid" };
  }
  const current = next.profiles[idx];
  if (current.remotePlatform === "win32" && runtimeMode === REMOTE_RUNTIME_MODE_PROFILE_ISOLATED) {
    return { status: "error", reason: "windows_profile_isolated_unsupported" };
  }
  if (current.identityTxn && current.identityTxn.phase !== "committed") {
    return {
      status: "error",
      message: "remoteSsh.beginRuntimeModeSwitch: identity transaction is active",
    };
  }
  if (current.runtimeModeTxn) {
    if (current.runtimeModeTxn.toMode === runtimeMode) {
      return { status: "ok", noop: true, runtimeModeTxn: current.runtimeModeTxn };
    }
    return {
      status: "error",
      message: "remoteSsh.beginRuntimeModeSwitch: another target mode is already pending",
    };
  }
  const currentMode = current.runtimeMode || REMOTE_RUNTIME_MODE_ACCOUNT_DEFAULT;
  const currentKey = current.runtimeKey || ACCOUNT_DEFAULT_RUNTIME_KEY;
  if (currentMode === runtimeMode) {
    return { status: "ok", noop: true };
  }
  const runtimeKey =
    runtimeMode === REMOTE_RUNTIME_MODE_ACCOUNT_DEFAULT
      ? ACCOUNT_DEFAULT_RUNTIME_KEY
      : payload.runtimeKey;
  const txn = sanitizeRuntimeModeTxn({
    fromMode: currentMode,
    fromKey: currentKey,
    toMode: runtimeMode,
    toKey: runtimeKey,
    layoutVersion: REMOTE_LAYOUT_VERSION,
    phase: "prepared",
    startedAt: Date.now(),
  });
  if (!txn) {
    return { status: "error", message: "remoteSsh.beginRuntimeModeSwitch target is invalid" };
  }
  if (
    txn.toMode === REMOTE_RUNTIME_MODE_PROFILE_ISOLATED &&
    next.profiles.some(
      (profile, profileIndex) =>
        profileIndex !== idx &&
        profile.runtimeMode === REMOTE_RUNTIME_MODE_PROFILE_ISOLATED &&
        profile.runtimeKey === txn.toKey
    )
  ) {
    return {
      status: "error",
      message: "remoteSsh.beginRuntimeModeSwitch runtime key is already owned by another profile",
    };
  }
  next.profiles[idx] = { ...current, runtimeModeTxn: txn };
  return { status: "ok", commit: { remoteSsh: next }, runtimeModeTxn: txn };
}

function remoteSshAdvanceRuntimeModeSwitch(payload, deps) {
  const { id, phase } = payload || {};
  const next = _remoteSshSnapshot(deps);
  const idx = next.profiles.findIndex((profile) => profile.id === id);
  if (idx === -1)
    return { status: "error", message: "remoteSsh.advanceRuntimeModeSwitch: profile not found" };
  const current = next.profiles[idx];
  const txn = sanitizeRuntimeModeTxn(current.runtimeModeTxn);
  if (!txn) {
    return { status: "error", message: "remoteSsh.advanceRuntimeModeSwitch: no valid transaction" };
  }
  const allowed =
    (txn.phase === "prepared" && phase === "cleanup-done") ||
    (txn.phase === "cleanup-done" &&
      txn.toMode === REMOTE_RUNTIME_MODE_PROFILE_ISOLATED &&
      phase === "bootstrap-done");
  if (!allowed) {
    if (txn.phase === phase) return { status: "ok", noop: true, runtimeModeTxn: txn };
    return {
      status: "error",
      message: `remoteSsh.advanceRuntimeModeSwitch cannot advance ${txn.phase} to ${String(phase)}`,
    };
  }
  const advanced = { ...txn, phase };
  next.profiles[idx] = { ...current, runtimeModeTxn: advanced };
  return { status: "ok", commit: { remoteSsh: next }, runtimeModeTxn: advanced };
}

function remoteSshSwitchRuntimeMode(payload, deps) {
  const { id } = payload || {};
  const next = _remoteSshSnapshot(deps);
  const idx = next.profiles.findIndex((profile) => profile.id === id);
  if (idx === -1)
    return { status: "error", message: "remoteSsh.switchRuntimeMode: profile not found" };
  const current = next.profiles[idx];
  const txn = sanitizeRuntimeModeTxn(current.runtimeModeTxn);
  if (!txn)
    return { status: "error", message: "remoteSsh.switchRuntimeMode: no valid transaction" };
  const ready =
    txn.toMode === REMOTE_RUNTIME_MODE_PROFILE_ISOLATED
      ? txn.phase === "bootstrap-done"
      : txn.phase === "cleanup-done";
  if (!ready) {
    return {
      status: "error",
      message: `remoteSsh.switchRuntimeMode: transaction phase ${txn.phase} is not ready`,
    };
  }
  const rawCandidate = {
    ...current,
    runtimeMode: txn.toMode,
    runtimeKey: txn.toKey,
    layoutVersion: REMOTE_LAYOUT_VERSION,
    isolatedActive: false,
    runtimeKeyConflict: false,
    managedDeployTargets: [],
  };
  for (const field of [
    "routingNonce",
    "previousNonce",
    "previousExpiresAt",
    "identityTxn",
    "runtimeModeTxn",
    "lastDeployedAt",
    "remoteHome",
    "isolatedRuntime",
  ]) {
    delete rawCandidate[field];
  }
  const candidate = sanitizeRemoteSshProfile(rawCandidate);
  if (!candidate)
    return { status: "error", message: "remoteSsh.switchRuntimeMode target is invalid" };
  if (
    candidate.runtimeMode === REMOTE_RUNTIME_MODE_PROFILE_ISOLATED &&
    next.profiles.some(
      (profile, profileIndex) =>
        profileIndex !== idx &&
        profile.runtimeMode === REMOTE_RUNTIME_MODE_PROFILE_ISOLATED &&
        profile.runtimeKey === candidate.runtimeKey
    )
  ) {
    return {
      status: "error",
      message: "remoteSsh.switchRuntimeMode runtime key is already owned by another profile",
    };
  }
  next.profiles[idx] = candidate;
  return { status: "ok", commit: { remoteSsh: next }, profile: candidate };
}

// Stamp deploy completion onto a profile WITHOUT touching any other field.
// Use this from the deploy IPC handler instead of remoteSsh.update with a
// pre-deploy profile snapshot — deploy can take 30+ seconds, during which
// the user may have edited the profile. Re-writing the whole profile from
// the snapshot would clobber those edits (lost-update race).
//
// expectedTarget is an optional fingerprint of {host, port, identityFile,
// remoteForwardPort, hostPrefix} captured by the caller at deploy start.
// If the current profile's target fields drifted away from that fingerprint,
// the deploy ran against an old target — we no-op rather than falsely claim
// the new (drifted) configuration is "deployed". Caller learns from the
// noop+targetDrift response and can prompt the user to redeploy.
function remoteSshMarkDeployed(payload, deps) {
  if (!payload || typeof payload !== "object") {
    return { status: "error", message: "remoteSsh.markDeployed: payload must be an object" };
  }
  const { id, deployedAt, expectedTarget } = payload;
  if (typeof id !== "string" || !id) {
    return { status: "error", message: "remoteSsh.markDeployed.id must be a non-empty string" };
  }
  if (!Number.isFinite(deployedAt) || deployedAt <= 0) {
    return {
      status: "error",
      message: "remoteSsh.markDeployed.deployedAt must be a positive finite number",
    };
  }
  const next = _remoteSshSnapshot(deps);
  const idx = next.profiles.findIndex((p) => p.id === id);
  if (idx === -1) {
    // Profile was deleted mid-deploy — silently skip rather than error.
    return { status: "ok", noop: true, reason: "profile_deleted" };
  }
  const current = next.profiles[idx];
  const remotePlatform = payload.remotePlatform || "posix";
  if (remotePlatform !== "posix" && remotePlatform !== "win32") {
    return { status: "error", message: "remoteSsh.markDeployed: invalid remote platform" };
  }
  const remoteNode = normalizeRemoteNodeDetection(
    payload.remoteNode || payload,
    deployedAt,
    remotePlatform
  );
  const targetAtDeployStart =
    expectedTarget && typeof expectedTarget === "object" ? expectedTarget : current;
  const ownedTarget = sanitizeManagedDeployTarget({
    ...deployTargetFingerprint(targetAtDeployStart),
    ...(payload.remotePlatform !== undefined ? { remotePlatform } : {}),
    ...(payload.sshTransportHint ? { sshTransportHint: payload.sshTransportHint } : {}),
    ...(remoteNode || {}),
    ...(isValidInstallId(payload.installId) && typeof payload.remoteHome === "string"
      ? {
          profileId: id,
          installId: payload.installId,
          remoteHome: payload.remoteHome,
        }
      : {}),
    deployedAt,
  });
  if (!ownedTarget) {
    return {
      status: "error",
      message: "remoteSsh.markDeployed: invalid deployment ownership target",
    };
  }
  const ownedTargets = normalizeManagedDeployTargets([
    ...(current.managedDeployTargets || []).filter(
      (target) => remoteAccountKey(target) !== remoteAccountKey(ownedTarget)
    ),
    ownedTarget,
  ]);
  if (expectedTarget && typeof expectedTarget === "object") {
    // Normalize both sides through deployTargetFingerprint so port-22 vs
    // undefined / empty-string vs missing don't false-flag drift. This also
    // means the IPC caller's expectedTarget can be a raw profile-shaped
    // object — fingerprint normalizes it the same way.
    const drift = deployTargetDrift(
      deployTargetFingerprint(current),
      deployTargetFingerprint(expectedTarget)
    );
    if (drift) {
      const updatedProfile = { ...current, managedDeployTargets: ownedTargets };
      const newProfiles = next.profiles.slice();
      newProfiles[idx] = updatedProfile;
      return {
        status: "ok",
        commit: { remoteSsh: { ...next, profiles: newProfiles } },
        noop: true,
        reason: "target_drift",
        targetDrift: drift,
        message: `remoteSsh.markDeployed: profile ${id}.${drift} changed during deploy; ownership recorded without stamping current target`,
      };
    }
  }
  // Only mutate deployment metadata — every other field stays as-is so
  // concurrent user edits (label / autoStartCodexMonitor / connectOnLaunch)
  // survive.
  const updatedProfile = {
    ...current,
    ...(payload.remotePlatform !== undefined ? { remotePlatform } : {}),
    lastDeployedAt: deployedAt,
    managedDeployTargets: ownedTargets,
  };
  if (remoteNode) copyRemoteNodeDetection(updatedProfile, remoteNode);
  if (typeof payload.remoteHome === "string") updatedProfile.remoteHome = payload.remoteHome;
  if (payload.isolation && current.runtimeMode === "profile-isolated") {
    const isolatedRuntime = sanitizeIsolatedRuntime({
      ...payload.isolation,
      verifiedAt: deployedAt,
    });
    if (!isolatedRuntime) {
      return {
        status: "error",
        message: "remoteSsh.markDeployed: invalid isolated runtime evidence",
      };
    }
    updatedProfile.isolatedRuntime = isolatedRuntime;
    const normalizedProfile = sanitizeRemoteSshProfile(updatedProfile);
    if (!normalizedProfile) {
      return {
        status: "error",
        message: "remoteSsh.markDeployed: isolation evidence does not match the profile layout",
      };
    }
    updatedProfile.isolatedActive = normalizedProfile.isolatedActive === true;
  } else if (current.runtimeMode !== "profile-isolated") {
    delete updatedProfile.isolatedRuntime;
    updatedProfile.isolatedActive = false;
  }
  const newProfiles = next.profiles.slice();
  newProfiles[idx] = updatedProfile;
  return {
    status: "ok",
    commit: { remoteSsh: { ...next, profiles: newProfiles } },
  };
}

function remoteSshMarkRemoteNode(payload, deps) {
  if (!payload || typeof payload !== "object") {
    return { status: "error", message: "remoteSsh.markRemoteNode: payload must be an object" };
  }
  const { id, expectedTarget } = payload;
  if (typeof id !== "string" || !id) {
    return { status: "error", message: "remoteSsh.markRemoteNode.id must be a non-empty string" };
  }
  const next = _remoteSshSnapshot(deps);
  const idx = next.profiles.findIndex((p) => p.id === id);
  const current = idx === -1 ? null : next.profiles[idx];
  const remoteNode = normalizeRemoteNodeDetection(
    payload,
    Date.now(),
    (current && current.remotePlatform) || "posix"
  );
  if (!remoteNode) {
    return {
      status: "error",
      message: `remoteSsh.markRemoteNode.nodeBin must be an absolute ${current && current.remotePlatform === "win32" ? "Windows" : "POSIX"} path`,
    };
  }
  if (idx === -1) {
    return { status: "ok", noop: true, reason: "profile_deleted" };
  }
  if (expectedTarget && typeof expectedTarget === "object") {
    const drift = deployTargetDrift(
      deployTargetFingerprint(current),
      deployTargetFingerprint(expectedTarget)
    );
    if (drift) {
      return {
        status: "ok",
        noop: true,
        reason: "target_drift",
        targetDrift: drift,
        message: `remoteSsh.markRemoteNode: profile ${id}.${drift} changed during detection; not stamping`,
      };
    }
  }
  const updatedProfile = { ...current };
  copyRemoteNodeDetection(updatedProfile, remoteNode);
  const newProfiles = next.profiles.slice();
  newProfiles[idx] = updatedProfile;
  return {
    status: "ok",
    commit: { remoteSsh: { ...next, profiles: newProfiles } },
  };
}

function remoteSshDeleteProfile(payload, deps) {
  const id =
    typeof payload === "string"
      ? payload
      : payload && typeof payload === "object"
        ? payload.id
        : null;
  if (typeof id !== "string" || !id) {
    return { status: "error", message: "remoteSsh.delete: id must be a non-empty string" };
  }
  const next = _remoteSshSnapshot(deps);
  const idx = next.profiles.findIndex((p) => p.id === id);
  if (idx === -1) {
    // No-op rather than error — UI may have raced with a re-render.
    return { status: "ok", noop: true };
  }
  if (next.profiles[idx].runtimeModeTxn) {
    return {
      status: "error",
      message: "remoteSsh.delete: finish the runtime mode transaction before deleting this profile",
    };
  }
  if (next.profiles[idx].identityTxn && next.profiles[idx].identityTxn.phase !== "committed") {
    return {
      status: "error",
      message:
        "remoteSsh.delete: finish or force-revoke the identity transaction before deleting this profile",
    };
  }
  next.profiles.splice(idx, 1);
  return { status: "ok", commit: { remoteSsh: next } };
}

// Share a domain lock across all remoteSsh.* commands so concurrent
// invocations against the same prefs field serialize.
remoteSshAddProfile.lockKey = "remoteSsh";
remoteSshUpdateProfile.lockKey = "remoteSsh";
remoteSshDeleteProfile.lockKey = "remoteSsh";
remoteSshMarkDeployed.lockKey = "remoteSsh";
remoteSshMarkRemoteNode.lockKey = "remoteSsh";
remoteSshApplyInstallationIdentity.lockKey = "remoteSsh";
remoteSshBeginIdentityRotation.lockKey = "remoteSsh";
remoteSshUpdateIdentityStep.lockKey = "remoteSsh";
remoteSshCommitIdentityRotation.lockKey = "remoteSsh";
remoteSshForceRevoke.lockKey = "remoteSsh";
remoteSshBeginRuntimeModeSwitch.lockKey = "remoteSsh";
remoteSshAdvanceRuntimeModeSwitch.lockKey = "remoteSsh";
remoteSshSwitchRuntimeMode.lockKey = "remoteSsh";

module.exports = {
  remoteSshAddProfile,
  remoteSshUpdateProfile,
  remoteSshDeleteProfile,
  remoteSshMarkDeployed,
  remoteSshMarkRemoteNode,
  remoteSshApplyInstallationIdentity,
  remoteSshBeginIdentityRotation,
  remoteSshUpdateIdentityStep,
  remoteSshCommitIdentityRotation,
  remoteSshForceRevoke,
  remoteSshBeginRuntimeModeSwitch,
  remoteSshAdvanceRuntimeModeSwitch,
  remoteSshSwitchRuntimeMode,
};
