"use strict";

// Slack one-way push notification channel UI for Settings.
(function initSettingsChannelSlack(root) {
  let state = null;
  let helpers = null;
  let ops = null;
  let shared = null;

  const t = (...args) => shared.t(...args);
  const callCommand = (...args) => shared.callCommand(...args);
  const isPushChannelsBodyVisible = (...args) => shared.isPushChannelsBodyVisible(...args);
  const requestBodyRender = (...args) => shared.requestBodyRender(...args);
  const markBodyFocusTarget = (...args) => shared.markBodyFocusTarget(...args);
  const buildChannelHeader = (...args) => shared.buildChannelHeader(...args);
  const buildChannelSetup = (...args) => shared.buildChannelSetup(...args);
  const buildChannelTestFooter = (...args) => shared.buildChannelTestFooter(...args);
  const buildChannelSwitchRow = (...args) => shared.buildChannelSwitchRow(...args);

  // ── Slack (one-way notifications) ──────────────────────────────────────────
  // Webhook / chat.postMessage are stateless, so this card is simpler than the
  // Feishu one: no platform switch, no connection timeout, and no "starting"
  // poll — a config is either usable ("configured") or not. Slack cannot resolve
  // approvals here (webhook is one-way); it only sends done/error/permission
  // pings.
  const slackView = {
    status: null,
    statusSeq: 0,
    statusLoading: false,
    statusForceRenderPending: false,
    secretInfo: null,
    secretInfoSeq: 0,
    secretInfoLoading: false,
    secretInfoForceRenderPending: false,
    secretPending: false,
    secretEditing: false,
    configPending: false,
    testPending: false,
    formDraft: null,
    formDirty: { webhookUrl: false, botToken: false, channelId: false },
  };

  function currentSlackConfig() {
    const cfg = state.snapshot && state.snapshot.slackNotify;
    return {
      enabled: !!(cfg && cfg.enabled),
      channelId: cfg && typeof cfg.channelId === "string" ? cfg.channelId : "",
      notifyOnDone: !cfg || cfg.notifyOnDone !== false,
      notifyOnError: !cfg || cfg.notifyOnError !== false,
      notifyOnPermission: !cfg || cfg.notifyOnPermission !== false,
      outputMode: cfg && cfg.outputMode === "full" ? "full" : "off",
    };
  }

  function getSlackFormDraft() {
    if (!slackView.formDraft) {
      slackView.formDraft = {
        webhookUrl: "",
        botToken: "",
        channelId: currentSlackConfig().channelId,
      };
    }
    const savedChannelId = currentSlackConfig().channelId;
    if (slackView.formDirty.channelId && slackView.formDraft.channelId.trim() === savedChannelId) {
      // The settings broadcast has caught up with a successful write (or the
      // user typed the already-saved value). The draft is pristine again.
      slackView.formDraft.channelId = savedChannelId;
      slackView.formDirty.channelId = false;
    } else if (!slackView.formDirty.channelId) {
      // Keep an untouched field in sync with store updates. Secret inputs are
      // replacement-only and intentionally stay blank until the user types.
      slackView.formDraft.channelId = savedChannelId;
    }
    return slackView.formDraft;
  }

  function setSlackFormDraftValue(field, value) {
    getSlackFormDraft()[field] = String(value == null ? "" : value);
    slackView.formDirty[field] = true;
  }

  function clearSubmittedSlackSecretDraft(payload) {
    const draft = getSlackFormDraft();
    for (const field of ["webhookUrl", "botToken"]) {
      if (!Object.hasOwn(payload, field)) continue;
      if (draft[field].trim() === payload[field]) {
        draft[field] = "";
        slackView.formDirty[field] = false;
      }
    }
  }

  function slackStatusRenderKey(status) {
    const s = status && typeof status === "object" ? status : {};
    return [
      s.enabled === true ? "1" : "0",
      s.ready === true ? "1" : "0",
      s.transportConfigured === true ? "1" : "0",
      s.configured === true ? "1" : "0",
      s.credentialsPresent === true ? "1" : "0",
      s.reason || "",
      s.transport || "",
      s.secretsStored === true ? "1" : "0",
      s.webhookConfigured === true ? "1" : "0",
      s.botTokenConfigured === true ? "1" : "0",
    ].join("");
  }

  function slackSecretInfoRenderKey(info) {
    const i = info && typeof info === "object" ? info : {};
    return [i.configured === true ? "1" : "0", i.webhookUrl || "", i.botToken || ""].join("");
  }

  // Gate the first paint on a meaningful status, exactly like Feishu: an empty
  // {status:"ok"} with no state must NOT trigger a repaint, or every render
  // churns one extra frame before anything is configured.
  function slackStatusNeedsRender(status) {
    const s = status && typeof status === "object" ? status : {};
    return !!(
      s.ready === true ||
      s.transportConfigured === true ||
      s.configured === true ||
      s.credentialsPresent === true ||
      s.secretsStored === true ||
      s.enabled === true
    );
  }

  function slackSecretInfoNeedsRender(info) {
    return !!(info && info.configured);
  }

  function refreshSlackStatus({ forceRender = false } = {}) {
    if (slackView.statusLoading) {
      if (forceRender) slackView.statusForceRenderPending = true;
      return;
    }
    slackView.statusLoading = true;
    const seq = ++slackView.statusSeq;
    callCommand("slackNotify.status").then((result) => {
      if (seq !== slackView.statusSeq) return;
      slackView.statusLoading = false;
      const previousStatus = slackView.status;
      const hadStatus = !!previousStatus;
      const updated = result && result.status === "ok";
      const nextStatus = updated ? result.state || null : previousStatus;
      const shouldForceRender = forceRender || slackView.statusForceRenderPending;
      slackView.statusForceRenderPending = false;
      const changed =
        updated && slackStatusRenderKey(previousStatus) !== slackStatusRenderKey(nextStatus);
      if (updated) slackView.status = result.state || null;
      const initialVisibleChange = !hadStatus && slackStatusNeedsRender(nextStatus);
      if (
        (shouldForceRender || (updated && (initialVisibleChange || (hadStatus && changed)))) &&
        isPushChannelsBodyVisible()
      ) {
        requestBodyRender();
      }
    });
  }

  function refreshSlackSecretInfo({ forceRender = false } = {}) {
    if (slackView.secretInfoLoading) {
      if (forceRender) slackView.secretInfoForceRenderPending = true;
      return;
    }
    slackView.secretInfoLoading = true;
    const seq = ++slackView.secretInfoSeq;
    callCommand("slackNotify.secretInfo").then((result) => {
      if (seq !== slackView.secretInfoSeq) return;
      slackView.secretInfoLoading = false;
      const previous = slackView.secretInfo;
      const updated = result && result.status === "ok";
      const next = updated
        ? {
            configured: result.configured === true,
            webhookUrl: result.webhookUrl || "",
            botToken: result.botToken || "",
          }
        : previous;
      const shouldForceRender = forceRender || slackView.secretInfoForceRenderPending;
      slackView.secretInfoForceRenderPending = false;
      const changed =
        updated && slackSecretInfoRenderKey(previous) !== slackSecretInfoRenderKey(next);
      if (updated) slackView.secretInfo = next;
      const initialVisibleChange = !previous && slackSecretInfoNeedsRender(next);
      if (
        (shouldForceRender || (updated && (initialVisibleChange || (previous && changed)))) &&
        isPushChannelsBodyVisible()
      ) {
        requestBodyRender();
      }
    });
  }

  // A configured transport and an active notifier are different states. Keep
  // the transport/configured fallbacks for older main-process payloads while
  // preferring the explicit transportConfigured + ready axes.
  function slackTransportConfigured() {
    const s = slackView.status || {};
    if (typeof s.transportConfigured === "boolean") return s.transportConfigured;
    if (s.transport === "webhook" || s.transport === "bot") return true;
    return s.configured === true;
  }

  function slackReady() {
    const s = slackView.status || {};
    if (typeof s.ready === "boolean") return s.ready;
    return slackTransportConfigured() && s.enabled === true;
  }

  function deriveSlackCardKind() {
    if (slackReady()) return "running";
    if (slackTransportConfigured()) return "ready";
    return "incomplete";
  }

  function deriveSlackStatus() {
    const kind = deriveSlackCardKind();
    if (kind === "running") {
      return { tone: "ok", text: `${t("slackNotifyCardRunning")} · ${slackTransportLine()}` };
    }
    if (kind === "ready") return { tone: "warn", text: t("slackNotifyCardReadyToEnable") };
    return { tone: "off", text: t("slackNotifyCardMissingSecret") };
  }

  function slackSecretsConfigured() {
    const s = slackView.status || {};
    return (
      !!(slackView.secretInfo && slackView.secretInfo.configured) ||
      s.secretsStored === true ||
      s.credentialsPresent === true
    );
  }

  // Which credential is actually carrying messages right now — a saved webhook
  // silently outranks a saved bot token, which is confusing without a label.
  function slackTransportLine() {
    const s = slackView.status || {};
    if (s.transport === "webhook") return t("slackNotifyTransportWebhook");
    if (s.transport === "bot") return t("slackNotifyTransportBot");
    return t("slackNotifyTransportNone");
  }

  function buildSlackChannelCard() {
    const kind = deriveSlackCardKind();
    const cfg = currentSlackConfig();
    const configured = slackTransportConfigured() || cfg.enabled;
    const defaultCollapsed = kind === "running";
    const header = buildChannelHeader(
      t("slackNotifyChannelName"),
      deriveSlackStatus(),
      "settings-slack-notify-enabled-label"
    );

    const children = [];
    if (!configured) {
      children.push(
        buildChannelSetup({
          steps: [[buildSlackSecretsRow(), buildSlackChannelIdRow()]],
          footText: t("slackSetupFoot"),
        })
      );
    } else {
      const secretsRow = buildSlackSecretsRow();
      const channelIdRow = buildSlackChannelIdRow();
      const eventRows = [
        buildChannelSwitchRow({
          channelPrefix: "slack",
          labelKey: "slackNotifyEventDone",
          descKey: "slackNotifyEventDoneDesc",
          value: cfg.notifyOnDone,
          pending: slackView.configPending,
          onToggle: (value) => saveSlackConfig({ ...currentSlackConfig(), notifyOnDone: value }),
        }),
        buildChannelSwitchRow({
          channelPrefix: "slack",
          labelKey: "slackNotifyEventError",
          descKey: "slackNotifyEventErrorDesc",
          value: cfg.notifyOnError,
          pending: slackView.configPending,
          onToggle: (value) => saveSlackConfig({ ...currentSlackConfig(), notifyOnError: value }),
        }),
        buildChannelSwitchRow({
          channelPrefix: "slack",
          labelKey: "slackNotifyEventPermission",
          descKey: "slackNotifyEventPermissionDesc",
          value: cfg.notifyOnPermission,
          pending: slackView.configPending,
          onToggle: (value) =>
            saveSlackConfig({ ...currentSlackConfig(), notifyOnPermission: value }),
        }),
        buildChannelSwitchRow({
          channelPrefix: "slack",
          labelKey: "slackNotifyOutputMode",
          descKey: "slackNotifyOutputModeDesc",
          value: cfg.outputMode === "full",
          pending: slackView.configPending,
          onToggle: (value) => {
            if (value) {
              return helpers
                .showSettingsConfirmModal({
                  title: t("slackNotifyOutputModeFullConfirmTitle"),
                  detail: t("slackNotifyOutputModeFullConfirm"),
                  actions: [
                    {
                      id: "cancel",
                      label: t("telegramApprovalCancel"),
                      tone: "neutral",
                      defaultFocus: true,
                    },
                    {
                      id: "confirm",
                      label: t("slackNotifyOutputModeFullConfirmAction"),
                      tone: "danger",
                    },
                  ],
                })
                .then((actionId) => {
                  if (actionId !== "confirm") return false;
                  return saveSlackConfig({ ...currentSlackConfig(), outputMode: "full" });
                });
            }
            return saveSlackConfig({ ...currentSlackConfig(), outputMode: "off" });
          },
        }),
      ];
      // Slack shows the privacy warning on the stored-credential note, so the
      // credentials row folds both description segments into one (i) toggle.
      helpers.attachDescriptionDisclosure(secretsRow, { includeExtra: true });
      for (const row of [channelIdRow, ...eventRows]) {
        helpers.attachDescriptionDisclosure(row);
      }
      children.push(
        helpers.buildDetailGroup(t("settingsGroupConnection"), [secretsRow, channelIdRow])
      );
      children.push(helpers.buildDetailGroup(t("settingsGroupNotifications"), eventRows));
      children.push(
        buildChannelTestFooter({
          available: slackTransportConfigured(),
          pending: slackView.testPending,
          hint: t("slackNotifyCardMissingSecret"),
          note: slackTransportLine(),
          labelKey: "slackNotifySendTest",
          pendingLabelKey: "slackNotifyTesting",
          onClick: sendSlackTest,
        })
      );
    }

    return helpers.buildCollapsibleGroup({
      id: "remote-approval.slack",
      headerContent: header.element,
      headerAction: configured
        ? buildSlackEnabledSwitch({ statusTextId: header.statusTextId })
        : null,
      defaultCollapsed,
      className: "remote-approval-channel-card slack-notify-channel-card",
      children: children.filter(Boolean),
    });
  }

  function buildSlackSecretInput(placeholderKey, secret, onEnter) {
    return helpers.buildTextInput({
      type: secret ? "password" : "text",
      autocomplete: "off",
      spellcheck: false,
      placeholder: t(placeholderKey),
      className: "tg-approval-input",
      ariaLabel: t(placeholderKey),
      pending: slackView.secretPending,
      lockWhilePending: false,
      onEnter,
    });
  }

  function buildSlackSecretsRow() {
    const configured = slackSecretsConfigured();
    const info = slackView.secretInfo;
    const rowParts = helpers.buildSettingRow({
      labelKey: "slackNotifySecretsLabel",
      descriptionKey: configured ? "slackNotifySecretsReplaceHint" : "slackNotifySecretsHint",
      className: "tg-approval-token-edit-row slack-notify-secrets-row",
      controlClassName: "tg-approval-input-row slack-notify-secrets-grid",
    });
    const row = rowParts.element;
    const text = rowParts.textElement;
    const ctrl = rowParts.controlElement;
    // One line per stored credential. Previously only the webhook mask showed,
    // so a bot-token-only setup looked unconfigured, and there was no way to
    // tell which of two saved credentials was actually in use.
    for (const [field, mask, clearedKey] of [
      ["webhookUrl", info && info.webhookUrl, "slackNotifyClearedWebhook"],
      ["botToken", info && info.botToken, "slackNotifyClearedToken"],
    ]) {
      if (!mask) continue;
      const line = document.createElement("span");
      line.className = "tg-approval-token-current";
      line.textContent = t("slackNotifySecretsCurrent").replace("{masked}", mask);
      const clear = helpers.buildButton({
        labelKey: "slackNotifyClear",
        size: "compact",
        disabled: slackView.secretPending,
        pending: slackView.secretPending,
      });
      clear.addEventListener("click", () => clearSlackSecret(field, clearedKey));
      line.appendChild(document.createTextNode(" "));
      line.appendChild(clear);
      text.insertBefore(line, rowParts.descriptionElement);
    }
    // Local removal is not revocation — say so where the button is.
    if (info && (info.webhookUrl || info.botToken)) {
      const note = document.createElement("span");
      note.className = "row-desc row-desc-extra";
      note.textContent = t("slackNotifyRevokeNote");
      text.insertBefore(note, rowParts.descriptionElement);
    }
    const submitSecretsOnEnter = () => saveBtn.click();
    const webhookInput = buildSlackSecretInput(
      "slackNotifyWebhookPlaceholder",
      true,
      submitSecretsOnEnter
    );
    const botTokenInput = buildSlackSecretInput(
      "slackNotifyBotTokenPlaceholder",
      true,
      submitSecretsOnEnter
    );
    const draft = getSlackFormDraft();
    webhookInput.value = draft.webhookUrl;
    botTokenInput.value = draft.botToken;
    webhookInput.addEventListener("input", () => {
      helpers.setTextInputState(webhookInput, { invalid: false });
      setSlackFormDraftValue("webhookUrl", webhookInput.value);
    });
    botTokenInput.addEventListener("input", () => {
      helpers.setTextInputState(botTokenInput, { invalid: false });
      setSlackFormDraftValue("botToken", botTokenInput.value);
    });

    const saveBtn = helpers.buildButton({
      labelKey: slackView.secretPending ? "slackNotifySaving" : "slackNotifySaveSecrets",
      tone: "accent",
      disabled: slackView.secretPending,
      pending: slackView.secretPending,
    });
    saveBtn.addEventListener("click", () => {
      // Only send fields the user typed; blank means "keep the stored value"
      // (the writer preserves untouched keys), so saving a new webhook does not
      // wipe a stored bot token. The per-credential Remove buttons clear the
      // local copy; only deleting/revoking it in Slack makes it unusable to
      // anyone else — see docs/guides/slack-notifications.md.
      const payload = {};
      const webhook = webhookInput.value.trim();
      const botToken = botTokenInput.value.trim();
      if (webhook) payload.webhookUrl = webhook;
      if (botToken) payload.botToken = botToken;
      if (!configured && !webhook && !botToken) {
        helpers.setTextInputState(webhookInput, { invalid: true });
        helpers.setTextInputState(botTokenInput, { invalid: true });
        webhookInput.focus();
        ops.showToast(t("slackNotifySecretsRequired"), { error: true });
        return;
      }
      if (!webhook && !botToken) {
        helpers.setTextInputState(webhookInput, { invalid: true });
        helpers.setTextInputState(botTokenInput, { invalid: true });
        webhookInput.focus();
        ops.showToast(t("slackNotifySecretsEmpty"), { error: true });
        return;
      }
      slackView.secretPending = true;
      requestBodyRender();
      callCommand("slackNotify.setSecrets", payload).then((result) => {
        slackView.secretPending = false;
        if (!result || result.status !== "ok") {
          ops.showToast(localizeSlackError(result), { error: true });
          requestBodyRender();
          return;
        }
        ops.showToast(t("slackNotifySecretsSaved"));
        clearSubmittedSlackSecretDraft(payload);
        slackView.secretInfo = null;
        slackView.status = null;
        refreshSlackSecretInfo({ forceRender: true });
        refreshSlackStatus({ forceRender: true });
      });
    });

    ctrl.appendChild(webhookInput);
    ctrl.appendChild(botTokenInput);
    ctrl.appendChild(saveBtn);
    return row;
  }

  // An explicit empty string is the backend's "clear this field" signal. The
  // save path only sends fields you typed into, which is why a stored webhook
  // could not be removed — or switched away from — without editing the file.
  function clearSlackSecret(field, toastKey) {
    slackView.secretPending = true;
    requestBodyRender();
    callCommand("slackNotify.setSecrets", { [field]: "" }).then((result) => {
      slackView.secretPending = false;
      if (!result || result.status !== "ok") {
        ops.showToast(localizeSlackError(result), { error: true });
        requestBodyRender();
        return;
      }
      ops.showToast(t(toastKey));
      // This removes the stored credential shown by the masked status line; it
      // does not submit the replacement input beside it. Keep that unsaved
      // draft intact across the status refresh.
      slackView.secretInfo = null;
      slackView.status = null;
      refreshSlackSecretInfo({ forceRender: true });
      refreshSlackStatus({ forceRender: true });
    });
  }

  // Stable codes from the main process become sentences here. Reporting every
  // failure as "Slack rejected the message" told the user nothing actionable.
  function localizeSlackError(result) {
    const code = result && (result.code || result.errorClass);
    const byCode = {
      "not-found": "slackNotifyErrNotFound",
      unauthorized: "slackNotifyErrUnauthorized",
      "rate-limited": "slackNotifyErrRateLimited",
      network: "slackNotifyErrNetwork",
      timeout: "slackNotifyErrNetwork",
      "invalid-webhook": "slackNotifyErrInvalidWebhook",
      "invalid-bot-token": "slackNotifyErrInvalidToken",
      "slack-missing_scope": "slackNotifyErrMissingScope",
      "slack-channel_not_found": "slackNotifyErrChannelNotFound",
      "slack-not_in_channel": "slackNotifyErrNotInChannel",
      "write-failed": "slackNotifySecretsSaveFailed",
    };
    if (byCode[code]) return t(byCode[code]);
    const detail = result && result.message ? ` (${result.message})` : "";
    return t("slackNotifyTestFailed") + detail;
  }

  function buildSlackChannelIdRow() {
    const rowParts = helpers.buildSettingRow({
      labelKey: "slackNotifyChannelIdLabel",
      descriptionKey: "slackNotifyChannelIdHint",
      className: "tg-approval-recipient-row slack-notify-channel-row",
      controlClassName: "tg-approval-input-row",
    });
    const row = rowParts.element;
    const ctrl = rowParts.controlElement;
    const input = helpers.buildTextInput({
      type: "text",
      autocomplete: "off",
      spellcheck: false,
      placeholder: t("slackNotifyChannelIdPlaceholder"),
      className: "tg-approval-input",
      value: getSlackFormDraft().channelId,
      labelledBy: rowParts.labelElement.id,
      describedBy: rowParts.descriptionElement.id,
      pending: slackView.configPending,
      lockWhilePending: false,
      onEnter: () => saveBtn.click(),
      onInput: () => setSlackFormDraftValue("channelId", input.value),
    });

    const saveBtn = helpers.buildButton({
      labelKey: slackView.configPending ? "slackNotifySaving" : "slackNotifySaveChannel",
      tone: "accent",
      disabled: slackView.configPending,
      pending: slackView.configPending,
    });
    saveBtn.addEventListener("click", () => {
      const channelId = input.value.trim();
      saveSlackConfig({ ...currentSlackConfig(), channelId }).then((saved) => {
        // The field remains editable while the async write is pending. Do not
        // replace a newer draft when the earlier request eventually succeeds.
        if (saved && getSlackFormDraft().channelId.trim() === channelId) {
          slackView.formDraft.channelId = channelId;
          slackView.formDirty.channelId = currentSlackConfig().channelId !== channelId;
        }
      });
    });

    ctrl.appendChild(input);
    ctrl.appendChild(saveBtn);
    return row;
  }

  function buildSlackEnabledSwitch({ statusTextId }) {
    const cfg = currentSlackConfig();
    const canToggle = slackTransportConfigured() || cfg.enabled;
    const control = helpers.buildSwitch({
      checked: cfg.enabled,
      pending: slackView.configPending,
      disabled: !canToggle,
      ariaLabel: t("slackNotifyToggle"),
      ariaDescribedBy: statusTextId,
      stopPropagation: true,
      onToggle: () => saveSlackConfig({ ...cfg, enabled: !cfg.enabled }),
    });
    return markBodyFocusTarget(control.element, "remote-approval-slack-toggle");
  }

  function sendSlackTest() {
    if (slackView.testPending) return;
    slackView.testPending = true;
    requestBodyRender();
    callCommand("slackNotify.test").then((result) => {
      slackView.testPending = false;
      if (result && result.status === "ok") {
        ops.showToast(t("slackNotifyTestSent"));
      } else {
        ops.showToast(localizeSlackError(result), { error: true });
      }
      slackView.status = null;
      refreshSlackStatus({ forceRender: true });
    });
  }

  function saveSlackConfig(next, options = {}) {
    if (!window.settingsAPI || typeof window.settingsAPI.update !== "function") {
      ops.showToast(t("toastSaveFailed") + "settings API unavailable", { error: true });
      return Promise.resolve(false);
    }
    slackView.configPending = true;
    requestBodyRender();
    return window.settingsAPI
      .update("slackNotify", next)
      .then((result) => {
        slackView.configPending = false;
        if (!result || result.status !== "ok") {
          ops.showToast((result && result.message) || t("toastSaveFailed"), { error: true });
          requestBodyRender();
          return false;
        }
        ops.showToast(t("slackNotifyConfigSaved"));
        slackView.status = null;
        refreshSlackStatus({ forceRender: true });
        return true;
      })
      .catch((err) => {
        slackView.configPending = false;
        ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
        requestBodyRender();
        return false;
      });
  }

  function init(core, sharedApi) {
    state = core.state;
    helpers = core.helpers;
    ops = core.ops;
    shared = sharedApi;
  }

  root.ClawdSettingsChannelSlack = {
    init,
    buildSlackChannelCard,
    refreshSlackStatus,
    refreshSlackSecretInfo,
  };
})(globalThis);
