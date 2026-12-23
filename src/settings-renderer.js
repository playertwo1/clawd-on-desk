"use strict";

const core = globalThis.ClawdSettingsCore;

// Icons resolve via settings-icons.js at render time (keyed by tab id),
// not as emoji/unicode glyphs \u2014 those rendered inconsistently across
// system fonts and didn't dark-mode well.
const SIDEBAR_TABS = [
  { id: "general", labelKey: "sidebarGeneral", available: true },
  { id: "pet", labelKey: "sidebarPet", available: true },
  { id: "notifications", labelKey: "sidebarNotifications", available: true },
  { id: "sessions", labelKey: "sidebarSessions", available: true },
  { id: "permissions", labelKey: "sidebarPermissions", available: true },
  { id: "agents", labelKey: "sidebarAgents", available: true, groupStart: true },
  { id: "remote-ssh", labelKey: "sidebarRemoteSsh", available: true },
  { id: "discord-presence", labelKey: "sidebarDiscordPresence", available: true },
  { id: "theme", labelKey: "sidebarTheme", available: true, groupStart: true },
  { id: "animOverrides", labelKey: "sidebarAnimOverrides", available: true },
  { id: "shortcuts", labelKey: "sidebarShortcuts", available: true },
  { id: "recap", labelKey: "sidebarRecap", available: true, groupStart: true },
  { id: "about", labelKey: "sidebarAbout", available: true },
];

function getTabIcon(tabId) {
  const icons = globalThis.ClawdSettingsIcons;
  if (icons && typeof icons.getIcon === "function") return icons.getIcon(tabId);
  return "";
}

let sidebarTabs = null;

function renderSidebar() {
  if (typeof core.helpers.syncDocumentLang === "function") {
    core.helpers.syncDocumentLang(core.readers.getLang());
  } else if (typeof document !== "undefined" && document && document.documentElement) {
    document.documentElement.lang = core.readers.getLang() || "en";
  }
  document.title = core.helpers.t("settingsWindowTitle");
  const sidebar = document.getElementById("sidebar");
  if (!sidebar) return;
  const panels = sidebarTabs?.panels;
  if (sidebarTabs) sidebarTabs.dispose();
  sidebar.innerHTML = "";
  if (
    globalThis.ClawdSettingsDoctorModal &&
    typeof globalThis.ClawdSettingsDoctorModal.renderSidebarIndicator === "function"
  ) {
    globalThis.ClawdSettingsDoctorModal.renderSidebarIndicator(sidebar, core);
  }
  sidebarTabs = core.helpers.buildTabs({
    id: "settings-navigation",
    ariaLabel: core.helpers.t("settingsWindowTitle"),
    orientation: "vertical",
    className: "settings-sidebar-tabs",
    buttonClassName: "sidebar-item",
    value: core.state.activeTab,
    panels,
    options: SIDEBAR_TABS.map((tab) => ({ ...tab, value: tab.id, disabled: !tab.available })),
    onChange: (value) => core.ops.selectTab(value),
    renderLabel(item, tab) {
      item.classList.toggle("sidebar-item-group-start", tab.groupStart === true);
      // Icons come from the bundled settings-icons.js, never user input.
      item.innerHTML =
        `<span class="sidebar-item-icon" aria-hidden="true">${getTabIcon(tab.id)}</span>` +
        `<span class="sidebar-item-label">${core.helpers.escapeHtml(core.helpers.t(tab.labelKey))}</span>` +
        (tab.available
          ? ""
          : `<span class="sidebar-item-soon">${core.helpers.escapeHtml(core.helpers.t("sidebarSoon"))}</span>`);
    },
  });
  sidebar.appendChild(sidebarTabs.element);
}

function renderPlaceholder(parent) {
  const div = document.createElement("div");
  div.className = "placeholder";
  div.innerHTML =
    `<div class="placeholder-icon">${getTabIcon("placeholder")}</div>` +
    `<div class="placeholder-title">${core.helpers.escapeHtml(core.helpers.t("placeholderTitle"))}</div>` +
    `<div class="placeholder-desc">${core.helpers.escapeHtml(core.helpers.t("placeholderDesc"))}</div>`;
  parent.appendChild(div);
}

function renderContent() {
  const content = document.getElementById("content");
  if (!content) return;
  core.ops.clearMountedControls();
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

let bootstrapApplied = false;
let pendingRequestedTab = null;

function isSelectableSidebarTab(tab) {
  if (typeof tab !== "string" || !tab) return false;
  const entry = SIDEBAR_TABS.find((item) => item.id === tab);
  if (!entry || entry.available !== true) return false;
  if (core && core.tabs && Object.keys(core.tabs).length > 0) {
    return Boolean(core.tabs[tab]);
  }
  return true;
}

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
if (globalThis.ClawdSettingsTabTelegramApproval)
  globalThis.ClawdSettingsTabTelegramApproval.init(core);
if (globalThis.ClawdSettingsTabDiscordPresence)
  globalThis.ClawdSettingsTabDiscordPresence.init(core);
if (globalThis.ClawdSettingsTabRecap) globalThis.ClawdSettingsTabRecap.init(core);
globalThis.ClawdSettingsTabAbout.init(core);
if (globalThis.ClawdSettingsTabRemoteSsh) globalThis.ClawdSettingsTabRemoteSsh.init(core);
if (globalThis.ClawdSettingsTabMobile) globalThis.ClawdSettingsTabMobile.init(core);

core.ops.restoreNavigationState();
function selectRequestedTab(tab) {
  if (!isSelectableSidebarTab(tab)) return false;
  if (!bootstrapApplied) {
    pendingRequestedTab = tab;
  }
  core.ops.selectTab(tab, { persist: false });
  return true;
}
core.ops.selectRequestedTab = selectRequestedTab;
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
    if (tab && typeof tab.applyQuotaRingProviders === "function")
      tab.applyQuotaRingProviders(providers);
  });
}

if (window.settingsAPI && typeof window.settingsAPI.onDeepseekBalanceStatusChanged === "function") {
  window.settingsAPI.onDeepseekBalanceStatusChanged((status) => {
    const tab = core.tabs.agents;
    if (tab && typeof tab.applyDeepseekBalanceStatus === "function")
      tab.applyDeepseekBalanceStatus(status);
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
  window.settingsAPI.onAnimationPreviewPosterReady((payload) =>
    core.ops.applyAnimationPreviewPoster(payload)
  );
}

if (window.settingsAPI && typeof window.settingsAPI.onShortcutRecordKey === "function") {
  window.settingsAPI.onShortcutRecordKey((payload) => core.ops.handleShortcutRecordKey(payload));
}

if (window.settingsAPI && typeof window.settingsAPI.onShortcutFailuresChanged === "function") {
  window.settingsAPI.onShortcutFailuresChanged((failures) =>
    core.ops.applyShortcutFailures(failures)
  );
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
  window.settingsAPI.onOfficialThemeProgress((progress) =>
    core.ops.applyOfficialThemeProgress(progress)
  );
}

if (window.settingsAPI && typeof window.settingsAPI.getShortcutFailures === "function") {
  window.settingsAPI
    .getShortcutFailures()
    .then((failures) => {
      core.ops.applyShortcutFailures(failures);
    })
    .catch((err) => {
      console.warn("settings: getShortcutFailures failed", err);
    });
}

const BOOTSTRAP_FALLBACK_STRINGS = {
  settingsBootstrapLoading: "Loading settings…",
  settingsBootstrapErrorTitle: "Couldn't load settings",
  settingsBootstrapErrorDetail: "Something went wrong while loading your settings. Try again.",
  settingsBootstrapRetry: "Retry",
};

function bootstrapText(key) {
  const translated =
    core && core.helpers && typeof core.helpers.t === "function" ? core.helpers.t(key) : key;
  if (translated && translated !== key) return translated;
  return BOOTSTRAP_FALLBACK_STRINGS[key] || key;
}

function renderBootstrapLoading() {
  const content = document.getElementById("content");
  if (!content) return;
  content.innerHTML = "";
  const container = document.createElement("div");
  container.className = "settings-bootstrap-state settings-bootstrap-loading";
  container.setAttribute("role", "status");
  container.setAttribute("aria-live", "polite");

  const spinner = document.createElement("span");
  spinner.className = "settings-bootstrap-spinner";
  spinner.setAttribute("aria-hidden", "true");

  const message = document.createElement("span");
  message.className = "settings-bootstrap-message";
  message.textContent = bootstrapText("settingsBootstrapLoading");

  container.appendChild(spinner);
  container.appendChild(message);
  content.appendChild(container);
}

function renderBootstrapError(err) {
  const content = document.getElementById("content");
  if (!content) return;
  content.innerHTML = "";
  const panel = document.createElement("div");
  panel.className = "settings-bootstrap-state settings-bootstrap-error";
  panel.setAttribute("role", "alert");

  const title = document.createElement("h2");
  title.className = "settings-bootstrap-error-title";
  title.textContent = bootstrapText("settingsBootstrapErrorTitle");

  const detail = document.createElement("p");
  detail.className = "settings-bootstrap-error-detail";
  detail.textContent = bootstrapText("settingsBootstrapErrorDetail");

  const retryBtn = document.createElement("button");
  retryBtn.type = "button";
  retryBtn.className = "soft-btn accent settings-bootstrap-retry";
  retryBtn.textContent = bootstrapText("settingsBootstrapRetry");
  retryBtn.addEventListener("click", () => {
    loadSettingsBootstrap();
  });

  panel.appendChild(title);
  panel.appendChild(detail);
  panel.appendChild(retryBtn);
  content.appendChild(panel);
  if (err) console.warn("settings: bootstrap failed", err);
}

let bootstrapRequestSeq = 0;

function loadSettingsBootstrap() {
  if (!window.settingsAPI || typeof window.settingsAPI.getSnapshot !== "function") {
    return Promise.resolve(false);
  }
  const requestId = ++bootstrapRequestSeq;
  renderBootstrapLoading();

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

  return Promise.all([
    window.settingsAPI.getSnapshot(),
    tintOptionsPromise,
    accessoryOptionsPromise,
    mouthAccessoryOptionsPromise,
  ])
    .then(([snapshot, petTintOptions, petAccessoryOptions, petMouthAccessoryOptions]) => {
      if (requestId !== bootstrapRequestSeq) return false;
      core.runtime.petTintOptions = Array.isArray(petTintOptions) ? petTintOptions : [];
      core.runtime.petAccessoryOptions = Array.isArray(petAccessoryOptions)
        ? petAccessoryOptions
        : [];
      core.runtime.petMouthAccessoryOptions = Array.isArray(petMouthAccessoryOptions)
        ? petMouthAccessoryOptions
        : [];
      bootstrapApplied = true;
      core.ops.applyBootstrap(snapshot);
      if (pendingRequestedTab && isSelectableSidebarTab(pendingRequestedTab)) {
        const requested = pendingRequestedTab;
        pendingRequestedTab = null;
        core.ops.selectTab(requested, { persist: false });
      }
      return true;
    })
    .catch((err) => {
      if (requestId !== bootstrapRequestSeq) return false;
      renderBootstrapError(err);
      return false;
    });
}

core.ops.loadSettingsBootstrap = loadSettingsBootstrap;

if (window.settingsAPI && typeof window.settingsAPI.getSnapshot === "function") {
  loadSettingsBootstrap();
}

if (window.settingsAPI && typeof window.settingsAPI.listAgents === "function") {
  window.settingsAPI
    .listAgents()
    .then((list) => {
      core.ops.applyAgentMetadata(list);
    })
    .catch((err) => {
      console.warn("settings: listAgents failed", err);
      core.ops.applyAgentMetadata([]);
    });
}
