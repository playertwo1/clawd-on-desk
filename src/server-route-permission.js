"use strict";

const { isOpencodeFamily } = require("../agents/opencode-family");
const { getAgent } = require("../agents/registry");
const { isCodexCliOriginator, isCodexDesktopOriginator } = require("../hooks/codex-originator");
const { CLAWD_SERVER_HEADER, CLAWD_SERVER_ID } = require("../hooks/server-config");
const { shouldScanIrreversibleCommand } = require("./bubble-format");
const {
  canInspectCodexTranscript,
  isNonlocalCodexRequest,
  resolveCodexApprovalRoute,
  resolveCodexApprovalRouteAsync,
} = require("./codex-approval-routing");
const { codexProfileIdentity, resolveExtraCodexHookProfile } = require("./codex-profiles");
const {
  isCodexClaimableMcpTool,
  isDecisionInteraction,
} = require("./permission-automation-policy");
const { NOT_INSPECTED_TAG } = require("./permission-reminder");
const { isPermissionReviewEnabled } = require("./permission-review");
const { handleAntigravityPermission } = require("./permission-routes/antigravity");
const { handleClaudeCodePermission } = require("./permission-routes/claude-code");
const { handleCodexPermission } = require("./permission-routes/codex");
const { handleCopilotCliPermission } = require("./permission-routes/copilot-cli");
const { handleDeepSeekHarnessPermission } = require("./permission-routes/deepseek-harness");
const { handleHermesPermission } = require("./permission-routes/hermes");
const { handleOpencodeV1Permission } = require("./permission-routes/opencode-v1");
const { handleOpencodeV2Permission } = require("./permission-routes/opencode-v2");
const { handlePiPermission } = require("./permission-routes/pi");
const { handleQwenCodePermission } = require("./permission-routes/qwen-code");
const {
  normalizePositiveInteger,
  sendPermissionNoDecision,
} = require("./permission-routes/shared");
const { handleZcodePermission } = require("./permission-routes/zcode");
const { isWslSourced, stripRemoteProcessMetadata } = require("./remote-process-metadata");
const { resolveHookAgentId } = require("./server-agent-id");
const {
  CODEX_OFFICIAL_HOOK_SOURCE,
  CODEX_SESSION_ROLE_SUBAGENT,
} = require("./server-codex-official-turns");
const { assessSessionAutomationIdentity } = require("./session-automation-identity");
const { resolveSessionIdentity } = require("./session-key");

const MAX_PERMISSION_BODY_BYTES = 524288;

// opencode v2 sends a single shell command as tool_input.resource
// (hooks/opencode-family-plugin/core.mjs buildV2PermissionBody), while the
// destructive-action reminder scans command-carrying fields only. Alias a
// shell `resource` or string `resources` to `command` for the detail/reminder view so a v2
// `rm -rf` is held for a human under permission automation and the bubble
// shows the destructive hint. The raw resource field stays in place for
// display; the stored toolInput keeps the original payload.
function mapOpencodeV2ShellResource(toolName, rawInput) {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return rawInput;
  if (typeof rawInput.command === "string" && rawInput.command) return rawInput;
  if (!shouldScanIrreversibleCommand(toolName)) return rawInput;
  if (typeof rawInput.resource === "string" && rawInput.resource) {
    return { ...rawInput, command: rawInput.resource };
  }
  if (
    Array.isArray(rawInput.resources) &&
    rawInput.resources.length > 0 &&
    rawInput.resources.every((resource) => typeof resource === "string")
  ) {
    return { ...rawInput, command: rawInput.resources.join("\n") };
  }
  return rawInput;
}

// ExitPlanMode (Plan Review) and AskUserQuestion (elicitation) happen to
// travel through /permission, but they're UX flows — not approvals the
// sub-gate is named for. Silencing them would break plan-mode and leave
// CC hanging on an elicitation.
//
// The aggregate/split permission bubble gates are also honored here:
// dropping the HTTP connection lets CC/codebuddy fall back to their terminal
// chat prompt. The previous behavior merely skipped showPermissionBubble,
// leaving the request parked in pendingPermissions — CC would then hang for
// 600s before timing out with nothing in the terminal.
function shouldBypassCCBubble(ctx, interaction, agentId) {
  if (isDecisionInteraction(interaction)) return false;
  if (!arePermissionBubblesEnabled(ctx)) return true;
  if (typeof ctx.isAgentPermissionsEnabled !== "function") return false;
  return !ctx.isAgentPermissionsEnabled(agentId);
}

// #451: PermissionRequests fired from inside a Claude Code subagent (Task
// tool) carry agent_id/agent_type in the common hook fields; resolveHookAgentId
// surfaces that as source:"subagent". When the per-agent subagent sub-gate is
// off, dropping the HTTP connection lets CC fall back to its native flow
// (terminal chat prompt, or the background-subagent auto-deny) exactly as if
// Clawd weren't installed — never answer allow/deny on the user's behalf.
// ExitPlanMode / AskUserQuestion stay exempt for the same reason they're
// exempt from shouldBypassCCBubble above.
function shouldBypassCCSubagentBubble(ctx, interaction, agentId, hookIdentity) {
  if (!hookIdentity || hookIdentity.source !== "subagent") return false;
  if (isDecisionInteraction(interaction)) return false;
  if (typeof ctx.isAgentSubagentPermissionsEnabled !== "function") return false;
  return !ctx.isAgentSubagentPermissionsEnabled(agentId);
}

function shouldBypassFamilyBubble(ctx, agentId) {
  if (typeof ctx.isAgentPermissionsEnabled !== "function") return false;
  // Sub-gates stay per-agent: the registry parameterizes the check, it does
  // not merge the user-facing switches (plan §3.5).
  return !ctx.isAgentPermissionsEnabled(agentId);
}

function shouldBypassCodexBubble(ctx) {
  if (!arePermissionBubblesEnabled(ctx)) return true;
  if (typeof ctx.isAgentPermissionsEnabled !== "function") return false;
  return !ctx.isAgentPermissionsEnabled("codex");
}

function shouldBypassQwenCodeBubble(ctx) {
  if (!arePermissionBubblesEnabled(ctx)) return true;
  if (typeof ctx.isAgentPermissionsEnabled !== "function") return false;
  return !ctx.isAgentPermissionsEnabled("qwen-code");
}

function shouldBypassCopilotBubble(ctx) {
  if (!arePermissionBubblesEnabled(ctx)) return true;
  if (typeof ctx.isAgentPermissionsEnabled !== "function") return false;
  return !ctx.isAgentPermissionsEnabled("copilot-cli");
}

function shouldBypassHermesBubble(ctx) {
  if (!arePermissionBubblesEnabled(ctx)) return true;
  if (typeof ctx.isAgentPermissionsEnabled !== "function") return false;
  return !ctx.isAgentPermissionsEnabled("hermes");
}

function shouldBypassDshBubble(ctx) {
  if (!arePermissionBubblesEnabled(ctx)) return true;
  if (typeof ctx.isAgentPermissionsEnabled !== "function") return false;
  return !ctx.isAgentPermissionsEnabled("deepseek-harness");
}

function shouldInterceptCodexPermission(ctx, data, codexProfile) {
  if (typeof ctx.getCodexPermissionMode === "function") {
    const mode = ctx.getCodexPermissionMode();
    if (mode === "intercept") return true;
    if (mode !== "auto") return false;
    const options =
      codexProfile && !codexProfile.isDefault ? { codexHome: codexProfile.home } : undefined;
    return resolveCodexApprovalRoute(data, options).owner === "clawd";
  }
  // Old callers can still supply the explicit interception gate. With no
  // authoritative settings reader, preserve Codex ownership.
  return (
    typeof ctx.isCodexPermissionInterceptEnabled === "function" &&
    ctx.isCodexPermissionInterceptEnabled()
  );
}

function shouldInterceptCodexPermissionAsync(ctx, data, codexProfile) {
  if (typeof ctx.getCodexPermissionMode === "function") {
    const mode = ctx.getCodexPermissionMode();
    if (mode === "intercept") return true;
    if (mode !== "auto") return false;
    const options =
      codexProfile && !codexProfile.isDefault ? { codexHome: codexProfile.home } : undefined;
    if (!canInspectCodexTranscript(data, options)) return false;
    return resolveCodexApprovalRouteAsync(data, options).then((route) => route.owner === "clawd");
  }
  // Old callers can still supply the explicit interception gate. With no
  // authoritative settings reader, preserve Codex ownership.
  return (
    typeof ctx.isCodexPermissionInterceptEnabled === "function" &&
    ctx.isCodexPermissionInterceptEnabled()
  );
}

// Auto hands remote and WSL requests back to Codex because their transcript is
// not readable here. When the user's global automation would allow such a
// request on the spot, Clawd answers it instead, as Intercept did before Auto
// (#1186). For shell/file tools only the `nonlocal` route reason qualifies; a
// local automatic reviewer chosen in Codex stays in charge. Ordinary
// namespaced MCP tools follow the same rule when the wire request is nonlocal,
// except the Codex `codex_apps` connector namespace. This deliberately
// overrides a per-plugin `approval_mode = "prompt"` on the remote Codex: the
// user's global automation is the authorization the product agreed to.
// Anything that would wait for a human still goes to Codex.
function isCodexAutomationClaimTool(data) {
  if (!data) return false;
  // The route resolves shell/file tools by tool first and nonlocal second, so
  // for these two names `reason === "nonlocal"` is exactly this pure check.
  // Do not call the resolver here: it synchronously reads the transcript and
  // this helper runs before the permission-mode gate.
  if (data.tool_name === "Bash" || data.tool_name === "apply_patch") {
    return isNonlocalCodexRequest(data);
  }
  return isCodexClaimableMcpTool(data.tool_name) && isNonlocalCodexRequest(data);
}

function shouldClaimCodexPermissionForAutomation(ctx, data, probe) {
  if (!isCodexAutomationClaimTool(data)) return false;
  if (typeof ctx.getCodexPermissionMode !== "function" || ctx.getCodexPermissionMode() !== "auto") {
    return false;
  }
  if (typeof ctx.wouldAutoAllowPermission !== "function") return false;
  if (shouldBypassCodexBubble(ctx)) return false;
  return ctx.wouldAutoAllowPermission(probe) === true;
}

function isCodexAutomationClaimShape(ctx, data) {
  return !!(
    data &&
    isCodexAutomationClaimTool(data) &&
    typeof ctx.getCodexPermissionMode === "function" &&
    ctx.getCodexPermissionMode() === "auto"
  );
}

function shouldMuteCodexNativeNotificationSound(ctx) {
  if (typeof ctx.isCodexNativeNotificationSoundEnabled !== "function") return false;
  return ctx.isCodexNativeNotificationSoundEnabled() === false;
}

function isOfficialCodexSubagentPermission(agentId, data) {
  return !!(
    data &&
    agentId === "codex" &&
    data.hook_source === CODEX_OFFICIAL_HOOK_SOURCE &&
    data.codex_session_role === CODEX_SESSION_ROLE_SUBAGENT
  );
}

function isInteractiveCodexSubagentPermission(agentId, data) {
  return !!(
    isOfficialCodexSubagentPermission(agentId, data) &&
    (isCodexCliOriginator(data.codex_originator) ||
      isCodexDesktopOriginator(data.codex_originator)) &&
    data.headless !== true
  );
}

function isHeadlessPermissionRequest(ctx, sessionId, data, agentId) {
  // An explicit process-level signal always wins. In contrast, Codex state
  // sessions use headless=true for subagents as a presentation/focus policy
  // (keep them out of HUD priority and completion noise). A PermissionRequest
  // from a visible official Agent thread is still interactive, so that state
  // marker must not suppress the approval bubble.
  if (data && data.headless === true) return true;
  if (isOfficialCodexSubagentPermission(agentId, data)) {
    // PermissionRequest may be the first event for a child, before a session
    // exists in memory. Only audited interactive clients may cross the
    // chokepoint; exec/unknown children must fail safe to the native prompt.
    return !isInteractiveCodexSubagentPermission(agentId, data);
  }
  if (ctx && ctx.sessions && typeof ctx.sessions.get === "function") {
    const session = ctx.sessions.get(sessionId);
    if (session && session.headless) {
      return !isInteractiveCodexSubagentPermission(agentId, data);
    }
  }
  return false;
}

function arePermissionBubblesEnabled(ctx) {
  if (typeof ctx.getBubblePolicy === "function") {
    try {
      const policy = ctx.getBubblePolicy("permission");
      if (policy && typeof policy.enabled === "boolean") return policy.enabled;
    } catch {}
  }
  return !ctx.hideBubbles;
}

function normalizeTmuxSocket(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > 4096 || /[\0\r\n]/.test(text)) return null;
  if (text.startsWith("/")) return text;
  return text !== "default" && /^[\w.-]{1,64}$/.test(text) ? text : null;
}

function normalizeTmuxClient(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > 256 || text.startsWith("-")) return null;
  return /^[\w./:-]+$/.test(text) ? text : null;
}

function normalizeOrcaPaneKey(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > 256) return null;
  return /^[\w-]+:[\w-]+$/.test(text) ? text : null;
}

function applyTerminalSessionOptions(options, data) {
  const tmuxSocket = normalizeTmuxSocket(data.tmux_socket);
  const tmuxClient = normalizeTmuxClient(data.tmux_client);
  const orcaPaneKey = normalizeOrcaPaneKey(data.orca_pane_key);
  if (tmuxSocket) options.tmuxSocket = tmuxSocket;
  if (tmuxClient) options.tmuxClient = tmuxClient;
  if (orcaPaneKey) options.orcaPaneKey = orcaPaneKey;
}

function addPendingPermission(ctx, permEntry) {
  // Safety net for the destructive-action reminder: every path derives a
  // view from the accepted request, and a runtime test asserts that none of them
  // land here without one. If a path added later does, it must fail toward the
  // human -- an absent view is "not inspected", never "unmatched".
  if (permEntry && permEntry.permissionReminder === undefined) {
    permEntry.permissionReminder = { hold: true, tag: NOT_INSPECTED_TAG };
    if (typeof ctx.permLog === "function") {
      ctx.permLog(
        `destructive reminder: no view derived for tool=${permEntry.toolName || "(missing)"} agent=${permEntry.agentId || "unknown"} — treating as not inspected`
      );
    }
  }
  // Same fail-closed net for the optional external review command (#995): a
  // configured review that a path forgot to stamp holds the request instead of
  // letting it become an unreviewed automatic allow. `null` is the deliberate
  // "not configured at accept time" value, so only `undefined` is suspicious.
  if (permEntry && permEntry.permissionReview === undefined && isPermissionReviewEnabled(ctx)) {
    permEntry.permissionReview = {
      configured: true,
      hold: true,
      tag: NOT_INSPECTED_TAG,
      note: null,
      warning: false,
      exitCode: null,
    };
    if (typeof ctx.permLog === "function") {
      ctx.permLog(
        `external review: no verdict derived for tool=${permEntry.toolName || "(missing)"} agent=${permEntry.agentId || "unknown"} — treating as not reviewed`
      );
    }
  }
  if (typeof ctx.addPendingPermission === "function") {
    return ctx.addPendingPermission(permEntry);
  }
  ctx.pendingPermissions.push(permEntry);
  return permEntry;
}

function removePendingPermission(ctx, permEntry, reason) {
  if (typeof ctx.removePendingPermission !== "function") {
    throw new TypeError("permission route requires ctx.removePendingPermission");
  }
  return ctx.removePendingPermission(permEntry, reason);
}

const ROUTE_DEPS = Object.freeze({
  addPendingPermission,
  removePendingPermission,
  applyTerminalSessionOptions,
  arePermissionBubblesEnabled,
  isCodexAutomationClaimShape,
  isHeadlessPermissionRequest,
  isInteractiveCodexSubagentPermission,
  mapOpencodeV2ShellResource,
  shouldBypassCCBubble,
  shouldBypassCCSubagentBubble,
  shouldBypassCodexBubble,
  shouldBypassCopilotBubble,
  shouldBypassDshBubble,
  shouldBypassFamilyBubble,
  shouldBypassHermesBubble,
  shouldBypassQwenCodeBubble,
  shouldClaimCodexPermissionForAutomation,
  shouldInterceptCodexPermission,
  shouldInterceptCodexPermissionAsync,
  shouldMuteCodexNativeNotificationSound,
});

function resolvePermissionHandler(agentId, data) {
  if (isOpencodeFamily(agentId)) {
    return data.hook_source === "opencode-plugin-v2"
      ? handleOpencodeV2Permission
      : handleOpencodeV1Permission;
  }
  if (agentId === "antigravity-cli") return handleAntigravityPermission;
  if (agentId === "codex") return handleCodexPermission;
  if (agentId === "qwen-code") return handleQwenCodePermission;
  if (agentId === "zcode") return handleZcodePermission;
  if (agentId === "copilot-cli") return handleCopilotCliPermission;
  if (agentId === "pi") return handlePiPermission;
  if (agentId === "deepseek-harness") return handleDeepSeekHarnessPermission;
  if (data.agent_id === "hermes") return handleHermesPermission;
  return null;
}

const NOOP_HOOK_EVENT_RECORDER = Object.freeze({
  accepted() {},
  droppedByDisabled() {},
  droppedByDnd() {},
  droppedInvalidAgent() {},
  droppedUnsupported() {},
});

function buildPermissionRouteContext({
  req,
  res,
  data,
  hookIdentity,
  hasPermissionEventDiscriminator,
  recordRequestHookEvent,
  options,
}) {
  const {
    ctx,
    remoteProfile = null,
    isWinHost = process.platform === "win32",
    windowsProcessChainRuntime = null,
    resolveWindowsProcessMetadata = null,
    recordWindowsProcessChainShadow = null,
  } = options;
  const { agentId } = hookIdentity;
  const requestHeaders = req && req.headers && typeof req.headers === "object" ? req.headers : {};
  const trustedProfileId =
    remoteProfile && typeof remoteProfile.profileId === "string"
      ? remoteProfile.profileId
      : "local";
  const trustedDisplayHost =
    remoteProfile && typeof remoteProfile.displayHost === "string"
      ? remoteProfile.displayHost
      : null;
  // A WSL hook reports Linux PIDs that can alias live processes on this
  // Windows host, so they are stripped exactly like Remote SSH metadata.
  const wslSourced = isWslSourced({ wslDistro: data.wsl_distro, host: data.host });
  const codexProfile = resolveExtraCodexHookProfile(ctx, data, {
    agentId,
    remoteProfile,
    wslSourced,
  });
  // Intentional exception to the WSL PID strip: per-session automation
  // eligibility only strips Remote SSH, never WSL, to preserve the pre-fix
  // user-visible automation. Its trust therefore ends on session timeout,
  // not process exit (known gap, tracked).
  const automationAgentPid = stripRemoteProcessMetadata(
    { agentPid: normalizePositiveInteger(data.agent_pid) },
    remoteProfile
  ).agentPid;
  const sessionAutomationIdentity = assessSessionAutomationIdentity({
    agentId,
    channel: "permission",
    event: data.hook_event_name || data.event || "PermissionRequest",
    // This must stay the original wire value. In particular, do not feed the
    // "default" fallbacks below back into the eligibility decision.
    rawSessionId: data.session_id,
    profileId: trustedProfileId,
    hookSource: data.hook_source,
    codexOriginator: data.codex_originator,
    codexSource: data.codex_source,
    agentPid: automationAgentPid,
  });
  const resolvePermissionSession = (value, fallback) =>
    codexProfile
      ? codexProfileIdentity(value, codexProfile, fallback)
      : resolveSessionIdentity(value, trustedProfileId, fallback);
  // The route owns this identity: callers cannot choose the profile, and the
  // raw id must survive canonical Map-key normalization on both local and
  // remote requests. The display host remains remote-only.
  const trustedSessionFields = (sessionIdentity) => ({
    profileId: sessionIdentity.profileId,
    rawSessionId: sessionIdentity.rawSessionId,
    ...(codexProfile
      ? { codexProfileId: codexProfile.id, codexProfileLabel: codexProfile.label }
      : {}),
    ...(trustedProfileId !== "local" && trustedDisplayHost ? { host: trustedDisplayHost } : {}),
  });

  return {
    ctx,
    res,
    data,
    agentId,
    hookIdentity,
    requestHeaders,
    hasPermissionEventDiscriminator,
    remoteProfile,
    trustedProfileId,
    trustedDisplayHost,
    wslSourced,
    codexProfile,
    isWinHost,
    windowsProcessChainRuntime,
    resolveWindowsProcessMetadata,
    recordWindowsProcessChainShadow,
    recordRequestHookEvent,
    sessionAutomationIdentity,
    resolvePermissionSession,
    trustedSessionFields,
    deps: ROUTE_DEPS,
  };
}

function handlePermissionPost(req, res, options) {
  const { ctx, createRequestHookRecorder } = options;
  ctx.permLog(`/permission hit | DND=${ctx.doNotDisturb} pending=${ctx.pendingPermissions.length}`);
  let body = "";
  let bodySize = 0;
  let tooLarge = false;
  req.on("data", (chunk) => {
    if (tooLarge) return;
    bodySize += chunk.length;
    if (bodySize > MAX_PERMISSION_BODY_BYTES) {
      tooLarge = true;
      return;
    }
    body += chunk;
  });
  req.on("end", async () => {
    if (tooLarge) {
      // Never forge a user deny on a transport-level rejection: the agent id
      // is not even parsed yet, and qwen/zcode hooks would pass a
      // hookSpecificOutput deny straight into the agent as a real decision.
      // Destroy the socket instead — CC/CodeBuddy fall back to their chat
      // prompt, qwen/zcode emit "{}" and their native permission flow runs.
      ctx.permLog("SKIPPED: permission payload too large -> connection closed, native fallback");
      try {
        res.destroy();
      } catch {}
      return;
    }

    let data;
    try {
      data = JSON.parse(body);
    } catch {
      res.writeHead(400);
      res.end("bad json");
      return;
    }

    if (!data || typeof data !== "object" || Array.isArray(data)) {
      res.writeHead(400);
      res.end("bad json");
      return;
    }

    const hasPermissionEventDiscriminator = Object.hasOwn(data, "permission_event");
    const hookIdentity = resolveHookAgentId(data, {
      customAgentIds: typeof ctx.getCustomAgentIds === "function" ? ctx.getCustomAgentIds() : [],
    });
    // Lifecycle cleanup is not a new PermissionRequest. Do not even construct a
    // request recorder for it, otherwise a no-op completion can appear in the
    // hook-event ring as user-facing permission activity.
    const recordRequestHookEvent = hasPermissionEventDiscriminator
      ? NOOP_HOOK_EVENT_RECORDER
      : createRequestHookRecorder(hookIdentity, data, "permission");
    if (hookIdentity.rejected) {
      recordRequestHookEvent.droppedInvalidAgent();
      sendPermissionNoDecision(res);
      return;
    }
    if (hookIdentity.source === "custom") {
      recordRequestHookEvent.droppedUnsupported();
      sendPermissionNoDecision(res);
      return;
    }
    const { agentId } = hookIdentity;
    if (hasPermissionEventDiscriminator && !isOpencodeFamily(agentId)) {
      res.writeHead(200, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
      res.end("ok");
      ctx.permLog(`permission lifecycle no-op: unsupported agent=${agentId || "unknown"}`);
      return;
    }

    try {
      const routeCtx = buildPermissionRouteContext({
        req,
        res,
        data,
        hookIdentity,
        hasPermissionEventDiscriminator,
        recordRequestHookEvent,
        options,
      });

      const handler = resolvePermissionHandler(agentId, data);
      if (handler) {
        await handler(routeCtx);
        return;
      }

      // The remaining branch is the shared Claude Code / CodeBuddy-style
      // blocking permission transport. Registry capabilities are the routing
      // authority: a known state-only agent must never inherit this path just
      // because it has a valid agent_id. Pi and Antigravity are intentionally
      // handled above because their stale-client compatibility responses are
      // agent-specific; every other non-approving agent gets a neutral 204.
      const registeredAgent = getAgent(agentId);
      if (
        !registeredAgent ||
        !registeredAgent.capabilities ||
        registeredAgent.capabilities.permissionApproval !== true
      ) {
        recordRequestHookEvent.droppedUnsupported();
        ctx.permLog(`${agentId} has no permission-approval capability -> no decision`);
        sendPermissionNoDecision(res);
        return;
      }

      await handleClaudeCodePermission(routeCtx);
    } catch (err) {
      ctx.permLog(`/permission handler error: ${err && err.message}`);
      // Response may already be sent (opencode branch 200-ACKs before
      // processing), so guard against a second writeHead.
      if (!res.headersSent) {
        res.writeHead(500);
        res.end("internal error");
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    }
  });
}

module.exports = {
  MAX_PERMISSION_BODY_BYTES,
  mapOpencodeV2ShellResource,
  shouldBypassCCBubble,
  shouldBypassCCSubagentBubble,
  shouldBypassCodexBubble,
  shouldBypassQwenCodeBubble,
  shouldBypassCopilotBubble,
  shouldBypassFamilyBubble,
  arePermissionBubblesEnabled,
  shouldInterceptCodexPermission,
  shouldInterceptCodexPermissionAsync,
  shouldMuteCodexNativeNotificationSound,
  shouldBypassDshBubble,
  shouldBypassHermesBubble,
  handlePermissionPost,
};

module.exports.__test = {
  isCodexAutomationClaimTool,
  isCodexAutomationClaimShape,
  shouldClaimCodexPermissionForAutomation,
};
