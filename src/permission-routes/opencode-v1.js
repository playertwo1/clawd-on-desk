"use strict";

const { CLAWD_SERVER_HEADER, CLAWD_SERVER_ID } = require("../../hooks/server-config");
const {
  isValidOpencodeFamilyBridgeToken,
  normalizeOpencodeFamilyBridgeUrl,
} = require("../opencode-family-bridge-url");
const {
  normalizeExternalFamilyPermissionIdentity,
  opencodeFamilyBridgeTokensEqual,
} = require("../opencode-family-permission-identity");
const { classifyPermissionInteraction } = require("../permission-automation-policy");
const { preparePermissionReminder } = require("../permission-reminder");
const { isPermissionReviewEnabled } = require("../permission-review");
const { preparePermissionDetail, truncateDeep } = require("../server-permission-utils");
const { REVIEW_CANCELLED, settlePermissionReview } = require("./pipeline");
const { boundedPermissionLogValue, normalizeOpencodeFamilySessionId } = require("./shared");

const inFlightOpencodeFamilyReviews = new Set();

function registerInFlightOpencodeFamilyReview(identity) {
  const normalized = normalizeExternalFamilyPermissionIdentity(identity);
  if (!normalized) return null;
  const record = { identity: normalized, resolvedExternally: false };
  inFlightOpencodeFamilyReviews.add(record);
  return record;
}

function markInFlightOpencodeFamilyReviewResolvedExternally(identity) {
  const normalized = normalizeExternalFamilyPermissionIdentity(identity);
  if (!normalized) return 0;
  let marked = 0;
  for (const record of inFlightOpencodeFamilyReviews) {
    const candidate = record.identity;
    if (
      candidate.agentId !== normalized.agentId ||
      candidate.requestId !== normalized.requestId ||
      candidate.sessionId !== normalized.sessionId ||
      candidate.bridgeUrl !== normalized.bridgeUrl ||
      !opencodeFamilyBridgeTokensEqual(candidate.bridgeToken, normalized.bridgeToken)
    ) {
      continue;
    }
    record.resolvedExternally = true;
    marked++;
  }
  return marked;
}

function unregisterInFlightOpencodeFamilyReview(record) {
  if (record) inFlightOpencodeFamilyReviews.delete(record);
}

// ── opencode-family v1 branch (opencode + opencode-derived runtimes) ──
// The family plugin (hooks/opencode-family-plugin/) posts fire-and-forget.
// We always 200 ACK immediately; the user's decision routes through
// the plugin's reverse bridge (see permission.js
// replyOpencodeFamilyPermission). This means no res is retained on the
// permEntry, no res.on("close") abort handler, and hideBubbles
// degrades to "TUI only" (plugin doesn't wait on us).
//
// DND handling is branch-specific: the plugin cannot observe the
// HTTP response (fire-and-forget), so a generic HTTP deny would
// leave the TUI hanging until timeout. Instead we route DND
// through the same reverse bridge the plugin uses for replies.
async function handleOpencodeV1Permission(routeCtx) {
  const {
    ctx,
    res,
    data,
    agentId,
    hasPermissionEventDiscriminator,
    recordRequestHookEvent,
    sessionAutomationIdentity,
    resolvePermissionSession,
    trustedSessionFields,
    deps,
  } = routeCtx;
  const {
    addPendingPermission,
    arePermissionBubblesEnabled,
    isHeadlessPermissionRequest,
    removePendingPermission,
    shouldBypassFamilyBubble,
  } = deps;

  res.writeHead(200, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
  res.end("ok");

  if (hasPermissionEventDiscriminator) {
    if (data.permission_event !== "replied") {
      ctx.permLog(`${agentId} permission lifecycle no-op: unsupported event`);
      return;
    }

    const rawSessionId = normalizeOpencodeFamilySessionId(agentId, data.session_id);
    const requestId =
      typeof data.request_id === "string" && data.request_id ? data.request_id : null;
    const bridgeUrl = normalizeOpencodeFamilyBridgeUrl(data.lifecycle_bridge_url);
    const bridgeToken = isValidOpencodeFamilyBridgeToken(data.lifecycle_bridge_token)
      ? data.lifecycle_bridge_token
      : null;
    if (!rawSessionId || !requestId || !bridgeUrl || !bridgeToken) {
      const reason = !rawSessionId
        ? "missing session_id"
        : !requestId
          ? "missing request_id"
          : !bridgeUrl
            ? "invalid lifecycle_bridge_url"
            : "invalid lifecycle_bridge_token";
      ctx.permLog(`${agentId} permission lifecycle no-op: ${reason}`);
      return;
    }

    const sessionIdentity = resolvePermissionSession(rawSessionId, rawSessionId);
    const dismissed =
      typeof ctx.dismissOpencodeFamilyPermissionResolvedExternally === "function"
        ? ctx.dismissOpencodeFamilyPermissionResolvedExternally({
            agentId,
            requestId,
            sessionId: sessionIdentity.sessionId,
            bridgeUrl,
            bridgeToken,
          })
        : 0;
    const reviewMarked =
      dismissed === 0 &&
      markInFlightOpencodeFamilyReviewResolvedExternally({
        agentId,
        requestId,
        sessionId: sessionIdentity.sessionId,
        bridgeUrl,
        bridgeToken,
      }) > 0;
    ctx.permLog(
      `${agentId} permission lifecycle replied: request=${boundedPermissionLogValue(requestId)} matched=${dismissed}`
    );
    if (reviewMarked) {
      ctx.permLog(
        `${agentId} permission lifecycle replied during external review — request marked resolved; no stale bubble will be queued`
      );
    }
    return;
  }

  const toolName =
    typeof data.tool_name === "string" && data.tool_name ? data.tool_name : "unknown";
  const interaction = classifyPermissionInteraction({
    agentId,
    eventKind: "permission",
    toolName,
  });

  // Agent gate: same silent-drop semantics as DND — plugin is
  // fire-and-forget, so 200 ACK satisfies it; skipping the bridge
  // reply lets the host TUI fall back to its built-in prompt.
  if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled(agentId)) {
    recordRequestHookEvent.droppedByDisabled();
    ctx.permLog(`${agentId} disabled → silent drop, TUI fallback`);
    return;
  }

  const rawInput = data.tool_input && typeof data.tool_input === "object" ? data.tool_input : {};
  const toolInput = truncateDeep(rawInput);
  const permissionDetail = preparePermissionDetail(toolName, rawInput);
  const permissionReminder = preparePermissionReminder(toolName, rawInput);
  const sessionIdentity = resolvePermissionSession(data.session_id, "default");
  const sessionId = sessionIdentity.sessionId;
  const requestId = typeof data.request_id === "string" ? data.request_id : null;
  const bridgeUrl = normalizeOpencodeFamilyBridgeUrl(data.bridge_url);
  const bridgeToken = isValidOpencodeFamilyBridgeToken(data.bridge_token) ? data.bridge_token : "";
  const alwaysCandidates = Array.isArray(data.always) ? data.always : [];
  const patterns = Array.isArray(data.patterns) ? data.patterns : [];

  ctx.permLog(
    `${agentId} perm: tool=${toolName} session=${sessionId} req=${requestId} bridge=${bridgeUrl} always=${alwaysCandidates.length}`
  );

  // bridge_url/bridge_token are required — this is the reverse
  // channel Clawd uses to send the decision back to the plugin,
  // which then calls the host's in-process Hono route. Without it
  // we have no way to resolve the pending permission.
  if (!requestId || !bridgeUrl || !bridgeToken) {
    const missing = !requestId
      ? "request_id"
      : !bridgeUrl
        ? "valid bridge_url"
        : "valid bridge_token";
    recordRequestHookEvent.accepted();
    ctx.permLog(`SKIPPED ${agentId} perm: missing ${missing}`);
    return;
  }

  // DND: drop silently — do NOT reply via bridge. The host TUI
  // will fall back to its built-in permission prompt so the user
  // can confirm in the terminal themselves. Spike 2026-04-06
  // confirmed this works: TUI shows Allow/Reject without hanging.
  if (ctx.doNotDisturb) {
    recordRequestHookEvent.droppedByDnd();
    ctx.permLog(`${agentId} DND → silent drop, TUI fallback — request=${requestId}`);
    return;
  }

  if (isHeadlessPermissionRequest(ctx, sessionId, data, agentId)) {
    recordRequestHookEvent.accepted();
    ctx.permLog(
      `${agentId} headless session=${sessionId} → silent drop, TUI fallback — request=${requestId}`
    );
    return;
  }

  // No HTTP connection to hold open — only degradation is to
  // not render a bubble and let the TUI prompt handle it.
  const familySubGateBypass = shouldBypassFamilyBubble(ctx, agentId);
  if (!arePermissionBubblesEnabled(ctx) || familySubGateBypass) {
    recordRequestHookEvent.accepted();
    ctx.permLog(
      `${agentId} bubble hidden: tool=${toolName} — TUI fallback (permissionBubblesEnabled=${arePermissionBubblesEnabled(ctx)} subGateBypass=${familySubGateBypass})`
    );
    return;
  }

  // Optional external review (#995), settled before the entry can reach
  // the automatic-allow path in showPermissionBubble(). Conditionally
  // awaited: with the feature off this branch stays synchronous, which
  // the opencode-family ACK/enqueue contract depends on.
  //
  // `null` response on purpose: this branch already answered 200, so the
  // response's `close` says nothing about the request -- the request
  // lives in the plugin's bridge until the reverse reply, and its fate
  // is resolved through the entry's own lifecycle.
  const reviewEnabled = isPermissionReviewEnabled(ctx);
  const reviewRegistration = reviewEnabled
    ? registerInFlightOpencodeFamilyReview({
        agentId,
        requestId,
        sessionId,
        bridgeUrl,
        bridgeToken,
      })
    : null;
  let permissionReview = null;
  let resolvedExternally = false;
  try {
    permissionReview = reviewEnabled
      ? await settlePermissionReview(ctx, null, {
          agentId,
          recordRequestHookEvent,
          sessionId,
          sessionAutomationIdentity,
          interaction,
          toolName,
          toolInput: rawInput,
          cwd: typeof data.cwd === "string" ? data.cwd : "",
          permissionReminder: permissionReminder.permissionReminder,
          authorizationChanged: () =>
            !arePermissionBubblesEnabled(ctx) || shouldBypassFamilyBubble(ctx, agentId)
              ? "family-bubbles-disabled"
              : null,
        })
      : null;
  } finally {
    resolvedExternally = !!(reviewRegistration && reviewRegistration.resolvedExternally === true);
    unregisterInFlightOpencodeFamilyReview(reviewRegistration);
  }
  if (permissionReview === REVIEW_CANCELLED) {
    return;
  }
  if (resolvedExternally) {
    recordRequestHookEvent.accepted();
    ctx.permLog(
      `${agentId} permission review ended after native resolve — skipping stale bubble request=${boundedPermissionLogValue(requestId)}`
    );
    return;
  }

  const permEntry = {
    res: null,
    abortHandler: null,
    suggestions: [],
    sessionId,
    ...trustedSessionFields(sessionIdentity),
    bubble: null,
    hideTimer: null,
    toolName,
    toolInput,
    ...permissionDetail,
    ...permissionReminder,
    permissionReview,
    resolvedSuggestion: null,
    createdAt: Date.now(),
    interaction,
    sessionAutomationIdentity,
    // Public identity field — generic consumers (focus, logging, remote
    // approval, disable-agent sweep) key off it; never replace it with a
    // family-specific field (plan §3.5).
    agentId,
    // Neutral family bridge fields — one vocabulary for every member.
    familyRequestId: requestId,
    familyBridgeUrl: bridgeUrl,
    familyBridgeToken: bridgeToken,
    familyAlwaysCandidates: alwaysCandidates,
    familyPatterns: patterns,
  };
  addPendingPermission(ctx, permEntry);
  // Play notification animation on the pet body so the bubble doesn't
  // appear "silently". Mirrors the Codex path (main.js showCodexNotifyBubble)
  // and the Elicitation branch. state.js:581 has a special
  // PermissionRequest branch that setStates notification without
  // mutating session state — so working/thinking is preserved for resolve.
  ctx.updateSession(sessionId, "notification", "PermissionRequest", {
    agentId,
    sessionAutomationIdentity,
    ...trustedSessionFields(sessionIdentity),
  });
  ctx.permLog(`${agentId} showing bubble: tool=${toolName} session=${sessionId}`);
  recordRequestHookEvent.accepted();
  try {
    ctx.showPermissionBubble(permEntry);
  } catch (bubbleErr) {
    // If bubble creation fails (BrowserWindow error, bad html,
    // window-positioning crash, etc), we have already 200-ACKed
    // the plugin and it is waiting for a bridge reply. Without
    // this rescue the permEntry would linger in pendingPermissions
    // until the host TUI hits its own timeout (minutes).
    // Pop the ghost entry and send an immediate reject so the
    // TUI unblocks and the user can re-answer in the terminal.
    ctx.permLog(`${agentId} bubble failed: ${bubbleErr && bubbleErr.message} — reject via bridge`);
    removePendingPermission(ctx, permEntry, `${agentId}-bubble-failed`);
    ctx.replyOpencodeFamilyPermission({
      agentId,
      bridgeUrl,
      bridgeToken,
      requestId,
      reply: "reject",
      toolName,
    });
  }
}

module.exports = { handleOpencodeV1Permission };
