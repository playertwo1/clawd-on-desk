"use strict";

// ntfy one-way push notification channel UI for Settings.
(function initSettingsChannelNtfy(root) {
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
  const buildChannelTestFooter = (...args) => shared.buildChannelTestFooter(...args);
  const buildChannelSwitchRow = (...args) => shared.buildChannelSwitchRow(...args);

  // ── ntfy (one-way push on turn end) ─────────────────────────────────────
  const ntfyView = {
    status: null,
    statusSeq: 0,
    statusLoading: false,
    tokenInfo: null,
    tokenInfoSeq: 0,
    tokenInfoLoading: false,
    tokenPending: false,
    configPending: false,
    testPending: false,
    formDraft: null,
    formDirty: { serverUrl: false, topic: false },
    tokenDraft: "",
  };

  function currentNtfyConfig() {
    const cfg = state.snapshot && state.snapshot.ntfyNotify;
    return {
      enabled: !!(cfg && cfg.enabled),
      serverUrl:
        cfg && typeof cfg.serverUrl === "string" && cfg.serverUrl
          ? cfg.serverUrl
          : "https://ntfy.sh",
      topic: cfg && typeof cfg.topic === "string" ? cfg.topic : "",
      notifyOnDone: !cfg || cfg.notifyOnDone !== false,
      notifyOnError: !cfg || cfg.notifyOnError !== false,
      outputMode: cfg && cfg.outputMode === "full" ? "full" : "off",
    };
  }

  function getNtfyFormDraft() {
    const saved = currentNtfyConfig();
    if (!ntfyView.formDraft) {
      ntfyView.formDraft = { serverUrl: saved.serverUrl, topic: saved.topic };
    }
    if (!ntfyView.formDirty.serverUrl) ntfyView.formDraft.serverUrl = saved.serverUrl;
    if (!ntfyView.formDirty.topic) ntfyView.formDraft.topic = saved.topic;
    return ntfyView.formDraft;
  }

  function refreshNtfyStatus(options = {}) {
    if (ntfyView.statusLoading && !options.forceRender) return;
    ntfyView.statusLoading = true;
    const seq = ++ntfyView.statusSeq;
    callCommand("ntfyNotify.status")
      .then((res) => {
        ntfyView.statusLoading = false;
        if (seq !== ntfyView.statusSeq) return;
        const prevInsecure = !!(ntfyView.status && ntfyView.status.insecureHttp);
        if (res && res.status === "ok" && res.state) ntfyView.status = res.state;
        const nextInsecure = !!(ntfyView.status && ntfyView.status.insecureHttp);
        if ((options.forceRender || prevInsecure !== nextInsecure) && isPushChannelsBodyVisible()) {
          requestBodyRender();
        }
      })
      .catch(() => {
        ntfyView.statusLoading = false;
      });
  }

  function refreshNtfyTokenInfo(options = {}) {
    if (ntfyView.tokenInfoLoading && !options.forceRender) return;
    ntfyView.tokenInfoLoading = true;
    const seq = ++ntfyView.tokenInfoSeq;
    callCommand("ntfyNotify.tokenInfo")
      .then((res) => {
        ntfyView.tokenInfoLoading = false;
        if (seq !== ntfyView.tokenInfoSeq) return;
        const prev = ntfyView.tokenInfo;
        const prevKey = prev ? `${prev.configured ? 1 : 0}:${prev.masked || ""}` : "0:";
        if (res && res.status === "ok") {
          ntfyView.tokenInfo = { configured: !!res.configured, masked: res.masked || "" };
        }
        const next = ntfyView.tokenInfo;
        const nextKey = next ? `${next.configured ? 1 : 0}:${next.masked || ""}` : "0:";
        if ((options.forceRender || prevKey !== nextKey) && isPushChannelsBodyVisible()) {
          requestBodyRender();
        }
      })
      .catch(() => {
        ntfyView.tokenInfoLoading = false;
      });
  }

  function saveNtfyConfig(next, options = {}) {
    if (!window.settingsAPI || typeof window.settingsAPI.update !== "function") {
      ops.showToast(`${t("toastSaveFailed")}settings API unavailable`, { error: true });
      return Promise.resolve(false);
    }
    ntfyView.configPending = true;
    requestBodyRender();
    return window.settingsAPI
      .update("ntfyNotify", next)
      .then((result) => {
        ntfyView.configPending = false;
        if (!result || result.status !== "ok") {
          ops.showToast((result && result.message) || t("toastSaveFailed"), { error: true });
          requestBodyRender();
          return false;
        }
        if (options.resetDraft !== false) {
          ntfyView.formDirty.serverUrl = false;
          ntfyView.formDirty.topic = false;
        }
        ops.showToast(t("ntfyNotifyConfigSaved"));
        refreshNtfyStatus({ forceRender: true });
        return true;
      })
      .catch((err) => {
        ntfyView.configPending = false;
        ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
        requestBodyRender();
        return false;
      });
  }

  function deriveNtfyStatus(cfg) {
    if (cfg && cfg.enabled) return { tone: "ok", text: t("ntfyNotifyCardRunning") };
    if (cfg && cfg.topic) return { tone: "warn", text: t("ntfyNotifyCardReady") };
    return { tone: "off", text: t("ntfyNotifyCardMissingTopic") };
  }

  function buildNtfyChannelCard() {
    const cfg = currentNtfyConfig();
    const draft = getNtfyFormDraft();
    const hasTopic = !!cfg.topic;
    const canEnable = hasTopic || cfg.enabled;
    const header = buildChannelHeader(
      t("ntfyNotifyChannelName"),
      deriveNtfyStatus(cfg),
      "settings-ntfy-notify-enabled-label"
    );

    const switchControl = helpers.buildSwitch({
      checked: cfg.enabled,
      pending: ntfyView.configPending,
      disabled: !canEnable,
      ariaLabel: t("ntfyNotifyToggle"),
      ariaDescribedBy: header.statusTextId,
      stopPropagation: true,
      onToggle: () => saveNtfyConfig({ ...cfg, enabled: !cfg.enabled }, { resetDraft: false }),
    });

    const serverUrlParts = helpers.buildSettingRow({
      labelKey: "ntfyNotifyServerUrlLabel",
      descriptionKey: "ntfyNotifyServerUrlHint",
      controlClassName: "tg-approval-input-row",
    });
    const serverInput = helpers.buildTextInput({
      type: "text",
      autocomplete: "off",
      spellcheck: false,
      value: draft.serverUrl,
      placeholder: "https://ntfy.sh",
      className: "tg-approval-input",
      ariaLabel: t("ntfyNotifyServerUrlLabel"),
      pending: ntfyView.configPending,
      onInput: () => {
        ntfyView.formDraft.serverUrl = serverInput.value;
        ntfyView.formDirty.serverUrl = true;
      },
      onEnter: () =>
        saveNtfyConfig({
          ...cfg,
          serverUrl: ntfyView.formDraft.serverUrl,
          topic: ntfyView.formDraft.topic,
        }),
    });
    serverUrlParts.controlElement.appendChild(serverInput);

    const topicParts = helpers.buildSettingRow({
      labelKey: "ntfyNotifyTopicLabel",
      descriptionKey: "ntfyNotifyTopicHint",
      controlClassName: "tg-approval-input-row",
    });
    const topicInput = helpers.buildTextInput({
      type: "text",
      autocomplete: "off",
      spellcheck: false,
      value: draft.topic,
      placeholder: "my-private-topic",
      className: "tg-approval-input",
      ariaLabel: t("ntfyNotifyTopicLabel"),
      pending: ntfyView.configPending,
      onInput: () => {
        ntfyView.formDraft.topic = topicInput.value;
        ntfyView.formDirty.topic = true;
      },
      onEnter: () =>
        saveNtfyConfig({
          ...cfg,
          serverUrl: ntfyView.formDraft.serverUrl,
          topic: ntfyView.formDraft.topic,
        }),
    });
    const saveCfgBtn = helpers.buildButton({
      labelKey: "ntfyNotifySaveConfig",
      tone: "accent",
      disabled: ntfyView.configPending,
      onClick: () =>
        saveNtfyConfig({
          ...cfg,
          serverUrl: ntfyView.formDraft.serverUrl,
          topic: ntfyView.formDraft.topic,
        }),
    });
    topicParts.controlElement.append(topicInput, saveCfgBtn);

    const tokenParts = helpers.buildSettingRow({
      labelKey: "ntfyNotifyTokenLabel",
      descriptionKey: "ntfyNotifyTokenHint",
      controlClassName: "tg-approval-input-row",
    });
    const submitToken = () => {
      if (ntfyView.tokenPending) return;
      const token = tokenInput.value.trim();
      if (!token) {
        helpers.setTextInputState(tokenInput, { invalid: true });
        tokenInput.focus();
        ops.showToast(t("ntfyNotifyTokenEmpty"), { error: true });
        return;
      }
      ntfyView.tokenPending = true;
      requestBodyRender();
      callCommand("ntfyNotify.setToken", { token })
        .then((res) => {
          ntfyView.tokenPending = false;
          if (res && res.status === "ok") {
            ntfyView.tokenDraft = "";
            tokenInput.value = "";
            ops.showToast(t("ntfyNotifyTokenSaved"));
            refreshNtfyTokenInfo({ forceRender: true });
          } else {
            ops.showToast((res && res.message) || t("ntfyNotifyTokenSaveFailed"), { error: true });
            requestBodyRender();
          }
        })
        .catch((err) => {
          ntfyView.tokenPending = false;
          ops.showToast((err && err.message) || t("ntfyNotifyTokenSaveFailed"), { error: true });
          requestBodyRender();
        });
    };
    const tokenInput = helpers.buildTextInput({
      type: "password",
      autocomplete: "off",
      spellcheck: false,
      value: ntfyView.tokenDraft,
      placeholder: t("ntfyNotifyTokenPlaceholder"),
      className: "tg-approval-input",
      ariaLabel: t("ntfyNotifyTokenLabel"),
      pending: ntfyView.tokenPending,
      onInput: () => {
        ntfyView.tokenDraft = tokenInput.value;
        helpers.setTextInputState(tokenInput, { invalid: false });
      },
      onEnter: submitToken,
    });
    const saveTokenBtn = helpers.buildButton({
      labelKey: "ntfyNotifySaveConfig",
      disabled: ntfyView.tokenPending,
      pending: ntfyView.tokenPending,
      onClick: submitToken,
    });
    tokenParts.controlElement.append(tokenInput, saveTokenBtn);
    if (ntfyView.tokenInfo && ntfyView.tokenInfo.configured) {
      const clearBtn = helpers.buildButton({
        labelKey: "ntfyNotifyClearToken",
        disabled: ntfyView.tokenPending,
        pending: ntfyView.tokenPending,
        onClick: () => {
          if (ntfyView.tokenPending) return;
          ntfyView.tokenPending = true;
          requestBodyRender();
          callCommand("ntfyNotify.setToken", { token: "" }).then((res) => {
            ntfyView.tokenPending = false;
            if (res && res.status === "ok") {
              ops.showToast(t("ntfyNotifyTokenCleared"));
              refreshNtfyTokenInfo({ forceRender: true });
            } else {
              ops.showToast((res && res.message) || t("ntfyNotifyTokenSaveFailed"), {
                error: true,
              });
              requestBodyRender();
            }
          });
        },
      });
      tokenParts.controlElement.appendChild(clearBtn);
      const savedLine = document.createElement("span");
      savedLine.className = "tg-approval-token-current";
      savedLine.textContent = t("ntfyNotifyTokenCurrent").replace(
        "{masked}",
        ntfyView.tokenInfo.masked || "****"
      );
      tokenParts.textElement.insertBefore(savedLine, tokenParts.descriptionElement);
    }

    const children = [
      helpers.buildDetailGroup(t("settingsGroupConnection"), [
        serverUrlParts.element,
        topicParts.element,
        tokenParts.element,
      ]),
      helpers.buildDetailGroup(t("settingsGroupNotifications"), [
        buildChannelSwitchRow({
          channelPrefix: "ntfy",
          labelKey: "ntfyNotifyEventDone",
          descKey: "ntfyNotifyEventDoneDesc",
          value: cfg.notifyOnDone,
          pending: ntfyView.configPending,
          onToggle: (v) => saveNtfyConfig({ ...cfg, notifyOnDone: v }, { resetDraft: false }),
        }),
        buildChannelSwitchRow({
          channelPrefix: "ntfy",
          labelKey: "ntfyNotifyEventError",
          descKey: "ntfyNotifyEventErrorDesc",
          value: cfg.notifyOnError,
          pending: ntfyView.configPending,
          onToggle: (v) => saveNtfyConfig({ ...cfg, notifyOnError: v }, { resetDraft: false }),
        }),
        buildChannelSwitchRow({
          channelPrefix: "ntfy",
          labelKey: "ntfyNotifyOutputMode",
          descKey: "ntfyNotifyOutputModeDesc",
          value: cfg.outputMode === "full",
          pending: ntfyView.configPending,
          onToggle: (v) => {
            if (v) {
              return helpers
                .showSettingsConfirmModal({
                  title: t("ntfyNotifyOutputModeFullConfirmTitle"),
                  detail: t("ntfyNotifyOutputModeFullConfirm"),
                  actions: [
                    {
                      id: "cancel",
                      label: t("telegramApprovalCancel"),
                      tone: "neutral",
                      defaultFocus: true,
                    },
                    {
                      id: "confirm",
                      label: t("ntfyNotifyOutputModeFullConfirmAction"),
                      tone: "danger",
                    },
                  ],
                })
                .then((actionId) => {
                  if (actionId !== "confirm") return false;
                  return saveNtfyConfig(
                    { ...currentNtfyConfig(), outputMode: "full" },
                    { resetDraft: false }
                  );
                });
            }
            return saveNtfyConfig(
              { ...currentNtfyConfig(), outputMode: "off" },
              { resetDraft: false }
            );
          },
        }),
      ]),
      buildChannelTestFooter({
        available: hasTopic,
        pending: ntfyView.testPending,
        hint: t("ntfyNotifyCardMissingTopic"),
        warning:
          ntfyView.status && ntfyView.status.insecureHttp ? t("ntfyNotifyServerHttpWarn") : "",
        note: cfg.serverUrl,
        labelKey: "ntfyNotifySendTest",
        pendingLabelKey: "ntfyNotifyTesting",
        onClick: () => {
          if (ntfyView.testPending) return;
          ntfyView.testPending = true;
          requestBodyRender();
          callCommand("ntfyNotify.test").then((res) => {
            ntfyView.testPending = false;
            ops.showToast(
              res && res.status === "ok"
                ? t("ntfyNotifyTestSent")
                : (res && res.message) || t("ntfyNotifyTestFailed"),
              res && res.status === "ok" ? undefined : { error: true }
            );
            requestBodyRender();
          });
        },
      }),
    ];

    return helpers.buildCollapsibleGroup({
      id: "remote-approval.ntfy",
      headerContent: header.element,
      headerAction: canEnable
        ? markBodyFocusTarget(switchControl.element, "remote-approval-ntfy-toggle")
        : null,
      defaultCollapsed: cfg.enabled,
      className: "remote-approval-channel-card ntfy-notify-channel-card",
      children,
    });
  }

  // ── Helpers ──

  function init(core, sharedApi) {
    state = core.state;
    helpers = core.helpers;
    ops = core.ops;
    shared = sharedApi;
  }

  root.ClawdSettingsChannelNtfy = {
    init,
    buildNtfyChannelCard,
    refreshNtfyStatus,
    refreshNtfyTokenInfo,
  };
})(globalThis);
