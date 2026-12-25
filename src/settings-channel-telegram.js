"use strict";

// Telegram approval and native-migration UI for Settings.
(function initSettingsChannelTelegram(root) {
  let state = null;
  let helpers = null;
  let ops = null;
  let shared = null;

  const t = (...args) => shared.t(...args);
  const interpolate = (...args) => shared.interpolate(...args);
  const callCommand = (...args) => shared.callCommand(...args);
  const isRemoteBodyVisible = (...args) => shared.isRemoteBodyVisible(...args);
  const requestBodyRender = (...args) => shared.requestBodyRender(...args);
  const markBodyFocusTarget = (...args) => shared.markBodyFocusTarget(...args);
  const buildChannelHeader = (...args) => shared.buildChannelHeader(...args);
  const buildChannelSetup = (...args) => shared.buildChannelSetup(...args);
  const buildChannelTestFooter = (...args) => shared.buildChannelTestFooter(...args);
  const escapeWithLink = (...args) => shared.escapeWithLink(...args);
  const bindExternalLinks = (...args) => shared.bindExternalLinks(...args);

  const view = {
    status: null,
    statusSeq: 0,
    statusLoading: false,
    statusForceRenderPending: false,
    tokenInfo: null,
    tokenInfoSeq: 0,
    tokenInfoLoading: false,
    tokenInfoForceRenderPending: false,
    tokenPending: false,
    tokenEditing: false,
    configPending: false,
    testPending: false,
    formDraft: null,
    formDirty: false,
  };

  const TELEGRAM_VERIFICATION_ERROR_KEYS = Object.freeze({
    401: "telegramApprovalVerificationInvalidToken",
    403: "telegramApprovalVerificationForbidden",
    400: "telegramApprovalVerificationInvalidRecipient",
    no_chat: "telegramApprovalVerificationInvalidRecipient",
    "409_conflict": "telegramApprovalVerificationPollingConflict",
    "409_webhook": "telegramApprovalVerificationWebhookConflict",
    429: "telegramApprovalVerificationRateLimited",
    network: "telegramApprovalVerificationNetwork",
    timeout: "telegramApprovalVerificationTimeout",
    token_missing: "telegramApprovalVerificationTokenMissing",
    "native-start-failed": "telegramApprovalVerificationApplyFailed",
    "apply-failed": "telegramApprovalVerificationApplyFailed",
  });

  function telegramVerificationFailureMessage(source) {
    const failure = source && typeof source === "object" ? source : {};
    const outcome = typeof failure.failureOutcome === "string" ? failure.failureOutcome : "";
    const errorCode = typeof failure.errorCode === "string" ? failure.errorCode : "";
    if (outcome === "timeout") {
      return t("telegramApprovalVerificationTimeout");
    }
    const key = Object.hasOwn(TELEGRAM_VERIFICATION_ERROR_KEYS, errorCode)
      ? TELEGRAM_VERIFICATION_ERROR_KEYS[errorCode]
      : "";
    if (key) return t(key);
    if (outcome === "native-start-failed") {
      return t("telegramApprovalVerificationApplyFailed");
    }
    return t("telegramApprovalCardFailed");
  }

  function currentConfig() {
    const cfg = state.snapshot && state.snapshot.tgApproval;
    return {
      enabled: !!(cfg && cfg.enabled),
      allowedTgUserId: cfg && typeof cfg.allowedTgUserId === "string" ? cfg.allowedTgUserId : "",
      targetSessionKey: cfg && typeof cfg.targetSessionKey === "string" ? cfg.targetSessionKey : "",
      // Preserve notifyOnComplete across saves: recipient/toggle payloads are
      // built from this object, so omitting it would let normalize() reset a
      // user's explicit bare-ping choice on the next save.
      notifyOnComplete: !!(cfg && cfg.notifyOnComplete === true),
      completionOutputMode:
        cfg && (cfg.completionOutputMode === "full" || cfg.completionOutputMode === "tail")
          ? "full"
          : "off",
      r3DirectSendEnabled: !!(cfg && cfg.r3DirectSendEnabled === true),
    };
  }

  function getFormDraft() {
    if (!view.formDraft || !view.formDirty) {
      const cfg = currentConfig();
      view.formDraft = { allowedTgUserId: cfg.allowedTgUserId };
    }
    return view.formDraft;
  }

  function setFormDraftValue(key, value) {
    const draft = getFormDraft();
    draft[key] = value;
    view.formDirty = true;
  }

  function resetFormDraft() {
    view.formDraft = null;
    view.formDirty = false;
  }

  function refreshStatus({ forceRender = false } = {}) {
    if (view.statusLoading) {
      if (forceRender) view.statusForceRenderPending = true;
      return;
    }
    view.statusLoading = true;
    const seq = ++view.statusSeq;
    callCommand("telegramApproval.status").then((result) => {
      if (seq !== view.statusSeq) return;
      view.statusLoading = false;
      const previousStatus = view.status;
      const hadStatus = !!previousStatus;
      const updated = result && result.status === "ok";
      const nextStatus = updated ? result.state || null : previousStatus;
      const shouldForceRender = forceRender || view.statusForceRenderPending;
      view.statusForceRenderPending = false;
      const changed = updated && statusRenderKey(previousStatus) !== statusRenderKey(nextStatus);
      if (updated) view.status = result.state || null;
      if ((shouldForceRender || (updated && (!hadStatus || changed))) && isRemoteBodyVisible()) {
        requestBodyRender();
      }
    });
  }

  function refreshTokenInfo({ forceRender = false } = {}) {
    if (view.tokenInfoLoading) {
      if (forceRender) view.tokenInfoForceRenderPending = true;
      return;
    }
    view.tokenInfoLoading = true;
    const seq = ++view.tokenInfoSeq;
    callCommand("telegramApproval.tokenInfo").then((result) => {
      if (seq !== view.tokenInfoSeq) return;
      view.tokenInfoLoading = false;
      const previous = view.tokenInfo;
      const updated = result && result.status === "ok";
      const next = updated
        ? { configured: !!result.configured, masked: result.masked || "" }
        : previous;
      const shouldForceRender = forceRender || view.tokenInfoForceRenderPending;
      view.tokenInfoForceRenderPending = false;
      const changed = updated && tokenInfoRenderKey(previous) !== tokenInfoRenderKey(next);
      if (updated) view.tokenInfo = next;
      if ((shouldForceRender || (updated && changed)) && isRemoteBodyVisible()) {
        requestBodyRender();
      }
    });
  }

  function statusRenderKey(status) {
    const s = status && typeof status === "object" ? status : {};
    return [
      s.status || "",
      s.transport || "",
      s.enabled === true ? "1" : "0",
      s.configured === true ? "1" : "0",
      s.reason || "",
      s.message || "",
      s.tokenStored === true ? "1" : "0",
      s.errorCode || "",
      s.failureOutcome || "",
    ].join("");
  }

  function tokenInfoRenderKey(info) {
    const i = info && typeof info === "object" ? info : {};
    return [i.configured === true ? "1" : "0", i.masked || ""].join("");
  }

  // ── Migration state plumbing (runtime, not UI) ────────────────────────────
  // v0.14 retires the legacy transport. Historical prefs route to an explicit
  // native-verification gate; there is no legacy runtime or fallback.
  let migrationSnapshot = null;
  let migrationPending = false;
  let migrationSnapshotSeq = 0;

  function migrationState() {
    return migrationSnapshot && typeof migrationSnapshot.state === "string"
      ? migrationSnapshot.state
      : "";
  }

  function isNativeMigrationActive() {
    const s = migrationState();
    const owner =
      migrationSnapshot && migrationSnapshot.ownerSnapshot ? migrationSnapshot.ownerSnapshot : {};
    return s === "NATIVE_ACTIVE" || s === "TESTING_NATIVE" || owner.nativePolling === true;
  }

  function canStartNativeFromSwitch() {
    const s = migrationState();
    return s === "IDLE" || s === "NEEDS_SETUP" || s === "NATIVE_MIGRATION_REQUIRED";
  }

  function statusIndicatesNativeApprovalActive() {
    const s = view.status || {};
    return (
      s.transport === "native" &&
      (s.enabled === true || s.status === "running" || s.status === "starting")
    );
  }

  function effectiveTelegramApprovalEnabled(cfg) {
    const s = migrationState();
    if (s === "NATIVE_MIGRATION_REQUIRED" || s === "NEEDS_SETUP") return false;
    return (
      isNativeMigrationActive() ||
      statusIndicatesNativeApprovalActive() ||
      (!migrationSnapshot && !!(cfg && cfg.enabled))
    );
  }

  function migrationSnapshotRenderKey(snapshot) {
    const snap = snapshot && typeof snapshot === "object" ? snapshot : {};
    const owner =
      snap.ownerSnapshot && typeof snap.ownerSnapshot === "object" ? snap.ownerSnapshot : {};
    return [
      snap.state || "",
      snap.transport || "",
      snap.revision || 0,
      snap.testOrigin || "",
      owner.nativePolling === true ? "1" : "0",
      snap.nativeVerifiedAt || "",
      snap.lastTestResult ? JSON.stringify(snap.lastTestResult) : "",
    ].join("\x1f");
  }

  function refreshMigrationSnapshot() {
    if (migrationPending) return;
    const seq = ++migrationSnapshotSeq;
    callCommand("telegramMigration.snapshot").then((res) => {
      if (seq !== migrationSnapshotSeq || migrationPending) return;
      if (res && res.status === "ok") {
        const previousKey = migrationSnapshotRenderKey(migrationSnapshot);
        migrationSnapshot = res.snapshot;
        if (
          migrationSnapshotRenderKey(migrationSnapshot) !== previousKey &&
          isRemoteBodyVisible()
        ) {
          requestBodyRender();
        }
      }
    });
  }

  function migrationDispatch(eventType) {
    if (migrationPending) return;
    migrationPending = true;
    callCommand("telegramMigration.dispatch", { type: eventType }).then((res) => {
      migrationPending = false;
      if (res && res.snapshot) migrationSnapshot = res.snapshot;
      if (res && res.status !== "ok" && res.errorCode) {
        ops.showToast(interpolate(t("telegramMigrationErrorToast"), "{code}", res.errorCode), {
          error: true,
        });
      }
      refreshStatus({ forceRender: true });
      requestBodyRender();
    });
  }

  // Three layers per channel card: a header with one status sentence and (once
  // configured) the enable switch; a "start setup" block or the connection /
  // notification groups; and a footer test link.
  function buildTelegramChannelCard() {
    const kind = deriveCardKind();
    const cfg = currentConfig();
    const { ready } = telegramSetupProgress();
    const configured = ready || effectiveTelegramApprovalEnabled(cfg);
    // Default-collapse the card once native polling is running — the user no
    // longer needs to see the setup steps. localStorage persists any manual
    // expand/collapse from there.
    const migrationGate = buildTelegramMigrationGate();
    const defaultCollapsed = migrationGate ? false : kind === "running";
    const header = buildChannelHeader(
      t("telegramApprovalChannelName"),
      deriveTelegramStatus(),
      "settings-telegram-approval-enabled-label"
    );

    const children = [migrationGate];
    if (!configured) {
      children.push(
        buildChannelSetup({
          steps: [[buildTokenRow()], [buildRecipientRow()]],
          footText: t("telegramSetupFoot"),
        })
      );
    } else {
      const tokenRow = buildTokenRow();
      const recipientRow = buildRecipientRow();
      const completionRow = buildCompletionOutputRow();
      const directSendRow = buildDirectSendRow({ ready });
      for (const row of [tokenRow, recipientRow, completionRow, directSendRow]) {
        helpers.attachDescriptionDisclosure(row);
      }
      children.push(
        helpers.buildDetailGroup(t("settingsGroupConnection"), [tokenRow, recipientRow])
      );
      children.push(
        helpers.buildDetailGroup(t("settingsGroupNotifications"), [completionRow, directSendRow])
      );
      children.push(
        buildChannelTestFooter({
          available: !(!ready || !telegramRuntimeReady() || !telegramNativeReady()),
          pending: view.testPending,
          hint: t("telegramApprovalTestAfterEnable"),
          labelKey: "telegramApprovalSendTest",
          pendingLabelKey: "telegramApprovalTesting",
          onClick: sendTelegramTest,
        })
      );
    }

    return helpers.buildCollapsibleGroup({
      id: "remote-approval.telegram",
      headerContent: header.element,
      headerAction: configured
        ? buildTelegramEnabledSwitch({ ready, statusTextId: header.statusTextId })
        : null,
      defaultCollapsed,
      className: "remote-approval-channel-card tg-approval-channel-card",
      children: children.filter(Boolean),
    });
  }

  function buildTelegramMigrationGate() {
    const stateName = migrationState();
    const origin = migrationSnapshot && migrationSnapshot.testOrigin;
    const required = stateName === "NATIVE_MIGRATION_REQUIRED";
    const testingFromRequired = stateName === "TESTING_NATIVE" && origin !== "idle";
    if (!required && !testingFromRequired) return null;

    const wrap = document.createElement("div");
    wrap.className = "tg-native-migration-gate";
    const eyebrow = document.createElement("div");
    eyebrow.className = "tg-native-migration-gate-eyebrow";
    eyebrow.textContent = t("telegramNativeMigrationEyebrow");
    const title = document.createElement("div");
    title.className = "tg-native-migration-gate-title";
    const needsNativeReverification =
      origin === "native-unverified" || origin === "native-verified-repair";
    title.textContent = t(
      needsNativeReverification ? "telegramNativeReverifyTitle" : "telegramLegacyRetiredTitle"
    );
    const body = document.createElement("div");
    body.className = "tg-native-migration-gate-body";
    body.textContent = t(
      needsNativeReverification ? "telegramNativeReverifyBody" : "telegramLegacyRetiredBody"
    );
    wrap.appendChild(eyebrow);
    wrap.appendChild(title);
    wrap.appendChild(body);

    const lastResult = migrationSnapshot && migrationSnapshot.lastTestResult;
    if (lastResult) {
      const result = document.createElement("div");
      result.className = "tg-native-migration-gate-result";
      if (lastResult.outcome === "timeout") {
        result.textContent = t("telegramNativeMigrationTimeout");
      } else if (lastResult.outcome === "native-start-failed") {
        result.textContent = t("telegramNativeMigrationStartFailed");
      } else {
        result.textContent = t("telegramNativeMigrationFailed");
      }
      wrap.appendChild(result);
    }

    const actions = document.createElement("div");
    actions.className = "tg-native-migration-gate-actions";
    const verify = helpers.buildButton({
      labelKey: testingFromRequired
        ? "telegramNativeMigrationWaiting"
        : "telegramNativeMigrationVerify",
      tone: "accent",
      size: "compact",
      disabled: migrationPending || testingFromRequired,
      pending: testingFromRequired,
    });
    verify.addEventListener("click", () => {
      if (verify.disabled) return;
      migrationDispatch("USER_TEST_NATIVE");
    });
    const disable = helpers.buildButton({
      labelKey: "telegramNativeMigrationDisable",
      size: "compact",
      disabled: migrationPending,
    });
    disable.addEventListener("click", () => migrationDispatch("USER_DISABLE"));
    const guide = helpers.buildButton({
      labelKey: "telegramNativeMigrationGuide",
      size: "compact",
    });
    guide.addEventListener("click", () => {
      helpers.openExternalSafe(
        "https://github.com/rullerzhou-afk/clawd-on-desk/blob/main/docs/guides/telegram-approval.md"
      );
    });
    actions.appendChild(verify);
    actions.appendChild(disable);
    actions.appendChild(guide);
    wrap.appendChild(actions);
    return wrap;
  }

  function deriveCardKind() {
    const s = view.status || {};
    if (s.status === "running") return "running";
    if (s.status === "starting") return "starting";
    if (s.status === "failed") return "failed";
    if (s.configured === true) return "ready";
    return "incomplete";
  }

  function telegramMissingSetupMessage() {
    const s = view.status || {};
    const tokenOk = !!(view.tokenInfo && view.tokenInfo.configured) || s.tokenStored === true;
    const cfg = currentConfig();
    const recipientOk = !!(cfg.allowedTgUserId && cfg.targetSessionKey);
    if (!tokenOk && !recipientOk) return t("telegramApprovalCardMissingBoth");
    if (!tokenOk) return t("telegramApprovalCardMissingToken");
    if (!recipientOk) return t("telegramApprovalCardMissingRecipient");
    return "";
  }

  function deriveCardMessage(kind) {
    const s = view.status || {};
    if (kind === "failed") {
      if (s.configured !== true) {
        const missingSetup = telegramMissingSetupMessage();
        if (missingSetup) return missingSetup;
      }
      return telegramVerificationFailureMessage(s);
    }
    if (kind === "running") return t("telegramApprovalCardRunning");
    if (kind === "starting") return t("telegramApprovalCardStarting");
    if (kind === "ready") return t("telegramApprovalCardReadyToEnable");
    // incomplete — pick the most actionable missing piece
    return telegramMissingSetupMessage() || t("telegramApprovalCardReadyToEnable");
  }

  function telegramSetupProgress() {
    const tokenConfigured =
      !!(view.tokenInfo && view.tokenInfo.configured) ||
      !!(view.status && view.status.tokenStored === true);
    const recipientConfigured = !!currentConfig().allowedTgUserId;
    return {
      tokenConfigured,
      recipientConfigured,
      ready: tokenConfigured && recipientConfigured,
    };
  }

  function telegramRuntimeReady() {
    return !!(view.status && view.status.configured === true);
  }

  function telegramNativeReady() {
    const s = view.status || {};
    return (
      migrationState() === "NATIVE_ACTIVE" && s.transport === "native" && s.status === "running"
    );
  }

  function deriveTelegramStatus() {
    const kind = deriveCardKind();
    if (kind === "running") return { tone: "ok", text: t("telegramApprovalCardRunning") };
    if (kind === "starting") return { tone: "warn", text: t("telegramApprovalCardStarting") };
    if (kind === "failed") return { tone: "bad", text: deriveCardMessage("failed") };
    if (kind === "ready") return { tone: "warn", text: t("telegramApprovalCardReadyToEnable") };
    // Saving the token refreshes tokenInfo before status can catch up, so the
    // fields are complete while the kind is still incomplete; fall back to the
    // ready sentence instead of rendering an empty status.
    return {
      tone: "off",
      text: telegramMissingSetupMessage() || t("telegramApprovalCardReadyToEnable"),
    };
  }

  function buildTokenRow() {
    const info = view.tokenInfo;
    const configured = !!(info && info.configured);
    if (configured && !view.tokenEditing) {
      return buildTokenStoredRow(info);
    }
    return buildTokenEditRow({ configured, masked: info ? info.masked : "" });
  }

  function buildTokenStoredRow(info) {
    const row = document.createElement("div");
    row.className = "row tg-approval-token-stored-row";

    const text = document.createElement("div");
    text.className = "row-text";
    const label = document.createElement("span");
    label.className = "row-label tg-approval-token-stored-label";
    label.textContent = t("telegramApprovalTokenConfiguredLabel");
    const masked = document.createElement("span");
    masked.className = "tg-approval-token-masked";
    masked.textContent =
      info && info.masked ? info.masked : t("telegramApprovalTokenConfiguredNoMask");
    label.appendChild(masked);
    const desc = document.createElement("span");
    desc.className = "row-desc";
    desc.textContent = t("telegramApprovalTokenConfiguredDesc");
    text.appendChild(label);
    text.appendChild(desc);
    row.appendChild(text);

    const ctrl = document.createElement("div");
    ctrl.className = "row-control";
    const btn = helpers.buildButton({
      labelKey: "telegramApprovalReplaceToken",
      size: "compact",
    });
    btn.addEventListener("click", () => {
      view.tokenEditing = true;
      requestBodyRender();
    });
    ctrl.appendChild(btn);
    row.appendChild(ctrl);
    return row;
  }

  function buildTokenEditRow({ configured, masked }) {
    const descriptionHtml = configured
      ? escapeWithLink(t("telegramApprovalTokenReplaceHintHtml"))
      : escapeWithLink(t("telegramApprovalBotTokenHintHtml"));
    const rowParts = helpers.buildSettingRow({
      labelKey: "telegramApprovalBotToken",
      description: t(
        configured ? "telegramApprovalTokenReplaceHintHtml" : "telegramApprovalBotTokenHintHtml"
      ),
      className: "tg-approval-token-edit-row",
      controlClassName: "tg-approval-input-row",
    });
    const row = rowParts.element;
    const text = rowParts.textElement;
    const ctrl = rowParts.controlElement;
    rowParts.descriptionElement.textContent = "";
    rowParts.descriptionElement.innerHTML = descriptionHtml;
    bindExternalLinks(rowParts.descriptionElement);
    if (configured && masked) {
      const current = document.createElement("span");
      current.className = "tg-approval-token-current";
      current.textContent = interpolate(t("telegramApprovalTokenCurrent"), "{masked}", masked);
      text.insertBefore(current, rowParts.descriptionElement);
    }
    const input = helpers.buildTextInput({
      type: "password",
      autocomplete: "off",
      spellcheck: false,
      placeholder: t("telegramApprovalBotTokenPlaceholder"),
      className: "tg-approval-input",
      labelledBy: rowParts.labelElement.id,
      describedBy: rowParts.descriptionElement.id,
      pending: view.tokenPending,
      onEnter: () => saveBtn.click(),
      onInput: (event) => helpers.setTextInputState(event.currentTarget, { invalid: false }),
    });

    const saveBtn = helpers.buildButton({
      labelKey: view.tokenPending ? "telegramApprovalSaving" : "telegramApprovalSaveToken",
      tone: "accent",
      disabled: view.tokenPending,
      pending: view.tokenPending,
    });
    saveBtn.addEventListener("click", () => {
      const token = input.value.trim();
      if (!token) {
        helpers.setTextInputState(input, { invalid: true });
        input.focus();
        ops.showToast(t("telegramApprovalTokenEmpty"), { error: true });
        return;
      }
      view.tokenPending = true;
      requestBodyRender();
      callCommand("telegramApproval.setToken", { token }).then((result) => {
        view.tokenPending = false;
        if (!result || result.status !== "ok") {
          ops.showToast((result && result.message) || t("telegramApprovalTokenSaveFailed"), {
            error: true,
          });
          requestBodyRender();
          return;
        }
        ops.showToast(t("telegramApprovalTokenSaved"));
        input.value = "";
        view.tokenEditing = false;
        view.tokenInfo = null;
        view.status = null;
        refreshTokenInfo({ forceRender: true });
        refreshStatus({ forceRender: true });
      });
    });

    ctrl.appendChild(input);
    ctrl.appendChild(saveBtn);

    if (configured) {
      const cancelBtn = helpers.buildButton({
        labelKey: "telegramApprovalCancel",
        size: "compact",
        disabled: view.tokenPending,
      });
      cancelBtn.addEventListener("click", () => {
        view.tokenEditing = false;
        requestBodyRender();
      });
      ctrl.appendChild(cancelBtn);
    }

    return row;
  }

  // ── Step 2: Recipient ──

  function buildRecipientRow() {
    const draft = getFormDraft();
    const rowParts = helpers.buildSettingRow({
      labelKey: "telegramApprovalRecipientLabel",
      description: t("telegramApprovalRecipientHintHtml"),
      className: "tg-approval-recipient-row",
      controlClassName: "tg-approval-input-row",
    });
    const row = rowParts.element;
    const ctrl = rowParts.controlElement;
    rowParts.descriptionElement.textContent = "";
    rowParts.descriptionElement.innerHTML = escapeWithLink(t("telegramApprovalRecipientHintHtml"));
    bindExternalLinks(rowParts.descriptionElement);
    const input = helpers.buildTextInput({
      type: "text",
      inputMode: "numeric",
      spellcheck: false,
      placeholder: t("telegramApprovalRecipientPlaceholder"),
      className: "tg-approval-input",
      value: draft.allowedTgUserId || "",
      labelledBy: rowParts.labelElement.id,
      describedBy: rowParts.descriptionElement.id,
      pending: view.configPending,
      onEnter: () => saveBtn.click(),
      onInput: () => {
        helpers.setTextInputState(input, { pending: view.configPending, invalid: false });
        setFormDraftValue("allowedTgUserId", input.value);
      },
    });

    const saveBtn = helpers.buildButton({
      labelKey: view.configPending ? "telegramApprovalSaving" : "telegramApprovalSaveRecipient",
      tone: "accent",
      disabled: view.configPending,
      pending: view.configPending,
    });
    saveBtn.addEventListener("click", () => {
      const raw = String(getFormDraft().allowedTgUserId || "").trim();
      if (!raw) {
        helpers.setTextInputState(input, { invalid: true });
        input.focus();
        ops.showToast(t("telegramApprovalRecipientEmpty"), { error: true });
        return;
      }
      if (!/^[1-9]\d{4,19}$/.test(raw)) {
        helpers.setTextInputState(input, { invalid: true });
        input.focus();
        ops.showToast(t("telegramApprovalRecipientInvalid"), { error: true });
        return;
      }
      saveConfig({
        enabled: currentConfig().enabled,
        allowedTgUserId: raw,
        // UI never asks for chat id separately. We mirror user id into the
        // session key — main-side normalizeTelegramSessionKey adds the
        // `telegram:` prefix. Private-chat scenarios always have chat_id ===
        // user_id in Telegram, so this is correct for the supported path.
        targetSessionKey: raw,
        notifyOnComplete: currentConfig().notifyOnComplete,
        completionOutputMode: currentConfig().completionOutputMode,
        r3DirectSendEnabled: currentConfig().r3DirectSendEnabled,
      });
    });

    ctrl.appendChild(input);
    ctrl.appendChild(saveBtn);
    return row;
  }

  // Header enable switch. Disable rules are unchanged from the old in-card
  // row: Telegram still requires ready, no migration debt, and either an
  // effective enable or a migration snapshot.
  function buildTelegramEnabledSwitch({ ready, statusTextId }) {
    const cfg = currentConfig();
    const effectiveEnabled = effectiveTelegramApprovalEnabled(cfg);
    const migrationRequired = migrationState() === "NATIVE_MIGRATION_REQUIRED";
    const canToggle = ready && !migrationRequired && (effectiveEnabled || migrationSnapshot);
    const control = helpers.buildSwitch({
      checked: effectiveEnabled,
      pending: view.configPending || migrationPending,
      disabled: !canToggle,
      ariaLabel: t("telegramApprovalToggle"),
      ariaDescribedBy: statusTextId,
      stopPropagation: true,
      onToggle: () => {
        const turningOff = effectiveEnabled === true;
        // Runtime ownership lives in the migration controller. OFF dispatches
        // USER_DISABLE; fresh/explicit-off users turn ON through the native
        // verification flow. Required legacy users use the blocking gate CTA.
        if (turningOff) {
          if (cfg.enabled === true) {
            saveConfig({ ...cfg, enabled: false }, { resetDraft: false });
          }
          migrationDispatch("USER_DISABLE");
          return;
        }
        if (migrationSnapshot && canStartNativeFromSwitch()) {
          requestBodyRender();
          migrationDispatch("USER_TEST_NATIVE");
          return;
        }
      },
    });
    return markBodyFocusTarget(control.element, "remote-approval-telegram-toggle");
  }

  function sendTelegramTest() {
    if (view.testPending) return;
    view.testPending = true;
    requestBodyRender();
    callCommand("telegramApproval.test").then((result) => {
      view.testPending = false;
      if (result && result.status === "ok") {
        ops.showToast(t("telegramApprovalTestSent"));
      } else {
        ops.showToast((result && result.message) || t("telegramApprovalTestFailed"), {
          error: true,
        });
      }
      view.status = null;
      refreshStatus({ forceRender: true });
    });
  }

  function buildDirectSendRow({ ready }) {
    const cfg = currentConfig();
    const row = document.createElement("div");
    row.className = "row tg-approval-direct-send-row";
    if (!ready) row.classList.add("tg-approval-row-disabled");

    const text = document.createElement("div");
    text.className = "row-text";
    const label = document.createElement("span");
    label.className = "row-label";
    label.id = "settings-telegram-direct-send-label";
    label.textContent = t("telegramApprovalDirectSend");
    const desc = document.createElement("span");
    desc.className = "row-desc";
    desc.id = "settings-telegram-direct-send-description";
    desc.textContent = t("telegramApprovalDirectSendDesc");
    text.appendChild(label);
    text.appendChild(desc);
    row.appendChild(text);

    const ctrl = document.createElement("div");
    ctrl.className = "row-control";
    const switchControl = helpers.buildSwitch({
      checked: cfg.r3DirectSendEnabled === true,
      pending: view.configPending,
      disabled: !ready,
      ariaLabelledBy: label.id,
      ariaDescribedBy: desc.id,
      onToggle: () => {
        saveConfig(
          { ...cfg, r3DirectSendEnabled: cfg.r3DirectSendEnabled !== true },
          { resetDraft: false }
        );
      },
    });
    ctrl.appendChild(
      markBodyFocusTarget(switchControl.element, "remote-approval-telegram-direct-send")
    );
    row.appendChild(ctrl);
    return row;
  }

  function buildCompletionOutputRow() {
    const cfg = currentConfig();
    const mode = ["off", "full"].includes(cfg.completionOutputMode)
      ? cfg.completionOutputMode
      : "off";
    const rowParts = helpers.buildSettingRow({
      labelKey: "telegramApprovalCompletionOutput",
      descriptionKey: "telegramApprovalCompletionOutputDesc",
      className: "tg-approval-completion-row",
    });
    const row = rowParts.element;
    const picker = helpers.buildSegmentedRadio({
      id: "approval-completion-output",
      value: mode,
      options: ["off", "full"].map((value) => ({
        value,
        label: t("telegramApprovalCompletionOutput_" + value),
      })),
      ariaLabel: t("telegramApprovalCompletionOutput"),
      className: "tg-approval-completion-output",
      disabled: view.configPending,
      onChange(value) {
        const nextMode = ["off", "full"].includes(value) ? value : "off";
        if (nextMode === mode) return true;
        if (nextMode === "full") {
          return helpers
            .showSettingsConfirmModal({
              title: t("telegramApprovalCompletionOutputFullConfirmTitle"),
              detail: t("telegramApprovalCompletionOutputFullConfirm"),
              actions: [
                {
                  id: "cancel",
                  label: t("telegramApprovalCancel"),
                  tone: "neutral",
                  defaultFocus: true,
                },
                {
                  id: "confirm",
                  label: t("telegramApprovalCompletionOutputFullConfirmAction"),
                  tone: "danger",
                },
              ],
            })
            .then((actionId) => {
              if (actionId !== "confirm") return false;
              return saveConfig({ ...cfg, completionOutputMode: nextMode }, { resetDraft: false });
            });
        }
        return saveConfig({ ...cfg, completionOutputMode: nextMode }, { resetDraft: false });
      },
    });
    rowParts.controlElement.appendChild(picker.element);
    return row;
  }

  // ── Feishu / Lark: platform ──

  // Saves immediately (like the enable switch and the timeout select) rather
  // than joining the approver draft: the platform decides which host the
  // credentials below are even valid against, so the guide/links must follow it
  // right away. The write goes through settings-controller like every other
  // field here; the runtime notices the changed signature and reconnects both
  // the REST client and the WS long connection to the new domain.

  function saveConfig(next, options = {}) {
    if (!window.settingsAPI || typeof window.settingsAPI.update !== "function") {
      ops.showToast(t("toastSaveFailed") + "settings API unavailable", { error: true });
      return Promise.resolve(false);
    }
    view.configPending = true;
    requestBodyRender();
    return window.settingsAPI
      .update("tgApproval", next)
      .then((result) => {
        view.configPending = false;
        if (!result || result.status !== "ok") {
          ops.showToast((result && result.message) || t("toastSaveFailed"), { error: true });
          requestBodyRender();
          return false;
        }
        ops.showToast(t("telegramApprovalConfigSaved"));
        if (options.resetDraft !== false) resetFormDraft();
        view.status = null;
        refreshStatus({ forceRender: true });
        return true;
      })
      .catch((err) => {
        view.configPending = false;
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

  root.ClawdSettingsChannelTelegram = {
    init,
    buildTelegramChannelCard,
    refreshStatus,
    refreshTokenInfo,
    refreshMigrationSnapshot,
  };
})(globalThis);
