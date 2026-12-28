"use strict";

(function initSettingsTabAgentsNoticesClaude(root) {
  function create(deps) {
    const {
      state,
      runtime,
      helpers,
      ops,
      t,
      getAgentMetadata,
      formatAgentNames,
      getInstallationHint,
    } = deps;

    const INSTALL_HINT_CONFIDENCES = new Set(["high", "medium"]);
    let agentHintActionPending = false;
    // Claude config folders as main resolves them ({ dir, label, primary, exists }).
    // null until the first fetch; refreshed after every add/remove/rename.
    let claudeConfigDirs = null;
    let claudeConfigDirsLoading = false;
    let agentInstallHintResetPending = false;
    let agentCleanupHintResetPending = false;
    let dshNoticesRequestSeq = 0;
    const dshNoticeContainers = new Set();
    const installSkippedNoticeContainers = new Map();

    function getInstallSkippedMap() {
      if (!runtime.agentInstallSkipped || typeof runtime.agentInstallSkipped !== "object") {
        runtime.agentInstallSkipped = {};
      }
      return runtime.agentInstallSkipped;
    }

    function isGenericNotInstalledReason(reason) {
      if (!reason || typeof reason !== "string") return true;
      // Keep the not-installed reasons aligned with isNotInstalledReason in src/integration-sync.js.
      return (
        reason === "not-found" ||
        reason === "not-installed" ||
        reason === "grok-home-missing" ||
        reason.endsWith("-not-found") ||
        reason.endsWith("-not-installed")
      );
    }

    function detectorSourceLabel(hint) {
      if (!hint || !hint.detectedInstalled) return "";
      const reason = typeof hint.reason === "string" ? hint.reason : "";
      let label = t("agentInstallSkippedDetectorGeneric");
      if (reason === "desktop-app") label = t("agentInstallSkippedDetectorDesktopApp");
      else if (reason === "command-path") label = t("agentInstallSkippedDetectorCommand");
      else if (reason === "parent-dir") label = t("agentInstallSkippedDetectorParentDir");
      else if (reason === "custom-path") label = t("agentInstallSkippedDetectorCustomPath");
      const detail = typeof hint.detail === "string" ? hint.detail.trim() : "";
      return detail ? `${label} (${detail})` : label;
    }

    function skippedTargetReasonText(entry) {
      if (!entry || typeof entry !== "object") return "";
      const reason = typeof entry.reason === "string" ? entry.reason : "";
      if (reason === "web-not-used") return t("agentInstallSkippedTargetWebNotUsed");
      if (reason === "desktop-profile-uninitialized")
        return t("agentInstallSkippedTargetDesktopUninitialized");
      if (reason === "desktop-not-installed")
        return t("agentInstallSkippedTargetDesktopNotInstalled");
      if (typeof entry.resultMessage === "string" && entry.resultMessage.trim())
        return entry.resultMessage.trim();
      if (typeof entry.resultReason === "string" && entry.resultReason.trim())
        return entry.resultReason.trim();
      return reason;
    }

    function formatSkippedTargetsSummary(targets) {
      if (!targets || typeof targets !== "object") return "";
      const orderedKeys = [
        "web",
        "desktop",
        ...Object.keys(targets).filter((key) => key !== "web" && key !== "desktop"),
      ];
      const parts = [];
      for (const profile of orderedKeys) {
        const entry = targets[profile];
        if (!entry) continue;
        const text = skippedTargetReasonText(entry);
        if (!text) continue;
        const profileLabel =
          profile === "web" || profile === "desktop" ? dshNoticeProfileLabel(profile) : profile;
        parts.push(fillTemplate(t("dshNoticeLine"), { profile: profileLabel, text }));
      }
      return parts.join(" · ");
    }

    function buildSkippedInstallFeedback(agent, result) {
      const agentId = agent && agent.id;
      const agentName = (agent && (agent.name || agent.id)) || "";
      const reason = result && typeof result.reason === "string" ? result.reason : "";
      const rawMessage = result && typeof result.message === "string" ? result.message.trim() : "";
      const syntheticFallback = agentId ? `Skipped installing ${agentId}` : "";
      const specificMessage = rawMessage && rawMessage !== syntheticFallback ? rawMessage : "";
      const targets =
        result && result.targets && typeof result.targets === "object" ? result.targets : null;
      const desktopReason =
        targets && targets.desktop && typeof targets.desktop.reason === "string"
          ? targets.desktop.reason
          : "";
      const hint = agentId ? getInstallationHint(agentId) : null;
      const detectedInstalled = Boolean(hint && hint.detectedInstalled);
      const genericMissing = isGenericNotInstalledReason(reason);
      const targetsSummary = formatSkippedTargetsSummary(targets);
      const hasSpecificDetail = Boolean(targetsSummary || !genericMissing);
      const isDshDesktopUninitialized =
        reason === "no-applicable-target" && desktopReason === "desktop-profile-uninitialized";
      const detectorConflict =
        detectedInstalled &&
        !isDshDesktopUninitialized &&
        (genericMissing || reason === "no-applicable-target");

      let primaryText = "";
      let toastDetail = "";
      if (isDshDesktopUninitialized) {
        primaryText = t("agentInstallSkippedDshDesktopUninitialized");
        toastDetail = primaryText;
      } else if (genericMissing) {
        if (detectedInstalled) {
          primaryText = t("agentInstallSkippedInstallerNotFound");
          toastDetail = primaryText;
        }
      } else {
        primaryText = specificMessage || reason;
        toastDetail = primaryText;
      }

      const secondaryLines = [];
      if (targetsSummary) secondaryLines.push(targetsSummary);
      if (detectedInstalled) {
        const source = detectorSourceLabel(hint);
        if (source) {
          secondaryLines.push(formatHintResult(t("agentInstallSkippedDetectedSource"), { source }));
        }
      }

      let toast;
      if (!hasSpecificDetail && !detectedInstalled) {
        toast = formatHintResult(t("agentIntegrationInstallSkipped"), { agents: agentName });
      } else if (detectorConflict) {
        toast = formatHintResult(t("agentIntegrationInstallSkippedDetectorConflict"), {
          agents: agentName,
          detail: toastDetail,
        });
      } else {
        toast = formatHintResult(t("agentIntegrationInstallSkippedWithReason"), {
          agents: agentName,
          detail: toastDetail,
        });
      }

      const showInline = Boolean(primaryText && (hasSpecificDetail || detectedInstalled));
      return {
        toast,
        hasSpecificDetail,
        detectorConflict,
        showInline,
        notice: showInline ? { primaryText, secondaryLines } : null,
      };
    }

    function renderSkippedInstallNotice(container, agentId) {
      const entry = agentId ? getInstallSkippedMap()[agentId] : null;
      container.textContent = "";
      if (!entry || !entry.primaryText) {
        container.hidden = true;
        return;
      }
      container.hidden = false;
      const item = document.createElement("div");
      item.className = "agent-dsh-notice agent-install-skipped-notice";
      item.dataset.kind = "skipped-install";
      const line = document.createElement("div");
      line.className = "agent-dsh-notice-line";
      line.textContent = entry.primaryText;
      item.appendChild(line);
      for (const detail of entry.secondaryLines || []) {
        const detailLine = document.createElement("div");
        detailLine.className = "agent-dsh-notice-line agent-install-skipped-detail";
        detailLine.textContent = detail;
        item.appendChild(detailLine);
      }
      const actions = document.createElement("div");
      actions.className = "agent-dsh-notice-actions";
      const dismissBtn = helpers.buildButton({
        labelKey: "dshNoticeAcknowledge",
        size: "compact",
        className: "agent-install-skipped-ack",
      });
      dismissBtn.addEventListener("click", (ev) => {
        if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
        clearAgentInstallSkipped(agentId);
      });
      actions.appendChild(dismissBtn);
      item.appendChild(actions);
      container.appendChild(item);
    }

    function refreshMountedInstallSkippedNotices(targetAgentId = null) {
      for (const [agentId, container] of [...installSkippedNoticeContainers.entries()]) {
        if (typeof container.isConnected === "boolean" && !container.isConnected) {
          installSkippedNoticeContainers.delete(agentId);
          continue;
        }
        if (targetAgentId && agentId !== targetAgentId) continue;
        renderSkippedInstallNotice(container, agentId);
      }
    }

    function recordSkippedInstall(agent, result) {
      const feedback = buildSkippedInstallFeedback(agent, result);
      const agentId = agent && agent.id;
      if (agentId) {
        if (feedback.showInline && feedback.notice) {
          getInstallSkippedMap()[agentId] = feedback.notice;
        } else {
          delete getInstallSkippedMap()[agentId];
        }
        refreshMountedInstallSkippedNotices(agentId);
      }
      return feedback;
    }

    function clearAgentInstallSkipped(agentId) {
      if (!agentId) return;
      const map = getInstallSkippedMap();
      if (!(agentId in map)) return;
      delete map[agentId];
      refreshMountedInstallSkippedNotices(agentId);
    }

    function getRestoredCleanupDismissalAgentIds() {
      const hints = runtime.agentInstallationHints;
      const entries = hints && Array.isArray(hints.agents) ? hints.agents : [];
      const dismissed = state.snapshot && state.snapshot.dismissedAgentCleanupHints;
      if (!dismissed || typeof dismissed !== "object") return [];
      return entries
        .filter(
          (entry) =>
            entry &&
            typeof entry.agentId === "string" &&
            entry.detectedInstalled === true &&
            dismissed[entry.agentId] === true
        )
        .map((entry) => entry.agentId);
    }

    function getMissingInstallDismissalAgentIds() {
      const hints = runtime.agentInstallationHints;
      const entries = hints && Array.isArray(hints.agents) ? hints.agents : [];
      const dismissed = state.snapshot && state.snapshot.dismissedAgentInstallHints;
      if (!dismissed || typeof dismissed !== "object") return [];
      return entries
        .filter(
          (entry) =>
            entry &&
            typeof entry.agentId === "string" &&
            entry.detectedInstalled === false &&
            dismissed[entry.agentId] === true
        )
        .map((entry) => entry.agentId);
    }

    function resetMissingInstallDismissals() {
      if (agentInstallHintResetPending) return;
      if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") return;
      const agentIds = getMissingInstallDismissalAgentIds();
      if (agentIds.length === 0) return;
      agentInstallHintResetPending = true;
      window.settingsAPI
        .command("clearAgentInstallHints", { agentIds })
        .catch((err) => {
          console.warn("settings: clearAgentInstallHints failed", err);
        })
        .finally(() => {
          agentInstallHintResetPending = false;
        });
    }

    function resetRestoredCleanupDismissals() {
      if (agentCleanupHintResetPending) return;
      if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") return;
      const agentIds = getRestoredCleanupDismissalAgentIds();
      if (agentIds.length === 0) return;
      agentCleanupHintResetPending = true;
      window.settingsAPI
        .command("clearAgentCleanupHints", { agentIds })
        .catch((err) => {
          console.warn("settings: clearAgentCleanupHints failed", err);
        })
        .finally(() => {
          agentCleanupHintResetPending = false;
        });
    }

    function buildAgentCleanupHintBanner(hints) {
      const agentIds = hints.map((entry) => entry.agentId);
      const banner = document.createElement("section");
      banner.className = "agent-hint-banner agent-cleanup-hint-banner";

      const text = document.createElement("div");
      text.className = "agent-hint-text agent-cleanup-hint-text";
      const title = document.createElement("div");
      title.className = "agent-hint-title agent-cleanup-hint-title";
      title.textContent = t("agentCleanupHintTitle");
      const desc = document.createElement("div");
      desc.className = "agent-hint-desc agent-cleanup-hint-desc";
      desc.textContent = t("agentCleanupHintDesc").replace("{agents}", formatAgentNames(agentIds));
      text.appendChild(title);
      text.appendChild(desc);
      banner.appendChild(text);

      const actions = document.createElement("div");
      actions.className = "agent-hint-actions agent-cleanup-hint-actions";
      const removeBtn = helpers.buildButton({
        labelKey: agentHintActionPending ? "agentIntegrationWorking" : "agentCleanupHintRemove",
        tone: "accent",
        size: "compact",
        className: "agent-cleanup-hint-remove",
        disabled: !!agentHintActionPending,
        pending: !!agentHintActionPending,
      });
      removeBtn.addEventListener("click", () => removeCleanupHints(agentIds));

      const dismissBtn = helpers.buildButton({
        labelKey: "agentCleanupHintDismiss",
        size: "compact",
        className: "agent-cleanup-hint-dismiss",
        disabled: !!agentHintActionPending,
      });
      dismissBtn.addEventListener("click", () => dismissCleanupHints(agentIds));

      actions.appendChild(removeBtn);
      actions.appendChild(dismissBtn);
      banner.appendChild(actions);
      return banner;
    }

    function refreshInstallationHints() {
      if (ops && typeof ops.fetchAgentInstallationHints === "function") {
        return ops.fetchAgentInstallationHints({ force: true });
      }
      return Promise.resolve();
    }

    async function installRecommendedHints(agentIds) {
      if (agentHintActionPending) return;
      if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") {
        ops.showToast(t("toastSaveFailed") + "settings API unavailable", { error: true });
        return;
      }
      agentHintActionPending = true;
      ops.requestRender({ content: true });
      let installed = 0;
      let skipped = 0;
      const skippedAgentIds = [];
      let failed = 0;
      let firstError = "";
      try {
        const skippedFeedbacks = [];
        for (const agentId of agentIds) {
          const result = await window.settingsAPI.command("installAgentIntegration", { agentId });
          if (result && result.status === "ok") {
            installed++;
            clearAgentInstallSkipped(agentId);
          } else if (result && result.status === "skipped") {
            skipped++;
            skippedAgentIds.push(agentId);
            const agent = getAgentMetadata(agentId) || { id: agentId, name: agentId };
            skippedFeedbacks.push(recordSkippedInstall(agent, result));
          } else {
            failed++;
            clearAgentInstallSkipped(agentId);
            if (!firstError) firstError = (result && result.message) || "unknown error";
          }
        }
        if (failed > 0) {
          ops.showToast(
            formatHintResult(t("toastAgentInstallHintPartial"), {
              success: installed,
              failed,
              message: firstError,
            }),
            { error: true }
          );
        } else if (installed > 0) {
          if (skipped > 0) {
            const hasInlineSkipped = skippedFeedbacks.some((item) => item.showInline);
            ops.showToast(
              formatHintResult(
                t(
                  hasInlineSkipped
                    ? "toastAgentInstallHintPartialSkippedDetailed"
                    : "toastAgentInstallHintPartialSkipped"
                ),
                {
                  success: installed,
                  agents: formatAgentNames(skippedAgentIds),
                }
              ),
              { ttl: 5000 }
            );
          } else {
            ops.showToast(t("toastAgentInstallHintInstalled"));
          }
        } else if (skipped > 0) {
          if (
            skippedFeedbacks.length === 1 &&
            (skippedFeedbacks[0].hasSpecificDetail || skippedFeedbacks[0].detectorConflict)
          ) {
            ops.showToast(skippedFeedbacks[0].toast, { ttl: 5000 });
          } else {
            const hasInlineSkipped = skippedFeedbacks.some((item) => item.showInline);
            ops.showToast(
              formatHintResult(
                t(
                  hasInlineSkipped
                    ? "toastAgentInstallHintSkippedDetailed"
                    : "toastAgentInstallHintSkipped"
                ),
                { agents: formatAgentNames(skippedAgentIds) }
              ),
              { ttl: 5000 }
            );
          }
        }
      } catch (err) {
        ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
      } finally {
        agentHintActionPending = false;
        refreshInstallationHints()
          .finally(() => ops.requestRender({ content: true }))
          .catch(() => {});
      }
    }

    async function removeCleanupHints(agentIds) {
      if (agentHintActionPending) return;
      if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") {
        ops.showToast(t("toastSaveFailed") + "settings API unavailable", { error: true });
        return;
      }
      agentHintActionPending = true;
      ops.requestRender({ content: true });
      let removed = 0;
      let failed = 0;
      let firstError = "";
      try {
        for (const agentId of agentIds) {
          const result = await window.settingsAPI.command("uninstallAgentIntegration", {
            agentId,
            dismissInstallHint: false,
          });
          if (result && result.status === "ok") {
            removed++;
            clearAgentInstallSkipped(agentId);
          } else {
            failed++;
            if (!firstError) firstError = (result && result.message) || "unknown error";
          }
        }
        if (failed > 0) {
          ops.showToast(
            formatHintResult(t("toastAgentCleanupHintPartial"), {
              success: removed,
              failed,
              message: firstError,
            }),
            { error: true }
          );
        } else if (removed > 0) {
          ops.showToast(t("toastAgentCleanupHintRemoved"));
        }
      } catch (err) {
        ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
      } finally {
        agentHintActionPending = false;
        refreshInstallationHints()
          .finally(() => ops.requestRender({ content: true }))
          .catch(() => {});
      }
    }

    function dismissCleanupHints(agentIds) {
      if (agentHintActionPending) return;
      if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") {
        ops.showToast(t("toastSaveFailed") + "settings API unavailable", { error: true });
        return;
      }
      agentHintActionPending = true;
      ops.requestRender({ content: true });
      window.settingsAPI
        .command("dismissAgentCleanupHints", { agentIds })
        .then((result) => {
          if (!result || result.status !== "ok") {
            const msg = (result && result.message) || "unknown error";
            ops.showToast(t("toastSaveFailed") + msg, { error: true });
          }
        })
        .catch((err) => {
          ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
        })
        .finally(() => {
          agentHintActionPending = false;
          ops.requestRender({ content: true });
        });
    }

    function fillTemplate(template, values) {
      return String(template).replace(/\{(\w+)\}/g, (placeholder, key) =>
        Object.hasOwn(values, key) ? values[key] : placeholder
      );
    }

    function formatHintResult(template, values) {
      return fillTemplate(template, {
        success: String(values.success),
        failed: String(values.failed),
        agents: values.agents || "",
        detail: values.detail || "",
        source: values.source || "",
        message: values.message || "unknown error",
      });
    }

    function showClaudeHooksDisableConfirmModal() {
      return helpers.showSettingsConfirmModal({
        title: t("claudeHooksDisableConfirmTitle"),
        detail: t("claudeHooksDisableConfirmDetail"),
        actions: [
          {
            id: "keep",
            label: t("claudeHooksDisableConfirmKeep"),
            tone: "neutral",
            defaultFocus: true,
          },
          { id: "disable", label: t("claudeHooksDisableConfirmDisableOnly"), tone: "neutral" },
          { id: "disconnect", label: t("claudeHooksDisableConfirmDisconnect"), tone: "danger" },
        ],
      });
    }

    function confirmDisableClaudeHookManagement(nextRaw) {
      if (nextRaw) return window.settingsAPI.update("manageClaudeHooksAutomatically", true);
      return showClaudeHooksDisableConfirmModal().then((actionId) => {
        if (!actionId || actionId === "keep") return { status: "ok", noop: true };
        if (actionId === "disconnect") return window.settingsAPI.command("uninstallHooks");
        return window.settingsAPI.update("manageClaudeHooksAutomatically", false);
      });
    }

    function buildClaudeHookManagementRows() {
      const manageHooksEnabled = !!(
        state.snapshot && state.snapshot.manageClaudeHooksAutomatically
      );
      const manageRow = helpers.buildSwitchRow({
        key: "manageClaudeHooksAutomatically",
        labelKey: "rowManageClaudeHooks",
        descKey: "rowManageClaudeHooksDesc",
        onToggle: ({ nextRaw }) => confirmDisableClaudeHookManagement(nextRaw),
      });
      manageRow.classList.add("row-sub");
      helpers.attachDescriptionDisclosure(manageRow);
      const autoStartRow = helpers.buildSwitchRow({
        key: "autoStartWithClaude",
        labelKey: "rowStartWithClaude",
        descKey: "rowStartWithClaudeDesc",
        descExtraKey: manageHooksEnabled ? null : "rowStartWithClaudeDisabledDesc",
        disabled: !manageHooksEnabled,
      });
      autoStartRow.classList.add("row-sub");
      helpers.attachDescriptionDisclosure(autoStartRow);
      return [manageRow, autoStartRow, ...buildClaudeConfigDirRows()];
    }

    function refreshClaudeConfigDirs() {
      if (claudeConfigDirsLoading) return Promise.resolve();
      if (!window.settingsAPI || typeof window.settingsAPI.getClaudeConfigDirs !== "function") {
        return Promise.resolve();
      }
      claudeConfigDirsLoading = true;
      return Promise.resolve(window.settingsAPI.getClaudeConfigDirs())
        .then((result) => {
          // A failed read still settles to a list, or every render would refetch.
          claudeConfigDirs =
            result && result.status === "ok" && Array.isArray(result.dirs)
              ? result.dirs
              : claudeConfigDirs || [];
        })
        .catch(() => {
          claudeConfigDirs = claudeConfigDirs || [];
        })
        .finally(() => {
          claudeConfigDirsLoading = false;
          ops.requestRender({ content: true });
        });
    }

    async function runClaudeConfigDirCommand(action, payload, button) {
      if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") {
        ops.showToast(t("toastSaveFailed") + "settings API unavailable", { error: true });
        return null;
      }
      if (button) helpers.setButtonState(button, { pending: true });
      try {
        const result = await window.settingsAPI.command(action, payload);
        if (!result || result.status !== "ok") {
          ops.showToast(t("toastSaveFailed") + ((result && result.message) || "unknown error"), {
            error: true,
          });
          return result;
        }
        return result;
      } catch (err) {
        ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
        return null;
      } finally {
        if (button && button.isConnected) helpers.setButtonState(button, { pending: false });
        await refreshClaudeConfigDirs();
      }
    }

    async function addPickedClaudeConfigDir(button) {
      if (!window.settingsAPI || typeof window.settingsAPI.pickClaudeConfigDir !== "function") {
        ops.showToast(t("toastSaveFailed") + "folder picker unavailable", { error: true });
        return;
      }
      const picked = await window.settingsAPI.pickClaudeConfigDir();
      if (!picked || picked.status === "cancel") return;
      if (picked.status !== "ok" || typeof picked.path !== "string" || !picked.path) {
        ops.showToast(
          t("toastSaveFailed") + ((picked && picked.message) || "folder picker failed"),
          {
            error: true,
          }
        );
        return;
      }
      const result = await runClaudeConfigDirCommand(
        "addClaudeConfigDir",
        { dir: picked.path },
        button
      );
      if (result && result.status === "ok" && !result.noop) {
        ops.showToast(
          t(result.installed ? "toastClaudeConfigDirAdded" : "toastClaudeConfigDirListed")
        );
      }
    }

    function buildClaudeConfigDirRows() {
      if (claudeConfigDirs === null) refreshClaudeConfigDirs();
      const dirs = Array.isArray(claudeConfigDirs) ? claudeConfigDirs : [];

      const headerParts = helpers.buildSettingRow({
        labelKey: "rowClaudeConfigDirs",
        descriptionKey: "rowClaudeConfigDirsDesc",
        className: "row-sub claude-config-dirs-row",
      });
      const addButton = helpers.buildButton({
        labelKey: "claudeConfigDirAdd",
        size: "compact",
        className: "claude-config-dir-add",
      });
      addButton.addEventListener("click", () => addPickedClaudeConfigDir(addButton));
      headerParts.controlElement.appendChild(addButton);
      helpers.attachDescriptionDisclosure(headerParts.element);

      return [headerParts.element, ...dirs.map(buildClaudeConfigDirRow)];
    }

    function buildClaudeConfigDirRow(entry) {
      const descParts = [entry.primary ? t("claudeConfigDirPrimary") : null];
      if (entry.exists === false) descParts.push(t("claudeConfigDirMissing"));
      const rowParts = helpers.buildSettingRow({
        label: entry.dir,
        description: descParts.filter(Boolean).join(" · ") || null,
        className: "row-sub claude-config-dir-row",
        controlClassName: "claude-config-dir-control",
      });
      rowParts.labelElement.classList.add("claude-config-dir-path");
      rowParts.labelElement.title = entry.dir;

      const input = helpers.buildTextInput({
        type: "text",
        size: "compact",
        value: entry.label || "",
        placeholder: t("claudeConfigDirLabelPlaceholder"),
        spellcheck: false,
        ariaLabel: t("claudeConfigDirLabelAria").replace("{dir}", entry.dir),
        stopPropagation: true,
        onEnter: () => input.blur(),
      });
      input.maxLength = 24;
      input.addEventListener("change", () => {
        runClaudeConfigDirCommand("setClaudeConfigDirLabel", {
          dir: entry.dir,
          label: input.value,
        });
      });
      rowParts.controlElement.appendChild(input);

      if (!entry.primary) {
        const removeButton = helpers.buildButton({
          labelKey: "claudeConfigDirRemove",
          tone: "danger",
          size: "compact",
          className: "claude-config-dir-remove",
          ariaLabel: t("claudeConfigDirRemoveAria").replace("{dir}", entry.dir),
        });
        removeButton.addEventListener("click", async () => {
          if (typeof helpers.showSettingsConfirmModal === "function") {
            const actionId = await helpers.showSettingsConfirmModal({
              title: t("claudeConfigDirRemoveConfirmTitle"),
              detail: t("claudeConfigDirRemoveConfirmDetail").replace("{dir}", entry.dir),
              actions: [
                {
                  id: "cancel",
                  label: t("claudeConfigDirRemoveCancel"),
                  tone: "neutral",
                  defaultFocus: true,
                },
                {
                  id: "remove",
                  label: t("claudeConfigDirRemoveConfirmAction"),
                  tone: "danger",
                },
              ],
            });
            if (actionId !== "remove") return;
          }
          const result = await runClaudeConfigDirCommand(
            "removeClaudeConfigDir",
            { dir: entry.dir },
            removeButton
          );
          if (result && result.status === "ok" && !result.noop) {
            ops.showToast(t("toastClaudeConfigDirRemoved"));
          }
        });
        rowParts.controlElement.appendChild(removeButton);
      }
      return rowParts.element;
    }

    // Failure reasons a Repair run can actually resolve; anything else needs
    // manual inspection, so promising a Fix would be misleading.
    const DSH_REPAIRABLE_FAILURE_REASONS = new Set([
      "plugin-disabled-in-dsh",
      "repair-pending",
      "inspection-required",
    ]);

    function dshNoticeProfileLabel(profile) {
      return t(profile === "desktop" ? "dshNoticeProfileDesktop" : "dshNoticeProfileWeb");
    }

    function dshNoticeBody(notice) {
      switch (notice.kind) {
        case "restart-required":
          return t("dshNoticeRestartRequired");
        case "first-install":
          return t("dshNoticeFirstInstall");
        case "manual-command":
          return t("dshNoticeManualCommand");
        case "failed-target": {
          if (notice.reason === "generation-conflict") return t("dshNoticeGenerationConflict");
          const message = notice.message == null ? "" : String(notice.message);
          const key =
            notice.operation === "uninstall"
              ? "dshNoticeUninstallFailed"
              : "dshNoticeInstallFailed";
          let body = fillTemplate(t(key), { message });
          if (DSH_REPAIRABLE_FAILURE_REASONS.has(notice.reason)) {
            body = `${body} ${t("dshNoticeOpenDoctor").replace("{fix}", t("doctorFix"))}`;
          }
          return body;
        }
        default:
          return "";
      }
    }

    function buildDshNoticeActions(container, notice) {
      const actions = document.createElement("div");
      actions.className = "agent-dsh-notice-actions";
      if (notice.kind === "manual-command") {
        const copy = helpers.buildButton({
          labelKey: "dshNoticeCopy",
          size: "compact",
          className: "agent-dsh-notice-copy",
        });
        copy.addEventListener("click", (ev) => {
          ev.stopPropagation();
          copyDshNoticeCommands(notice, copy);
        });
        actions.appendChild(copy);
      }
      const ack = helpers.buildButton({
        labelKey: "dshNoticeAcknowledge",
        size: "compact",
        className: "agent-dsh-notice-ack",
      });
      ack.addEventListener("click", (ev) => {
        ev.stopPropagation();
        acknowledgeDshNoticeRow(container, notice, ack);
      });
      actions.appendChild(ack);
      return actions;
    }

    function buildDshNoticeRow(container, notice) {
      const row = document.createElement("div");
      row.className = "agent-dsh-notice";
      row.setAttribute("data-kind", notice.kind);
      row.setAttribute("data-profile", notice.profile);
      const line = document.createElement("div");
      line.className = "agent-dsh-notice-line";
      line.textContent = fillTemplate(t("dshNoticeLine"), {
        profile: dshNoticeProfileLabel(notice.profile),
        text: dshNoticeBody(notice),
      });
      row.appendChild(line);
      if (notice.kind === "manual-command") {
        const commands = document.createElement("pre");
        commands.className = "agent-dsh-notice-commands";
        commands.textContent = (notice.commands || []).join("\n");
        row.appendChild(commands);
      }
      row.appendChild(buildDshNoticeActions(container, notice));
      container.appendChild(row);
    }

    // Copy-only by design: the command mutates the user's DSH install, so Clawd
    // hands it over instead of running it.
    async function copyDshNoticeCommands(notice, button) {
      helpers.setButtonState(button, { pending: true });
      try {
        if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
          throw new Error("clipboard unavailable");
        }
        await navigator.clipboard.writeText((notice.commands || []).join("\n"));
        ops.showToast(t("dshNoticeCopied"));
      } catch (err) {
        ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
      } finally {
        helpers.setButtonState(button, { pending: false });
      }
    }

    async function acknowledgeDshNoticeRow(container, notice, button) {
      helpers.setButtonState(button, { pending: true });
      try {
        const result = await window.settingsAPI.acknowledgeDshNotice(notice.profile, notice.id);
        if (!result || result.status !== "ok")
          throw new Error((result && result.message) || "acknowledge failed");
        await refreshDshNotices(container);
      } catch (err) {
        ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
        helpers.setButtonState(button, { pending: false });
      }
    }

    async function refreshDshNotices(container) {
      // The initial fetch starts while the row is still detached, so only the
      // response is gated on the container still being on the page.
      if (!container) return;
      const seq = String(++dshNoticesRequestSeq);
      container.dataset.dshNoticeSeq = seq;
      try {
        const result = await window.settingsAPI.getDshNotices();
        if (container.isConnected === false) return;
        if (container.dataset.dshNoticeSeq !== seq) return;
        const notices = result && Array.isArray(result.notices) ? result.notices : [];
        container.textContent = "";
        for (const notice of notices) buildDshNoticeRow(container, notice);
      } catch {
        // Keep whatever is already shown; a transient IPC failure is not a row.
      }
    }

    function refreshMountedDshNotices() {
      for (const container of [...dshNoticeContainers]) {
        if (container.isConnected === false) {
          dshNoticeContainers.delete(container);
          continue;
        }
        refreshDshNotices(container);
      }
    }

    function buildDshNotices(agent, text) {
      if (agent.custom || agent.id !== "deepseek-harness") return;
      const container = document.createElement("div");
      container.className = "agent-dsh-notices";
      text.appendChild(container);
      dshNoticeContainers.add(container);
      refreshDshNotices(container);
    }

    function buildAgentInstallSkippedNotices(agent, text) {
      if (!agent || agent.custom || !agent.id) return;
      const container = document.createElement("div");
      container.className = "agent-install-skipped-notices";
      text.appendChild(container);
      // Replacing by agent id keeps only the latest row container across renders.
      installSkippedNoticeContainers.set(agent.id, container);
      renderSkippedInstallNotice(container, agent.id);
    }

    // Card header: name + one status sentence + exactly one control. Connected
    // cards keep their master switch; unintegrated cards get only Install. The
    // control choice follows categorizeAgentsForSections: connected vs not.

    function isAgentHintActionPending() {
      return agentHintActionPending;
    }

    return {
      INSTALL_HINT_CONFIDENCES,
      isAgentHintActionPending,
      recordSkippedInstall,
      clearAgentInstallSkipped,
      refreshInstallationHints,
      resetMissingInstallDismissals,
      resetRestoredCleanupDismissals,
      buildAgentCleanupHintBanner,
      installRecommendedHints,
      buildClaudeHookManagementRows,
      refreshMountedDshNotices,
      buildDshNotices,
      buildAgentInstallSkippedNotices,
    };
  }

  root.ClawdSettingsTabAgentsNoticesClaude = { create };
})(globalThis);
