"use strict";

// Renderer for the first-run onboarding tutorial window (tutorial.html). Receives
// a state payload from main (i18n, language list, product icon, detected
// agents, shortcuts), draws a 5-step wizard, and routes selected
// actions back through window.tutorialAPI. No inline scripts (CSP).

(function () {
  const api = window.tutorialAPI || {};

  const STEPS = ["welcome", "agents", "shortcuts", "features", "done"];
  let STATE = {
    i18n: {},
    lang: "en",
    langs: [],
    heroSrc: "",
    doneHeroSvg: "",
    platform: "",
    agents: { install: [], cleanup: [], active: [] },
    shortcuts: [],
  };
  let step = 0;
  // agentIds with an in-flight connect/disconnect action, so we can show a
  // scoped busy state and block double-clicks.
  const busy = new Set();
  const selected = { install: new Set(), cleanup: new Set() };
  const knownSelectableIds = { install: new Set(), cleanup: new Set() };
  let agentNotice = null;
  let connectingAgents = false;
  let shortcutRecordingActionId = null;
  let shortcutRecordingPartial = [];
  let shortcutRecordingError = "";
  let shortcutSavingActionId = null;
  let shortcutFeedback = null;

  const shortcutActions = window.ClawdShortcutActions || {};
  const languagePickerApi = window.ClawdLanguagePicker || {};
  const bootstrapShell = window.ClawdBootstrapShell || null;
  let languagePickerControl = null;
  let bootstrapInFlight = false;
  let bootstrapRequestId = 0;
  let hasLoadedState = false;

  // Native language names — never translated, so a user who can't read the
  // current UI language can still find their own.
  const LANG_LABELS = {
    en: "English",
    zh: "简体中文",
    "zh-TW": "繁體中文",
    ko: "한국어",
    ja: "日本語",
    "pt-BR": "Português (Brasil)",
    es: "Español",
  };

  // Fallback mark only used if main couldn't read the icon file.
  const FALLBACK_ICON = '<span class="hero-fallback" aria-hidden="true">&lt;&gt;</span>';

  function i18n(key, fallback) {
    const v = STATE.i18n && STATE.i18n[key];
    return typeof v === "string" && v.length ? v : fallback;
  }

  function el(tag, props, ...kids) {
    const n = document.createElement(tag);
    const p = props || {};
    for (const k of Object.keys(p)) {
      const v = p[k];
      if (v == null) continue;
      if (k === "class") n.className = v;
      else if (k === "html") n.innerHTML = v;
      else if (k.slice(0, 2) === "on" && typeof v === "function")
        n.addEventListener(k.slice(2).toLowerCase(), v);
      else n.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      n.appendChild(typeof kid === "string" ? document.createTextNode(kid) : kid);
    }
    return n;
  }

  function agentLabel(a) {
    return (a && (a.label || a.agentId)) || "";
  }

  function normalizeState(s) {
    const out = s && typeof s === "object" ? s : {};
    out.i18n = out.i18n || {};
    out.langs = out.langs || [];
    out.heroSrc = typeof out.heroSrc === "string" ? out.heroSrc : "";
    out.doneHeroSvg = typeof out.doneHeroSvg === "string" ? out.doneHeroSvg : "";
    out.agents = out.agents || { install: [], cleanup: [], active: [] };
    out.agents.install = out.agents.install || [];
    out.agents.cleanup = out.agents.cleanup || [];
    out.agents.active = out.agents.active || [];
    out.shortcuts = out.shortcuts || [];
    return out;
  }

  function focusElement(node) {
    if (!node || typeof node.focus !== "function") return false;
    try {
      node.focus({ preventScroll: true });
    } catch {
      try {
        node.focus();
      } catch {
        return false;
      }
    }
    return true;
  }

  function findDescendant(root, predicate) {
    if (!root) return null;
    if (predicate(root)) return root;
    const kids = root.children || [];
    for (let i = 0; i < kids.length; i++) {
      const match = findDescendant(kids[i], predicate);
      if (match) return match;
    }
    return null;
  }

  function isFocusableControl(node) {
    if (!node || typeof node.focus !== "function") return false;
    if (node.disabled === true) return false;
    if (typeof node.getAttribute === "function" && node.getAttribute("disabled") !== null) {
      return false;
    }
    return true;
  }

  function findElementByFocusKey(focusKey) {
    if (!focusKey) return null;
    const matchesKey = (node) =>
      typeof node.getAttribute === "function" && node.getAttribute("data-focus-key") === focusKey;
    return (
      findDescendant(document.getElementById("body"), matchesKey) ||
      findDescendant(document.getElementById("footer"), matchesKey)
    );
  }

  function findStepHeading() {
    const body = document.getElementById("body");
    if (!body) return null;
    return findDescendant(body, (node) => node.tagName === "H1");
  }

  function announceStepHeading(heading) {
    const announcer = window.ClawdLiveAnnouncer;
    const text =
      heading && typeof heading.textContent === "string" ? heading.textContent.trim() : "";
    if (text && announcer && typeof announcer.announce === "function") {
      announcer.announce(text, { priority: "polite" });
    }
  }

  function resolveFocusTarget(focusKey) {
    const exact = findElementByFocusKey(focusKey);
    if (isFocusableControl(exact)) return exact;
    const shortcutMatch = /^shortcut:([^:]+):/.exec(String(focusKey || ""));
    if (shortcutMatch) {
      const actionId = shortcutMatch[1];
      const changeBtn = findElementByFocusKey("shortcut:" + actionId + ":change");
      if (isFocusableControl(changeBtn)) return changeBtn;
      const resetBtn = findElementByFocusKey("shortcut:" + actionId + ":reset");
      if (isFocusableControl(resetBtn)) return resetBtn;
      const rowNode = findElementByFocusKey("shortcut:" + actionId + ":row");
      if (isFocusableControl(rowNode)) return rowNode;
    }
    const heading = findStepHeading();
    return isFocusableControl(heading) ? heading : null;
  }

  function formatShortcutBtnAriaLabel(buttonLabel, actionLabel) {
    if (typeof shortcutActions.formatShortcutButtonAriaLabel === "function") {
      return shortcutActions.formatShortcutButtonAriaLabel(buttonLabel, actionLabel);
    }
    const buttonText = typeof buttonLabel === "string" ? buttonLabel.trim() : "";
    const actionText = typeof actionLabel === "string" ? actionLabel.trim() : "";
    if (!buttonText) return actionText;
    if (!actionText) return buttonText;
    return buttonText + ": " + actionText;
  }

  function setStep(n) {
    step = Math.max(0, Math.min(STEPS.length - 1, n));
    render({ focusStepHeading: true });
  }

  function finish() {
    try {
      if (api.finish) api.finish();
    } catch (_) {}
  }

  // ── Agent batch actions (selected, immediate, visible) ──
  function reconcileSelection(kind, list) {
    const live = new Set();
    for (const a of list || []) {
      if (!a || !a.agentId) continue;
      live.add(a.agentId);
      // New install recommendations are selected by default. Cleanup is safer
      // as explicit opt-in because detector misses can happen.
      if (!knownSelectableIds[kind].has(a.agentId)) {
        knownSelectableIds[kind].add(a.agentId);
        // Enabling a detected tool is low risk, so preselect it. Cleanup can
        // break an existing integration if detection missed a nonstandard
        // install path, so make the user explicitly opt in.
        if (kind === "install") selected[kind].add(a.agentId);
      }
    }
    for (const id of Array.from(knownSelectableIds[kind])) {
      if (!live.has(id)) knownSelectableIds[kind].delete(id);
    }
    for (const id of Array.from(selected[kind])) {
      if (!live.has(id)) selected[kind].delete(id);
    }
  }

  function selectedIds(kind) {
    const list = kind === "cleanup" ? STATE.agents.cleanup : STATE.agents.install;
    return (list || []).map((a) => a && a.agentId).filter((id) => id && selected[kind].has(id));
  }

  function setAgentNotice(kind, tone, key, fallback, values) {
    let text = i18n(key, fallback);
    const repl = values || {};
    for (const k of Object.keys(repl)) {
      text = text.replace(new RegExp("\\{" + k + "\\}", "g"), String(repl[k]));
    }
    agentNotice = { kind, tone, text };
    const announcer = window.ClawdLiveAnnouncer;
    if (announcer && typeof announcer.announce === "function") {
      announcer.announce(text, { priority: tone === "error" ? "assertive" : "polite" });
    }
  }

  async function runAgentBatch(kind) {
    const ids = selectedIds(kind);
    if (!ids.length) {
      setAgentNotice(kind, "warn", "tutorialAgentsSelectNone", "Select at least one item first.");
      render();
      return null;
    }
    if (ids.some((id) => busy.has(id))) return null;

    agentNotice = null;
    for (const id of ids) busy.add(id);
    const busyAnnouncer = window.ClawdLiveAnnouncer;
    if (busyAnnouncer && typeof busyAnnouncer.announce === "function") {
      busyAnnouncer.announce(i18n("tutorialWorking", "Working…"), { priority: "polite" });
    }
    render();

    let ok = 0;
    let failed = 0;
    let firstError = "";
    try {
      for (const id of ids) {
        let result = null;
        try {
          result =
            kind === "cleanup"
              ? api.uninstallAgent
                ? await api.uninstallAgent(id)
                : {
                    status: "error",
                    message: i18n(
                      "tutorialAgentsUnavailable",
                      "This action is currently unavailable."
                    ),
                  }
              : api.installAgent
                ? await api.installAgent(id)
                : {
                    status: "error",
                    message: i18n(
                      "tutorialAgentsUnavailable",
                      "This action is currently unavailable."
                    ),
                  };
        } catch (err) {
          console.warn("tutorial agent batch failed:", err);
          result = {
            status: "error",
            message: i18n("tutorialUnknownError", "Something went wrong. Please try again."),
          };
        }
        if (result && result.status === "ok") {
          ok++;
        } else {
          failed++;
          if (!firstError) {
            firstError =
              (result && result.message) ||
              i18n("tutorialUnknownError", "Something went wrong. Please try again.");
          }
        }
      }
      if (failed > 0) {
        setAgentNotice(
          kind,
          "error",
          "tutorialAgentsActionFailed",
          "Could not update every selected item: {message}",
          { message: firstError || "unknown error" }
        );
      } else if (kind === "cleanup") {
        setAgentNotice(
          kind,
          "ok",
          "tutorialAgentsCleanupDone",
          "Done. The selected Clawd connections were disconnected.",
          { count: ok }
        );
      } else {
        setAgentNotice(
          kind,
          "ok",
          "tutorialAgentsInstallDone",
          "Done. Clawd is listening to the selected tools.",
          { count: ok }
        );
      }
      return { ok, failed };
    } finally {
      for (const id of ids) busy.delete(id);
      render();
    }
  }

  // ── Hero art ──
  function heroNode(cls, kind) {
    const wrap = el("div", { class: cls || "hero-art" });
    if (kind === "done" && STATE.doneHeroSvg && STATE.doneHeroSvg.length) {
      wrap.innerHTML = STATE.doneHeroSvg;
    } else if (STATE.heroSrc && STATE.heroSrc.length) {
      wrap.appendChild(el("img", { class: "hero-icon", src: STATE.heroSrc, alt: "" }));
    } else {
      wrap.innerHTML = FALLBACK_ICON;
    }
    return wrap;
  }

  // ── Step renderers ──

  function renderLangPicker() {
    const langs = STATE.langs && STATE.langs.length ? STATE.langs : ["en"];
    const row = el("div", { class: "lang-picker" });
    row.appendChild(
      el("span", { class: "lang-label" }, i18n("tutorialWelcomeLangLabel", "Language"))
    );
    if (typeof languagePickerApi.createLanguagePicker !== "function") {
      throw new Error("language-picker.js failed to load before tutorial-renderer.js");
    }
    languagePickerControl = languagePickerApi.createLanguagePicker({
      value: STATE.lang,
      options: langs.map((code) => ({ value: code, label: LANG_LABELS[code] || code, lang: code })),
      ariaLabel: i18n("tutorialWelcomeLangLabel", "Language"),
      onChange: (next) => {
        if (typeof api.setLang !== "function") return false;
        try {
          return api.setLang(next);
        } catch (err) {
          console.warn("tutorial: set language failed:", err && err.message);
          return false;
        }
      },
    });
    const trigger =
      languagePickerControl.element &&
      typeof languagePickerControl.element.querySelector === "function"
        ? languagePickerControl.element.querySelector(".language-picker-trigger")
        : null;
    if (trigger && typeof trigger.setAttribute === "function") {
      trigger.setAttribute("data-focus-key", "welcome:lang");
    }
    row.appendChild(languagePickerControl.element);
    return row;
  }

  function renderWelcome() {
    const wrap = el("div", { class: "welcome" });
    wrap.appendChild(heroNode("hero-art hero-lg"));
    wrap.appendChild(
      el(
        "h1",
        { class: "step-title", tabindex: "-1" },
        i18n("tutorialWelcomeTitle", "Welcome to Clawd on Desk")
      )
    );
    wrap.appendChild(
      el(
        "p",
        { class: "step-sub" },
        i18n(
          "tutorialWelcomeBody",
          "Clawd follows the AI tools you choose, then reacts on your desktop when they work, wait for approval, or finish."
        )
      )
    );
    wrap.appendChild(renderLangPicker());
    return wrap;
  }

  function inlineLink(label, onClick, focusKey) {
    return el(
      "button",
      {
        type: "button",
        class: "inline-link",
        "data-focus-key": focusKey || null,
        onclick: onClick,
      },
      label
    );
  }

  function statusBadge(kind) {
    if (kind === "active")
      return el("span", { class: "ag-tag ok" }, i18n("tutorialAgentsActiveTag", "On"));
    if (kind === "install")
      return el("span", { class: "ag-tag info" }, i18n("tutorialAgentsInstallTag", "Found"));
    return el("span", { class: "ag-tag warn" }, i18n("tutorialAgentsCleanupTag", "Tool not found"));
  }

  function rowDesc(kind) {
    if (kind === "active")
      return i18n("tutorialAgentsActiveRowDesc", "Clawd can listen when this tool sends activity.");
    if (kind === "install")
      return i18n(
        "tutorialAgentsInstallRowDesc",
        "Found on this computer. Let Clawd follow its activity."
      );
    return i18n(
      "tutorialAgentsCleanupRowDesc",
      "A Clawd connection exists, but the tool was not found."
    );
  }

  function agentAvatar(a, kind) {
    const avatar = el("span", { class: "ag-avatar " + kind });
    const iconUrl = a && typeof a.iconUrl === "string" ? a.iconUrl : "";
    const fallbackUrl = typeof STATE.heroSrc === "string" ? STATE.heroSrc : "";
    let showingFallback = !iconUrl;
    const initialUrl = iconUrl || fallbackUrl;

    if (!initialUrl) {
      avatar.classList.add("fallback");
      return avatar;
    }

    const image = el("img", {
      class: "ag-avatar-icon",
      src: initialUrl,
      alt: "",
      draggable: "false",
    });
    image.addEventListener("error", () => {
      if (!showingFallback && fallbackUrl && fallbackUrl !== iconUrl) {
        showingFallback = true;
        image.setAttribute("src", fallbackUrl);
        return;
      }
      image.setAttribute("hidden", "");
      avatar.classList.add("fallback");
    });
    avatar.appendChild(image);
    return avatar;
  }

  function selectableAgentRow(a, kind) {
    const id = a.agentId;
    const isBusy = busy.has(id);
    const checkbox = el("input", {
      type: "checkbox",
      class: "ag-check",
      "data-focus-key": "agent:" + kind + ":" + id,
      checked: selected[kind].has(id) ? "" : null,
      disabled: isBusy ? "" : null,
      onchange: (e) => {
        if (e.target.checked) selected[kind].add(id);
        else selected[kind].delete(id);
        agentNotice = null;
        render();
      },
    });
    const row = el(
      "label",
      { class: "ag-row selectable " + kind },
      checkbox,
      agentAvatar(a, kind),
      el(
        "span",
        { class: "ag-main" },
        el(
          "span",
          { class: "ag-titleline" },
          el("span", { class: "ag-name" }, agentLabel(a)),
          statusBadge(kind)
        ),
        el("span", { class: "ag-desc" }, rowDesc(kind))
      )
    );
    if (isBusy)
      row.appendChild(el("span", { class: "ag-row-busy" }, i18n("tutorialWorking", "Working…")));
    return row;
  }

  function activeAgentRow(a) {
    return el(
      "div",
      { class: "ag-row active" },
      el("span", { class: "ag-ok", html: "&#10003;" }),
      agentAvatar(a, "active"),
      el(
        "span",
        { class: "ag-main" },
        el(
          "span",
          { class: "ag-titleline" },
          el("span", { class: "ag-name" }, agentLabel(a)),
          statusBadge("active")
        ),
        el("span", { class: "ag-desc" }, rowDesc("active"))
      )
    );
  }

  function activeAgentNoticeNode() {
    if (!agentNotice || !agentNotice.text) return null;
    return el("div", { class: "ag-notice " + agentNotice.tone }, agentNotice.text);
  }

  function actionPanel(
    kind,
    entries,
    labelKey,
    labelFb,
    descKey,
    descFb,
    actionKey,
    actionFb,
    busyFb
  ) {
    const count = selectedIds(kind).length;
    const isBusy = entries.some((a) => a && busy.has(a.agentId));
    const headChildren = [
      el(
        "div",
        { class: "ag-panel-copy" },
        el("h2", { class: "ag-panel-title" }, i18n(labelKey, labelFb)),
        el("p", { class: "ag-panel-desc" }, i18n(descKey, descFb))
      ),
    ];
    if (actionKey) {
      headChildren.push(
        el(
          "button",
          {
            class: "ag-panel-action " + kind,
            "data-focus-key": "agent-panel-action:" + kind,
            disabled: isBusy || busy.size > 0 || count === 0 ? "" : null,
            onclick: () => runAgentBatch(kind),
          },
          isBusy ? busyFb : i18n(actionKey, actionFb)
        )
      );
    }
    const panel = el(
      "section",
      { class: "ag-panel " + kind },
      el("div", { class: "ag-panel-head" }, headChildren)
    );
    for (const a of entries) panel.appendChild(selectableAgentRow(a, kind));
    return panel;
  }

  function renderAgents() {
    const ag = STATE.agents;
    const wrap = el("div", {});
    wrap.appendChild(
      el(
        "h1",
        { class: "step-title", tabindex: "-1" },
        i18n("tutorialAgentsTitle", "Let Clawd follow your AI tools")
      )
    );
    wrap.appendChild(
      el(
        "p",
        { class: "step-sub" },
        i18n(
          "tutorialAgentsSub",
          "This only changes Clawd's connection. It won't install or remove the tools themselves."
        )
      )
    );
    const notice = activeAgentNoticeNode();
    if (notice) wrap.appendChild(notice);

    const hasAny = ag.active.length || ag.install.length || ag.cleanup.length;
    if (!hasAny) {
      wrap.appendChild(
        el(
          "div",
          { class: "empty-note" },
          i18n(
            "tutorialAgentsEmpty",
            "No agents detected yet. You can connect them anytime in Settings → AI Coding Tools."
          )
        )
      );
      wrap.appendChild(
        el(
          "div",
          { style: "margin-top:12px" },
          inlineLink(
            i18n("tutorialAgentsOpenSettings", "Open Settings → AI Coding Tools"),
            () => api.openSettingsTab && api.openSettingsTab("agents"),
            "agents-open-settings"
          )
        )
      );
      return wrap;
    }

    // Actionable recommendations first (enable, then cleanup), confirmation last.
    if (ag.install.length) {
      wrap.appendChild(
        actionPanel(
          "install",
          ag.install,
          "tutorialAgentsInstallLabel",
          "Recommended to enable",
          "tutorialAgentsInstallDesc",
          "Clawd found these tools on this computer. Select the ones it should follow, then continue."
        )
      );
    }
    if (ag.cleanup.length) {
      wrap.appendChild(
        actionPanel(
          "cleanup",
          ag.cleanup,
          "tutorialAgentsCleanupLabel",
          "Recommended cleanup",
          "tutorialAgentsCleanupDesc",
          "These Clawd connections still exist, but the tools were not found. Disconnect the ones you no longer use.",
          "tutorialAgentsCleanupAction",
          "Disconnect selected",
          i18n("tutorialAgentsDisconnectingSelected", "Disconnecting…")
        )
      );
    }
    if (ag.active.length) {
      const panel = el(
        "section",
        { class: "ag-panel active" },
        el(
          "div",
          { class: "ag-panel-head" },
          el(
            "div",
            { class: "ag-panel-copy" },
            el("h2", { class: "ag-panel-title" }, i18n("tutorialAgentsActiveLabel", "Already on")),
            el(
              "p",
              { class: "ag-panel-desc" },
              i18n("tutorialAgentsActiveDesc", "Clawd is set up to listen to these tools.")
            )
          )
        )
      );
      for (const a of ag.active) panel.appendChild(activeAgentRow(a));
      wrap.appendChild(panel);
    }
    return wrap;
  }

  function formatAccel(accel) {
    if (typeof accel !== "string" || !accel) return [];
    return accel.split("+").map((tokenRaw) => {
      const token = tokenRaw.trim();
      if (token === "CommandOrControl" || token === "CmdOrCtrl") return "Ctrl/⌘";
      if (token === "Command" || token === "Cmd" || token === "Meta") return "⌘";
      if (token === "Control" || token === "Ctrl") return "Ctrl";
      if (token === "Alt" || token === "Option") return "Alt";
      return token;
    });
  }

  function isMac() {
    return STATE.platform === "darwin";
  }

  function shortcutMeta(actionId) {
    const actions = shortcutActions.SHORTCUT_ACTIONS || {};
    return actions[actionId] || {};
  }

  function shortcutLabel(actionId, fallback) {
    const meta = shortcutMeta(actionId);
    return i18n(meta.labelKey, fallback || actionId);
  }

  function defaultEditableShortcuts() {
    const ids = ["togglePet", "permissionAllow", "permissionDeny"];
    return ids.map((id) => {
      const meta = shortcutMeta(id);
      return {
        id,
        label: shortcutLabel(id),
        accelerator: meta.defaultAccelerator,
        defaultAccelerator: meta.defaultAccelerator,
        persistent: !!meta.persistent,
      };
    });
  }

  function editableShortcuts() {
    return STATE.shortcuts && STATE.shortcuts.length ? STATE.shortcuts : defaultEditableShortcuts();
  }

  function formatShortcutValue(accelerator) {
    const unassigned = i18n("shortcutUnassigned", "— unassigned —");
    if (shortcutActions.formatAcceleratorLabel) {
      return shortcutActions.formatAcceleratorLabel(accelerator, {
        isMac: isMac(),
        unassignedLabel: unassigned,
      });
    }
    if (!accelerator) return unassigned;
    return formatAccel(accelerator).join("+");
  }

  function translateShortcutError(message) {
    if (!message) return "";
    const conflictMatch = /^conflict: already bound to (.+)$/.exec(message);
    if (conflictMatch) {
      const otherId = conflictMatch[1];
      return i18n("shortcutErrorConflict", "Conflict with {other}. Try another key.").replace(
        "{other}",
        shortcutLabel(otherId, otherId)
      );
    }
    if (message === "reserved accelerator") {
      return i18n("shortcutErrorReserved", "That shortcut is reserved. Try another key.");
    }
    if (message === "invalid accelerator format") {
      return i18n("shortcutErrorInvalid", "That shortcut is not valid.");
    }
    if (message === "must include modifier") {
      return i18n("shortcutErrorNeedsModifier", "Use at least one modifier key.");
    }
    if (
      message.includes("unregister of old accelerator failed") ||
      message.includes("system conflict")
    ) {
      return i18n("shortcutErrorSystemConflict", "Already in use by system or another app.");
    }
    return message;
  }

  function finishShortcutRecording({ restoreFocus = false } = {}) {
    const previousActionId = shortcutRecordingActionId;
    shortcutRecordingActionId = null;
    shortcutRecordingPartial = [];
    shortcutRecordingError = "";
    render(
      restoreFocus && previousActionId
        ? { focusKey: "shortcut:" + previousActionId + ":change" }
        : undefined
    );
  }

  function announceShortcutStatus(text, priority) {
    if (!text) return;
    const announcer = window.ClawdLiveAnnouncer;
    if (announcer && typeof announcer.announce === "function") {
      announcer.announce(text, { priority: priority === "assertive" ? "assertive" : "polite" });
    }
  }

  function beginShortcutRecording(actionId) {
    if (shortcutSavingActionId) return;
    shortcutRecordingActionId = actionId;
    shortcutRecordingPartial = [];
    shortcutRecordingError = "";
    shortcutFeedback = null;
    announceShortcutStatus(
      i18n("shortcutPressPrompt", "Press new shortcut… Esc to cancel"),
      "polite"
    );
    render({ focusKey: "shortcut:" + actionId + ":change" });
  }

  async function handleShortcutCommit(actionId, accelerator) {
    if (!api.registerShortcut) {
      shortcutRecordingError = i18n(
        "tutorialShortcutUnavailable",
        "Shortcuts cannot be changed right now."
      );
      announceShortcutStatus(shortcutRecordingError, "assertive");
      render({ focusKey: "shortcut:" + actionId + ":row" });
      return;
    }
    shortcutSavingActionId = actionId;
    shortcutRecordingError = "";
    render({ focusKey: "shortcut:" + actionId + ":row" });
    try {
      const result = await api.registerShortcut({ actionId, accelerator });
      if (result && result.status === "ok") {
        const savedText = i18n("shortcutToastSaved", "Saved.");
        shortcutFeedback = {
          actionId,
          tone: "ok",
          text: savedText,
        };
        shortcutRecordingActionId = null;
        shortcutRecordingPartial = [];
        shortcutRecordingError = "";
        announceShortcutStatus(savedText, "polite");
        return;
      }
      shortcutRecordingError = translateShortcutError(result && result.message);
      announceShortcutStatus(shortcutRecordingError, "assertive");
    } catch (err) {
      console.warn("tutorial shortcut commit failed:", err);
      shortcutRecordingError = i18n(
        "tutorialUnknownError",
        "Something went wrong. Please try again."
      );
      announceShortcutStatus(shortcutRecordingError, "assertive");
    } finally {
      shortcutSavingActionId = null;
      render({
        focusKey: shortcutRecordingActionId
          ? "shortcut:" + actionId + ":row"
          : "shortcut:" + actionId + ":change",
      });
    }
  }

  function handleShortcutRecordKey(event) {
    if (!shortcutRecordingActionId) return;
    event.preventDefault();
    event.stopPropagation();
    if (shortcutSavingActionId) return;
    if (!shortcutActions.buildAcceleratorFromEvent) {
      shortcutRecordingError = i18n(
        "tutorialShortcutUnavailable",
        "Shortcuts cannot be changed right now."
      );
      announceShortcutStatus(shortcutRecordingError, "assertive");
      render();
      return;
    }
    const built = shortcutActions.buildAcceleratorFromEvent(event, { isMac: isMac() });
    if (!built) return;
    if (built.action === "pending") {
      shortcutRecordingPartial = Array.isArray(built.modifiers) ? built.modifiers : [];
      shortcutRecordingError = "";
      render();
      return;
    }
    if (built.action === "cancel") {
      finishShortcutRecording({ restoreFocus: true });
      return;
    }
    if (built.action === "reject") {
      shortcutRecordingPartial = [];
      shortcutRecordingError = translateShortcutError(built.reason);
      announceShortcutStatus(shortcutRecordingError, "assertive");
      render();
      return;
    }
    if (built.action === "commit") {
      handleShortcutCommit(shortcutRecordingActionId, built.accelerator);
    }
  }

  async function resetShortcut(actionId) {
    if (!api.resetShortcut || shortcutRecordingActionId || shortcutSavingActionId) return;
    shortcutFeedback = null;
    shortcutSavingActionId = actionId;
    render({ focusKey: "shortcut:" + actionId + ":row" });
    try {
      const result = await api.resetShortcut({ actionId });
      if (result && result.status === "ok") {
        const savedText = i18n("shortcutToastSaved", "Saved.");
        shortcutFeedback = {
          actionId,
          tone: "ok",
          text: savedText,
        };
        announceShortcutStatus(savedText, "polite");
      } else {
        const errText = translateShortcutError(result && result.message);
        shortcutFeedback = {
          actionId,
          tone: "error",
          text: errText,
        };
        announceShortcutStatus(errText, "assertive");
      }
    } catch (err) {
      console.warn("tutorial shortcut reset failed:", err);
      const errText = i18n("tutorialUnknownError", "Something went wrong. Please try again.");
      shortcutFeedback = {
        actionId,
        tone: "error",
        text: errText,
      };
      announceShortcutStatus(errText, "assertive");
    } finally {
      shortcutSavingActionId = null;
      render({ focusKey: "shortcut:" + actionId + ":reset" });
    }
  }

  function shortcutValueNode(text) {
    return el("span", { class: "shortcut-value-pill" }, text);
  }

  function fixedKeyNode(keysText) {
    const keys = el("span", { class: "keys fixed-keys" });
    for (const part of String(keysText || "")
      .split(/\s*\/\s*/)
      .filter(Boolean)) {
      keys.appendChild(el("span", { class: "kbd" }, part));
    }
    return keys;
  }

  function renderEditableShortcutRow(item) {
    const actionId = item.id;
    const isRecording = shortcutRecordingActionId === actionId;
    const isSaving = shortcutSavingActionId === actionId;
    const anyRecording = !!shortcutRecordingActionId;
    let valueText = formatShortcutValue(item.accelerator);
    let statusText = "";
    let tone = "";

    if (isRecording) {
      valueText =
        shortcutRecordingPartial.length && shortcutActions.formatAcceleratorPartial
          ? shortcutActions.formatAcceleratorPartial(shortcutRecordingPartial, { isMac: isMac() })
          : i18n("shortcutRecordingHint", "Press keys (Esc)");
      statusText = isSaving
        ? i18n("tutorialShortcutChecking", "Checking…")
        : shortcutRecordingError ||
          i18n("tutorialShortcutRecordingHelp", "Press a new shortcut. Esc cancels.");
      tone = shortcutRecordingError ? "error" : "recording";
    } else if (shortcutFeedback && shortcutFeedback.actionId === actionId) {
      statusText = shortcutFeedback.text;
      tone = shortcutFeedback.tone;
    }

    const isDefault = shortcutActions.acceleratorsConflict
      ? shortcutActions.acceleratorsConflict(item.accelerator, item.defaultAccelerator, {
          isMac: isMac(),
        })
      : item.accelerator === item.defaultAccelerator;
    const actionLabel = item.label || shortcutLabel(actionId, actionId);
    const changeLabel = i18n("shortcutRecordButton", "Change");
    const resetLabel = i18n("shortcutResetButton", "Reset");
    return el(
      "div",
      {
        class: "sc-row editable" + (isRecording ? " recording" : ""),
        "data-shortcut-action-id": actionId,
        "data-focus-key": isRecording || isSaving ? "shortcut:" + actionId + ":row" : null,
        tabindex: isRecording || isSaving ? "-1" : null,
      },
      el(
        "span",
        { class: "sc-copy" },
        el("span", { class: "sc-name" }, actionLabel),
        statusText ? el("span", { class: "sc-status " + tone }, statusText) : null
      ),
      shortcutValueNode(valueText),
      el(
        "span",
        { class: "sc-actions" },
        el(
          "button",
          {
            class: "sc-btn",
            "data-focus-key": "shortcut:" + actionId + ":change",
            "aria-label": formatShortcutBtnAriaLabel(changeLabel, actionLabel),
            disabled: anyRecording || shortcutSavingActionId ? "" : null,
            onclick: () => beginShortcutRecording(actionId),
          },
          changeLabel
        ),
        el(
          "button",
          {
            class: "sc-btn",
            "data-focus-key": "shortcut:" + actionId + ":reset",
            "aria-label": formatShortcutBtnAriaLabel(resetLabel, actionLabel),
            disabled: anyRecording || shortcutSavingActionId || isDefault ? "" : null,
            onclick: () => resetShortcut(actionId),
          },
          resetLabel
        )
      )
    );
  }

  function fixedShortcuts() {
    return [
      { key: "shortcutLabelBubbleNextOption", fallback: "Next approval option", keys: "Tab / ↓" },
      {
        key: "shortcutLabelBubblePrevOption",
        fallback: "Previous approval option",
        keys: "Shift+Tab / ↑",
      },
      { key: "shortcutLabelBubbleToggleOption", fallback: "Toggle selected option", keys: "Space" },
      { key: "shortcutLabelBubbleSubmit", fallback: "Submit approval choice", keys: "Enter" },
      {
        key: "shortcutLabelPetReveal",
        fallback: "Bring Clawd forward",
        keys: i18n("tutorialShortcutClickPet", "Click pet"),
      },
      {
        key: "shortcutLabelOpenDashboard",
        fallback: "Open session dashboard",
        keys: `${isMac() ? "⌘" : "Ctrl"} + ${i18n("tutorialShortcutClickPet", "Click pet")}`,
      },
    ];
  }

  function renderFixedShortcutRow(item) {
    return el(
      "div",
      { class: "sc-row fixed" },
      el(
        "span",
        { class: "sc-copy" },
        el("span", { class: "sc-name" }, i18n(item.key, item.fallback))
      ),
      fixedKeyNode(item.keys)
    );
  }

  function renderShortcutSection(titleKey, titleFb, descKey, descFb, children) {
    return el(
      "section",
      { class: "shortcut-section" },
      el(
        "div",
        { class: "shortcut-section-head" },
        el("h2", { class: "shortcut-section-title" }, i18n(titleKey, titleFb)),
        el("p", { class: "shortcut-section-desc" }, i18n(descKey, descFb))
      ),
      children
    );
  }

  function renderShortcuts() {
    const wrap = el("div", {});
    wrap.appendChild(
      el(
        "h1",
        { class: "step-title", tabindex: "-1" },
        i18n("tutorialShortcutsTitle", "Set your shortcuts")
      )
    );
    wrap.appendChild(
      el(
        "p",
        { class: "step-sub" },
        i18n(
          "tutorialShortcutsSub",
          "Change the shortcuts you will actually use. Built-in keys are listed below for reference."
        )
      )
    );

    wrap.appendChild(
      renderShortcutSection(
        "tutorialShortcutsEditableTitle",
        "Can change now",
        "tutorialShortcutsEditableDesc",
        "Pick the shortcuts you want. Clawd checks conflicts when you save.",
        editableShortcuts().map(renderEditableShortcutRow)
      )
    );
    wrap.appendChild(
      renderShortcutSection(
        "tutorialShortcutsFixedTitle",
        "Built in",
        "tutorialShortcutsFixedDesc",
        "These keys and gestures work as-is, so there is nothing to configure.",
        fixedShortcuts().map(renderFixedShortcutRow)
      )
    );
    wrap.appendChild(
      el(
        "div",
        { class: "hint" },
        i18n(
          "tutorialShortcutsHint",
          "You can always click the bubble with the mouse too. Shortcuts are just there when you want to stay in the keyboard."
        )
      )
    );
    return wrap;
  }

  function featureCard(titleKey, titleFb, descKey, descFb, plat, extraClass) {
    const card = el(
      "div",
      { class: "fcard" + (extraClass ? " " + extraClass : "") },
      el("h2", {}, i18n(titleKey, titleFb)),
      el("p", {}, i18n(descKey, descFb))
    );
    if (plat) card.appendChild(el("span", { class: "plat" }, plat));
    return card;
  }

  function renderFeatures() {
    const wrap = el("div", {});
    wrap.appendChild(
      el(
        "h1",
        { class: "step-title", tabindex: "-1" },
        i18n("tutorialFeaturesTitle", "Useful things to try later")
      )
    );
    wrap.appendChild(
      el(
        "p",
        { class: "step-sub" },
        i18n(
          "tutorialFeaturesSub",
          "Nothing here is required for setup. These are handy once Clawd is running."
        )
      )
    );
    const platformStarter = isMac()
      ? featureCard(
          "tutorialFeatureDashboard",
          "Session dashboard",
          "tutorialFeatureDashboardDesc",
          "See live sessions, aliases, and recent activity in one place."
        )
      : featureCard(
          "tutorialFeatureDrag",
          "Drop a project folder",
          "tutorialFeatureDragDesc",
          "Drop a folder on Clawd to open a terminal in that directory.",
          i18n("tutorialFeatureDragPlatform", "Windows / Linux")
        );
    const grid = el(
      "div",
      { class: "features" },
      platformStarter,
      featureCard(
        "tutorialFeatureThemes",
        "Themes and mini mode",
        "tutorialFeatureThemesDesc",
        "Switch character themes, or tuck Clawd against a screen edge."
      ),
      featureCard(
        "tutorialFeatureMobile",
        "Phone / Telegram approval",
        "tutorialFeatureMobileDesc",
        "Handle permission requests from your phone when you are away."
      ),
      featureCard(
        "tutorialFeatureAuto",
        "Auto-approve requests",
        "tutorialFeatureAutoDesc",
        "Enable only when you fully trust the agent; every request is allowed automatically.",
        null,
        "advanced"
      )
    );
    wrap.appendChild(grid);
    return wrap;
  }

  function renderDone() {
    const wrap = el("div", { class: "done" });
    const hasActiveAgents = STATE.agents.active.length > 0;
    wrap.appendChild(heroNode("hero-art hero-sm hero-svg", "done"));
    if (hasActiveAgents) {
      wrap.appendChild(
        el(
          "h1",
          { class: "step-title", tabindex: "-1" },
          i18n("tutorialDoneTitle", "You're all set")
        )
      );
      wrap.appendChild(
        el(
          "p",
          { class: "step-sub" },
          i18n(
            "tutorialDoneBody",
            "Start a connected AI tool and Clawd will react on your desktop. You can reopen this guide from Settings → General."
          )
        )
      );
      wrap.appendChild(
        el(
          "div",
          { style: "margin-top:14px" },
          inlineLink(
            i18n("tutorialDoneOpenSettings", "Open Settings"),
            () => api.openSettingsTab && api.openSettingsTab("general"),
            "done-open-settings"
          )
        )
      );
    } else {
      wrap.appendChild(
        el(
          "h1",
          { class: "step-title", tabindex: "-1" },
          i18n("tutorialDoneNoAgentsTitle", "No AI tools connected yet")
        )
      );
      wrap.appendChild(
        el(
          "p",
          { class: "step-sub" },
          i18n(
            "tutorialDoneNoAgentsBody",
            "Clawd isn't following any AI tools yet. You can connect them anytime in Settings → AI Coding Tools, or reopen this guide from Settings → General."
          )
        )
      );
      wrap.appendChild(
        el(
          "div",
          { style: "margin-top:14px" },
          inlineLink(
            i18n("tutorialDoneOpenAgentsSettings", "Open Settings → AI Coding Tools"),
            () => api.openSettingsTab && api.openSettingsTab("agents"),
            "done-open-settings"
          )
        )
      );
    }
    return wrap;
  }

  const BODY_RENDERERS = {
    welcome: renderWelcome,
    agents: renderAgents,
    shortcuts: renderShortcuts,
    features: renderFeatures,
    done: renderDone,
  };

  // ── Chrome ──

  function renderSteps() {
    const host = document.getElementById("steps");
    host.textContent = "";
    host.appendChild(el("span", { class: "step-count" }, step + 1 + " / " + STEPS.length));
    const track = el("div", {
      class: "step-track",
      role: "progressbar",
      "aria-label": i18n("tutorialProgressLabel", "Tutorial progress"),
      "aria-valuemin": "1",
      "aria-valuemax": String(STEPS.length),
      "aria-valuenow": String(step + 1),
    });
    const fill = el("span", { class: "step-fill" });
    fill.style.width = Math.round(((step + 1) / STEPS.length) * 100) + "%";
    track.appendChild(fill);
    host.appendChild(track);
  }

  function primaryLabel() {
    const name = STEPS[step];
    if (name === "welcome") return i18n("tutorialGetStarted", "Get started");
    if (name === "done") return i18n("tutorialFinish", "Finish");
    if (name === "agents") {
      if (connectingAgents) return i18n("tutorialAgentsConnecting", "Connecting…");
      const installCount = selectedIds("install").length;
      if (installCount === 1) {
        return i18n("tutorialAgentsConnectOneAndContinue", "Connect 1 tool & Continue");
      }
      if (installCount > 1) {
        return i18n(
          "tutorialAgentsConnectManyAndContinue",
          "Connect {count} tools & Continue"
        ).replace("{count}", String(installCount));
      }
    }
    return i18n("tutorialContinue", "Continue");
  }

  async function onPrimary() {
    if (busy.size > 0) return;
    if (STEPS[step] === "done") {
      finish();
      return;
    }
    if (STEPS[step] === "agents" && selectedIds("install").length > 0) {
      connectingAgents = true;
      let result = null;
      try {
        result = await runAgentBatch("install");
      } finally {
        connectingAgents = false;
      }
      if (result && result.failed === 0 && STEPS[step] === "agents") {
        setStep(step + 1);
      } else {
        render();
      }
      return;
    }
    setStep(step + 1);
  }

  function renderFooter() {
    const host = document.getElementById("footer");
    host.textContent = "";
    const isBusy = busy.size > 0;
    const isAgentsStep = STEPS[step] === "agents";
    const installCount = isAgentsStep ? selectedIds("install").length : 0;
    if (step > 0) {
      host.appendChild(
        el(
          "button",
          {
            class: "btn",
            "data-focus-key": "footer:back",
            disabled: isBusy ? "" : null,
            onclick: () => {
              if (busy.size === 0) setStep(step - 1);
            },
          },
          i18n("tutorialBack", "Back")
        )
      );
    }
    host.appendChild(el("span", { class: "spacer" }));
    if (STEPS[step] !== "done") {
      host.appendChild(
        el(
          "button",
          {
            class: "btn btn-ghost",
            "data-focus-key": "footer:skip",
            disabled: isBusy ? "" : null,
            onclick: () => {
              if (busy.size === 0) finish();
            },
          },
          i18n("tutorialSkip", "Skip tutorial")
        )
      );
    }
    if (isAgentsStep && (installCount > 0 || connectingAgents)) {
      host.appendChild(
        el(
          "button",
          {
            class: "btn btn-skip-step",
            "data-focus-key": "footer:skip-step",
            disabled: isBusy ? "" : null,
            onclick: () => {
              if (busy.size === 0) setStep(step + 1);
            },
          },
          i18n("tutorialSkipForNow", "Skip for now")
        )
      );
    }
    host.appendChild(
      el(
        "button",
        {
          class: "btn btn-primary",
          "data-focus-key": "footer:primary",
          disabled: isBusy ? "" : null,
          onclick: onPrimary,
        },
        primaryLabel()
      )
    );
  }

  function syncDocumentLang(lang) {
    const helper = globalThis.ClawdDocumentLang;
    if (helper && typeof helper.syncDocumentLang === "function") {
      return helper.syncDocumentLang(lang, document);
    }
    const next = typeof lang === "string" && lang.trim() ? lang.trim() : "en";
    if (typeof document !== "undefined" && document && document.documentElement) {
      if (document.documentElement.lang !== next) document.documentElement.lang = next;
    }
    return next;
  }

  function render(options = {}) {
    const active = document.activeElement;
    const capturedFocusKey =
      !options.focusStepHeading &&
      options.focusKey == null &&
      active &&
      typeof active.getAttribute === "function"
        ? active.getAttribute("data-focus-key")
        : null;
    const desiredFocusKey = options.focusKey != null ? options.focusKey : capturedFocusKey;

    if (languagePickerControl && typeof languagePickerControl.dispose === "function") {
      languagePickerControl.dispose();
      languagePickerControl = null;
    }
    syncDocumentLang(STATE.lang);
    document.title = i18n("tutorialWindowTitle", "Welcome to Clawd on Desk");
    renderSteps();
    const body = document.getElementById("body");
    if (bootstrapShell && typeof bootstrapShell.clearLoading === "function") {
      bootstrapShell.clearLoading(body);
    } else if (body && typeof body.removeAttribute === "function") {
      body.removeAttribute("aria-busy");
    }
    body.className = "body step-" + STEPS[step];
    body.textContent = "";
    body.appendChild((BODY_RENDERERS[STEPS[step]] || renderWelcome)());
    const mountedLanguagePicker = languagePickerControl;
    if (mountedLanguagePicker && typeof mountedLanguagePicker.ensureVisible === "function") {
      const ensureMountedPickerVisible = () => {
        if (languagePickerControl === mountedLanguagePicker) {
          mountedLanguagePicker.ensureVisible();
        }
      };
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(ensureMountedPickerVisible);
      } else {
        ensureMountedPickerVisible();
      }
    }
    renderFooter();

    if (options.focusStepHeading) {
      if (body) body.scrollTop = 0;
      const heading = findStepHeading();
      focusElement(heading);
      announceStepHeading(heading);
    } else if (desiredFocusKey) {
      const target = resolveFocusTarget(desiredFocusKey);
      focusElement(target);
    }
  }

  function clearChromeForBootstrap() {
    const steps = document.getElementById("steps");
    if (steps) steps.textContent = "";
    const footer = document.getElementById("footer");
    if (footer) footer.textContent = "";
  }

  function renderBootstrapLoading() {
    clearChromeForBootstrap();
    const body = document.getElementById("body");
    if (!body) return;
    body.className = "body";
    if (bootstrapShell && typeof bootstrapShell.renderLoading === "function") {
      bootstrapShell.renderLoading(body, {
        variant: "tutorial",
        t: (key) => i18n(key, ""),
        srHeading: i18n("tutorialWindowTitle", "Getting started"),
      });
    } else if (typeof body.setAttribute === "function") {
      body.setAttribute("aria-busy", "true");
    }
  }

  function renderBootstrapError(err) {
    clearChromeForBootstrap();
    const body = document.getElementById("body");
    if (!body) return;
    body.className = "body";
    if (bootstrapShell && typeof bootstrapShell.renderError === "function") {
      bootstrapShell.renderError(body, {
        variant: "tutorial",
        t: (key) => i18n(key, ""),
        srHeading: i18n("tutorialWindowTitle", "Getting started"),
        error: err,
        onRetry: () => loadInitialState(),
      });
    } else {
      if (typeof body.removeAttribute === "function") body.removeAttribute("aria-busy");
      body.textContent = err && err.message ? err.message : String(err);
    }
  }

  async function loadInitialState() {
    if (bootstrapInFlight || hasLoadedState) return;
    bootstrapInFlight = true;
    const requestId = ++bootstrapRequestId;
    renderBootstrapLoading();
    try {
      const nextState = await api.getState();
      if (requestId !== bootstrapRequestId || hasLoadedState) return;
      bootstrapInFlight = false;
      adopt(nextState);
    } catch (err) {
      if (requestId !== bootstrapRequestId || hasLoadedState) return;
      bootstrapInFlight = false;
      renderBootstrapError(err);
    }
  }

  function adopt(s) {
    if (!s || typeof s !== "object") return;
    hasLoadedState = true;
    bootstrapInFlight = false;
    bootstrapRequestId += 1;
    STATE = normalizeState(s);
    reconcileSelection("install", STATE.agents.install);
    reconcileSelection("cleanup", STATE.agents.cleanup);
    render();
  }

  document.addEventListener("keydown", handleShortcutRecordKey, true);
  window.addEventListener("blur", () => {
    if (shortcutRecordingActionId) finishShortcutRecording();
  });
  document.addEventListener("mousedown", (event) => {
    if (!shortcutRecordingActionId) return;
    const target = event.target;
    const row =
      target && typeof target.closest === "function"
        ? target.closest("[data-shortcut-action-id]")
        : null;
    if (row && row.getAttribute("data-shortcut-action-id") === shortcutRecordingActionId) return;
    finishShortcutRecording();
  });

  if (api.onState) api.onState((s) => adopt(s));
  if (api.getState) {
    void loadInitialState();
  } else {
    render();
  }
})();
