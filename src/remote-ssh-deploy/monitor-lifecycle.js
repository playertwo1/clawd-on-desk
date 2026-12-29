"use strict";

const childProcess = require("child_process");
const crypto = require("crypto");
const path = require("path");

const { buildSshArgs } = require("../remote-ssh-runtime");
const {
  resolveRemoteNodeBin,
  buildRemoteHookNodeCommand,
  buildRemoteNodeEvalCommand,
} = require("../remote-ssh-node");
const { windowsFailureHint } = require("../remote-ssh-platform");
const { resolveRemoteRuntimeLayout, assertPosixRemoteLayout } = require("../remote-ssh-layout");
const { isValidRemoteHome } = require("../remote-ssh-profile");
const { quoteForPosixShellArg } = require("../remote-ssh-quote");
const {
  HERMES_RESULT_SENTINEL,
  parseHermesInstallerResult,
} = require("../hermes-installer-result");
const {
  HOOK_FILES,
  spawnAndWait,
  managedTransportIsActive,
  requiresManualLockInspection,
} = require("./shared");
const {
  INSTALL_ID_RE,
  fencedCommand,
  acquireDeployLock,
  releaseDeployLock,
  runOwnershipPreflight,
  resolveRemoteHermesHome,
  buildRemoteInstallerEnv,
  buildMonitorVerificationCommand,
} = require("./posix-lease");
const {
  windowsInstallerEnv,
  cleanupDshWindows,
  withWindowsRemoteLease,
} = require("./windows-deploy");

function hasSecureRemoteOwnership(profile) {
  return (
    !!profile &&
    INSTALL_ID_RE.test(profile.installId || "") &&
    isValidRemoteHome(profile.remoteHome, profile.remotePlatform || "posix") &&
    typeof profile.runtimeKey === "string" &&
    Number.isInteger(profile.layoutVersion)
  );
}

async function withOwnedRemoteLease({ profile, runtime, deps = {}, operation }) {
  if (!hasSecureRemoteOwnership(profile)) {
    return {
      ok: false,
      skipped: true,
      reason: "ownership_unverified",
      stderr: "Remote ownership metadata is incomplete; no remote mutation was attempted.",
    };
  }
  if (profile.remotePlatform === "win32") {
    return withWindowsRemoteLease({ profile, runtime, deps, operation });
  }
  const spawn = deps.spawn || childProcess.spawn;
  let layout;
  try {
    layout = resolveRemoteRuntimeLayout({
      runtimeMode: profile.runtimeMode,
      runtimeKey: profile.runtimeKey,
      remoteHome: profile.remoteHome,
    });
  } catch (err) {
    return { ok: false, skipped: true, reason: "layout_invalid", stderr: err && err.message };
  }
  assertPosixRemoteLayout(layout);
  let remoteNode = deps.nodeBin;
  if (!remoteNode) {
    const resolved = await resolveRemoteNodeBin({
      profile,
      spawn,
      buildSshArgs,
      runtime,
      verifyCache: true,
    });
    if (!resolved.ok) return { ok: false, reason: "node_unavailable", stderr: resolved.message };
    remoteNode = resolved.nodeBin;
  }
  const leaseId = (deps.randomBytes || crypto.randomBytes)(16).toString("hex");
  const lock = await acquireDeployLock({
    profile,
    layout,
    installId: profile.installId,
    leaseId,
    spawn,
    runtime,
    now: deps.now,
  });
  if (!lock.ok) {
    return { ok: false, skipped: true, reason: lock.reason, stderr: lock.message };
  }
  let operationResult = null;
  let primaryError = null;
  try {
    const ownership = await runOwnershipPreflight({
      profile,
      layout,
      installId: profile.installId,
      remoteNode,
      spawn,
      runtime,
    });
    if (!ownership.ok || !ownership.detail || ownership.detail.identity !== true) {
      operationResult = {
        ok: false,
        skipped: true,
        reason: ownership.ok
          ? "ownership_identity_missing"
          : ownership.reason || "ownership_conflict",
        stderr: ownership.ok
          ? "Remote identity is missing; no cleanup or monitor mutation was attempted."
          : ownership.message,
      };
    } else {
      operationResult = await operation({ spawn, layout, remoteNode, leaseId });
    }
  } catch (err) {
    primaryError = err;
  }

  let releaseError = null;
  if (!requiresManualLockInspection(primaryError) && managedTransportIsActive(runtime)) {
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
      }
    } catch (err) {
      releaseError = err;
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

function secureMonitorStopCommand(layout) {
  assertPosixRemoteLayout(layout);
  const pidFile = quoteForPosixShellArg(layout.monitorPidFile);
  const marker = quoteForPosixShellArg(
    path.posix.join(layout.claudeHooksDir, "codex-remote-monitor.js")
  );
  return [
    `pidfile=${pidFile}`,
    'if [ -f "$pidfile" ]; then',
    '  pid="$(cat "$pidfile" 2>/dev/null || true)"',
    "  case \"$pid\" in ''|*[!0-9]*) ;; *)",
    `    cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"; case "$cmd" in *${marker}*) kill "$pid" 2>/dev/null || true ;; esac`,
    "  ;; esac",
    "fi",
    'rm -f "$pidfile"',
  ].join("\n");
}

async function secureStartCodexMonitor({ profile, runtime = null, deps = {} }) {
  return withOwnedRemoteLease({
    profile,
    runtime,
    deps,
    operation: async ({ spawn, layout, remoteNode, leaseId }) => {
      const envPrefix = buildRemoteInstallerEnv(layout, profile.remotePermissionTransport);
      const stop = secureMonitorStopCommand(layout);
      const start = [
        stop,
        `nohup env ${envPrefix} ${buildRemoteHookNodeCommand(remoteNode, "codex-remote-monitor.js", [], { hooksDir: layout.claudeHooksDir })} >/dev/null 2>&1 &`,
        `printf '%s\\n' "$!" > ${quoteForPosixShellArg(layout.monitorPidFile)}`,
        buildMonitorVerificationCommand(layout, remoteNode),
      ].join("\n");
      const result = await spawnAndWait(
        spawn,
        "ssh",
        buildSshArgs(profile).concat([fencedCommand(layout, leaseId, remoteNode, start)]),
        { profile, runtime, role: "codex-monitor-start", mutation: true }
      );
      return { ok: result.code === 0, stderr: result.stderr, layout };
    },
  });
}

async function secureStopCodexMonitor({ profile, runtime = null, deps = {} }) {
  return withOwnedRemoteLease({
    profile,
    runtime,
    deps,
    operation: async ({ spawn, layout, remoteNode, leaseId }) => {
      const result = await spawnAndWait(
        spawn,
        "ssh",
        buildSshArgs(profile).concat([
          fencedCommand(layout, leaseId, remoteNode, secureMonitorStopCommand(layout)),
        ]),
        { profile, runtime, role: "codex-monitor-stop", mutation: true }
      );
      return { ok: result.code === 0, stderr: result.stderr, layout };
    },
  });
}

async function secureUninstallRemoteIntegrations({
  profile,
  runtime = null,
  deps = {},
  preserveIdentity = false,
}) {
  return withOwnedRemoteLease({
    profile,
    runtime,
    deps,
    operation: async ({ spawn, layout, remoteNode, leaseId, runWindows, identity }) => {
      if (layout.platform === "win32") {
        const env = windowsInstallerEnv(layout, profile.remotePermissionTransport);
        const argv = [
          "--remote-uninstall-owned",
          "--hooks-dir",
          layout.claudeHooksDir,
          "--routing-nonce",
          identity.routingNonce,
        ];
        for (const script of ["install.js", "copilot-install.js"]) {
          const result = await runWindows("runInstaller", true, { script, argv, env });
          if (!result.ok)
            return { ok: false, reason: result.reason, stderr: result.message, layout };
        }
        const codex = await runWindows("uninstallCodexOwned", true);
        if (!codex.ok) {
          const reason = codex.reason || "windows_codex_cleanup_incomplete";
          return {
            ok: false,
            reason,
            stderr: codex.message,
            message: codex.message,
            hint: windowsFailureHint(reason),
            layout,
          };
        }
        const dshCleanup = await cleanupDshWindows({
          runWindows,
          layout,
          installId: profile.installId,
        });
        if (!dshCleanup.ok) {
          const reason = dshCleanup.reason || "windows_dsh_cleanup_incomplete";
          return {
            ok: false,
            reason,
            stderr: dshCleanup.message,
            message: dshCleanup.message,
            hint: windowsFailureHint(reason),
            layout,
          };
        }
        const files = [
          ...HOOK_FILES.map((name) => path.win32.join(layout.claudeHooksDir, name)),
          layout.hostPrefixFile,
          layout.lastLogFile,
          ...(preserveIdentity ? [] : [layout.identityFile, layout.secureMarkerFile]),
        ];
        const removed = await runWindows("removeFiles", true, { files });
        return {
          ok: !!removed.ok,
          ...(removed.ok ? {} : { reason: removed.reason, stderr: removed.message }),
          ...(dshCleanup && dshCleanup.removed ? { dshBridgeRemoved: true } : {}),
          layout,
        };
      }
      const envPrefix = buildRemoteInstallerEnv(layout, profile.remotePermissionTransport);
      const optionalInstaller = (script, argv, whenAbsent = "") => {
        const scriptPath = path.posix.join(layout.claudeHooksDir, script);
        return `if [ -f ${quoteForPosixShellArg(scriptPath)} ]; then ${envPrefix} ${buildRemoteHookNodeCommand(remoteNode, script, argv, { hooksDir: layout.claudeHooksDir })};${whenAbsent ? ` else ${whenAbsent};` : ""} fi`;
      };
      const hermesCommand = resolveRemoteHermesHome(layout)
        ? optionalInstaller(
            "hermes-install.js",
            ["--uninstall", "--remote", "--json"],
            `printf '%s\\n' ${quoteForPosixShellArg(HERMES_RESULT_SENTINEL + JSON.stringify({ schemaVersion: 1, operation: "uninstall", status: "ok", remote: true, targets: [], skipped: "installer-absent" }))}`
          )
        : null;
      let hermes = null;
      const commands = [
        secureMonitorStopCommand(layout),
        optionalInstaller("uninstall.js", []),
        optionalInstaller("codex-install.js", ["--uninstall"]),
        optionalInstaller("copilot-install.js", ["--uninstall"]),
        // Runs before the hook payload is removed, under the same lease and
        // fence. The installer discovers its own targets from HERMES_HOME
        // (exported by buildRemoteInstallerEnv) and removes exactly the
        // managed leaves — never a recursive delete.
        ...(hermesCommand ? [hermesCommand] : []),
        `rm -f ${[
          layout.hostPrefixFile,
          layout.statuslineSidecarFile,
          layout.lastLogFile,
          ...HOOK_FILES.map((name) => path.posix.join(layout.claudeHooksDir, name)),
        ]
          .map(quoteForPosixShellArg)
          .join(" ")}`,
      ];
      if (!preserveIdentity) {
        commands.push(
          `rm -f ${quoteForPosixShellArg(layout.identityFile)}`,
          `rm -f ${quoteForPosixShellArg(layout.secureMarkerFile)}`
        );
      }
      for (const command of commands) {
        const result = await spawnAndWait(
          spawn,
          "ssh",
          buildSshArgs(profile).concat([fencedCommand(layout, leaseId, remoteNode, command)]),
          { profile, timeoutMs: 30000, runtime, role: "remote-cleanup", mutation: true }
        );
        if (command === hermesCommand) {
          const parsed = parseHermesInstallerResult(result.stdout, "uninstall");
          if (
            !parsed.ok ||
            parsed.result.remote !== true ||
            !Array.isArray(parsed.result.targets) ||
            (parsed.result.targets.length === 0 && parsed.result.skipped !== "installer-absent")
          ) {
            return {
              ok: false,
              reason: "hermes_cleanup_result_invalid",
              stderr: parsed.error || "Invalid remote Hermes cleanup targets",
              layout,
            };
          }
          hermes = parsed.result;
          const residual = hermes.targets.filter(
            (target) =>
              !target ||
              !["ok", "warning"].includes(target.status) ||
              !(
                target.action === "removed" ||
                (target.action === "skipped" && target.plugin === "absent")
              )
          );
          if (result.code !== 0 || hermes.status === "error" || residual.length) {
            const details = residual.map(
              (target) =>
                target &&
                `${target.home}: ${target.message || target.reason || "Plugin cleanup incomplete"}`
            );
            return {
              ok: false,
              reason: "hermes_cleanup_incomplete",
              layout,
              hermes,
              stderr:
                details.filter(Boolean).join("\n") ||
                hermes.message ||
                result.stderr ||
                "Hermes cleanup incomplete",
            };
          }
        }
        if (result.code !== 0) {
          return { ok: false, stderr: result.stderr, reason: "cleanup_step_failed", layout };
        }
      }
      return { ok: true, layout, ...(hermes ? { hermes } : {}) };
    },
  });
}

async function finalizeRetiredRemoteLayout({ profile, runtime = null, deps = {} }) {
  if (!hasSecureRemoteOwnership(profile)) {
    return {
      ok: false,
      skipped: true,
      reason: "ownership_unverified",
      stderr: "Remote ownership metadata is incomplete; retirement could not be finalized.",
    };
  }
  if (profile.remotePlatform === "win32") {
    return withWindowsRemoteLease({
      profile,
      runtime,
      deps,
      requireIdentity: false,
      operation: async ({ layout: winLayout, runWindows }) => {
        const result = await runWindows("finalizeIdentity", true);
        return {
          ok: !!result.ok,
          ...(result.ok ? {} : { reason: result.reason, stderr: result.message }),
          layout: winLayout,
        };
      },
    });
  }
  const spawn = deps.spawn || childProcess.spawn;
  let layout;
  try {
    layout = resolveRemoteRuntimeLayout({
      runtimeMode: profile.runtimeMode,
      runtimeKey: profile.runtimeKey,
      remoteHome: profile.remoteHome,
    });
  } catch (err) {
    return { ok: false, reason: "layout_invalid", stderr: err && err.message };
  }
  assertPosixRemoteLayout(layout);
  let remoteNode = deps.nodeBin;
  if (!remoteNode) {
    const resolved = await resolveRemoteNodeBin({
      profile,
      spawn,
      buildSshArgs,
      runtime,
      verifyCache: true,
    });
    if (!resolved.ok) return { ok: false, reason: "node_unavailable", stderr: resolved.message };
    remoteNode = resolved.nodeBin;
  }
  const leaseId = (deps.randomBytes || crypto.randomBytes)(16).toString("hex");
  const lock = await acquireDeployLock({
    profile,
    layout,
    installId: profile.installId,
    leaseId,
    spawn,
    runtime,
    now: deps.now,
  });
  if (!lock.ok) return { ok: false, skipped: true, reason: lock.reason, stderr: lock.message };
  let operationError = null;
  try {
    const expected = {
      installId: profile.installId,
      profileId: profile.id,
      runtimeKey: layout.runtimeKey,
      layoutVersion: layout.layoutVersion,
    };
    const script = [
      "const fs=require('fs');",
      `const identityPath=${JSON.stringify(layout.identityFile)};`,
      `const markerPath=${JSON.stringify(layout.secureMarkerFile)};`,
      `const expected=${JSON.stringify(expected)};`,
      "let identity=null;try{identity=JSON.parse(fs.readFileSync(identityPath,'utf8'))}catch(e){if(!e||e.code!=='ENOENT')process.exit(82)}",
      "if(!identity){if(fs.existsSync(markerPath))process.exit(86);process.exit(0)}",
      "for(const k of Object.keys(expected))if(identity[k]!==expected[k])process.exit(83);",
      "fs.rmSync(identityPath,{force:true});fs.rmSync(markerPath,{force:true});",
      "if(fs.existsSync(identityPath)||fs.existsSync(markerPath))process.exit(87);",
    ].join("");
    const result = await spawnAndWait(
      spawn,
      "ssh",
      buildSshArgs(profile).concat([
        fencedCommand(layout, leaseId, remoteNode, buildRemoteNodeEvalCommand(remoteNode, script)),
      ]),
      { profile, runtime, role: "runtime-layout-retire", mutation: true }
    );
    if (result.code !== 0) {
      const reason =
        result.code === 83
          ? "ownership_conflict"
          : result.code === 86
            ? "retirement_marker_without_identity"
            : "retirement_finalize_failed";
      return {
        ok: false,
        reason,
        stderr: result.stderr || "Retired runtime ownership could not be finalized safely.",
        layout,
      };
    }
    return { ok: true, layout };
  } catch (err) {
    operationError = err;
    throw err;
  } finally {
    if (!requiresManualLockInspection(operationError) && managedTransportIsActive(runtime)) {
      await releaseDeployLock({
        profile,
        layout,
        leaseId,
        remoteNode,
        spawn,
        runtime,
      });
    }
  }
}

async function startCodexMonitor(options) {
  if (isWindowsRemoteTarget(options)) return { ok: true, skipped: true, reason: "not-applicable" };
  return secureStartCodexMonitor(options || {});
}

async function stopCodexMonitor(options) {
  if (isWindowsRemoteTarget(options)) return { ok: true, skipped: true, reason: "not-applicable" };
  return secureStopCodexMonitor(options || {});
}

function isWindowsRemoteTarget(options) {
  return (
    !!options &&
    (options.platformSnapshot
      ? options.platformSnapshot.remotePlatform === "win32"
      : options.profile && options.profile.remotePlatform === "win32")
  );
}

async function uninstallRemoteIntegrations(options) {
  return secureUninstallRemoteIntegrations(options || {});
}

module.exports = {
  hasSecureRemoteOwnership,
  withOwnedRemoteLease,
  secureMonitorStopCommand,
  secureStartCodexMonitor,
  secureStopCodexMonitor,
  secureUninstallRemoteIntegrations,
  finalizeRetiredRemoteLayout,
  startCodexMonitor,
  stopCodexMonitor,
  isWindowsRemoteTarget,
  uninstallRemoteIntegrations,
};
