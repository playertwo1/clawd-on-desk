"use strict";

const { isCodexDesktopOriginator } = require("../../hooks/codex-originator");
const {
  CLAWD_HOOK_PID_HEADER,
  CLAWD_LEGACY_PROCESS_CACHE_HEADER,
  CLAWD_PROCESS_INSTANCE_HEADER,
} = require("../../hooks/server-config");
const { normalizeCodexTurnId } = require("../codex-turn-id");
const { classifyPermissionInteraction } = require("../permission-automation-policy");
const { preparePermissionReminder } = require("../permission-reminder");
const {
  buildToolInputFingerprint,
  normalizeCodexPermissionToolInput,
  normalizeHookToolUseId,
  preparePermissionDetail,
} = require("../server-permission-utils");
const {
  assessWindowsProcessChainRequest,
  buildShadowComparison,
  processMetadataForState,
} = require("../server-windows-process-metadata");
const { sanitizeShadowRecord } = require("../windows-process-chain-shadow-log");
const { runBlockingPermissionPipeline } = require("./pipeline");
const {
  buildCodexPermissionSessionOptions,
  buildTerminalIdentityFields,
  normalizeString,
  sendPermissionNoDecision,
} = require("./shared");

// ── Codex official PermissionRequest branch ──
// The hook is blocking, but fallback must be no-decision rather than
// Deny: Codex will then continue to its native approval prompt.
function handleCodexPermission(routeCtx) {
  const {
    ctx,
    res,
    data,
    agentId,
    requestHeaders,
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
    deps,
  } = routeCtx;
  const {
    applyTerminalSessionOptions,
    arePermissionBubblesEnabled,
    isCodexAutomationClaimShape,
    isHeadlessPermissionRequest,
    isInteractiveCodexSubagentPermission,
    shouldBypassCodexBubble,
    shouldClaimCodexPermissionForAutomation,
    shouldInterceptCodexPermission,
    shouldInterceptCodexPermissionAsync,
    shouldMuteCodexNativeNotificationSound,
  } = deps;

  const toolName =
    typeof data.tool_name === "string" && data.tool_name ? data.tool_name : "Unknown";
  const interaction = classifyPermissionInteraction({
    agentId: "codex",
    eventKind: "permission",
    toolName,
  });
  const rawInput = data.tool_input && typeof data.tool_input === "object" ? data.tool_input : {};
  const description =
    typeof data.tool_input_description === "string" && data.tool_input_description
      ? data.tool_input_description
      : typeof rawInput.description === "string"
        ? rawInput.description
        : "";
  const toolInput = normalizeCodexPermissionToolInput(rawInput, description);
  const permissionDetail = preparePermissionDetail(toolName, rawInput, { description });
  const permissionReminder = preparePermissionReminder(toolName, rawInput);
  const sessionIdentity = resolvePermissionSession(data.session_id, "codex:default");
  const sessionId = sessionIdentity.sessionId;

  // Local Codex archive lifecycle (#655): an archived task's approval is
  // handed back to Codex's native flow BEFORE any bubble, state or
  // automation is created. Always no-decision, never allow/deny, and only
  // for the exact local codex/profile boundary (remote SSH and WSL are
  // excluded even on a raw-id collision).
  if (
    typeof ctx.shouldSuppressCodexArchive === "function" &&
    ctx.shouldSuppressCodexArchive(sessionIdentity.rawSessionId, {
      agentId: "codex",
      profileId: trustedProfileId,
      ...(codexProfile ? { codexProfileId: codexProfile.id } : {}),
      host: trustedDisplayHost || normalizeString(data.host),
      wslDistro: normalizeString(data.wsl_distro),
    })
  ) {
    recordRequestHookEvent.droppedUnsupported();
    ctx.permLog(
      `codex archived session=${sessionId} -> no decision, native prompt fallback (tool=${toolName})`
    );
    sendPermissionNoDecision(res);
    return;
  }

  const toolUseId = normalizeHookToolUseId(data.tool_use_id ?? data.toolUseId ?? data.toolUseID);
  const toolInputFingerprint =
    typeof data.tool_input_fingerprint === "string" && data.tool_input_fingerprint
      ? data.tool_input_fingerprint
      : buildToolInputFingerprint(rawInput);
  const legacyCodexSessionOptions = {
    ...buildCodexPermissionSessionOptions(
      data,
      remoteProfile,
      wslSourced,
      applyTerminalSessionOptions
    ),
    sessionAutomationIdentity,
    ...trustedSessionFields(sessionIdentity),
  };
  const isCodexSubagent = isInteractiveCodexSubagentPermission(agentId, data);
  let codexSessionOptions = legacyCodexSessionOptions;
  let codexProcessMetadataResolved = false;

  const resolveCodexSessionProcessMetadata = () => {
    if (codexProcessMetadataResolved) return codexSessionOptions;
    codexProcessMetadataResolved = true;
    const existingSession =
      ctx.sessions && typeof ctx.sessions.get === "function" ? ctx.sessions.get(sessionId) : null;
    const effectiveHost =
      legacyCodexSessionOptions.host || (existingSession && existingSession.host) || null;
    const effectiveWslDistro =
      normalizeString(data.wsl_distro) || (existingSession && existingSession.wslDistro) || null;
    const effectivePlatform =
      legacyCodexSessionOptions.platform || (existingSession && existingSession.platform) || null;
    const assessment = assessWindowsProcessChainRequest({
      agentId: "codex",
      runtime: windowsProcessChainRuntime,
      isWinHost,
      remoteProfile,
      effectiveHost,
      effectiveWslDistro,
      effectivePlatform,
      // All headless paths returned before this resolver is invoked.
      effectiveHeadless: false,
      hookPidHeader: requestHeaders[CLAWD_HOOK_PID_HEADER.toLowerCase()],
      instanceGeneration: requestHeaders[CLAWD_PROCESS_INSTANCE_HEADER.toLowerCase()],
    });
    if (!assessment.eligible || typeof resolveWindowsProcessMetadata !== "function") {
      return codexSessionOptions;
    }

    let result;
    try {
      result = resolveWindowsProcessMetadata({
        agentId: "codex",
        hookPid: assessment.hookPid,
        preferAgentPid: isCodexDesktopOriginator(legacyCodexSessionOptions.codexOriginator),
      });
    } catch {
      result = {
        status: "unavailable",
        reason: "resolver-threw",
        sourcePid: null,
        agentPid: null,
        pidChain: null,
        editor: null,
      };
    }

    if (assessment.mode === "shadow") {
      const candidateMetadata = processMetadataForState(result);
      const legacyMetadata = {
        sourcePid: legacyCodexSessionOptions.sourcePid || null,
        agentPid: legacyCodexSessionOptions.agentPid || null,
        pidChain: legacyCodexSessionOptions.pidChain || null,
        editor: legacyCodexSessionOptions.editor || null,
      };
      const record = {
        channel: "permission",
        agentId: "codex",
        event: "PermissionRequest",
        status: (result && result.status) || "unavailable",
        reason: (result && result.reason) || "resolver-unavailable",
        comparisonClass: (result && result.comparisonClass) || null,
        agentSeenBeforeFailure: result && result.agentSeenBeforeFailure === true,
        failureStage: (result && result.failureStage) || null,
        errorKind: (result && result.errorKind) || null,
        depth: (result && result.depth) || 0,
        durationMs: (result && result.durationMs) || 0,
        cacheSource: requestHeaders[CLAWD_LEGACY_PROCESS_CACHE_HEADER.toLowerCase()] || null,
        rawEditor: (result && result.rawEditor) || null,
        effectiveEditor: candidateMetadata.editor,
        legacyMetadata,
        candidateMetadata,
        comparison: buildShadowComparison(legacyMetadata, result),
      };
      if (typeof recordWindowsProcessChainShadow === "function") {
        try {
          recordWindowsProcessChainShadow(record);
        } catch {}
      } else if (typeof ctx.debugLog === "function") {
        const safeShadowRecord = sanitizeShadowRecord(record);
        if (safeShadowRecord) ctx.debugLog(`win-chain-shadow ${JSON.stringify(safeShadowRecord)}`);
      }
      return codexSessionOptions;
    }

    if (assessment.mode === "b1a-authoritative") {
      const metadata = processMetadataForState(result);
      codexSessionOptions = {
        ...legacyCodexSessionOptions,
        sourcePid: metadata.sourcePid,
        agentPid: metadata.agentPid,
        pidChain: metadata.pidChain,
        editor: metadata.editor,
        replaceProcessMetadata: true,
      };
    }
    return codexSessionOptions;
  };

  const queueCodexRemoteFallbackNotice = () => {
    if (typeof ctx.queueCodexRemoteFallbackForEntry !== "function") return false;
    return ctx.queueCodexRemoteFallbackForEntry({
      agentId: "codex",
      sessionId,
      rawSessionId: sessionIdentity.rawSessionId,
      profileId: trustedProfileId,
      codexRemoteDisplayHost: trustedDisplayHost,
      toolName,
      toolInput,
      turnId: normalizeCodexTurnId(data.turn_id),
      toolUseId,
      toolInputFingerprint,
    });
  };

  const sendCodexNativePermissionFallback = (reason) => {
    codexSessionOptions = resolveCodexSessionProcessMetadata();
    const nativeSessionOptions = { ...codexSessionOptions };
    if (shouldMuteCodexNativeNotificationSound(ctx)) {
      nativeSessionOptions.muteNotificationSound = true;
    }
    nativeSessionOptions.transientPermissionEvent = true;
    ctx.updateSession(sessionId, "notification", "PermissionRequest", nativeSessionOptions);
    ctx.permLog(`codex ${reason} -> no decision, native prompt fallback (tool=${toolName})`);
    queueCodexRemoteFallbackNotice();
    recordRequestHookEvent.accepted();
    sendPermissionNoDecision(res);
  };

  let codexAutomationClaim = false;
  let preReviewInterceptMemo = null;
  let reviewInvoked = false;

  const readCodexPermissionMode = () =>
    typeof ctx.getCodexPermissionMode === "function" ? ctx.getCodexPermissionMode() : null;
  const checkCodexInterception = () => {
    const interceptFn =
      typeof shouldInterceptCodexPermissionAsync === "function"
        ? shouldInterceptCodexPermissionAsync
        : shouldInterceptCodexPermission;
    return interceptFn(ctx, data, codexProfile);
  };

  return runBlockingPermissionPipeline(routeCtx, {
    runPreReviewGates() {
      if (ctx.doNotDisturb) {
        recordRequestHookEvent.droppedByDnd();
        ctx.permLog(`codex DND -> no decision, native prompt fallback (tool=${toolName})`);
        sendPermissionNoDecision(res);
        return false;
      }

      if (isHeadlessPermissionRequest(ctx, sessionId, data, agentId)) {
        recordRequestHookEvent.accepted();
        ctx.permLog(
          `codex headless session=${sessionId} -> no decision, native prompt fallback (tool=${toolName})`
        );
        sendPermissionNoDecision(res);
        return false;
      }

      if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled("codex")) {
        recordRequestHookEvent.droppedByDisabled();
        ctx.permLog(`codex disabled -> no decision, native prompt fallback (tool=${toolName})`);
        sendPermissionNoDecision(res);
        return false;
      }

      const codexBubbleBypass = shouldBypassCodexBubble(ctx);
      const codexClaimShape = isCodexAutomationClaimShape(ctx, data);
      const modeBeforeCheck = readCodexPermissionMode();
      const finalizePreReviewGates = (shouldIntercept) => {
        if (modeBeforeCheck !== null && readCodexPermissionMode() === modeBeforeCheck) {
          preReviewInterceptMemo = { mode: modeBeforeCheck, intercept: !!shouldIntercept };
        }
        if (!shouldIntercept && (!codexClaimShape || codexBubbleBypass)) {
          sendCodexNativePermissionFallback("native permission mode");
          return false;
        }
        if (codexBubbleBypass) {
          recordRequestHookEvent.accepted();
          const reason = !arePermissionBubblesEnabled(ctx)
            ? "permission bubbles disabled"
            : "codex bubbles disabled";
          ctx.permLog(`${reason} -> no decision, native prompt fallback (tool=${toolName})`);
          sendPermissionNoDecision(res);
          return false;
        }
        return true;
      };
      const interceptResult = checkCodexInterception();
      if (interceptResult && typeof interceptResult.then === "function") {
        return interceptResult.then(finalizePreReviewGates);
      }
      return finalizePreReviewGates(interceptResult);
    },

    // Optional external review (#995). A held request must not be claimed
    // for a bubble-less automatic allow: wouldAutoAllowPermission() sees
    // the frozen stamp and answers false, so Codex keeps its native prompt.
    getReviewOptions() {
      reviewInvoked = true;
      return {
        agentId: "codex",
        sessionId,
        sessionAutomationIdentity,
        interaction,
        toolName,
        toolInput: rawInput,
        cwd:
          legacyCodexSessionOptions.cwd ||
          (ctx.sessions && typeof ctx.sessions.get === "function"
            ? (ctx.sessions.get(sessionId) || {}).cwd
            : "") ||
          (typeof data.cwd === "string" ? data.cwd : "") ||
          "",
        permissionReminder: permissionReminder.permissionReminder,
        // Codex's fallback is its own native prompt: hand it back the
        // same way the pre-review DND/disabled gates do.
        onCancelled: (cancelReason) => {
          if (res.headersSent || res.destroyed) return;
          // A client that already went away will not read the reminder; a
          // normal cancellation still goes back to Codex and deserves it.
          // DND/disabled are filtered by the manager's live gate.
          if (cancelReason !== "client-disconnected") queueCodexRemoteFallbackNotice();
          sendPermissionNoDecision(res);
        },
      };
    },

    afterReview(permissionReview) {
      codexAutomationClaim = shouldClaimCodexPermissionForAutomation(ctx, data, {
        agentId: "codex",
        isCodex: true,
        codexAutoManual: true,
        toolName,
        toolInput,
        ...permissionReminder,
        permissionReview,
        interaction,
        sessionId,
        ...trustedSessionFields(sessionIdentity),
        sessionAutomationIdentity,
        codexInteractiveSubagent: isCodexSubagent,
        headless: data.headless === true,
      });
      const finalizeAfterReview = (shouldIntercept) => {
        if (!codexAutomationClaim && !shouldIntercept) {
          sendCodexNativePermissionFallback("native permission mode");
          return false;
        }

        if (shouldBypassCodexBubble(ctx)) {
          recordRequestHookEvent.accepted();
          const reason = !arePermissionBubblesEnabled(ctx)
            ? "permission bubbles disabled"
            : "codex bubbles disabled";
          ctx.permLog(`${reason} -> no decision, native prompt fallback (tool=${toolName})`);
          sendPermissionNoDecision(res);
          return false;
        }

        codexSessionOptions = resolveCodexSessionProcessMetadata();
        return true;
      };

      if (codexAutomationClaim) {
        ctx.permLog(
          `codex auto mode: global automation claims delegated request (tool=${toolName})`
        );
        return finalizeAfterReview(true);
      }

      if (
        !reviewInvoked &&
        preReviewInterceptMemo !== null &&
        readCodexPermissionMode() === preReviewInterceptMemo.mode
      ) {
        return finalizeAfterReview(preReviewInterceptMemo.intercept);
      }

      const interceptResult = checkCodexInterception();
      if (interceptResult && typeof interceptResult.then === "function") {
        return interceptResult.then(finalizeAfterReview);
      }
      return finalizeAfterReview(interceptResult);
    },

    prepareEntry(permissionReview) {
      return {
        permEntry: {
          res,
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
          toolUseId,
          toolInputFingerprint,
          resolvedSuggestion: null,
          createdAt: Date.now(),
          interaction,
          sessionAutomationIdentity,
          agentId: "codex",
          isCodex: true,
          codexAutoManual:
            typeof ctx.getCodexPermissionMode === "function" &&
            ctx.getCodexPermissionMode() === "auto",
          codexInteractiveSubagent: isCodexSubagent,
          codexAutomationClaim,
          codexTurnId: normalizeCodexTurnId(data.turn_id),
          codexRemoteDisplayHost: trustedDisplayHost,
          headless: data.headless === true,
          codexSessionRole: codexSessionOptions.codexSessionRole || null,
          codexAgentNickname: codexSessionOptions.codexAgentNickname || null,
          codexAgentRole: codexSessionOptions.codexAgentRole || null,
          codexParentThreadId: codexSessionOptions.codexParentThreadId || null,
          subagentId: isCodexSubagent ? sessionId : null,
          subagentType: isCodexSubagent
            ? codexSessionOptions.codexAgentNickname ||
              codexSessionOptions.codexAgentRole ||
              "Agent"
            : null,
          ...buildTerminalIdentityFields(codexSessionOptions),
          host: codexSessionOptions.host || null,
          platform: codexSessionOptions.platform || null,
          model: codexSessionOptions.model || null,
          codexOriginator: codexSessionOptions.codexOriginator || null,
          codexSource: codexSessionOptions.codexSource || null,
          ...(typeof codexSessionOptions.codexClientEphemeral === "boolean"
            ? { codexClientEphemeral: codexSessionOptions.codexClientEphemeral }
            : {}),
        },
        sessionId,
        sessionUpdateOptions: codexSessionOptions,
        abortLogMessage: "abortHandler fired (codex)",
        beforeShowLogMessage: () =>
          `codex showing bubble: tool=${toolName} session=${sessionId} stack=${ctx.pendingPermissions.length}`,
        bubbleLogPrefix: "codex",
        bubbleRollbackReason: "codex-bubble-failed",
        onBubbleFailed: () => {
          queueCodexRemoteFallbackNotice();
          sendPermissionNoDecision(res);
        },
      };
    },
  });
}

module.exports = { handleCodexPermission };
