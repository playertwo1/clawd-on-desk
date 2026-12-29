"use strict";

(function initSettingsTabAgentsCustomWslCodex(root) {
  function create(deps) {
    const {
      state,
      runtime,
      readers,
      helpers,
      ops,
      t,
      recordSkippedInstall,
      clearAgentInstallSkipped,
      refreshInstallationHints,
      refreshMountedDshNotices,
    } = deps;

    const CUSTOM_TOOL_SCAN_STATUS_MIN_MS = 1200;
    const permissionModePending = new Set();

    function buildCustomToolsSection() {
      const row = document.createElement("div");
      row.className = "row-sub custom-tool-discovery-row";
      const text = document.createElement("div");
      text.className = "row-text";
      const label = document.createElement("span");
      label.className = "row-label";
      label.textContent = t("customToolDiscoveryTitle");
      const desc = document.createElement("span");
      desc.className = "row-desc";
      desc.textContent = t("rowCustomToolsDiscoveryPathsDesc");
      text.appendChild(label);
      text.appendChild(desc);
      row.appendChild(text);

      const control = document.createElement("div");
      control.className = "custom-tool-discovery-control custom-tool-discovery-actions";
      const addButton = helpers.buildButton({
        labelKey: "customToolManualAdd",
        size: "compact",
        className: "custom-tool-path-picker",
      });
      addButton.addEventListener("click", () => addPickedCustomDiscoveryPath(addButton));
      control.appendChild(addButton);
      row.appendChild(control);
      const rows = [row, ...buildCustomToolResultRows()];
      // No section title: the subtab pill already names this half of the tab.
      const section = helpers.buildSection("", rows);
      section.classList.add("agent-custom-tools-section");
      return section;
    }

    function buildWslScanControl() {
      const hints = runtime.agentInstallationHints;
      const wslDistros = hints && Array.isArray(hints.wslDistros) ? hints.wslDistros : [];
      const wslPending = !!(hints && hints.wslPending);
      const wslSupported = !!(hints && hints.wslSupported);
      if (!(wslSupported || wslDistros.length > 0 || wslPending)) return null;

      const control = document.createElement("div");
      control.className = "custom-tool-wsl-scan";
      const scanButton = helpers.buildButton({
        labelKey: "agentInstanceScanWsl",
        size: "compact",
        className: "agent-instance-scan-btn",
        title: t("agentInstanceScanWslDesc"),
      });
      scanButton.addEventListener("click", async () => {
        helpers.setButtonState(scanButton, {
          pending: true,
          labelKey: "agentInstanceScanning",
        });
        try {
          if (ops && typeof ops.fetchAgentInstallationHints === "function") {
            await ops.fetchAgentInstallationHints({ refreshWsl: true });
          }
          ops.requestRender({ content: true });
        } catch (err) {
          console.warn("WSL scan failed:", err && err.message);
        } finally {
          helpers.setButtonState(scanButton, {
            pending: false,
            labelKey: "agentInstanceScanWsl",
          });
        }
      });
      control.appendChild(scanButton);

      if (wslPending) {
        const status = document.createElement("span");
        status.className = "agent-scan-status";
        status.textContent = t("agentInstanceScanning") + "...";
        control.appendChild(status);
      }
      return control;
    }

    function getCustomToolScanStatusText() {
      if (runtime.agentInstallationHintsPending) return t("customToolScanStatusScanning");
      const checkedAt = runtime.agentInstallationHints && runtime.agentInstallationHints.checkedAt;
      if (!Number.isFinite(checkedAt)) return t("customToolScanStatusIdle");
      let time = new Date(checkedAt).toLocaleTimeString();
      try {
        time = new Intl.DateTimeFormat((state.snapshot && state.snapshot.lang) || "en", {
          hour: "2-digit",
          minute: "2-digit",
        }).format(new Date(checkedAt));
      } catch {}
      return t("customToolScanStatusComplete").replace("{time}", time);
    }

    async function addPickedCustomDiscoveryPath(button) {
      if (!window.settingsAPI || typeof window.settingsAPI.pickAgentDiscoveryPath !== "function") {
        ops.showToast(t("toastSaveFailed") + "path picker unavailable", { error: true });
        return;
      }
      if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") {
        ops.showToast(t("toastSaveFailed") + "settings API unavailable", { error: true });
        return;
      }
      const labelElement = button.querySelector(".settings-button-label");
      const originalLabel = labelElement ? labelElement.textContent : "";
      helpers.setButtonState(button, {
        pending: true,
        labelKey: "customToolScanStatusScanning",
      });
      try {
        const result = await window.settingsAPI.pickAgentDiscoveryPath("directory");
        if (!result || result.status === "cancel") return;
        if (result.status !== "ok" || typeof result.path !== "string" || !result.path) {
          ops.showToast(
            t("toastSaveFailed") + ((result && result.message) || "path picker failed"),
            {
              error: true,
            }
          );
          return;
        }
        const paths = readers.readAgentCustomDiscoveryPaths("custom").slice();
        if (!paths.includes(result.path)) paths.push(result.path);
        const response = await window.settingsAPI.command("setAgentCustomDiscoveryPaths", {
          agentId: "custom",
          value: paths,
        });
        if (!response || response.status !== "ok") {
          throw new Error((response && response.message) || "failed to save discovery path");
        }
        if (ops && typeof ops.fetchAgentInstallationHints === "function") {
          await ops.fetchAgentInstallationHints({ force: true });
        }
        ops.requestRender({ content: true });
      } catch (err) {
        ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
      } finally {
        helpers.setButtonState(button, {
          pending: false,
          label: originalLabel,
        });
      }
    }

    function buildCustomToolResultRows() {
      const configuredPaths = readers.readAgentCustomDiscoveryPaths("custom");
      const results =
        typeof readers.readCustomToolDetectionResults === "function"
          ? readers.readCustomToolDetectionResults()
          : [];
      if (configuredPaths.length === 0 && results.length === 0) return [];
      if (results.length === 0) {
        return configuredPaths.map((path) =>
          buildCustomToolResultRow({
            path,
            detectedInstalled: null,
          })
        );
      }
      return results.map(buildCustomToolResultRow);
    }

    function getCustomToolResultStatusText(result) {
      if (result.detectedInstalled === true) return t("customToolNotRecognized");
      if (result.detectedInstalled === false) return t("customToolDetectionMissing");
      return t("customToolDetectionPending");
    }

    function buildCustomToolResultRow(result) {
      const row = document.createElement("div");
      // `.row` so the path and its action share one line, like every other row.
      row.className = "row row-sub custom-tool-result-row";
      row.classList.toggle("custom-tool-result-found", result.detectedInstalled === true);
      row.classList.toggle("custom-tool-result-missing", result.detectedInstalled === false);

      const text = document.createElement("div");
      text.className = "row-text";
      const label = document.createElement("span");
      label.className = "row-label";
      if (result.application) {
        label.textContent = result.application.name;
      } else {
        // Raw path, not a name — mono + truncated, with the full value on hover.
        label.classList.add("custom-tool-result-path");
        label.textContent = result.path || "";
        if (result.path) label.title = result.path;
      }
      text.appendChild(label);
      const desc = document.createElement("span");
      desc.className = "row-desc custom-tool-result-detail";
      // result.detail is an untranslated detector string that restates the
      // status, so unrecognized paths explain themselves here instead — one
      // sentence, one language, no trailing badge repeating it.
      desc.textContent = result.application
        ? `${result.application.executablePath} · ${result.application.id}`
        : getCustomToolResultStatusText(result);
      text.appendChild(desc);
      row.appendChild(text);

      if (result.application) {
        const status = result.application.added
          ? document.createElement("span")
          : helpers.buildButton({
              labelKey: "customToolAdd",
              tone: "accent",
              size: "compact",
              className: "custom-tool-add",
            });
        if (result.application.added) {
          status.className = "custom-tool-result-status";
          status.textContent = t("customToolAdded");
        } else {
          status.addEventListener("click", () => addCustomApplication(result, status));
        }
        row.appendChild(status);
      }
      if (result.path) {
        const removePathButton = helpers.buildButton({
          labelKey: "customToolRemovePath",
          tone: "danger",
          size: "compact",
          className: "custom-tool-remove-path",
          ariaLabel: t("customToolRemovePathAria").replace("{path}", result.path),
        });
        removePathButton.addEventListener("click", () =>
          removeCustomDiscoveryPath(result.path, removePathButton)
        );
        row.appendChild(removePathButton);
      }
      return row;
    }

    async function removeCustomDiscoveryPath(pathToRemove, button) {
      if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") return;
      if (typeof helpers.showSettingsConfirmModal === "function") {
        const actionId = await helpers.showSettingsConfirmModal({
          title: t("customToolRemovePathConfirmTitle"),
          detail: t("customToolRemovePathConfirmDetail").replace("{path}", pathToRemove),
          actions: [
            {
              id: "cancel",
              label: t("customToolRemovePathCancel"),
              tone: "neutral",
              defaultFocus: true,
            },
            {
              id: "remove",
              label: t("customToolRemovePathConfirmAction"),
              tone: "danger",
            },
          ],
        });
        if (actionId !== "remove") return;
      }
      helpers.setButtonState(button, { pending: true });
      try {
        const paths = readers
          .readAgentCustomDiscoveryPaths("custom")
          .filter((entry) => entry !== pathToRemove);
        const response = await window.settingsAPI.command("setAgentCustomDiscoveryPaths", {
          agentId: "custom",
          value: paths,
        });
        if (!response || response.status !== "ok") {
          throw new Error((response && response.message) || "failed to remove discovery path");
        }
        if (ops && typeof ops.fetchAgentInstallationHints === "function") {
          await ops.fetchAgentInstallationHints({ force: true });
        }
        ops.showToast(t("toastCustomToolPathRemoved"));
        ops.requestRender({ content: true });
      } catch (err) {
        helpers.setButtonState(button, { pending: false });
        ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
      }
    }

    async function refreshCustomAgentUi() {
      if (window.settingsAPI && typeof window.settingsAPI.listAgents === "function") {
        const list = await window.settingsAPI.listAgents();
        if (ops && typeof ops.applyAgentMetadata === "function") ops.applyAgentMetadata(list);
        else runtime.agentMetadata = Array.isArray(list) ? list : [];
      }
      if (ops && typeof ops.fetchAgentInstallationHints === "function") {
        await ops.fetchAgentInstallationHints({ force: true });
      }
      ops.requestRender({ content: true });
    }

    async function addCustomApplication(result, button) {
      helpers.setButtonState(button, { pending: true });
      try {
        const response = await window.settingsAPI.command("addCustomApplication", {
          path: result.path,
        });
        if (!response || response.status !== "ok")
          throw new Error((response && response.message) || "add failed");
        ops.showToast(t("customToolAdded"));
        // The AI is now a connected agent, so land the user where it appears
        // and where its toggles live.
        runtime.agentsSubtab = "connected";
        await refreshCustomAgentUi();
      } catch (err) {
        ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
        helpers.setButtonState(button, { pending: false });
      }
    }

    function formatCustomAgentActivity(lastStateEvent) {
      return lastStateEvent && Number.isFinite(lastStateEvent.timestamp)
        ? t("customAgentLastState")
            .replace("{event}", lastStateEvent.eventType || "state")
            .replace("{time}", new Date(lastStateEvent.timestamp).toLocaleTimeString())
        : t("customAgentWaiting");
    }

    function applyAgentActivity(payload) {
      if (!payload || typeof payload.agentId !== "string" || !Number.isFinite(payload.timestamp))
        return false;
      const index = (runtime.agentMetadata || []).findIndex(
        (agent) => agent && agent.custom === true && agent.id === payload.agentId
      );
      if (index < 0) return false;
      const lastStateEvent = {
        timestamp: payload.timestamp,
        eventType: typeof payload.eventType === "string" ? payload.eventType : null,
      };
      runtime.agentMetadata[index] = {
        ...runtime.agentMetadata[index],
        lastStateEvent,
      };
      if (state.activeTab !== "agents") return true;
      const content = document.getElementById("content");
      if (!content || typeof content.querySelectorAll !== "function") return true;
      for (const element of content.querySelectorAll(".custom-agent-activity")) {
        if (element.dataset && element.dataset.agentId === payload.agentId) {
          element.textContent = formatCustomAgentActivity(lastStateEvent);
        }
      }
      return true;
    }

    // ── WSL instance rows ─────────────────────────────────────────────

    function getWslAgentInstances(agentId) {
      const hints = runtime.agentInstallationHints;
      if (!hints || !Array.isArray(hints.wslAgents)) return [];
      return hints.wslAgents.filter(
        (entry) => entry && entry.agentId === agentId && entry.detectedInstalled === true
      );
    }

    function buildAgentInstanceRows(agent) {
      const rows = [];
      const wslInstances = getWslAgentInstances(agent.id);
      if (wslInstances.length === 0) return rows;

      for (const inst of wslInstances) {
        rows.push(buildWslInstanceRow(agent, inst));
      }
      return rows;
    }

    function buildWslInstanceRow(agent, wslEntry) {
      const row = document.createElement("div");
      row.className = "row row-sub agent-instance-row";

      const text = document.createElement("div");
      text.className = "row-text";

      const label = document.createElement("span");
      label.className = "row-label";
      label.textContent = `WSL: ${wslEntry.distro}`;
      text.appendChild(label);

      const hasIntegrationEvidence = Object.hasOwn(wslEntry, "integrationFilesPresent");

      function refreshWslHints() {
        if (typeof ops.fetchAgentInstallationHints !== "function") return;
        ops
          .fetchAgentInstallationHints({ refreshWsl: true })
          .then(() => {
            ops.requestRender({ content: true });
          })
          .catch(() => {
            // DOM may be torn down if the user navigated away before refresh.
          });
      }

      // Distro-level marker: hook files are present AND claude-code's
      // settings.json references them (hooksDeployed = DEPFILE && DEPREG).
      // Not per-agent pairing truth — that would require inspecting each
      // agent's config inside WSL — but enough to show Pair took effect and
      // to go dark after a claude-code Unpair.
      if (!hasIntegrationEvidence && wslEntry.hooksDeployed) {
        const deployed = document.createElement("span");
        deployed.className = "agent-instance-deployed";
        deployed.textContent = t("agentInstanceDeployedBadge");
        label.appendChild(deployed);
      }

      const desc = document.createElement("span");
      desc.className = "row-desc";
      desc.textContent = wslEntry.wslParentDir || "";
      text.appendChild(desc);

      row.appendChild(text);

      const ctrl = document.createElement("div");
      ctrl.className = "row-control";

      const button = helpers.buildButton({
        labelKey: "agentInstancePair",
        size: "compact",
        className: "agent-instance-action",
        title: `WSL: ${wslEntry.distro}`,
      });
      button.addEventListener("click", async () => {
        helpers.setButtonState(button, {
          pending: true,
          labelKey: "agentInstancePairing",
        });
        try {
          if (window.settingsAPI && typeof window.settingsAPI.command === "function") {
            const result = await window.settingsAPI.command("deployToWsl", {
              agentId: agent.id,
              distro: wslEntry.distro,
            });
            if (result && result.status === "ok") {
              const warnings = [];
              if (typeof result.warning === "string" && result.warning)
                warnings.push(result.warning);
              if (result.wslConnectivity === false) {
                // Hooks installed, but the distro cannot reach Clawd (NAT
                // networking) — sessions would silently never appear.
                warnings.push(t("agentInstancePairedNoConnectivity"));
              }
              if (warnings.length) {
                ops.showToast(warnings.join("\n"), { error: true });
              } else {
                ops.showToast(result.message || t("agentInstancePaired"));
              }
            } else {
              const msg = (result && result.message) || "WSL deploy failed";
              ops.showToast(msg, { error: true });
            }
          }
        } catch (err) {
          ops.showToast(String(err && err.message ? err.message : err), { error: true });
        } finally {
          // Refresh after both success and failure: an installer can leave
          // managed files that the user must be able to Unpair/repair.
          refreshWslHints();
          helpers.setButtonState(button, {
            pending: false,
            labelKey: "agentInstancePair",
          });
        }
      });
      ctrl.appendChild(button);

      // Asset-backed integrations provide per-agent cleanup evidence. Only
      // legacy persistent-hook agents fall back to the distro-level shared
      // hooksFilesPresent marker; an explicit false/null must never inherit a
      // Claude pairing and expose a fake Unpair action.
      const canUnpair = hasIntegrationEvidence
        ? wslEntry.integrationFilesPresent === true
        : wslEntry.hooksFilesPresent === true;
      if (canUnpair) {
        const unpairBtn = helpers.buildButton({
          labelKey: "agentInstanceUnpair",
          size: "compact",
          className: "agent-instance-action",
          title: `WSL: ${wslEntry.distro}`,
        });
        unpairBtn.addEventListener("click", async () => {
          helpers.setButtonState(unpairBtn, {
            pending: true,
            labelKey: "agentInstanceUnpairing",
          });
          try {
            if (window.settingsAPI && typeof window.settingsAPI.command === "function") {
              const result = await window.settingsAPI.command("removeFromWsl", {
                agentId: agent.id,
                distro: wslEntry.distro,
              });
              if (result && result.status === "ok") {
                ops.showToast(
                  result.warning || result.message || t("agentInstanceUnpaired"),
                  result.warning ? { error: true } : undefined
                );
              } else {
                ops.showToast((result && result.message) || "WSL unpair failed", { error: true });
              }
            }
          } catch (err) {
            ops.showToast(String(err && err.message ? err.message : err), { error: true });
          } finally {
            refreshWslHints();
            helpers.setButtonState(unpairBtn, {
              pending: false,
              labelKey: "agentInstanceUnpair",
            });
          }
        });
        ctrl.appendChild(unpairBtn);
      }

      row.appendChild(ctrl);

      return row;
    }

    function computeAgentSubSwitchDisabled(
      agentId,
      flag,
      permissionMode = readers.readAgentPermissionMode(agentId)
    ) {
      if (flag === "enabled") return false;
      const masterOn = readers.readAgentFlagValue(agentId, "enabled");
      if (!masterOn) return true;
      if (agentId === "codex" && flag === "nativeNotificationSoundEnabled") {
        return permissionMode !== "auto";
      }
      // Subagent sub-gate sits under the permission switch: pointless to toggle
      // while the parent permission gate already suppresses every CC bubble.
      if (flag === "subagentPermissionsEnabled") {
        return !readers.readAgentFlagValue(agentId, "permissionsEnabled");
      }
      return false;
    }

    function buildCodexApprovalRoutingRow() {
      const parts = helpers.buildSettingRow({
        labelKey: "rowCodexApprovalRouting",
        descriptionKey: "rowCodexApprovalRoutingAutoDesc",
        className: "row-sub codex-approval-routing-row",
      });
      const syncMode = (mode) => {
        parts.descriptionElement.textContent = t(
          mode === "intercept"
            ? "rowCodexApprovalRoutingInterceptDesc"
            : "rowCodexApprovalRoutingAutoDesc"
        );
      };
      syncMode(readers.readAgentPermissionMode("codex"));
      // Keep approval routing visible so users can understand where to respond
      // without opening an extra disclosure.
      return { row: parts.element, syncMode };
    }

    function buildCodexInterceptApprovalsRow(agent, syncApprovalRouting) {
      const parts = helpers.buildSettingRow({
        labelKey: "rowCodexInterceptApprovals",
        descriptionKey: "rowCodexInterceptApprovalsDesc",
        className: "row-sub",
      });
      const control = helpers.buildSwitch({
        checked: readers.readAgentPermissionMode(agent.id) === "intercept",
        disabled: computeAgentSubSwitchDisabled(agent.id, "permissionMode"),
        pending: permissionModePending.has(agent.id),
        ariaLabelledBy: parts.labelElement.id,
        ariaDescribedBy: parts.descriptionElement.id,
        stopPropagation: true,
        async onToggle({ nextChecked }) {
          if (permissionModePending.has(agent.id)) return;
          permissionModePending.add(agent.id);
          control.setState({ checked: nextChecked, pending: true });
          const snapshotBeforeSave = state.snapshot;
          const nextMode = nextChecked ? "intercept" : "auto";
          let saved = false;
          // Failure settles all mode displays from the snapshot.
          // Success without a newer snapshot settles them from the optimistic mode.
          // Success with a newer snapshot settles them from that snapshot.
          // Reference equality relies on settings-ui-core.js replacing state.snapshot on each update.
          try {
            const result = await window.settingsAPI.command("setAgentPermissionMode", {
              agentId: agent.id,
              mode: nextMode,
            });
            saved = !!(result && result.status === "ok");
            if (!saved) {
              ops.showToast(
                t("toastSaveFailed") + ((result && result.message) || "unknown error"),
                {
                  error: true,
                }
              );
            }
          } catch (err) {
            ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
          } finally {
            permissionModePending.delete(agent.id);
            // The card may have been rebuilt while saving. Settle the currently
            // mounted switch so it does not stay busy after the old one is gone.
            const mounted = state.mountedControls.agentPermissionModes.get(agent.id);
            const mode =
              saved && state.snapshot === snapshotBeforeSave
                ? nextMode
                : readers.readAgentPermissionMode(agent.id);
            mounted?.syncMode(mode);
          }
        },
      });
      function syncMode(mode) {
        control.setState({
          checked: mode === "intercept",
          disabled: computeAgentSubSwitchDisabled(agent.id, "permissionMode"),
          pending: permissionModePending.has(agent.id),
        });
        syncApprovalRouting(mode);
        const soundSwitch = state.mountedControls.agentSwitches.get(
          readers.agentSwitchStateId(agent.id, "nativeNotificationSoundEnabled")
        );
        soundSwitch?.syncDisabledState(
          computeAgentSubSwitchDisabled(agent.id, "nativeNotificationSoundEnabled", mode)
        );
      }

      control.element.setAttribute("data-settings-focus-key", "codex-intercept-approvals");
      parts.controlElement.appendChild(control.element);
      state.mountedControls.agentPermissionModes.set(agent.id, {
        row: parts.element,
        control,
        agentId: agent.id,
        syncMode,
        syncFromSnapshot() {
          syncMode(readers.readAgentPermissionMode(agent.id));
        },
      });
      helpers.attachDescriptionDisclosure(parts.element);
      return parts.element;
    }

    function syncAgentSwitchDisabledState(meta, disabled) {
      meta.disabled = !!disabled;
      meta.control.setState({ disabled: !!disabled });
    }

    function syncAgentIntegrationAction(meta) {
      if (!meta || !meta.button) return;
      const installed = readers.readAgentIntegrationInstalled(meta.agentId);
      helpers.setButtonState(meta.button, {
        disabled: false,
        pending: false,
        labelKey: installed ? "agentIntegrationUninstall" : "agentIntegrationInstall",
      });
      meta.button.setAttribute(
        "aria-label",
        t(installed ? "agentIntegrationUninstall" : "agentIntegrationInstall")
      );
      // The card header status line is the only other place that mirrors the
      // installed flag, so an install/uninstall result has to recompute it too.
      state.mountedControls.agentStatusLines.get(meta.agentId)?.sync();
    }

    function buildAgentIntegrationActionButton(agent, { tone } = {}) {
      const button = helpers.buildButton({
        tone,
        size: "compact",
        className: "agent-integration-action",
      });
      const meta = {
        button,
        agentId: agent.id,
      };
      meta.syncFromSnapshot = () => syncAgentIntegrationAction(meta);
      syncAgentIntegrationAction(meta);
      button.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        if (button.disabled) return;
        const installed = readers.readAgentIntegrationInstalled(agent.id);
        const command = installed ? "uninstallAgentIntegration" : "installAgentIntegration";
        if (installed) {
          const actionId = await helpers.showSettingsConfirmModal({
            title: t("agentIntegrationUninstallConfirmTitle"),
            detail: t("agentIntegrationUninstallConfirm"),
            actions: [
              {
                id: "cancel",
                label: t("agentIntegrationUninstallCancel"),
                tone: "neutral",
                defaultFocus: true,
              },
              { id: "uninstall", label: t("agentIntegrationUninstall"), tone: "danger" },
            ],
          });
          if (actionId !== "uninstall") return;
        }
        helpers.setButtonState(button, {
          pending: true,
          labelKey: "agentIntegrationWorking",
        });
        window.settingsAPI
          .command(command, { agentId: agent.id })
          .then((result) => {
            if (result && result.status === "skipped") {
              const feedback = recordSkippedInstall(agent, result);
              ops.showToast(feedback.toast, { ttl: 5000 });
              refreshInstallationHints();
              syncAgentIntegrationAction(meta);
              return;
            }
            if (!result || result.status !== "ok") {
              clearAgentInstallSkipped(agent.id);
              const msg = (result && result.message) || "unknown error";
              ops.showToast(t("toastSaveFailed") + msg, { error: true });
              syncAgentIntegrationAction(meta);
              return;
            }
            clearAgentInstallSkipped(agent.id);
            const key = installed
              ? "toastAgentIntegrationUninstalled"
              : "toastAgentIntegrationInstalled";
            ops.showToast(t(key));
            refreshInstallationHints();
          })
          .catch((err) => {
            clearAgentInstallSkipped(agent.id);
            ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
          })
          .finally(() => {
            syncAgentIntegrationAction(meta);
            // Install/uninstall rewrites the notices; refresh the DSH row whether
            // the command succeeded or failed.
            if (agent.id === "deepseek-harness") refreshMountedDshNotices();
          });
      });
      state.mountedControls.agentIntegrationActions.set(agent.id, meta);
      return button;
    }

    function buildAgentSwitchRow({
      agent,
      flag,
      extraClass,
      disabled = false,
      withSwitch = true,
      buildText,
      buildExtraControls,
    }) {
      const row = document.createElement("div");
      row.className = extraClass ? `row ${extraClass}` : "row";

      const text = document.createElement("div");
      text.className = "row-text";
      buildText(text);
      row.appendChild(text);

      const ctrl = document.createElement("div");
      ctrl.className = "row-control";
      if (typeof buildExtraControls === "function") {
        buildExtraControls(ctrl);
      }
      const stateId = readers.agentSwitchStateId(agent.id, flag);
      const override = state.transientUiState.agentSwitches.get(stateId);
      const committedVisual = readers.readAgentFlagValue(agent.id, flag);
      // Unintegrated discovery cards have no master switch. The intake-only
      // switch lives in the card body and is the only one registered for them,
      // so the header must not claim the switch's label/description ids.
      if (!withSwitch) {
        row.appendChild(ctrl);
        if (extraClass && extraClass.split(/\s+/).includes("row-sub"))
          helpers.attachDescriptionDisclosure(row);
        return row;
      }
      const label = text.querySelector(".row-label");
      const desc = text.querySelector(".row-desc");
      const controlId = `settings-agent-${agent.id}-${flag}`;
      if (label) label.id = `${controlId}-label`;
      if (desc) desc.id = `${controlId}-description`;
      const switchControl = helpers.buildSwitch({
        checked: override ? override.visualOn : committedVisual,
        pending: override ? override.pending : false,
        disabled,
        ariaLabelledBy: label ? label.id : null,
        ariaDescribedBy: desc ? desc.id : null,
        stopPropagation: true,
      });
      const meta = {
        control: switchControl,
        element: switchControl.element,
        agentId: agent.id,
        flag,
        disabled,
        syncDisabledState: (nextDisabled) => syncAgentSwitchDisabledState(meta, nextDisabled),
      };
      state.mountedControls.agentSwitches.set(stateId, meta);
      syncAgentSwitchDisabledState(meta, disabled);
      helpers.attachOptimisticSwitch(switchControl, {
        getCommittedVisual: () => readers.readAgentFlagValue(agent.id, flag),
        getTransientState: () => state.transientUiState.agentSwitches.get(stateId) || null,
        setTransientState: (value) => state.transientUiState.agentSwitches.set(stateId, value),
        clearTransientState: (seq) => {
          const current = state.transientUiState.agentSwitches.get(stateId);
          if (!current || (seq !== undefined && current.seq !== seq)) return;
          state.transientUiState.agentSwitches.delete(stateId);
        },
        invoke: () =>
          window.settingsAPI.command("setAgentFlag", {
            agentId: agent.id,
            flag,
            value: !readers.readAgentFlagValue(agent.id, flag),
          }),
      });
      ctrl.appendChild(switchControl.element);
      row.appendChild(ctrl);
      if (extraClass && extraClass.split(/\s+/).includes("row-sub"))
        helpers.attachDescriptionDisclosure(row);
      return row;
    }

    function buildAgentTextInputRow({
      agentId,
      command,
      labelKey,
      descKey,
      placeholderKey,
      value,
    }) {
      const rowParts = helpers.buildSettingRow({
        labelKey,
        descriptionKey: descKey,
        className: "row-sub agent-text-input-row",
        controlClassName: "agent-text-input-control",
      });
      const row = rowParts.element;
      const ctrl = rowParts.controlElement;
      const input = helpers.buildTextInput({
        type: "text",
        value: typeof value === "function" ? value() : "",
        placeholder: t(placeholderKey),
        spellcheck: false,
        labelledBy: rowParts.labelElement.id,
        describedBy: rowParts.descriptionElement ? rowParts.descriptionElement.id : null,
        stopPropagation: true,
        onEnter: () => input.blur(),
        onInput: (event) => helpers.setTextInputState(event.currentTarget, { invalid: false }),
      });
      input.addEventListener("change", () => {
        saveAgentTextInput(input, { agentId, command });
      });
      ctrl.appendChild(input);
      row._settingsInput = input;
      row._settingsControl = ctrl;
      helpers.attachDescriptionDisclosure(row);
      return row;
    }

    async function saveAgentTextInput(input, { agentId, command }) {
      if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") {
        ops.showToast(t("toastSaveFailed") + "settings API unavailable", { error: true });
        return { status: "error", message: "settings API unavailable" };
      }
      const nextValue = input.value;
      helpers.setTextInputState(input, { pending: true });
      try {
        const result = await window.settingsAPI.command(command, {
          agentId,
          value: nextValue,
        });
        if (!result || result.status !== "ok") {
          const msg = (result && result.message) || "unknown error";
          // A pending field is disabled and cannot take focus; clear it first.
          helpers.setTextInputState(input, { pending: false, invalid: true });
          input.focus();
          ops.showToast(t("toastSaveFailed") + msg, { error: true });
          return result || { status: "error", message: msg };
        }
        helpers.setTextInputState(input, { invalid: false });
        ops.showToast(t("toastAgentCustomSaved"));
        if (
          command === "setAgentCustomDiscoveryPaths" &&
          typeof ops.fetchAgentInstallationHints === "function"
        ) {
          await ops.fetchAgentInstallationHints({ force: true });
        }
        return result;
      } catch (err) {
        helpers.setTextInputState(input, { pending: false, invalid: true });
        input.focus();
        ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
        return { status: "error", message: err && err.message };
      } finally {
        helpers.setTextInputState(input, { pending: false });
      }
    }

    return {
      CUSTOM_TOOL_SCAN_STATUS_MIN_MS,
      buildCustomToolsSection,
      buildWslScanControl,
      getCustomToolScanStatusText,
      refreshCustomAgentUi,
      formatCustomAgentActivity,
      applyAgentActivity,
      buildAgentInstanceRows,
      computeAgentSubSwitchDisabled,
      buildCodexApprovalRoutingRow,
      buildCodexInterceptApprovalsRow,
      buildAgentIntegrationActionButton,
      buildAgentSwitchRow,
      buildAgentTextInputRow,
    };
  }

  root.ClawdSettingsTabAgentsCustomWslCodex = { create };
})(globalThis);
