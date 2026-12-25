"use strict";

// Shared helpers, card chrome, scroll/focus preservation, link sanitization,
// and Mobile LAN preview card for the split Settings channel modules.
(function initSettingsChannelShared(root) {
  let state = null;
  let coreRef = null;
  let helpers = null;
  let ops = null;

  function t(key) {
    return helpers.t(key);
  }

  function interpolate(template, token, value) {
    return template.replace(token, () => value);
  }

  function callCommand(action, payload) {
    if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") {
      ops.showToast(t("toastSaveFailed") + "settings API unavailable", { error: true });
      return Promise.resolve({ status: "error" });
    }
    return window.settingsAPI.command(action, payload).catch((err) => ({
      status: "error",
      message: err && err.message,
    }));
  }

  // Status refreshes only repaint when their cards are on screen: Permissions
  // hosts the IM channels and LAN preview sub-pages; Notifications hosts the
  // Push channels sub-page (Slack and ntfy).
  function isRemoteBodyVisible() {
    return state.activeTab === "permissions" && coreRef.runtime.permissionsSubtab !== "local";
  }

  function isPushChannelsBodyVisible() {
    return (
      state.activeTab === "notifications" && coreRef.runtime.notificationsSubtab === "channels"
    );
  }

  // Repaint of the mounted remote body. Every repaint from this module has to
  // keep the settings pane where the user left it: the content render hook
  // replaces the whole panel (settings-renderer.js `renderContent`), so without
  // `preserveScroll` the pane snaps back to the top mid-edit. The same flag also
  // restores keyboard focus, because requestRender re-finds the focused control
  // by its data-settings-focus-key after the rebuild.
  function requestBodyRender() {
    ops.requestRender({ content: true, preserveScroll: true });
  }

  // Snapshot keys rendered by the Permissions remote bodies (IM channels + LAN
  // preview) and the Notifications Push channels body (Slack + ntfy). Claiming
  // settings-changed broadcasts in patchInPlace() / patchPushChannelsInPlace()
  // lets this module repaint with the pane scroll and switch focus intact.
  const REMOTE_APPROVAL_BODY_KEYS = Object.freeze([
    "tgApproval",
    "feishuApproval",
    "mobilePreviewEnabled",
    "mobilePermissionPreviewEnabled",
  ]);
  const PUSH_CHANNELS_BODY_KEYS = Object.freeze(["slackNotify", "ntfyNotify"]);

  function isRemoteApprovalBodyChangeSet(changes) {
    const keys = changes && typeof changes === "object" ? Object.keys(changes) : [];
    return keys.length > 0 && keys.every((key) => REMOTE_APPROVAL_BODY_KEYS.includes(key));
  }

  function isPushChannelsBodyChangeSet(changes) {
    const keys = changes && typeof changes === "object" ? Object.keys(changes) : [];
    return keys.length > 0 && keys.every((key) => PUSH_CHANNELS_BODY_KEYS.includes(key));
  }

  // Card switches survive a repaint as focus targets: requestRender looks the
  // focused element up by this attribute after rebuilding the body.
  function markBodyFocusTarget(element, focusKey) {
    if (element && typeof element.setAttribute === "function") {
      element.setAttribute("data-settings-focus-key", focusKey);
    }
    return element;
  }

  // The LAN card's controls are built by settings-tab-mobile.js, so this module
  // cannot set their focus keys at creation time; label them once the card body
  // exists, which is what a repaint needs to restore focus.
  function markBodyFocusTargets(rootNode, prefix) {
    const targets =
      rootNode && typeof rootNode.querySelectorAll === "function"
        ? rootNode.querySelectorAll(".switch")
        : [];
    targets.forEach((target, index) => {
      markBodyFocusTarget(target, `${prefix}-${index}`);
    });
    return rootNode;
  }

  function deriveMobileStatus() {
    const enabled = !!(state.snapshot && state.snapshot.mobilePreviewEnabled === true);
    return enabled
      ? { tone: "ok", text: t("mobileStatusRunning") }
      : { tone: "off", text: t("mobileStatusOff") };
  }

  function buildMobileChannelCard() {
    const body = document.createElement("div");
    const mobile = root.ClawdSettingsTabMobile;
    if (mobile && typeof mobile.renderChannelBody === "function") {
      mobile.renderChannelBody(body);
    }
    markBodyFocusTargets(body, "remote-approval-mobile-body");
    const headerContent =
      mobile && typeof mobile.buildChannelHeaderRow === "function"
        ? mobile.buildChannelHeaderRow()
        : buildChannelHeader(
            t("mobileChannelName"),
            deriveMobileStatus(),
            "settings-mobile-preview-enabled-label"
          ).element;
    markBodyFocusTargets(headerContent, "remote-approval-mobile-toggle");
    return helpers.buildCollapsibleGroup({
      id: "remote-approval.mobile",
      headerContent,
      // Never default-collapsed: while running the card shows the pair
      // URL/token the user needs on their phone.
      defaultCollapsed: false,
      className: "remote-approval-channel-card mobile-channel-card",
      children: [body],
    });
  }

  // Card header: the channel name, its one-line status, and (via
  // headerAction) the enable switch. Returns the status text id so the switch
  // can point aria-describedby at the sentence it sits next to.
  function buildChannelHeader(channelName, status, nameId = "") {
    const wrap = document.createElement("div");
    wrap.className = "channel-header";

    const nameEl = document.createElement("span");
    nameEl.className = "channel-name";
    if (nameId) nameEl.id = nameId;
    nameEl.textContent = channelName;
    wrap.appendChild(nameEl);

    const statusLine = helpers.buildStatusLine(status);
    const statusText = statusLine.element.querySelector(".settings-status-text");
    if (statusText && !statusText.id) {
      statusText.id = `settings-channel-status-${++channelStatusIdSeq}`;
    }
    wrap.appendChild(statusLine.element);
    return {
      element: wrap,
      statusTextId: statusText ? statusText.id : "",
    };
  }

  let channelStatusIdSeq = 0;

  // Shared three-layer building blocks for channel cards.
  function buildChannelSetup({ steps = [], footText = "" } = {}) {
    const setup = document.createElement("div");
    setup.className = "channel-setup";
    const title = document.createElement("div");
    title.className = "channel-setup-title";
    title.textContent = t("channelSetupTitle");
    setup.appendChild(title);
    for (const [index, stepRows] of steps.entries()) {
      const stepEl = document.createElement("div");
      stepEl.className = "channel-setup-step";
      const num = document.createElement("span");
      num.className = "channel-setup-num";
      num.textContent = String(index + 1);
      const body = document.createElement("div");
      body.className = "channel-setup-body";
      for (const row of stepRows) {
        if (row) body.appendChild(row);
      }
      stepEl.appendChild(num);
      stepEl.appendChild(body);
      setup.appendChild(stepEl);
    }
    if (footText) {
      const foot = document.createElement("div");
      foot.className = "channel-setup-foot";
      foot.textContent = footText;
      setup.appendChild(foot);
    }
    return setup;
  }

  // Card footer layer: a quiet test link, or the sentence explaining why it is
  // not available yet. `pending` keeps the link mounted but disabled.
  function buildChannelTestFooter({
    available,
    pending,
    hint,
    note = "",
    warning = "",
    labelKey,
    pendingLabelKey,
    onClick,
  }) {
    const foot = document.createElement("div");
    foot.className = "channel-foot";
    if (warning) {
      const warnEl = document.createElement("span");
      warnEl.className = "channel-foot-warning";
      warnEl.textContent = warning;
      foot.appendChild(warnEl);
    }
    if (!available) {
      const hintEl = document.createElement("span");
      hintEl.className = "channel-foot-hint";
      hintEl.textContent = hint || "";
      foot.appendChild(hintEl);
      return foot;
    }
    if (note) {
      const noteEl = document.createElement("span");
      noteEl.className = "channel-foot-note";
      noteEl.textContent = note;
      foot.appendChild(noteEl);
    }
    const link = helpers.buildButton({
      tone: "quiet",
      size: "compact",
      labelKey: pending ? pendingLabelKey : labelKey,
      className: "channel-foot-link",
      disabled: pending === true,
      pending: pending === true,
    });
    link.addEventListener("click", () => {
      if (pending || typeof onClick !== "function") return;
      onClick();
    });
    foot.appendChild(link);
    return foot;
  }

  // ── Status helpers ──

  function buildChannelSwitchRow({ channelPrefix, labelKey, descKey, value, pending, onToggle }) {
    const row = document.createElement("div");
    row.className = "row";
    const text = document.createElement("div");
    text.className = "row-text";
    const label = document.createElement("span");
    label.className = "row-label";
    label.id = `settings-${channelPrefix}-${labelKey}-label`;
    label.textContent = t(labelKey);
    const desc = document.createElement("span");
    desc.className = "row-desc";
    desc.id = `settings-${channelPrefix}-${labelKey}-description`;
    desc.textContent = t(descKey);
    text.appendChild(label);
    text.appendChild(desc);
    row.appendChild(text);

    const ctrl = document.createElement("div");
    ctrl.className = "row-control";
    const switchControl = helpers.buildSwitch({
      checked: value,
      pending: pending === true,
      ariaLabelledBy: label.id,
      ariaDescribedBy: desc.id,
      onToggle: () => onToggle(!value),
    });
    ctrl.appendChild(
      markBodyFocusTarget(switchControl.element, `remote-approval-${channelPrefix}-${labelKey}`)
    );
    row.appendChild(ctrl);
    return row;
  }

  function escapeHtml(text) {
    return String(text == null ? "" : text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // i18n hint strings use a constrained mini-syntax: literal text plus
  // [text](https://...) link tokens. We escape the literal text and only expand
  // whitelisted https://t.me/*, https://open.feishu.cn/* and
  // https://open.larksuite.com/* links so a malicious translation can't inject
  // arbitrary HTML.
  //
  // This is a whitelist, NOT a URL parser: every dot is escaped so the host is
  // matched literally, and the alternation must be followed immediately by "/".
  // That combination is what rejects the near-miss hosts — `open-larksuite.com`
  // (unescaped `.` would match the hyphen), `open.larksuite.com.evil.com` (no
  // "/" after the host) and `evil.com@open.larksuite.com` (userinfo before the
  // host). Do not loosen it.
  function escapeWithLink(text) {
    const raw = String(text == null ? "" : text);
    const parts = [];
    let lastIdx = 0;
    const re =
      /\[([^\]]+)\]\((https:\/\/(?:t\.me|open\.feishu\.cn|open\.larksuite\.com)\/[A-Za-z0-9_./?#=&-]+)\)/g;
    for (const match of raw.matchAll(re)) {
      parts.push(escapeHtml(raw.slice(lastIdx, match.index)));
      parts.push(`<a href="${escapeHtml(match[2])}">${escapeHtml(match[1])}</a>`);
      lastIdx = match.index + match[0].length;
    }
    parts.push(escapeHtml(raw.slice(lastIdx)));
    return parts.join("");
  }

  // Route clicks through the main-process shell.openExternal; a plain
  // target="_blank" would make Electron pop a bare BrowserWindow instead of
  // the user's browser.
  function bindExternalLinks(el) {
    for (const a of el.querySelectorAll("a[href]")) {
      a.addEventListener("click", (ev) => {
        ev.preventDefault();
        helpers.openExternalSafe(a.href);
      });
    }
  }

  function init(core) {
    coreRef = core;
    state = core.state;
    helpers = core.helpers;
    ops = core.ops;
  }

  root.ClawdSettingsChannelShared = {
    init,
    t,
    interpolate,
    callCommand,
    isRemoteBodyVisible,
    isPushChannelsBodyVisible,
    requestBodyRender,
    REMOTE_APPROVAL_BODY_KEYS,
    PUSH_CHANNELS_BODY_KEYS,
    isRemoteApprovalBodyChangeSet,
    isPushChannelsBodyChangeSet,
    markBodyFocusTarget,
    markBodyFocusTargets,
    deriveMobileStatus,
    buildMobileChannelCard,
    buildChannelHeader,
    buildChannelSetup,
    buildChannelTestFooter,
    buildChannelSwitchRow,
    escapeHtml,
    escapeWithLink,
    bindExternalLinks,
  };
})(globalThis);
