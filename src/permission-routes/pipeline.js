"use strict";

const { INTERACTION_INTENT, isDecisionInteraction } = require("../permission-automation-policy");
const { isPermissionReviewEnabled, preparePermissionReview } = require("../permission-review");
const { CLIENT_DISCONNECTED_OPTIONS } = require("./shared");

const REVIEW_CANCELLED = Symbol("permission-review-cancelled");

// Turning off the desktop permission bubble (arePermissionBubblesEnabled ===
// false) means "don't show a window on this computer" — it must not also
// silence Telegram remote approval, since that's a separate channel the user
// may still be relying on. Builds a permEntry with no bubble (bubble stays
// null forever) and hands it straight to Telegram. Returns true if Telegram
// picked it up — caller must leave the HTTP connection open; it's answered
// later via the normal resolvePermissionEntry path. Returns false if there's
// nowhere to send it (Telegram not configured/enabled), in which case the
// caller keeps the pre-existing destroy-connection/native-chat-fallback
// behavior.
function tryRemoteOnlyApproval(ctx, fields, { addPendingPermission, removePendingPermission }) {
  const { res } = fields;
  const permEntry = {
    ...fields,
    bubble: null,
    hideTimer: null,
    resolvedSuggestion: null,
    createdAt: Date.now(),
    // Never gets a desktop bubble (that's the whole point of this path) —
    // lets the bubble-stack layout skip it instead of reserving an empty slot.
    remoteOnly: true,
  };
  const abortHandler = () => {
    if (res.writableFinished) return;
    ctx.permLog("abortHandler fired (remote-only, bubbles disabled)");
    // no-decision, not deny: the agent went away (timeout/exit) — nobody
    // denied anything. The socket is already closed so no response is sent
    // either way; this only keeps the remote-card status line honest
    // ("no decision" instead of "denied") when the card is cancelled.
    ctx.resolvePermissionEntry(
      permEntry,
      "no-decision",
      "Client disconnected",
      CLIENT_DISCONNECTED_OPTIONS
    );
  };
  permEntry.abortHandler = abortHandler;
  res.on("close", abortHandler);
  addPendingPermission(ctx, permEntry);

  if (typeof ctx.maybeAutoResolveSessionPermission === "function") {
    try {
      if (ctx.maybeAutoResolveSessionPermission(permEntry, { sessionOnly: true })) {
        return { handled: true, resolution: "session-automation" };
      }
    } catch (err) {
      ctx.permLog(
        `session automation check failed (remote-only): ${err && err.message ? err.message : err}`
      );
    }
  }

  let started = false;
  if (typeof ctx.maybeStartRemoteApproval === "function") {
    try {
      started = !!ctx.maybeStartRemoteApproval(permEntry);
    } catch (err) {
      ctx.permLog(
        `telegram remote approval start failed (remote-only): ${err && err.message ? err.message : err}`
      );
      started = false;
    }
  }

  if (!started) {
    removePendingPermission(ctx, permEntry, "remote-only-approval-unavailable");
    res.removeListener("close", abortHandler);
    return { handled: false, resolution: "unhandled" };
  }

  // Only after a remote client actually took the request: a card is on its
  // way, so the pet's PermissionRequest notification animation has something
  // to announce. Playing it before the `started` check meant a no-op flash
  // when Telegram wasn't available and the caller fell back to res.destroy().
  try {
    ctx.updateSession(fields.sessionId, "notification", "PermissionRequest", {
      agentId: fields.agentId,
      profileId: fields.profileId,
      rawSessionId: fields.rawSessionId,
      ...(fields.host ? { host: fields.host } : {}),
      sessionAutomationIdentity: fields.sessionAutomationIdentity,
    });
  } catch (err) {
    // The remote client has already accepted the request, so an uncaught
    // session-update error would leave a pending entry and a stale remote card
    // while the outer route emits 500. Resolve through the normal no-decision
    // path so the remote channel is cancelled and the agent regains control.
    ctx.permLog(`remote-only session update failed: ${err && err.message ? err.message : err}`);
    try {
      ctx.resolvePermissionEntry(
        permEntry,
        "no-decision",
        "Remote-only permission session update failed"
      );
    } catch (resolveErr) {
      ctx.permLog(
        `remote-only rollback failed: ${resolveErr && resolveErr.message ? resolveErr.message : resolveErr}`
      );
      removePendingPermission(ctx, permEntry, "remote-only-session-update-failed");
      res.removeListener("close", abortHandler);
      try {
        res.destroy();
      } catch {}
    }
    return { handled: true, resolution: "session-update-failed" };
  }
  if (typeof ctx.syncPermissionShortcuts === "function") {
    try {
      ctx.syncPermissionShortcuts();
    } catch {}
  }
  ctx.permLog(
    `permission bubbles disabled, routed to Telegram-only approval: tool=${fields.toolName} session=${fields.sessionId}`
  );
  return { handled: true, resolution: "remote" };
}

// Request-scoped external review (#995).
//
// The review is awaited before the permEntry exists, so the usual
// `res.on("close", abortHandler)` registration in every branch is too late: a
// client that disconnects while the gate runs would leave a ghost card and a
// child process occupying a concurrency slot. This scopes the review to the
// request:
//
//   - `close` on the response aborts the child immediately;
//   - after the await, DND / agent-disabled and the caller's branch-specific
//     gates are re-checked, because the result was authorized for the state at
//     accept time, not for the state now;
//   - a cancelled review never becomes a verdict. The caller's onCancelled
//     fallback runs and no entry is created.
//
// `res` may be null (opencode v1): that branch has already answered 200 and
// the response's `close` says nothing about the request, which lives in the
// plugin's bridge until the reverse reply.
// The global bubble toggle is intentionally not a generic cancellation: some
// branches keep Telegram/Feishu remote-only approval alive when the desktop
// window is disabled. Those branches pass their own narrower re-check below.
function reviewAuthorizationChanged(ctx, agentId, branchAuthorizationChanged) {
  try {
    if (ctx.doNotDisturb) return "dnd";
    if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled(agentId)) {
      return "agent-disabled";
    }
  } catch (_err) {
    return "authorization-unreadable";
  }
  if (typeof branchAuthorizationChanged === "function") {
    try {
      const changed = branchAuthorizationChanged();
      if (changed) return typeof changed === "string" ? changed : "branch-authorization-changed";
    } catch (_err) {
      return "authorization-unreadable";
    }
  }
  return null;
}

async function settlePermissionReview(ctx, res, options = {}) {
  const { onCancelled, authorizationChanged, recordRequestHookEvent, ...reviewOptions } = options;
  const controller = new AbortController();
  const abortForClose = () => {
    if (!controller.signal.aborted) controller.abort("client-disconnected");
  };
  const watched = !!res && typeof res.once === "function";
  if (watched) res.once("close", abortForClose);
  let result;
  try {
    result = await preparePermissionReview({
      ctx,
      ...reviewOptions,
      signal: controller.signal,
    });
  } catch (err) {
    // preparePermissionReview resolves by contract; this is a defensive net so
    // a surprise cannot leave the request unanswered.
    result = { permissionReview: null, cancelled: true, reason: "review-error" };
    if (typeof ctx.permLog === "function") {
      ctx.permLog(
        `external review: unexpected failure (${err && err.message ? err.message : err}) tool=${options.toolName || "(missing)"} session=${options.sessionId}`
      );
    }
  } finally {
    if (watched) res.removeListener("close", abortForClose);
  }

  let reason =
    result.cancelled === true
      ? result.reason || "cancelled"
      : controller.signal.aborted
        ? "client-disconnected"
        : null;
  if (!reason && res && res.destroyed === true) reason = "client-disconnected";
  const changed = reason
    ? null
    : reviewAuthorizationChanged(ctx, options.agentId, authorizationChanged);
  if (changed) reason = changed;

  if (!reason) return result.permissionReview;
  if (typeof ctx.permLog === "function") {
    ctx.permLog(
      `external review: request no longer actionable (${reason}) — discarding result tool=${options.toolName || "(missing)"} session=${options.sessionId} agent=${options.agentId || "unknown"}`
    );
  }
  if (recordRequestHookEvent && typeof recordRequestHookEvent === "object") {
    const recordCancellation =
      reason === "dnd"
        ? recordRequestHookEvent.droppedByDnd
        : reason === "agent-disabled"
          ? recordRequestHookEvent.droppedByDisabled
          : recordRequestHookEvent.accepted;
    if (typeof recordCancellation === "function") recordCancellation();
  }
  if (typeof onCancelled === "function") onCancelled(reason);
  return REVIEW_CANCELLED;
}

function startRemoteApproval(ctx, permEntry) {
  if (
    permEntry &&
    isDecisionInteraction(permEntry.interaction) &&
    permEntry.interaction.intent === INTERACTION_INTENT.PLAN_REVIEW
  ) {
    return;
  }
  if (typeof ctx.maybeStartRemoteApproval !== "function") return;
  try {
    ctx.maybeStartRemoteApproval(permEntry);
  } catch (err) {
    ctx.permLog(`telegram remote approval start failed: ${err && err.message ? err.message : err}`);
  }
}

function rollbackBlockingPermission(ctx, res, permEntry, reason, removePendingPermission) {
  removePendingPermission(ctx, permEntry, reason);
  if (permEntry.abortHandler) {
    res.removeListener("close", permEntry.abortHandler);
  }
  if (permEntry.autoCloseTimer) {
    try {
      clearTimeout(permEntry.autoCloseTimer);
    } catch {}
    permEntry.autoCloseTimer = null;
  }
  if (permEntry.hideTimer) {
    try {
      clearTimeout(permEntry.hideTimer);
    } catch {}
    permEntry.hideTimer = null;
  }
  if (
    permEntry.bubble &&
    (typeof permEntry.bubble.isDestroyed !== "function" || !permEntry.bubble.isDestroyed())
  ) {
    try {
      permEntry.bubble.destroy();
    } catch {}
  }
  permEntry.bubble = null;
}

// Shared lifecycle pipeline for blocking HTTP permission handlers:
// 1. Pre-review gates (agent-specific order & checks)
// 2. Optional external review (`settlePermissionReview`) with live re-checks
// 3. Post-review checks / optional remote-only approval (`tryRemoteOnlyApproval`)
// 4. Entry construction, `res.on("close")` abort handling, `addPendingPermission`,
//    and `ctx.updateSession` in the handler's exact ordering
// 5. `ctx.showPermissionBubble` with unified rollback on failure
// 6. Optional `startRemoteApproval`
//
// Keeps synchronous execution in one tick when external review is disabled.
async function runBlockingPermissionPipeline(routeCtx, config) {
  const { ctx, res, recordRequestHookEvent, deps } = routeCtx;
  const { addPendingPermission, removePendingPermission } = deps;

  if (typeof config.runPreReviewGates === "function") {
    let preResult = config.runPreReviewGates();
    if (preResult && typeof preResult.then === "function") {
      preResult = await preResult;
    }
    if (preResult === false) return;
  }

  let permissionReview = null;
  const shouldRunReview =
    typeof config.shouldRunReview === "function"
      ? config.shouldRunReview()
      : config.skipReview !== true;
  if (shouldRunReview && isPermissionReviewEnabled(ctx)) {
    const reviewOpts =
      typeof config.getReviewOptions === "function"
        ? config.getReviewOptions()
        : config.reviewOptions;
    permissionReview = await settlePermissionReview(ctx, res, {
      recordRequestHookEvent,
      ...reviewOpts,
    });
    if (permissionReview === REVIEW_CANCELLED) return;
  }

  if (typeof config.afterReview === "function") {
    let postResult = config.afterReview(permissionReview);
    if (postResult && typeof postResult.then === "function") {
      postResult = await postResult;
    }
    if (postResult === false) return;
  }

  if (typeof config.tryRemoteOnly === "function") {
    const remoteOnlySpec = config.tryRemoteOnly(permissionReview);
    if (remoteOnlySpec) {
      if (remoteOnlySpec.handled) return;
      if (remoteOnlySpec.fields) {
        const remoteOnlyResult = tryRemoteOnlyApproval(ctx, remoteOnlySpec.fields, {
          addPendingPermission,
          removePendingPermission,
        });
        if (remoteOnlyResult.handled) return;
      }
      if (typeof remoteOnlySpec.onUnhandled === "function") {
        remoteOnlySpec.onUnhandled();
      }
      return;
    }
  }

  const stage =
    typeof config.prepareEntry === "function"
      ? config.prepareEntry(permissionReview)
      : config.entryStage;
  if (!stage) return;

  const {
    permEntry,
    sessionId,
    sessionUpdateEvent = "PermissionRequest",
    sessionUpdateOptions,
    sessionUpdateOrder = "after-enqueue",
    sessionUpdateRollbackReason,
    onSessionUpdateFailed,
    abortLogMessage = "abortHandler fired",
    abortUseClientDisconnectedOptions = true,
    beforeShowLogMessage,
    beforeSessionUpdateLogMessage,
    bubbleLogPrefix,
    bubbleFailedLogMessage,
    bubbleRollbackReason = "bubble-failed",
    onBubbleFailed,
    shouldStartRemoteApproval = true,
  } = stage;

  const abortHandler = () => {
    if (res.writableFinished) return;
    ctx.permLog(abortLogMessage);
    if (abortUseClientDisconnectedOptions) {
      ctx.resolvePermissionEntry(
        permEntry,
        "no-decision",
        "Client disconnected",
        CLIENT_DISCONNECTED_OPTIONS
      );
    } else {
      ctx.resolvePermissionEntry(permEntry, "no-decision", "Client disconnected");
    }
  };
  permEntry.abortHandler = abortHandler;

  if (sessionUpdateOrder === "before-enqueue") {
    if (beforeSessionUpdateLogMessage) ctx.permLog(beforeSessionUpdateLogMessage);
    ctx.updateSession(sessionId, "notification", sessionUpdateEvent, sessionUpdateOptions);
    res.on("close", abortHandler);
    addPendingPermission(ctx, permEntry);
  } else if (sessionUpdateOrder === "before-enqueue-transactional") {
    res.on("close", abortHandler);
    try {
      ctx.updateSession(sessionId, "notification", sessionUpdateEvent, sessionUpdateOptions);
    } catch (sessionErr) {
      if (typeof onSessionUpdateFailed === "function") {
        onSessionUpdateFailed(sessionErr, () => {
          rollbackBlockingPermission(
            ctx,
            res,
            permEntry,
            sessionUpdateRollbackReason || "update-session-failed",
            removePendingPermission
          );
        });
      } else {
        rollbackBlockingPermission(
          ctx,
          res,
          permEntry,
          sessionUpdateRollbackReason || "update-session-failed",
          removePendingPermission
        );
      }
      return;
    }
    addPendingPermission(ctx, permEntry);
  } else {
    res.on("close", abortHandler);
    addPendingPermission(ctx, permEntry);
    ctx.updateSession(sessionId, "notification", sessionUpdateEvent, sessionUpdateOptions);
  }

  if (typeof beforeShowLogMessage === "function") {
    ctx.permLog(beforeShowLogMessage());
  } else if (beforeShowLogMessage) {
    ctx.permLog(beforeShowLogMessage);
  }
  recordRequestHookEvent.accepted();

  try {
    ctx.showPermissionBubble(permEntry);
  } catch (bubbleErr) {
    const errMsg = bubbleErr && bubbleErr.message;
    if (typeof bubbleFailedLogMessage === "function") {
      ctx.permLog(bubbleFailedLogMessage(errMsg));
    } else if (bubbleFailedLogMessage) {
      ctx.permLog(bubbleFailedLogMessage);
    } else if (bubbleLogPrefix) {
      ctx.permLog(`${bubbleLogPrefix} bubble failed: ${errMsg} -> no decision`);
    }
    rollbackBlockingPermission(ctx, res, permEntry, bubbleRollbackReason, removePendingPermission);
    if (typeof onBubbleFailed === "function") {
      onBubbleFailed(bubbleErr);
    }
    return;
  }

  const startRemote =
    typeof shouldStartRemoteApproval === "function"
      ? shouldStartRemoteApproval(permEntry)
      : shouldStartRemoteApproval !== false;
  if (startRemote) {
    startRemoteApproval(ctx, permEntry);
  }
}

module.exports = {
  REVIEW_CANCELLED,
  settlePermissionReview,
  runBlockingPermissionPipeline,
};
