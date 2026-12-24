// src/permission/remote-bridge.js — Remote approval payloads, Slack announcements, and suggestion helpers

const { firstStringValue, formatReminderReason } = require("../bubble-format");
const { redactSecrets } = require("../secret-redact");
const { isOpencodeFamilyEntry } = require("../../agents/opencode-family");
const { isPassiveNotifyEntry } = require("../passive-notify-entry");
const {
  INTERACTION_INTENT,
  isValidInteraction,
  isDecisionInteraction,
} = require("../permission-automation-policy");

const FALLBACK_PATH_FIELDS = [
  "file_path",
  "path",
  "TargetFile",
  "AbsolutePath",
  "filePath",
  "FilePath",
  "DirectoryPath",
];
const FALLBACK_PATTERN_FIELDS = ["pattern", "Pattern"];
const FALLBACK_URL_FIELDS = ["url", "Url"];

function createRemoteBridge(state) {
  const {
    ctx,
    t,
    pendingPermissions,
    PASSTHROUGH_TOOLS,
    constants: { REMOTE_RICH_APPROVAL_AGENT_IDS },
    permLog,
  } = state;

  function basenameForDisplay(value) {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text) return "";
    const parts = text.split(/[\\/]+/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : text;
  }

  function compactRemoteApprovalText(value, maxLen = 200) {
    let text = typeof value === "string" ? value : String(value == null ? "" : value);
    text = text
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally strips control characters from remote approval display text
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    text = redactSecrets(text);
    if (text.length > maxLen) text = `${text.slice(0, Math.max(0, maxLen - 1))}…`;
    return text;
  }

  function remoteApprovalDecisionLabel(decision) {
    if (decision === "allow") return "批准一次";
    if (decision === "deny") return "拒绝";
    if (decision === "terminal") return "前往终端";
    if (decision === "no-decision") return "未返回审批结果";
    if (decision === "elicitation-submit") return "提交输入";
    return "";
  }

  function isRemoteRichApprovalSupported(permEntry) {
    const agentId = compactRemoteApprovalText(
      permEntry && permEntry.agentId ? permEntry.agentId : "claude-code",
      80
    );
    return REMOTE_RICH_APPROVAL_AGENT_IDS.has(agentId);
  }

  function isRemoteApprovalActionable(permEntry) {
    if (!permEntry || typeof permEntry !== "object") return false;
    const interaction = permEntry.interaction;
    if (
      isValidInteraction(interaction) &&
      interaction.intent === INTERACTION_INTENT.HUMAN_QUESTION &&
      interaction.capabilities.answerQuestions
    )
      return true;
    if (
      isPassiveNotifyEntry(permEntry) ||
      isOpencodeFamilyEntry(permEntry) ||
      permEntry.isAntigravity ||
      permEntry.isCopilotCli
    )
      return false;
    if (isDecisionInteraction(interaction)) return false;
    if (PASSTHROUGH_TOOLS.has(permEntry.toolName)) return false;
    if (state.automation.isPermissionEntryHeadless(permEntry)) return false;
    return true;
  }

  function isSlackPermissionAnnounceable(permEntry) {
    if (!permEntry || typeof permEntry !== "object") return false;
    if (!isValidInteraction(permEntry.interaction)) return false;
    if (isPassiveNotifyEntry(permEntry)) return false;
    if (PASSTHROUGH_TOOLS.has(permEntry.toolName)) return false;
    if (state.automation.isPermissionEntryHeadless(permEntry)) return false;

    const { intent, capabilities } = permEntry.interaction;
    if (intent === INTERACTION_INTENT.HUMAN_QUESTION) {
      return capabilities.answerQuestions === true;
    }
    if (isDecisionInteraction(permEntry.interaction)) return false;
    return capabilities.allowDeny === true;
  }

  function buildRemoteElicitationPayload(permEntry) {
    if (
      !permEntry ||
      !isValidInteraction(permEntry.interaction) ||
      permEntry.interaction.intent !== INTERACTION_INTENT.HUMAN_QUESTION ||
      !permEntry.interaction.capabilities.answerQuestions
    )
      return null;
    const input =
      permEntry.toolInput && typeof permEntry.toolInput === "object" ? permEntry.toolInput : {};
    const questions = Array.isArray(input.questions) ? input.questions : [];
    if (!questions.length) return null;
    const agentId =
      compactRemoteApprovalText(permEntry.agentId || "claude-code", 80) || "claude-code";
    const session = ctx.sessions.get(permEntry.sessionId);
    const sessionFolder = compactRemoteApprovalText(
      basenameForDisplay((session && session.cwd) || permEntry.cwd || ""),
      80
    );
    return {
      title: `${agentId} needs input`,
      detail: compactRemoteApprovalText(input.description || input.summary || "", 200),
      agentId,
      folder: sessionFolder,
      questions,
    };
  }

  function stripUrlQueryAndCredentials(value) {
    try {
      const parsed = new URL(value);
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      return null;
    }
  }

  function buildRemoteApprovalFallbackDetail(input, toolName) {
    const pathValue = firstStringValue(input, FALLBACK_PATH_FIELDS);
    if (pathValue) {
      const text = compactRemoteApprovalText(basenameForDisplay(pathValue), 200);
      if (text) return text;
    }
    if (toolName === "Glob") {
      const patternValue = firstStringValue(input, FALLBACK_PATTERN_FIELDS);
      if (patternValue) {
        const text = compactRemoteApprovalText(patternValue, 200);
        if (text) return text;
      }
    }
    const urlValue = firstStringValue(input, FALLBACK_URL_FIELDS);
    if (urlValue) {
      const originAndPath = stripUrlQueryAndCredentials(urlValue);
      if (originAndPath) {
        const text = compactRemoteApprovalText(originAndPath, 200);
        if (text) return text;
      }
    }
    return null;
  }

  function interpolate(template, token, value) {
    return template.replace(token, () => value);
  }

  function buildRemoteApprovalSummary(permEntry) {
    const input =
      permEntry && permEntry.toolInput && typeof permEntry.toolInput === "object"
        ? permEntry.toolInput
        : {};
    const candidates = [input.description, input.summary, input.reason];
    for (const candidate of candidates) {
      const text = compactRemoteApprovalText(candidate, 200);
      if (text) return text;
    }
    const fallbackDetail = buildRemoteApprovalFallbackDetail(
      input,
      permEntry && permEntry.toolName
    );
    if (fallbackDetail)
      return interpolate(t("approvalSummaryFallbackDetail"), "{detail}", fallbackDetail);
    return t("approvalSummaryUnavailable");
  }

  function buildRemoteSuggestionLabel(suggestion) {
    if (!suggestion || typeof suggestion !== "object") return "";
    if (suggestion.type === "setMode") {
      if (suggestion.mode === "acceptEdits") return t("approvalSuggestionAutoEdits");
      if (suggestion.mode === "plan") return t("approvalSuggestionPlanMode");
      const mode = compactRemoteApprovalText(suggestion.mode || "", 18);
      return mode ? interpolate(t("approvalSuggestionModePrefix"), "{mode}", mode) : "";
    }
    if (suggestion.type === "addRules") {
      const rules = Array.isArray(suggestion.rules) ? suggestion.rules : [suggestion];
      const first = rules.find((rule) => rule && typeof rule === "object") || {};
      const behavior = compactRemoteApprovalText(
        suggestion.behavior || first.behavior || "allow",
        12
      );
      const isDeny = behavior === "deny";
      const toolName = compactRemoteApprovalText(first.toolName || suggestion.toolName || "", 16);
      if (toolName) {
        return isDeny
          ? interpolate(t("approvalSuggestionAlwaysDenyTool"), "{tool}", toolName)
          : interpolate(t("approvalSuggestionAlwaysAllowTool"), "{tool}", toolName);
      }
      return isDeny ? t("approvalSuggestionAlwaysDeny") : t("approvalSuggestionAlwaysAllow");
    }
    return "";
  }

  function buildRemoteSuggestionButtons(permEntry) {
    if (!isRemoteRichApprovalSupported(permEntry)) return [];
    const suggestions = Array.isArray(permEntry.suggestions) ? permEntry.suggestions : [];
    const seen = new Set();
    const buttons = [];
    suggestions.forEach((suggestion, index) => {
      const label = compactRemoteApprovalText(buildRemoteSuggestionLabel(suggestion), 28);
      if (!label || seen.has(label)) return;
      seen.add(label);
      buttons.push({ index, label });
    });
    return buttons;
  }

  function buildRemoteApprovalPayload(permEntry) {
    const summary = buildRemoteApprovalSummary(permEntry);
    const agentId =
      compactRemoteApprovalText(permEntry.agentId || "claude-code", 80) || "claude-code";
    const toolName =
      compactRemoteApprovalText(permEntry.toolName || t("approvalUnknownTool"), 80) ||
      t("approvalUnknownTool");
    const session = ctx.sessions.get(permEntry.sessionId);
    const sessionFolder = compactRemoteApprovalText(
      basenameForDisplay((session && session.cwd) || permEntry.cwd || ""),
      80
    );
    const reminderTag = state.automation.permissionReminderHolds(permEntry)
      ? permEntry.permissionReminder.tag
      : null;
    const reminderLine = !reminderTag
      ? null
      : state.automation.reminderIsWhyThisIsPending(permEntry)
        ? interpolate(
            t("approvalDetailReminderValue"),
            "{reason}",
            formatReminderReason(reminderTag, ctx.lang)
          )
        : interpolate(
            t("approvalDetailIrreversibleValue"),
            "{reason}",
            formatReminderReason(reminderTag, ctx.lang)
          );
    const reviewIsReason = state.automation.reviewIsWhyThisIsPending(permEntry);
    const reviewNote =
      reviewIsReason &&
      permEntry.permissionReview &&
      typeof permEntry.permissionReview.note === "string"
        ? permEntry.permissionReview.note
        : null;
    const reviewLine = !reviewIsReason
      ? null
      : `${t("approvalDetailReviewValue")}${reviewNote ? ` — ${reviewNote}` : ""}`;
    const detail = [
      `${t("approvalDetailAgent")}: ${agentId}`,
      `${t("approvalDetailTool")}: ${toolName}`,
      sessionFolder ? `${t("approvalDetailFolder")}: ${sessionFolder}` : null,
      `${t("approvalDetailSummary")}: ${summary}`,
      reminderLine ? `${t("approvalDetailReminder")}: ${reminderLine}` : null,
      reviewLine ? `${t("approvalDetailReview")}: ${reviewLine}` : null,
    ]
      .filter(Boolean)
      .join("\n");
    const fields = [
      { label: t("approvalDetailAgent"), value: agentId },
      { label: t("approvalDetailTool"), value: toolName },
      sessionFolder ? { label: t("approvalDetailFolder"), value: sessionFolder } : null,
      { label: t("approvalDetailSummary"), value: summary },
      reminderLine ? { label: t("approvalDetailReminder"), value: reminderLine } : null,
      reviewLine ? { label: t("approvalDetailReview"), value: reviewLine } : null,
    ].filter(Boolean);
    const suggestionButtons = buildRemoteSuggestionButtons(permEntry);
    const payload = {
      title: interpolate(
        interpolate(t("approvalRequestsTitle"), "{agent}", agentId),
        "{tool}",
        toolName
      ),
      detail,
      fields,
    };
    if (agentId === "deepseek-harness") payload.canOfferTerminal = false;
    if (suggestionButtons.length > 0) payload.suggestions = suggestionButtons;
    return payload;
  }

  function announceSlackPermission(permEntry) {
    if (typeof ctx.notifySlackPermission !== "function") return;
    if (!permEntry || permEntry._slackPermissionAnnounced) return;
    if (!isSlackPermissionAnnounceable(permEntry)) return;
    if (ctx.doNotDisturb) return;
    if (pendingPermissions.indexOf(permEntry) === -1) return;
    permEntry._slackPermissionAnnounced = true;
    try {
      const agentId =
        compactRemoteApprovalText(permEntry.agentId || "claude-code", 80) || "claude-code";
      const toolName =
        compactRemoteApprovalText(permEntry.toolName || t("approvalUnknownTool"), 80) ||
        t("approvalUnknownTool");
      const session = ctx.sessions.get(permEntry.sessionId);
      const folder = compactRemoteApprovalText(
        basenameForDisplay((session && session.cwd) || permEntry.cwd || ""),
        80
      );
      const elicitation = buildRemoteElicitationPayload(permEntry);
      const actionTarget = permEntry.remoteOnly === true ? "remote" : "desktop";
      if (elicitation) {
        ctx.notifySlackPermission(
          {
            kind: "question",
            actionTarget,
            title: elicitation.title,
            detail: elicitation.detail,
            agentId: elicitation.agentId,
            folder: elicitation.folder,
            questions: elicitation.questions,
          },
          {
            isStillRelevant: () => pendingPermissions.includes(permEntry),
          }
        );
        return;
      }
      ctx.notifySlackPermission(
        {
          kind: "approval",
          actionTarget,
          title: interpolate(
            interpolate(t("approvalRequestsTitle"), "{agent}", agentId),
            "{tool}",
            toolName
          ),
          toolName,
          agentId,
          folder,
          summary: buildRemoteApprovalSummary(permEntry),
        },
        {
          isStillRelevant: () => pendingPermissions.includes(permEntry),
        }
      );
    } catch (err) {
      permLog(`slack permission announce failed: ${err && err.message ? err.message : err}`);
    }
  }

  function normalizeRemoteApprovalDecision(decision) {
    if (decision === "allow" || decision === "deny") return { action: decision };
    if (!decision || typeof decision !== "object") return null;
    const action =
      decision.action === "allow" || decision.decision === "allow"
        ? "allow"
        : decision.action === "deny" || decision.decision === "deny"
          ? "deny"
          : decision.action === "suggestion"
            ? "suggestion"
            : null;
    if (!action) return null;
    if (action !== "suggestion") return { action };
    const index = Number(decision.index);
    return Number.isInteger(index) && index >= 0 ? { action, index } : null;
  }

  function getTelegramApprovalClient() {
    if (typeof ctx.getTelegramApprovalClient === "function") {
      try {
        return ctx.getTelegramApprovalClient();
      } catch (err) {
        permLog(
          `telegram remote approval client lookup failed: ${compactRemoteApprovalText(err && err.message ? err.message : err, 200)}`
        );
        return null;
      }
    }
    return ctx.telegramApprovalClient || null;
  }

  function getRemoteApprovalClients() {
    const clients = [];
    const telegramClient = getTelegramApprovalClient();
    if (telegramClient) clients.push({ name: "telegram", client: telegramClient });
    if (typeof ctx.getRemoteApprovalClients === "function") {
      let extra = [];
      try {
        extra = ctx.getRemoteApprovalClients() || [];
      } catch (err) {
        permLog(
          `remote approval client lookup failed: ${compactRemoteApprovalText(err && err.message ? err.message : err, 200)}`
        );
      }
      for (const entry of Array.isArray(extra) ? extra : []) {
        if (!entry) continue;
        const name = typeof entry.name === "string" && entry.name ? entry.name : "remote";
        const client = entry.client || entry;
        if (client && client !== telegramClient) clients.push({ name, client });
      }
    }
    return clients.filter(({ client }) => {
      if (!client || typeof client.requestApproval !== "function") return false;
      return !(typeof client.isEnabled === "function" && !client.isEnabled());
    });
  }

  function notifyRemoteApprovalResolved(permEntry, outcome = {}, options = {}) {
    const requests = Array.isArray(permEntry && permEntry.remoteApprovalRequests)
      ? [...permEntry.remoteApprovalRequests]
      : [];
    let notified = 0;
    for (const request of requests) {
      if (!request || request.name === options.skipClientName) continue;
      const client = request.client;
      if (!client || typeof client.resolveApprovalExternally !== "function") continue;
      try {
        if (client.resolveApprovalExternally(request.signal, outcome)) notified += 1;
      } catch (err) {
        permLog(
          `${request.name || "remote"} remote approval update failed: ${compactRemoteApprovalText(err && err.message ? err.message : err, 200)}`
        );
      }
    }
    return notified;
  }

  function cancelRemoteApproval(permEntry, options = {}) {
    if (
      permEntry &&
      permEntry.sessionTrustCandidate &&
      typeof ctx.cancelSessionTrustCandidate === "function"
    ) {
      try {
        ctx.cancelSessionTrustCandidate(permEntry, {
          reason: options.reason || "permission-resolved",
        });
      } catch {}
    }
    if (options.outcome) {
      notifyRemoteApprovalResolved(permEntry, options.outcome, {
        skipClientName: options.skipClientName,
      });
    }
    const controllers = [];
    if (permEntry && Array.isArray(permEntry.remoteApprovalAbortControllers)) {
      controllers.push(...permEntry.remoteApprovalAbortControllers);
      permEntry.remoteApprovalAbortControllers = [];
    }
    const controller = permEntry && permEntry.remoteApprovalAbortController;
    if (controller) {
      controllers.push(controller);
      permEntry.remoteApprovalAbortController = null;
    }
    for (const item of controllers) {
      try {
        item.abort();
      } catch {}
    }
    if (permEntry) permEntry.remoteApprovalRequests = [];
  }

  function isRemoteApprovalDecision(decision) {
    return (
      decision === "allow" ||
      decision === "deny" ||
      decision === "terminal" ||
      (decision && typeof decision === "object" && decision.type === "elicitation-submit") ||
      (decision && typeof decision === "object" && decision.action === "session-trust") ||
      (typeof decision === "string" && /^suggestion:\d+$/.test(decision)) ||
      !!normalizeRemoteApprovalDecision(decision)
    );
  }

  function remoteDecisionSource(name) {
    if (name === "telegram") return "remote";
    if (name === "feishu") return "feishu";
    return "remote";
  }

  function applyPermissionSuggestion(perm, index, options = {}) {
    const suggestion = perm && Array.isArray(perm.suggestions) ? perm.suggestions[index] : null;
    if (!suggestion) return false;
    permLog(`suggestion raw: ${JSON.stringify(suggestion)}`);
    let resolved = false;
    if (suggestion.type === "addRules") {
      const rules = Array.isArray(suggestion.rules)
        ? suggestion.rules
        : [{ toolName: suggestion.toolName, ruleContent: suggestion.ruleContent }];
      perm.resolvedSuggestion = {
        type: "addRules",
        destination: suggestion.destination || "localSettings",
        behavior: suggestion.behavior || "allow",
        rules,
      };
      resolved = true;
    } else if (suggestion.type === "setMode") {
      perm.resolvedSuggestion = {
        type: "setMode",
        mode: suggestion.mode,
        destination: suggestion.destination || "localSettings",
      };
      resolved = true;
    }
    return resolved || !options.requireResolved;
  }

  function applyRemotePermissionSuggestion(permEntry, decision) {
    if (!isRemoteRichApprovalSupported(permEntry)) return "";
    const index = parseInt(String(decision).split(":")[1], 10);
    if (!Number.isInteger(index) || index < 0) return "";
    const suggestion =
      permEntry && Array.isArray(permEntry.suggestions) ? permEntry.suggestions[index] : null;
    if (!suggestion) return "";
    if (!applyPermissionSuggestion(permEntry, index, { requireResolved: true })) return "";
    return buildRemoteSuggestionLabel(suggestion);
  }

  function setRemoteResolutionOutcome(permEntry, outcome, sourceName) {
    permEntry.remoteApprovalResolution = outcome;
    permEntry.remoteApprovalSkipClientName = sourceName || "";
  }

  return {
    basenameForDisplay,
    compactRemoteApprovalText,
    remoteApprovalDecisionLabel,
    isRemoteRichApprovalSupported,
    isRemoteApprovalActionable,
    isSlackPermissionAnnounceable,
    buildRemoteElicitationPayload,
    stripUrlQueryAndCredentials,
    buildRemoteApprovalFallbackDetail,
    interpolate,
    buildRemoteApprovalSummary,
    buildRemoteSuggestionLabel,
    buildRemoteSuggestionButtons,
    buildRemoteApprovalPayload,
    announceSlackPermission,
    normalizeRemoteApprovalDecision,
    getTelegramApprovalClient,
    getRemoteApprovalClients,
    notifyRemoteApprovalResolved,
    cancelRemoteApproval,
    isRemoteApprovalDecision,
    remoteDecisionSource,
    applyRemotePermissionSuggestion,
    setRemoteResolutionOutcome,
    applyPermissionSuggestion,
  };
}

module.exports = {
  createRemoteBridge,
};
