"use strict";

(function initSettingsUiCore(root) {
  const sizeApi = root.ClawdSettingsSizeSlider || {};
  const {
    SIZE_UI_MIN,
    SIZE_UI_MAX,
    SIZE_TICK_VALUES,
    SIZE_SLIDER_THUMB_DIAMETER,
    prefsSizeToUi,
    clampSizeUi,
    sizeUiToPct,
    getSizeSliderAnchorPx,
    createSizeSliderController,
  } = sizeApi;
  if (!createSizeSliderController) {
    throw new Error("settings-size-slider.js failed to load before settings-ui-core.js");
  }

  const i18nApi = root.ClawdSettingsI18n || {};
  const STRINGS = i18nApi.STRINGS;
  const CONTRIBUTORS = i18nApi.CONTRIBUTORS;
  const MAINTAINERS = i18nApi.MAINTAINERS;
  if (!STRINGS || !CONTRIBUTORS || !MAINTAINERS) {
    throw new Error("settings-i18n.js failed to load before settings-ui-core.js");
  }

  const animMergeApi = root.ClawdSettingsAnimOverridesMerge || {};
  const mergePosterCacheIntoAnimationData =
    animMergeApi.mergePosterCacheIntoAnimationData || ((data) => data);
  const applyAnimationPosterPayloadToRuntime =
    animMergeApi.applyAnimationPosterPayload ||
    (() => ({ valid: false, stored: false, applied: false }));
  const selectPickerApi = root.ClawdLanguagePicker || {};

  const shortcutApi = root.ClawdShortcutActions || {};
  const SHORTCUT_ACTIONS = shortcutApi.SHORTCUT_ACTIONS || {};
  const SHORTCUT_ACTION_IDS = shortcutApi.SHORTCUT_ACTION_IDS || Object.keys(SHORTCUT_ACTIONS);
  const buildAcceleratorFromEvent =
    shortcutApi.buildAcceleratorFromEvent ||
    (() => ({ action: "reject", reason: "That key combination is not supported." }));
  const formatAcceleratorLabel =
    shortcutApi.formatAcceleratorLabel || ((value) => value || "— unassigned —");
  const formatAcceleratorPartial = shortcutApi.formatAcceleratorPartial || (() => "");
  const formatShortcutButtonAriaLabel =
    shortcutApi.formatShortcutButtonAriaLabel ||
    ((buttonLabel, actionLabel) => {
      const buttonText = typeof buttonLabel === "string" ? buttonLabel.trim() : "";
      const actionText = typeof actionLabel === "string" ? actionLabel.trim() : "";
      if (!buttonText) return actionText;
      if (!actionText) return buttonText;
      return `${buttonText}: ${actionText}`;
    });
  const acceleratorsConflict =
    shortcutApi.acceleratorsConflict || ((left, right) => left === right);

  // startsWith("Mac") not /\bMac\b/ — "MacIntel" has \w after "c", fails \b (regression #135).
  const IS_MAC = (navigator.platform || "").startsWith("Mac");
  const IS_WIN = (navigator.platform || "").startsWith("Win");
  // Renderers have no `process`, so platform-gated shortcut rows resolve their
  // support from the same navigator probe. Anything we cannot positively
  // identify as darwin/win32 is treated as unsupported, which is the safe
  // direction for a gate that must stay closed on Linux.
  const SHORTCUT_PLATFORM = IS_MAC ? "darwin" : IS_WIN ? "win32" : "linux";
  const isShortcutActionSupported = shortcutApi.isShortcutActionSupported || (() => true);
  const SUPPORTED_SHORTCUT_ACTION_IDS = SHORTCUT_ACTION_IDS.filter((actionId) =>
    isShortcutActionSupported(actionId, SHORTCUT_PLATFORM)
  );
  const COLLAPSED_GROUPS_STORAGE_KEY = "clawd.settings.collapsedGroups.v1";
  const NAVIGATION_STORAGE_KEY = "clawd.settings.navigation.v1";
  const MAX_PERSISTED_SCROLL_TOP = 10_000_000;
  // Runtime-only geometry belongs in the snapshot for consistency, but has no
  // mounted Settings control. Re-rendering for it would destroy focused inputs
  // and reset the active tab's scroll position after every window move/resize.
  const RENDERER_INERT_SETTINGS_KEYS = new Set(["settingsWindowBounds", "dashboardWindowBounds"]);

  const state = {
    snapshot: null,
    activeTab: "general",
    transientUiState: {
      generalSwitches: new Map(),
      agentSwitches: new Map(),
      animMapSwitches: new Map(),
      size: {
        draftUi: null,
        dragging: false,
        pending: false,
        seq: 0,
      },
    },
    mountedControls: {
      generalSwitches: new Map(),
      bubblePolicyControls: new Map(),
      sessionCleanupControls: new Map(),
      agentSwitches: new Map(),
      agentStatusLines: new Map(),
      agentPermissionModes: new Map(),
      agentIntegrationActions: new Map(),
      animMapSwitches: new Map(),
      animMapReset: null,
      animOverrideTimingSliders: new Map(),
      idleVisualPicker: null,
      size: null,
      soundVolume: null,
      textScale: null,
      roamMovementStyle: null,
      idleBehavior: null,
      idleActivityFrequency: null,
      bubblePlacement: null,
      quotaAlertThresholds: null,
      roamArea: null,
      settingsSelects: new Set(),
      segmentedRadios: new Set(),
      formFields: new Set(),
      sliders: new Set(),
      disposableScopes: new Map(),
      quotaRingDisplayMode: null,
      permissionAutomationMode: null,
      aboutAutoUpdate: null,
      aboutUpdateStatus: null,
    },
    shortcutRecordingActionId: null,
    shortcutRecordingError: "",
    shortcutRecordingPartial: [],
    nextTransientUiSeq: 1,
  };

  // Native `disabled` cannot distinguish a business rule from a temporary
  // pending lock. Keep those axes separate so async actions can recover
  // without accidentally enabling a button that should remain unavailable.
  const runtime = {
    agentMetadata: null,
    agentInstallationHints: null,
    agentInstallationHintsPending: false,
    agentInstallationHintsFetched: false,
    agentInstallationHintsPromise: null,
    agentInstallSkipped: {},
    themeList: null,
    themeListPromise: null,
    themeListError: false,
    officialThemeList: null,
    officialThemePromise: null,
    officialThemeListFetched: false,
    officialThemeCatalogStatus: null,
    officialThemeCatalogVersion: null,
    officialThemeCatalogRetrying: false,
    officialThemeOperation: null,
    officialThemePendingThemeId: null,
    // Bumped every time an operation end is observed, and mirrored onto a list
    // read that actually replaced the official list. When the two differ, the
    // cached per-card progress snapshots predate the observed end and must not
    // be trusted as "an install is still running".
    officialThemeEndCount: 0,
    officialThemeListEndCount: 0,
    // De-dupes the post-operation list refresh so the two back-to-back idle
    // events share one read and one completion render.
    officialThemeEndRefresh: null,
    codexPetsRefreshPending: false,
    codexPetZipImportPending: false,
    userThemeZipImportPending: false,
    codexPetRemovalPendingThemeId: null,
    animationOverridesData: null,
    animationOverridesError: false,
    petTintOptions: [],
    petAccessoryOptions: [],
    petMouthAccessoryOptions: [],
    animationOverridesFetchSeq: 0,
    animationPosterRenderPending: false,
    animationPosterRenderFlags: null,
    animationPreviewPosterCache: new Map(),
    pendingAnimationOverrideEdits: new Map(),
    nextAnimationOverrideEditSeq: 1,
    animOverridesSubtab: "map",
    settingsTabScrollPositions: new Map(),
    persistedSettingsTab: "general",
    // null = not chosen yet; the Agents tab resolves it from what is connected.
    agentsSubtab: null,
    agentsUnavailableQuery: "",
    notificationsSubtab: "desktop",
    permissionsSubtab: "local",
    expandedOverrideRowIds: new Set(),
    assetPicker: {
      state: null,
      pollTimer: null,
    },
    shortcutFailures: {},
    shortcutFailureToastShown: false,
    about: {
      infoCache: null,
      clickCount: 0,
      updateCheckSnapshot: { state: "idle" },
    },
  };

  const renderHooks = {
    sidebar: null,
    content: null,
    modal: null,
  };

  const tabs = {};
  const toastStack = document.getElementById("toastStack");
  const core = {
    state,
    runtime,
    renderHooks,
    tabs,
  };

  function readSizeUiFromSnapshot() {
    const value = state.snapshot && state.snapshot.size;
    if (typeof value === "string" && value.startsWith("P:")) {
      const parsed = parseFloat(value.slice(2));
      if (Number.isFinite(parsed) && parsed > 0) return clampSizeUi(prefsSizeToUi(parsed));
    }
    return clampSizeUi(prefsSizeToUi(10));
  }

  function readGeneralSwitchRaw(key) {
    return !!(state.snapshot && state.snapshot[key]);
  }

  function readGeneralSwitchVisual(key, invert = false) {
    const rawValue = readGeneralSwitchRaw(key);
    return invert ? !rawValue : rawValue;
  }

  function agentSwitchStateId(agentId, flag) {
    return `${agentId}:${flag}`;
  }

  function readAgentFlagValue(agentId, flag) {
    const entry = state.snapshot && state.snapshot.agents && state.snapshot.agents[agentId];
    return entry ? entry[flag] !== false : true;
  }

  function readAgentIntegrationInstalled(agentId) {
    const entry = state.snapshot && state.snapshot.agents && state.snapshot.agents[agentId];
    // Normalized v11 snapshots carry the explicit flag. The true fallback is
    // only for old/mocked snapshots that predate on-demand installation.
    return entry ? entry.integrationInstalled === true : true;
  }

  function readAgentPermissionMode(agentId) {
    const entry = state.snapshot && state.snapshot.agents && state.snapshot.agents[agentId];
    if (agentId === "codex" && entry && entry.permissionMode === "intercept") return "intercept";
    return "auto";
  }

  function readAgentCustomPermissionUrl(agentId) {
    const entry = state.snapshot && state.snapshot.agents && state.snapshot.agents[agentId];
    return entry && typeof entry.customPermissionUrl === "string" ? entry.customPermissionUrl : "";
  }

  function readAgentCustomDiscoveryPaths(agentId) {
    if (agentId === "custom") {
      const value = state.snapshot && state.snapshot.customToolDiscoveryPaths;
      return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
    }
    const entry = state.snapshot && state.snapshot.agents && state.snapshot.agents[agentId];
    const value = entry && entry.customDiscoveryPaths;
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
  }

  function readCustomToolDetectionResults() {
    const hints = runtime.agentInstallationHints;
    const value = hints && hints.customTools;
    return Array.isArray(value)
      ? value.filter((item) => item && typeof item.path === "string")
      : [];
  }

  function readCustomAgentDetectionResults() {
    const hints = runtime.agentInstallationHints;
    const value = hints && hints.customAgents;
    return Array.isArray(value)
      ? value.filter((item) => item && typeof item.agentId === "string")
      : [];
  }

  function readCustomApplications() {
    const value = state.snapshot && state.snapshot.customApplications;
    return Array.isArray(value) ? value.filter((item) => item && typeof item.id === "string") : [];
  }

  function getShortcutValue(actionId) {
    const shortcuts = state.snapshot && state.snapshot.shortcuts;
    if (!shortcuts || typeof shortcuts !== "object") return null;
    return shortcuts[actionId] ?? null;
  }

  function getLang() {
    return (state.snapshot && state.snapshot.lang) || "en";
  }

  function syncDocumentLang(lang) {
    const helper = root.ClawdDocumentLang;
    if (helper && typeof helper.syncDocumentLang === "function") {
      return helper.syncDocumentLang(lang, document);
    }
    const next = typeof lang === "string" && lang.trim() ? lang.trim() : "en";
    if (typeof document !== "undefined" && document && document.documentElement) {
      if (document.documentElement.lang !== next) document.documentElement.lang = next;
    }
    return next;
  }

  function readThemeOverrideMap(themeId) {
    const all = state.snapshot && state.snapshot.themeOverrides;
    const map = all && all[themeId];
    if (!map || typeof map !== "object") return null;
    const keys = [
      ...(map.states ? Object.keys(map.states) : []),
      ...(map.tiers && map.tiers.workingTiers ? Object.keys(map.tiers.workingTiers) : []),
      ...(map.tiers && map.tiers.jugglingTiers ? Object.keys(map.tiers.jugglingTiers) : []),
      ...(map.timings && map.timings.autoReturn ? Object.keys(map.timings.autoReturn) : []),
    ];
    return keys.length > 0 ? map : null;
  }

  function hasAnyThemeOverride(themeId) {
    const all = state.snapshot && state.snapshot.themeOverrides;
    const map = all && all[themeId];
    if (!map || typeof map !== "object") return false;
    const hitboxKeys = [];
    if (map.hitbox && typeof map.hitbox === "object") {
      for (const group of Object.values(map.hitbox)) {
        if (group && typeof group === "object") hitboxKeys.push(...Object.keys(group));
      }
    }
    const keys = [
      ...(map.states ? Object.keys(map.states) : []),
      ...(map.tiers && map.tiers.workingTiers ? Object.keys(map.tiers.workingTiers) : []),
      ...(map.tiers && map.tiers.jugglingTiers ? Object.keys(map.tiers.jugglingTiers) : []),
      ...(map.timings && map.timings.autoReturn ? Object.keys(map.timings.autoReturn) : []),
      ...(map.idleAnimations ? Object.keys(map.idleAnimations) : []),
      ...(map.reactions ? Object.keys(map.reactions) : []),
      ...hitboxKeys,
      ...(map.sounds ? Object.keys(map.sounds) : []),
    ];
    return keys.length > 0;
  }

  function t(key) {
    const dict = STRINGS[getLang()] || STRINGS.en || {};
    return dict[key] || (STRINGS.en && STRINGS.en[key]) || key;
  }

  function escapeHtml(s) {
    return String(s).replace(
      /[&<>"']/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
    );
  }

  function showToast(message, { error = false, ttl = 3500 } = {}) {
    const announcer = root.ClawdLiveAnnouncer;
    if (announcer && typeof announcer.announce === "function") {
      announcer.announce(message, { priority: error ? "assertive" : "polite" });
    }
    if (!toastStack) return;
    const node = document.createElement("div");
    node.className = "toast" + (error ? " error" : "");
    node.textContent = message;
    toastStack.appendChild(node);
    node.offsetHeight;
    node.classList.add("visible");
    setTimeout(() => {
      node.classList.remove("visible");
      setTimeout(() => node.remove(), 240);
    }, ttl);
  }

  const primitivesApi = root.ClawdSettingsUiPrimitives;
  const navigationApi = root.ClawdSettingsUiNavigation;
  const syncApi = root.ClawdSettingsUiSync;
  const modalsApi = root.ClawdSettingsUiModals;
  if (!primitivesApi || typeof primitivesApi.create !== "function") {
    throw new Error("settings-ui-primitives.js failed to load before settings-ui-core.js");
  }
  if (!navigationApi || typeof navigationApi.create !== "function") {
    throw new Error("settings-ui-navigation.js failed to load before settings-ui-core.js");
  }
  if (!syncApi || typeof syncApi.create !== "function") {
    throw new Error("settings-ui-sync.js failed to load before settings-ui-core.js");
  }
  if (!modalsApi || typeof modalsApi.create !== "function") {
    throw new Error("settings-ui-modals.js failed to load before settings-ui-core.js");
  }

  core.readers = {
    readSizeUiFromSnapshot,
    readGeneralSwitchRaw,
    readGeneralSwitchVisual,
    agentSwitchStateId,
    readAgentFlagValue,
    readAgentIntegrationInstalled,
    readAgentPermissionMode,
    readAgentCustomPermissionUrl,
    readAgentCustomDiscoveryPaths,
    readCustomToolDetectionResults,
    readCustomAgentDetectionResults,
    readCustomApplications,
    getShortcutValue,
    getLang,
    readThemeOverrideMap,
    hasAnyThemeOverride,
  };

  const primitives = primitivesApi.create({
    state,
    tabs,
    core,
    selectPickerApi,
    COLLAPSED_GROUPS_STORAGE_KEY,
    readGeneralSwitchRaw,
    readGeneralSwitchVisual,
    t,
    showToast,
  });

  const navigation = navigationApi.create({
    state,
    runtime,
    renderHooks,
    tabs,
    core,
    NAVIGATION_STORAGE_KEY,
    MAX_PERSISTED_SCROLL_TOP,
    t,
    showToast,
    hideSettingsTooltip: primitives.hideSettingsTooltip,
    disposeMountedDisposables: primitives.disposeMountedDisposables,
  });

  const modals = modalsApi.create({
    buildButton: primitives.buildButton,
    setButtonState: primitives.setButtonState,
  });

  const sync = syncApi.create({
    state,
    runtime,
    tabs,
    core,
    SHORTCUT_ACTIONS,
    buildAcceleratorFromEvent,
    IS_MAC,
    RENDERER_INERT_SETTINGS_KEYS,
    mergePosterCacheIntoAnimationData,
    applyAnimationPosterPayloadToRuntime,
    getShortcutValue,
    getLang,
    syncDocumentLang,
    t,
    showToast,
    disposeMountedDisposables: primitives.disposeMountedDisposables,
    focusSettingsTarget: navigation.focusSettingsTarget,
    requestRender: navigation.requestRender,
    restoreActiveTabScrollPosition: navigation.restoreActiveTabScrollPosition,
    dismissActiveDialogByKind: modals.dismissActiveDialogByKind,
  });

  core.helpers = {
    t,
    buildButton: primitives.buildButton,
    buildSettingRow: primitives.buildSettingRow,
    attachDescriptionDisclosure: primitives.attachDescriptionDisclosure,
    buildStatusLine: primitives.buildStatusLine,
    buildDetailGroup: primitives.buildDetailGroup,
    buildFormField: primitives.buildFormField,
    buildSlider: primitives.buildSlider,
    buildSliderRow: primitives.buildSliderRow,
    createSettingsDomId: primitives.createSettingsDomId,
    buildTextInput: primitives.buildTextInput,
    setTextInputState: primitives.setTextInputState,
    setButtonState: primitives.setButtonState,
    attachSettingsModalShell: modals.attachSettingsModalShell,
    showSettingsDialog: modals.showSettingsDialog,
    showSettingsConfirmModal: modals.showSettingsConfirmModal,
    escapeHtml,
    buildSwitch: primitives.buildSwitch,
    attachOptimisticSwitch: primitives.attachOptimisticSwitch,
    buildSwitchRow: primitives.buildSwitchRow,
    buildSection: primitives.buildSection,
    buildSettingsSelect: primitives.buildSettingsSelect,
    buildSegmentedRadio: primitives.buildSegmentedRadio,
    buildTabs: primitives.buildTabs,
    createSubpageHost: navigation.createSubpageHost,
    buildCollapsibleGroup: primitives.buildCollapsibleGroup,
    attachSettingsDisclosure: primitives.attachSettingsDisclosure,
    registerMountedDisposable: primitives.registerMountedDisposable,
    disposeMountedDisposable: primitives.disposeMountedDisposable,
    createDisclosureChevron: primitives.createDisclosureChevron,
    attachActivation: primitives.attachActivation,
    buildShortcutButton: primitives.buildShortcutButton,
    buildNumberInputRow: primitives.buildNumberInputRow,
    openExternalSafe: navigation.openExternalSafe,
    syncDocumentLang,
    SIZE_UI_MIN,
    SIZE_UI_MAX,
    SIZE_TICK_VALUES,
    SIZE_SLIDER_THUMB_DIAMETER,
    sizeUiToPct,
    getSizeSliderAnchorPx,
    createSizeSliderController,
  };

  core.i18n = {
    STRINGS,
    MAINTAINERS,
    CONTRIBUTORS,
    IS_MAC,
    IS_WIN,
    SHORTCUT_ACTIONS,
    SHORTCUT_ACTION_IDS,
    SUPPORTED_SHORTCUT_ACTION_IDS,
    SHORTCUT_PLATFORM,
    buildAcceleratorFromEvent,
    formatAcceleratorLabel,
    formatAcceleratorPartial,
    formatShortcutButtonAriaLabel,
    acceleratorsConflict,
  };

  core.ops = {
    installRenderHooks: navigation.installRenderHooks,
    focusSettingsTarget: navigation.focusSettingsTarget,
    requestRender: navigation.requestRender,
    selectTab: navigation.selectTab,
    persistNavigationState: navigation.persistNavigationState,
    restoreNavigationState: navigation.restoreNavigationState,
    applyBootstrap: sync.applyBootstrap,
    applyAgentMetadata: sync.applyAgentMetadata,
    applyChanges: sync.applyChanges,
    clearMountedControls: navigation.clearMountedControls,
    syncMountedSizeControl: navigation.syncMountedSizeControl,
    showToast,
    enterShortcutRecording: sync.enterShortcutRecording,
    finishShortcutRecording: sync.finishShortcutRecording,
    handleShortcutRecordKey: sync.handleShortcutRecordKey,
    applyShortcutFailures: sync.applyShortcutFailures,
    applyOfficialThemeProgress: sync.applyOfficialThemeProgress,
    officialProgressSnapshotsTrusted: sync.officialProgressSnapshotsTrusted,
    refreshThemesAfterOfficialOperation: sync.refreshThemesAfterOfficialOperation,
    fetchAgentInstallationHints: sync.fetchAgentInstallationHints,
    fetchThemes: sync.fetchThemes,
    fetchOfficialThemes: sync.fetchOfficialThemes,
    fetchAnimationOverridesData: sync.fetchAnimationOverridesData,
    applyAnimationPreviewPoster: sync.applyAnimationPreviewPoster,
    stopAssetPickerPolling: sync.stopAssetPickerPolling,
    closeAssetPicker: sync.closeAssetPicker,
    normalizeAssetPickerSelection: sync.normalizeAssetPickerSelection,
    translateShortcutError: sync.translateShortcutError,
  };

  root.ClawdSettingsCore = core;
})(globalThis);
