"use strict";

const fs = require("fs");
const path = require("path");

const { spawnAndWait: spawnRemoteSsh } = require("../remote-ssh-spawn");
const { redactTransportDiagnostic } = require("../remote-ssh-transport");
const { BRIDGE_SOURCE_FILES } = require("../../hooks/dsh-install");

// ── Hook files manifest ──
//
// Single source of truth. The former shell deploy path is now a fail-fast
// tombstone because it cannot participate in profile identity transactions.
const HOOK_FILES = [
  "server-config.js",
  "appimage-hook-materializer.js",
  "hook-dependency-preflight.js",
  "json-utils.js",
  "shared-process.js",
  "tool-match.js",
  "prompt-title.js",
  "pid-cache.js",
  "context-usage.js",
  "antigravity-context-usage.js",
  "claude-rate-limits.js",
  "claude-statusline.js",
  "claude-statusline-local-chain.js",
  "codex-rate-limits.js",
  "quota-bucket.js",
  "state-payload-size.js",
  "claude-stop-disposition.js",
  "claude-tool-batch.js",
  "claude-config-dirs.js",
  "session-recovery-lease.js",
  "session-history.js",
  "claude-session-id.js",
  "cursor-session-title.js",
  "clawd-hook.js",
  "install.js",
  "uninstall.js",
  "codex-hook.js",
  "codex-originator.js",
  "codex-plan-progress.js",
  "codex-assistant-output.js",
  "codex-user-input.js",
  "codex-log-event.js",
  "codex-install.js",
  "codex-install-utils.js",
  "codex-remote-monitor.js",
  "codex-session-index.js",
  "codex-subagent-fields.js",
  "codex-internal-worker.js",
  "copilot-hook.js",
  "copilot-install.js",
  "hermes-install.js",
  "remote-ssh-stdio-bridge.js",
];
// Hermes plugin assets never join HOOK_FILES: they are not hook scripts and
// go to their own exact staging directory, not ~/.claude/hooks.
const HERMES_PLUGIN_DIR = "hermes-plugin";
// Windows-only DSH assets. Never add these to the POSIX-shared HOOK_FILES.
const DSH_BRIDGE_DIR = "dsh-clawd-bridge";
const DSH_ASSET_FILES = Object.freeze([
  "dsh-install.js",
  "dsh-contracts.js",
  "dsh-discovery.js",
  "dsh-state.js",
  "dsh-lifecycle.js",
  "dsh-remote-deploy.js",
  "dsh-notices.js",
  "dsh-remote-task.js",
  ...BRIDGE_SOURCE_FILES.map((name) => `${DSH_BRIDGE_DIR}/${name}`),
]);
const DSH_INSTALLER_TIMEOUT_MS = 300000;
function dshRemoteRoot(layout) {
  return path.win32.join(layout.clawdStateDir, "remote-integrations", "deepseek-harness");
}
function dshDefaultHome(layout) {
  return path.win32.join(layout.remoteHome, ".dsh");
}
function localClawdVersion(deps = {}) {
  if (typeof deps.clawdVersion === "string" && deps.clawdVersion.trim())
    return deps.clawdVersion.trim();
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8")
    );
    return typeof manifest.version === "string" ? manifest.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}
const HERMES_CLI_TIMEOUT_MS = 15000;
const HERMES_OUTER_TIMEOUT_BASE_MS = 30000;
const HERMES_OUTER_TIMEOUT_PER_TARGET_MS = 5000;
const HERMES_OUTER_TIMEOUT_MAX_MS = 300000;
const ISOLATED_CLI_MINIMUMS = Object.freeze({
  // Claude has a reviewed baseline in plan v8. Codex/Copilot stay fail-closed
  // until the real CLI matrix establishes supported minimums.
  claude: Object.freeze({ major: 2, minor: 1, patch: 211 }),
  codex: null,
  copilot: null,
});
const WRAPPER_EVIDENCE_VERSION = "clawd-wrapper-evidence-v1";

// Resolve hooks dir for both dev (source tree) and packaged (asar.unpacked).
// Caller can override via deps.hooksDir for tests.
function resolveHooksDir({ app, isPackaged } = {}) {
  if (isPackaged) {
    return path.join(process.resourcesPath, "app.asar.unpacked", "hooks");
  }
  // dev path: src/remote-ssh-deploy/shared.js → ../../hooks
  return path.join(__dirname, "..", "..", "hooks");
}

function verifyLocalHookFiles({ hooksDir, isPackaged } = {}) {
  const sourceDir = hooksDir || resolveHooksDir({ isPackaged });
  const missing = HOOK_FILES.map((name) => path.join(sourceDir, name)).filter(
    (file) => !fs.existsSync(file)
  );
  return missing.length
    ? { ok: false, step: "verify", message: `Missing files: ${missing.join(", ")}`, reason: null }
    : { ok: true };
}

function spawnAndWait(spawn, command, args, opts = {}) {
  return spawnRemoteSsh(spawn, command, args, {
    resolveOnSpawnError: true,
    prepareCommand: true,
    ...opts,
  });
}

function managedTransportIsActive(runtime) {
  if (!runtime || typeof runtime.assertTransportActive !== "function") return true;
  try {
    runtime.assertTransportActive();
    return true;
  } catch {
    return false;
  }
}

function requiresManualLockInspection(error) {
  return !!error && error.recoveryCode === "manual_lock_inspection_required";
}

function buildScpRemoteTarget(host, remoteDir) {
  if (typeof host !== "string" || !host) {
    throw new TypeError("buildScpRemoteTarget: host required");
  }
  if (typeof remoteDir !== "string" || !remoteDir.startsWith("/")) {
    throw new TypeError("buildScpRemoteTarget: absolute remoteDir required");
  }
  // child_process.spawn passes this as one argv token, so shell quoting is not
  // needed here. Embedded quote characters are interpreted literally by the
  // SFTP-backed scp used by current OpenSSH, producing a directory named "'".
  const targetDir = remoteDir.endsWith("/") ? remoteDir : `${remoteDir}/`;
  return `${host}:${targetDir}`;
}

// ── Helpers ──

function formatExit(r) {
  if (r.signal) return `signal ${r.signal}`;
  return `code ${r.code == null ? "?" : r.code}`;
}

function summarizeStderr(text) {
  const t = redactTransportDiagnostic(text);
  if (!t) return null;
  return t.length > 200 ? t.slice(0, 200) + "..." : t;
}

module.exports = {
  HOOK_FILES,
  HERMES_PLUGIN_DIR,
  DSH_BRIDGE_DIR,
  DSH_ASSET_FILES,
  DSH_INSTALLER_TIMEOUT_MS,
  dshRemoteRoot,
  dshDefaultHome,
  localClawdVersion,
  HERMES_CLI_TIMEOUT_MS,
  HERMES_OUTER_TIMEOUT_BASE_MS,
  HERMES_OUTER_TIMEOUT_PER_TARGET_MS,
  HERMES_OUTER_TIMEOUT_MAX_MS,
  ISOLATED_CLI_MINIMUMS,
  WRAPPER_EVIDENCE_VERSION,
  resolveHooksDir,
  verifyLocalHookFiles,
  spawnAndWait,
  managedTransportIsActive,
  requiresManualLockInspection,
  buildScpRemoteTarget,
  formatExit,
  summarizeStderr,
};
