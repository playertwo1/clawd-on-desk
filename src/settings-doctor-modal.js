"use strict";

(function initSettingsDoctorModal(root) {
  const state = {
    lastResult: null,
    initialRunStarted: false,
    runningPromise: null,
    indicator: null,
    dot: null,
    label: null,
    status: null,
    modalOpen: false,
    connectionTest: null,
    connectionTesting: false,
    connectionRemainingSeconds: 0,
    connectionTimer: null,
    repairingKey: null,
    repairFeedback: {},
    lastRepairFeedback: null,
    pendingConfirmAction: null,
    fixActionByKey: new Map(),
    actionNotice: null,
    actionNoticeTimer: null,
    checkExpansionOverrides: new Map(),
    techExpansionOverrides: new Map(),
    disclosureControllers: [],
    checksLoading: false,
    connectionRunId: 0,
    repairRunId: 0,
    modalSessionId: 0,
    modalEntering: false,
    modalEnteringTimer: null,
    modalEl: null,
    backdropEl: null,
    modalShell: null,
    lastFixTriggerKey: null,
  };

  const AGENT_WARNING_STATUSES = new Set([
    "not-connected",
    "broken-path",
    "config-corrupt",
    "needs-review",
    "legacy-path",
    "duplicate-entry",
    "source-script-missing",
  ]);
  const AGENT_INFO_STATUSES = new Set([
    "disabled",
    "manual-managed",
    "manual-only",
    "not-managed",
    "not-installed",
  ]);
  const AGENT_STATUS_I18N_MAP = {
    ok: "doctorAgentStatusOk",
    "not-connected": "doctorAgentStatusNotConnected",
    "broken-path": "doctorAgentStatusBrokenPath",
    "config-corrupt": "doctorAgentStatusConfigCorrupt",
    "needs-review": "doctorAgentStatusNeedsReview",
    "legacy-path": "doctorAgentStatusLegacyPath",
    "duplicate-entry": "doctorAgentStatusDuplicateEntry",
    disabled: "doctorAgentStatusDisabled",
    "manual-managed": "doctorAgentStatusManualManaged",
    "manual-only": "doctorAgentStatusManualOnly",
    "not-managed": "doctorAgentStatusNotManaged",
    "not-installed": "doctorAgentStatusNotInstalled",
    "source-script-missing": "doctorAgentStatusSourceScriptMissing",
  };
  const AGENT_SUMMARY_I18N_MAP = {
    "not-connected": "doctorAgentSummaryNotConnected",
    "broken-path": "doctorAgentSummaryBrokenPath",
    "config-corrupt": "doctorAgentSummaryConfigCorrupt",
    "needs-review": "doctorAgentSummaryNeedsReview",
    "legacy-path": "doctorAgentSummaryLegacyPath",
    "duplicate-entry": "doctorAgentSummaryDuplicateEntry",
    "source-script-missing": "doctorAgentSummarySourceScriptMissing",
  };
  const AGENT_ATTENTION_NAME_LIMIT = 3;

  function t(core, key) {
    return core.helpers.t(key);
  }

  function escHtml(core, value) {
    return core.helpers.escapeHtml(value == null ? "" : value);
  }

  function showToast(core, message, options) {
    if (state.modalOpen) {
      showActionNotice(core, message, options);
      return;
    }
    if (core && core.ops && typeof core.ops.showToast === "function") {
      core.ops.showToast(message, options);
    }
  }

  function clearActionNoticeTimer() {
    if (state.actionNoticeTimer && typeof clearTimeout === "function") {
      clearTimeout(state.actionNoticeTimer);
    }
    state.actionNoticeTimer = null;
  }

  function clearModalEnteringTimer() {
    if (state.modalEnteringTimer && typeof clearTimeout === "function") {
      clearTimeout(state.modalEnteringTimer);
    }
    state.modalEnteringTimer = null;
  }

  function startModalEntering() {
    state.modalEntering = true;
    clearModalEnteringTimer();
    if (typeof setTimeout === "function") {
      state.modalEnteringTimer = setTimeout(() => {
        state.modalEntering = false;
        state.modalEnteringTimer = null;
      }, 220);
    }
  }

  function showActionNotice(core, message, options) {
    state.actionNotice = {
      message: String(message || ""),
      error: !!(options && options.error),
      warning: !!(options && options.warning),
    };
    clearActionNoticeTimer();
    if (state.modalOpen) refreshModal(core, { noticeOnly: true });
    if (typeof setTimeout === "function") {
      state.actionNoticeTimer = setTimeout(() => {
        state.actionNotice = null;
        state.actionNoticeTimer = null;
        if (state.modalOpen) refreshModal(core, { noticeOnly: true });
      }, 3200);
    }
  }

  function overallClass(result) {
    const status = result && result.overall && result.overall.status;
    if (!result) return "unknown";
    if (status === "critical") return "critical";
    if (status === "warning") return "warning";
    return "pass";
  }

  function overallText(core, result) {
    const status = result && result.overall && result.overall.status;
    if (!result) return t(core, "doctorStatusUnknown");
    if (status === "critical") return t(core, "doctorStatusCritical");
    if (status === "warning") return t(core, "doctorStatusWarning");
    return t(core, "doctorStatusPass");
  }

  function updateIndicator(core, result) {
    if (!state.indicator) return;
    const cls = overallClass(result);
    state.indicator.classList.remove("unknown", "pass", "warning", "critical");
    state.indicator.classList.add(cls);
    if (state.status) state.status.textContent = overallText(core, result);
  }

  function checkLabel(core, check) {
    const map = {
      "prefs-readability": "doctorCheckPrefsReadability",
      "local-server": "doctorCheckLocalServer",
      "agent-integrations": "doctorCheckAgentIntegrations",
      "permission-bubble-policy": "doctorCheckPermissionBubbles",
      "feishu-approval": "doctorCheckFeishuApproval",
      "theme-health": "doctorCheckTheme",
      "remote-ssh-ingress": "doctorCheckRemoteSshIngress",
      "remote-ssh-isolation": "doctorCheckRemoteSshIsolation",
    };
    return t(core, map[check.id] || "doctorCheckUnknown");
  }

  function checkStatusLabel(core, check) {
    if (!check) return t(core, "doctorStatusUnknown");
    if (check.level === "critical" || check.status === "critical")
      return t(core, "doctorStatusCritical");
    if (check.level === "warning" || check.status === "warning" || check.status === "fail")
      return t(core, "doctorStatusWarning");
    if (check.level === "info") return t(core, "doctorStatusInfo");
    return t(core, "doctorStatusPass");
  }

  function connectionStatusClass(test) {
    if (state.connectionTesting) return "warning";
    if (!test) return "unknown";
    if (
      test.level === "warning" ||
      test.status === "http-dropped" ||
      test.status === "http-blocked" ||
      test.status === "hooks-need-review" ||
      test.status === "no-activity" ||
      test.status === "error"
    ) {
      return "warning";
    }
    return "pass";
  }

  function connectionStatusLabel(core, test) {
    if (state.connectionTesting) {
      return t(core, "doctorConnectionTesting").replace(
        "{seconds}",
        String(state.connectionRemainingSeconds)
      );
    }
    if (!test) return t(core, "doctorConnectionIdle");
    const map = {
      "http-verified": "doctorConnectionHttpVerified",
      "http-dropped": "doctorConnectionHttpDropped",
      "http-blocked": "doctorConnectionHttpBlocked",
      "hooks-need-review": "doctorConnectionHooksNeedReview",
      "no-activity": "doctorConnectionNoActivity",
      error: "doctorConnectionError",
    };
    return t(core, map[test.status] || "doctorConnectionError");
  }

  function connectionDetailText(core, test) {
    // Replace raw main-process details with locale-aware guidance for states
    // that need a concrete user action.
    if (test && test.status === "hooks-need-review")
      return t(core, "doctorConnectionHooksNeedReviewHint");
    if (test && test.status === "no-activity") return t(core, "doctorConnectionNoActivityHint");
    return (test && test.detail) || t(core, "doctorConnectionInstruction");
  }

  function resolveLocalizedText(core, key, params, fallback) {
    if (typeof key === "string" && key) {
      const template = t(core, key);
      if (typeof template === "string" && template && template !== key) {
        if (!params || typeof params !== "object") return template;
        return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name) =>
          Object.hasOwn(params, name) && params[name] != null ? String(params[name]) : match
        );
      }
    }
    return fallback == null ? "" : String(fallback);
  }

  function agentStatusLabel(core, status) {
    if (!status) return "";
    const key = AGENT_STATUS_I18N_MAP[status];
    if (key) {
      const translated = resolveLocalizedText(core, key, null, "");
      if (translated) return translated;
    }
    return String(status);
  }

  function agentStatusClass(detail) {
    if (!detail || typeof detail !== "object") return "info";
    if (detail.status === "ok") return "pass";
    if (detail.level === "critical") return "critical";
    if (detail.level === "warning" || AGENT_WARNING_STATUSES.has(detail.status)) return "warning";
    return "info";
  }

  function pushIfValue(lines, label, value) {
    if (value === null || value === undefined || value === "") return;
    lines.push(`${label}: ${value}`);
  }

  function formatKiroScan(scan) {
    if (!scan || typeof scan !== "object") return null;
    const parts = [];
    if (Array.isArray(scan.fullyValidFiles) && scan.fullyValidFiles.length) {
      parts.push(`valid=${scan.fullyValidFiles.join(", ")}`);
    }
    if (Array.isArray(scan.brokenFiles) && scan.brokenFiles.length) {
      parts.push(`broken=${scan.brokenFiles.join(", ")}`);
    }
    if (Array.isArray(scan.corruptFiles) && scan.corruptFiles.length) {
      parts.push(`corrupt=${scan.corruptFiles.join(", ")}`);
    }
    if (Array.isArray(scan.noMarkerFiles) && scan.noMarkerFiles.length) {
      parts.push(`no-marker=${scan.noMarkerFiles.length}`);
    }
    return parts.length ? parts.join("; ") : null;
  }

  function agentDetailText(core, detail) {
    if (!detail || typeof detail !== "object") return "";
    const parts = [];
    let primary = "";
    if (detail.detailKey) {
      primary = resolveLocalizedText(core, detail.detailKey, detail.detailParams, "");
    }
    if (!primary && detail.codexHookTrust && detail.codexHookTrust.value === "needs-review") {
      primary = resolveLocalizedText(core, "doctorAgentDetailCodexHooksNeedReview", null, "");
    }
    if (!primary && detail.status && AGENT_SUMMARY_I18N_MAP[detail.status]) {
      primary = resolveLocalizedText(core, AGENT_SUMMARY_I18N_MAP[detail.status], null, "");
    }
    if (
      !primary &&
      detail.detail &&
      detail.status !== "ok" &&
      !AGENT_INFO_STATUSES.has(detail.status)
    ) {
      primary = String(detail.detail);
    }
    if (primary) parts.push(primary);

    if (detail.permissionBubbleDetailKey) {
      const note = resolveLocalizedText(
        core,
        detail.permissionBubbleDetailKey,
        detail.permissionBubbleDetailParams,
        detail.permissionBubbleDetail || ""
      );
      if (note) parts.push(note);
    } else if (detail.permissionBubbleDetail === "permission bubbles disabled for this agent") {
      const note = resolveLocalizedText(
        core,
        "doctorAgentPermissionBubblesDisabled",
        null,
        detail.permissionBubbleDetail
      );
      if (note) parts.push(note);
    } else if (detail.permissionBubbleDetail) {
      parts.push(String(detail.permissionBubbleDetail));
    }

    return parts.filter(Boolean).join(" ");
  }

  function agentHintText(core, detail) {
    if (!detail || typeof detail !== "object") return "";
    if (detail.hintKey || detail.textHint) {
      return resolveLocalizedText(core, detail.hintKey, detail.hintParams, detail.textHint || "");
    }
    if (detail.codexHookTrust && detail.codexHookTrust.value === "needs-review") {
      return resolveLocalizedText(core, "doctorAgentHintCodexHooksReview", null, "");
    }
    return "";
  }

  function agentTechnicalDetailsText(detail, renderedSummary) {
    if (!detail || typeof detail !== "object") return "";
    const debugLines = [];
    if (detail.supplementary && typeof detail.supplementary === "object") {
      const key = detail.supplementary.key || "supplementary";
      const value = detail.supplementary.value || "unknown";
      const suffix = detail.supplementary.detail ? ` (${detail.supplementary.detail})` : "";
      debugLines.push(`${key}=${value}${suffix}`);
    }
    if (detail.codexHookTrust && typeof detail.codexHookTrust === "object") {
      const key = detail.codexHookTrust.key || "codex_hook_trust";
      const value = detail.codexHookTrust.value || "unknown";
      const suffix = detail.codexHookTrust.detail ? ` (${detail.codexHookTrust.detail})` : "";
      debugLines.push(`${key}=${value}${suffix}`);
    }
    pushIfValue(debugLines, "kiro", formatKiroScan(detail.kiroScan));
    pushIfValue(debugLines, "hook issue", detail.hookCommandIssue);
    // Agent-neutral labels: mimocode shares these fields (R9 F3).
    pushIfValue(debugLines, "plugin issue", detail.opencodeEntryIssue);
    pushIfValue(debugLines, "plugin entry", detail.opencodeEntry);

    const lines = [];
    const rawDetail = typeof detail.detail === "string" ? detail.detail.trim() : "";
    const isCleanRow = detail.status === "ok" || AGENT_INFO_STATUSES.has(detail.status);
    if (rawDetail && rawDetail !== renderedSummary && (debugLines.length > 0 || !isCleanRow)) {
      lines.push(rawDetail);
    }
    lines.push(...debugLines);
    return lines.filter(Boolean).join("; ");
  }

  function renderRecoveryBanner(core, hint, tone) {
    if (!hint) return "";
    const title = resolveLocalizedText(core, "doctorHowToFix", null, "How to fix");
    const cls = tone ? `doctor-recovery-banner ${tone}` : "doctor-recovery-banner";
    return (
      `<div class="${cls}">` +
      `<div class="doctor-recovery-banner-title">${escHtml(core, title)}</div>` +
      `<div class="doctor-recovery-banner-body">${escHtml(core, hint)}</div>` +
      `</div>`
    );
  }

  function renderTechnicalDetails(core, techId, text) {
    if (!text) return "";
    const expanded = state.techExpansionOverrides.get(techId) === true;
    const panelId = `doctor-tech-panel-${String(techId).replace(/[^a-zA-Z0-9_-]/g, "-")}`;
    const label = resolveLocalizedText(core, "doctorTechnicalDetails", null, "Technical details");
    return (
      `<div class="doctor-tech-disclosure settings-disclosure${expanded ? " expanded" : " collapsed"}">` +
      `<button type="button" class="doctor-tech-toggle settings-disclosure-trigger" data-action="toggle-tech" data-tech-id="${escHtml(core, techId)}" aria-expanded="${expanded ? "true" : "false"}" aria-controls="${escHtml(core, panelId)}">` +
      `<span class="doctor-tech-arrow" aria-hidden="true">▶</span>` +
      `<span>${escHtml(core, label)}</span>` +
      `</button>` +
      `<div class="doctor-tech-body settings-disclosure-body" id="${escHtml(core, panelId)}" aria-hidden="${expanded ? "false" : "true"}"${expanded ? "" : " inert"}>` +
      `<div class="doctor-tech-body-inner settings-disclosure-body-inner">` +
      `<div class="doctor-tech-content">${escHtml(core, text)}</div>` +
      `</div>` +
      `</div>` +
      `</div>`
    );
  }

  function fixActionKey(action) {
    if (!action || typeof action !== "object") return "";
    const forceCodex = action.forceCodexHooksFeature ? "force-codex-hooks" : "";
    return `${action.type || "unknown"}:${action.agentId || ""}:${forceCodex}`;
  }

  function rememberFixAction(action) {
    const key = fixActionKey(action);
    if (key) state.fixActionByKey.set(key, action);
    return key;
  }

  function renderFixButton(core, action) {
    if (!action || typeof action !== "object" || !action.type) return "";
    const key = rememberFixAction(action);
    const busy = state.repairingKey === key;
    const disabled = state.repairingKey ? " disabled" : "";
    const restart = action.type === "restart-clawd";
    const label = busy
      ? restart
        ? t(core, "doctorRestarting")
        : t(core, "doctorFixing")
      : restart
        ? t(core, "doctorRestartButton")
        : t(core, "doctorFix");
    const cls = restart ? "doctor-fix-button doctor-restart-button" : "doctor-fix-button";
    return `<button type="button" class="${cls}" data-action="fix" data-fix-key="${escHtml(core, key)}"${disabled}>${escHtml(core, label)}</button>`;
  }

  function requiresFixConfirmation(action) {
    if (!action || typeof action !== "object") return false;
    if (action.type === "restart-clawd") return true;
    return !!(
      action.type === "agent-integration" &&
      action.agentId === "codex" &&
      action.forceCodexHooksFeature === true
    );
  }

  function renderRepairFeedback(core, action) {
    const key = fixActionKey(action);
    const feedback = key && state.repairFeedback ? state.repairFeedback[key] : null;
    if (!feedback || !feedback.message) return "";
    const cls = feedback.status === "ok" ? "ok" : "error";
    return `<div class="doctor-repair-feedback ${cls}">${escHtml(core, feedback.message)}</div>`;
  }

  function renderFixConfirm(core) {
    const action = state.pendingConfirmAction;
    if (!requiresFixConfirmation(action)) return "";
    const restart = action.type === "restart-clawd";
    const titleKey = restart ? "doctorRestartConfirmTitle" : "doctorFixConfirmCodexTitle";
    const detailKey = restart ? "doctorRestartConfirmDetail" : "doctorFixConfirmCodexDetail";
    const actionKey = restart ? "doctorRestartConfirmAction" : "doctorFixConfirmCodexAction";
    return (
      `<div class="doctor-fix-confirm">` +
      `<div>` +
      `<div class="doctor-fix-confirm-title">${escHtml(core, t(core, titleKey))}</div>` +
      `<div class="doctor-fix-confirm-detail">${escHtml(core, t(core, detailKey))}</div>` +
      `</div>` +
      `<div class="doctor-fix-confirm-actions">` +
      `<button type="button" class="soft-btn" data-action="cancel-fix-confirm">${escHtml(core, t(core, "doctorFixConfirmCancel"))}</button>` +
      `<button type="button" class="soft-btn doctor-fix-confirm-danger" data-action="confirm-fix">${escHtml(core, t(core, actionKey))}</button>` +
      `</div>` +
      `</div>`
    );
  }

  function renderRepairSummary(core) {
    const feedback = state.lastRepairFeedback;
    if (!feedback || !feedback.message) return "";
    const cls = feedback.status === "ok" ? "ok" : "error";
    return `<div class="doctor-repair-summary ${cls}">${escHtml(core, feedback.message)}</div>`;
  }

  function checkNeedsAttention(check) {
    if (!check || typeof check !== "object") return false;
    if (check.level === "critical" || check.level === "warning") return true;
    if (check.status === "critical" || check.status === "warning" || check.status === "fail")
      return true;
    const directKey = fixActionKey(check.fixAction);
    if (directKey && (state.repairingKey === directKey || state.repairFeedback[directKey]))
      return true;
    if (check.fixAction) return true;
    if (!Array.isArray(check.details)) return false;
    return check.details.some((detail) => {
      if (!detail || typeof detail !== "object") return false;
      const key = fixActionKey(detail.fixAction);
      if (key && (state.repairingKey === key || state.repairFeedback[key])) return true;
      return !!detail.fixAction;
    });
  }

  function agentDetailNeedsAttention(detail) {
    if (!detail || typeof detail !== "object") return false;
    if (detail.level === "critical" || detail.level === "warning") return true;
    if (detail.fixAction) return true;
    return AGENT_WARNING_STATUSES.has(detail.status);
  }

  function formatCount(core, key, count) {
    const formatter = t(core, key);
    if (typeof formatter === "function") return formatter(count);
    return String(formatter).replace("{count}", String(count));
  }

  function formatCheckedDateTime(value) {
    if (!value) return "";
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return "";
    try {
      return new Intl.DateTimeFormat(undefined, {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      }).format(date);
    } catch {
      const year = String(date.getFullYear());
      const month = String(date.getMonth() + 1).padStart(2, "0");
      const day = String(date.getDate()).padStart(2, "0");
      const hour = String(date.getHours()).padStart(2, "0");
      const minute = String(date.getMinutes()).padStart(2, "0");
      return `${year}-${month}-${day} ${hour}:${minute}`;
    }
  }

  function renderLastChecked(core, result) {
    if (state.checksLoading || !result || !result.generatedAt) return "";
    const time = formatCheckedDateTime(result.generatedAt);
    if (!time) return "";
    const formatter = t(core, "doctorLastCheckedAt");
    const text =
      typeof formatter === "function" ? formatter(time) : String(formatter).replace("{time}", time);
    return `<span class="doctor-last-checked">${escHtml(core, text)}</span>`;
  }

  function agentDetailName(detail) {
    if (!detail || typeof detail !== "object") return "";
    return String(detail.agentName || detail.agentId || "").trim();
  }

  function formatAgentAttentionNames(core, details) {
    const names = details.map(agentDetailName).filter(Boolean);
    if (!names.length) return formatCount(core, "doctorAgentSummaryAttention", details.length);
    const visible = names.slice(0, AGENT_ATTENTION_NAME_LIMIT);
    const hidden = names.length - visible.length;
    const suffix = hidden > 0 ? ` +${hidden}` : "";
    return `${visible.join(", ")} ${t(core, "doctorAgentSummaryNeedsAttention")}${suffix}`;
  }

  function formatAgentIntegrationSummary(core, check) {
    const details = check && Array.isArray(check.details) ? check.details : [];
    if (!details.length) return "";
    let ok = 0;
    const attentionDetails = [];
    let skipped = 0;
    for (const detail of details) {
      if (detail && detail.status === "ok") ok++;
      else if (agentDetailNeedsAttention(detail)) attentionDetails.push(detail);
      else if (detail && AGENT_INFO_STATUSES.has(detail.status)) skipped++;
      else skipped++;
    }
    const parts = [];
    if (attentionDetails.length) parts.push(formatAgentAttentionNames(core, attentionDetails));
    if (ok) parts.push(formatCount(core, "doctorAgentSummaryOk", ok));
    if (skipped) parts.push(formatCount(core, "doctorAgentSummarySkipped", skipped));
    // No active integration at all (every agent disabled / manual-managed / not
    // installed): lead with an info nudge so the green status doesn't read as
    // "nothing to do" (#490).
    if (!ok && !attentionDetails.length && skipped) {
      parts.unshift(t(core, "doctorAgentSummaryNoneActive"));
    }
    return parts.join(" · ");
  }

  function isCheckExpanded(check) {
    const id = check && check.id;
    if (!id) return false;
    if (state.checkExpansionOverrides.has(id)) return state.checkExpansionOverrides.get(id);
    return checkNeedsAttention(check);
  }

  function renderAgentRows(core, check) {
    if (!check || !Array.isArray(check.details)) return "";
    return `<div class="doctor-agent-list">${check.details
      .map((detail, index) => {
        const statusText = agentStatusLabel(core, detail.status);
        const statusCls = agentStatusClass(detail);
        const summary = agentDetailText(core, detail);
        const hint = agentHintText(core, detail);
        const techText = agentTechnicalDetailsText(detail, summary);
        const techId = `agent-${detail.agentId || index}`;
        const fixButton = renderFixButton(core, detail.fixAction);
        const repairFeedback = renderRepairFeedback(core, detail.fixAction);
        return (
          `<div class="doctor-agent-item">` +
          `<div class="doctor-agent-row${fixButton ? " with-action" : ""}">` +
          `<span class="doctor-agent-name">${escHtml(core, detail.agentName || detail.agentId)}</span>` +
          `<span class="doctor-agent-status ${statusCls}">${escHtml(core, statusText)}</span>` +
          fixButton +
          `</div>` +
          (summary ? `<div class="doctor-agent-detail">${escHtml(core, summary)}</div>` : "") +
          (hint ? `<div class="doctor-agent-hint">${escHtml(core, hint)}</div>` : "") +
          renderTechnicalDetails(core, techId, techText) +
          repairFeedback +
          `</div>`
        );
      })
      .join("")}</div>`;
  }

  function renderLocalServerCheck(core, check, cls) {
    const fixButton = renderFixButton(core, check.fixAction);
    const repairFeedback = renderRepairFeedback(core, check.fixAction);
    const detail = resolveLocalizedText(
      core,
      check.detailKey,
      check.detailParams,
      check.detail || ""
    );
    const hint = resolveLocalizedText(core, check.hintKey, check.hintParams, check.textHint || "");
    const rawDetail = typeof check.detail === "string" ? check.detail.trim() : "";
    const techText = cls !== "pass" && rawDetail && rawDetail !== detail ? rawDetail : "";
    // biome-ignore format: preserve line layout verified by renderer contract test
    const fullDetail = detail && cls !== "pass"
      ? `<div class="doctor-check-detail">${escHtml(core, detail)}</div>`
      : "";
    return (
      `<div class="doctor-check-row doctor-check-row-compact ${cls}">` +
      `<div class="doctor-check-main doctor-local-server-main${fixButton ? " with-action" : ""}">` +
      `<span class="doctor-check-dot"></span>` +
      `<span class="doctor-check-label">${escHtml(core, checkLabel(core, check))}</span>` +
      `<span class="doctor-check-summary" title="${escHtml(core, detail)}">${escHtml(core, detail)}</span>` +
      `<span class="doctor-check-status">${escHtml(core, checkStatusLabel(core, check))}</span>` +
      fixButton +
      `</div>` +
      fullDetail +
      renderRecoveryBanner(core, hint, cls) +
      renderTechnicalDetails(core, "local-server", techText) +
      repairFeedback +
      `</div>`
    );
  }

  function renderAgentIntegrationCheck(core, check, cls) {
    const expanded = isCheckExpanded(check);
    const summary = formatAgentIntegrationSummary(core, check) || check.detail || "";
    return (
      `<div class="doctor-check-row doctor-agent-collapsible ${cls}${expanded ? " expanded" : " collapsed"}">` +
      `<button type="button" class="doctor-check-main doctor-agent-toggle" data-action="toggle-check" data-check-id="${escHtml(core, check.id)}" aria-expanded="${expanded ? "true" : "false"}">` +
      `<span class="doctor-check-dot"></span>` +
      `<span class="doctor-agent-chevron" aria-hidden="true"><svg viewBox="0 0 20 20" focusable="false"><path d="M8 5l5 5-5 5"></path></svg></span>` +
      `<span class="doctor-check-label">${escHtml(core, checkLabel(core, check))}</span>` +
      `<span class="doctor-check-summary">${escHtml(core, summary)}</span>` +
      `<span class="doctor-check-status">${escHtml(core, checkStatusLabel(core, check))}</span>` +
      `</button>` +
      `<div class="doctor-agent-body settings-disclosure-body" aria-hidden="${expanded ? "false" : "true"}"${expanded ? "" : " inert"}>` +
      `<div class="doctor-agent-body-inner settings-disclosure-body-inner">` +
      renderAgentRows(core, check) +
      `</div>` +
      `</div>` +
      `</div>`
    );
  }

  function renderCheckList(core, result) {
    if (state.checksLoading) return renderCheckSkeleton(core);
    const checks = result && Array.isArray(result.checks) ? result.checks : [];
    if (!checks.length) {
      return `<div class="doctor-empty">${escHtml(core, t(core, "doctorNoResult"))}</div>`;
    }
    return checks
      .map((check) => {
        const cls =
          check.level === "critical" ? "critical" : check.level === "warning" ? "warning" : "pass";
        if (check.id === "local-server") return renderLocalServerCheck(core, check, cls);
        if (check.id === "agent-integrations") return renderAgentIntegrationCheck(core, check, cls);
        const fixButton = renderFixButton(core, check.fixAction);
        const repairFeedback = renderRepairFeedback(core, check.fixAction);
        const detailText = resolveLocalizedText(
          core,
          check.detailKey,
          check.detailParams,
          check.detail || ""
        );
        const hintText = resolveLocalizedText(
          core,
          check.hintKey,
          check.hintParams,
          check.textHint || ""
        );
        const bannerTone =
          check.level === "critical" ? "critical" : check.level === "warning" ? "warning" : "info";
        return (
          `<div class="doctor-check-row ${cls}">` +
          `<div class="doctor-check-main${fixButton ? " with-action" : ""}">` +
          `<span class="doctor-check-dot"></span>` +
          `<span class="doctor-check-label">${escHtml(core, checkLabel(core, check))}</span>` +
          `<span class="doctor-check-status">${escHtml(core, checkStatusLabel(core, check))}</span>` +
          fixButton +
          `</div>` +
          (detailText
            ? `<div class="doctor-check-detail">${escHtml(core, detailText)}</div>`
            : "") +
          renderRecoveryBanner(core, hintText, bannerTone) +
          repairFeedback +
          `</div>`
        );
      })
      .join("");
  }

  function renderCheckSkeleton(core) {
    const labels = [
      t(core, "doctorCheckLocalServer"),
      t(core, "doctorCheckAgentIntegrations"),
      t(core, "doctorCheckPermissionBubbles"),
      t(core, "doctorCheckTheme"),
    ];
    return labels
      .map(
        (label, index) =>
          `<div class="doctor-check-row doctor-check-skeleton" aria-busy="true">` +
          `<div class="doctor-check-main">` +
          `<span class="doctor-check-dot"></span>` +
          `<span class="doctor-skeleton-title">${escHtml(core, label)}</span>` +
          `<span class="doctor-skeleton-pill"></span>` +
          `</div>` +
          `<div class="doctor-skeleton-line ${index === 1 ? "short" : ""}"></div>` +
          `</div>`
      )
      .join("");
  }

  function renderConnectionTestInner(core) {
    const test = state.connectionTest;
    const detail = state.connectionTesting
      ? t(core, "doctorConnectionInstruction")
      : connectionDetailText(core, test);
    const progress = state.connectionTesting
      ? `<div class="doctor-connection-progress" aria-hidden="true"><span style="width: ${escHtml(core, String(connectionProgressPercent()))}%"></span></div>`
      : "";
    return (
      `<div class="doctor-connection-main">` +
      `<span class="doctor-check-dot"></span>` +
      `<span class="doctor-check-label">${escHtml(core, t(core, "doctorConnectionTitle"))}</span>` +
      `<span class="doctor-check-status">${escHtml(core, connectionStatusLabel(core, test))}</span>` +
      `</div>` +
      `<div class="doctor-check-detail">${escHtml(core, detail)}</div>` +
      progress
    );
  }

  function renderConnectionTest(core) {
    const test = state.connectionTest;
    const cls = `${connectionStatusClass(test)}${state.connectionTesting ? " testing" : ""}`;
    return `<div class="doctor-connection-panel ${cls}">${renderConnectionTestInner(core)}</div>`;
  }

  function connectionProgressPercent() {
    if (!state.connectionTesting) return 0;
    const total = 10;
    const remaining = Math.max(0, Math.min(total, state.connectionRemainingSeconds));
    return Math.round(((total - remaining) / total) * 100);
  }

  function renderActionNoticeInner(core) {
    const notice = state.actionNotice;
    if (!notice || !notice.message) return "";
    const cls = notice.error ? "error" : notice.warning ? "warning" : "ok";
    const iconPath =
      notice.error || notice.warning
        ? "M10 5v6M10 15h.01M10 2a8 8 0 100 16 8 8 0 000-16z"
        : "M5 10.5l3 3L15 7";
    return (
      `<div class="doctor-action-notice ${cls}" role="status">` +
      `<span class="doctor-action-notice-icon" aria-hidden="true"><svg viewBox="0 0 20 20" focusable="false"><path d="${iconPath}"></path></svg></span>` +
      `<span class="doctor-action-notice-text">${escHtml(core, notice.message)}</span>` +
      `</div>`
    );
  }

  function renderActionNotice(core) {
    return `<div class="doctor-action-notice-slot" aria-live="polite">${renderActionNoticeInner(core)}</div>`;
  }

  function renderOverallInner(core, result) {
    const issueCount = result && result.overall ? result.overall.issueCount || 0 : 0;
    return (
      `<span class="doctor-overall-dot"></span>` +
      `<span>${escHtml(core, overallText(core, result))}</span>` +
      `<span class="doctor-issue-count">${escHtml(core, t(core, "doctorIssueCount").replace("{count}", String(issueCount)))}</span>` +
      renderLastChecked(core, result)
    );
  }

  function renderModalBody(core, result, options = {}) {
    state.fixActionByKey = new Map();
    const testDisabled = state.connectionTesting ? " disabled" : "";
    const checkList = renderCheckList(core, result);
    const fixConfirm = renderFixConfirm(core);
    const repairSummary = renderRepairSummary(core);
    const modalClass = options.entering ? "doctor-modal doctor-modal-entering" : "doctor-modal";
    return (
      `<div class="${modalClass}">` +
      `<div class="doctor-modal-header">` +
      `<div class="doctor-title-row">` +
      `<h2>${escHtml(core, t(core, "doctorTitle"))}</h2>` +
      `<div class="doctor-overall ${overallClass(result)}">` +
      renderOverallInner(core, result) +
      `</div>` +
      `</div>` +
      `<button type="button" class="doctor-close" aria-label="${escHtml(core, t(core, "doctorClose"))}" title="${escHtml(core, t(core, "doctorClose"))}"><svg viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M6 6l8 8M14 6l-8 8"></path></svg></button>` +
      `</div>` +
      `<div class="doctor-privacy">${escHtml(core, t(core, "doctorPrivacy"))}</div>` +
      `<div class="doctor-repair-summary-slot"${repairSummary ? "" : " hidden"}>${repairSummary}</div>` +
      `<div class="doctor-check-list">${checkList}</div>` +
      `<div class="doctor-fix-confirm-slot"${fixConfirm ? "" : " hidden"}>${fixConfirm}</div>` +
      renderConnectionTest(core) +
      `<div class="doctor-action-bar">` +
      `<div class="doctor-action-side">` +
      renderActionNotice(core) +
      `</div>` +
      `<div class="doctor-actions">` +
      `<button type="button" class="soft-btn" data-action="copy">${escHtml(core, t(core, "doctorCopyReport"))}</button>` +
      `<button type="button" class="soft-btn" data-action="open-log">${escHtml(core, t(core, "doctorOpenLog"))}</button>` +
      `<button type="button" class="soft-btn" data-action="test-connection"${testDisabled}>${escHtml(core, t(core, "doctorTestConnection"))}</button>` +
      `<button type="button" class="soft-btn accent" data-action="rerun">${escHtml(core, t(core, "doctorRerun"))}</button>` +
      `</div>` +
      `</div>` +
      `</div>`
    );
  }

  function closeModal() {
    disposeDoctorDisclosures();
    state.modalOpen = false;
    state.modalSessionId += 1;
    state.connectionRunId += 1;
    state.repairRunId += 1;
    stopConnectionCountdown();
    clearActionNoticeTimer();
    clearModalEnteringTimer();
    state.actionNotice = null;
    state.modalEntering = false;
    state.checkExpansionOverrides = new Map();
    state.techExpansionOverrides = new Map();
    state.connectionTesting = false;
    state.connectionRemainingSeconds = 0;
    state.connectionTest = null;
    state.repairingKey = null;
    state.repairFeedback = {};
    state.pendingConfirmAction = null;
    state.lastRepairFeedback = null;
    state.lastFixTriggerKey = null;
    state.modalEl = null;
    state.backdropEl = null;
    const shell = state.modalShell;
    state.modalShell = null;
    const rootEl = document.getElementById("modalRoot");
    if (rootEl) rootEl.innerHTML = "";
    if (shell && typeof shell.dispose === "function") shell.dispose();
  }

  function stopConnectionCountdown() {
    if (state.connectionTimer) {
      clearInterval(state.connectionTimer);
      state.connectionTimer = null;
    }
  }

  function wireCheckListControls(core, container) {
    if (!container) return;
    const fixButtons = container.querySelectorAll('[data-action="fix"]');
    const toggleCheckButtons = container.querySelectorAll('[data-action="toggle-check"]');
    const toggleTechButtons = container.querySelectorAll('[data-action="toggle-tech"]');
    for (const button of fixButtons) {
      button.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const key = button.getAttribute("data-fix-key") || "";
        const action = state.fixActionByKey.get(key) || { type: "" };
        startFixAction(core, action);
      });
    }
    for (const button of toggleCheckButtons) {
      const id = button.getAttribute("data-check-id") || "";
      const row = button.parentElement || button.parentNode;
      const body = row && row.querySelector ? row.querySelector(".doctor-agent-body") : null;
      if (!row || !body) continue;
      const controller = core.helpers.attachSettingsDisclosure({
        root: row,
        trigger: button,
        body,
        expanded: button.getAttribute("aria-expanded") === "true",
        onExpandedChange(nextExpanded) {
          if (id) state.checkExpansionOverrides.set(id, nextExpanded);
        },
      });
      state.disclosureControllers.push(controller);
    }
    for (const button of toggleTechButtons) {
      const techId = button.getAttribute("data-tech-id") || "";
      const wrap = button.parentElement || button.parentNode;
      const body = wrap && wrap.querySelector ? wrap.querySelector(".doctor-tech-body") : null;
      if (!wrap || !body) continue;
      const controller = core.helpers.attachSettingsDisclosure({
        root: wrap,
        trigger: button,
        body,
        expanded: button.getAttribute("aria-expanded") === "true",
        onExpandedChange(nextExpanded) {
          if (techId) state.techExpansionOverrides.set(techId, nextExpanded);
        },
      });
      state.disclosureControllers.push(controller);
    }
  }

  function wireFixConfirmControls(core, container) {
    if (!container) return;
    const confirmFix = container.querySelector('[data-action="confirm-fix"]');
    const cancelFixConfirm = container.querySelector('[data-action="cancel-fix-confirm"]');
    if (confirmFix) {
      confirmFix.addEventListener("click", () => {
        const action = state.pendingConfirmAction;
        if (!action) return;
        startFixAction(core, { ...action, confirmed: true });
      });
    }
    if (cancelFixConfirm) {
      cancelFixConfirm.addEventListener("click", () => {
        const restoreKey = state.lastFixTriggerKey;
        state.pendingConfirmAction = null;
        refreshModal(core, { confirmOnly: true, restoreFixKey: restoreKey });
      });
    }
  }

  function setSlotHidden(slot, isHidden) {
    if (!slot) return;
    slot.hidden = isHidden;
    if (isHidden) {
      if (typeof slot.setAttribute === "function") slot.setAttribute("hidden", "");
    } else if (typeof slot.removeAttribute === "function") {
      slot.removeAttribute("hidden");
    }
  }

  function ensureSafeModalFocus(_modal, preferred = null) {
    if (state.modalShell && typeof state.modalShell.ensureFocusWithin === "function") {
      state.modalShell.ensureFocusWithin(preferred);
      return;
    }
    if (preferred && !preferred.disabled && typeof preferred.focus === "function") {
      preferred.focus();
    }
  }

  function focusModalElement(_modal, target) {
    if (state.modalShell && typeof state.modalShell.focusTarget === "function") {
      state.modalShell.focusTarget(target);
      return;
    }
    if (target && !target.disabled && typeof target.focus === "function") {
      target.focus();
    }
  }

  function findFixButtonByKey(modal, key) {
    if (!modal || !key || typeof modal.querySelectorAll !== "function") return null;
    for (const button of modal.querySelectorAll('[data-action="fix"]')) {
      if (button.getAttribute("data-fix-key") === key) return button;
    }
    return null;
  }

  function findToggleButtonById(modal, checkId) {
    if (!modal || !checkId || typeof modal.querySelectorAll !== "function") return null;
    for (const button of modal.querySelectorAll('[data-action="toggle-check"]')) {
      if (button.getAttribute("data-check-id") === checkId) return button;
    }
    return null;
  }

  function findTechToggleButtonById(modal, techId) {
    if (!modal || !techId || typeof modal.querySelectorAll !== "function") return null;
    for (const button of modal.querySelectorAll('[data-action="toggle-tech"]')) {
      if (button.getAttribute("data-tech-id") === techId) return button;
    }
    return null;
  }

  function updateConnectionRegion(core, modal) {
    const panel = modal.querySelector(".doctor-connection-panel");
    if (panel) {
      const test = state.connectionTest;
      const cls = `${connectionStatusClass(test)}${state.connectionTesting ? " testing" : ""}`;
      panel.className = `doctor-connection-panel ${cls}`;
      panel.innerHTML = renderConnectionTestInner(core);
    }
    const testConnection = modal.querySelector('[data-action="test-connection"]');
    const wasFocused = testConnection && document.activeElement === testConnection;
    if (testConnection) {
      testConnection.disabled = state.connectionTesting;
      if (state.connectionTesting) {
        if (typeof testConnection.setAttribute === "function")
          testConnection.setAttribute("disabled", "");
      } else if (typeof testConnection.removeAttribute === "function") {
        testConnection.removeAttribute("disabled");
      }
    }
    if (wasFocused && state.connectionTesting) {
      const fallback =
        modal.querySelector('[data-action="rerun"]') || modal.querySelector(".doctor-close");
      ensureSafeModalFocus(modal, fallback);
    }
  }

  function updateActionNoticeRegion(core, modal) {
    const slot = modal.querySelector(".doctor-action-notice-slot");
    if (slot) slot.innerHTML = renderActionNoticeInner(core);
  }

  function updateFixConfirmRegion(core, modal, options = {}) {
    const slot = modal.querySelector(".doctor-fix-confirm-slot");
    if (!slot) return;
    const active = document.activeElement;
    const focusWasInSlot =
      active && typeof slot.contains === "function" ? slot.contains(active) : false;
    const html = renderFixConfirm(core);
    slot.innerHTML = html;
    setSlotHidden(slot, !html);
    wireFixConfirmControls(core, slot);
    if (options.focusConfirm && html) {
      const cancelBtn = slot.querySelector('[data-action="cancel-fix-confirm"]');
      if (cancelBtn) focusModalElement(modal, cancelBtn);
    } else if (focusWasInSlot || options.restoreFixKey) {
      const fixBtn = findFixButtonByKey(modal, options.restoreFixKey);
      const fallback =
        fixBtn ||
        modal.querySelector('[data-action="rerun"]') ||
        modal.querySelector(".doctor-close");
      ensureSafeModalFocus(modal, fallback);
    }
  }

  function patchModalRegions(core, result, options = {}) {
    const modal = state.modalEl;
    if (!modal || modal.isConnected === false) {
      mountModal(core, result);
      return;
    }
    if (options.connectionOnly) {
      updateConnectionRegion(core, modal);
      return;
    }
    if (options.noticeOnly) {
      updateActionNoticeRegion(core, modal);
      return;
    }
    if (options.confirmOnly) {
      updateFixConfirmRegion(core, modal, options);
      return;
    }

    const active = document.activeElement;
    const checkListEl = modal.querySelector(".doctor-check-list");
    const focusWasInCheckList = !!(
      active &&
      checkListEl &&
      (typeof checkListEl.contains === "function" ? checkListEl.contains(active) : false)
    );
    const activeAction =
      focusWasInCheckList && typeof active.getAttribute === "function"
        ? active.getAttribute("data-action")
        : null;
    const activeFixKey = activeAction === "fix" ? active.getAttribute("data-fix-key") : null;
    const activeCheckId =
      activeAction === "toggle-check" ? active.getAttribute("data-check-id") : null;
    const activeTechId =
      activeAction === "toggle-tech" ? active.getAttribute("data-tech-id") : null;

    const overallEl = modal.querySelector(".doctor-overall");
    if (overallEl) {
      overallEl.className = `doctor-overall ${overallClass(result)}`;
      overallEl.innerHTML = renderOverallInner(core, result);
    }

    const repairSummarySlot = modal.querySelector(".doctor-repair-summary-slot");
    if (repairSummarySlot) {
      const summaryHtml = renderRepairSummary(core);
      repairSummarySlot.innerHTML = summaryHtml;
      setSlotHidden(repairSummarySlot, !summaryHtml);
    }

    if (checkListEl) {
      state.fixActionByKey = new Map();
      disposeDoctorDisclosures();
      checkListEl.innerHTML = renderCheckList(core, result);
      wireCheckListControls(core, checkListEl);
    }

    updateFixConfirmRegion(core, modal, options);
    updateConnectionRegion(core, modal);
    updateActionNoticeRegion(core, modal);

    if (options.focusConfirm) {
      const cancelBtn = modal.querySelector('[data-action="cancel-fix-confirm"]');
      if (cancelBtn) {
        focusModalElement(modal, cancelBtn);
        return;
      }
    }

    if (focusWasInCheckList) {
      let restoreTarget = null;
      if (activeFixKey) restoreTarget = findFixButtonByKey(modal, activeFixKey);
      else if (activeCheckId) restoreTarget = findToggleButtonById(modal, activeCheckId);
      else if (activeTechId) restoreTarget = findTechToggleButtonById(modal, activeTechId);
      const fallback =
        restoreTarget && !restoreTarget.disabled
          ? restoreTarget
          : modal.querySelector('[data-action="rerun"]') || modal.querySelector(".doctor-close");
      focusModalElement(modal, fallback);
    } else {
      const fallback =
        modal.querySelector('[data-action="rerun"]') || modal.querySelector(".doctor-close");
      ensureSafeModalFocus(modal, fallback);
    }
  }

  function refreshModal(core, options = {}) {
    if (!state.modalOpen) return;
    if (state.modalEl && state.modalEl.isConnected !== false) {
      patchModalRegions(core, state.lastResult, options);
    } else {
      mountModal(core, state.lastResult);
    }
  }

  function disposeDoctorDisclosures() {
    for (const controller of state.disclosureControllers) {
      if (controller && typeof controller.dispose === "function") controller.dispose();
    }
    state.disclosureControllers = [];
  }

  function mountModal(core, result) {
    const opening = !state.modalOpen;
    if (!opening && state.modalEl && state.modalEl.isConnected !== false) {
      patchModalRegions(core, result);
      return;
    }
    if (opening) startModalEntering();
    const entering = state.modalEntering;
    state.modalOpen = true;
    const rootEl = document.getElementById("modalRoot");
    if (!rootEl) return;
    disposeDoctorDisclosures();
    if (state.modalShell && typeof state.modalShell.dispose === "function") {
      state.modalShell.dispose({ restoreFocus: false });
      state.modalShell = null;
    }
    // biome-ignore format: preserve parenthesized assignment checked by disclosure contract test
    rootEl.innerHTML = (
      `<div class="modal-backdrop doctor-modal-backdrop">` +
      renderModalBody(core, result, { entering }) +
      `</div>`
    );
    const backdrop = rootEl.querySelector(".doctor-modal-backdrop");
    const modal = rootEl.querySelector(".doctor-modal");
    state.backdropEl = backdrop;
    state.modalEl = modal;
    const close = rootEl.querySelector(".doctor-close");
    const copy = rootEl.querySelector('[data-action="copy"]');
    const rerun = rootEl.querySelector('[data-action="rerun"]');
    const testConnection = rootEl.querySelector('[data-action="test-connection"]');
    const openLog = rootEl.querySelector('[data-action="open-log"]');
    const checkListEl = rootEl.querySelector(".doctor-check-list");
    const fixConfirmSlot = rootEl.querySelector(".doctor-fix-confirm-slot");
    if (modal) modal.addEventListener("click", (ev) => ev.stopPropagation());
    if (close) close.addEventListener("click", closeModal);
    if (copy) {
      copy.addEventListener("click", async () => {
        try {
          const report = await root.doctor.getReport();
          await navigator.clipboard.writeText(report);
          showToast(core, t(core, "doctorCopied"));
        } catch (err) {
          showToast(core, (err && err.message) || t(core, "doctorCopyFailed"), { error: true });
        }
      });
    }
    if (rerun) {
      rerun.addEventListener("click", () => runAndOpen(core));
    }
    if (testConnection) {
      testConnection.addEventListener("click", () => startConnectionTest(core));
    }
    if (openLog) {
      openLog.addEventListener("click", async () => {
        try {
          if (!root.doctor || typeof root.doctor.openClawdLog !== "function")
            throw new Error(t(core, "doctorOpenLogFailed"));
          const openResult = await root.doctor.openClawdLog();
          if (!openResult || openResult.status !== "ok")
            throw new Error(
              (openResult && (openResult.message || openResult.reason)) ||
                t(core, "doctorOpenLogFailed")
            );
          showToast(core, t(core, "doctorOpenLogOpened"));
        } catch (err) {
          showToast(core, (err && err.message) || t(core, "doctorOpenLogFailed"), { error: true });
        }
      });
    }
    wireCheckListControls(core, checkListEl);
    wireFixConfirmControls(core, fixConfirmSlot);
    if (
      modal &&
      core &&
      core.helpers &&
      typeof core.helpers.attachSettingsModalShell === "function"
    ) {
      state.modalShell = core.helpers.attachSettingsModalShell({
        backdrop,
        dialog: modal,
        titleEl: modal.querySelector("h2"),
        initialFocus: close || rerun,
        dismissOnBackdrop: true,
        dismissOnEscape: true,
        onRequestClose: () => closeModal(),
      });
    } else if (backdrop) {
      backdrop.addEventListener("click", (ev) => {
        if (ev.target === backdrop) closeModal();
      });
    }
  }

  async function startFixAction(core, action) {
    if (state.repairingKey) return;
    if (!root.settingsAPI || typeof root.settingsAPI.command !== "function") {
      showToast(core, t(core, "doctorFixFailed"), { error: true });
      return;
    }
    if (requiresFixConfirmation(action) && action.confirmed !== true) {
      state.lastFixTriggerKey = fixActionKey(action);
      state.pendingConfirmAction = action;
      refreshModal(core, { confirmOnly: true, focusConfirm: true });
      return;
    }
    const repairKey = fixActionKey(action);
    const runId = ++state.repairRunId;
    state.repairingKey = repairKey;
    state.pendingConfirmAction = null;
    state.lastRepairFeedback = null;
    if (state.repairFeedback) delete state.repairFeedback[repairKey];
    refreshModal(core);
    try {
      const commandAction = { ...action };
      if (commandAction.type !== "restart-clawd") delete commandAction.confirmed;
      const result = await root.settingsAPI.command("repairDoctorIssue", commandAction);
      if (runId !== state.repairRunId) return;
      if (!result || result.status !== "ok") {
        throw new Error((result && result.message) || t(core, "doctorFixFailed"));
      }
      let message = (result && result.message) || t(core, "doctorFixApplied");
      // Codex hooks need an explicit user review pass in the codex TUI before
      // they go live (sha256 trusted_hash gate). Append the reminder so users
      // don't have to discover the dead zone themselves.
      if (action && action.type === "agent-integration" && action.agentId === "codex") {
        message = `${message} ${t(core, "codexHookReviewReminder")}`;
      }
      state.repairFeedback[repairKey] = { status: "ok", message };
      state.lastRepairFeedback = { status: "ok", message };
      showToast(core, message);
      // restart-clawd tears the main process down right after this IPC reply,
      // so re-running the checks would race the process exit and surface a
      // spurious error toast. The new process re-renders Doctor on launch.
      if (action && action.type === "restart-clawd") return;
      try {
        await runChecks(core);
      } catch (_refreshErr) {
        if (runId !== state.repairRunId) return;
        showToast(core, t(core, "doctorFixRefreshFailed"), { warning: true });
      }
    } catch (err) {
      if (runId !== state.repairRunId) return;
      const message = (err && err.message) || t(core, "doctorFixFailed");
      state.repairFeedback[repairKey] = { status: "error", message };
      state.lastRepairFeedback = { status: "error", message };
      showToast(core, message, { error: true });
    } finally {
      if (runId === state.repairRunId) {
        state.repairingKey = null;
        refreshModal(core);
      }
    }
  }

  async function startConnectionTest(core) {
    if (state.connectionTesting) return;
    if (!root.doctor || typeof root.doctor.testConnection !== "function") {
      showToast(core, t(core, "doctorConnectionError"), { error: true });
      return;
    }
    const durationMs = 10000;
    const runId = ++state.connectionRunId;
    state.connectionTesting = true;
    state.connectionTest = null;
    state.connectionRemainingSeconds = Math.ceil(durationMs / 1000);
    stopConnectionCountdown();
    state.connectionTimer = setInterval(() => {
      state.connectionRemainingSeconds = Math.max(0, state.connectionRemainingSeconds - 1);
      refreshModal(core, { connectionOnly: true });
    }, 1000);
    refreshModal(core, { connectionOnly: true });
    let nextConnectionTest = null;
    try {
      nextConnectionTest = await root.doctor.testConnection(durationMs);
      if (runId !== state.connectionRunId) return;
    } catch (err) {
      nextConnectionTest = {
        status: "error",
        level: "warning",
        detail: (err && err.message) || t(core, "doctorRunFailed"),
      };
    } finally {
      if (runId === state.connectionRunId) {
        state.connectionTest = nextConnectionTest;
        state.connectionTesting = false;
        state.connectionRemainingSeconds = 0;
        stopConnectionCountdown();
        refreshModal(core, { connectionOnly: true });
      }
    }
  }

  async function runChecks(core) {
    if (!root.doctor || typeof root.doctor.runChecks !== "function") return null;
    if (state.runningPromise) return state.runningPromise;
    state.checksLoading = true;
    if (state.modalOpen) refreshModal(core);
    state.runningPromise = Promise.resolve()
      .then(() => root.doctor.runChecks())
      .then((result) => {
        state.lastResult = result;
        updateIndicator(core, result);
        return result;
      })
      .catch((err) => {
        updateIndicator(core, null);
        throw err;
      })
      .finally(() => {
        state.runningPromise = null;
        state.checksLoading = false;
        if (state.modalOpen) refreshModal(core);
      });
    return state.runningPromise;
  }

  async function runAndOpen(core) {
    mountModal(core, state.lastResult);
    const sessionId = state.modalSessionId;
    try {
      const result = await runChecks(core);
      if (state.modalOpen && state.modalSessionId === sessionId) {
        patchModalRegions(core, result);
      }
    } catch (err) {
      showToast(core, (err && err.message) || t(core, "doctorRunFailed"), { error: true });
      if (state.modalOpen && state.modalSessionId === sessionId) {
        patchModalRegions(core, state.lastResult);
      }
    }
  }

  function renderSidebarIndicator(sidebar, core) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "sidebar-item doctor-indicator";
    item.setAttribute("aria-haspopup", "dialog");
    item.innerHTML =
      `<span class="doctor-indicator-dot" aria-hidden="true"></span>` +
      `<span class="sidebar-item-label">${escHtml(core, t(core, "doctorSidebarLabel"))}</span>` +
      `<span class="doctor-indicator-status">${escHtml(core, t(core, "doctorStatusUnknown"))}</span>`;
    item.addEventListener("click", () => runAndOpen(core));
    sidebar.appendChild(item);
    state.indicator = item;
    state.dot = item.querySelector(".doctor-indicator-dot");
    state.label = item.querySelector(".sidebar-item-label");
    state.status = item.querySelector(".doctor-indicator-status");
    updateIndicator(core, state.lastResult);
    if (!state.initialRunStarted && !state.lastResult) {
      state.initialRunStarted = true;
      runChecks(core).catch(() => updateIndicator(core, null));
    }
  }

  root.ClawdSettingsDoctorModal = {
    renderSidebarIndicator,
    runChecks,
    open: runAndOpen,
  };
})(globalThis);
