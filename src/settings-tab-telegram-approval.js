"use strict";

// Remote channel bodies facade for Settings: delegates to the split channel
// sibling modules (shared, Telegram, Feishu/Lark, Slack, ntfy) while keeping
// the nine-method ClawdSettingsTabTelegramApproval contract unchanged.
(function initSettingsTabTelegramApproval(root) {
  function getShared() {
    return root.ClawdSettingsChannelShared;
  }

  function getTelegram() {
    return root.ClawdSettingsChannelTelegram;
  }

  function getFeishu() {
    return root.ClawdSettingsChannelFeishu;
  }

  function getSlack() {
    return root.ClawdSettingsChannelSlack;
  }

  function getNtfy() {
    return root.ClawdSettingsChannelNtfy;
  }

  function init(core) {
    const shared = getShared();
    shared.init(core);
    getTelegram().init(core, shared);
    getFeishu().init(core, shared);
    getSlack().init(core, shared);
    getNtfy().init(core, shared);
  }

  function renderChannelsBody(parent) {
    const shared = getShared();
    const telegram = getTelegram();
    const feishu = getFeishu();
    telegram.refreshStatus();
    telegram.refreshTokenInfo();
    feishu.refreshFeishuStatus();
    feishu.refreshFeishuSecretInfo();
    telegram.refreshMigrationSnapshot();

    const subtitle = document.createElement("p");
    subtitle.className = "subtitle";
    subtitle.textContent = shared.t("permissionsChannelsIntro");
    parent.appendChild(subtitle);

    parent.appendChild(telegram.buildTelegramChannelCard());
    parent.appendChild(feishu.buildFeishuChannelCard());
  }

  function renderPushChannelsBody(parent) {
    const shared = getShared();
    const slack = getSlack();
    const ntfy = getNtfy();
    slack.refreshSlackStatus();
    slack.refreshSlackSecretInfo();
    ntfy.refreshNtfyStatus();
    ntfy.refreshNtfyTokenInfo();

    const subtitle = document.createElement("p");
    subtitle.className = "subtitle";
    subtitle.textContent = shared.t("notificationsPushChannelsIntro");
    parent.appendChild(subtitle);

    parent.appendChild(slack.buildSlackChannelCard());
    parent.appendChild(ntfy.buildNtfyChannelCard());
  }

  function renderLanBody(parent) {
    parent.appendChild(getShared().buildMobileChannelCard());
  }

  function refreshRuntimeStatus(payload) {
    if (!payload) return false;
    if (payload.channel === "feishu") {
      getFeishu().refreshFeishuStatus({ forceRender: true });
      return true;
    }
    if (payload.channel === "telegram") {
      const telegram = getTelegram();
      telegram.refreshMigrationSnapshot();
      telegram.refreshStatus({ forceRender: true });
      return true;
    }
    return false;
  }

  function refreshPushChannelsStatus(payload) {
    if (!payload) return false;
    if (payload.channel === "slack") {
      const slack = getSlack();
      slack.refreshSlackStatus({ forceRender: true });
      slack.refreshSlackSecretInfo({ forceRender: true });
      return true;
    }
    if (payload.channel === "ntfy") {
      const ntfy = getNtfy();
      ntfy.refreshNtfyStatus({ forceRender: true });
      ntfy.refreshNtfyTokenInfo({ forceRender: true });
      return true;
    }
    return false;
  }

  function patchInPlace(changes, context = {}) {
    const keys = changes && typeof changes === "object" ? Object.keys(changes) : [];
    if (keys.length === 0) return false;
    if (keys.length === 1 && keys[0] === "feishuApproval") {
      const previous = context.previousSnapshot && context.previousSnapshot.feishuApproval;
      const next = context.snapshot && context.snapshot.feishuApproval;
      if (getFeishu().patchTimeoutInPlace(previous, next)) return true;
    }
    const shared = getShared();
    if (!shared.isRemoteApprovalBodyChangeSet(changes)) return false;
    if (shared.isRemoteBodyVisible()) shared.requestBodyRender();
    return true;
  }

  function patchPushChannelsInPlace(changes) {
    const shared = getShared();
    if (!shared.isPushChannelsBodyChangeSet(changes)) return false;
    if (shared.isPushChannelsBodyVisible()) shared.requestBodyRender();
    return true;
  }

  function leave() {
    return getFeishu().leave();
  }

  root.ClawdSettingsTabTelegramApproval = {
    init,
    renderChannelsBody,
    renderPushChannelsBody,
    renderLanBody,
    refreshRuntimeStatus,
    refreshPushChannelsStatus,
    patchInPlace,
    patchPushChannelsInPlace,
    leave,
  };
})(globalThis);
