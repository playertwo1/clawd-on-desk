"use strict";

const core = globalThis.ClawdSettingsCore;

// Icons resolve via settings-icons.js at render time (keyed by tab id),
// not as emoji/unicode glyphs \u2014 those rendered inconsistently across
// system fonts and didn't dark-mode well.
const SIDEBAR_TABS = [
  { id: "general", labelKey: "sidebarGeneral", titleKey: "generalTitle", subtitleKey: "generalSubtitle", available: true },
  { id: "pet", labelKey: "sidebarPet", titleKey: "petTitle", subtitleKey: "petSubtitle", available: true },
  { id: "notifications", labelKey: "sidebarNotifications", titleKey: "notificationsTitle", subtitleKey: "notificationsSubtitle", available: true },
  { id: "sessions", labelKey: "sidebarSessions", titleKey: "sessionsTitle", subtitleKey: "sessionsSubtitle", available: true },
  { id: "permissions", labelKey: "sidebarPermissions", titleKey: "permissionsTitle", subtitleKey: "permissionsSubtitle", available: true },
  { id: "agents", labelKey: "sidebarAgents", titleKey: "agentsTitle", subtitleKey: "agentsSubtitle", available: true, groupStart: true },
  { id: "remote-ssh", labelKey: "sidebarRemoteSsh", titleKey: "remoteSshTitle", subtitleKey: "remoteSshSubtitle", available: true },
  { id: "discord-presence", labelKey: "sidebarDiscordPresence", titleKey: "discordPresenceTitle", subtitleKey: "discordPresenceSubtitle", available: true },
  { id: "theme", labelKey: "sidebarTheme", titleKey: "themeTitle", subtitleKey: "themeSubtitle", available: true, groupStart: true },
  { id: "animOverrides", labelKey: "sidebarAnimOverrides", titleKey: "animOverridesTitle", subtitleKey: "animOverridesSubtitle", available: true },
  { id: "shortcuts", labelKey: "sidebarShortcuts", titleKey: "shortcutsTitle", subtitleKey: "shortcutsSubtitle", available: true },
  { id: "recap", labelKey: "sidebarRecap", titleKey: "recapTitle", subtitleKey: "recapSubtitle", available: true, groupStart: true },
  { id: "about", labelKey: "sidebarAbout", titleKey: "aboutTitle", subtitleKey: "aboutSubtitle", available: true },
];

const BOOTSTRAP_ERROR_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<circle cx="12" cy="12" r="9"/>' +
  '<path d="M12 8v5"/>' +
  '<path d="M12 16.25h.01"/>' +
  "</svg>";

function translateWithFallback(key, fallback) {
  if (core && core.helpers && typeof core.helpers.t === "function") {
    const translated = core.helpers.t(key);
    if (typeof translated === "string" && translated && translated !== key) {
      return translated;
    }
  }
  return fallback;
}

function escapeHtmlSafe(value) {
  if (core && core.helpers && typeof core.helpers.escapeHtml === "function") {
    return core.helpers.escapeHtml(value);
  }
  return String(value).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

function isSelectableSidebarTab(tabId) {
  if (typeof tabId !== "string" || !tabId) return false;
  const entry = SIDEBAR_TABS.find((item) => item.id === tabId);
  return !!(entry && entry.available && core && core.tabs && core.tabs[tabId]);
}

function getTabIcon(tabId) {
  const icons = globalThis.ClawdSettingsIcons;
  if (icons && typeof icons.getIcon === "function") return icons.getIcon(tabId);
  return "";
}

let sidebarTabs = null;
let bootstrapState = "idle";
let bootstrapInFlight = null;
let pendingRequestedTab = null;

function handleSidebarTabChange(value) {
  if (!isSelectableSidebarTab(value)) return;
  if (bootstrapState === "loading" || bootstrapState === "error") {
    core.state.activeTab = value;
    pendingRequestedTab = value;
    if (bootstrapState === "error") renderBootstrapError();
    return;
  }
  core.ops.selectTab(value);
}

function renderSidebar() {
  document.title = translateWithFallback("settingsWindowTitle", "Clawd Settings");
  const sidebar = document.getElementById("sidebar");
  if (!sidebar) return;
  sidebar.removeAttribute("aria-busy");
  const panels = sidebarTabs?.panels;
  if (sidebarTabs) sidebarTabs.dispose();
  sidebar.innerHTML = "";
  if (
    globalThis.ClawdSettingsDoctorModal
    && typeof globalThis.ClawdSettingsDoctorModal.renderSidebarIndicator === "function"
  ) {
    globalThis.ClawdSettingsDoctorModal.renderSidebarIndicator(sidebar, core);
  }
  sidebarTabs = core.helpers.buildTabs({
    id: "settings-navigation",
    ariaLabel: translateWithFallback("settingsWindowTitle", "Clawd Settings"),
    orientation: "vertical",
    className: "settings-sidebar-tabs",
    buttonClassName: "sidebar-item",
    value: core.state.activeTab,
    panels,
    options: SIDEBAR_TABS.map((tab) => ({ ...tab, value: tab.id, disabled: !tab.available })),
    onChange: handleSidebarTabChange,
    renderLabel(item, tab) {
      item.classList.toggle("sidebar-item-group-start", tab.groupStart === true);
      // Icons come from the bundled settings-icons.js, never user input.
      item.innerHTML =
        `<span class="sidebar-item-icon" aria-hidden="true">${getTabIcon(tab.id)}</span>` +
        `<span class="sidebar-item-label">${escapeHtmlSafe(core.helpers.t(tab.labelKey))}</span>` +
        (tab.available ? "" : `<span class="sidebar-item-soon">${escapeHtmlSafe(core.helpers.t("sidebarSoon"))}</span>`);
    },
  });
  sidebar.appendChild(sidebarTabs.element);
}

function renderBootstrapLoading() {
  const sidebar = document.getElementById("sidebar");
  const content = document.getElementById("content");
  const loadingLabel = translateWithFallback("settingsBootstrapLoading", "Loading settings…");
  if (sidebar) {
    if (sidebarTabs) {
      sidebarTabs.dispose();
      sidebarTabs = null;
    }
    sidebar.setAttribute("aria-busy", "true");
    sidebar.innerHTML =
      '<div class="settings-bootstrap-skeleton-sidebar" aria-hidden="true">' +
      '<div class="settings-bootstrap-skeleton-pill"></div>' +
      '<div class="settings-bootstrap-skeleton-nav-item"></div>' +
      '<div class="settings-bootstrap-skeleton-nav-item"></div>' +
      '<div class="settings-bootstrap-skeleton-nav-item"></div>' +
      '<div class="settings-bootstrap-skeleton-nav-item"></div>' +
      '<div class="settings-bootstrap-skeleton-nav-item"></div>' +
      '<div class="settings-bootstrap-skeleton-divider"></div>' +
      '<div class="settings-bootstrap-skeleton-nav-item"></div>' +
      '<div class="settings-bootstrap-skeleton-nav-item"></div>' +
      '<div class="settings-bootstrap-skeleton-nav-item"></div>' +
      "</div>";
  }
  if (content) {
    content.setAttribute("aria-busy", "true");
    content.innerHTML =
      `<div class="settings-bootstrap-skeleton-content" role="status" aria-live="polite" aria-label="${escapeHtmlSafe(loadingLabel)}">` +
      '<div class="settings-bootstrap-skeleton-heading"></div>' +
      '<div class="settings-bootstrap-skeleton-subtitle"></div>' +
      '<div class="settings-bootstrap-skeleton-card">' +
      '<div class="settings-bootstrap-skeleton-row"></div>' +
      '<div class="settings-bootstrap-skeleton-row short"></div>' +
      "</div>" +
      '<div class="settings-bootstrap-skeleton-card">' +
      '<div class="settings-bootstrap-skeleton-row"></div>' +
      '<div class="settings-bootstrap-skeleton-row medium"></div>' +
      '<div class="settings-bootstrap-skeleton-row short"></div>' +
      "</div>" +
      "</div>";
  }
}

function renderBootstrapError() {
  renderSidebar();
  const content = document.getElementById("content");
  if (!content) return;
  core.ops.clearMountedControls();
  content.removeAttribute("aria-busy");
  content.innerHTML = "";

  const activeEntry = SIDEBAR_TABS.find((item) => item.id === core.state.activeTab) || SIDEBAR_TABS[0];
  const pageTitle = activeEntry
    ? translateWithFallback(activeEntry.titleKey, translateWithFallback(activeEntry.labelKey, "Clawd Settings"))
    : translateWithFallback("settingsWindowTitle", "Clawd Settings");
  const pageSubtitle = activeEntry && activeEntry.subtitleKey
    ? translateWithFallback(activeEntry.subtitleKey, "")
    : "";

  const page = document.createElement("div");
  page.className = "bootstrap-error-page";

  const heading = document.createElement("h1");
  heading.textContent = pageTitle;
  page.appendChild(heading);

  if (pageSubtitle) {
    const subtitle = document.createElement("p");
    subtitle.className = "subtitle";
    subtitle.textContent = pageSubtitle;
    page.appendChild(subtitle);
  }

  const shell = document.createElement("div");
  shell.className = "bootstrap-error-shell";

  const card = document.createElement("div");
  card.className = "bootstrap-error-card";
  card.setAttribute("role", "alert");

  const icon = document.createElement("div");
  icon.className = "bootstrap-error-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML = BOOTSTRAP_ERROR_ICON_SVG;
  card.appendChild(icon);

  const title = document.createElement("h2");
  title.className = "bootstrap-error-title";
  title.textContent = translateWithFallback("settingsBootstrapErrorTitle", "Unable to load settings");
  card.appendChild(title);

  const body = document.createElement("p");
  body.className = "bootstrap-error-body";
  body.textContent = translateWithFallback(
    "settingsBootstrapErrorBody",
    "Clawd could not load your settings snapshot. Check that Clawd is running and retry without closing this window."
  );
  card.appendChild(body);

  const retryButton = document.createElement("button");
  retryButton.type = "button";
  retryButton.className = "bootstrap-retry-btn";
  retryButton.textContent = translateWithFallback("settingsBootstrapRetry", "Retry");
  retryButton.addEventListener("click", () => {
    bootstrapSettings({ fromRetry: true, retryButton });
  });
  card.appendChild(retryButton);

  shell.appendChild(card);
  page.appendChild(shell);
  content.appendChild(page);
}

function renderPlaceholder(parent) {
  const div = document.createElement("div");
  div.className = "placeholder";
  div.innerHTML =
    `<div class="placeholder-icon">${getTabIcon("placeholder")}</div>` +
    `<div class="placeholder-title">${escapeHtmlSafe(core.helpers.t("placeholderTitle"))}</div>` +
    `<div class="placeholder-desc">${escapeHtmlSafe(core.helpers.t("placeholderDesc"))}</div>`;
  parent.appendChild(div);
}

function renderContent() {
  if (bootstrapState === "loading" || bootstrapState === "error") return;
  const content = document.getElementById("content");
  if (!content) return;
  core.ops.clearMountedControls();
  content.removeAttribute("aria-busy");
  content.innerHTML = "";
  if (!sidebarTabs) renderSidebar();
  sidebarTabs.setValue(core.state.activeTab);
  for (const panel of sidebarTabs.panels.values()) {
    panel.innerHTML = "";
    content.appendChild(panel);
  }
  const panel = sidebarTabs.panels.get(core.state.activeTab);
  const tab = core.tabs[core.state.activeTab];
  if (tab && typeof tab.render === "function") {
    tab.render(panel, core);
  } else {
    renderPlaceholder(panel);
  }
}

core.ops.installRenderHooks({
  sidebar: renderSidebar,
  content: renderContent,
});

globalThis.ClawdSettingsTabGeneral.init(core);
globalThis.ClawdSettingsTabPet.init(core);
globalThis.ClawdSettingsTabNotifications.init(core);
globalThis.ClawdSettingsTabSessions.init(core);
globalThis.ClawdSettingsTabPermissions.init(core);
globalThis.ClawdSettingsTabAgents.init(core);
globalThis.ClawdSettingsTabTheme.init(core);
// Not a top-level tab anymore — it provides the "on / off" subtab that
// ClawdSettingsTabAnimOverrides renders. init() just wires up the core refs.
globalThis.ClawdSettingsTabAnimMap.init(core);
globalThis.ClawdSettingsTabAnimOverrides.init(core);
globalThis.ClawdSettingsTabShortcuts.init(core);
if (globalThis.ClawdSettingsTabTelegramApproval) globalThis.ClawdSettingsTabTelegramApproval.init(core);
if (globalThis.ClawdSettingsTabDiscordPresence) globalThis.ClawdSettingsTabDiscordPresence.init(core);
if (globalThis.ClawdSettingsTabRecap) globalThis.ClawdSettingsTabRecap.init(core);
globalThis.ClawdSettingsTabAbout.init(core);
if (globalThis.ClawdSettingsTabRemoteSsh) globalThis.ClawdSettingsTabRemoteSsh.init(core);
if (globalThis.ClawdSettingsTabMobile) globalThis.ClawdSettingsTabMobile.init(core);

core.ops.restoreNavigationState();
if (window.settingsAPI && typeof window.settingsAPI.getSnapshot === "function") {
  bootstrapState = "loading";
}
function selectRequestedTab(tab) {
  if (!isSelectableSidebarTab(tab)) return false;
  if (bootstrapState === "loading" || bootstrapState === "error") {
    pendingRequestedTab = tab;
    core.state.activeTab = tab;
    if (bootstrapState === "error") renderBootstrapError();
    return true;
  }
  pendingRequestedTab = null;
  return core.ops.selectTab(tab, { persist: false });
}
if (window.settingsAPI && typeof window.settingsAPI.onRequestedTab === "function") {
  window.settingsAPI.onRequestedTab(selectRequestedTab);
}
if (window.settingsAPI && typeof window.settingsAPI.consumeRequestedTab === "function") {
  selectRequestedTab(window.settingsAPI.consumeRequestedTab());
}
if (typeof window.addEventListener === "function") {
  window.addEventListener("beforeunload", () => {
    core.ops.persistNavigationState();
    if (sidebarTabs) sidebarTabs.dispose();
  });
}

if (window.settingsAPI && typeof window.settingsAPI.onChanged === "function") {
  window.settingsAPI.onChanged((payload) => core.ops.applyChanges(payload));
}

if (window.settingsAPI && typeof window.settingsAPI.onQuotaRingProvidersChanged === "function") {
  window.settingsAPI.onQuotaRingProvidersChanged((providers) => {
    const tab = core.tabs.sessions;
    if (tab && typeof tab.applyQuotaRingProviders === "function") tab.applyQuotaRingProviders(providers);
  });
}

if (window.settingsAPI && typeof window.settingsAPI.onDeepseekBalanceStatusChanged === "function") {
  window.settingsAPI.onDeepseekBalanceStatusChanged((status) => {
    const tab = core.tabs.agents;
    if (tab && typeof tab.applyDeepseekBalanceStatus === "function") tab.applyDeepseekBalanceStatus(status);
  });
}

if (window.settingsAPI && typeof window.settingsAPI.onAgentActivity === "function") {
  window.settingsAPI.onAgentActivity((payload) => {
    const tab = core.tabs.agents;
    if (tab && typeof tab.applyAgentActivity === "function") tab.applyAgentActivity(payload);
  });
}

if (window.settingsAPI && typeof window.settingsAPI.onRecapChanged === "function") {
  window.settingsAPI.onRecapChanged(() => {
    const tab = core.tabs.recap;
    if (tab && typeof tab.applyDataChanged === "function") tab.applyDataChanged();
  });
}

if (window.settingsAPI && typeof window.settingsAPI.onAnimationPreviewPosterReady === "function") {
  window.settingsAPI.onAnimationPreviewPosterReady((payload) => core.ops.applyAnimationPreviewPoster(payload));
}

if (window.settingsAPI && typeof window.settingsAPI.onShortcutRecordKey === "function") {
  window.settingsAPI.onShortcutRecordKey((payload) => core.ops.handleShortcutRecordKey(payload));
}

if (window.settingsAPI && typeof window.settingsAPI.onShortcutFailuresChanged === "function") {
  window.settingsAPI.onShortcutFailuresChanged((failures) => core.ops.applyShortcutFailures(failures));
}

if (window.settingsAPI && typeof window.settingsAPI.onRemoteApprovalStatusChanged === "function") {
  window.settingsAPI.onRemoteApprovalStatusChanged((payload) => {
    const tab = core.tabs[core.state.activeTab];
    if (tab && typeof tab.refreshRuntimeStatus === "function") {
      tab.refreshRuntimeStatus(payload);
    }
  });
}

if (window.settingsAPI && typeof window.settingsAPI.onUpdateCheckStatus === "function") {
  window.settingsAPI.onUpdateCheckStatus((snapshot) => {
    core.runtime.about.updateCheckSnapshot = snapshot || { state: "idle" };
    const tab = core.tabs.about;
    if (tab && typeof tab.applyUpdateCheckStatus === "function") {
      tab.applyUpdateCheckStatus(core.runtime.about.updateCheckSnapshot);
    }
  });
}

if (window.settingsAPI && typeof window.settingsAPI.onOfficialThemeProgress === "function") {
  window.settingsAPI.onOfficialThemeProgress((progress) => core.ops.applyOfficialThemeProgress(progress));
}

if (window.settingsAPI && typeof window.settingsAPI.getShortcutFailures === "function") {
  window.settingsAPI.getShortcutFailures().then((failures) => {
    core.ops.applyShortcutFailures(failures);
  }).catch((err) => {
    console.warn("settings: getShortcutFailures failed", err);
  });
}

function bootstrapSettings({ fromRetry = false, retryButton = null } = {}) {
  if (!window.settingsAPI || typeof window.settingsAPI.getSnapshot !== "function") {
    return Promise.resolve(false);
  }
  if (bootstrapInFlight) return bootstrapInFlight;

  if (fromRetry && retryButton) {
    retryButton.disabled = true;
    retryButton.setAttribute("aria-busy", "true");
    retryButton.textContent = translateWithFallback("settingsBootstrapRetrying", "Retrying…");
  } else {
    bootstrapState = "loading";
    renderBootstrapLoading();
  }

  const tintOptionsPromise =
    typeof window.settingsAPI.getPetTintOptions === "function"
      ? window.settingsAPI.getPetTintOptions().catch((err) => {
        console.warn("settings: getPetTintOptions failed", err);
        return [];
      })
      : Promise.resolve([]);
  const accessoryOptionsPromise =
    typeof window.settingsAPI.getPetAccessoryOptions === "function"
      ? window.settingsAPI.getPetAccessoryOptions().catch((err) => {
        console.warn("settings: getPetAccessoryOptions failed", err);
        return [];
      })
      : Promise.resolve([]);
  const mouthAccessoryOptionsPromise =
    typeof window.settingsAPI.getPetMouthAccessoryOptions === "function"
      ? window.settingsAPI.getPetMouthAccessoryOptions().catch((err) => {
        console.warn("settings: getPetMouthAccessoryOptions failed", err);
        return [];
      })
      : Promise.resolve([]);

  const run = Promise.all([
    window.settingsAPI.getSnapshot(),
    tintOptionsPromise,
    accessoryOptionsPromise,
    mouthAccessoryOptionsPromise,
  ]).then(([snapshot, petTintOptions, petAccessoryOptions, petMouthAccessoryOptions]) => {
    bootstrapInFlight = null;
    bootstrapState = "ready";
    core.runtime.petTintOptions = Array.isArray(petTintOptions) ? petTintOptions : [];
    core.runtime.petAccessoryOptions = Array.isArray(petAccessoryOptions)
      ? petAccessoryOptions
      : [];
    core.runtime.petMouthAccessoryOptions = Array.isArray(petMouthAccessoryOptions)
      ? petMouthAccessoryOptions
      : [];
    if (pendingRequestedTab && isSelectableSidebarTab(pendingRequestedTab)) {
      core.state.activeTab = pendingRequestedTab;
    }
    pendingRequestedTab = null;
    core.ops.applyBootstrap(snapshot);
    return true;
  }).catch((err) => {
    bootstrapInFlight = null;
    bootstrapState = "error";
    console.warn("settings: getSnapshot failed", err);
    renderBootstrapError();
    return false;
  });

  bootstrapInFlight = run;
  return run;
}

if (window.settingsAPI && typeof window.settingsAPI.getSnapshot === "function") {
  bootstrapSettings();
}

if (window.settingsAPI && typeof window.settingsAPI.listAgents === "function") {
  window.settingsAPI.listAgents().then((list) => {
    core.ops.applyAgentMetadata(list);
  }).catch((err) => {
    console.warn("settings: listAgents failed", err);
    core.ops.applyAgentMetadata([]);
  });
}
