"use strict";

(function initSettingsUiNavigation(root) {
  function create(deps = {}) {
    const {
      state,
      runtime,
      renderHooks,
      tabs,
      core,
      NAVIGATION_STORAGE_KEY,
      MAX_PERSISTED_SCROLL_TOP,
      t,
      showToast,
      hideSettingsTooltip,
      disposeMountedDisposables,
    } = deps;

    function openExternalSafe(url) {
      if (!url) return;
      if (!window.settingsAPI || typeof window.settingsAPI.openExternal !== "function") return;
      window.settingsAPI
        .openExternal(url)
        .then((result) => {
          if (result && result.status === "error") {
            showToast(t("aboutOpenExternalFailed"), { error: true });
          }
        })
        .catch(() => {
          showToast(t("aboutOpenExternalFailed"), { error: true });
        });
    }

    function clearMountedControls() {
      if (
        state.mountedControls.idleVisualPicker &&
        typeof state.mountedControls.idleVisualPicker.dispose === "function"
      ) {
        state.mountedControls.idleVisualPicker.dispose();
      }
      if (state.mountedControls.size && typeof state.mountedControls.size.dispose === "function") {
        Promise.resolve(state.mountedControls.size.dispose()).catch(() => {});
      }
      if (
        state.mountedControls.soundVolume &&
        typeof state.mountedControls.soundVolume.dispose === "function"
      ) {
        state.mountedControls.soundVolume.dispose();
      }
      // Rolls back a transient text-scale preview that a full re-render would
      // otherwise strand in the main process (the row's blur never fires when
      // its subtree is dropped wholesale).
      // biome-ignore format: keep single-line condition for clearMountedControls static assertion
      if (state.mountedControls.textScale && typeof state.mountedControls.textScale.dispose === "function") {
        state.mountedControls.textScale.dispose();
      }
      for (const control of state.mountedControls.settingsSelects) {
        if (control && typeof control.dispose === "function") control.dispose();
      }
      state.mountedControls.settingsSelects.clear();
      for (const control of state.mountedControls.segmentedRadios) {
        if (control && typeof control.dispose === "function") control.dispose();
      }
      state.mountedControls.segmentedRadios.clear();
      for (const control of [...state.mountedControls.formFields]) {
        if (control && typeof control.dispose === "function") control.dispose();
      }
      state.mountedControls.formFields.clear();
      for (const control of [...state.mountedControls.sliders]) {
        if (control && typeof control.dispose === "function") control.dispose();
      }
      state.mountedControls.sliders.clear();
      disposeMountedDisposables();
      state.mountedControls.generalSwitches.clear();
      state.mountedControls.bubblePolicyControls.clear();
      state.mountedControls.sessionCleanupControls.clear();
      state.mountedControls.agentSwitches.clear();
      state.mountedControls.agentStatusLines.clear();
      state.mountedControls.agentPermissionModes.clear();
      state.mountedControls.agentIntegrationActions.clear();
      state.mountedControls.animMapSwitches.clear();
      state.mountedControls.animMapReset = null;
      state.mountedControls.animOverrideTimingSliders.clear();
      state.mountedControls.idleVisualPicker = null;
      state.mountedControls.size = null;
      state.mountedControls.soundVolume = null;
      state.mountedControls.textScale = null;
      state.mountedControls.roamMovementStyle = null;
      state.mountedControls.idleBehavior = null;
      state.mountedControls.idleActivityFrequency = null;
      state.mountedControls.bubblePlacement = null;
      state.mountedControls.quotaRingDisplayMode = null;
      state.mountedControls.quotaAlertThresholds = null;
      state.mountedControls.permissionAutomationMode = null;
      state.mountedControls.roamArea = null;
      state.mountedControls.aboutAutoUpdate = null;
      state.mountedControls.aboutUpdateStatus = null;
      state.mountedControls.aboutUpdateErrorDisclosure = null;
    }

    function syncMountedSizeControl({ fromBroadcast = false } = {}) {
      const control = state.mountedControls.size;
      if (!control || !document.body.contains(control.row)) return false;
      control.syncFromSnapshot({ fromBroadcast });
      return true;
    }

    function installRenderHooks(hooks) {
      if (!hooks || typeof hooks !== "object") return;
      if (Object.hasOwn(hooks, "sidebar")) {
        renderHooks.sidebar = hooks.sidebar;
      }
      if (Object.hasOwn(hooks, "content")) {
        renderHooks.content = hooks.content;
      }
      if (Object.hasOwn(hooks, "modal")) {
        renderHooks.modal = hooks.modal;
      }
    }

    function getActiveSettingsFocusState() {
      const active = document.activeElement;
      if (!active || active === document.body || typeof active.getAttribute !== "function") {
        return { focusKey: "", fallbackKey: "" };
      }
      const focusKey = String(active.getAttribute("data-settings-focus-key") || "").trim();
      return {
        focusKey,
        group: active.getAttribute("data-settings-choice-group") || "",
        fallbackKey: focusKey
          ? String(active.getAttribute("data-settings-focus-fallback-key") || "").trim()
          : "",
      };
    }

    function findSettingsFocusTarget(rootNode, focusKey) {
      if (!rootNode || !focusKey) return null;
      const stack = Array.isArray(rootNode.children)
        ? [...rootNode.children]
        : Array.from(rootNode.children || []);
      while (stack.length > 0) {
        const element = stack.shift();
        if (
          element &&
          typeof element.getAttribute === "function" &&
          element.getAttribute("data-settings-focus-key") === focusKey
        )
          return element;
        if (element && element.children) stack.push(...Array.from(element.children));
      }
      return null;
    }

    function focusSettingsTarget(rootNode, focusKey, { onlyIfFocusLost = false } = {}) {
      const target = findSettingsFocusTarget(rootNode, focusKey);
      if (!target || target.disabled === true || typeof target.focus !== "function") return;
      if (onlyIfFocusLost) {
        const active = document.activeElement;
        if (active && active !== document.body && active.isConnected !== false) return;
      }
      try {
        target.focus({ preventScroll: true });
      } catch (_) {
        target.focus();
      }
    }

    // Page chrome belongs to the page; only the active body belongs to this host.
    // Callers keep business state and async request fencing in their own modules.
    function createSubpageHost({ disposeBody = () => {} } = {}) {
      let mountedPanel = null;
      let disposed = false;
      let revision = 0;
      return {
        render(panel, renderBody, { scrollTop } = {}) {
          if (disposed || !panel) return false;
          hideSettingsTooltip();
          const currentRevision = ++revision;
          const focusState = getActiveSettingsFocusState();
          const scroller = document.getElementById("content");
          const savedScroll = scrollTop ?? scroller?.scrollTop;
          if (mountedPanel) {
            disposeBody();
            mountedPanel.innerHTML = "";
          }
          mountedPanel = panel;
          panel.innerHTML = "";
          renderBody(panel);
          if (focusState.focusKey) {
            const exact = findSettingsFocusTarget(panel, focusState.focusKey);
            const key = exact && !exact.disabled ? focusState.focusKey : focusState.fallbackKey;
            focusSettingsTarget(scroller || panel, key, { onlyIfFocusLost: true });
          }
          if (scroller && Number.isFinite(savedScroll)) {
            scroller.scrollTop = savedScroll;
            const appliedScroll = scroller.scrollTop;
            requestAnimationFrame(() => {
              if (
                disposed ||
                revision !== currentRevision ||
                !panel.isConnected ||
                document.getElementById("content") !== scroller
              )
                return;
              // Do not undo scrolling that happened after this replacement.
              if (scroller.scrollTop === appliedScroll) scroller.scrollTop = savedScroll;
            });
          }
          return true;
        },
        dispose() {
          disposed = true;
          revision += 1;
          mountedPanel = null;
        },
      };
    }

    function requestRender({
      sidebar = false,
      content = false,
      modal = false,
      preserveScroll = false,
    } = {}) {
      // Any repaint can remove the element a hint is anchored to, and a removed
      // node never fires mouseleave, so dismiss the hint first.
      hideSettingsTooltip();
      const focusState = getActiveSettingsFocusState();
      if (sidebar && typeof renderHooks.sidebar === "function") renderHooks.sidebar();
      if (content && typeof renderHooks.content === "function") {
        const contentRoot = document.getElementById("content");
        const scrollTop =
          preserveScroll && contentRoot
            ? normalizePersistedScrollTop(Number(contentRoot.scrollTop))
            : null;
        const scrollTabId = state.activeTab;
        renderHooks.content();
        if (
          scrollTop !== null &&
          document.getElementById("content") === contentRoot &&
          state.activeTab === scrollTabId
        ) {
          contentRoot.scrollTop = scrollTop;
          requestAnimationFrame(() => {
            if (document.getElementById("content") !== contentRoot) return;
            if (state.activeTab !== scrollTabId) return;
            contentRoot.scrollTop = scrollTop;
          });
        }
      }
      if (modal && typeof renderHooks.modal === "function") renderHooks.modal();
      if ((sidebar || content) && focusState.focusKey) {
        const roots = [
          document.getElementById("sidebar"),
          document.getElementById("content"),
        ].filter(Boolean);
        for (const rootNode of roots) {
          const exact = findSettingsFocusTarget(rootNode, focusState.focusKey);
          if (exact && !exact.disabled) {
            focusSettingsTarget(rootNode, focusState.focusKey, { onlyIfFocusLost: true });
            return;
          }
        }
        for (const rootNode of roots) {
          const candidates = [];
          const visit = (node) => {
            if (
              node.getAttribute?.("data-settings-choice-group") === focusState.group &&
              !node.disabled
            )
              candidates.push(node);
            for (const child of node.children || []) visit(child);
          };
          if (focusState.group) visit(rootNode);
          const target =
            candidates.find(
              (node) =>
                node.getAttribute("aria-selected") === "true" ||
                node.getAttribute("aria-checked") === "true"
            ) || candidates[0];
          const key = target?.getAttribute("data-settings-focus-key") || focusState.fallbackKey;
          if (key) focusSettingsTarget(rootNode, key, { onlyIfFocusLost: true });
        }
      }
    }

    function normalizePersistedScrollTop(value) {
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
      return Math.min(value, MAX_PERSISTED_SCROLL_TOP);
    }

    function captureActiveTabScrollPosition() {
      const content = document.getElementById("content");
      if (!content || !tabs[state.activeTab]) return;
      const scrollTop = normalizePersistedScrollTop(Number(content.scrollTop));
      if (scrollTop !== null) runtime.settingsTabScrollPositions.set(state.activeTab, scrollTop);
    }

    function writeNavigationState() {
      const scrollPositions = {};
      for (const [tabId, value] of runtime.settingsTabScrollPositions) {
        const scrollTop = normalizePersistedScrollTop(value);
        if (tabs[tabId] && scrollTop !== null) scrollPositions[tabId] = scrollTop;
      }
      try {
        localStorage.setItem(
          NAVIGATION_STORAGE_KEY,
          JSON.stringify({
            activeTab: tabs[runtime.persistedSettingsTab]
              ? runtime.persistedSettingsTab
              : tabs[state.activeTab]
                ? state.activeTab
                : "general",
            scrollPositions,
          })
        );
      } catch (_) {}
    }

    function persistNavigationState() {
      captureActiveTabScrollPosition();
      writeNavigationState();
    }

    function restoreNavigationState() {
      try {
        const parsed = JSON.parse(localStorage.getItem(NAVIGATION_STORAGE_KEY) || "null");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
        // Compatibility for the pre-merge sidebar id; remove in the next major.
        if (parsed.activeTab === "telegram-approval") {
          state.activeTab = "permissions";
          runtime.persistedSettingsTab = "permissions";
          runtime.permissionsSubtab = "channels";
        } else if (typeof parsed.activeTab === "string" && tabs[parsed.activeTab]) {
          state.activeTab = parsed.activeTab;
          runtime.persistedSettingsTab = parsed.activeTab;
        }
        const scrollPositions = parsed.scrollPositions;
        if (
          scrollPositions &&
          typeof scrollPositions === "object" &&
          !Array.isArray(scrollPositions)
        ) {
          for (const [tabId, value] of Object.entries(scrollPositions)) {
            const scrollTop = normalizePersistedScrollTop(value);
            if (tabs[tabId] && scrollTop !== null) {
              runtime.settingsTabScrollPositions.set(tabId, scrollTop);
            }
          }
        }
        return true;
      } catch (_) {
        return false;
      }
    }

    function restoreActiveTabScrollPosition() {
      const content = document.getElementById("content");
      if (!content) return;
      const tabId = state.activeTab;
      const targetScrollTop = runtime.settingsTabScrollPositions.get(tabId) || 0;
      content.scrollTop = targetScrollTop;
      requestAnimationFrame(() => {
        if (state.activeTab !== tabId) return;
        if (document.getElementById("content") !== content) return;
        content.scrollTop = targetScrollTop;
      });
    }

    function selectTab(nextTab, options = {}) {
      if (!tabs[nextTab]) return false;
      const prevTabId = state.activeTab;
      const shouldPersist = options.persist !== false;
      if (prevTabId === nextTab) {
        if (shouldPersist) {
          runtime.persistedSettingsTab = nextTab;
          writeNavigationState();
        }
        return false;
      }
      captureActiveTabScrollPosition();
      const content = document.getElementById("content");
      const prevTab = tabs[prevTabId];
      if (prevTab && typeof prevTab.onExit === "function") {
        prevTab.onExit(core);
      }
      state.activeTab = nextTab;
      if (shouldPersist) runtime.persistedSettingsTab = nextTab;
      writeNavigationState();
      requestRender({ sidebar: true, content: true, modal: true });
      if (!content) return true;

      const targetScrollTop = runtime.settingsTabScrollPositions.get(nextTab) || 0;
      content.scrollTop = targetScrollTop;
      requestAnimationFrame(() => {
        if (state.activeTab !== nextTab) return;
        if (document.getElementById("content") !== content) return;
        content.scrollTop = targetScrollTop;
      });
      return true;
    }

    return {
      openExternalSafe,
      clearMountedControls,
      syncMountedSizeControl,
      installRenderHooks,
      focusSettingsTarget,
      createSubpageHost,
      requestRender,
      persistNavigationState,
      restoreNavigationState,
      restoreActiveTabScrollPosition,
      selectTab,
    };
  }

  root.ClawdSettingsUiNavigation = { create };
})(globalThis);
