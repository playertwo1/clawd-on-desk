"use strict";

(function initSettingsTabAgents(root) {
  const { getAgentEventSourceBadgeKey, sortAgentMetadataForSettings } =
    root.ClawdSettingsAgentOrder || {};
  let state = null;
  let runtime = null;
  let readers = null;
  let helpers = null;
  let ops = null;
  let coreRef = null;
  let quotaModule = null;
  let noticesModule = null;
  let customModule = null;

  function applyDeepseekBalanceStatus(status) {
    return quotaModule.applyDeepseekBalanceStatus(status);
  }
  function buildDeepseekBalanceRows() {
    return quotaModule.buildDeepseekBalanceRows();
  }
  function buildKimiQuotaRows() {
    return quotaModule.buildKimiQuotaRows();
  }
  function resetMissingInstallDismissals() {
    return noticesModule.resetMissingInstallDismissals();
  }
  function resetRestoredCleanupDismissals() {
    return noticesModule.resetRestoredCleanupDismissals();
  }
  function buildAgentCleanupHintBanner(hints) {
    return noticesModule.buildAgentCleanupHintBanner(hints);
  }
  function installRecommendedHints(agentIds) {
    return noticesModule.installRecommendedHints(agentIds);
  }
  function buildClaudeHookManagementRows() {
    return noticesModule.buildClaudeHookManagementRows();
  }
  function refreshMountedDshNotices() {
    return noticesModule.refreshMountedDshNotices();
  }
  function buildDshNotices(agent, text) {
    return noticesModule.buildDshNotices(agent, text);
  }
  function buildAgentInstallSkippedNotices(agent, text) {
    return noticesModule.buildAgentInstallSkippedNotices(agent, text);
  }
  function buildCustomToolsSection() {
    return customModule.buildCustomToolsSection();
  }
  function buildWslScanControl() {
    return customModule.buildWslScanControl();
  }
  function getCustomToolScanStatusText() {
    return customModule.getCustomToolScanStatusText();
  }
  function refreshCustomAgentUi() {
    return customModule.refreshCustomAgentUi();
  }
  function formatCustomAgentActivity(lastStateEvent) {
    return customModule.formatCustomAgentActivity(lastStateEvent);
  }
  function applyAgentActivity(payload) {
    return customModule.applyAgentActivity(payload);
  }
  function buildAgentInstanceRows(agent) {
    return customModule.buildAgentInstanceRows(agent);
  }
  function computeAgentSubSwitchDisabled(agentId, flag) {
    return customModule.computeAgentSubSwitchDisabled(agentId, flag);
  }
  function buildCodexApprovalRoutingRow() {
    return customModule.buildCodexApprovalRoutingRow();
  }
  function buildCodexInterceptApprovalsRow(agent, syncApprovalRouting) {
    return customModule.buildCodexInterceptApprovalsRow(agent, syncApprovalRouting);
  }
  function buildAgentIntegrationActionButton(agent, options) {
    return customModule.buildAgentIntegrationActionButton(agent, options);
  }
  function buildAgentSwitchRow(options) {
    return customModule.buildAgentSwitchRow(options);
  }
  function buildAgentTextInputRow(options) {
    return customModule.buildAgentTextInputRow(options);
  }

  function t(key) {
    return helpers.t(key);
  }

  function render(parent) {
    if (ops && typeof ops.fetchAgentInstallationHints === "function") {
      ops.fetchAgentInstallationHints();
    }
    resetMissingInstallDismissals();
    resetRestoredCleanupDismissals();

    const h1 = document.createElement("h1");
    h1.textContent = t("agentsTitle");
    parent.appendChild(h1);

    const subtitle = document.createElement("p");
    subtitle.className = "subtitle";
    subtitle.textContent = t("agentsSubtitle");
    parent.appendChild(subtitle);

    const metadata = runtime.agentMetadata || [];
    const agents =
      typeof sortAgentMetadataForSettings === "function"
        ? sortAgentMetadataForSettings(metadata)
        : metadata;
    const categorized = categorizeAgentsForSections(agents);
    const subtab = resolveAgentsSubtab(categorized);

    const switcher = buildAgentSubtabRow(subtab, categorized);
    parent.appendChild(switcher.row);
    for (const panel of switcher.control.panels.values()) parent.appendChild(panel);
    parent = switcher.control.panels.get(subtab);

    // Each banner lives in the subtab it acts on: "your integration outlived
    // its agent" is about the connected list. Discover has no install banner:
    // the detected section and every row already carry the same Install action.
    if (subtab === "discover") {
      renderDiscoverSubtab(parent, categorized);
      return;
    }

    const cleanupHints = getRecommendedCleanupHints();
    if (cleanupHints.length > 0) {
      parent.appendChild(buildAgentCleanupHintBanner(cleanupHints));
    }
    renderConnectedSubtab(parent, categorized, metadata.length === 0);
  }

  // "connected" unless nothing is connected yet — a first run would otherwise
  // open on an empty list instead of the agents it could add. Once the user
  // picks a subtab their choice is pinned for the rest of the session.
  function resolveAgentsSubtab(categorized) {
    if (runtime.agentsSubtab === "connected" || runtime.agentsSubtab === "discover") {
      return runtime.agentsSubtab;
    }
    return categorized.connected.length > 0 ? "connected" : "discover";
  }

  function renderConnectedSubtab(parent, categorized, noAgentsAtAll) {
    if (categorized.connected.length > 0) {
      // No section title: the subtab pill already says "Connected".
      const section = helpers.buildSection("", buildAgentRows(categorized.connected));
      section.classList.add("agent-section", "agent-section-connected");
      parent.appendChild(section);
      return;
    }
    const empty = document.createElement("div");
    empty.className = "placeholder";
    const message = noAgentsAtAll ? t("agentsEmpty") : t("agentsConnectedEmpty");
    empty.innerHTML = `<div class="placeholder-desc">${helpers.escapeHtml(message)}</div>`;
    parent.appendChild(empty);
  }

  function renderDiscoverSubtab(parent, categorized) {
    parent.appendChild(buildDetectedSection(categorized));
    if (categorized.unavailable.length > 0) {
      parent.appendChild(buildUnavailableSection(categorized.unavailable));
    }
    parent.appendChild(buildCustomToolsSection());
  }

  // The actionable half of Discover: everything the detector found locally but
  // that is not integrated yet. The title carries the same count as the subtab
  // pill, and "Install all" only appears when there is more than one to batch.
  function buildDetectedSection(categorized) {
    const recommended = categorized.recommended;
    const heading = document.createElement("h2");
    heading.className = "section-title agent-detected-title";
    const headingText = document.createElement("span");
    headingText.textContent = `${t("agentSectionRecommended")} · ${recommended.length}`;
    heading.appendChild(headingText);
    if (recommended.length >= 2) {
      const installAll = helpers.buildButton({
        labelKey: noticesModule.isAgentHintActionPending()
          ? "agentIntegrationWorking"
          : "agentInstallAllDetected",
        size: "compact",
        className: "agent-install-all",
        disabled: !!noticesModule.isAgentHintActionPending(),
        pending: !!noticesModule.isAgentHintActionPending(),
      });
      installAll.addEventListener("click", () => {
        installRecommendedHints(recommended.map((agent) => agent.id));
      });
      heading.appendChild(installAll);
    }

    const rows = recommended.length > 0 ? buildAgentRows(recommended) : [buildEmptyDetectedRow()];
    const section = helpers.buildSection("", rows);
    section.classList.add("agent-section", "agent-section-recommended");
    section.insertBefore(heading, section.children[0] || null);
    return section;
  }

  // Placeholder row for the Discover "Detected locally" section at N = 0.
  function buildEmptyDetectedRow() {
    const empty = document.createElement("div");
    empty.className = "placeholder agent-detected-empty";
    const desc = document.createElement("div");
    desc.className = "placeholder-desc";
    desc.textContent = t("agentDetectedEmpty");
    empty.appendChild(desc);
    return empty;
  }

  // A catalog of what Clawd supports, not a to-do list — collapsed by default
  // so the two actionable blocks above it stay in view, and searchable because
  // it is long enough that scanning it by eye is the slow path.
  function buildUnavailableSection(agents) {
    const rows = agents.map((agent) => {
      const row = buildAgentGroup(agent);
      row.dataset.agentSearch = `${agent.name || ""} ${agent.id || ""}`.toLowerCase();
      return row;
    });

    const count = document.createElement("span");
    count.className = "agent-section-count";

    function applyFilter() {
      const query = (runtime.agentsUnavailableQuery || "").trim().toLowerCase();
      let shown = 0;
      for (const row of rows) {
        const matches = !query || String(row.dataset.agentSearch || "").includes(query);
        row.classList.toggle("agent-row-filtered-out", !matches);
        if (matches) shown += 1;
      }
      // Counts what is on screen, so the number always matches what you see.
      count.textContent = String(shown);
    }

    const search = helpers.buildTextInput({
      type: "search",
      size: "compact",
      className: "agent-section-search",
      placeholder: t("agentSearchPlaceholder"),
      ariaLabel: t("agentSearchPlaceholder"),
      value: runtime.agentsUnavailableQuery || "",
      stopPropagation: true,
    });
    // The input sits inside the collapsible header, so the shared primitive
    // stops click/keydown propagation before the header can toggle.
    function commitQuery(event) {
      runtime.agentsUnavailableQuery = (event && event.target && event.target.value) || "";
      applyFilter();
      // Typing into a collapsed catalog would filter rows nobody can see.
      if (runtime.agentsUnavailableQuery && group.classList.contains("collapsed")) {
        const header = group.querySelector(".collapsible-group-header");
        // HTMLElement.click() in the browser; the test DOM has no click(), but
        // its dispatchEvent takes a plain descriptor.
        if (header && typeof header.click === "function") header.click();
        else if (header) header.dispatchEvent({ type: "click", bubbles: false });
      }
    }

    // Mid-composition the field holds pinyin/kana keystrokes rather than a
    // query, and filtering on those empties the list under the candidate
    // window while the user is still picking a character.
    let composing = false;
    search.addEventListener("compositionstart", () => {
      composing = true;
    });
    search.addEventListener("compositionend", (event) => {
      composing = false;
      commitQuery(event);
    });
    search.addEventListener("input", (event) => {
      if (composing) return;
      commitQuery(event);
    });

    const summary = document.createElement("div");
    summary.className = "agent-section-summary";
    summary.appendChild(search);
    summary.appendChild(count);

    const group = helpers.buildCollapsibleGroup({
      id: "agents:unavailable",
      title: t("agentSectionUnavailable"),
      summary,
      children: rows,
      defaultCollapsed: true,
      className: "agent-unavailable-group",
    });
    applyFilter();

    const section = helpers.buildSection("", [group]);
    section.classList.add("agent-section", "agent-section-unavailable");
    return section;
  }

  function getAgentMetadata(agentId) {
    return (runtime.agentMetadata || []).find((agent) => agent && agent.id === agentId) || null;
  }

  function getAgentDisplayName(agentId) {
    const agent = getAgentMetadata(agentId);
    return (agent && (agent.name || agent.id)) || agentId;
  }

  function formatAgentNames(agentIds) {
    const names = agentIds.map(getAgentDisplayName);
    if (typeof Intl !== "undefined" && typeof Intl.ListFormat === "function") {
      try {
        return new Intl.ListFormat((state.snapshot && state.snapshot.lang) || "en", {
          style: "short",
          type: "conjunction",
        }).format(names);
      } catch {
        // Fall back to the explicit locale separator below.
      }
    }
    return names.join(t("agentListSeparator"));
  }

  function getRecommendedCleanupHints() {
    const hints = runtime.agentInstallationHints;
    const entries = hints && Array.isArray(hints.agents) ? hints.agents : [];
    const dismissed = state.snapshot && state.snapshot.dismissedAgentCleanupHints;
    return entries.filter((entry) => {
      if (!entry || typeof entry.agentId !== "string") return false;
      // #895: strict false only. A detector entry that never reported on this
      // agent is unknown, and proposing a deletion on unknown is how a working
      // integration gets torn out.
      if (entry.detectedInstalled !== false) return false;
      const meta = getAgentMetadata(entry.agentId);
      // Fail closed: metadata that predates cleanupSuggestionExempt, or that
      // failed to load at all, must not be read as "safe to remove".
      if (!meta || meta.cleanupSuggestionExempt !== false) return false;
      if (!readers.readAgentIntegrationInstalled(entry.agentId)) return false;
      if (dismissed && dismissed[entry.agentId] === true) return false;
      return true;
    });
  }

  function categorizeAgentsForSections(agents) {
    const sections = {
      connected: [],
      recommended: [],
      unavailable: [],
    };
    for (const agent of agents) {
      if (!agent || !agent.id) continue;
      // A custom agent only exists in metadata once it has been registered,
      // and registering is what connects it — there is nothing left to install,
      // so it belongs with the connected agents whether or not its path still
      // resolves. A vanished path surfaces through its own row, not by
      // demoting the agent into the discover subtab.
      if (agent.custom) {
        sections.connected.push(agent);
        continue;
      }
      if (readers.readAgentIntegrationInstalled(agent.id)) {
        sections.connected.push(agent);
      } else if (hasRecommendedLocalInstall(agent.id)) {
        sections.recommended.push(agent);
      } else {
        sections.unavailable.push(agent);
      }
    }
    return sections;
  }

  function hasRecommendedLocalInstall(agentId) {
    const entry = getInstallationHint(agentId);
    return !!(
      entry &&
      entry.detectedInstalled === true &&
      noticesModule.INSTALL_HINT_CONFIDENCES.has(entry.confidence)
    );
  }

  function getInstallationHint(agentId, custom = false) {
    const hints = runtime.agentInstallationHints;
    const entries = custom
      ? hints && Array.isArray(hints.customAgents)
        ? hints.customAgents
        : []
      : hints && Array.isArray(hints.agents)
        ? hints.agents
        : [];
    return entries.find((entry) => entry && entry.agentId === agentId) || null;
  }

  function getCustomAgentUnavailableLabelKey(hint) {
    if (hint && hint.reason === "not-executable") return "customToolDetectionNotExecutable";
    if (hint && hint.reason === "not-file") return "customToolDetectionNotFile";
    return "customToolDetectionMissing";
  }

  function buildAgentRows(agents) {
    return agents.map((agent) => buildAgentGroup(agent));
  }

  // Splits the tab into "agent list" and "discover and add". The list is the
  // default because it is what the tab is for; manual discovery is the fallback
  // for when the built-in scan came up empty.
  function buildAgentSubtabRow(current, categorized) {
    const row = document.createElement("div");
    row.className = "agents-subtabs";

    const entries = [
      { key: "connected", label: t("agentsSubtabConnected"), count: 0 },
      // Counts what the user can act on right now, so the badge stays a
      // to-do marker: agents detected locally but not connected yet.
      { key: "discover", label: t("agentsSubtabDiscover"), count: categorized.recommended.length },
    ];
    const control = helpers.buildTabs({
      id: "settings-agents",
      ariaLabel: t("agentsTitle"),
      value: current,
      options: entries.map((entry) => ({ ...entry, value: entry.key })),
      renderLabel(btn, entry) {
        if (entry.count > 0) {
          const badge = document.createElement("span");
          badge.className = "agents-subtab-count";
          badge.textContent = String(entry.count);
          btn.appendChild(badge);
        }
      },
      onChange(value) {
        runtime.agentsSubtab = value;
        ops.requestRender({ content: true });
      },
    });
    helpers.registerMountedDisposable(control);
    row.appendChild(control.element);

    // WSL rescan belongs to the connected subtab: it re-detects built-in
    // agents installed inside distros, and its results render as instance rows
    // inside the agent cards — not as custom-tool discovery hits.
    if (current === "connected") {
      const wslScanControl = buildWslScanControl();
      if (wslScanControl) row.appendChild(wslScanControl);
    } else {
      row.appendChild(buildRescanControl());
    }
    return { row, control };
  }

  // Discover's mirror of "Scan WSL": one button plus the last-scan clock, on
  // the right of the subtab row. It rescans every built-in and custom tool; the
  // custom-tool card below is only for registering a new folder.
  function buildRescanControl() {
    const control = document.createElement("div");
    control.className = "agent-rescan";
    const status = document.createElement("span");
    status.className = "agent-scan-status";
    status.textContent = getCustomToolScanStatusText();
    const scanButton = helpers.buildButton({
      labelKey: "customToolRescan",
      size: "compact",
      className: "agent-rescan-button",
    });
    scanButton.addEventListener("click", async () => {
      const scanStartedAt = Date.now();
      helpers.setButtonState(scanButton, { pending: true });
      status.classList.remove("failed");
      status.classList.add("pending");
      status.textContent = t("customToolScanStatusScanning");
      try {
        if (ops && typeof ops.fetchAgentInstallationHints === "function") {
          await ops.fetchAgentInstallationHints({ force: true });
        }
        const remainingStatusMs =
          customModule.CUSTOM_TOOL_SCAN_STATUS_MIN_MS - (Date.now() - scanStartedAt);
        if (remainingStatusMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, remainingStatusMs));
        }
        status.textContent = getCustomToolScanStatusText();
      } catch (_err) {
        status.classList.add("failed");
        status.textContent = t("customToolScanStatusFailed");
      } finally {
        status.classList.remove("pending");
        helpers.setButtonState(scanButton, { pending: false });
      }
    });
    control.appendChild(status);
    control.appendChild(scanButton);
    return control;
  }

  function buildAgentGroup(agent) {
    const masterRow = buildAgentMasterRow(agent);
    // Connected cards expand into grouped settings plus the disconnect block.
    // Unintegrated cards expand into a short install note and the intake-only
    // switch; they never reuse the connected card's approval/alert rows.
    const detailRows = isAgentConnected(agent)
      ? buildAgentDetailRows(agent)
      : buildAgentDiscoverRows(agent);
    masterRow.classList.add("agent-summary-row");
    return helpers.buildCollapsibleGroup({
      id: `agents:${agent.id}`,
      headerContent: masterRow,
      children: detailRows,
      defaultCollapsed: true,
      className: "agent-subgroup",
    });
  }

  function isAgentConnected(agent) {
    return !!agent.custom || readers.readAgentIntegrationInstalled(agent.id);
  }

  // Body of an unintegrated card in Discover: one sentence, the intake-only
  // switch, and any WSL instances. No greyed-out approval/alert sub-switches.
  function buildAgentDiscoverRows(agent) {
    const note = document.createElement("div");
    note.className = "row row-sub agent-discover-note";
    const noteText = document.createElement("div");
    noteText.className = "row-text";
    const noteLabel = document.createElement("span");
    noteLabel.className = "row-label";
    noteLabel.textContent = t("agentDiscoverBodyNote");
    noteText.appendChild(noteLabel);
    note.appendChild(noteText);

    const intakeRow = buildAgentSwitchRow({
      agent,
      flag: "enabled",
      extraClass: "row-sub",
      buildText: (text) => {
        const label = document.createElement("span");
        label.className = "row-label";
        label.textContent = t("rowAgentEnableWithoutInstall");
        text.appendChild(label);
        const desc = document.createElement("span");
        desc.className = "row-desc";
        desc.textContent = t("rowAgentEnableWithoutInstallDesc");
        text.appendChild(desc);
      },
    });
    return [note, intakeRow, ...buildAgentInstanceRows(agent)];
  }

  function buildAgentMasterRow(agent) {
    const connected = isAgentConnected(agent);
    return buildAgentSwitchRow({
      agent,
      flag: "enabled",
      extraClass: null,
      disabled: false,
      withSwitch: connected,
      buildText: (text) => {
        const label = document.createElement("span");
        label.className = "row-label";
        label.textContent = agent.name || agent.id;
        text.appendChild(label);
        text.appendChild(buildAgentStatusLine(agent).element);
        // TraeCode requires a manual enable step inside Trae that Clawd cannot
        // do for the user — surface it right on the card once the integration
        // is installed so nobody installs it and sees "nothing happens".
        if (
          !agent.custom &&
          agent.id === "traecode" &&
          readers.readAgentIntegrationInstalled(agent.id)
        ) {
          const hint = document.createElement("div");
          hint.className = "row-desc agent-traecode-hint";
          hint.textContent = t("traecodeEnableHint");
          text.appendChild(hint);
        }
        if (
          agent.capabilities?.approvalReminder &&
          readers.readAgentIntegrationInstalled(agent.id)
        ) {
          const hint = document.createElement("div");
          hint.className = "row-desc agent-kiro-desktop-hint";
          hint.textContent = t("kiroDesktopEnableHint");
          text.appendChild(hint);
        }
        // MiniMax Code has the same manual-enable gap: the plugin directory
        // is on disk but the app decides whether hooks fire.
        if (
          !agent.custom &&
          agent.id === "minimax" &&
          readers.readAgentIntegrationInstalled(agent.id)
        ) {
          const hint = document.createElement("div");
          hint.className = "row-desc agent-minimax-hint";
          hint.textContent = t("minimaxEnableHint");
          text.appendChild(hint);
        }
        buildDshNotices(agent, text);
        buildAgentInstallSkippedNotices(agent, text);
      },
      buildExtraControls: (ctrl) => {
        // Connected cards have no button here; Uninstall/Remove lives in the
        // card's footer block. Only the not-yet-installed card carries Install.
        if (connected) return;
        ctrl.appendChild(buildAgentIntegrationActionButton(agent));
      },
    });
  }

  // Whole-sentence status keys keep CJK from inserting spaces around a
  // placeholder; anything besides the four known sources falls back to Hook.
  function getAgentStatusReceivesKey(agent) {
    const sourceKey =
      typeof getAgentEventSourceBadgeKey === "function"
        ? getAgentEventSourceBadgeKey(agent)
        : agent.eventSource === "log-poll"
          ? "eventSourceLogPoll"
          : agent.eventSource === "plugin-event"
            ? "eventSourcePlugin"
            : agent.eventSource === "extension"
              ? "eventSourceExtension"
              : "eventSourceHook";
    if (sourceKey === "eventSourcePlugin") return "agentStatusReceivesPlugin";
    if (sourceKey === "eventSourceExtension") return "agentStatusReceivesExtension";
    if (sourceKey === "eventSourceLogPoll") return "agentStatusReceivesLogPoll";
    return "agentStatusReceivesHook";
  }

  // One status sentence under the card name. It is a capability summary:
  // the approval half only reads capabilities, never the permission sub-switch.
  // Returns { element, sync } so in-place agent broadcasts can recompute it.
  function buildAgentStatusLine(agent) {
    const element = document.createElement("div");
    element.className = "agent-status";
    const dot = document.createElement("span");
    dot.className = "agent-status-dot";
    const text = document.createElement("span");
    text.className = "agent-status-text";
    element.appendChild(dot);
    element.appendChild(text);

    let requestSeq = 0;

    function clearHealth() {
      element.classList.remove("warn", "off");
      const fix = element.querySelector(".agent-status-fix");
      if (fix) fix.remove();
    }

    function renderBase() {
      clearHealth();
      if (agent.custom) {
        const hint = getInstallationHint(agent.id, true);
        if (hint && hint.detectedInstalled === false) {
          element.classList.add("warn");
          text.textContent = t("agentStatusCustomMissing").replace(
            "{reason}",
            t(getCustomAgentUnavailableLabelKey(hint))
          );
        } else {
          text.textContent = t("agentStatusCustom");
        }
        return;
      }
      const installed = readers.readAgentIntegrationInstalled(agent.id);
      const enabled = readers.readAgentFlagValue(agent.id, "enabled");
      if (installed && !enabled) {
        element.classList.add("off");
        text.textContent = t("agentStatusPaused");
        return;
      }
      if (!installed) element.classList.add("off");
      const capability =
        agent.capabilities && agent.capabilities.permissionApproval
          ? t("agentStatusApprovalByPet")
          : t("agentStatusStateOnly");
      text.textContent = `${t(getAgentStatusReceivesKey(agent))} · ${capability}`;
    }

    function addFixLink() {
      if (element.querySelector(".agent-status-fix")) return;
      const fix = helpers.buildButton({
        label: t("agentStatusFixLink"),
        tone: "quiet",
        size: "compact",
        className: "agent-status-fix",
      });
      fix.addEventListener("click", (ev) => {
        ev.stopPropagation();
        openDoctorModal();
      });
      element.appendChild(fix);
    }

    function applyHealth(health, seq) {
      if (seq !== requestSeq) return;
      if (element.isConnected === false) return;
      if (!readers.readAgentIntegrationInstalled(agent.id)) return;
      if (!readers.readAgentFlagValue(agent.id, "enabled")) return;
      if (!health || health.healthy || !health.signature) return;
      element.classList.remove("off");
      element.classList.add("warn");
      text.textContent = t(health.reasonKey);
      addFixLink();
    }

    function sync() {
      // Every sync invalidates in-flight probes: a paused card must not be
      // repainted by a late "unhealthy" reply, and B beats A when replies race.
      const seq = ++requestSeq;
      renderBase();
      if (agent.custom) return;
      if (!readers.readAgentIntegrationInstalled(agent.id)) return;
      if (!readers.readAgentFlagValue(agent.id, "enabled")) return;
      if (agent.id === "codex") {
        if (!window.doctor || typeof window.doctor.codexHookHealth !== "function") return;
        window.doctor
          .codexHookHealth()
          .then((health) => applyHealth(health, seq))
          .catch(() => {});
      } else if (agent.id === "claude-code") {
        if (!window.doctor || typeof window.doctor.claudeHookHealth !== "function") return;
        window.doctor
          .claudeHookHealth()
          .then((health) => applyHealth(health, seq))
          .catch(() => {});
      }
    }

    state.mountedControls.agentStatusLines.set(agent.id, { element, sync, agentId: agent.id });
    sync();
    return { element, sync };
  }

  function openDoctorModal() {
    const modal = typeof globalThis !== "undefined" ? globalThis.ClawdSettingsDoctorModal : null;
    if (!modal || typeof modal.open !== "function" || !coreRef) return;
    modal.open(coreRef);
  }

  // Card body of a connected agent, in display order: Approvals → Alerts →
  // Connection → WSL → Quota → Advanced → Info, then the quiet disconnect/remove block.
  // Groups with no rows are dropped, so no agent renders an empty label.
  function buildAgentDetailRows(agent) {
    const caps = agent.capabilities || {};
    const approvals = [];
    const alerts = [];
    const connection = [];
    const quota = [];
    const advanced = [];
    const info = [];

    if (agent.custom) {
      info.push(...buildCustomAgentInfoRows(agent));
    }

    if (agent.id === "codex") {
      const routing = buildCodexApprovalRoutingRow();
      approvals.push(routing.row);
      advanced.push(buildCodexInterceptApprovalsRow(agent, routing.syncMode));
      approvals.push(
        buildAgentSwitchRow({
          agent,
          flag: "nativeNotificationSoundEnabled",
          extraClass: "row-sub",
          disabled: computeAgentSubSwitchDisabled(agent.id, "nativeNotificationSoundEnabled"),
          buildText: (text) => {
            const label = document.createElement("span");
            label.className = "row-label";
            label.textContent = t("rowCodexNativeNotificationSound");
            text.appendChild(label);
            const desc = document.createElement("span");
            desc.className = "row-desc";
            desc.textContent = t("rowCodexNativeNotificationSoundDesc");
            text.appendChild(desc);
          },
          buildExtraControls: (ctrl) => {
            const note = document.createElement("span");
            note.className = "row-note";
            note.textContent = t("rowCodexNativeNotificationSoundNote");
            ctrl.appendChild(note);
          },
        })
      );
    }

    if (caps.approvalReminder) {
      approvals.push(
        buildAgentSwitchRow({
          agent,
          flag: "permissionsEnabled",
          extraClass: "row-sub",
          disabled: computeAgentSubSwitchDisabled(agent.id, "permissionsEnabled"),
          buildText: (text) => {
            const label = document.createElement("span");
            label.className = "row-label";
            label.textContent = t("rowKiroReminder");
            text.appendChild(label);
            const desc = document.createElement("span");
            desc.className = "row-desc";
            desc.textContent = t("rowKiroReminderDesc");
            text.appendChild(desc);
          },
        })
      );
    }
    if (caps.permissionApproval || caps.interactiveBubble) {
      approvals.push(
        buildAgentSwitchRow({
          agent,
          flag: "permissionsEnabled",
          extraClass: "row-sub",
          disabled: computeAgentSubSwitchDisabled(agent.id, "permissionsEnabled"),
          buildText: (text) => {
            const label = document.createElement("span");
            label.className = "row-label";
            label.textContent = t("rowAgentPermissions");
            text.appendChild(label);
            const desc = document.createElement("span");
            desc.className = "row-desc";
            desc.textContent = t("rowAgentPermissionsDesc");
            text.appendChild(desc);
          },
        })
      );
      // #451: only Claude Code marks subagent-origin permission requests
      // (agent_id in the common hook fields), so only it gets the sub-gate.
      if (agent.id === "claude-code") {
        approvals.push(
          buildAgentSwitchRow({
            agent,
            flag: "subagentPermissionsEnabled",
            extraClass: "row-sub",
            disabled: computeAgentSubSwitchDisabled(agent.id, "subagentPermissionsEnabled"),
            buildText: (text) => {
              const label = document.createElement("span");
              label.className = "row-label";
              label.textContent = t("rowAgentSubagentPermissions");
              text.appendChild(label);
              const desc = document.createElement("span");
              desc.className = "row-desc";
              desc.textContent = t("rowAgentSubagentPermissionsDesc");
              text.appendChild(desc);
            },
          })
        );
      }
    }

    if (caps.httpHook && caps.customPermissionUrl) {
      approvals.push(
        buildAgentTextInputRow({
          agentId: agent.id,
          command: "setAgentCustomPermissionUrl",
          labelKey: "rowCodeBuddyCompatiblePermissionUrl",
          descKey: "rowCodeBuddyCompatiblePermissionUrlDesc",
          placeholderKey: "rowCodeBuddyCompatiblePermissionUrlPlaceholder",
          value: () => readers.readAgentCustomPermissionUrl(agent.id),
        })
      );
    }

    if (caps.notificationHook) {
      alerts.push(
        buildAgentSwitchRow({
          agent,
          flag: "notificationHookEnabled",
          extraClass: "row-sub",
          disabled: computeAgentSubSwitchDisabled(agent.id, "notificationHookEnabled"),
          buildText: (text) => {
            const label = document.createElement("span");
            label.className = "row-label";
            label.textContent = t("rowAgentIdleAlerts");
            text.appendChild(label);
            const desc = document.createElement("span");
            desc.className = "row-desc";
            desc.textContent = t("rowAgentIdleAlertsDesc");
            text.appendChild(desc);
          },
        })
      );
    }

    if (agent.id === "claude-code") {
      connection.push(...buildClaudeHookManagementRows());
      // Quota collection belongs to the provider, not to the ring that draws
      // it. This switch used to sit in General's quota-ring group while Kimi's
      // equivalent sat here, so turning collection off meant a different tab
      // depending on the provider, and no page could answer "who am I reading
      // from". Every provider's collection opt-in now lives on its own card.
      const claudeQuotaRow = helpers.buildSwitchRow({
        key: "claudeQuotaCollectionEnabled",
        labelKey: "rowClaudeQuotaCollection",
        descKey: "rowClaudeQuotaCollectionDesc",
      });
      claudeQuotaRow.classList.add("row-sub");
      helpers.attachDescriptionDisclosure(claudeQuotaRow);
      quota.push(claudeQuotaRow);
    }
    if (agent.id === "codex") {
      const codexAutoStartRow = helpers.buildSwitchRow({
        key: "autoStartWithCodex",
        labelKey: "rowStartWithCodex",
        descKey: "rowStartWithCodexDesc",
      });
      codexAutoStartRow.classList.add("row-sub");
      helpers.attachDescriptionDisclosure(codexAutoStartRow);
      connection.push(codexAutoStartRow);
      // Startup nudge gate: warn (once per breakage) when the official hook —
      // now the ONLY Codex approval path — is disabled / needs review / inactive.
      const codexHookNotifyRow = helpers.buildSwitchRow({
        key: "codexHookHealthNotifyEnabled",
        labelKey: "rowCodexHookHealthNotify",
        descKey: "rowCodexHookHealthNotifyDesc",
      });
      codexHookNotifyRow.classList.add("row-sub");
      helpers.attachDescriptionDisclosure(codexHookNotifyRow);
      connection.push(codexHookNotifyRow);
    }
    if (agent.id === "kimi-cli") {
      quota.push(...buildKimiQuotaRows());
    }
    if (agent.id === "deepseek-harness") {
      quota.push(...buildDeepseekBalanceRows());
    }

    const groups = [
      buildAgentDetailGroup("agentGroupApproval", approvals),
      buildAgentDetailGroup("agentGroupAlerts", alerts),
      buildAgentDetailGroup("agentGroupConnection", connection),
      buildAgentDetailGroup("agentGroupWsl", buildAgentInstanceRows(agent)),
      buildAgentDetailGroup("agentGroupQuota", quota),
      buildAgentDetailGroup("agentGroupAdvanced", advanced),
      buildAgentDetailGroup("agentGroupInfo", info),
    ].filter(Boolean);
    const body = [];
    if (groups.length > 0) {
      // The groups share one label column (CSS subgrid), so a long localized
      // label widens it for the whole card instead of running into the rows.
      const list = document.createElement("div");
      list.className = "agent-detail-groups";
      for (const group of groups) list.appendChild(group);
      body.push(list);
    }
    body.push(buildAgentDisconnectBlock(agent));
    return body;
  }

  // One labelled column of card-body rows. The label sits in the narrow left
  // gutter; rows keep only name + control so the card stays scannable.
  function buildAgentDetailGroup(labelKey, rows) {
    if (!rows || rows.length === 0) return null;
    const group = document.createElement("div");
    group.className = "agent-detail-group";
    const label = document.createElement("div");
    label.className = "agent-detail-group-label";
    label.textContent = t(labelKey);
    const body = document.createElement("div");
    body.className = "agent-detail-group-rows";
    for (const row of rows) body.appendChild(row);
    group.appendChild(label);
    group.appendChild(body);
    return group;
  }

  // Card-body "Info" group for a registered custom HTTP tool: its seven rows.
  function buildCustomAgentInfoRows(agent) {
    const rows = [];
    const payloadExample = JSON.stringify({
      agent_id: agent.id,
      session_id: "your-session-id",
      state: "working",
      event: "PreToolUse",
    });
    const lastStateEvent =
      agent.lastStateEvent && Number.isFinite(agent.lastStateEvent.timestamp)
        ? agent.lastStateEvent
        : null;
    const activityText = formatCustomAgentActivity(lastStateEvent);
    for (const [labelKey, value] of [
      ["customAgentRegisteredDesc", t("customAgentRegisteredExternal")],
      ["customToolAgentId", agent.id],
      ["customAgentStateEndpoint", agent.stateEndpoint || "http://127.0.0.1:<runtime-port>/state"],
      ["customAgentPayloadExample", payloadExample],
      ["customAgentActivity", activityText],
      ["customToolExecutable", agent.executablePath],
      ["customToolSourcePath", agent.sourcePath],
    ]) {
      const row = document.createElement("div");
      row.className = "row row-sub custom-agent-detail";
      const text = document.createElement("div");
      text.className = "row-text";
      const label = document.createElement("span");
      label.className = "row-label";
      label.textContent = t(labelKey);
      const desc = document.createElement("span");
      desc.className = "row-desc";
      if (labelKey === "customAgentPayloadExample") desc.classList.add("custom-agent-payload");
      if (labelKey === "customAgentActivity") {
        desc.classList.add("custom-agent-activity");
        desc.dataset.agentId = agent.id;
      }
      desc.textContent = value || "";
      text.appendChild(label);
      text.appendChild(desc);
      row.appendChild(text);
      if (
        ["customToolAgentId", "customAgentStateEndpoint", "customAgentPayloadExample"].includes(
          labelKey
        )
      ) {
        const copyButton = helpers.buildButton({
          labelKey: "customAgentCopy",
          size: "compact",
          className: "custom-agent-copy",
        });
        copyButton.addEventListener("click", async () => {
          try {
            if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
              throw new Error("clipboard unavailable");
            }
            await navigator.clipboard.writeText(value || "");
            ops.showToast(t("customAgentCopied"));
          } catch (err) {
            ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
          }
        });
        row.appendChild(copyButton);
      }
      rows.push(row);
    }
    return rows;
  }

  // Footer of every connected card: a quiet "Disconnect …" link that reveals
  // the consequence and the original Uninstall (or Remove) button only on click.
  function buildAgentDisconnectBlock(agent) {
    const wrapper = document.createElement("div");
    wrapper.className = "agent-disconnect";
    const row = document.createElement("div");
    row.className = "agent-disconnect-row";
    const link = document.createElement("button");
    link.type = "button";
    link.className = "agent-disconnect-link";
    link.textContent = agent.custom
      ? t("agentRemoveCustomLink").replace("{agent}", agent.name || agent.id)
      : t("agentDisconnectLink").replace("{agent}", agent.name || agent.id);
    link.setAttribute("aria-expanded", "false");

    const detail = document.createElement("div");
    detail.className = "agent-disconnect-detail";
    detail.hidden = true;
    const explain = document.createElement("span");
    explain.textContent = agent.custom
      ? t("agentRemoveCustomDetail")
      : t("agentDisconnectDetail").replace("{agent}", agent.name || agent.id);
    detail.appendChild(explain);
    detail.appendChild(
      agent.custom
        ? buildCustomRemoveButton(agent)
        : buildAgentIntegrationActionButton(agent, { tone: "danger" })
    );

    link.addEventListener("click", (ev) => {
      ev.stopPropagation();
      detail.hidden = !detail.hidden;
      link.setAttribute("aria-expanded", detail.hidden ? "false" : "true");
    });
    row.appendChild(link);
    wrapper.appendChild(row);
    wrapper.appendChild(detail);
    return wrapper;
  }

  // Remove button revealed inside a custom card's disconnect block.
  function buildCustomRemoveButton(agent) {
    const displayName = agent.name || agent.id;
    const button = helpers.buildButton({
      labelKey: "customToolRemove",
      tone: "danger",
      size: "compact",
      className: "custom-agent-remove",
      ariaLabel: t("customToolRemoveAria").replace("{name}", displayName),
    });
    button.addEventListener("click", async () => {
      if (typeof helpers.showSettingsConfirmModal === "function") {
        const actionId = await helpers.showSettingsConfirmModal({
          title: t("customToolRemoveConfirmTitle"),
          detail: t("customToolRemoveConfirmDetail").replace("{name}", displayName),
          actions: [
            {
              id: "cancel",
              label: t("customToolRemoveCancel"),
              tone: "neutral",
              defaultFocus: true,
            },
            {
              id: "remove",
              label: t("customToolRemoveConfirmAction"),
              tone: "danger",
            },
          ],
        });
        if (actionId !== "remove") return;
      }
      helpers.setButtonState(button, { pending: true });
      try {
        const result = await window.settingsAPI.command("removeCustomApplication", {
          id: agent.id,
        });
        if (!result || result.status !== "ok")
          throw new Error((result && result.message) || "remove failed");
        await refreshCustomAgentUi();
        ops.showToast(t("toastCustomToolRemoved").replace("{name}", displayName));
      } catch (err) {
        ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
        helpers.setButtonState(button, { pending: false });
      }
    });
    return button;
  }

  function patchInPlace(changes) {
    const keys = changes ? Object.keys(changes) : [];
    if (!(keys.length === 1 && keys[0] === "agents")) return false;
    if (state.mountedControls.agentSwitches.size === 0) return false;
    for (const [, meta] of state.mountedControls.agentSwitches) {
      if (!meta || !document.body.contains(meta.element)) return false;
    }
    for (const [, meta] of state.mountedControls.agentStatusLines) {
      if (!meta || !document.body.contains(meta.element)) return false;
    }
    for (const [, meta] of state.mountedControls.agentPermissionModes) {
      if (!meta || !meta.row || !document.body.contains(meta.row)) return false;
    }
    for (const [, meta] of state.mountedControls.agentIntegrationActions) {
      if (!meta || !meta.button || !document.body.contains(meta.button)) return false;
    }
    for (const [id, meta] of state.mountedControls.agentSwitches) {
      state.transientUiState.agentSwitches.delete(id);
      if (meta.flag !== "enabled") {
        meta.syncDisabledState(computeAgentSubSwitchDisabled(meta.agentId, meta.flag));
      }
      meta.control.setState({
        checked: readers.readAgentFlagValue(meta.agentId, meta.flag),
        pending: false,
      });
    }
    for (const [, meta] of state.mountedControls.agentStatusLines) {
      meta.sync();
    }
    for (const [, meta] of state.mountedControls.agentPermissionModes) {
      meta.syncFromSnapshot();
    }
    for (const [, meta] of state.mountedControls.agentIntegrationActions) {
      meta.syncFromSnapshot();
    }
    return true;
  }

  function init(core) {
    if (
      !root.ClawdSettingsTabAgentsProviderQuota ||
      typeof root.ClawdSettingsTabAgentsProviderQuota.create !== "function"
    ) {
      throw new Error(
        "settings-tab-agents-provider-quota.js must load before settings-tab-agents.js"
      );
    }
    if (
      !root.ClawdSettingsTabAgentsNoticesClaude ||
      typeof root.ClawdSettingsTabAgentsNoticesClaude.create !== "function"
    ) {
      throw new Error(
        "settings-tab-agents-notices-claude.js must load before settings-tab-agents.js"
      );
    }
    if (
      !root.ClawdSettingsTabAgentsCustomWslCodex ||
      typeof root.ClawdSettingsTabAgentsCustomWslCodex.create !== "function"
    ) {
      throw new Error(
        "settings-tab-agents-custom-wsl-codex.js must load before settings-tab-agents.js"
      );
    }
    coreRef = core;
    state = core.state;
    runtime = core.runtime;
    readers = core.readers;
    helpers = core.helpers;
    ops = core.ops;

    quotaModule = root.ClawdSettingsTabAgentsProviderQuota.create({
      helpers,
      ops,
      t,
    });
    noticesModule = root.ClawdSettingsTabAgentsNoticesClaude.create({
      state,
      runtime,
      readers,
      helpers,
      ops,
      t,
      getAgentMetadata,
      formatAgentNames,
      categorizeAgentsForSections,
      getInstallationHint,
    });
    customModule = root.ClawdSettingsTabAgentsCustomWslCodex.create({
      state,
      runtime,
      readers,
      helpers,
      ops,
      t,
      recordSkippedInstall: noticesModule.recordSkippedInstall,
      clearAgentInstallSkipped: noticesModule.clearAgentInstallSkipped,
      refreshInstallationHints: noticesModule.refreshInstallationHints,
      refreshMountedDshNotices: noticesModule.refreshMountedDshNotices,
    });

    // Startup sync and Doctor repairs write notices while the window is open;
    // refetching on focus is how those surface without a live push channel.
    if (typeof window !== "undefined" && window && typeof window.addEventListener === "function") {
      window.addEventListener("focus", () => refreshMountedDshNotices());
    }
    core.tabs.agents = {
      render,
      patchInPlace,
      applyAgentActivity,
      applyDeepseekBalanceStatus,
    };
  }

  root.ClawdSettingsTabAgents = { init };
})(globalThis);
