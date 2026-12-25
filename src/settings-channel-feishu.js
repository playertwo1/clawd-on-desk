"use strict";

// Feishu / Lark approval UI, approver lookup, and timeout controls for Settings.
(function initSettingsChannelFeishu(root) {
  const recipientApi = root.ClawdFeishuApprovalRecipient || {};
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

  const feishuView = {
    status: null,
    statusSeq: 0,
    statusLoading: false,
    statusForceRenderPending: false,
    secretInfo: null,
    secretInfoSeq: 0,
    secretInfoLoading: false,
    secretInfoForceRenderPending: false,
    secretEditing: false,
    configPersistencePending: false,
    configPersistenceKind: null,
    testPending: false,
    refreshTimer: null,
    formDraft: null,
    formDirty: false,
    secretDraft: null,
    networkLookupPending: false,
    lookupCancelPending: false,
    lookupErrorCode: "",
    lookupResultErrorCode: "",
    lookupEpoch: 0,
    expandApproverFallbackGuide: false,
  };

  // Feishu (China) and Lark (International) are one channel, one component —
  // only the SDK domain, the console URL and the brand word differ. The list is
  // closed on purpose: a user can never point this at an arbitrary host,
  // because the App Secret travels to whatever it names.
  const FEISHU_PLATFORMS = ["feishu", "lark"];
  const FEISHU_CONSOLE_URLS = Object.freeze({
    feishu: "https://open.feishu.cn/app",
    lark: "https://open.larksuite.com/app",
  });
  const FEISHU_API_EXPLORER_URLS = Object.freeze({
    feishu:
      "https://open.feishu.cn/api-explorer?project=contact&resource=user&apiName=batch_get_id&version=v3",
    lark: "https://open.larksuite.com/api-explorer?project=contact&resource=user&apiName=batch_get_id&version=v3",
  });

  // Stable failure codes -> localized, brand-aware copy. The readiness() reasons
  // (disabled / missing-secret / invalid-config / invalid-secret / not-running)
  // used to fall through to main's raw English message, which named Feishu and
  // so read as nonsense to a correctly configured Lark user.
  const FEISHU_CONFIGURATION_ERROR_KEYS = Object.freeze({
    "missing-credentials": "feishuApprovalLookupMissingCredentials",
    "invalid-app-id": "feishuApprovalLookupInvalidAppId",
    "credential-provenance-unknown": "feishuApprovalLookupCredentialProvenanceUnknown",
    "credential-platform-mismatch": "feishuApprovalLookupCredentialPlatformMismatch",
    "missing-approver": "feishuApprovalApproverNotConfigured",
    "approver-provenance-unknown": "feishuApprovalLookupApproverProvenanceUnknown",
    "approver-binding-incomplete": "feishuApprovalLookupApproverBindingIncomplete",
    "approver-platform-mismatch": "feishuApprovalLookupApproverPlatformMismatch",
    "approver-app-mismatch": "feishuApprovalLookupApproverAppMismatch",
    "lookup-requires-open-id": "feishuApprovalLookupRequiresOpenId",
  });

  const FEISHU_TEST_ERROR_KEYS = Object.freeze({
    ...FEISHU_CONFIGURATION_ERROR_KEYS,
    "no-button-response": "feishuApprovalTestNoResponse",
    "not-connected": "feishuApprovalTestNotConnected",
    "card-send-failed": "feishuApprovalTestSendFailed",
    disabled: "feishuApprovalErrorDisabled",
    "missing-secret": "feishuApprovalErrorMissingSecret",
    "invalid-config": "feishuApprovalErrorInvalidConfig",
    "invalid-secret": "feishuApprovalErrorInvalidSecret",
    "not-running": "feishuApprovalErrorNotRunning",
  });

  const FEISHU_APPROVER_LOOKUP_ERROR_KEYS = Object.freeze({
    ...FEISHU_CONFIGURATION_ERROR_KEYS,
    "empty-approver": "feishuApprovalApproverEmpty",
    "invalid-approver-id": "feishuApprovalApproverInvalidId",
    "invalid-platform": "feishuApprovalLookupInvalidPlatform",
    "invalid-email": "feishuApprovalLookupInvalidEmail",
    "unsaved-credentials": "feishuApprovalLookupUnsavedCredentials",
    "incomplete-credentials": "feishuApprovalLookupIncompleteCredentials",
    "missing-contact-scope": "feishuApprovalLookupMissingContactScope",
    "approver-not-found": "feishuApprovalLookupApproverNotFound",
    "lookup-cancelled": "feishuApprovalLookupCancelled",
    "lookup-superseded": "feishuApprovalLookupSuperseded",
    "lookup-credentials-changed": "feishuApprovalLookupCredentialsChanged",
    "lookup-failed": "feishuApprovalLookupFailed",
  });

  // Connection failures Clawd raises itself. Anything not listed here came from
  // the SDK and has no key to translate to.
  const FEISHU_CONNECTION_ERROR_KEYS = Object.freeze({
    "connection-timeout": "feishuApprovalErrorConnectionTimeout",
    "reconnect-timeout": "feishuApprovalErrorReconnectTimeout",
    // The platform gateway rejected the app outright: the picker is on the
    // wrong deployment. Raw SDK text for this reads
    // "pullConnectConfig failed: code=1000040351, msg=Incorrect domain name",
    // which never tells the user what to actually do.
    "wrong-platform": "feishuApprovalErrorWrongPlatform",
  });

  const FEISHU_APPROVER_PREFLIGHT_STATUS_ID = "feishu-approval-approver-preflight-status";
  let mountedFeishuApproverControl = null;
  let mountedFeishuTimeoutControl = null;

  // readiness() rejects a saved-but-unusable config with a stable reason while
  // every field looks filled in. Without this the card cheerfully reports
  // "credentials saved, flip the switch" next to a disabled test button, and the
  // only clue is an untranslated tooltip. Returns "" when there is nothing to
  // report so callers keep their normal copy.
  //
  // "disabled" is deliberately excluded: fields can be saved and perfectly valid
  // while the switch is simply off, which is exactly what ReadyToEnable is for.
  function feishuBlockingReasonMessage() {
    const s = feishuView.status || {};
    if (s.configured === true) return "";
    if (s.reason === "disabled") return "";
    const key = FEISHU_TEST_ERROR_KEYS[s.reason];
    return key ? tBrand(key) : "";
  }

  function feishuRuntimeErrorMessage() {
    const s = feishuView.status || {};
    const key = FEISHU_CONNECTION_ERROR_KEYS[s.errorCode];
    if (key) {
      return interpolate(tBrand(key), "{seconds}", String(s.connectionTimeoutSeconds || 15));
    }
    // Untranslated on purpose: an SDK failure string is arbitrary upstream text,
    // and showing it beats hiding the user's only diagnostic.
    return s.message || tBrand("feishuApprovalCardFailed");
  }

  function feishuBrand(platform) {
    return t(platform === "lark" ? "feishuApprovalBrandLark" : "feishuApprovalBrandFeishu");
  }

  // Brand-aware copy for the Feishu/Lark card. Strings carry a {brand} token
  // rather than a hardcoded product name, so the same string renders correctly
  // on either platform. split/join (not replace) because the replacement-string
  // form of replace would reinterpret $-sequences, and it must swap EVERY
  // occurrence. A no-op for keys without the token, so it is safe to use for
  // the whole section.
  function tBrand(key, platform) {
    const brand = feishuBrand(platform === undefined ? currentFeishuConfig().platform : platform);
    return String(t(key)).split("{brand}").join(brand);
  }

  // Guide steps additionally carry {consoleUrl}. Interpolating before
  // escapeWithLink is safe and deliberate: the URL comes from the closed map
  // above, and escapeWithLink's host whitelist still gates whatever lands here.
  function feishuGuideText(key) {
    const platform = currentFeishuConfig().platform;
    const consoleUrl = FEISHU_CONSOLE_URLS[platform] || FEISHU_CONSOLE_URLS.feishu;
    return tBrand(key, platform).split("{consoleUrl}").join(consoleUrl);
  }

  function feishuApiExplorerGuideText(key) {
    const platform = currentFeishuConfig().platform;
    const apiExplorerUrl = FEISHU_API_EXPLORER_URLS[platform] || FEISHU_API_EXPLORER_URLS.feishu;
    return tBrand(key, platform).split("{apiExplorerUrl}").join(apiExplorerUrl);
  }

  // String.prototype.replace's replacement-string argument treats $$/$&/$`/$'
  // as special sequences; error codes/reasons come from external processes and
  // must never be interpolated that way. The function form of the replacement
  // argument is never parsed for $-sequences.

  function currentFeishuConfig() {
    const cfg = state.snapshot && state.snapshot.feishuApproval;
    const timeout = Number(cfg && cfg.connectionTimeoutSeconds);
    return {
      enabled: !!(cfg && cfg.enabled),
      // Configs written before the platform field existed carry no value here.
      // They were implicitly Feishu, so that is what they must keep rendering.
      platform: cfg && cfg.platform === "lark" ? "lark" : "feishu",
      idType: cfg && typeof cfg.idType === "string" ? cfg.idType : "open_id",
      approverId: cfg && typeof cfg.approverId === "string" ? cfg.approverId : "",
      approverSource:
        cfg && (cfg.approverSource === "lookup" || cfg.approverSource === "manual")
          ? cfg.approverSource
          : cfg && cfg.approverId
            ? "unknown"
            : "none",
      approverBoundPlatform:
        cfg && typeof cfg.approverBoundPlatform === "string" ? cfg.approverBoundPlatform : "",
      approverBoundAppId:
        cfg && typeof cfg.approverBoundAppId === "string" ? cfg.approverBoundAppId : "",
      connectionTimeoutSeconds: [5, 10, 15, 30, 60].includes(timeout) ? timeout : 15,
    };
  }

  function feishuLookupPending() {
    return feishuView.networkLookupPending;
  }

  function allFeishuControlsBlocked() {
    return feishuLookupPending() || feishuView.configPersistencePending || feishuView.testPending;
  }

  function allowlistedFeishuLookupErrorCode(code, fallback = "missing-credentials") {
    return typeof code === "string" && Object.hasOwn(FEISHU_APPROVER_LOOKUP_ERROR_KEYS, code)
      ? code
      : fallback;
  }

  function feishuLookupPreflightErrorCode() {
    const draft = getFeishuFormDraft();
    const idType = ["open_id", "user_id", "union_id"].includes(draft.idType)
      ? draft.idType
      : "open_id";
    const value = String(draft.approverId || "").trim();
    const recipient = recipientApi.classifyFeishuApprovalRecipient(value, idType);
    if (recipient.kind === "manual") return "";
    if (recipient.kind === "empty") {
      return feishuView.lookupErrorCode === "empty-approver" ? "empty-approver" : "";
    }
    if (allFeishuControlsBlocked()) return "";
    if (recipient.kind !== "email") {
      return recipient.code === "invalid-approver-id" ? "invalid-approver-id" : "invalid-email";
    }
    if (hasUnsavedFeishuCredentialDrafts()) return "unsaved-credentials";

    const status = feishuView.status || {};
    const info = feishuView.secretInfo || {};
    if (!info.configured) {
      return allowlistedFeishuLookupErrorCode(status.credentialReason || "missing-credentials");
    }
    if (info.credentialPlatform !== "feishu" && info.credentialPlatform !== "lark") {
      return "credential-provenance-unknown";
    }
    if (info.credentialPlatform !== currentFeishuConfig().platform) {
      return "credential-platform-mismatch";
    }
    if (status.credentialReady !== true) {
      return allowlistedFeishuLookupErrorCode(status.credentialReason || "missing-credentials");
    }
    return "";
  }

  function feishuLookupPreflightMessage(code) {
    const key = FEISHU_APPROVER_LOOKUP_ERROR_KEYS[code];
    return key ? tBrand(key) : "";
  }

  function feishuApproverValueInvalid(code) {
    return code === "invalid-email" || code === "invalid-approver-id" || code === "empty-approver";
  }

  function patchMountedFeishuApproverPreflight(code) {
    const mounted = mountedFeishuApproverControl;
    if (!mounted || !document.body.contains(mounted.row)) return false;
    if (mounted.renderedAsLookupCancel && feishuView.networkLookupPending) return false;
    const statusCode = code || feishuView.lookupResultErrorCode;
    const message = feishuLookupPreflightMessage(statusCode);
    helpers.setButtonState(mounted.saveButton, {
      disabled: mounted.renderedAsLookupCancel ? true : allFeishuControlsBlocked() || !!code,
    });
    mounted.status.textContent = message;
    if (message) {
      if (!mounted.renderedAsLookupCancel) {
        mounted.saveButton.setAttribute("aria-describedby", mounted.status.id);
      }
      helpers.setTextInputState(mounted.input, {
        describedBy: `${mounted.descriptionId} ${mounted.status.id}`,
        invalid: feishuApproverValueInvalid(statusCode),
      });
    } else {
      if (!mounted.renderedAsLookupCancel) {
        mounted.saveButton.removeAttribute("aria-describedby");
      }
      helpers.setTextInputState(mounted.input, {
        describedBy: mounted.descriptionId,
        invalid: false,
      });
    }
    return true;
  }

  function requestFeishuLookupResultRender(lookupEpoch) {
    let finished = false;
    let fallbackTimer = null;
    const renderOnce = () => {
      if (finished) return;
      finished = true;
      if (fallbackTimer !== null) clearTimeout(fallbackTimer);
      if (lookupEpoch !== feishuView.lookupEpoch) return;
      requestBodyRender();
    };
    // Let the already-mounted role=status survive one paint with its new text
    // before the fallback guide and ID-type controls rebuild the row.
    fallbackTimer = setTimeout(renderOnce, 100);
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => requestAnimationFrame(renderOnce));
    }
  }

  function recomputeFeishuLookupPreflight() {
    const next = allowlistedFeishuLookupErrorCode(feishuLookupPreflightErrorCode(), "");
    feishuView.lookupErrorCode = next;
    patchMountedFeishuApproverPreflight(next);
    return next;
  }

  function feishuSetupReasonMessage(setupReason) {
    const key = FEISHU_CONFIGURATION_ERROR_KEYS[setupReason];
    return key ? tBrand(key) : "";
  }

  function getFeishuFormDraft() {
    if (!feishuView.formDraft || !feishuView.formDirty) {
      const cfg = currentFeishuConfig();
      feishuView.formDraft = { idType: cfg.idType, approverId: cfg.approverId };
    }
    return feishuView.formDraft;
  }

  function setFeishuFormDraftValue(key, value) {
    if (allFeishuControlsBlocked()) return;
    const draft = getFeishuFormDraft();
    draft[key] = value;
    feishuView.formDirty = true;
    feishuView.lookupResultErrorCode = "";
    recomputeFeishuLookupPreflight();
  }

  function resetFeishuFormDraft() {
    feishuView.lookupEpoch += 1;
    feishuView.networkLookupPending = false;
    feishuView.lookupCancelPending = false;
    feishuView.formDraft = null;
    feishuView.formDirty = false;
    feishuView.lookupErrorCode = "";
    feishuView.lookupResultErrorCode = "";
  }

  function getFeishuSecretDraft() {
    if (!feishuView.secretDraft) {
      feishuView.secretDraft = {
        appId: "",
        appSecret: "",
        verificationToken: "",
        encryptKey: "",
      };
    }
    return feishuView.secretDraft;
  }

  function resetFeishuSecretDraft() {
    feishuView.secretDraft = null;
  }

  function clearFeishuSecretEditingState() {
    resetFeishuSecretDraft();
    feishuView.secretEditing = false;
  }

  function hasUnsavedFeishuCredentialDrafts() {
    if (!feishuView.secretEditing && feishuView.secretInfo && feishuView.secretInfo.configured)
      return false;
    const draft = getFeishuSecretDraft();
    return [draft.appId, draft.appSecret, draft.verificationToken, draft.encryptKey].some(
      (value) => !!String(value || "").trim()
    );
  }

  function refreshFeishuStatus({ forceRender = false } = {}) {
    if (feishuView.statusLoading) {
      if (forceRender) feishuView.statusForceRenderPending = true;
      return;
    }
    feishuView.statusLoading = true;
    const seq = ++feishuView.statusSeq;
    callCommand("feishuApproval.status").then((result) => {
      if (seq !== feishuView.statusSeq) return;
      feishuView.statusLoading = false;
      const previousStatus = feishuView.status;
      const hadStatus = !!previousStatus;
      const updated = result && result.status === "ok";
      const nextStatus = updated ? result.state || null : previousStatus;
      const shouldForceRender = forceRender || feishuView.statusForceRenderPending;
      feishuView.statusForceRenderPending = false;
      const changed =
        updated && feishuStatusRenderKey(previousStatus) !== feishuStatusRenderKey(nextStatus);
      if (updated) feishuView.status = result.state || null;
      recomputeFeishuLookupPreflight();
      scheduleFeishuStatusRefresh(nextStatus);
      const initialVisibleChange = !hadStatus && feishuStatusNeedsRender(nextStatus);
      if (
        (shouldForceRender || (updated && (initialVisibleChange || (hadStatus && changed)))) &&
        isRemoteBodyVisible()
      ) {
        requestBodyRender();
      }
    });
  }

  function clearFeishuStatusRefreshTimer() {
    if (feishuView.refreshTimer && typeof clearTimeout === "function") {
      clearTimeout(feishuView.refreshTimer);
    }
    feishuView.refreshTimer = null;
  }

  function scheduleFeishuStatusRefresh(status) {
    clearFeishuStatusRefreshTimer();
    const s = status && typeof status === "object" ? status : {};
    if (!isRemoteBodyVisible() || s.status !== "starting" || typeof setTimeout !== "function")
      return;
    feishuView.refreshTimer = setTimeout(() => {
      feishuView.refreshTimer = null;
      refreshFeishuStatus({ forceRender: true });
    }, 1000);
  }

  function refreshFeishuSecretInfo({ forceRender = false } = {}) {
    if (feishuView.secretInfoLoading) {
      if (forceRender) feishuView.secretInfoForceRenderPending = true;
      return;
    }
    feishuView.secretInfoLoading = true;
    const seq = ++feishuView.secretInfoSeq;
    callCommand("feishuApproval.secretInfo").then((result) => {
      if (seq !== feishuView.secretInfoSeq) return;
      feishuView.secretInfoLoading = false;
      const previous = feishuView.secretInfo;
      const updated = result && result.status === "ok";
      const next = updated
        ? {
            configured: result.configured === true,
            credentialPlatform:
              result.credentialPlatform === "feishu" || result.credentialPlatform === "lark"
                ? result.credentialPlatform
                : "unknown",
            appId: result.appId || "",
            appSecret: result.appSecret || "",
            verificationToken: result.verificationToken || "",
            encryptKey: result.encryptKey || "",
          }
        : previous;
      const shouldForceRender = forceRender || feishuView.secretInfoForceRenderPending;
      feishuView.secretInfoForceRenderPending = false;
      const changed =
        updated && feishuSecretInfoRenderKey(previous) !== feishuSecretInfoRenderKey(next);
      if (updated) feishuView.secretInfo = next;
      recomputeFeishuLookupPreflight();
      const initialVisibleChange = !previous && feishuSecretInfoNeedsRender(next);
      if (
        (shouldForceRender || (updated && (initialVisibleChange || (previous && changed)))) &&
        isRemoteBodyVisible()
      ) {
        requestBodyRender();
      }
    });
  }

  function feishuStatusRenderKey(status) {
    const s = status && typeof status === "object" ? status : {};
    return [
      s.status || "",
      s.enabled === true ? "1" : "0",
      s.configured === true ? "1" : "0",
      s.reason || "",
      s.message || "",
      s.errorCode || "",
      s.secretsStored === true ? "1" : "0",
      // Without this, going from "App ID only" to "App ID + App Secret" would
      // not repaint: every other field in the key stays put.
      s.secretsConfigured === true ? "1" : "0",
      s.credentialReady === true ? "1" : "0",
      s.credentialReason || "",
      s.configurationReady === true ? "1" : "0",
      s.setupReason || "",
    ].join("");
  }

  function feishuSecretInfoRenderKey(info) {
    const i = info && typeof info === "object" ? info : {};
    return [
      i.configured === true ? "1" : "0",
      i.credentialPlatform || "unknown",
      i.appId || "",
      i.appSecret || "",
      i.verificationToken || "",
      i.encryptKey || "",
    ].join("");
  }

  function feishuStatusNeedsRender(status) {
    const s = status && typeof status === "object" ? status : {};
    return !!(
      s.status === "running" ||
      s.status === "starting" ||
      s.status === "failed" ||
      s.configured === true ||
      s.secretsStored === true
    );
  }

  function feishuSecretInfoNeedsRender(info) {
    return !!(info && info.configured);
  }

  function buildFeishuChannelCard() {
    const kind = deriveFeishuCardKind();
    const cfg = currentFeishuConfig();
    const { ready } = feishuSetupProgress();
    const configured = ready || cfg.enabled;
    const defaultCollapsed = kind === "running";
    const header = buildChannelHeader(
      t("feishuApprovalChannelName"),
      deriveFeishuStatus(),
      "settings-feishu-approval-enabled-label"
    );

    const children = [];
    if (!configured) {
      children.push(
        buildChannelSetup({
          steps: [
            [buildFeishuPlatformRow(), buildFeishuSecretsRow()],
            [buildFeishuApproverRow(), buildFeishuApproverFallbackGuide()],
          ],
          footText: tBrand("feishuSetupFoot"),
        })
      );
      children.push(buildFeishuEventSubRow());
    } else {
      const platformRow = buildFeishuPlatformRow();
      const secretsRow = buildFeishuSecretsRow();
      const approverRow = buildFeishuApproverRow();
      const timeoutRow = buildFeishuTimeoutRow();
      for (const row of [platformRow, secretsRow, approverRow, timeoutRow]) {
        helpers.attachDescriptionDisclosure(row);
      }
      // Order matters: Feishu only saves the long-connection subscription
      // mode while a long connection is live, so the connection group (and its
      // enable switch) comes before the callback-subscription guide.
      children.push(
        helpers.buildDetailGroup(t("settingsGroupConnection"), [
          platformRow,
          secretsRow,
          approverRow,
          buildFeishuApproverFallbackGuide(),
        ])
      );
      children.push(helpers.buildDetailGroup(t("settingsGroupAdvanced"), [timeoutRow]));
      children.push(buildFeishuEventSubRow());
      children.push(buildFeishuTestFooter({ ready }));
    }

    return helpers.buildCollapsibleGroup({
      id: "remote-approval.feishu",
      headerContent: header.element,
      headerAction: configured
        ? buildFeishuEnabledSwitch({ ready, statusTextId: header.statusTextId })
        : null,
      defaultCollapsed,
      className: "remote-approval-channel-card feishu-approval-channel-card",
      children: children.filter(Boolean),
    });
  }

  // Mobile Web channel: today a read-only LAN preview (no approval actions
  // yet — #208 tracks that), but it lives with the approval channels because
  // "I'm away from the desk" is the same user intent and that is where the
  // approval console will land.

  function deriveFeishuCardKind() {
    const s = feishuView.status || {};
    if (s.status === "running") return "running";
    if (s.status === "starting") return "starting";
    if (s.status === "failed") return "failed";
    if (s.configured === true || (s.status === "ready" && s.secretsConfigured === true))
      return "ready";
    return "incomplete";
  }

  function deriveFeishuCardMessage(kind) {
    if (kind === "failed") return feishuRuntimeErrorMessage();
    if (kind === "running") return tBrand("feishuApprovalCardRunning");
    if (kind === "starting") return tBrand("feishuApprovalCardStarting");
    if (kind === "ready") return t("feishuApprovalCardReadyToEnable");
    const secretsOk = feishuSecretsConfigured();
    const cfg = currentFeishuConfig();
    const approverOk = !!cfg.approverId;
    if (!secretsOk && !approverOk) return t("feishuApprovalCardMissingBoth");
    if (!secretsOk) return tBrand("feishuApprovalCardMissingSecrets");
    if (!approverOk) return t("feishuApprovalCardMissingApprover");
    // Every field is filled in, but the runtime may still refuse the config —
    // e.g. an App ID that isn't a self-built id. Say that instead of claiming
    // it's ready to enable.
    return feishuBlockingReasonMessage() || t("feishuApprovalCardReadyToEnable");
  }

  function feishuSetupStatusMessage(setupReason) {
    if (setupReason === "missing-credentials" || setupReason === "missing-approver") {
      return deriveFeishuCardMessage("incomplete");
    }
    return feishuSetupReasonMessage(setupReason);
  }

  function deriveFeishuStatus() {
    const kind = deriveFeishuCardKind();
    if (kind === "running") return { tone: "ok", text: tBrand("feishuApprovalCardRunning") };
    if (kind === "starting") return { tone: "warn", text: tBrand("feishuApprovalCardStarting") };
    if (kind === "failed") return { tone: "bad", text: feishuRuntimeErrorMessage() };
    // setupReason explains disabled / credential-platform-mismatch cases that
    // feishuBlockingReasonMessage() deliberately leaves blank. Missing-field
    // reasons use the card's Missing chain so a fresh install reads like the
    // other channels instead of the approver-lookup sentence.
    const setupMessage = feishuSetupStatusMessage(feishuSetupProgress().setupReason);
    if (kind === "ready") {
      return { tone: "warn", text: setupMessage || t("feishuApprovalCardReadyToEnable") };
    }
    return { tone: "off", text: setupMessage || deriveFeishuCardMessage("incomplete") };
  }

  // ── Step 1: Bot Token ──

  function buildFeishuPlatformRow() {
    const cfg = currentFeishuConfig();
    const row = document.createElement("div");
    row.className = "row feishu-approval-platform-row";

    const text = document.createElement("div");
    text.className = "row-text";
    const label = document.createElement("span");
    label.className = "row-label";
    label.textContent = t("feishuApprovalPlatformLabel");
    const desc = document.createElement("span");
    desc.className = "row-desc";
    desc.textContent = t("feishuApprovalPlatformDesc");
    text.appendChild(label);
    text.appendChild(desc);
    row.appendChild(text);

    const ctrl = document.createElement("div");
    ctrl.className = "row-control";
    const picker = helpers.buildSegmentedRadio({
      id: "feishu-platform",
      ariaLabel: t("feishuApprovalPlatformLabel"),
      className: "feishu-approval-platform",
      value: cfg.platform,
      disabled: allFeishuControlsBlocked(),
      options: FEISHU_PLATFORMS.map((platform) => ({
        value: platform,
        label: feishuBrand(platform),
        dataset: { platform },
      })),
      onChange(platform) {
        if (allFeishuControlsBlocked()) return false;
        clearFeishuSecretEditingState();
        return saveFeishuConfig({ platform }, { resetDraft: false });
      },
    });
    ctrl.appendChild(picker.element);
    row.appendChild(ctrl);
    return row;
  }

  // ── Feishu: App credentials ──

  function buildFeishuSecretsRow() {
    const info = feishuView.secretInfo;
    const configured = !!(info && info.configured);
    if (configured && !feishuView.secretEditing) {
      return buildFeishuSecretsStoredRow(info);
    }
    return buildFeishuSecretsEditRow({ configured, info });
  }

  function buildFeishuSecretsStoredRow(info) {
    const row = document.createElement("div");
    row.className = "row tg-approval-token-stored-row";

    const text = document.createElement("div");
    text.className = "row-text";
    const label = document.createElement("span");
    label.className = "row-label tg-approval-token-stored-label";
    label.textContent = t("feishuApprovalSecretsConfiguredLabel");
    const masked = document.createElement("span");
    masked.className = "tg-approval-token-masked";
    masked.textContent =
      info && info.appId ? info.appId : t("feishuApprovalSecretsConfiguredNoMask");
    label.appendChild(masked);
    const desc = document.createElement("span");
    desc.className = "row-desc";
    desc.textContent = tBrand("feishuApprovalSecretsConfiguredDesc");
    text.appendChild(label);
    text.appendChild(desc);
    row.appendChild(text);

    const ctrl = document.createElement("div");
    ctrl.className = "row-control";
    const btn = helpers.buildButton({
      labelKey: "feishuApprovalReplaceSecrets",
      size: "compact",
      disabled: allFeishuControlsBlocked(),
    });
    btn.addEventListener("click", () => {
      if (allFeishuControlsBlocked()) return;
      resetFeishuSecretDraft();
      feishuView.secretEditing = true;
      requestBodyRender();
    });
    ctrl.appendChild(btn);
    row.appendChild(ctrl);
    return row;
  }

  function buildFeishuSecretsEditRow({ configured, info }) {
    const descriptionHtml = configured
      ? escapeWithLink(t("feishuApprovalSecretsReplaceHintHtml"))
      : escapeWithLink(tBrand("feishuApprovalSecretsHintHtml"));
    const rowParts = helpers.buildSettingRow({
      label: tBrand("feishuApprovalSecretsLabel"),
      description: configured
        ? t("feishuApprovalSecretsReplaceHintHtml")
        : tBrand("feishuApprovalSecretsHintHtml"),
      className: "tg-approval-token-edit-row feishu-approval-secrets-row",
      controlClassName: "tg-approval-input-row feishu-approval-secrets-grid",
    });
    const row = rowParts.element;
    const text = rowParts.textElement;
    const ctrl = rowParts.controlElement;
    rowParts.descriptionElement.textContent = "";
    rowParts.descriptionElement.innerHTML = descriptionHtml;
    bindExternalLinks(rowParts.descriptionElement);
    if (configured && info) {
      const current = document.createElement("span");
      current.className = "tg-approval-token-current";
      current.textContent = t("feishuApprovalSecretsCurrent").replace("{masked}", info.appId || "");
      text.insertBefore(current, rowParts.descriptionElement);
    }
    const submitSecretsOnEnter = () => saveBtn.click();
    const appIdInput = buildFeishuSecretInput(
      "feishuApprovalAppIdPlaceholder",
      false,
      "appId",
      submitSecretsOnEnter
    );
    const appSecretInput = buildFeishuSecretInput(
      "feishuApprovalAppSecretPlaceholder",
      true,
      "appSecret",
      submitSecretsOnEnter
    );
    const verificationInput = buildFeishuSecretInput(
      "feishuApprovalVerificationTokenPlaceholder",
      true,
      "verificationToken",
      submitSecretsOnEnter
    );
    const encryptInput = buildFeishuSecretInput(
      "feishuApprovalEncryptKeyPlaceholder",
      true,
      "encryptKey",
      submitSecretsOnEnter
    );

    const credentialPersistencePending =
      feishuView.configPersistencePending && feishuView.configPersistenceKind === "credentials";
    const saveBtn = helpers.buildButton({
      labelKey: credentialPersistencePending ? "feishuApprovalSaving" : "feishuApprovalSaveSecrets",
      tone: "accent",
      disabled: allFeishuControlsBlocked(),
      pending: credentialPersistencePending,
    });
    saveBtn.addEventListener("click", () => {
      if (allFeishuControlsBlocked()) return;
      const payload = {
        appId: appIdInput.value.trim(),
        appSecret: appSecretInput.value.trim(),
        verificationToken: verificationInput.value.trim(),
        encryptKey: encryptInput.value.trim(),
      };
      if (!configured && (!payload.appId || !payload.appSecret)) {
        helpers.setTextInputState(appIdInput, { invalid: !payload.appId });
        helpers.setTextInputState(appSecretInput, { invalid: !payload.appSecret });
        (!payload.appId ? appIdInput : appSecretInput).focus();
        ops.showToast(t("feishuApprovalSecretsRequired"), { error: true });
        return;
      }
      if (
        configured &&
        !payload.appId &&
        !payload.appSecret &&
        !payload.verificationToken &&
        !payload.encryptKey
      ) {
        for (const input of [appIdInput, appSecretInput, verificationInput, encryptInput]) {
          helpers.setTextInputState(input, { invalid: true });
        }
        appIdInput.focus();
        ops.showToast(tBrand("feishuApprovalSecretsEmpty"), { error: true });
        return;
      }
      for (const input of [appIdInput, appSecretInput, verificationInput, encryptInput]) {
        helpers.setTextInputState(input, { pending: true });
      }
      helpers.setButtonState(saveBtn, { pending: true });
      saveFeishuCommand("feishuApproval.setSecrets", payload, {
        kind: "credentials",
        credentialPayload: payload,
        failureKey: "feishuApprovalSecretsSaveFailed",
        successKey: "feishuApprovalSecretsSaved",
        onSuccess() {
          clearFeishuSecretEditingState();
          feishuView.secretInfo = null;
          refreshFeishuSecretInfo({ forceRender: true });
        },
      });
    });

    ctrl.appendChild(appIdInput);
    ctrl.appendChild(appSecretInput);
    ctrl.appendChild(verificationInput);
    ctrl.appendChild(encryptInput);
    ctrl.appendChild(saveBtn);
    if (configured) {
      const cancelBtn = helpers.buildButton({
        labelKey: "telegramApprovalCancel",
        size: "compact",
        disabled: allFeishuControlsBlocked(),
      });
      cancelBtn.addEventListener("click", () => {
        if (allFeishuControlsBlocked()) return;
        clearFeishuSecretEditingState();
        requestBodyRender();
      });
      ctrl.appendChild(cancelBtn);
    } else {
      const clearBtn = helpers.buildButton({
        labelKey: "feishuApprovalClearSecretsDraft",
        size: "compact",
        disabled: allFeishuControlsBlocked(),
      });
      clearBtn.addEventListener("click", () => {
        if (allFeishuControlsBlocked()) return;
        clearFeishuSecretEditingState();
        requestBodyRender();
      });
      ctrl.appendChild(clearBtn);
    }
    return row;
  }

  function buildFeishuSecretInput(placeholderKey, secret, draftKey, onEnter) {
    const draft = getFeishuSecretDraft();
    const input = helpers.buildTextInput({
      type: secret ? "password" : "text",
      autocomplete: "off",
      spellcheck: false,
      placeholder: t(placeholderKey),
      className: "tg-approval-input",
      value: draft[draftKey] || "",
      ariaLabel: t(placeholderKey),
      disabled: allFeishuControlsBlocked(),
      onEnter,
      onInput: (event) => {
        helpers.setTextInputState(event.currentTarget, { invalid: false });
        if (allFeishuControlsBlocked()) return;
        getFeishuSecretDraft()[draftKey] = event.currentTarget.value;
        recomputeFeishuLookupPreflight();
      },
    });
    return input;
  }

  // ── Feishu: approver + event subscription ──

  // The Feishu app must subscribe to card.action.trigger over a long
  // connection, or button presses never reach Clawd (#493). The header states
  // the requirement; the step-by-step guide stays collapsed by default.
  function buildFeishuEventSubRow() {
    const steps = [
      "feishuApprovalEventSubStep1Html",
      "feishuApprovalEventSubStep2",
      "feishuApprovalEventSubStep3",
      "feishuApprovalEventSubStep4",
    ].map((key) => {
      const row = document.createElement("div");
      row.className = "row feishu-approval-event-sub-step";
      const text = document.createElement("div");
      text.className = "row-text";
      const desc = document.createElement("span");
      desc.className = "row-desc";
      desc.innerHTML = escapeWithLink(feishuGuideText(key));
      bindExternalLinks(desc);
      text.appendChild(desc);
      row.appendChild(text);
      return row;
    });
    return helpers.buildCollapsibleGroup({
      id: "remote-approval.feishu.event-sub",
      title: t("feishuApprovalEventSubLabel"),
      desc: tBrand("feishuApprovalEventSubDesc"),
      defaultCollapsed: true,
      className: "feishu-approval-event-sub-row",
      children: steps,
    });
  }

  function buildFeishuApproverRow() {
    const cfg = currentFeishuConfig();
    const draft = getFeishuFormDraft();
    const lookupPreflightErrorCode = feishuLookupPreflightErrorCode();
    const lookupStatusCode = lookupPreflightErrorCode || feishuView.lookupResultErrorCode;
    feishuView.lookupErrorCode = lookupPreflightErrorCode;
    const rowParts = helpers.buildSettingRow({
      label: tBrand("feishuApprovalApproverLabel"),
      description: tBrand("feishuApprovalApproverHintHtml"),
      className: "tg-approval-recipient-row feishu-approval-approver-row",
      controlClassName: "tg-approval-input-row",
    });
    const row = rowParts.element;
    const text = rowParts.textElement;
    const ctrl = rowParts.controlElement;
    rowParts.descriptionElement.textContent = "";
    rowParts.descriptionElement.innerHTML = escapeWithLink(
      tBrand("feishuApprovalApproverHintHtml")
    );
    bindExternalLinks(rowParts.descriptionElement);
    // Only user_id costs an extra scope ("Get user user ID"). open_id (the
    // default) and union_id do not, so the note must not be shown for them —
    // over-warning pushes users to request permissions they don't need.
    if (draft.idType === "user_id") {
      const note = document.createElement("span");
      note.className = "row-desc feishu-approval-id-type-note";
      note.textContent = t("feishuApprovalIdTypeUserIdNote");
      text.appendChild(note);
    }
    if (cfg.approverId && cfg.approverSource === "unknown") {
      const warning = document.createElement("span");
      warning.className = "row-desc feishu-approval-reconfirmation-warning";
      warning.textContent = tBrand("feishuApprovalApproverReconfirmationWarning");
      text.appendChild(warning);
    }
    const preflightStatus = document.createElement("span");
    preflightStatus.id = FEISHU_APPROVER_PREFLIGHT_STATUS_ID;
    preflightStatus.className = "row-desc feishu-approval-lookup-preflight-status";
    preflightStatus.setAttribute("role", "status");
    preflightStatus.setAttribute("aria-live", "polite");
    preflightStatus.setAttribute("aria-atomic", "true");
    // Keep the live region mounted even while empty. display:none/hidden live
    // regions do not reliably announce text inserted at the same time they are
    // revealed; an empty mounted region stays inert until its text changes.
    preflightStatus.textContent = feishuLookupPreflightMessage(lookupStatusCode);
    text.appendChild(preflightStatus);
    const picker = helpers.buildSegmentedRadio({
      id: "feishu-id-type",
      ariaLabel: t("feishuApprovalIdTypeLabel"),
      className: "feishu-approval-id-type",
      value: draft.idType,
      disabled: allFeishuControlsBlocked(),
      options: ["open_id", "user_id", "union_id"].map((id) => ({
        value: id,
        label: id,
        dataset: { idType: id },
      })),
      onChange(value) {
        if (allFeishuControlsBlocked()) return false;
        setFeishuFormDraftValue("idType", value);
        requestBodyRender();
        return true;
      },
    });
    const segmented = picker.element;

    const input = helpers.buildTextInput({
      type: "text",
      autocomplete: "off",
      spellcheck: false,
      placeholder: t("feishuApprovalApproverPlaceholder"),
      className: "tg-approval-input",
      value: draft.approverId || "",
      labelledBy: rowParts.labelElement.id,
      disabled: allFeishuControlsBlocked(),
      invalid: feishuApproverValueInvalid(lookupStatusCode),
      describedBy: [rowParts.descriptionElement.id, lookupStatusCode ? preflightStatus.id : ""]
        .filter(Boolean)
        .join(" "),
      onEnter: () => saveBtn.click(),
      onInput: () => setFeishuFormDraftValue("approverId", input.value),
    });

    const renderedAsLookupCancel = feishuView.networkLookupPending;
    const saveBtn = helpers.buildButton({
      labelKey: renderedAsLookupCancel
        ? feishuView.lookupCancelPending
          ? "feishuApprovalLookupCancelling"
          : "feishuApprovalLookupCancel"
        : "feishuApprovalSaveApprover",
      tone: "accent",
      disabled: renderedAsLookupCancel
        ? feishuView.lookupCancelPending
        : allFeishuControlsBlocked() || !!lookupPreflightErrorCode,
      pending: feishuView.lookupCancelPending,
    });
    if (preflightStatus.textContent && !renderedAsLookupCancel) {
      saveBtn.setAttribute("aria-describedby", preflightStatus.id);
    }
    saveBtn.addEventListener("click", () => {
      if (renderedAsLookupCancel) {
        if (!feishuView.lookupCancelPending) cancelFeishuApproverLookup();
        return;
      }
      if (allFeishuControlsBlocked()) return;
      const nextDraft = getFeishuFormDraft();
      const approverId = String(nextDraft.approverId || "").trim();
      const idType = ["open_id", "user_id", "union_id"].includes(nextDraft.idType)
        ? nextDraft.idType
        : "open_id";
      const recipient = recipientApi.classifyFeishuApprovalRecipient(approverId, idType);
      if (!approverId) {
        feishuView.lookupErrorCode = "empty-approver";
        patchMountedFeishuApproverPreflight("empty-approver");
        input.focus();
        ops.showToast(tBrand("feishuApprovalApproverEmpty"), { error: true });
        return;
      }
      const preflightErrorCode = feishuLookupPreflightErrorCode();
      if (preflightErrorCode) {
        feishuView.lookupErrorCode = preflightErrorCode;
        const key =
          FEISHU_APPROVER_LOOKUP_ERROR_KEYS[preflightErrorCode] || "feishuApprovalLookupFailed";
        ops.showToast(tBrand(key), { error: true });
        patchMountedFeishuApproverPreflight(preflightErrorCode);
        return;
      }
      if (recipient.kind === "email") {
        const lookupEpoch = ++feishuView.lookupEpoch;
        feishuView.lookupResultErrorCode = "";
        feishuView.networkLookupPending = true;
        feishuView.lookupCancelPending = false;
        requestBodyRender();
        callCommand("feishuApproval.saveApproverByEmail", {
          email: recipient.email,
        })
          .then((result) => {
            if (lookupEpoch !== feishuView.lookupEpoch) return;
            const cancellationRequested = feishuView.lookupCancelPending;
            feishuView.networkLookupPending = false;
            feishuView.lookupCancelPending = false;
            if (result && result.status === "ok") {
              feishuView.lookupErrorCode = "";
              feishuView.lookupResultErrorCode = "";
              refreshAuthoritativeFeishuSnapshot().then((refreshed) => {
                if (lookupEpoch !== feishuView.lookupEpoch) return;
                if (!refreshed) {
                  ops.showToast(tBrand("feishuApprovalPersistenceFailed"), { error: true });
                  requestBodyRender();
                  return;
                }
                resetFeishuFormDraft();
                ops.showToast(tBrand("feishuApprovalConfigSaved"));
                feishuView.status = null;
                refreshFeishuStatus({ forceRender: true });
              });
              return;
            }
            const code = allowlistedFeishuLookupErrorCode(result && result.code, "lookup-failed");
            feishuView.lookupResultErrorCode = code;
            if (["missing-contact-scope", "approver-not-found", "lookup-failed"].includes(code)) {
              // The API Explorer fallback always returns an app-scoped open_id.
              // Keep this draft-only: choosing the guide must not persist a
              // config change before the user pastes and explicitly saves it.
              const fallbackDraft = getFeishuFormDraft();
              fallbackDraft.idType = "open_id";
              feishuView.formDirty = true;
              feishuView.expandApproverFallbackGuide = true;
            }
            if (code !== "lookup-cancelled" || !cancellationRequested) {
              ops.showToast(tBrand(FEISHU_APPROVER_LOOKUP_ERROR_KEYS[code]), { error: true });
            }
            patchMountedFeishuApproverPreflight("");
            requestFeishuLookupResultRender(lookupEpoch);
          })
          .catch(() => {
            if (lookupEpoch !== feishuView.lookupEpoch) return;
            feishuView.networkLookupPending = false;
            feishuView.lookupCancelPending = false;
            feishuView.lookupResultErrorCode = "lookup-failed";
            const fallbackDraft = getFeishuFormDraft();
            fallbackDraft.idType = "open_id";
            feishuView.formDirty = true;
            feishuView.expandApproverFallbackGuide = true;
            ops.showToast(tBrand("feishuApprovalLookupFailed"), { error: true });
            patchMountedFeishuApproverPreflight("");
            requestFeishuLookupResultRender(lookupEpoch);
          });
        return;
      }
      if (recipient.kind !== "manual") {
        ops.showToast(tBrand("feishuApprovalLookupInvalidEmail"), { error: true });
        return;
      }
      saveFeishuCommand(
        "feishuApproval.saveManualApprover",
        {
          idType: recipient.idType,
          approverId: recipient.approverId,
        },
        {
          kind: "manual-approver",
          resetDraft: true,
        }
      );
    });

    ctrl.appendChild(segmented);
    ctrl.appendChild(input);
    ctrl.appendChild(saveBtn);
    mountedFeishuApproverControl = {
      row,
      input,
      saveButton: saveBtn,
      status: preflightStatus,
      descriptionId: rowParts.descriptionElement.id,
      renderedAsLookupCancel,
    };
    return row;
  }

  function buildFeishuApproverFallbackGuide() {
    const rows = [
      ["feishuApprovalApiExplorerGuideDesc", false],
      ["feishuApprovalApiExplorerGuideLinkHtml", true],
      ["feishuApprovalApiExplorerGuideManual", false],
    ].map(([key, hasLink]) => {
      const row = document.createElement("div");
      row.className = "row feishu-approval-api-explorer-step";
      const text = document.createElement("div");
      text.className = "row-text";
      const desc = document.createElement("span");
      desc.className = "row-desc";
      if (hasLink) {
        desc.innerHTML = escapeWithLink(feishuApiExplorerGuideText(key));
        bindExternalLinks(desc);
      } else {
        desc.textContent = tBrand(key);
      }
      text.appendChild(desc);
      row.appendChild(text);
      return row;
    });
    const group = helpers.buildCollapsibleGroup({
      id: "remote-approval.feishu.api-explorer",
      title: t("feishuApprovalApiExplorerGuideTitle"),
      defaultCollapsed: true,
      className: "feishu-approval-api-explorer-guide",
      children: rows,
    });
    if (feishuView.expandApproverFallbackGuide) {
      feishuView.expandApproverFallbackGuide = false;
      group.expand({ persist: false, animate: false });
    }
    return group;
  }

  // ── Feishu: Enable + Test ──

  // "Configured" means App ID AND App Secret are both present — never
  // status.secretsStored, which is true for ANY stored secret and would let a
  // half-written env file (App ID only, or just a Verification Token) pass as a
  // finished setup. Both sources below agree on the both-present meaning.
  function feishuSecretsConfigured() {
    const s = feishuView.status || {};
    return (
      !!(feishuView.secretInfo && feishuView.secretInfo.configured) || s.secretsConfigured === true
    );
  }

  function feishuSetupProgress() {
    const secretsConfigured = feishuSecretsConfigured();
    const cfg = currentFeishuConfig();
    const approverConfigured = !!cfg.approverId;
    const status = feishuView.status || {};
    return {
      secretsConfigured,
      approverConfigured,
      ready: status.configurationReady === true,
      configurationReady: status.configurationReady === true,
      setupReason: typeof status.setupReason === "string" ? status.setupReason : "",
    };
  }

  function buildFeishuEnabledSwitch({ ready, statusTextId }) {
    const cfg = currentFeishuConfig();
    const blocked = feishuLookupPending() || feishuView.testPending || (!cfg.enabled && !ready);
    const control = helpers.buildSwitch({
      checked: cfg.enabled,
      pending: feishuView.configPersistencePending,
      disabled: blocked,
      ariaLabel: tBrand("feishuApprovalToggle"),
      ariaDescribedBy: statusTextId,
      stopPropagation: true,
      onToggle: () => {
        if (allFeishuControlsBlocked()) return;
        saveFeishuConfig({ enabled: !cfg.enabled }, { resetDraft: false });
      },
    });
    return markBodyFocusTarget(control.element, "remote-approval-feishu-toggle");
  }

  function feishuTestHint() {
    const s = feishuView.status || {};
    return (
      feishuSetupStatusMessage(feishuSetupProgress().setupReason) ||
      feishuBlockingReasonMessage() ||
      (s.status === "failed" ? feishuRuntimeErrorMessage() : "") ||
      t("feishuApprovalTestAfterEnable")
    );
  }

  function buildFeishuTestFooter({ ready }) {
    const s = feishuView.status || {};
    const runtimeReady = s.configured === true;
    return buildChannelTestFooter({
      available: ready && runtimeReady,
      pending:
        feishuView.testPending || feishuLookupPending() || feishuView.configPersistencePending,
      hint: feishuTestHint(),
      labelKey: "feishuApprovalSendTest",
      pendingLabelKey: "feishuApprovalTesting",
      onClick: sendFeishuTest,
    });
  }

  function sendFeishuTest() {
    if (feishuView.testPending) return;
    feishuView.testPending = true;
    requestBodyRender();
    callCommand("feishuApproval.test").then((result) => {
      feishuView.testPending = false;
      if (result && result.status === "ok") {
        ops.showToast(tBrand("feishuApprovalTestSent"));
      } else {
        const code = result && result.code;
        const codeKey = FEISHU_TEST_ERROR_KEYS[code] || "";
        let text = codeKey
          ? tBrand(codeKey)
          : (result && result.message) || tBrand("feishuApprovalTestFailed");
        // Surface the SDK error for send failures — it usually names the
        // culprit directly (e.g. invalid receive_id for a bad approver id).
        if (code === "card-send-failed" && result.message) text += ` (${result.message})`;
        ops.showToast(text, { error: true });
      }
      feishuView.status = null;
      refreshFeishuStatus({ forceRender: true });
    });
  }

  function buildFeishuTimeoutRow() {
    const cfg = currentFeishuConfig();
    const row = document.createElement("div");
    row.className = "row feishu-approval-timeout-row";

    const text = document.createElement("div");
    text.className = "row-text";
    const label = document.createElement("span");
    label.className = "row-label";
    label.textContent = t("feishuApprovalConnectionTimeout");
    const desc = document.createElement("span");
    desc.className = "row-desc";
    desc.textContent = tBrand("feishuApprovalConnectionTimeoutDesc");
    text.appendChild(label);
    text.appendChild(desc);
    row.appendChild(text);

    const ctrl = document.createElement("div");
    ctrl.className = "row-control";
    const picker = helpers.buildSettingsSelect({
      value: String(cfg.connectionTimeoutSeconds),
      options: [5, 10, 15, 30, 60].map((value) => ({
        value: String(value),
        label: t("feishuApprovalConnectionTimeoutOption").replace("{seconds}", String(value)),
      })),
      ariaLabel: t("feishuApprovalConnectionTimeout"),
      className: "feishu-approval-timeout-select",
      focusKey: "feishu-approval-connection-timeout",
      disabled: allFeishuControlsBlocked(),
      onChange(value) {
        if (allFeishuControlsBlocked()) return false;
        const nextTimeout = Number(value);
        if (![5, 10, 15, 30, 60].includes(nextTimeout)) return false;
        if (nextTimeout === cfg.connectionTimeoutSeconds) return true;
        return saveFeishuConfig(
          { connectionTimeoutSeconds: nextTimeout },
          { resetDraft: false, preserveMountedControl: true }
        );
      },
    });
    mountedFeishuTimeoutControl = { row, picker };
    ctrl.appendChild(picker.element);
    row.appendChild(ctrl);
    return row;
  }

  // ── Save / shared ──

  function cancelFeishuApproverLookup({ bestEffort = false } = {}) {
    if (!feishuView.networkLookupPending) return Promise.resolve(false);
    if (bestEffort) {
      feishuView.lookupCancelPending = true;
      callCommand("feishuApproval.cancelApproverLookup");
      return Promise.resolve(true);
    }
    const lookupEpoch = feishuView.lookupEpoch;
    feishuView.lookupCancelPending = true;
    requestBodyRender();
    return callCommand("feishuApproval.cancelApproverLookup")
      .then((result) => {
        const ok = !!(result && result.status === "ok");
        if (lookupEpoch !== feishuView.lookupEpoch) return ok;
        if (!ok) {
          feishuView.lookupCancelPending = false;
          ops.showToast(t("feishuApprovalLookupCancelFailed"), { error: true });
          requestBodyRender();
        }
        return ok;
      })
      .catch(() => {
        if (lookupEpoch !== feishuView.lookupEpoch) return false;
        feishuView.lookupCancelPending = false;
        ops.showToast(t("feishuApprovalLookupCancelFailed"), { error: true });
        requestBodyRender();
        return false;
      });
  }

  function leaveFeishuLookupUi() {
    if (feishuView.networkLookupPending) {
      cancelFeishuApproverLookup({ bestEffort: true });
    }
    resetFeishuFormDraft();
    clearFeishuSecretEditingState();
  }

  function refreshAuthoritativeFeishuSnapshot() {
    if (!window.settingsAPI || typeof window.settingsAPI.getSnapshot !== "function") {
      return Promise.resolve(false);
    }
    let pending;
    try {
      pending = window.settingsAPI.getSnapshot();
    } catch {
      return Promise.resolve(false);
    }
    return Promise.resolve(pending)
      .then((snapshot) => {
        if (
          !snapshot ||
          typeof snapshot !== "object" ||
          !snapshot.feishuApproval ||
          typeof snapshot.feishuApproval !== "object"
        )
          return false;
        state.snapshot = snapshot;
        return true;
      })
      .catch(() => false);
  }

  function confirmFeishuCredentialReplacement(payload, options) {
    return helpers
      .showSettingsConfirmModal({
        title: t("feishuApprovalCredentialsReplaceConfirmTitle"),
        detail: t("feishuApprovalCredentialsReplaceConfirmDetail"),
        actions: [
          {
            id: "cancel",
            label: t("telegramApprovalCancel"),
            tone: "neutral",
            defaultFocus: true,
          },
          {
            id: "confirm",
            label: t("feishuApprovalCredentialsReplaceConfirmAction"),
            tone: "danger",
          },
        ],
      })
      .then((actionId) => {
        if (actionId !== "confirm") {
          feishuView.configPersistencePending = false;
          feishuView.configPersistenceKind = null;
          requestBodyRender();
          return false;
        }
        feishuView.configPersistencePending = false;
        feishuView.configPersistenceKind = null;
        const confirmedPayload = { ...payload, confirmReplace: true };
        return saveFeishuCommand("feishuApproval.setSecrets", confirmedPayload, {
          ...options,
          credentialPayload: confirmedPayload,
        });
      })
      .catch(() => {
        feishuView.configPersistencePending = false;
        feishuView.configPersistenceKind = null;
        requestBodyRender();
        return false;
      });
  }

  function persistFeishuChange(request, options = {}) {
    if (feishuView.configPersistencePending || feishuView.testPending) {
      return Promise.resolve(false);
    }
    const preserveMountedControl = options.preserveMountedControl === true;
    feishuView.configPersistencePending = true;
    feishuView.configPersistenceKind = options.kind || "ordinary";
    if (!preserveMountedControl) requestBodyRender();
    let pending;
    try {
      pending = request();
    } catch {
      pending = Promise.resolve({ status: "error" });
    }
    return Promise.resolve(pending)
      .then((result) => {
        if (!result || result.status !== "ok") {
          if (
            options.kind === "credentials" &&
            options.credentialPayload &&
            options.credentialPayload.confirmReplace !== true &&
            result &&
            result.code === "credentials-replace-confirmation-required"
          ) {
            return confirmFeishuCredentialReplacement(options.credentialPayload, options);
          }
          feishuView.configPersistencePending = false;
          feishuView.configPersistenceKind = null;
          ops.showToast(tBrand(options.failureKey || "feishuApprovalPersistenceFailed"), {
            error: true,
          });
          if (!preserveMountedControl) requestBodyRender();
          return false;
        }
        return refreshAuthoritativeFeishuSnapshot().then((refreshed) => {
          feishuView.configPersistencePending = false;
          feishuView.configPersistenceKind = null;
          if (!refreshed) {
            ops.showToast(tBrand(options.failureKey || "feishuApprovalPersistenceFailed"), {
              error: true,
            });
            if (!preserveMountedControl) requestBodyRender();
            return false;
          }
          if (options.successKey !== false) {
            ops.showToast(tBrand(options.successKey || "feishuApprovalConfigSaved"));
          }
          if (
            options.resetDraft === true ||
            (options.resetDraft !== false && options.kind === "ordinary")
          ) {
            resetFeishuFormDraft();
          }
          if (typeof options.onSuccess === "function") options.onSuccess(result);
          if (!preserveMountedControl) feishuView.status = null;
          refreshFeishuStatus({ forceRender: !preserveMountedControl });
          return true;
        });
      })
      .catch(() => {
        feishuView.configPersistencePending = false;
        feishuView.configPersistenceKind = null;
        ops.showToast(tBrand(options.failureKey || "feishuApprovalPersistenceFailed"), {
          error: true,
        });
        if (!preserveMountedControl) requestBodyRender();
        return false;
      });
  }

  function saveFeishuConfig(next, options = {}) {
    if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") {
      ops.showToast(t("feishuApprovalPersistenceFailed"), { error: true });
      return Promise.resolve(false);
    }
    return persistFeishuChange(() => callCommand("feishuApproval.updateConfig", next), {
      ...options,
      kind: options.kind || "ordinary",
    });
  }

  function saveFeishuCommand(name, payload, options = {}) {
    if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") {
      ops.showToast(t("feishuApprovalPersistenceFailed"), { error: true });
      return Promise.resolve(false);
    }
    return persistFeishuChange(() => callCommand(name, payload), options);
  }

  function configsMatchExceptTimeout(previous, next) {
    const left = previous && typeof previous === "object" ? previous : {};
    const right = next && typeof next === "object" ? next : {};
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    keys.delete("connectionTimeoutSeconds");
    for (const key of keys) {
      if (JSON.stringify(left[key]) !== JSON.stringify(right[key])) return false;
    }
    return true;
  }

  function patchTimeoutInPlace(previous, next) {
    if (
      configsMatchExceptTimeout(previous, next) &&
      mountedFeishuTimeoutControl &&
      document.body.contains(mountedFeishuTimeoutControl.row)
    ) {
      mountedFeishuTimeoutControl.picker.setValue(
        String(currentFeishuConfig().connectionTimeoutSeconds)
      );
      return true;
    }
    return false;
  }

  function init(core, sharedApi) {
    state = core.state;
    helpers = core.helpers;
    ops = core.ops;
    shared = sharedApi;
  }

  root.ClawdSettingsChannelFeishu = {
    init,
    buildFeishuChannelCard,
    refreshFeishuStatus,
    refreshFeishuSecretInfo,
    leave: leaveFeishuLookupUi,
    patchTimeoutInPlace,
  };
})(globalThis);
