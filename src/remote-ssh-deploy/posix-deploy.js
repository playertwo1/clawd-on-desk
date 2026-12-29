"use strict";

const childProcess = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const { buildSshArgs, buildScpArgs, shouldSuggestGatewayMode } = require("../remote-ssh-runtime");
const {
  resolveRemoteNodeBin,
  buildRemoteHookNodeCommand,
  buildRemoteNodeEvalCommand,
} = require("../remote-ssh-node");
const { windowsFailureHint } = require("../remote-ssh-platform");
const { redactTransportDiagnostic } = require("../remote-ssh-transport");
const { detectRemoteShell } = require("../remote-ssh-shell-detect");
const {
  normalizeRemoteRuntimeIdentity,
  resolveRemoteRuntimeLayout,
  assertPosixRemoteLayout,
} = require("../remote-ssh-layout");
const { buildRemoteIdentityDocument } = require("../remote-ssh-identity");
const { quoteForPosixShellArg } = require("../remote-ssh-quote");
const {
  HERMES_PLUGIN_ASSET_FILES,
  parseHermesInstallerResult,
} = require("../hermes-installer-result");
const {
  HOOK_FILES,
  HERMES_PLUGIN_DIR,
  HERMES_CLI_TIMEOUT_MS,
  ISOLATED_CLI_MINIMUMS,
  resolveHooksDir,
  verifyLocalHookFiles,
  spawnAndWait,
  managedTransportIsActive,
  requiresManualLockInspection,
  buildScpRemoteTarget,
  summarizeStderr,
} = require("./shared");
const {
  INSTALL_ID_RE,
  LEASE_ID_RE,
  compactJson,
  fencedCommand,
  resolveRemoteHome,
  acquireDeployLock,
  releaseDeployLock,
  buildClaudePermissionVerifyScript,
  runOwnershipPreflight,
  cleanupLegacyMonitor,
  resolveRemoteHermesHome,
  buildRemoteInstallerEnv,
  buildInstallerVerificationCommand,
  buildMonitorVerificationCommand,
} = require("./posix-lease");
const {
  probeRemoteCliCapabilities,
  writeIsolatedWrappers,
  verifyIsolatedArtifacts,
  hermesOuterTimeoutMs,
  summarizeHermesTargets,
} = require("./isolated-cli");
const { secureWindowsDeploy } = require("./windows-deploy");
const { secureMonitorStopCommand } = require("./monitor-lifecycle");

async function setupRemoteShellAndLayout({
  profile,
  installId,
  identityTxn,
  platformSnapshot,
  legacyMigrationConfirmed,
  runtime,
  spawn,
  hooksDir,
  leaseId,
  detectShellFn,
  deps,
  progress,
  recordStep,
  fail,
}) {
  progress("remote-shell", "start");
  const shell = platformSnapshot
    ? platformSnapshot.shell
    : await detectShellFn({ profile, spawn, buildSshArgs, runtime });
  if (platformSnapshot && platformSnapshot.remotePlatform === "win32") {
    progress("remote-shell", "ok", "Windows", "remoteSshWindowsPlatform");
    const result = await secureWindowsDeploy({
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
    });
    return { delegated: true, result };
  }
  if (
    !platformSnapshot &&
    (profile.remotePlatform === "win32" || (shell && shell.shell === "windows-cmd"))
  ) {
    return {
      ok: false,
      result: await fail(
        "remote-shell",
        "Probe the remote platform before deploying to Windows.",
        "windows_platform_snapshot_required"
      ),
    };
  }
  progress("remote-shell", "ok", shell && shell.os);

  progress("layout", "start");
  const homeResult = await resolveRemoteHome({
    profile: platformSnapshot
      ? { ...profile, remotePlatform: platformSnapshot.remotePlatform }
      : profile,
    spawn,
    runtime,
  });
  if (!homeResult.ok) {
    return { ok: false, result: await fail("layout", homeResult.message, "remote_home_invalid") };
  }
  const layout = homeResult.layout;
  assertPosixRemoteLayout(layout);
  if (
    layout.runtimeKey !== identityTxn.runtimeKey ||
    layout.layoutVersion !== identityTxn.layoutVersion
  ) {
    return {
      ok: false,
      result: await fail(
        "layout",
        "Identity transaction belongs to another remote runtime layout",
        "layout_drift"
      ),
    };
  }
  progress("layout", "ok", layout.runtimeKey);

  progress("check-node", "start");
  const resolved =
    (platformSnapshot && platformSnapshot.remoteNode) ||
    (await resolveRemoteNodeBin({
      profile: platformSnapshot
        ? { ...profile, remotePlatform: platformSnapshot.remotePlatform }
        : profile,
      spawn,
      buildSshArgs,
      runtime,
      verifyCache: true,
    }));
  if (!resolved.ok) {
    return {
      ok: false,
      result: await fail(
        "check-node",
        resolved.message || "Remote Node.js not found",
        null,
        null,
        resolved.hint || null,
        resolved.stderr || resolved.message,
        resolved.code
      ),
    };
  }
  const remoteNode = resolved.nodeBin;
  const remoteNodeInfo = {
    nodeBin: resolved.nodeBin,
    version: resolved.version || null,
    source: resolved.source || null,
  };
  progress("check-node", "ok", resolved.version || null);

  // Direct callers that do not go through IPC have no trusted platform snapshot.
  if (
    !platformSnapshot &&
    (!shell || !/^(Linux|Darwin|FreeBSD|OpenBSD|NetBSD|SunOS|AIX)$/i.test(shell.os))
  ) {
    const checked = await spawnAndWait(
      spawn,
      "ssh",
      buildSshArgs(profile).concat([
        buildRemoteNodeEvalCommand(remoteNode, "console.log(process.platform)"),
      ]),
      { profile, runtime }
    );
    if (checked.code !== 0 || !String(checked.stdout || "").trim()) {
      return {
        ok: false,
        result: await fail("check-node", "Remote Node platform could not be verified."),
      };
    }
    if (String(checked.stdout).trim() === "win32") {
      return {
        ok: false,
        result: await fail(
          "remote-shell",
          "Probe the remote platform before deploying to Windows.",
          "windows_platform_snapshot_required"
        ),
      };
    }
  }

  return { ok: true, layout, remoteNode, remoteNodeInfo };
}

async function prepareRemoteLayoutAndIdentity({
  profile,
  installId,
  identityTxn,
  legacyMigrationConfirmed,
  layout,
  leaseId,
  remoteNode,
  spawn,
  runtime,
  deps,
  progress,
  recordStep,
  fail,
}) {
  progress("preflight", "start");
  const preflight = await runOwnershipPreflight({
    profile,
    layout,
    installId,
    remoteNode,
    spawn,
    runtime,
  });
  if (!preflight.ok) {
    return { ok: false, result: await fail("preflight", preflight.message, preflight.reason) };
  }
  const componentPresence = preflight.detail;
  if (
    componentPresence.identity !== true &&
    (componentPresence.legacyTraces > 0 || componentPresence.legacyConfigTraces > 0) &&
    legacyMigrationConfirmed !== true
  ) {
    return {
      ok: false,
      result: await fail(
        "preflight",
        "This remote runtime contains a legacy Clawd deployment with no verifiable owner. Confirm migration before changing it.",
        "legacy_deployment_confirmation_required"
      ),
    };
  }
  progress("preflight", "ok");

  if (layout.runtimeMode === "account-default" && componentPresence.legacyMonitorPresent === true) {
    progress("legacy-monitor", "start");
    const legacyMonitor = await cleanupLegacyMonitor({
      profile,
      layout,
      leaseId,
      remoteNode,
      spawn,
      runtime,
    });
    if (!legacyMonitor.ok) {
      return {
        ok: false,
        result: await fail(
          "legacy-monitor",
          legacyMonitor.stderr || "The verified legacy Codex monitor could not be stopped",
          "legacy_monitor_cleanup_failed"
        ),
      };
    }
    progress("legacy-monitor", "ok", legacyMonitor.status);
  }

  let isolatedCapabilities = null;
  if (layout.runtimeMode === "profile-isolated") {
    const cliProbe = await probeRemoteCliCapabilities({
      profile,
      layout,
      remoteNode,
      spawn,
      runtime,
      minimums: deps.isolatedCliMinimums || ISOLATED_CLI_MINIMUMS,
    });
    if (!cliProbe.ok) {
      return {
        ok: false,
        result: await fail(
          "cli-probe",
          cliProbe.stderr || "Remote CLI capability probe failed",
          cliProbe.reason
        ),
      };
    }
    isolatedCapabilities = cliProbe.capabilities;
    componentPresence.claudePresent = isolatedCapabilities.claude.present;
    componentPresence.codexPresent = isolatedCapabilities.codex.present;
    componentPresence.copilotPresent = isolatedCapabilities.copilot.present;
  }

  const mkdirs = [
    layout.claudeHooksDir,
    layout.codexHome,
    layout.copilotHome,
    layout.clawdStateDir,
    ...(layout.binDir ? [layout.binDir] : []),
    ...(layout.wrapperEvidenceDir ? [layout.wrapperEvidenceDir] : []),
    path.posix.join(layout.deployStagingDir, leaseId),
  ];
  const mkdirCommand = fencedCommand(
    layout,
    leaseId,
    remoteNode,
    `umask 077 && mkdir -p ${mkdirs.map(quoteForPosixShellArg).join(" ")} && chmod 700 ${mkdirs.map(quoteForPosixShellArg).join(" ")}`
  );
  const mkdirResult = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([mkdirCommand]),
    { profile, runtime, role: "layout-create", mutation: true }
  );
  if (mkdirResult.code !== 0) {
    return {
      ok: false,
      result: await fail("mkdir", mkdirResult.stderr || "Remote layout creation failed"),
    };
  }

  const targetProfile = { ...profile, routingNonce: identityTxn.toNonce };
  const identityDocument = buildRemoteIdentityDocument({
    profile: targetProfile,
    installId,
    deployedAt: identityTxn.startedAt,
  });
  progress("identity", "start");
  const identityTmp = `${layout.identityFile}.tmp-${leaseId}`;
  const identityCommand = fencedCommand(
    layout,
    leaseId,
    remoteNode,
    `umask 077 && cat > ${quoteForPosixShellArg(identityTmp)} && chmod 600 ${quoteForPosixShellArg(identityTmp)} && mv -f ${quoteForPosixShellArg(identityTmp)} ${quoteForPosixShellArg(layout.identityFile)}`
  );
  const identityWrite = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([identityCommand]),
    {
      profile,
      stdin: compactJson(identityDocument),
      runtime,
      role: "identity-write",
      mutation: true,
    }
  );
  if (identityWrite.code !== 0) {
    return {
      ok: false,
      result: await fail(
        "identity",
        identityWrite.stderr || "Identity write failed",
        null,
        "identity"
      ),
    };
  }
  const identityVerifyScript = [
    "const fs=require('fs');",
    `const a=JSON.parse(fs.readFileSync(${JSON.stringify(layout.identityFile)},'utf8'));`,
    "const b=JSON.parse(fs.readFileSync(0,'utf8'));",
    "for(const k of Object.keys(b))if(a[k]!==b[k])process.exit(1);",
  ].join("");
  const identityVerify = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([
      fencedCommand(
        layout,
        leaseId,
        remoteNode,
        buildRemoteNodeEvalCommand(remoteNode, identityVerifyScript)
      ),
    ]),
    { profile, stdin: compactJson(identityDocument), runtime }
  );
  if (identityVerify.code !== 0) {
    return {
      ok: false,
      result: await fail("identity", "Identity read-back verification failed", null, "identity"),
    };
  }
  await recordStep("identity", "done", "identity read-back matched transaction");
  progress("identity", "ok");

  progress("secure-marker", "start");
  const markerTmp = `${layout.secureMarkerFile}.tmp-${leaseId}`;
  const markerCommand = fencedCommand(
    layout,
    leaseId,
    remoteNode,
    `umask 077 && cat > ${quoteForPosixShellArg(markerTmp)} && chmod 600 ${quoteForPosixShellArg(markerTmp)} && mv -f ${quoteForPosixShellArg(markerTmp)} ${quoteForPosixShellArg(layout.secureMarkerFile)} && test "$(cat ${quoteForPosixShellArg(layout.secureMarkerFile)})" = "clawd-ssh-secure-v1"`
  );
  const markerWrite = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([markerCommand]),
    {
      profile,
      stdin: "clawd-ssh-secure-v1",
      runtime,
      role: "secure-marker-write",
      mutation: true,
    }
  );
  if (markerWrite.code !== 0) {
    return {
      ok: false,
      result: await fail(
        "secure-marker",
        markerWrite.stderr || "Secure marker write failed",
        null,
        "secureMarker"
      ),
    };
  }
  await recordStep("secureMarker", "done", "marker atomically written and read back");
  progress("secure-marker", "ok");

  return { ok: true, componentPresence, isolatedCapabilities };
}

async function stageAndPromoteHookFiles({
  profile,
  layout,
  leaseId,
  remoteNode,
  hooksDir,
  isolatedCapabilities,
  spawn,
  runtime,
  progress,
  recordStep,
  fail,
}) {
  progress("hook-files", "start");
  const stagingDir = path.posix.join(layout.deployStagingDir, leaseId);
  const localFiles = HOOK_FILES.map((name) => path.join(hooksDir, name));
  const remoteTarget = buildScpRemoteTarget(profile.host, stagingDir);
  const scp = await spawnAndWait(
    spawn,
    "scp",
    buildScpArgs(profile).concat([...localFiles, remoteTarget]),
    { profile, timeoutMs: 120000, runtime, role: "hook-files-upload", mutation: true }
  );
  if (scp.code !== 0) {
    return {
      ok: false,
      result: await fail(
        "hook-files",
        scp.stderr || "Hook staging upload failed",
        null,
        "hookFiles"
      ),
    };
  }
  const promotion = HOOK_FILES.map(
    (name) =>
      `mv -f ${quoteForPosixShellArg(path.posix.join(stagingDir, name))} ${quoteForPosixShellArg(path.posix.join(layout.claudeHooksDir, name))}`
  ).join(" && ");
  const promote = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([
      fencedCommand(
        layout,
        leaseId,
        remoteNode,
        `${promotion} && rmdir ${quoteForPosixShellArg(stagingDir)}`
      ),
    ]),
    { profile, runtime, role: "hook-files-promote", mutation: true }
  );
  if (promote.code !== 0) {
    return {
      ok: false,
      result: await fail(
        "hook-files",
        promote.stderr || "Hook promotion lost its deployment lease",
        null,
        "hookFiles"
      ),
    };
  }
  const expectedHashes = Object.fromEntries(
    HOOK_FILES.map((name) => [
      name,
      crypto
        .createHash("sha256")
        .update(fs.readFileSync(path.join(hooksDir, name)))
        .digest("hex"),
    ])
  );
  const hashScript = [
    "const fs=require('fs'),c=require('crypto'),p=require('path');",
    `const d=${JSON.stringify(layout.claudeHooksDir)},e=${JSON.stringify(expectedHashes)};`,
    "for(const [n,h] of Object.entries(e)){const a=c.createHash('sha256').update(fs.readFileSync(p.join(d,n))).digest('hex');if(a!==h)process.exit(1)}",
  ].join("");
  const hashVerify = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([
      fencedCommand(
        layout,
        leaseId,
        remoteNode,
        buildRemoteNodeEvalCommand(remoteNode, hashScript)
      ),
    ]),
    { profile, runtime }
  );
  if (hashVerify.code !== 0) {
    return {
      ok: false,
      result: await fail(
        "hook-files",
        "Remote hook manifest hash verification failed",
        null,
        "hookFiles"
      ),
    };
  }
  await recordStep("hookFiles", "done", `sha256 verified ${HOOK_FILES.length} files`);
  progress("hook-files", "ok");

  if (isolatedCapabilities) {
    progress("isolated-wrappers", "start");
    const wrappers = await writeIsolatedWrappers({
      profile,
      layout,
      capabilities: isolatedCapabilities,
      leaseId,
      remoteNode,
      spawn,
      runtime,
    });
    if (!wrappers.ok) {
      return {
        ok: false,
        result: await fail(
          "isolated-wrappers",
          wrappers.stderr || "Isolated wrapper generation failed"
        ),
      };
    }
    progress("isolated-wrappers", "ok");
  }

  if (profile.hostPrefix) {
    const hpTmp = `${layout.hostPrefixFile}.tmp-${leaseId}`;
    const hpCommand = fencedCommand(
      layout,
      leaseId,
      remoteNode,
      `umask 077 && cat > ${quoteForPosixShellArg(hpTmp)} && chmod 600 ${quoteForPosixShellArg(hpTmp)} && mv -f ${quoteForPosixShellArg(hpTmp)} ${quoteForPosixShellArg(layout.hostPrefixFile)}`
    );
    const hp = await spawnAndWait(spawn, "ssh", buildSshArgs(profile).concat([hpCommand]), {
      profile,
      stdin: profile.hostPrefix,
      runtime,
      role: "host-prefix-write",
      mutation: true,
    });
    if (hp.code !== 0) {
      return {
        ok: false,
        result: await fail("host-prefix", hp.stderr || "Host prefix write failed"),
      };
    }
  }

  return { ok: true };
}

async function runRemoteInstallers({
  profile,
  layout,
  leaseId,
  remoteNode,
  envPrefix,
  componentPresence,
  spawn,
  runtime,
  progress,
  recordStep,
  fail,
}) {
  const installers = [
    [
      "installClaude",
      "install-claude",
      "install.js",
      profile.chainStatusline ? ["--remote", "--chain-existing"] : ["--remote"],
      componentPresence.claudePresent,
    ],
    [
      "installCodex",
      "install-codex",
      "codex-install.js",
      ["--remote"],
      componentPresence.codexPresent,
    ],
    [
      "installCopilot",
      "install-copilot",
      "copilot-install.js",
      ["--remote"],
      componentPresence.copilotPresent,
    ],
  ];
  for (const [txnStep, progressStep, script, argv, present] of installers) {
    progress(progressStep, "start");
    if (!present) {
      await recordStep(txnStep, "not-applicable", `${script} target root absent before deploy`);
      progress(progressStep, "ok", "not applicable");
      continue;
    }
    const nodeCommand = buildRemoteHookNodeCommand(remoteNode, script, argv, {
      hooksDir: layout.claudeHooksDir,
    });
    const verifyCommand = buildInstallerVerificationCommand(txnStep, layout, remoteNode);
    const result = await spawnAndWait(
      spawn,
      "ssh",
      buildSshArgs(profile).concat([
        fencedCommand(
          layout,
          leaseId,
          remoteNode,
          `${envPrefix} ${nodeCommand} && ${verifyCommand}`
        ),
      ]),
      { profile, timeoutMs: 60000, runtime, role: `installer-${txnStep}`, mutation: true }
    );
    if (result.code !== 0) {
      return {
        ok: false,
        result: await fail(
          progressStep,
          summarizeStderr(result.stderr) || "Remote installer failed",
          null,
          txnStep
        ),
      };
    }
    await recordStep(
      txnStep,
      "done",
      `${script} settings readback verified secure managed command shape`
    );
    progress(progressStep, "ok");
  }
  return { ok: true };
}

async function verifyClaudePermissionReadback({
  profile,
  layout,
  leaseId,
  remoteNode,
  componentPresence,
  spawn,
  runtime,
  recordStep,
  fail,
}) {
  if (!componentPresence.claudePresent) {
    await recordStep(
      "claudePermission",
      "not-applicable",
      "Claude config root absent before deploy; native approval remains"
    );
    return { ok: true };
  }
  const permissionVerifyScript = buildClaudePermissionVerifyScript(layout);
  const permissionVerify = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([
      fencedCommand(
        layout,
        leaseId,
        remoteNode,
        buildRemoteNodeEvalCommand(remoteNode, permissionVerifyScript)
      ),
    ]),
    { profile, runtime }
  );
  if (permissionVerify.code !== 0) {
    return {
      ok: false,
      result: await fail(
        "claude-permission",
        "Claude PermissionRequest shape verification failed",
        null,
        "claudePermission"
      ),
    };
  }
  const permissionMode = String(permissionVerify.stdout || "")
    .trim()
    .endsWith("native")
    ? "native"
    : "managed";
  await recordStep(
    "claudePermission",
    permissionMode === "native" ? "not-applicable" : "done",
    permissionMode === "native"
      ? "no managed PermissionRequest; Claude native approval retained"
      : "managed PermissionRequest URL contains transaction nonce"
  );
  return { ok: true };
}

async function startRemoteCodexMonitor({
  profile,
  layout,
  leaseId,
  remoteNode,
  envPrefix,
  componentPresence,
  spawn,
  runtime,
  recordStep,
  fail,
}) {
  if (profile.autoStartCodexMonitor !== true || !componentPresence.codexPresent) {
    await recordStep(
      "codexMonitor",
      "not-applicable",
      profile.autoStartCodexMonitor !== true
        ? "profile monitor option disabled"
        : "Codex root absent before deploy"
    );
    return { ok: true };
  }
  const monitorCommand = [
    secureMonitorStopCommand(layout),
    `nohup env ${envPrefix} ${buildRemoteHookNodeCommand(remoteNode, "codex-remote-monitor.js", [], { hooksDir: layout.claudeHooksDir })} >/dev/null 2>&1 &`,
    `printf '%s\\n' "$!" > ${quoteForPosixShellArg(layout.monitorPidFile)}`,
    buildMonitorVerificationCommand(layout, remoteNode),
  ].join("\n");
  const monitor = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([fencedCommand(layout, leaseId, remoteNode, monitorCommand)]),
    { profile, runtime, role: "codex-monitor-restart", mutation: true }
  );
  if (monitor.code !== 0) {
    return {
      ok: false,
      result: await fail(
        "codex-monitor",
        monitor.stderr || "Codex monitor verification failed",
        null,
        "codexMonitor"
      ),
    };
  }
  await recordStep(
    "codexMonitor",
    "done",
    "fresh layout-scoped monitor pid, liveness, and command path verified"
  );
  return { ok: true };
}

// ── Hermes Agent phase ──
//
// Q4: this is the LAST remote mutation of the deploy. It sits after every
// identity-tracked component — including the Codex monitor restart, which
// is itself a mutating command — so that once the Hermes installer has
// run, nothing else touches the remote host except this phase's own stage
// cleanup and the lease release. Hermes has no identity transaction step:
// REMOTE_IDENTITY_STEP_NAMES and the persisted transaction schema stay
// frozen, and a Hermes failure simply leaves the transaction uncommitted.
async function runHermesDeployPhase({
  profile,
  layout,
  leaseId,
  remoteNode,
  hooksDir,
  envPrefix,
  componentPresence,
  spawn,
  runtime,
  progress,
  fail,
}) {
  const remoteHermesHome = resolveRemoteHermesHome(layout);
  const hermesTargets = Array.isArray(componentPresence.hermesTargets)
    ? componentPresence.hermesTargets
    : [];
  if (componentPresence.hermesPresent !== true || !remoteHermesHome || hermesTargets.length === 0) {
    progress("install-hermes", "ok", "not applicable");
    return { ok: true, hermesSummary: null };
  }

  // Ownership gate first: a foreign or symlinked plugin directory fails
  // the deploy before a single byte is staged. Never overwrite, never
  // recursively delete.
  const hermesConflicts = hermesTargets.filter(
    (target) => target && (target.plugin === "foreign" || target.plugin === "symlink")
  );
  if (hermesConflicts.length) {
    return {
      ok: false,
      result: await fail(
        "install-hermes",
        `Hermes plugin directory is not managed by Clawd: ${hermesConflicts.map((target) => target.home).join(", ")}`,
        "hermes_plugin_ownership_conflict"
      ),
    };
  }

  progress("hermes-files", "start");
  const hermesAssetPaths = HERMES_PLUGIN_ASSET_FILES.map((name) =>
    path.join(hooksDir, HERMES_PLUGIN_DIR, name)
  );
  const missingHermesAssets = hermesAssetPaths.filter((file) => !fs.existsSync(file));
  if (missingHermesAssets.length) {
    return {
      ok: false,
      result: await fail("hermes-files", `Missing files: ${missingHermesAssets.join(", ")}`),
    };
  }
  // Sibling of the flat hook stage (`<deployStagingDir>/<leaseId>`), never
  // nested inside it: the flat stage is rmdir'd during hook promotion, and
  // a nested Hermes directory would make that rmdir fail.
  const hermesStage = path.posix.join(layout.deployStagingDir, `${leaseId}-hermes`);
  const hermesStageArg = quoteForPosixShellArg(hermesStage);
  const hermesStageMkdir = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([
      fencedCommand(
        layout,
        leaseId,
        remoteNode,
        `umask 077 && mkdir -p ${hermesStageArg} && chmod 700 ${hermesStageArg}`
      ),
    ]),
    { profile, runtime, role: "hermes-stage-create", mutation: true }
  );
  if (hermesStageMkdir.code !== 0) {
    return {
      ok: false,
      result: await fail(
        "hermes-files",
        hermesStageMkdir.stderr || "Hermes staging directory creation failed"
      ),
    };
  }
  const hermesScp = await spawnAndWait(
    spawn,
    "scp",
    buildScpArgs(profile).concat([
      ...hermesAssetPaths,
      buildScpRemoteTarget(profile.host, hermesStage),
    ]),
    { profile, timeoutMs: 120000, runtime, role: "hermes-files-upload", mutation: true }
  );
  if (hermesScp.code !== 0) {
    return {
      ok: false,
      result: await fail("hermes-files", hermesScp.stderr || "Hermes asset staging upload failed"),
    };
  }
  const hermesExpectedHashes = Object.fromEntries(
    HERMES_PLUGIN_ASSET_FILES.map((name, index) => [
      name,
      crypto.createHash("sha256").update(fs.readFileSync(hermesAssetPaths[index])).digest("hex"),
    ])
  );
  const hermesHashScript = [
    "const fs=require('fs'),c=require('crypto'),p=require('path');",
    `const d=${JSON.stringify(hermesStage)},e=${JSON.stringify(hermesExpectedHashes)};`,
    "for(const [n,h] of Object.entries(e)){const a=c.createHash('sha256').update(fs.readFileSync(p.join(d,n))).digest('hex');if(a!==h)process.exit(1)}",
  ].join("");
  const hermesHashVerify = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([
      fencedCommand(
        layout,
        leaseId,
        remoteNode,
        buildRemoteNodeEvalCommand(remoteNode, hermesHashScript)
      ),
    ]),
    { profile, runtime }
  );
  if (hermesHashVerify.code !== 0) {
    return {
      ok: false,
      result: await fail("hermes-files", "Hermes staged asset hash verification failed"),
    };
  }
  progress("hermes-files", "ok");

  progress("install-hermes", "start");
  const hermesArgs = [
    "--remote",
    "--json",
    "--source-dir",
    hermesStage,
    "--cli-timeout-ms",
    String(HERMES_CLI_TIMEOUT_MS),
    ...hermesTargets.flatMap((target) => ["--target-home", target.home]),
  ];
  const hermesRun = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([
      fencedCommand(
        layout,
        leaseId,
        remoteNode,
        `${envPrefix} ${buildRemoteHookNodeCommand(remoteNode, "hermes-install.js", hermesArgs, {
          hooksDir: layout.claudeHooksDir,
        })}`
      ),
    ]),
    {
      profile,
      timeoutMs: hermesOuterTimeoutMs(hermesTargets.length),
      runtime,
      role: "installer-hermes",
      mutation: true,
    }
  );
  // Reaching this line means the installer returned a KNOWN result, so the
  // stage may be cleaned. An unknown transport result throws out of
  // spawnAndWait above instead: no cleanup mutation, no retry, the lock
  // stays quarantined and the staging evidence survives for recovery.
  // Exact files only — no recursive removal anywhere.
  const hermesParsed = parseHermesInstallerResult(hermesRun.stdout, "install");
  const hermesResult = hermesParsed.ok ? hermesParsed.result : null;
  const hermesResultTargets =
    hermesResult && Array.isArray(hermesResult.targets) ? hermesResult.targets : [];
  const hermesFailedTargets = hermesResultTargets.filter(
    (target) => target && (target.status === "error" || target.action === "failed")
  );
  let hermesFailure = null;
  if (!hermesParsed.ok) {
    hermesFailure = await fail(
      "install-hermes",
      hermesParsed.error,
      "hermes_install_result_invalid"
    );
  } else if (
    hermesRun.code !== 0 ||
    hermesResult.status === "error" ||
    hermesFailedTargets.length
  ) {
    const perTarget = hermesFailedTargets
      .map((target) => `${target.home}: ${target.reason || target.message || target.status}`)
      .join("; ");
    hermesFailure = await fail(
      "install-hermes",
      hermesResult.message || perTarget || summarizeStderr(hermesRun.stderr),
      "hermes_install_failed"
    );
  }
  let hermesCleanup;
  try {
    hermesCleanup = await spawnAndWait(
      spawn,
      "ssh",
      buildSshArgs(profile).concat([
        fencedCommand(
          layout,
          leaseId,
          remoteNode,
          `rm -f ${HERMES_PLUGIN_ASSET_FILES.map((name) =>
            quoteForPosixShellArg(path.posix.join(hermesStage, name))
          ).join(" ")} && rmdir ${hermesStageArg}`
        ),
      ]),
      { profile, timeoutMs: 60000, runtime, role: "hermes-stage-cleanup", mutation: true }
    );
  } catch (err) {
    if (hermesFailure && requiresManualLockInspection(err)) {
      return {
        ok: false,
        result: { ...hermesFailure, recoveryCode: err.recoveryCode, recoveryError: err.message },
      };
    }
    throw err;
  }
  const hermesCleanupWarning =
    hermesCleanup.code !== 0 ? `staged assets could not be removed from ${hermesStage}` : null;

  // Q2: a per-target error is a hard deploy failure even when the
  // aggregate status would only be a warning. Default-home success plus a
  // named-profile failure is a failed Remote SSH deploy.
  if (hermesFailure) return { ok: false, result: hermesFailure };
  const hermesSummary = {
    status: hermesResult.status,
    message: hermesResult.message || null,
    warning: hermesResult.warning || null,
    targets: hermesResultTargets,
    activeGatewayUnits: Array.isArray(hermesResult.activeGatewayUnits)
      ? hermesResult.activeGatewayUnits
      : null,
  };
  progress(
    "install-hermes",
    "ok",
    [summarizeHermesTargets(hermesResultTargets), hermesCleanupWarning].filter(Boolean).join("; ")
  );
  return { ok: true, hermesSummary };
}

async function secureDeploy({
  profile,
  installId,
  identityTxn,
  platformSnapshot,
  legacyMigrationConfirmed = false,
  runtime,
  deps = {},
}) {
  if (!profile || !profile.id) throw new Error("deploy: profile.id required");
  if (!runtime || typeof runtime.emit !== "function")
    throw new Error("deploy: runtime emitter required");
  if (!INSTALL_ID_RE.test(installId || "")) throw new Error("deploy: valid installId required");
  if (!identityTxn || !/^[a-f0-9]{32}$/.test(identityTxn.toNonce || "")) {
    throw new Error("deploy: active identity transaction required");
  }
  const spawn = deps.spawn || childProcess.spawn;
  const hooksDir = deps.hooksDir || resolveHooksDir({ isPackaged: deps.isPackaged });
  const detectShellFn = deps.detectRemoteShell || detectRemoteShell;
  const randomBytes = deps.randomBytes || crypto.randomBytes;
  const onStep = typeof deps.onIdentityStep === "function" ? deps.onIdentityStep : async () => {};
  const leaseId = randomBytes(16).toString("hex");
  if (!LEASE_ID_RE.test(leaseId)) throw new Error("deploy: invalid lease id source");
  let layout = null;
  let remoteNode = null;
  let lockHeld = false;

  function progress(step, status, message, hint, helpHint) {
    runtime.emit("progress", {
      profileId: profile.id,
      step,
      status,
      message: message ? redactTransportDiagnostic(message, profile) : null,
      hint: hint || null,
      ...(helpHint ? { helpHint } : {}),
    });
  }
  async function recordStep(name, status, evidence) {
    await onStep(name, { status, ...(evidence ? { evidence } : {}) });
  }
  async function fail(
    step,
    message,
    reason = null,
    identityStep = null,
    hint = null,
    stderr = message,
    exitCode = null
  ) {
    if ((platformSnapshot ? platformSnapshot.remotePlatform : profile.remotePlatform) === "win32") {
      hint = hint || windowsFailureHint(reason);
    }
    const helpHint =
      !hint && shouldSuggestGatewayMode(profile, step, stderr, exitCode)
        ? "remoteSshGatewayHelp"
        : null;
    const safeMessage = redactTransportDiagnostic(message, profile);
    progress(step, "fail", safeMessage, hint, helpHint);
    if (identityStep) {
      try {
        await recordStep(identityStep, "failed", String(safeMessage || "failed").slice(0, 500));
      } catch {}
    }
    return {
      ok: false,
      step,
      message: safeMessage,
      reason,
      ...(hint ? { hint } : {}),
      ...(helpHint ? { helpHint } : {}),
    };
  }

  const verification = verifyLocalHookFiles({ hooksDir });
  if (!verification.ok) return fail(verification.step, verification.message, verification.reason);
  progress("verify", "ok");

  const setup = await setupRemoteShellAndLayout({
    profile,
    installId,
    identityTxn,
    platformSnapshot,
    legacyMigrationConfirmed,
    runtime,
    spawn,
    hooksDir,
    leaseId,
    detectShellFn,
    deps,
    progress,
    recordStep,
    fail,
  });
  if (setup.delegated || !setup.ok) return setup.result;
  layout = setup.layout;
  remoteNode = setup.remoteNode;
  const remoteNodeInfo = setup.remoteNodeInfo;

  progress("lock", "start");
  const lock = await acquireDeployLock({
    profile,
    layout,
    installId,
    leaseId,
    spawn,
    runtime,
    now: deps.now,
  });
  if (!lock.ok) return fail("lock", lock.message, lock.reason);
  lockHeld = true;
  progress("lock", "ok");

  let operationResult = null;
  let primaryError = null;
  try {
    operationResult = await (async () => {
      const prepared = await prepareRemoteLayoutAndIdentity({
        profile,
        installId,
        identityTxn,
        legacyMigrationConfirmed,
        layout,
        leaseId,
        remoteNode,
        spawn,
        runtime,
        deps,
        progress,
        recordStep,
        fail,
      });
      if (!prepared.ok) return prepared.result;
      const { componentPresence, isolatedCapabilities } = prepared;

      const staged = await stageAndPromoteHookFiles({
        profile,
        layout,
        leaseId,
        remoteNode,
        hooksDir,
        isolatedCapabilities,
        spawn,
        runtime,
        progress,
        recordStep,
        fail,
      });
      if (!staged.ok) return staged.result;

      const envPrefix = buildRemoteInstallerEnv(layout, profile.remotePermissionTransport);
      const installed = await runRemoteInstallers({
        profile,
        layout,
        leaseId,
        remoteNode,
        envPrefix,
        componentPresence,
        spawn,
        runtime,
        progress,
        recordStep,
        fail,
      });
      if (!installed.ok) return installed.result;

      const permReadback = await verifyClaudePermissionReadback({
        profile,
        layout,
        leaseId,
        remoteNode,
        componentPresence,
        spawn,
        runtime,
        recordStep,
        fail,
      });
      if (!permReadback.ok) return permReadback.result;

      const monitorStarted = await startRemoteCodexMonitor({
        profile,
        layout,
        leaseId,
        remoteNode,
        envPrefix,
        componentPresence,
        spawn,
        runtime,
        recordStep,
        fail,
      });
      if (!monitorStarted.ok) return monitorStarted.result;

      let isolation = null;
      if (isolatedCapabilities) {
        const verified = await verifyIsolatedArtifacts({
          profile,
          layout,
          capabilities: isolatedCapabilities,
          leaseId,
          remoteNode,
          spawn,
          runtime,
        });
        if (!verified.ok)
          return fail("isolated-artifacts", "Isolated CLI artifact verification failed");
        isolation = {
          active: verified.active,
          runtimeRoot: layout.runtimeRoot,
          binDir: layout.binDir,
          capabilities: verified.capabilities,
        };
        progress(
          "isolated-artifacts",
          "ok",
          verified.active
            ? "Isolated CLI artifacts verified"
            : "Wrappers are prepared; run each applicable CLI through its wrapper, then Repair to verify activation"
        );
      }

      const hermesPhase = await runHermesDeployPhase({
        profile,
        layout,
        leaseId,
        remoteNode,
        hooksDir,
        envPrefix,
        componentPresence,
        spawn,
        runtime,
        progress,
        fail,
      });
      if (!hermesPhase.ok) return hermesPhase.result;

      return {
        ok: true,
        secure: true,
        leaseId,
        layout,
        remoteNode: remoteNodeInfo,
        transactionReady: true,
        codexHooksInstalled: componentPresence.codexPresent === true,
        isolation,
        hermes: hermesPhase.hermesSummary,
      };
    })();
  } catch (err) {
    primaryError = err;
  }

  let releaseError = null;
  if (
    lockHeld &&
    layout &&
    remoteNode &&
    !requiresManualLockInspection(primaryError) &&
    !requiresManualLockInspection(operationResult) &&
    managedTransportIsActive(runtime)
  ) {
    try {
      const released = await releaseDeployLock({
        profile,
        layout,
        leaseId,
        remoteNode,
        spawn,
        runtime,
      });
      if (released.code !== 0) {
        releaseError = Object.assign(
          new Error("Remote deployment lock release requires manual inspection"),
          {
            code: "manual_lock_inspection_required",
            recoveryCode: "manual_lock_inspection_required",
          }
        );
        progress(
          "lock-release",
          "fail",
          `Lock release requires manual inspection at ${layout.deployLockDir}`
        );
      } else {
        progress("lock-release", "ok");
      }
    } catch (err) {
      releaseError = err;
      progress(
        "lock-release",
        "fail",
        `Lock release requires manual inspection at ${layout.deployLockDir}`
      );
    }
  }

  if (releaseError) {
    const recoveryCode = releaseError.recoveryCode || "manual_lock_inspection_required";
    if (primaryError) {
      primaryError.recoveryCode = recoveryCode;
      primaryError.recoveryError = "Remote deployment lock release requires manual inspection";
      throw primaryError;
    }
    if (operationResult && operationResult.ok === false) {
      return {
        ...operationResult,
        recoveryCode,
        recoveryError: "Remote deployment lock release requires manual inspection",
      };
    }
    releaseError.recoveryCode = recoveryCode;
    throw releaseError;
  }
  if (primaryError) throw primaryError;
  return operationResult;
}

async function deploy(options) {
  if (!options || !INSTALL_ID_RE.test(options.installId || "") || !options.identityTxn) {
    return {
      ok: false,
      skipped: true,
      step: "identity",
      reason: "secure_identity_required",
      stderr:
        "A trusted installation binding and active identity transaction are required; no remote mutation was attempted.",
    };
  }
  return secureDeploy(options);
}

async function bootstrapIsolatedRuntime({
  profile,
  installId,
  runtimeKey,
  runtime = null,
  deps = {},
}) {
  if (profile && profile.remotePlatform === "win32") {
    return { ok: false, reason: "windows_profile_isolated_unsupported" };
  }
  if (!profile || !profile.id || !INSTALL_ID_RE.test(installId || "")) {
    return { ok: false, skipped: true, reason: "secure_identity_required" };
  }
  try {
    normalizeRemoteRuntimeIdentity({
      runtimeMode: "profile-isolated",
      runtimeKey,
    });
  } catch (err) {
    return { ok: false, reason: "layout_invalid", stderr: err && err.message };
  }
  const spawn = deps.spawn || childProcess.spawn;
  const accountProfile = {
    ...profile,
    runtimeMode: "account-default",
    runtimeKey: "account-default",
    layoutVersion: 1,
  };
  const homeResult = await resolveRemoteHome({ profile: accountProfile, spawn, runtime });
  if (!homeResult.ok)
    return { ok: false, reason: "remote_home_invalid", stderr: homeResult.message };
  const accountLayout = homeResult.layout;
  let isolatedLayout;
  try {
    isolatedLayout = resolveRemoteRuntimeLayout({
      runtimeMode: "profile-isolated",
      runtimeKey,
      remoteHome: accountLayout.remoteHome,
    });
  } catch (err) {
    return { ok: false, reason: "layout_invalid", stderr: err && err.message };
  }
  const resolved = await resolveRemoteNodeBin({
    profile: accountProfile,
    spawn,
    buildSshArgs,
    runtime,
    verifyCache: true,
  });
  if (!resolved.ok) return { ok: false, reason: "node_unavailable", stderr: resolved.message };
  const remoteNode = resolved.nodeBin;
  const leaseId = (deps.randomBytes || crypto.randomBytes)(16).toString("hex");
  const lock = await acquireDeployLock({
    profile: accountProfile,
    layout: accountLayout,
    installId,
    leaseId,
    spawn,
    runtime,
    now: deps.now,
  });
  if (!lock.ok) return { ok: false, skipped: true, reason: lock.reason, stderr: lock.message };
  let operationError = null;
  try {
    const dirs = [
      isolatedLayout.runtimeRoot,
      isolatedLayout.claudeConfigDir,
      isolatedLayout.codexHome,
      isolatedLayout.copilotHome,
      isolatedLayout.clawdStateDir,
      isolatedLayout.binDir,
      isolatedLayout.wrapperEvidenceDir,
    ];
    const bootstrapOwner = {
      version: 1,
      installId,
      profileId: profile.id,
      runtimeKey,
      layoutVersion: isolatedLayout.layoutVersion,
    };
    const bootstrapScript = [
      "const fs=require('fs'),p=require('path');",
      `const root=${JSON.stringify(isolatedLayout.runtimeRoot)};`,
      `const dirs=${JSON.stringify(dirs)};`,
      `const ownerPath=${JSON.stringify(isolatedLayout.bootstrapOwnerFile)};`,
      `const expected=${JSON.stringify(bootstrapOwner)};`,
      `const tmp=ownerPath+${JSON.stringify(`.tmp-${leaseId}`)};`,
      "function same(a,b){return a&&Object.keys(b).every(k=>a[k]===b[k])}",
      "if(fs.existsSync(root)){let current;try{current=JSON.parse(fs.readFileSync(ownerPath,'utf8'))}catch{process.exit(88)}if(!same(current,expected))process.exit(88)}",
      "else{for(const d of dirs)fs.mkdirSync(d,{recursive:true,mode:0o700});fs.writeFileSync(tmp,JSON.stringify(expected)+'\\n',{mode:0o600});fs.chmodSync(tmp,0o600);fs.renameSync(tmp,ownerPath)}",
      "for(const d of dirs)fs.chmodSync(d,0o700);",
      "fs.chmodSync(ownerPath,0o600);",
      "const actual=JSON.parse(fs.readFileSync(ownerPath,'utf8'));if(!same(actual,expected))process.exit(89);",
    ].join("");
    const command = buildRemoteNodeEvalCommand(remoteNode, bootstrapScript);
    const created = await spawnAndWait(
      spawn,
      "ssh",
      buildSshArgs(accountProfile).concat([
        fencedCommand(accountLayout, leaseId, remoteNode, command),
      ]),
      { profile: accountProfile, runtime, role: "isolated-runtime-bootstrap", mutation: true }
    );
    if (created.code !== 0) {
      return {
        ok: false,
        reason: created.code === 88 ? "isolated_root_exists" : "isolated_root_create_failed",
        stderr:
          created.stderr ||
          (created.code === 88
            ? "The isolated runtime root exists without matching bootstrap ownership; no ownership was assumed."
            : "Could not create isolated runtime root"),
      };
    }
    return {
      ok: true,
      layout: isolatedLayout,
      remoteNode: {
        nodeBin: resolved.nodeBin,
        version: resolved.version || null,
        source: resolved.source || null,
      },
    };
  } catch (err) {
    operationError = err;
    throw err;
  } finally {
    if (!requiresManualLockInspection(operationError) && managedTransportIsActive(runtime)) {
      await releaseDeployLock({
        profile: accountProfile,
        layout: accountLayout,
        leaseId,
        remoteNode,
        spawn,
        runtime,
      });
    }
  }
}

module.exports = {
  secureDeploy,
  deploy,
  bootstrapIsolatedRuntime,
};
