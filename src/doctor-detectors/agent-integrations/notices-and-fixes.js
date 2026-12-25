"use strict";

const { isAgentPermissionsEnabled } = require("../../agent-gate");
const { getAgent } = require("../../../agents/registry");
const {
  findKimiHookCommands,
  listClawdKimiHookEvents,
  normalizePermissionMode: normalizeKimiPermissionMode,
  KIMI_HOOK_EVENTS,
} = require("../../../hooks/kimi-install");
const { listOtherOmpProfileAgentDirs } = require("../../../hooks/omp-install");
const { effectiveClaudeConfigDirs } = require("../../../hooks/claude-config-dirs");
const { dirExists, fileExists } = require("./config-parsers");

const REPAIRABLE_AGENT_STATUSES = new Set([
  "not-connected",
  "broken-path",
  // #1026 managed OpenCode: a safe migration (legacy source / verified copy /
  // owned stale generation / single missing legacy path) and safe duplicate
  // convergence both have a real Repair path.
  "legacy-path",
  "duplicate-entry",
]);

function withAgentBubbleNote(detail, prefs, agentId) {
  // State-only agents (capabilities.permissionApproval === false) never
  // surface a Clawd bubble in the first place, so annotating them as
  // "permission bubbles disabled" would be misleading. Antigravity, Pi,
  // and OpenClaw are current examples.
  const agent = getAgent(agentId);
  if (agent?.capabilities.approvalReminder && !isAgentPermissionsEnabled(prefs, agentId)) {
    const agentLabel = agent.name || detail.agentName || agentId;
    return {
      ...detail,
      permissionsEnabled: false,
      permissionBubbleDetail: `approval reminder disabled for ${agentLabel}`,
      permissionBubbleDetailKey: "doctorAgentApprovalReminderDisabled",
      permissionBubbleDetailParams: { agent: agentLabel },
    };
  }
  if (agent && agent.capabilities && agent.capabilities.permissionApproval === false) {
    return detail;
  }
  if (!isAgentPermissionsEnabled(prefs, agentId)) {
    return {
      ...detail,
      permissionsEnabled: false,
      permissionBubbleDetail: "permission bubbles disabled for this agent",
      permissionBubbleDetailKey: "doctorAgentPermissionBubblesDisabled",
    };
  }
  return detail;
}

function getClaudeHookGuardStatus(options) {
  const server = options && options.server;
  if (!server || typeof server.getClaudeHookGuardStatus !== "function") return null;
  try {
    return server.getClaudeHookGuardStatus();
  } catch {
    return null;
  }
}

function getClaudeHookHealthStatus(options) {
  const server = options && options.server;
  if (!server || typeof server.getClaudeHookHealthStatus !== "function") return null;
  try {
    return server.getClaudeHookHealthStatus();
  } catch {
    return null;
  }
}

// Explains *why* Claude Code's hook config hasn't self-healed, using the
// periodic health supervisor's runtime status (#657) — the disk inspector
// above remains the source of truth for whether it's currently broken; this
// only annotates that verdict. Covers not-connected, broken-path,
// source-script-missing, and manual-fix-required per the #657 plan §6.9.
function withClaudeHookGuardNotice(detail, descriptor, options) {
  if (descriptor.agentId !== "claude-code" || !detail) return detail;

  const runtimeHealth = getClaudeHookHealthStatus(options);
  const repairableDisk = REPAIRABLE_AGENT_STATUSES.has(detail.status);

  // Reconcile can never fix a missing source script, so this must never
  // offer a configuration Repair — overriding the status keeps it out of
  // REPAIRABLE_AGENT_STATUSES for the withAgentFixAction() check below.
  if (
    repairableDisk &&
    runtimeHealth &&
    runtimeHealth.status === "degraded" &&
    runtimeHealth.degradedReason === "source-script-missing"
  ) {
    return {
      ...detail,
      status: "source-script-missing",
      level: "warning",
      detail:
        "The current Clawd installation's Claude hook script is missing. Reinstall or re-extract Clawd to restore automatic hook repair.",
      detailKey: "doctorAgentDetailClaudeSourceMissing",
      claudeHookRuntimeStatus: {
        status: runtimeHealth.status,
        degradedReason: runtimeHealth.degradedReason,
        at: runtimeHealth.at || null,
      },
    };
  }

  if (
    (repairableDisk || detail.status === "ok") &&
    runtimeHealth &&
    runtimeHealth.status === "degraded" &&
    (runtimeHealth.degradedReason === "env-hook-node-unresolved" ||
      runtimeHealth.degradedReason === "env-indirection-unverified")
  ) {
    const unresolvedNode = runtimeHealth.degradedReason === "env-hook-node-unresolved";
    return {
      ...detail,
      status: detail.status === "ok" ? "needs-review" : detail.status,
      level: "warning",
      detail: unresolvedNode
        ? "Clawd preserved an env-indirected Claude hook because settings.env does not provide a usable absolute Node path. Check CLAWD_NODE_BIN, then use Fix."
        : "Clawd found an env-indirected Claude hook but settings.env does not prove that it belongs to Clawd. Review CLAWD_HOOK_PATH before changing it.",
      detailKey: unresolvedNode
        ? "doctorAgentDetailClaudeEnvNodeUnresolved"
        : "doctorAgentDetailClaudeEnvUnverified",
      claudeHookRuntimeStatus: {
        status: runtimeHealth.status,
        degradedReason: runtimeHealth.degradedReason,
        at: runtimeHealth.at || null,
      },
    };
  }

  if (!repairableDisk) return detail;

  const guard = getClaudeHookGuardStatus(options);
  if (guard && guard.type === "suspicious-shrink") {
    return {
      ...detail,
      detail:
        "Clawd paused automatic Claude hook repair after settings.json shrank during an external rewrite. Use Fix or restart Clawd to reinstall Clawd hooks.",
      detailKey: "doctorAgentDetailClaudeGuardPaused",
      claudeHookGuard: {
        type: guard.type,
        at: guard.at || null,
        before: guard.before || null,
        after: guard.after || null,
      },
    };
  }

  if (runtimeHealth && runtimeHealth.status === "guarded") {
    return {
      ...detail,
      detail:
        "Clawd paused automatic Claude hook repair because settings.json shrank suspiciously. Use Fix or restart Clawd to reinstall Clawd hooks.",
      detailKey: "doctorAgentDetailClaudeGuardPaused",
      claudeHookRuntimeStatus: {
        status: runtimeHealth.status,
        issueSignature: runtimeHealth.issueSignature || null,
        at: runtimeHealth.at || null,
      },
    };
  }

  if (runtimeHealth && runtimeHealth.status === "manual-fix-required") {
    return {
      ...detail,
      detail:
        "Clawd's automatic Claude hook repair failed 3 times in a row and stopped retrying. Use Fix to try once more, or check the hook script manually.",
      detailKey: "doctorAgentDetailClaudeManualFix",
      claudeHookRuntimeStatus: {
        status: runtimeHealth.status,
        issueSignature: runtimeHealth.issueSignature || null,
        attempt: runtimeHealth.attempt || null,
        message: runtimeHealth.message || null,
        at: runtimeHealth.at || null,
      },
    };
  }

  return detail;
}

// TraeCode carries an extra manual step beyond registering hooks.json: the
// hooks only fire after the user enables them inside Trae (Settings → Hooks)
// and picks a run mode — the IDE holds that switch in private storage Clawd
// cannot read. The check cannot detect it, so when the integration looks
// healthy we surface an informational note instead. Never masks a primary
// finding — the note only annotates an "ok" status.
function withTraeCodeEnableNotice(detail, descriptor) {
  if (descriptor.agentId !== "traecode" || !detail) return detail;
  if (detail.status !== "ok") return detail;
  const base =
    typeof detail.detail === "string" && detail.detail
      ? detail.detail
      : "TraeCode hooks registered";
  return {
    ...detail,
    detail: `${base}. Hooks only fire after enabling them in Trae: Settings → Hooks → Enable (run mode: Sandbox).`,
  };
}

// MiniMax Code keeps plugin enable state inside the app (or `mcode plugin
// enable`); the on-disk plugin directory alone proves nothing about whether
// hooks fire. Verified on macOS the app auto-discovers the directory, so this
// is a fallback hint rather than a required step — same annotation contract as
// the TraeCode notice: informational, and only on an "ok" status.
function withMinimaxEnableNotice(detail, descriptor) {
  if (descriptor.agentId !== "minimax" || !detail) return detail;
  if (detail.status !== "ok") return detail;
  const base =
    typeof detail.detail === "string" && detail.detail
      ? detail.detail
      : "MiniMax Code plugin installed";
  return {
    ...detail,
    detail: `${base}. If hooks do not fire, enable the plugin inside MiniMax Code: run "mcode plugin enable clawd-state@local" or enable it in the app's plugin panel.`,
  };
}

function withAgentFixAction(detail, descriptor) {
  if (
    descriptor.agentId === "kimi-cli" &&
    detail.status === "needs-review" &&
    detail.supplementary &&
    detail.supplementary.key === "kimi_legacy_mode"
  ) {
    // Stale legacy install (missing events / retired env-prefix mode /
    // missing --permission-mode flag): re-running the integration installer
    // strips and rewrites every Clawd block in the current canonical form.
    return { ...detail, fixAction: { type: "agent-integration", agentId: descriptor.agentId } };
  }
  if (!descriptor.autoInstall || !REPAIRABLE_AGENT_STATUSES.has(detail.status)) return detail;
  if (detail.supplementary && detail.supplementary.key === "hook_group") return detail;
  if (
    descriptor.agentId === "grok-build" &&
    detail.supplementary &&
    detail.supplementary.key === "grok_hooks" &&
    (detail.supplementary.value === "foreign-file" ||
      detail.supplementary.value === "config-corrupt")
  ) {
    // Re-running the installer on a foreign or unparseable file fails closed,
    // so a Fix button would be an ineffective loop.
    return detail;
  }
  if (
    descriptor.agentId === "minimax" &&
    detail.supplementary &&
    detail.supplementary.key === "minimax_plugin" &&
    (detail.supplementary.value === "foreign" || detail.supplementary.value === "uninspectable")
  ) {
    // Install fails closed on a directory whose ownership cannot be proven
    // (ownership marker) and on one it cannot inspect at all, so a Fix button
    // would be an ineffective loop. Surface the finding without a Fix.
    return detail;
  }
  if (
    descriptor.agentId === "gemini-cli" &&
    detail.supplementary &&
    detail.supplementary.key === "gemini_hooks" &&
    detail.supplementary.value !== "enabled"
  ) {
    return detail;
  }
  if (
    descriptor.agentId === "antigravity-cli" &&
    detail.supplementary &&
    detail.supplementary.key === "antigravity_hooks" &&
    detail.supplementary.value !== "enabled"
  ) {
    return detail;
  }
  if (
    descriptor.agentId === "zcode" &&
    detail.supplementary &&
    detail.supplementary.key === "zcode_hooks" &&
    detail.supplementary.value === "permission-conflict"
  ) {
    // A Fix would re-register Clawd's blocking hook next to the user's own
    // PermissionRequest hook — the exact last-wins override the conflict
    // report exists to prevent. Resolution is manual by design.
    return detail;
  }
  if (
    descriptor.agentId === "qwen-code" &&
    detail.supplementary &&
    detail.supplementary.key === "qwen_hooks" &&
    detail.supplementary.value !== "enabled"
  ) {
    return detail;
  }
  if (
    descriptor.agentId === "zcode" &&
    detail.supplementary &&
    detail.supplementary.key === "zcode_hooks" &&
    typeof detail.supplementary.value === "string" &&
    detail.supplementary.value.startsWith("disabled")
  ) {
    // Both the master runner flag and per-hook enabled:false are explicit
    // ZCode user choices. Doctor may explain them, but Fix must not reactivate
    // hooks behind the user's back.
    return detail;
  }
  if (
    descriptor.agentId === "copilot-cli" &&
    detail.supplementary &&
    detail.supplementary.key === "copilot_hooks" &&
    typeof detail.supplementary.value === "string" &&
    (detail.supplementary.value.startsWith("disabled") ||
      detail.supplementary.value === "permission-user-hook")
  ) {
    // disabled-*: user set disableAllHooks; Clawd must not override.
    // permission-user-hook: user (or a sibling *.json) owns permissionRequest;
    // running Fix would re-trigger the same safe-v1 skip — surface a warning
    // without a button so the user wires Clawd in manually if they want it.
    return detail;
  }
  const fixAction = { type: "agent-integration", agentId: descriptor.agentId };
  if (
    descriptor.agentId === "codex" &&
    detail.supplementary &&
    detail.supplementary.key === "hooks" &&
    detail.supplementary.value === "disabled"
  ) {
    fixAction.forceCodexHooksFeature = true;
  }
  return {
    ...detail,
    fixAction,
  };
}

function makeDetail(descriptor, status, fields = {}) {
  return {
    agentId: descriptor.agentId,
    agentName: descriptor.agentName,
    eventSource: descriptor.eventSource,
    status,
    ...fields,
  };
}

function statusLevel(status) {
  if (
    status === "not-connected" ||
    status === "broken-path" ||
    status === "config-corrupt" ||
    status === "needs-review" ||
    status === "legacy-path" ||
    status === "duplicate-entry"
  ) {
    return "warning";
  }
  return status === "ok" ? null : "info";
}

// codex resolves commandWindows on Windows and command on POSIX
// (openai/codex#22159). Since #544, a win32-authored hooks.json carries a
// WSL-interop form in `command` that is only executable inside WSL, so the
// doctor must validate the field THIS platform's codex would run — the
// generic findHookCommands (command only) would flag every dual-field
// Windows install as broken-path, and Repair would regenerate the same

const CLAUDE_CONFIG_DIR_SKIP_STATUSES = new Set(["not-managed", "disabled", "manual-managed"]);

// Extra Claude config folders (Settings → Claude Code → Config folders) get
// the same file check as the primary folder. They stay inside the one Claude
// row, like Qoder's two editions: Fix re-syncs every folder, and the first
// unhealthy folder decides the row's status when the primary is fine.
function withClaudeConfigDirChecks(detail, descriptor, options, checkFileMode) {
  if (
    !detail ||
    descriptor.agentId !== "claude-code" ||
    CLAUDE_CONFIG_DIR_SKIP_STATUSES.has(detail.status)
  ) {
    return detail;
  }
  const prefs = options.prefs || {};
  const claudePrefs = prefs.agents && prefs.agents["claude-code"];
  const entries =
    claudePrefs && Array.isArray(claudePrefs.configDirs) ? claudePrefs.configDirs : [];
  if (!entries.length || !descriptor.parentDir) return detail;
  const effective = effectiveClaudeConfigDirs(entries, {
    primaryDir: descriptor.parentDir,
    env: options.env,
    homeDir: options.homeDir,
  });
  if (effective.length < 2) return detail;

  const checks = effective
    .filter((entry) => !entry.primary)
    .map((entry) => {
      const configPath = require("path").join(entry.dir, "settings.json");
      if (!dirExists(options.fs, entry.dir)) {
        return {
          dir: entry.dir,
          label: entry.label,
          configPath,
          status: "not-connected",
          detail: `${entry.dir} missing`,
        };
      }
      const check = checkFileMode({ ...descriptor, parentDir: entry.dir, configPath }, options);
      return {
        dir: entry.dir,
        label: entry.label,
        configPath,
        status: check.status,
        detail: check.detail,
      };
    });
  const primaryLabel = effective[0].label;
  const out = {
    ...detail,
    configDirs: [
      {
        dir: effective[0].dir,
        label: primaryLabel,
        configPath: descriptor.configPath,
        status: detail.status,
        detail: detail.detail,
      },
      ...checks,
    ],
  };
  const unhealthy = checks.filter((check) => statusLevel(check.status) === "warning");
  if (!unhealthy.length) return out;
  const summary = unhealthy.map((check) => `${check.label}: ${check.detail}`).join("; ");
  if (statusLevel(detail.status) === "warning") {
    return { ...out, detail: `${detail.detail}; ${summary}` };
  }
  return withAgentFixAction(
    {
      ...out,
      status: unhealthy[0].status,
      level: "warning",
      detail: summary,
    },
    descriptor
  );
}

// #563 follow-up: with both Kimi generations installed, the primary check
// judges the first existing configTarget (kimi-code) and the legacy
// ~/.kimi/config.toml is never inspected — yet that is the config the Python
// kimi-cli actually reads. And even when legacy IS the active target, the
// generic command check only asserts "some command exists and its script
// resolves". Since the suspect default ships as an argv flag on the hook
// command (--permission-mode), a stale legacy install — retired env-prefix
// form (not executed on Windows), missing flag, or missing events — silently
// means "no cues at all" for legacy sessions. Assert completeness here
// whenever the legacy directory carries Clawd hooks, whichever target the
// primary check judged.
function withKimiLegacyPermissionModeSupplement(detail, descriptor, options) {
  // Never mask a primary finding — the supplement only tightens an "ok".
  if (detail.status !== "ok") return detail;
  const targets = Array.isArray(descriptor.configTargets) ? descriptor.configTargets : [];
  const legacyTarget = targets.find((target) => target.label === "legacy");
  if (!legacyTarget || !dirExists(options.fs, legacyTarget.parentDir)) return detail;
  if (!fileExists(options.fs, legacyTarget.configPath)) return detail;
  let text;
  try {
    text = options.fs.readFileSync(legacyTarget.configPath, "utf8");
  } catch {
    // Unreadable legacy config: if legacy is the active target the primary
    // check already surfaced it; if kimi-code is active, don't turn a read
    // hiccup into a warning.
    return detail;
  }
  const commands = findKimiHookCommands(text, descriptor.marker);
  // No Clawd hooks on legacy at all: connection status is the primary
  // check's business (when legacy is active) or a deliberate non-install.
  if (!commands.length) return detail;

  const issues = [];
  const registeredEvents = new Set(listClawdKimiHookEvents(text, descriptor.marker));
  const missingEvents = KIMI_HOOK_EVENTS.filter((event) => !registeredEvents.has(event));
  if (missingEvents.length) {
    issues.push(`missing hook events: ${missingEvents.join(", ")}`);
  }
  // The retired env prefix is checked UNCONDITIONALLY: a command carrying
  // both the prefix and a valid argv flag is still dead on Windows (the
  // leading `VAR=x` form never executes under a real shell there), yet its
  // node/script substrings would pass the generic command validation.
  if (/CLAWD_KIMI_PERMISSION_MODE=/.test(commands.join("\n"))) {
    issues.push("hook commands carry the retired env-prefix mode form (never executed on Windows)");
  }
  const modes = commands.map((command) => {
    const argvMatch = command.match(/--permission-mode=([A-Za-z]+)/);
    return argvMatch ? normalizeKimiPermissionMode(argvMatch[1]) : null;
  });
  const missingModeCount = modes.filter((mode) => !mode).length;
  if (missingModeCount > 0) {
    issues.push(`${missingModeCount} hook command(s) missing the --permission-mode flag`);
  }
  const distinctModes = new Set(modes.filter(Boolean));
  if (distinctModes.size > 1) {
    issues.push(`inconsistent --permission-mode values: ${[...distinctModes].join(", ")}`);
  }
  if (!issues.length) return detail;
  return {
    ...detail,
    status: "needs-review",
    level: "warning",
    detail: `${legacyTarget.configPath}: ${issues.join("; ")} — Fix rewrites Clawd's Kimi hooks in the current format`,
    supplementary: { key: "kimi_legacy_mode", value: "stale" },
    kimiLegacyConfigPath: legacyTarget.configPath,
  };
}

// Clawd installs into the ONE OMP agent directory it resolves for its own
// environment. A machine that also runs OMP under another profile (including
// the default profile) therefore has sessions that load nothing from it — the
// extension directory is per-profile.
// Reporting a bare "verified" there is a claim Clawd cannot make, so the note
// names the unmanaged profiles (setting OMP_PROFILE for Clawd, or re-running
// the installer from that profile's shell, is the fix). Never masks a finding.
function withOmpProfileNotice(detail, options) {
  if (detail.status !== "ok" && detail.status !== "manual-managed") return detail;
  const unmanaged = listOtherOmpProfileAgentDirs({
    env: options.env,
    homeDir: options.homeDir,
    fs: options.fs,
  });
  if (!unmanaged.length) return detail;
  const names = unmanaged.map((entry) => entry.profile).join(", ");
  return {
    ...detail,
    detail: `${detail.detail}; ${unmanaged.length} other OMP profile(s) are not managed here (${names}) — Clawd resolves one OMP agent directory per environment`,
    unmanagedOmpProfiles: unmanaged.map((entry) => entry.profile),
  };
}

module.exports = {
  REPAIRABLE_AGENT_STATUSES,
  makeDetail,
  statusLevel,
  withAgentBubbleNote,
  getClaudeHookGuardStatus,
  getClaudeHookHealthStatus,
  withClaudeHookGuardNotice,
  withClaudeConfigDirChecks,
  withTraeCodeEnableNotice,
  withMinimaxEnableNotice,
  withKimiLegacyPermissionModeSupplement,
  withOmpProfileNotice,
  withAgentFixAction,
};
