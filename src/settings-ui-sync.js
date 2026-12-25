"use strict";

(function initSettingsUiSync(root) {
  function create(deps = {}) {
    const {
      state,
      runtime,
      tabs,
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
      disposeMountedDisposables,
      focusSettingsTarget,
      requestRender,
      restoreActiveTabScrollPosition,
      dismissActiveDialogByKind,
    } = deps;

    function syncReducedMotionAttribute(snapshot) {
      if (typeof document === "undefined" || !document.documentElement) return;
      if (snapshot && snapshot.reducedMotion === true) {
        document.documentElement.dataset.reducedMotion = "true";
      } else {
        delete document.documentElement.dataset.reducedMotion;
      }
    }

    function applyBootstrap(snapshotValue) {
      state.snapshot = snapshotValue || {};
      if (typeof syncDocumentLang === "function") {
        syncDocumentLang(typeof getLang === "function" ? getLang() : state.snapshot.lang);
      }
      syncReducedMotionAttribute(state.snapshot);
      requestRender({ sidebar: true, content: true, modal: true });
      restoreActiveTabScrollPosition();
    }

    function applyAgentMetadata(list) {
      runtime.agentMetadata = Array.isArray(list) ? list : [];
      if (state.activeTab === "agents" || state.activeTab === "recap") {
        requestRender({
          content: true,
          preserveScroll: state.activeTab === "recap",
        });
      }
    }

    function normalizeAgentInstallationHints(result) {
      const source = result && typeof result === "object" ? result : {};
      const normalized = {
        checkedAt: Number.isFinite(source.checkedAt) ? source.checkedAt : null,
        agents: Array.isArray(source.agents) ? source.agents : [],
        customAgents: Array.isArray(source.customAgents) ? source.customAgents : [],
        customTools: Array.isArray(source.customTools) ? source.customTools : [],
        skippedAgentIds: Array.isArray(source.skippedAgentIds) ? source.skippedAgentIds : [],
        wslAgents: Array.isArray(source.wslAgents) ? source.wslAgents : [],
        wslDistros: Array.isArray(source.wslDistros) ? source.wslDistros : [],
        wslPending: source.wslPending === true,
        wslSupported: source.wslSupported === true,
      };
      if (typeof source.error === "string" && source.error) normalized.error = source.error;
      return normalized;
    }

    function emptyAgentInstallationHints(error) {
      const result = {
        checkedAt: null,
        agents: [],
        customAgents: [],
        customTools: [],
        skippedAgentIds: [],
        wslAgents: [],
        wslDistros: [],
        wslPending: false,
        wslSupported: false,
      };
      if (error) result.error = error;
      return result;
    }

    function fetchAgentInstallationHints({ force = false, refreshWsl = false } = {}) {
      if (runtime.agentInstallationHintsPending) {
        const inFlight =
          runtime.agentInstallationHintsPromise || Promise.resolve(runtime.agentInstallationHints);
        // A manual WSL rescan must not be swallowed by a passive fetch that
        // happens to be in flight (e.g. the tab's mount-time poll while
        // wslPending) — chain one real rescan after it settles.
        if (refreshWsl && !runtime.agentInstallationHintsWslRefreshQueued) {
          runtime.agentInstallationHintsWslRefreshQueued = true;
          return inFlight.then(() => {
            runtime.agentInstallationHintsWslRefreshQueued = false;
            return fetchAgentInstallationHints({ refreshWsl: true });
          });
        }
        return inFlight;
      }
      // refreshWsl always re-fetches; plain force only if not already done
      if (!force && !refreshWsl && runtime.agentInstallationHintsFetched) {
        return Promise.resolve(runtime.agentInstallationHints);
      }
      if (
        !window.settingsAPI ||
        typeof window.settingsAPI.detectAgentInstallations !== "function"
      ) {
        runtime.agentInstallationHints = emptyAgentInstallationHints();
        runtime.agentInstallationHintsFetched = true;
        return Promise.resolve(runtime.agentInstallationHints);
      }

      // refreshWsl triggers a backend WSL re-scan; force just bypasses the
      // frontend cache. The backend only inspects refreshWsl — passing force
      // in the IPC payload would be dead weight.
      const opts = refreshWsl ? { refreshWsl: true } : undefined;
      runtime.agentInstallationHintsPending = true;
      runtime.agentInstallationHintsPromise = window.settingsAPI
        .detectAgentInstallations(opts)
        .then((result) => {
          runtime.agentInstallationHints = normalizeAgentInstallationHints(result);
          return runtime.agentInstallationHints;
        })
        .catch((err) => {
          console.warn("settings: detectAgentInstallations failed", err);
          runtime.agentInstallationHints = emptyAgentInstallationHints(
            err && err.message ? err.message : String(err)
          );
          return runtime.agentInstallationHints;
        })
        .finally(() => {
          runtime.agentInstallationHintsPending = false;
          runtime.agentInstallationHintsFetched = true;
          runtime.agentInstallationHintsPromise = null;
          if (state.activeTab === "agents") requestRender({ content: true });
          // wslPending means no WSL scan has ever completed. Startup does not
          // pre-scan (running a command in each distro boots every stopped VM),
          // so the first Agents-tab visit kicks off the real scan here. No loop:
          // the scan marks the cache detected on success AND failure, so
          // wslPending is false on the next fetch either way.
          if (
            !refreshWsl &&
            runtime.agentInstallationHints &&
            runtime.agentInstallationHints.wslPending &&
            runtime.agentInstallationHints.wslSupported
          ) {
            if (state.activeTab === "agents") {
              fetchAgentInstallationHints({ refreshWsl: true });
            } else {
              // User left the tab before this fetch resolved. Re-arm the
              // fetched flag so the next Agents-tab visit takes the full
              // fetch path again and reaches this trigger — otherwise the
              // flag short-circuits every later plain fetch and the auto
              // scan is permanently lost for this settings session.
              runtime.agentInstallationHintsFetched = false;
            }
          }
        });
      return runtime.agentInstallationHintsPromise;
    }

    function fetchThemes() {
      if (runtime.themeListPromise) return runtime.themeListPromise;
      runtime.themeListError = false;
      runtime.themeListRefreshError = null;
      // Official metadata is network-backed. Start it beside the local scan, but
      // never join it to the promise that gates the Theme tab's first paint.
      void fetchOfficialThemes()
        .then(() => {
          // If the official list wins the race, the local-list completion owns
          // the first paint. Rendering while themeList is still null would
          // re-enter fetchThemes from renderThemeTab and can starve the pending
          // listThemes IPC reply with an all-microtask render/fetch loop.
          if (state.activeTab === "theme" && runtime.themeList !== null) {
            requestRender({ content: true, preserveScroll: true });
          }
        })
        .catch(() => {});
      const hadCachedThemes = Array.isArray(runtime.themeList) && runtime.themeList.length > 0;
      const previousThemeList = hadCachedThemes ? runtime.themeList : [];
      if (!window.settingsAPI || typeof window.settingsAPI.listThemes !== "function") {
        runtime.themeListRefreshError = "listThemes unavailable";
        if (!hadCachedThemes) {
          runtime.themeList = null;
          runtime.themeListError = true;
          return Promise.resolve(null);
        }
        return Promise.resolve(previousThemeList);
      }
      const themeListPromise = window.settingsAPI
        .listThemes()
        .then((list) => {
          const nextThemeList = Array.isArray(list) ? list : [];
          // Built-in themes make an empty successful list impossible in a healthy
          // install. Main also returns [] when enumeration throws, so preserve an
          // already-rendered list instead of blanking the entire Theme tab.
          if (nextThemeList.length === 0) {
            runtime.themeListRefreshError = "empty theme list";
            if (hadCachedThemes) {
              runtime.themeListError = false;
              return previousThemeList;
            }
            runtime.themeList = null;
            runtime.themeListError = true;
            return null;
          }
          runtime.themeListError = false;
          runtime.themeListRefreshError = null;
          runtime.themeList = nextThemeList;
          return runtime.themeList;
        })
        .catch((err) => {
          console.warn("settings: listThemes failed", err);
          runtime.themeListRefreshError = (err && err.message) || "unknown error";
          if (hadCachedThemes) {
            runtime.themeList = previousThemeList;
            return previousThemeList;
          }
          runtime.themeList = null;
          runtime.themeListError = true;
          return null;
        });
      runtime.themeListPromise = themeListPromise;
      void themeListPromise.finally(() => {
        if (runtime.themeListPromise === themeListPromise) runtime.themeListPromise = null;
      });
      return themeListPromise;
    }

    // The official catalog is fetched independently from the local theme list.
    // A failed list keeps whatever was rendered before, exactly like listThemes.
    function fetchOfficialThemes() {
      if (runtime.officialThemePromise) return runtime.officialThemePromise;
      if (!window.settingsAPI || typeof window.settingsAPI.listOfficialThemes !== "function") {
        runtime.officialThemeList = Array.isArray(runtime.officialThemeList)
          ? runtime.officialThemeList
          : [];
        runtime.officialThemeListFetched = true;
        return Promise.resolve(runtime.officialThemeList);
      }
      const previous = Array.isArray(runtime.officialThemeList) ? runtime.officialThemeList : [];
      const endCountAtRequest = runtime.officialThemeEndCount;
      const officialThemePromise = window.settingsAPI
        .listOfficialThemes()
        .then((result) => {
          const themes = result && Array.isArray(result.themes) ? result.themes : [];
          const keepPrevious =
            themes.length === 0 && previous.length > 0 && !(result && result.status === "ok");
          runtime.officialThemeList = keepPrevious ? previous : themes;
          runtime.officialThemeCatalogStatus = (result && result.catalogStatus) || "offline";
          runtime.officialThemeCatalogVersion = result ? result.catalogVersion : null;
          runtime.officialThemeListFetched = true;
          // Only a real replacement proves the returned snapshots are newer than the
          // operation end observed while this read was in flight. Keeping the old
          // list (or catching below) leaves the cached snapshots untrusted.
          if (!keepPrevious) runtime.officialThemeListEndCount = endCountAtRequest;
          return runtime.officialThemeList;
        })
        .catch((err) => {
          console.warn("settings: listOfficialThemes failed", err);
          runtime.officialThemeList = previous;
          runtime.officialThemeCatalogStatus = "offline";
          runtime.officialThemeListFetched = true;
          return previous;
        });
      runtime.officialThemePromise = officialThemePromise;
      void officialThemePromise.finally(() => {
        if (runtime.officialThemePromise === officialThemePromise)
          runtime.officialThemePromise = null;
      });
      return officialThemePromise;
    }

    function emptyAnimationOverridesData() {
      return { theme: null, assets: [], sections: [], cards: [], sounds: [] };
    }

    function fetchAnimationOverridesData() {
      const seq = runtime.animationOverridesFetchSeq + 1;
      runtime.animationOverridesFetchSeq = seq;
      runtime.animationOverridesError = false;
      if (
        !window.settingsAPI ||
        typeof window.settingsAPI.getAnimationOverridesData !== "function"
      ) {
        if (!runtime.animationOverridesData) {
          runtime.animationOverridesData = null;
          runtime.animationOverridesError = true;
        }
        return Promise.resolve(runtime.animationOverridesData);
      }
      return window.settingsAPI
        .getAnimationOverridesData()
        .then((data) => {
          if (seq !== runtime.animationOverridesFetchSeq) return runtime.animationOverridesData;
          runtime.animationOverridesError = false;
          runtime.animationOverridesData = mergePosterCacheIntoAnimationData(
            data || emptyAnimationOverridesData(),
            runtime.animationPreviewPosterCache
          );
          return runtime.animationOverridesData;
        })
        .catch((err) => {
          if (seq !== runtime.animationOverridesFetchSeq) return runtime.animationOverridesData;
          console.warn("settings: getAnimationOverridesData failed", err);
          if (!runtime.animationOverridesData) {
            runtime.animationOverridesData = null;
            runtime.animationOverridesError = true;
          }
          return runtime.animationOverridesData;
        });
    }

    function requestAnimationPosterRender({ content = false, modal = false } = {}) {
      if (!content && !modal) return;
      runtime.animationPosterRenderFlags = {
        content: !!(
          content ||
          (runtime.animationPosterRenderFlags && runtime.animationPosterRenderFlags.content)
        ),
        modal: !!(
          modal ||
          (runtime.animationPosterRenderFlags && runtime.animationPosterRenderFlags.modal)
        ),
      };
      if (runtime.animationPosterRenderPending) return;
      runtime.animationPosterRenderPending = true;
      requestAnimationFrame(() => {
        const flags = runtime.animationPosterRenderFlags || {};
        runtime.animationPosterRenderPending = false;
        runtime.animationPosterRenderFlags = null;
        requestRender({ content: !!flags.content, modal: !!flags.modal });
      });
    }

    function applyAnimationPreviewPoster(payload) {
      const result = applyAnimationPosterPayloadToRuntime(runtime, payload, {
        warn: (message, value) => console.warn(message, value),
      });
      if (!result || !result.valid || !result.applied) return;
      requestAnimationPosterRender({
        content:
          state.activeTab === "animOverrides" && runtime.animOverridesSubtab === "animations",
        modal: !!runtime.assetPicker.state,
      });
    }

    function stopAssetPickerPolling() {
      if (runtime.assetPicker.pollTimer) {
        clearInterval(runtime.assetPicker.pollTimer);
        runtime.assetPicker.pollTimer = null;
      }
    }

    function closeAssetPicker() {
      const hadState = !!runtime.assetPicker.state;
      runtime.assetPicker.state = null;
      stopAssetPickerPolling();
      if (dismissActiveDialogByKind("asset-picker", null)) {
        return;
      }
      if (hadState) requestRender({ modal: true });
    }

    function normalizeAssetPickerSelection() {
      if (!runtime.assetPicker.state || !runtime.animationOverridesData) return;
      const assets = Array.isArray(runtime.animationOverridesData.assets)
        ? runtime.animationOverridesData.assets
        : [];
      if (!assets.length) {
        runtime.assetPicker.state.selectedFile = null;
        return;
      }
      const stillExists = assets.some(
        (asset) => asset.name === runtime.assetPicker.state.selectedFile
      );
      if (!stillExists) runtime.assetPicker.state.selectedFile = assets[0].name;
    }

    function translateShortcutError(message) {
      if (!message) return "";
      const conflictMatch = /^conflict: already bound to (.+)$/.exec(message);
      if (conflictMatch) {
        const meta = SHORTCUT_ACTIONS[conflictMatch[1]];
        const other = meta ? t(meta.labelKey) : conflictMatch[1];
        return t("shortcutErrorConflict").replace("{other}", other);
      }
      if (message === "reserved accelerator") return t("shortcutErrorReserved");
      if (message === "invalid accelerator format") return t("shortcutErrorInvalid");
      if (message === "must include modifier") return t("shortcutErrorNeedsModifier");
      if (message.includes("unregister of old accelerator failed"))
        return t("shortcutErrorSystemConflict");
      if (message.includes("system conflict")) return t("shortcutErrorSystemConflict");
      return message;
    }

    function finishShortcutRecording() {
      if (!state.shortcutRecordingActionId) return Promise.resolve();
      const finishedActionId = state.shortcutRecordingActionId;
      state.shortcutRecordingActionId = null;
      state.shortcutRecordingError = "";
      state.shortcutRecordingPartial = [];
      if (state.activeTab === "shortcuts") {
        requestRender({ content: true, preserveScroll: true });
        if (typeof focusSettingsTarget === "function") {
          focusSettingsTarget(`shortcut:${finishedActionId}:change`);
        }
      }
      if (!window.settingsAPI || typeof window.settingsAPI.exitShortcutRecording !== "function") {
        return Promise.resolve();
      }
      return window.settingsAPI.exitShortcutRecording().catch(() => {});
    }

    function enterShortcutRecording(actionId) {
      if (!window.settingsAPI || typeof window.settingsAPI.enterShortcutRecording !== "function") {
        showToast(t("toastSaveFailed") + "settings API unavailable", { error: true });
        return;
      }
      state.shortcutRecordingError = "";
      state.shortcutRecordingPartial = [];
      window.settingsAPI
        .enterShortcutRecording(actionId)
        .then((result) => {
          if (!result || result.status !== "ok") {
            showToast(t("toastSaveFailed") + ((result && result.message) || "unknown error"), {
              error: true,
            });
            return;
          }
          state.shortcutRecordingActionId = actionId;
          state.shortcutRecordingError = "";
          state.shortcutRecordingPartial = [];
          if (state.activeTab === "shortcuts") {
            requestRender({ content: true, preserveScroll: true });
            if (typeof focusSettingsTarget === "function") {
              focusSettingsTarget(`shortcut:recording:${actionId}`);
            }
          }
        })
        .catch((err) => {
          showToast(t("toastSaveFailed") + (err && err.message), { error: true });
        });
    }

    function handleShortcutRecordKey(payload) {
      if (!state.shortcutRecordingActionId) return;
      const built = buildAcceleratorFromEvent(payload, { isMac: IS_MAC });
      if (!built) return;
      if (built.action === "pending") {
        const nextPartial = Array.isArray(built.modifiers) ? built.modifiers : [];
        const changed =
          nextPartial.length !== state.shortcutRecordingPartial.length ||
          nextPartial.some((m, i) => m !== state.shortcutRecordingPartial[i]);
        if (changed) {
          state.shortcutRecordingPartial = nextPartial;
          if (state.activeTab === "shortcuts") {
            requestRender({ content: true, preserveScroll: true });
          }
        }
        return;
      }
      if (built.action === "cancel") {
        finishShortcutRecording();
        return;
      }
      if (built.action === "reject") {
        state.shortcutRecordingError = translateShortcutError(built.reason);
        state.shortcutRecordingPartial = [];
        if (state.activeTab === "shortcuts") {
          requestRender({ content: true, preserveScroll: true });
        }
        return;
      }
      const targetActionId = state.shortcutRecordingActionId;
      const prevValue = getShortcutValue(targetActionId);
      window.settingsAPI
        .command("registerShortcut", {
          actionId: targetActionId,
          accelerator: built.accelerator,
        })
        .then((result) => {
          if (result && result.status === "ok") {
            finishShortcutRecording();
            if (prevValue !== built.accelerator) {
              showToast(t("shortcutToastSaved"));
            }
            return;
          }
          state.shortcutRecordingError = translateShortcutError(result && result.message);
          if (state.activeTab === "shortcuts") requestRender({ content: true });
        })
        .catch((err) => {
          state.shortcutRecordingError = (err && err.message) || "";
          if (state.activeTab === "shortcuts") requestRender({ content: true });
        });
    }

    function applyShortcutFailures(failures) {
      runtime.shortcutFailures = failures || {};
      if (!runtime.shortcutFailureToastShown && Object.keys(runtime.shortcutFailures).length > 0) {
        runtime.shortcutFailureToastShown = true;
        showToast(t("shortcutErrorRegistrationFailed"), { error: true });
      }
      if (state.activeTab === "shortcuts") requestRender({ content: true });
    }

    // A cached per-card progress snapshot can only be read as "still installing"
    // until an operation end has been observed. A list read that replaced the
    // official list after that end proves the snapshot is fresh (or gone); a read
    // that merely kept the old list, or failed, does not.
    function officialProgressSnapshotsTrusted() {
      return runtime.officialThemeEndCount === runtime.officialThemeListEndCount;
    }

    // Post-operation refresh. The list read that is already in flight may have
    // started before the operation ended, so it can still return a live-download
    // snapshot; wait for the in-flight local/official reads to settle, then issue
    // a genuinely new read. The read itself and its single completion render are
    // shared by the duplicate idle the main process broadcasts.
    function refreshThemesAfterOfficialOperation() {
      if (runtime.officialThemeEndRefresh) return runtime.officialThemeEndRefresh;
      const inFlight = [runtime.themeListPromise, runtime.officialThemePromise].filter(Boolean);
      const refresh = Promise.allSettled(inFlight)
        .then(() => {
          // fetchThemes() resolves on the local scan, but the terminal state lives
          // in the official catalog read it kicks off beside it. Wait for both so
          // the completion render sees the post-operation list.
          const local = fetchThemes();
          const official = runtime.officialThemePromise;
          const pending = official ? [local, official] : [local];
          return Promise.allSettled(pending);
        })
        .then(() => {
          // Clear before the completion render so buttons settle on the fresh
          // list instead of still reading this refresh as an in-flight install.
          if (runtime.officialThemeEndRefresh === refresh) runtime.officialThemeEndRefresh = null;
          if (state.activeTab === "theme") requestRender({ content: true, preserveScroll: true });
        })
        .finally(() => {
          if (runtime.officialThemeEndRefresh === refresh) runtime.officialThemeEndRefresh = null;
        });
      runtime.officialThemeEndRefresh = refresh;
      return refresh;
    }

    // main owns the single official-theme operation; the renderer only mirrors
    // its phase so a Settings reload can never restart or lose a live download.
    function applyOfficialThemeProgress(progress) {
      if (!progress || typeof progress !== "object") return;
      const previousOperation = runtime.officialThemeOperation;
      runtime.officialThemeOperation =
        progress.phase && progress.phase !== "idle" ? progress : null;
      // A Settings reload mid-download loses the install promise that would
      // otherwise refresh the list in its .finally, so the card can stay parked on
      // a stale per-card progress snapshot after the operation ends. Observing the
      // end marks cached snapshots untrusted and, when no in-page install owns the
      // refresh, schedules one. The two back-to-back idle events share that
      // refresh, and the second one no longer looks like another end.
      const hasSnapshot =
        Array.isArray(runtime.officialThemeList) &&
        runtime.officialThemeList.some((theme) => theme && theme.officialThemeProgress);
      const operationEnded =
        runtime.officialThemeOperation === null &&
        (previousOperation !== null ||
          (officialProgressSnapshotsTrusted() && hasSnapshot) ||
          // A Settings page that opened after the last progress event has no
          // mirror and no snapshot yet, but an official read still in flight may
          // carry a pre-idle snapshot. Treat the idle as an observed end so that
          // read's stale snapshot is invalidated and a fresh read is scheduled.
          // An in-flight end refresh already owns that fresh read, so its own
          // read must not count as another end.
          (runtime.officialThemePromise && !runtime.officialThemeEndRefresh));
      if (operationEnded) {
        runtime.officialThemeEndCount += 1;
        if (!runtime.officialThemePendingThemeId) refreshThemesAfterOfficialOperation();
      }
      if (state.activeTab !== "theme") return;
      // Progress events arrive many times per download. A full content render
      // would tear down and rebuild every theme card each time, which drops the
      // CSS hover highlight on whatever card the cursor is over (and the
      // scroll-into-place flicker that comes with it). Let the tab update just
      // its progress rows when it can; fall back to the full render otherwise.
      const activeTab = tabs[state.activeTab];
      if (
        activeTab &&
        typeof activeTab.patchOfficialThemeProgress === "function" &&
        activeTab.patchOfficialThemeProgress()
      ) {
        return;
      }
      requestRender({ content: true, preserveScroll: true });
    }

    function clearTransientStateForChanges(changes) {
      if (!changes || typeof changes !== "object") return;
      for (const key of Object.keys(changes)) {
        state.transientUiState.generalSwitches.delete(key);
      }
      if (Object.hasOwn(changes, "agents")) {
        state.transientUiState.agentSwitches.clear();
      }
      if (Object.hasOwn(changes, "themeOverrides")) {
        state.transientUiState.animMapSwitches.clear();
      }
    }

    function applyChanges(payload) {
      const previousSnapshot = state.snapshot;
      if (payload && payload.snapshot) {
        state.snapshot = payload.snapshot;
      } else if (payload && payload.changes && state.snapshot) {
        state.snapshot = { ...state.snapshot, ...payload.changes };
      }
      if (!state.snapshot) return;
      if (typeof syncDocumentLang === "function") {
        syncDocumentLang(typeof getLang === "function" ? getLang() : state.snapshot.lang);
      }
      syncReducedMotionAttribute(state.snapshot);

      const changes = payload && payload.changes;
      const changeKeys = changes && typeof changes === "object" ? Object.keys(changes) : [];
      if (
        changeKeys.length > 0 &&
        changeKeys.every((key) => RENDERER_INERT_SETTINGS_KEYS.has(key))
      ) {
        return;
      }
      clearTransientStateForChanges(changes);
      const needsAnimOverridesRefresh = !!(
        changes &&
        ("theme" in changes ||
          "themeVariant" in changes ||
          "themeOverrides" in changes ||
          "themeAppearance" in changes)
      );
      if (changes && (Object.hasOwn(changes, "theme") || Object.hasOwn(changes, "themeVariant"))) {
        if (
          runtime.pendingAnimationOverrideEdits &&
          typeof runtime.pendingAnimationOverrideEdits.clear === "function"
        ) {
          runtime.pendingAnimationOverrideEdits.clear();
        }
        if (
          runtime.pendingWideHitboxOverrideEdits &&
          typeof runtime.pendingWideHitboxOverrideEdits.clear === "function"
        ) {
          runtime.pendingWideHitboxOverrideEdits.clear();
        }
        if (
          runtime.pendingAnimationOverrideResets &&
          typeof runtime.pendingAnimationOverrideResets.clear === "function"
        ) {
          runtime.pendingAnimationOverrideResets.clear();
        }
        if (
          state.mountedControls.animOverrideTimingSliders &&
          typeof state.mountedControls.animOverrideTimingSliders.clear === "function"
        ) {
          state.mountedControls.animOverrideTimingSliders.clear();
        }
        if (
          state.mountedControls.animOverrideWideHitboxToggles &&
          typeof state.mountedControls.animOverrideWideHitboxToggles.clear === "function"
        ) {
          state.mountedControls.animOverrideWideHitboxToggles.clear();
        }
        if (
          state.mountedControls.animOverrideStatusControls &&
          typeof state.mountedControls.animOverrideStatusControls.clear === "function"
        ) {
          disposeMountedDisposables("animation-overrides");
          state.mountedControls.animOverrideStatusControls.clear();
        }
      }
      const shouldPreserveAnimOverridesData = !!(
        needsAnimOverridesRefresh &&
        (state.activeTab === "animOverrides" || runtime.assetPicker.state)
      );
      if (needsAnimOverridesRefresh && !shouldPreserveAnimOverridesData) {
        runtime.animationOverridesData = null;
        runtime.animationOverridesError = false;
      }

      const activeTab = tabs[state.activeTab];
      if (
        activeTab &&
        typeof activeTab.patchInPlace === "function" &&
        activeTab.patchInPlace(changes, { previousSnapshot, snapshot: state.snapshot })
      ) {
        return;
      }

      if (changes && "themeOverrides" in changes) {
        if (state.activeTab === "theme") {
          fetchThemes().then(() => {
            requestRender({
              sidebar: true,
              content: true,
              preserveScroll: state.activeTab === "recap",
            });
          });
          return;
        }
        if (state.activeTab === "animOverrides" || runtime.assetPicker.state) {
          Promise.all([fetchAnimationOverridesData(), fetchThemes()]).then(() => {
            normalizeAssetPickerSelection();
            requestRender({
              sidebar: true,
              content: true,
              modal: true,
              preserveScroll: state.activeTab === "recap",
            });
          });
          return;
        }
        // Any other tab that surfaces theme-derived content: full re-render.
        requestRender({
          sidebar: true,
          content: true,
          preserveScroll: state.activeTab === "recap",
        });
        return;
      }

      if (
        needsAnimOverridesRefresh &&
        (state.activeTab === "animOverrides" || runtime.assetPicker.state)
      ) {
        fetchAnimationOverridesData().then(() => {
          normalizeAssetPickerSelection();
          requestRender({
            sidebar: true,
            content: true,
            modal: true,
            preserveScroll: state.activeTab === "recap",
          });
        });
        return;
      }

      if (changes && "theme" in changes && runtime.themeList) {
        runtime.themeList = runtime.themeList.map((theme) => ({
          ...theme,
          active: theme.id === changes.theme,
        }));
      }

      requestRender({
        sidebar: true,
        content: true,
        preserveScroll: state.activeTab === "recap",
      });
    }

    return {
      applyBootstrap,
      applyAgentMetadata,
      applyChanges,
      enterShortcutRecording,
      finishShortcutRecording,
      handleShortcutRecordKey,
      applyShortcutFailures,
      applyOfficialThemeProgress,
      officialProgressSnapshotsTrusted,
      refreshThemesAfterOfficialOperation,
      fetchAgentInstallationHints,
      fetchThemes,
      fetchOfficialThemes,
      fetchAnimationOverridesData,
      applyAnimationPreviewPoster,
      stopAssetPickerPolling,
      closeAssetPicker,
      normalizeAssetPickerSelection,
      translateShortcutError,
    };
  }

  root.ClawdSettingsUiSync = { create };
})(globalThis);
