"use strict";

const childProcess = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const { buildSshArgs, buildScpArgs } = require("../remote-ssh-runtime");
const { discoverWindowsRemoteNode } = require("../remote-ssh-node");
const { REMOTE_NODE_LAUNCH_COMMAND } = require("../remote-ssh-node-launch");
const {
  buildWindowsOperationFrame,
  windowsUserInstallerBudgets,
} = require("../remote-ssh-win-ops");
const {
  resolveRemoteRuntimeLayout,
  remoteLayoutDirectories,
  toRemoteSftpPath,
} = require("../remote-ssh-layout");
const { buildRemoteIdentityDocument } = require("../remote-ssh-identity");
const { isValidHostPrefix } = require("../remote-ssh-profile");
const {
  HOOK_FILES,
  DSH_BRIDGE_DIR,
  DSH_ASSET_FILES,
  DSH_INSTALLER_TIMEOUT_MS,
  dshRemoteRoot,
  dshDefaultHome,
  localClawdVersion,
  spawnAndWait,
  managedTransportIsActive,
  requiresManualLockInspection,
  buildScpRemoteTarget,
} = require("./shared");

async function runWindowsDeployOperation({
  profile,
  spawn,
  runtime,
  layout,
  execPath,
  operation,
  mutation = false,
  timeoutMs,
  transportWait = spawnAndWait,
  ...args
}) {
  const frame = buildWindowsOperationFrame({ layout, execPath, operation, ...args });
  // The DSH installer is a new operation: its outer SSH budget must cover the
  // inner installer plus the scheduled task's result wait. Existing installers
  // keep their caller-provided budget unchanged.
  const effectiveTimeoutMs =
    operation === "runInstallerAsUser" && Number.isInteger(args.installerTimeoutMs)
      ? windowsUserInstallerBudgets(args.installerTimeoutMs).transportTimeoutMs
      : timeoutMs;
  const transport = await transportWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([REMOTE_NODE_LAUNCH_COMMAND]),
    {
      profile,
      stdin: frame,
      runtime,
      role: `windows-${operation}`,
      mutation,
      timeoutMs: effectiveTimeoutMs,
    }
  );
  let detail;
  try {
    detail = JSON.parse(
      String(transport.stdout || "")
        .trim()
        .split(/\r?\n/)
        .at(-1)
    );
  } catch {}
  const refusal = /^([a-z][a-z0-9_]+): /m.exec(String(transport.stderr || ""));
  let reason =
    transport.code === 7
      ? "windows_node_changed"
      : (refusal && refusal[1]) || (detail && detail.reason) || "windows_operation_failed";
  if (
    reason === "installer_failed" &&
    detail &&
    /^Windows remote PowerShell hooks cannot use paths containing \$, backtick or double quotes: /m.test(
      detail.stderrTail || ""
    )
  ) {
    reason = "windows_powershell_path_unsupported";
  }
  if (
    reason === "installer_failed" &&
    detail &&
    /^codex-windows-remote-unsafe-path: /m.test(detail.stderrTail || "")
  ) {
    reason = "windows_codex_powershell_path_unsupported";
  }
  if (
    reason === "installer_failed" &&
    detail &&
    /^codex-windows-remote-ownership-conflict: /m.test(detail.stderrTail || "")
  ) {
    reason = "windows_codex_ownership_conflict";
  }
  if (
    reason === "installer_failed" &&
    detail &&
    /^codex-windows-remote-hooks-disabled: /m.test(detail.stderrTail || "")
  ) {
    reason = "windows_codex_hooks_disabled";
  }
  if (reason === "installer_result_unknown") throw windowsRecoveryError(runtime, reason);
  return {
    ok:
      transport.code === 0 &&
      !!detail &&
      typeof detail === "object" &&
      !Array.isArray(detail) &&
      (detail.ok === true || (operation === "readIdentity" && Object.hasOwn(detail, "identity"))),
    code: transport.code,
    detail,
    reason,
    message:
      transport.stderr ||
      (detail && (detail.stderrTail || detail.message)) ||
      `Windows ${operation} failed.`,
  };
}

function windowsRecoveryError(runtime, code = "manual_lock_inspection_required") {
  const err = Object.assign(new Error("Remote deployment lock requires manual inspection"), {
    name: "TransportRecoveryError",
    code,
    recoveryCode: "manual_lock_inspection_required",
    drainVerified: true,
  });
  if (runtime && typeof runtime.invalidateManagedOperation === "function") {
    try {
      runtime.invalidateManagedOperation(err);
    } catch {}
  }
  return err;
}

function windowsDeployContext({
  profile,
  installId,
  layout,
  execPath,
  leaseId,
  spawn,
  runtime,
  transportWait,
  now = Date.now,
}) {
  return {
    profile,
    spawn,
    runtime,
    layout,
    execPath,
    transportWait,
    owner: {
      leaseId,
      installId,
      profileId: profile.id,
      runtimeKey: layout.runtimeKey,
      layoutVersion: layout.layoutVersion,
      acquiredAt: now(),
    },
    expected: {
      installId,
      profileId: profile.id,
      runtimeKey: layout.runtimeKey,
      layoutVersion: layout.layoutVersion,
    },
  };
}

function createWindowsOperationRunner(context) {
  return (operation, mutation, args = {}) =>
    runWindowsDeployOperation({ ...context, operation, mutation, ...args });
}

async function acquireWindowsDeployLock(context) {
  const { runtime } = context;
  if (runtime && typeof runtime.setManagedLockStage === "function")
    runtime.setManagedLockStage("acquire-attempted");
  const result = await runWindowsDeployOperation({
    ...context,
    operation: "acquireLock",
    mutation: true,
  });
  if (result.code === 0 && result.detail && result.detail.ok === true) {
    if (runtime && typeof runtime.setManagedLockStage === "function")
      runtime.setManagedLockStage("lock-owned");
    return result;
  }
  if (
    result.code === 0 &&
    result.detail &&
    result.detail.ok === false &&
    result.detail.reason === "lock_busy"
  ) {
    if (runtime && typeof runtime.setManagedLockStage === "function")
      runtime.setManagedLockStage("before-acquire");
    return {
      ...result,
      reason: "lock_busy",
      message: "Another Clawd deployment owns this remote runtime; try again later.",
    };
  }
  if (result.reason === "windows_node_changed") {
    if (runtime && typeof runtime.setManagedLockStage === "function")
      runtime.setManagedLockStage("before-acquire");
    return { ...result, hint: "remoteSshErrWindowsNodeChanged" };
  }
  throw windowsRecoveryError(runtime, "lock_acquire_unknown");
}

async function settleWindowsDeployLease(context, operation, progress = () => {}) {
  let result;
  let primaryError;
  try {
    result = await operation();
  } catch (err) {
    primaryError = err;
  }
  let releaseError;
  if (
    !requiresManualLockInspection(primaryError) &&
    !requiresManualLockInspection(result) &&
    managedTransportIsActive(context.runtime)
  ) {
    try {
      const released = await runWindowsDeployOperation({
        ...context,
        operation: "releaseLock",
        mutation: true,
      });
      if (!released.ok) throw windowsRecoveryError(context.runtime);
      if (context.runtime && typeof context.runtime.setManagedLockStage === "function")
        context.runtime.setManagedLockStage("before-acquire");
      progress("lock-release", "ok");
    } catch (err) {
      releaseError = err;
      progress(
        "lock-release",
        "fail",
        `Lock release requires manual inspection at ${context.layout.deployLockDir}`
      );
    }
  }
  if (releaseError) {
    const recoveryCode = releaseError.recoveryCode || "manual_lock_inspection_required";
    if (primaryError)
      Object.assign(primaryError, { recoveryCode, recoveryError: releaseError.message });
    else if (result && result.ok === false)
      return { ...result, recoveryCode, recoveryError: releaseError.message };
    else throw Object.assign(releaseError, { recoveryCode });
  }
  if (primaryError) throw primaryError;
  return result;
}

function windowsInstallerEnv(layout, permissionTransport) {
  return {
    CLAUDE_CONFIG_DIR: layout.claudeConfigDir,
    COPILOT_HOME: layout.copilotHome,
    CODEX_HOME: layout.codexHome,
    CLAWD_REMOTE: "1",
    CLAWD_SSH_REMOTE: "1",
    CLAWD_REMOTE_IDENTITY_PATH: layout.identityFile,
    CLAWD_SSH_SECURE_MARKER_PATH: layout.secureMarkerFile,
    CLAWD_HOST_PREFIX_PATH: layout.hostPrefixFile,
    CLAWD_REMOTE_LAST_LOG_PATH: layout.lastLogFile,
    CLAWD_STATUSLINE_SIDECAR_PATH: layout.statuslineSidecarFile,
    CLAWD_REMOTE_PERMISSION_TRANSPORT:
      permissionTransport === "query" || permissionTransport === "native"
        ? permissionTransport
        : "path",
  };
}

function dshDeploymentArgs({
  layout,
  profile,
  installId,
  clawdVersion,
  mode,
  allowLocalMigration = false,
}) {
  const args = [
    mode === "inspect" ? "--remote-inspect" : "--remote",
    "--profile",
    "desktop",
    "--remote-root",
    dshRemoteRoot(layout),
    "--install-id",
    installId,
    "--profile-id",
    profile.id,
    "--runtime-key",
    layout.runtimeKey,
    "--layout-version",
    String(layout.layoutVersion),
    "--identity-path",
    layout.identityFile,
    "--host-prefix-path",
    layout.hostPrefixFile,
  ];
  if (mode !== "inspect") args.splice(1, 0, "--clawd-version", clawdVersion);
  if (mode !== "inspect" && allowLocalMigration) args.push("--allow-local-migration");
  return args;
}

async function uploadDshAssets({ run, spawn, runtime, profile, layout, hooksDir, leaseId }) {
  const stage = path.win32.join(layout.deployStagingDir, `${leaseId}-dsh`);
  const parentDirs = new Set([stage]);
  for (const relative of DSH_ASSET_FILES) {
    let directory = path.win32.dirname(path.win32.join(stage, relative));
    while (directory !== stage && directory.startsWith(`${stage}${path.win32.sep}`)) {
      parentDirs.add(directory);
      directory = path.win32.dirname(directory);
    }
  }
  const mkdir = await run("mkdir", true, { directories: [...parentDirs] });
  if (!mkdir.ok) return { ok: false, reason: mkdir.reason, message: mkdir.message };
  const groups = new Map();
  for (const relative of DSH_ASSET_FILES) {
    const remoteDir = path.win32.dirname(path.win32.join(stage, relative));
    if (!groups.has(remoteDir)) groups.set(remoteDir, []);
    groups.get(remoteDir).push(path.join(hooksDir, ...relative.split("/")));
  }
  for (const [remoteDir, localFiles] of groups) {
    const upload = await spawnAndWait(
      spawn,
      "scp",
      buildScpArgs(profile).concat([
        ...localFiles,
        buildScpRemoteTarget(profile.host, toRemoteSftpPath(remoteDir)),
      ]),
      { profile, timeoutMs: 120000, runtime, role: "dsh-files-upload", mutation: true }
    );
    if (upload.code !== 0)
      return {
        ok: false,
        reason: "dsh_asset_upload_failed",
        message: upload.stderr || "DSH asset staging upload failed",
      };
  }
  const hashes = Object.fromEntries(
    DSH_ASSET_FILES.map((relative) => [
      relative,
      crypto
        .createHash("sha256")
        .update(fs.readFileSync(path.join(hooksDir, ...relative.split("/"))))
        .digest("hex"),
    ])
  );
  const promoted = await run("promoteMany", true, { hashes, staging: stage });
  if (!promoted.ok) return { ok: false, reason: promoted.reason, message: promoted.message };
  return { ok: true };
}

async function runDshInstaller({
  run,
  layout,
  profile,
  installId,
  clawdVersion,
  mode,
  allowLocalMigration,
  dshHome,
}) {
  const budgets = windowsUserInstallerBudgets(DSH_INSTALLER_TIMEOUT_MS);
  const result = await run("runInstallerAsUser", true, {
    script: "dsh-install.js",
    argv: dshDeploymentArgs({
      layout,
      profile,
      installId,
      clawdVersion,
      mode,
      allowLocalMigration,
    }),
    env: {},
    dshHome: dshHome || dshDefaultHome(layout),
    installerTimeoutMs: budgets.installerTimeoutMs,
    transportTimeoutMs: budgets.transportTimeoutMs,
  });
  const envelope = result && result.detail && result.detail.installerResult;
  if (!result.ok || !envelope || envelope.status !== "ok") {
    const rawReason = (envelope && envelope.reason) || result.reason || "dsh_install_failed";
    const reason =
      rawReason === "local-migration-required" ? "dsh_local_migration_required" : rawReason;
    return {
      ok: false,
      reason,
      message:
        (envelope && envelope.message) ||
        result.message ||
        "DeepSeek Harness remote installer failed",
      envelope: envelope || null,
    };
  }
  return { ok: true, envelope };
}

async function cleanupDshWindows({ runWindows, layout, installId }) {
  const remoteRoot = dshRemoteRoot(layout);
  const preflight = await runWindows("dshCleanupPreflight", false, {
    remoteRoot,
    installId,
    assets: DSH_ASSET_FILES,
  });
  if (!preflight.ok) return { ok: false, reason: preflight.reason, message: preflight.message };
  const state = preflight.detail;
  const incomplete = (reason, message) => ({
    ok: false,
    reason: "windows_dsh_cleanup_incomplete",
    message,
    dshReason: reason,
  });
  if (state.recordReadable === false || state.recordInvalid || state.assetUnreadable) {
    return incomplete(
      "dsh_state_unreadable",
      "DeepSeek Harness remote state could not be read safely"
    );
  }
  if (
    state.desktop.unreadable ||
    state.web.unreadable ||
    state.desktop.state === "unreadable" ||
    state.web.state === "unreadable"
  ) {
    return incomplete(
      "dsh_reference_unreadable",
      "A DeepSeek Harness profile reference could not be read safely"
    );
  }
  const anyState =
    state.recordExists || state.assetPresent || state.desktop.referenced || state.web.referenced;
  if (!anyState) return { ok: true, skipped: true };
  if (state.installerLoadFailed) {
    return incomplete(
      "dsh_installer_unreadable",
      "The remote DeepSeek Harness installer could not be loaded"
    );
  }
  if (state.recordExists && !state.installerCapable) {
    return incomplete(
      "dsh_installer_cannot_uninstall",
      "The remote DeepSeek Harness installer cannot remove an owned deployment"
    );
  }
  if (state.recordExists) {
    const budgets = windowsUserInstallerBudgets(DSH_INSTALLER_TIMEOUT_MS);
    const result = await runWindows("runInstallerAsUser", true, {
      script: "dsh-install.js",
      argv: [
        "--remote-uninstall-owned",
        "--profile",
        "desktop",
        "--remote-root",
        remoteRoot,
        "--install-id",
        installId,
      ],
      env: {},
      dshHome: state.dshHome,
      installerTimeoutMs: budgets.installerTimeoutMs,
      transportTimeoutMs: budgets.transportTimeoutMs,
    });
    const envelope = result && result.detail && result.detail.installerResult;
    if (
      !result.ok ||
      !envelope ||
      envelope.status !== "ok" ||
      envelope.registrationRemoved === false ||
      (Array.isArray(envelope.conflicts) && envelope.conflicts.length > 0)
    ) {
      return incomplete(
        "dsh_uninstall_incomplete",
        (envelope && (envelope.message || envelope.reason)) ||
          result.message ||
          "DeepSeek Harness cleanup was incomplete"
      );
    }
  } else if (state.desktop.referenced || state.web.referenced) {
    return incomplete(
      "dsh_reference_unconfirmed",
      "DeepSeek Harness profiles still reference this deployment but the installer cannot remove it"
    );
  }
  const files = DSH_ASSET_FILES.map((relative) => path.win32.join(layout.claudeHooksDir, relative));
  const removed = await runWindows("removeFiles", true, { files });
  if (!removed.ok) return incomplete(removed.reason || "dsh_asset_cleanup_failed", removed.message);
  await runWindows("rmdirEmpty", false, {
    directories: [
      path.win32.join(layout.claudeHooksDir, DSH_BRIDGE_DIR, "lib"),
      path.win32.join(layout.claudeHooksDir, DSH_BRIDGE_DIR),
    ],
  });
  return { ok: true, removed: true };
}

async function secureWindowsDeploy({
  profile,
  installId,
  identityTxn,
  platformSnapshot,
  legacyMigrationConfirmed,
  runtime,
  spawn,
  hooksDir,
  leaseId,
  deps,
  progress,
  recordStep,
  fail,
}) {
  if (profile.runtimeMode === "profile-isolated")
    return fail(
      "layout",
      "Profile-isolated runtimes are not supported on Windows remote hosts.",
      "windows_profile_isolated_unsupported"
    );
  if (profile.hostPrefix != null && !isValidHostPrefix(profile.hostPrefix)) {
    return fail(
      "host-prefix",
      "Host prefix contains characters that cannot be written to Windows hooks.",
      "host_prefix_invalid"
    );
  }
  progress("layout", "start");
  let layout;
  try {
    layout = resolveRemoteRuntimeLayout({
      runtimeMode: profile.runtimeMode,
      runtimeKey: profile.runtimeKey,
      remoteHome: platformSnapshot.node.homedir,
    });
    if (layout.platform !== "win32") throw new Error("Windows remote home required");
  } catch (err) {
    return fail("layout", err.message, "remote_home_invalid");
  }
  if (
    layout.runtimeKey !== identityTxn.runtimeKey ||
    layout.layoutVersion !== identityTxn.layoutVersion
  ) {
    return fail(
      "layout",
      "Identity transaction belongs to another remote runtime layout",
      "layout_drift"
    );
  }
  progress("layout", "ok", layout.runtimeKey);
  progress("check-node", "start");
  const resolved = platformSnapshot.remoteNode;
  if (!resolved || !resolved.ok)
    return fail("check-node", "A probed Windows Node execPath is required.", "node_unavailable");
  const remoteNode = {
    nodeBin: resolved.nodeBin,
    version: resolved.version || null,
    source: resolved.source || null,
  };
  progress("check-node", "ok", resolved.version);
  const context = windowsDeployContext({
    profile,
    installId,
    layout,
    execPath: resolved.nodeBin,
    leaseId,
    spawn,
    runtime,
    transportWait: deps.transportWait,
    now: deps.now,
  });
  progress("lock", "start");
  const lock = await acquireWindowsDeployLock(context);
  if (!lock.ok) return fail("lock", lock.message, lock.reason);
  progress("lock", "ok");
  return settleWindowsDeployLease(
    context,
    async () => {
      const run = createWindowsOperationRunner(context);
      progress("preflight", "start");
      const preflight = await run("preflight", false);
      if (!preflight.ok) return fail("preflight", preflight.message, preflight.reason);
      const presence = preflight.detail;
      const dshState = presence.dsh || { status: "absent" };
      if (dshState.status === "ambiguous") {
        return fail(
          "preflight",
          "More than one DeepSeek Harness desktop installation was found on the remote host.",
          "dsh_desktop_ambiguous"
        );
      }
      if (dshState.status === "unknown") {
        const reason =
          dshState.reason === "dsh-home-ambiguous"
            ? "dsh_home_ambiguous"
            : "dsh_desktop_unreadable";
        return fail(
          "preflight",
          "The DeepSeek Harness desktop installation could not be verified on the remote host.",
          reason
        );
      }
      if (dshState.status === "present" && dshState.profileReadable === false) {
        return fail(
          "preflight",
          "The DeepSeek Harness desktop profile manifest could not be read.",
          "dsh_profile_unreadable"
        );
      }
      const dshApplicable = dshState.status === "present" && dshState.profileInitialized === true;
      const dshDiscoveryIncomplete =
        dshState.status === "absent" && dshState.reason === "registry-unreadable";
      const dshLocalLinked = dshState.localClawdLinked === true;
      if (
        presence.identity !== true &&
        (presence.legacyTraces > 0 || presence.legacyConfigTraces > 0 || dshLocalLinked) &&
        legacyMigrationConfirmed !== true
      ) {
        return fail(
          "preflight",
          "This remote runtime contains a legacy Clawd deployment with no verifiable owner. Confirm migration before changing it.",
          "legacy_deployment_confirmation_required"
        );
      }
      if (
        dshApplicable &&
        presence.identity === true &&
        dshLocalLinked &&
        legacyMigrationConfirmed !== true
      ) {
        return fail(
          "preflight",
          "The DeepSeek Harness desktop profile is linked to the local Clawd generation. Confirm migration before replacing it.",
          "dsh_local_migration_required"
        );
      }
      const dshAllowMigration =
        dshApplicable && dshLocalLinked && legacyMigrationConfirmed === true;
      progress("preflight", "ok");
      // Windows remote hosts do not support the Codex fallback monitor,
      // isolated wrappers, or the Hermes phase.
      const stagingNative = path.win32.join(layout.deployStagingDir, leaseId);
      const mkdir = await run("mkdir", true, {
        directories: [...remoteLayoutDirectories(layout), stagingNative],
      });
      if (!mkdir.ok) return fail("mkdir", mkdir.message, mkdir.reason);
      const identity = buildRemoteIdentityDocument({
        profile: { ...profile, routingNonce: identityTxn.toNonce },
        installId,
        deployedAt: identityTxn.startedAt,
      });
      // Each write couples its progress row with an identity step and readback evidence.
      for (const [operation, step, txnStep, evidence, args] of [
        [
          "writeIdentity",
          "identity",
          "identity",
          "identity read-back matched transaction",
          { identity },
        ],
        [
          "writeMarker",
          "secure-marker",
          "secureMarker",
          "marker atomically written and read back",
          {},
        ],
      ]) {
        progress(step, "start");
        const result = await run(operation, true, args);
        if (!result.ok) return fail(step, result.message, result.reason, txnStep);
        await recordStep(txnStep, "done", evidence);
        progress(step, "ok");
      }
      progress("hook-files", "start");
      const localFiles = HOOK_FILES.map((name) => path.join(hooksDir, name));
      const upload = await spawnAndWait(
        spawn,
        "scp",
        buildScpArgs(profile).concat([
          ...localFiles,
          buildScpRemoteTarget(profile.host, toRemoteSftpPath(stagingNative)),
        ]),
        {
          profile,
          timeoutMs: 120000,
          runtime,
          role: "hook-files-upload",
          mutation: true,
        }
      );
      if (upload.code !== 0)
        return fail(
          "hook-files",
          upload.stderr || "Hook staging upload failed",
          "hook_upload_failed",
          "hookFiles"
        );
      const hashes = Object.fromEntries(
        HOOK_FILES.map((name, i) => [
          name,
          crypto.createHash("sha256").update(fs.readFileSync(localFiles[i])).digest("hex"),
        ])
      );
      const promoted = await run("promoteMany", true, { hashes });
      if (!promoted.ok) return fail("hook-files", promoted.message, promoted.reason, "hookFiles");
      await recordStep("hookFiles", "done", "uploaded hook hashes matched local files");
      progress("hook-files", "ok");
      let dshAssetsReady = false;
      if (dshApplicable) {
        progress("dsh-files", "start");
        const dshUpload = await uploadDshAssets({
          run,
          spawn,
          runtime,
          profile,
          layout,
          hooksDir,
          leaseId,
        });
        if (!dshUpload.ok) return fail("dsh-files", dshUpload.message, dshUpload.reason);
        dshAssetsReady = true;
        progress("dsh-files", "ok");
      }
      if (profile.hostPrefix) {
        const prefix = await run("writeHostPrefix", true, { text: profile.hostPrefix });
        if (!prefix.ok) return fail("host-prefix", prefix.message, prefix.reason);
      }
      const env = windowsInstallerEnv(layout, profile.remotePermissionTransport);
      let codexHooksInstalled = false;
      for (const [txnStep, progressStep, script, present] of [
        ["installClaude", "install-claude", "install.js", presence.claudePresent],
        ["installCodex", "install-codex", "codex-install.js", presence.codexPresent],
        ["installCopilot", "install-copilot", "copilot-install.js", presence.copilotPresent],
      ]) {
        progress(progressStep, "start");
        if (!present) {
          await recordStep(txnStep, "not-applicable", `${script} target root absent before deploy`);
        } else {
          const installed = await run("runInstaller", true, {
            script,
            argv: ["--remote"],
            env,
            verify: txnStep,
            timeoutMs: 60000,
          });
          if (!installed.ok || installed.detail.verified !== true)
            return fail(
              progressStep,
              installed.message,
              installed.reason === "windows_operation_failed"
                ? "installer_verification_failed"
                : installed.reason,
              txnStep
            );
          await recordStep(
            txnStep,
            "done",
            `${script} settings readback verified secure managed command shape`
          );
          if (txnStep === "installCodex") codexHooksInstalled = true;
        }
        progress(
          progressStep,
          "ok",
          present ? null : "not applicable",
          txnStep === "installClaude" ? "remoteSshWindowsQuotaUnsupported" : null
        );
      }
      if (!presence.claudePresent) {
        await recordStep(
          "claudePermission",
          "not-applicable",
          "Claude config root absent before deploy; native approval remains"
        );
      } else {
        const permission = await run("readClaudePermission", false);
        if (!permission.ok || !["native", "managed"].includes(permission.detail.mode))
          return fail(
            "claude-permission",
            permission.message,
            permission.reason,
            "claudePermission"
          );
        const native = permission.detail.mode === "native";
        await recordStep(
          "claudePermission",
          native ? "not-applicable" : "done",
          native
            ? "no managed PermissionRequest; Claude native approval retained"
            : "managed PermissionRequest URL contains transaction nonce"
        );
      }
      await recordStep(
        "codexMonitor",
        "not-applicable",
        "Codex monitor is not supported on Windows remote hosts"
      );
      let dshBridgeInstalled = false;
      let dshRestartRequired = false;
      if (dshAssetsReady) {
        progress("install-dsh", "start");
        const install = await runDshInstaller({
          run,
          layout,
          profile,
          installId,
          clawdVersion: localClawdVersion(deps),
          mode: "install",
          allowLocalMigration: dshAllowMigration,
          dshHome: dshState.dshHome || dshDefaultHome(layout),
        });
        if (!install.ok) return fail("install-dsh", install.message, install.reason);
        const readback = await runDshInstaller({
          run,
          layout,
          profile,
          installId,
          clawdVersion: localClawdVersion(deps),
          mode: "inspect",
          allowLocalMigration: false,
          dshHome: dshState.dshHome || dshDefaultHome(layout),
        });
        const desktop = readback.ok ? readback.envelope.desktop : null;
        if (
          !readback.ok ||
          !desktop ||
          desktop.kind !== "ours" ||
          desktop.withinDeployment !== true ||
          desktop.hashMatches !== true ||
          desktop.manifestDeploymentMatches !== true ||
          readback.envelope.phase !== "installed" ||
          desktop.incomplete === true ||
          desktop.residuePresent === true
        ) {
          return fail(
            "install-dsh",
            "The DeepSeek Harness desktop bridge did not verify as this deployment.",
            "dsh_readback_failed"
          );
        }
        dshBridgeInstalled = true;
        dshRestartRequired = install.envelope.restartRequired === true;
        progress("install-dsh", "ok");
      }
      progress("install-hermes", "ok", "not applicable", "remoteSshWindowsHermesSkipped");
      return {
        ok: true,
        secure: true,
        leaseId,
        layout,
        remoteNode,
        transactionReady: true,
        codexHooksInstalled,
        isolation: null,
        hermes: null,
        dshBridgeInstalled,
        dshRestartRequired,
        ...(dshDiscoveryIncomplete
          ? {
              dshDiscoveryWarning: {
                reason: "dsh_discovery_incomplete",
                hint: "remoteSshWarnDshDiscoveryIncomplete",
                message:
                  "DeepSeek Harness discovery was incomplete because the Windows registry could not be read; deployment continued without DSH integration.",
              },
            }
          : {}),
      };
    },
    progress
  );
}

// Revalidate historical Windows targets before acquiring a mutation lease.
// POSIX deliberately retains its existing SSH command count and ordering.
async function withWindowsRemoteLease({
  profile,
  runtime,
  deps = {},
  operation,
  requireIdentity = true,
}) {
  const spawn = deps.spawn || childProcess.spawn;
  const discovered = await discoverWindowsRemoteNode({
    profile,
    spawn,
    buildSshArgs,
    runtime,
    runFrame: deps.runRemoteNodeFrame,
  });
  if (!discovered.ok) return { ...discovered, skipped: true };
  if (
    typeof discovered.homedir !== "string" ||
    path.win32.normalize(discovered.homedir).toLowerCase() !==
      String(profile.remoteHome).toLowerCase()
  ) {
    return { ok: false, skipped: true, reason: "platform_changed" };
  }
  let layout;
  try {
    layout = resolveRemoteRuntimeLayout({
      runtimeMode: profile.runtimeMode,
      runtimeKey: profile.runtimeKey,
      remoteHome: profile.remoteHome,
    });
  } catch (err) {
    return { ok: false, skipped: true, reason: "layout_invalid", stderr: err.message };
  }
  if (layout.platform !== "win32" || layout.runtimeMode === "profile-isolated")
    return { ok: false, skipped: true, reason: "windows_profile_isolated_unsupported" };
  const leaseId = (deps.randomBytes || crypto.randomBytes)(16).toString("hex");
  const context = windowsDeployContext({
    profile,
    installId: profile.installId,
    layout,
    execPath: discovered.nodeBin,
    leaseId,
    spawn,
    runtime,
    transportWait: deps.transportWait,
    now: deps.now,
  });
  const run = createWindowsOperationRunner(context);
  // Missing identity must stop cleanup before even creating a deployment lock.
  // Recheck under the lease below so this read never authorizes a later write.
  if (requireIdentity) {
    const read = await run("readIdentity", false);
    if (!read.ok || !read.detail.identity)
      return {
        ok: false,
        skipped: true,
        reason: read.ok ? "ownership_identity_missing" : read.reason,
        stderr: read.message,
      };
  }
  const lock = await acquireWindowsDeployLock(context);
  if (!lock.ok) return { ok: false, skipped: true, reason: lock.reason, stderr: lock.message };
  return settleWindowsDeployLease(context, async () => {
    if (requireIdentity) {
      const preflight = await run("preflight", false);
      if (!preflight.ok)
        return { ok: false, skipped: true, reason: preflight.reason, stderr: preflight.message };
      const read = await run("readIdentity", false);
      if (!read.ok || !read.detail.identity)
        return {
          ok: false,
          skipped: true,
          reason: read.ok ? "ownership_identity_missing" : read.reason,
          stderr: read.message,
        };
      return operation({
        spawn,
        layout,
        remoteNode: discovered.nodeBin,
        leaseId,
        runWindows: run,
        identity: read.detail.identity,
      });
    }
    return operation({ layout, runWindows: run });
  });
}

module.exports = {
  runWindowsDeployOperation,
  windowsRecoveryError,
  windowsDeployContext,
  createWindowsOperationRunner,
  acquireWindowsDeployLock,
  settleWindowsDeployLease,
  windowsInstallerEnv,
  dshDeploymentArgs,
  uploadDshAssets,
  runDshInstaller,
  cleanupDshWindows,
  secureWindowsDeploy,
  withWindowsRemoteLease,
};
