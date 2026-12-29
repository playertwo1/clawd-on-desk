"use strict";

(function initSettingsTabAgentsProviderQuota(root) {
  function create(deps) {
    const { helpers, ops, t } = deps;

    const deepseekBalanceCards = new Set();

    function applyDeepseekBalanceStatus(status) {
      if (!status || status.status !== "ok") return;
      for (const applyStatus of deepseekBalanceCards) applyStatus(status);
    }

    function deepseekBalanceStatusText(status) {
      const keys = {
        unconfigured: "Unconfigured",
        "configured-disabled": "ConfiguredDisabled",
        "agent-disabled": "AgentDisabled",
        "credential-rejected": "Rejected",
        "secure-storage-unavailable": "StorageUnavailable",
        "credential-unreadable": "StorageUnavailable",
        "rate-limited": "RateLimited",
        "payment-required": "PaymentRequired",
        timeout: "Timeout",
        "network-error": "NetworkError",
        "server-error": "ServerError",
        "malformed-response": "MalformedResponse",
        "response-too-large": "MalformedResponse",
        "http-error": "HttpError",
        refreshing: "Refreshing",
        fresh: "Fresh",
        ready: "Ready",
        paused: "Paused",
      };
      const key = keys[status?.state];
      return key
        ? t(`deepseekBalanceStatus${key}`)
        : t("deepseekBalanceStatusError").replace(
            "{reason}",
            status?.reason || "runtime-unavailable"
          );
    }

    function buildDeepseekBalanceRows() {
      const parts = helpers.buildSettingRow({
        labelKey: "deepseekBalanceTitle",
        descriptionKey: "deepseekBalanceDesc",
        className: "row-sub deepseek-balance-row",
        controlClassName: "kimi-quota-row-control",
      });
      helpers.attachDescriptionDisclosure(parts.element);
      const action = helpers.buildButton({
        labelKey: "deepseekBalanceManage",
        size: "compact",
        className: "deepseek-balance-row-action",
      });
      parts.controlElement.appendChild(action);
      const panel = document.createElement("div");
      panel.className = "kimi-quota-panel";
      panel.hidden = true;
      // Both key workflows use the same row/card styles. The independent owner
      // keeps DeepSeek's periodic collection separate from Kimi's manual policy.
      const card = document.createElement("div");
      card.className = "row row-sub kimi-quota-card deepseek-balance-card";
      panel.appendChild(card);
      const statusLine = document.createElement("span");
      statusLine.className = "row-desc deepseek-balance-status";
      card.appendChild(statusLine);
      const note = document.createElement("span");
      note.className = "row-desc";
      note.textContent = t("deepseekBalanceSecurity");
      card.appendChild(note);
      const connectRow = document.createElement("div");
      connectRow.className = "kimi-quota-connect-row";
      const input = helpers.buildTextInput({
        type: "password",
        autocomplete: "new-password",
        className: "kimi-quota-key-input",
        placeholder: t("deepseekBalanceKeyPlaceholder"),
        ariaLabel: t("deepseekBalanceKeyPlaceholder"),
        spellcheck: false,
        stopPropagation: true,
        onEnter: () => submitKey(),
      });
      const connect = helpers.buildButton({
        labelKey: "deepseekBalanceConnect",
        tone: "accent",
        className: "deepseek-balance-connect",
      });
      connectRow.append(input, connect);
      card.appendChild(connectRow);
      const controls = document.createElement("div");
      controls.className = "kimi-quota-primary-row";
      const reconnect = helpers.buildButton({
        labelKey: "deepseekBalanceReconnect",
        className: "deepseek-balance-reconnect",
      });
      const disconnect = helpers.buildButton({
        labelKey: "deepseekBalanceDisconnect",
        className: "deepseek-balance-disconnect",
      });
      const forget = helpers.buildButton({
        labelKey: "deepseekBalanceForget",
        tone: "danger",
        className: "deepseek-balance-forget",
      });
      controls.append(reconnect, disconnect, forget);
      card.appendChild(controls);
      const foot = document.createElement("span");
      foot.className = "row-desc";
      foot.textContent = t("deepseekBalanceDisconnectDesc");
      card.appendChild(foot);
      const link = helpers.buildButton({
        labelKey: "deepseekBalanceConsole",
        tone: "quiet",
        size: "compact",
        className: "deepseek-balance-console",
      });
      card.appendChild(link);
      let currentStatus = null;
      let busy = false;
      let feedback = null;
      let disposed = false;
      let statusRevision = 0;
      deepseekBalanceCards.add(applyStatus);
      helpers.registerMountedDisposable({
        dispose() {
          disposed = true;
          statusRevision++;
          deepseekBalanceCards.delete(applyStatus);
          input.value = "";
        },
      });

      function applyStatus(status) {
        if (disposed) return;
        statusRevision++;
        currentStatus = status;
        feedback = null;
        sync();
      }

      function sync() {
        const configured = currentStatus?.configured === true;
        const enabled = currentStatus?.collectionEnabled === true;
        statusLine.textContent =
          feedback ||
          (currentStatus
            ? deepseekBalanceStatusText(currentStatus)
            : t("deepseekBalanceStatusLoading"));
        helpers.setButtonState(connect, {
          disabled: busy || !currentStatus,
          labelKey: configured ? "deepseekBalanceReplace" : "deepseekBalanceConnect",
          pending: busy,
        });
        helpers.setTextInputState(input, { pending: busy });
        helpers.setButtonState(reconnect, {
          disabled: busy || !configured || !currentStatus?.decryptable,
        });
        reconnect.hidden = !configured;
        helpers.setButtonState(disconnect, { disabled: busy || !enabled });
        disconnect.hidden = !configured;
        helpers.setButtonState(forget, { disabled: busy || !configured || enabled });
        forget.hidden = !configured;
      }
      async function reloadStatus() {
        const revision = ++statusRevision;
        let status;
        try {
          status = await window.settingsAPI.getDeepseekBalanceStatus();
        } catch {
          status = {
            state: "error",
            reason: "runtime-unavailable",
          };
        }
        // A background push is newer than a status read started before it.
        // Removed cards must not update the replacement card through old work.
        if (disposed || revision !== statusRevision) return;
        currentStatus = status;
        sync();
      }
      async function runAction(invoke) {
        if (busy) return;
        busy = true;
        feedback = null;
        sync();
        let result;
        try {
          result = await invoke();
        } catch {
          result = {
            status: "error",
            reason: "runtime-unavailable",
          };
        }
        if (disposed) return;
        busy = false;
        if (result?.status !== "ok") {
          feedback = deepseekBalanceStatusText({
            state: result?.reason,
            reason: result?.reason || "runtime-unavailable",
          });
        }
        await reloadStatus();
      }
      function submitKey() {
        const apiKey = input.value;
        input.value = "";
        if (!apiKey) {
          helpers.setTextInputState(input, { invalid: true });
          return;
        }
        void runAction(() => window.settingsAPI.connectDeepseekBalance(apiKey));
      }
      connect.addEventListener("click", (event) => {
        event.stopPropagation();
        submitKey();
      });
      reconnect.addEventListener("click", (event) => {
        event.stopPropagation();
        void runAction(() => window.settingsAPI.reconnectDeepseekBalance());
      });
      disconnect.addEventListener("click", (event) => {
        event.stopPropagation();
        void runAction(() => window.settingsAPI.disconnectDeepseekBalance());
      });
      forget.addEventListener("click", async (event) => {
        event.stopPropagation();
        const actionId = await helpers.showSettingsConfirmModal({
          title: t("deepseekBalanceForgetConfirmTitle"),
          detail: t("deepseekBalanceForgetConfirm"),
          actions: [
            {
              id: "cancel",
              label: t("deepseekBalanceForgetCancel"),
              tone: "neutral",
              defaultFocus: true,
            },
            {
              id: "forget",
              label: t("deepseekBalanceForgetConfirmAction"),
              tone: "danger",
            },
          ],
        });
        if (actionId !== "forget") return;
        void runAction(() => window.settingsAPI.forgetDeepseekBalanceCredential());
      });
      link.addEventListener("click", (event) => {
        event.stopPropagation();
        window.settingsAPI.openExternal("https://platform.deepseek.com/api_keys");
      });
      action.addEventListener("click", (event) => {
        event.stopPropagation();
        panel.hidden = !panel.hidden;
        if (!panel.hidden) void reloadStatus();
      });
      sync();
      void reloadStatus();
      return [parts.element, panel];
    }

    function kimiQuotaStatusText(status) {
      const stateName = status && status.state;
      if (stateName === "unconfigured") return t("kimiQuotaStatusUnconfigured");
      if (stateName === "configured-disabled") return t("kimiQuotaStatusConfiguredDisabled");
      if (stateName === "agent-disabled") return t("kimiQuotaStatusAgentDisabled");
      if (stateName === "secure-storage-unavailable" || stateName === "credential-unreadable") {
        return t("kimiQuotaStatusSecureStorageUnavailable");
      }
      if (stateName === "refreshing") return t("kimiQuotaStatusRefreshing");
      if (stateName === "fresh" && Number.isFinite(status.lastQuotaCapturedAt)) {
        return t("kimiQuotaStatusFresh").replace(
          "{time}",
          new Date(status.lastQuotaCapturedAt).toLocaleString()
        );
      }
      if (stateName === "ready") return t("kimiQuotaStatusReady");
      if (status && status.reason) {
        return t("kimiQuotaStatusError").replace("{reason}", String(status.reason));
      }
      return t("kimiQuotaStatusLoading");
    }

    // Quota group for Kimi: one summary row whose button reveals the existing
    // quota card. The card itself is untouched; it just reports its state back so
    // the row's note and button always match the panel.
    function buildKimiQuotaRows() {
      const rowParts = helpers.buildSettingRow({
        labelKey: "kimiQuotaTitle",
        descriptionKey: "kimiQuotaDesc",
        className: "row-sub kimi-quota-row",
        controlClassName: "kimi-quota-row-control",
      });
      const row = rowParts.element;
      helpers.attachDescriptionDisclosure(row);
      const note = document.createElement("span");
      note.className = "row-note kimi-quota-note";
      note.textContent = t("kimiQuotaStatusLoading");
      rowParts.controlElement.appendChild(note);
      const action = helpers.buildButton({
        labelKey: "kimiQuotaRowConnect",
        size: "compact",
        className: "kimi-quota-row-action",
        disabled: true,
      });
      rowParts.controlElement.appendChild(action);

      const panel = document.createElement("div");
      panel.className = "kimi-quota-panel";
      panel.hidden = true;
      const card = buildKimiQuotaCard({
        onStatus(status) {
          const loaded = !!status.loaded;
          const configured = !!status.configured;
          const collectionEnabled = !!status.collectionEnabled;
          if (!loaded) {
            note.textContent = t("kimiQuotaStatusLoading");
            helpers.setButtonState(action, {
              labelKey: "kimiQuotaRowConnect",
              disabled: true,
              pending: false,
            });
            return;
          }
          if (!configured) {
            note.textContent = t("kimiQuotaRowUnconfigured");
          } else if (collectionEnabled) {
            note.textContent = t("kimiQuotaRowConnected");
          } else {
            note.textContent = t("kimiQuotaRowDisconnected");
          }
          helpers.setButtonState(action, {
            labelKey: configured ? "kimiQuotaRowManage" : "kimiQuotaRowConnect",
            disabled: false,
            pending: !!status.busy,
          });
        },
      });
      panel.appendChild(card);
      action.addEventListener("click", (ev) => {
        ev.stopPropagation();
        panel.hidden = !panel.hidden;
      });
      return [row, panel];
    }

    function buildKimiQuotaCard(options = {}) {
      const onStatus = typeof options.onStatus === "function" ? options.onStatus : null;
      const card = document.createElement("div");
      card.className = "row row-sub kimi-quota-card";

      const heading = document.createElement("div");
      heading.className = "kimi-quota-heading";
      const label = document.createElement("span");
      label.className = "row-label";
      label.textContent = t("kimiQuotaTitle");
      const desc = document.createElement("span");
      desc.className = "row-desc";
      desc.textContent = t("kimiQuotaDesc");
      heading.appendChild(label);
      heading.appendChild(desc);
      card.appendChild(heading);

      const statusLine = document.createElement("span");
      statusLine.className = "row-desc kimi-quota-status";
      statusLine.textContent = t("kimiQuotaStatusLoading");
      card.appendChild(statusLine);

      function makePasswordInput(onEnter) {
        return helpers.buildTextInput({
          type: "password",
          className: "kimi-quota-key-input",
          placeholder: t("kimiQuotaApiKeyPlaceholder"),
          autocomplete: "new-password",
          spellcheck: false,
          ariaLabel: t("kimiQuotaApiKeyPlaceholder"),
          stopPropagation: true,
          onEnter,
          onInput: (event) => helpers.setTextInputState(event.currentTarget, { invalid: false }),
        });
      }

      function makeConsoleLink() {
        const link = helpers.buildButton({
          labelKey: "kimiQuotaOpenConsole",
          tone: "quiet",
          size: "compact",
          className: "kimi-quota-console-link",
        });
        link.addEventListener("click", (event) => {
          event.stopPropagation();
          if (window.settingsAPI && typeof window.settingsAPI.openExternal === "function") {
            window.settingsAPI.openExternal("https://www.kimi.com/code/console");
          }
        });
        return link;
      }

      // ── Unconnected: one input, one primary action, quiet notes. The full
      // safety disclosure stays, but as a footnote instead of a wall above the
      // buttons; the Console link is a quiet link, not a competing button. ──
      const connectSection = document.createElement("div");
      connectSection.className = "kimi-quota-connect";
      connectSection.hidden = true;
      const connectRow = document.createElement("div");
      connectRow.className = "kimi-quota-connect-row";
      const connectInput = makePasswordInput((_event, input) => {
        submitKey(input, (apiKey) => window.settingsAPI.connectKimiQuota(apiKey));
      });
      const connectButton = helpers.buildButton({
        labelKey: "kimiQuotaConnect",
        tone: "accent",
        className: "kimi-quota-primary",
      });
      connectRow.appendChild(connectInput);
      connectRow.appendChild(connectButton);
      connectSection.appendChild(connectRow);
      const securityNote = document.createElement("span");
      securityNote.className = "row-desc kimi-quota-note";
      securityNote.textContent = t("kimiQuotaSecurityWarning");
      connectSection.appendChild(securityNote);
      const connectFoot = document.createElement("div");
      connectFoot.className = "kimi-quota-foot";
      const manualNote = document.createElement("span");
      manualNote.className = "row-desc";
      manualNote.textContent = t("kimiQuotaManualOnly");
      connectFoot.appendChild(manualNote);
      connectFoot.appendChild(makeConsoleLink());
      connectSection.appendChild(connectFoot);
      card.appendChild(connectSection);

      // ── Connected: account/status first, one primary action (Refresh, or
      // Reconnect while disconnected). Replace folds away behind a toggle; the
      // destructive/low-frequency actions live below a hairline, each with its
      // consequence spelled out — never beside the primary button. ──
      const manageSection = document.createElement("div");
      manageSection.className = "kimi-quota-manage";
      manageSection.hidden = true;

      const badges = document.createElement("div");
      badges.className = "kimi-quota-badges";
      const connBadge = document.createElement("span");
      connBadge.className = "kimi-quota-badge";
      connBadge.textContent = t("kimiQuotaConnectedBadge");
      const modeBadge = document.createElement("span");
      modeBadge.className = "kimi-quota-badge muted";
      modeBadge.textContent = t("kimiQuotaManualOnlyBadge");
      badges.appendChild(connBadge);
      badges.appendChild(modeBadge);
      manageSection.appendChild(badges);

      const primaryRow = document.createElement("div");
      primaryRow.className = "kimi-quota-primary-row";
      const refreshButton = helpers.buildButton({
        tone: "accent",
        className: "kimi-quota-primary",
      });
      const replaceToggle = helpers.buildButton({
        labelKey: "kimiQuotaReplace",
        tone: "quiet",
        size: "compact",
        ariaPressed: false,
      });
      primaryRow.appendChild(refreshButton);
      primaryRow.appendChild(replaceToggle);
      manageSection.appendChild(primaryRow);

      const replacePanel = document.createElement("div");
      replacePanel.className = "kimi-quota-replace";
      replacePanel.hidden = true;
      const replaceInput = makePasswordInput((_event, input) => {
        submitKey(input, (apiKey) => window.settingsAPI.connectKimiQuota(apiKey));
      });
      replacePanel.appendChild(replaceInput);
      const replaceActions = document.createElement("div");
      replaceActions.className = "kimi-quota-replace-actions";
      const replaceConfirm = helpers.buildButton({
        labelKey: "kimiQuotaReplaceConfirm",
        tone: "accent",
        size: "compact",
      });
      const replaceCancel = helpers.buildButton({
        labelKey: "kimiQuotaCancel",
        tone: "quiet",
        size: "compact",
      });
      replaceActions.appendChild(replaceConfirm);
      replaceActions.appendChild(replaceCancel);
      replacePanel.appendChild(replaceActions);
      manageSection.appendChild(replacePanel);

      const dangerZone = document.createElement("div");
      dangerZone.className = "kimi-quota-danger";
      const disconnectRow = document.createElement("div");
      disconnectRow.className = "kimi-quota-danger-row";
      const disconnectButton = helpers.buildButton({
        labelKey: "kimiQuotaDisconnect",
        size: "compact",
      });
      const disconnectDesc = document.createElement("span");
      disconnectDesc.className = "row-desc kimi-quota-danger-desc";
      disconnectDesc.textContent = t("kimiQuotaDisconnectDesc");
      disconnectRow.appendChild(disconnectButton);
      disconnectRow.appendChild(disconnectDesc);
      dangerZone.appendChild(disconnectRow);
      const forgetRow = document.createElement("div");
      forgetRow.className = "kimi-quota-danger-row";
      const forgetButton = helpers.buildButton({
        labelKey: "kimiQuotaForgetLocal",
        tone: "danger",
        size: "compact",
      });
      const forgetDesc = document.createElement("span");
      forgetDesc.className = "row-desc kimi-quota-danger-desc";
      forgetDesc.textContent = t("kimiQuotaForgetDesc");
      forgetRow.appendChild(forgetButton);
      forgetRow.appendChild(forgetDesc);
      dangerZone.appendChild(forgetRow);
      const revokeLine = document.createElement("div");
      revokeLine.className = "kimi-quota-foot";
      const revokeNote = document.createElement("span");
      revokeNote.className = "row-desc kimi-quota-revoke-note";
      revokeNote.textContent = t("kimiQuotaRevokeNote");
      revokeLine.appendChild(revokeNote);
      revokeLine.appendChild(makeConsoleLink());
      dangerZone.appendChild(revokeLine);
      manageSection.appendChild(dangerZone);
      card.appendChild(manageSection);

      let currentStatus = null;
      let statusLoaded = false;
      let busy = false;
      let replaceOpen = false;
      let pendingButton = null;

      function setReplaceOpen(open) {
        replaceOpen = open;
        replacePanel.hidden = !open;
        helpers.setButtonState(replaceToggle, {
          disabled: busy || open,
          ariaPressed: open,
        });
        if (!open) replaceInput.value = "";
      }

      function syncControls() {
        const configured = !!(currentStatus && currentStatus.configured);
        const decryptable = !!(currentStatus && currentStatus.decryptable);
        const collectionEnabled = !!(currentStatus && currentStatus.collectionEnabled);
        const agentEnabled = !currentStatus || currentStatus.agentEnabled !== false;

        // No flash of the wrong view: both sections stay hidden until the first
        // status read, and the connect card never shows a status line.
        connectSection.hidden = !statusLoaded || configured;
        manageSection.hidden = !statusLoaded || !configured;
        statusLine.hidden = statusLoaded && !configured && !busy;

        // The single primary action: Refresh while connected, Reconnect with
        // the stored key while disconnected. Reconnect/Refresh both stay
        // manual-only user actions, exactly like Connect.
        helpers.setButtonState(refreshButton, {
          labelKey: collectionEnabled ? "kimiQuotaRefresh" : "kimiQuotaReconnect",
          disabled: busy || !decryptable || (collectionEnabled && !agentEnabled),
          pending: pendingButton === refreshButton,
        });
        helpers.setButtonState(connectButton, {
          disabled: busy,
          pending: pendingButton === connectButton,
        });
        helpers.setTextInputState(connectInput, { pending: busy });
        helpers.setTextInputState(replaceInput, { pending: busy });
        helpers.setButtonState(replaceConfirm, {
          disabled: busy,
          pending: pendingButton === replaceConfirm,
        });
        helpers.setButtonState(replaceCancel, { disabled: busy });
        helpers.setButtonState(replaceToggle, {
          disabled: busy || replaceOpen,
          ariaPressed: replaceOpen,
        });
        replacePanel.hidden = !replaceOpen;
        disconnectRow.hidden = !collectionEnabled;
        helpers.setButtonState(disconnectButton, {
          disabled: busy,
          pending: pendingButton === disconnectButton,
        });
        // Forget is only legal once collection is off (the runtime enforces
        // "disconnect-required"); the disabled state plus its desc says so.
        helpers.setButtonState(forgetButton, {
          disabled: busy || collectionEnabled,
          pending: pendingButton === forgetButton,
        });
        statusLine.textContent = busy
          ? t("kimiQuotaStatusRefreshing")
          : kimiQuotaStatusText(currentStatus);
        if (onStatus) onStatus({ loaded: statusLoaded, configured, collectionEnabled, busy });
      }

      async function reloadStatus() {
        if (!window.settingsAPI || typeof window.settingsAPI.getKimiQuotaStatus !== "function") {
          currentStatus = { status: "error", reason: "runtime-unavailable" };
        } else {
          try {
            currentStatus = await window.settingsAPI.getKimiQuotaStatus();
          } catch {
            currentStatus = { status: "error", reason: "runtime-unavailable" };
          }
        }
        statusLoaded = true;
        if (card.isConnected === false) return;
        syncControls();
      }

      async function runAction(invoke, sourceButton) {
        if (busy) return;
        busy = true;
        pendingButton = sourceButton || null;
        setReplaceOpen(false);
        syncControls();
        let result;
        try {
          result = await invoke();
        } catch {
          result = { status: "error", reason: "runtime-unavailable" };
        }
        busy = false;
        pendingButton = null;
        await reloadStatus();
        if (!result || result.status !== "ok") {
          const reason = (result && (result.reason || result.message)) || "unknown-error";
          ops.showToast(t("kimiQuotaStatusError").replace("{reason}", reason), { error: true });
        }
        return result;
      }

      function submitKey(input, invoke) {
        const apiKey = input.value;
        input.value = "";
        if (!apiKey) {
          helpers.setTextInputState(input, { invalid: true });
          input.focus();
          ops.showToast(t("kimiQuotaKeyRequired"), { error: true });
          return;
        }
        runAction(() => invoke(apiKey), input === connectInput ? connectButton : replaceConfirm);
      }

      connectButton.addEventListener("click", (event) => {
        event.stopPropagation();
        submitKey(connectInput, (apiKey) => window.settingsAPI.connectKimiQuota(apiKey));
      });
      refreshButton.addEventListener("click", (event) => {
        event.stopPropagation();
        const collectionEnabled = !!(currentStatus && currentStatus.collectionEnabled);
        runAction(
          () =>
            collectionEnabled
              ? window.settingsAPI.refreshKimiQuota()
              : window.settingsAPI.reconnectKimiQuota(),
          refreshButton
        );
      });
      replaceToggle.addEventListener("click", (event) => {
        event.stopPropagation();
        setReplaceOpen(true);
      });
      replaceCancel.addEventListener("click", (event) => {
        event.stopPropagation();
        setReplaceOpen(false);
      });
      replaceConfirm.addEventListener("click", (event) => {
        event.stopPropagation();
        submitKey(replaceInput, (apiKey) => window.settingsAPI.connectKimiQuota(apiKey));
      });
      disconnectButton.addEventListener("click", (event) => {
        event.stopPropagation();
        runAction(() => window.settingsAPI.disconnectKimiQuota(), disconnectButton);
      });
      forgetButton.addEventListener("click", async (event) => {
        event.stopPropagation();
        const actionId = await helpers.showSettingsConfirmModal({
          title: t("kimiQuotaForgetConfirmTitle"),
          detail: t("kimiQuotaForgetConfirm"),
          actions: [
            {
              id: "cancel",
              label: t("kimiQuotaForgetCancel"),
              tone: "neutral",
              defaultFocus: true,
            },
            {
              id: "forget",
              label: t("kimiQuotaForgetConfirmAction"),
              tone: "danger",
            },
          ],
        });
        if (actionId !== "forget") return;
        runAction(() => window.settingsAPI.forgetKimiQuotaCredential(), forgetButton);
      });
      syncControls();
      void reloadStatus();
      return card;
    }

    return {
      applyDeepseekBalanceStatus,
      buildDeepseekBalanceRows,
      buildKimiQuotaRows,
    };
  }

  root.ClawdSettingsTabAgentsProviderQuota = { create };
})(globalThis);
