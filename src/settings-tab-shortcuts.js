"use strict";

(function initSettingsTabShortcuts(root) {
  let state = null;
  let runtime = null;
  let readers = null;
  let helpers = null;
  let ops = null;
  let i18n = null;
  let listenersAttached = false;

  function t(key) {
    return helpers.t(key);
  }

  function getShortcutActionLabel(actionId) {
    const meta = i18n.SHORTCUT_ACTIONS[actionId];
    return meta ? t(meta.labelKey) : actionId;
  }

  function runShortcutAction(action, payload) {
    if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") {
      ops.showToast(t("toastSaveFailed") + "settings API unavailable", { error: true });
      return;
    }
    window.settingsAPI
      .command(action, payload)
      .then((result) => {
        if (!result || result.status !== "ok") {
          const message =
            ops.translateShortcutError(result && result.message) ||
            t("toastSaveFailed") + "unknown error";
          ops.showToast(message, { error: true });
        }
      })
      .catch((err) => {
        ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
      });
  }

  function isShortcutAtDefault(actionId) {
    const meta = i18n.SHORTCUT_ACTIONS && i18n.SHORTCUT_ACTIONS[actionId];
    const defaultAccelerator = meta ? (meta.defaultAccelerator ?? null) : null;
    const current = readers.getShortcutValue(actionId);
    if (defaultAccelerator === null) return current === null;
    if (current === null) return false;
    if (typeof i18n.acceleratorsConflict === "function") {
      return i18n.acceleratorsConflict(current, defaultAccelerator, { isMac: i18n.IS_MAC });
    }
    return current === defaultAccelerator;
  }

  function buildShortcutRow(actionId) {
    const row = document.createElement("div");
    row.className = "row shortcut-row";
    row.dataset.shortcutActionId = actionId;
    const isRecording = state.shortcutRecordingActionId === actionId;
    if (isRecording) {
      row.tabIndex = -1;
      row.setAttribute("data-settings-focus-key", `shortcut:recording:${actionId}`);
    }

    const textWrap = document.createElement("div");
    textWrap.className = "row-text";
    const label = document.createElement("span");
    label.className = "row-label";
    label.textContent = getShortcutActionLabel(actionId);
    textWrap.appendChild(label);

    const status = document.createElement("span");
    status.className = "row-desc";
    const failure = runtime.shortcutFailures && runtime.shortcutFailures[actionId];
    if (isRecording) {
      if (state.shortcutRecordingError) {
        status.classList.add("shortcut-status-recording");
        status.textContent = state.shortcutRecordingError;
      } else {
        status.textContent = "";
      }
    } else if (failure) {
      status.classList.add("shortcut-status-warning");
      status.textContent = t("shortcutErrorRegistrationFailed");
    } else {
      status.textContent = "";
    }
    textWrap.appendChild(status);
    row.appendChild(textWrap);

    const control = document.createElement("div");
    control.className = "row-control shortcut-row-control";
    const value = document.createElement("div");
    value.className = "shortcut-value";
    if (!readers.getShortcutValue(actionId)) value.classList.add("unassigned");
    if (isRecording) value.classList.add("recording");
    if (isRecording) {
      const partial =
        state.shortcutRecordingPartial.length > 0
          ? i18n.formatAcceleratorPartial(state.shortcutRecordingPartial, { isMac: i18n.IS_MAC })
          : "";
      value.textContent = partial || t("shortcutRecordingHint");
    } else {
      value.textContent = i18n.formatAcceleratorLabel(readers.getShortcutValue(actionId), {
        isMac: i18n.IS_MAC,
        unassignedLabel: t("shortcutUnassigned"),
      });
    }
    control.appendChild(value);

    if (failure && !isRecording) {
      const warning = document.createElement("span");
      warning.className = "shortcut-warning";
      warning.textContent = "⚠";
      warning.title = t("shortcutErrorRegistrationFailed");
      control.appendChild(warning);
    }

    const anyRecording = !!state.shortcutRecordingActionId;
    const actionLabel = getShortcutActionLabel(actionId);
    const changeLabel = t("shortcutRecordButton");
    const clearLabel = t("shortcutClearButton");
    const resetLabel = t("shortcutResetButton");
    const changeFocusKey = `shortcut:${actionId}:change`;
    const isDefault = isShortcutAtDefault(actionId);
    control.appendChild(
      helpers.buildShortcutButton(changeLabel, () => ops.enterShortcutRecording(actionId), {
        disabled: anyRecording,
        ariaLabel: i18n.formatShortcutButtonAriaLabel(changeLabel, actionLabel),
        focusKey: changeFocusKey,
      })
    );
    control.appendChild(
      helpers.buildShortcutButton(
        clearLabel,
        () => runShortcutAction("registerShortcut", { actionId, accelerator: null }),
        {
          disabled: anyRecording || readers.getShortcutValue(actionId) === null,
          ariaLabel: i18n.formatShortcutButtonAriaLabel(clearLabel, actionLabel),
          focusKey: `shortcut:${actionId}:clear`,
          focusFallbackKey: changeFocusKey,
        }
      )
    );
    control.appendChild(
      helpers.buildShortcutButton(
        resetLabel,
        () => runShortcutAction("resetShortcut", { actionId }),
        {
          disabled: anyRecording || isDefault,
          ariaLabel: i18n.formatShortcutButtonAriaLabel(resetLabel, actionLabel),
          focusKey: `shortcut:${actionId}:reset`,
          focusFallbackKey: changeFocusKey,
        }
      )
    );

    row.appendChild(control);
    return row;
  }

  function confirmResetAllShortcuts() {
    if (typeof helpers.showSettingsConfirmModal !== "function") {
      runShortcutAction("resetAllShortcuts", null);
      return;
    }
    helpers
      .showSettingsConfirmModal({
        title: t("shortcutResetAllConfirmTitle"),
        detail: t("shortcutResetAllConfirmMessage"),
        actions: [
          {
            id: "cancel",
            label: t("shortcutResetAllCancel"),
            tone: "neutral",
            defaultFocus: true,
          },
          {
            id: "confirm",
            label: t("shortcutResetAllButton"),
            tone: "danger",
          },
        ],
      })
      .then((actionId) => {
        if (actionId === "confirm") runShortcutAction("resetAllShortcuts", null);
      })
      .catch(() => {});
  }

  function render(parent) {
    const h1 = document.createElement("h1");
    h1.textContent = t("shortcutsTitle");
    parent.appendChild(h1);

    const subtitle = document.createElement("p");
    subtitle.className = "subtitle";
    subtitle.textContent = t("shortcutsSubtitle");
    parent.appendChild(subtitle);

    // Platform-gated actions (Dashboard quick select is macOS/Windows only)
    // are absent from the list entirely — no disabled row, no placeholder.
    const actionIds = i18n.SUPPORTED_SHORTCUT_ACTION_IDS || i18n.SHORTCUT_ACTION_IDS;
    const allAtDefault = actionIds.every((actionId) => isShortcutAtDefault(actionId));

    const head = document.createElement("div");
    head.className = "shortcuts-head";
    head.appendChild(document.createElement("div"));
    head.appendChild(
      helpers.buildShortcutButton(t("shortcutResetAllButton"), confirmResetAllShortcuts, {
        disabled: !!state.shortcutRecordingActionId || allAtDefault,
        focusKey: "shortcut:reset-all",
      })
    );
    parent.appendChild(head);

    const editableRows = actionIds.map((actionId) => buildShortcutRow(actionId));
    parent.appendChild(helpers.buildSection(t("shortcutsEditableSectionTitle"), editableRows));

    const clickPetLabel = t("shortcutClickPet");
    const modifierClickLabel = `${i18n.IS_MAC ? "⌘" : "Ctrl"} + ${clickPetLabel}`;
    const builtinRows = [
      buildFixedKeyRow("shortcutLabelBubbleNextOption", "Tab / ↓"),
      buildFixedKeyRow("shortcutLabelBubblePrevOption", "Shift+Tab / ↑"),
      buildFixedKeyRow("shortcutLabelBubbleToggleOption", "Space"),
      buildFixedKeyRow("shortcutLabelBubbleSubmit", "Enter"),
      buildFixedKeyRow("shortcutLabelPetReveal", clickPetLabel),
      buildFixedKeyRow("shortcutLabelOpenDashboard", modifierClickLabel),
    ];
    parent.appendChild(helpers.buildSection(t("shortcutsBuiltinSectionTitle"), builtinRows));
  }

  // Read-only row for built-in keys and gestures that aren't customizable.
  function buildFixedKeyRow(labelKey, keysText) {
    const row = document.createElement("div");
    row.className = "row shortcut-row shortcut-row-fixed";

    const textWrap = document.createElement("div");
    textWrap.className = "row-text";
    const label = document.createElement("span");
    label.className = "row-label";
    label.textContent = t(labelKey);
    textWrap.appendChild(label);
    row.appendChild(textWrap);

    const control = document.createElement("div");
    control.className = "row-control shortcut-row-control";
    const value = document.createElement("div");
    value.className = "shortcut-value";
    value.textContent = keysText;
    control.appendChild(value);

    row.appendChild(control);
    row.title = t("shortcutBuiltinKeyTooltip");
    return row;
  }

  function attachGlobalListeners() {
    if (listenersAttached) return;
    window.addEventListener("blur", () => {
      if (state.shortcutRecordingActionId) ops.finishShortcutRecording();
    });

    document.addEventListener("mousedown", (event) => {
      if (!state.shortcutRecordingActionId) return;
      const target = event.target;
      const row =
        target && typeof target.closest === "function"
          ? target.closest("[data-shortcut-action-id]")
          : null;
      if (row && row.dataset.shortcutActionId === state.shortcutRecordingActionId) return;
      ops.finishShortcutRecording();
    });
    listenersAttached = true;
  }

  function init(core) {
    state = core.state;
    runtime = core.runtime;
    readers = core.readers;
    helpers = core.helpers;
    ops = core.ops;
    i18n = core.i18n;
    attachGlobalListeners();
    core.tabs.shortcuts = {
      render,
    };
  }

  root.ClawdSettingsTabShortcuts = { init };
})(globalThis);
