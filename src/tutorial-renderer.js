"use strict";

// Renderer for the first-run onboarding tutorial window (tutorial.html). Receives
// a state payload from main (i18n, language list, product icon, detected
// agents, shortcuts), draws a 5-step wizard, and routes selected
// actions back through window.tutorialAPI. No inline scripts (CSP).

(function () {
  const api = window.tutorialAPI || {};

  const STEPS = ["welcome", "agents", "shortcuts", "features", "done"];
  let STATE = {
    i18n: {}, lang: "en", langs: [], heroSrc: "", doneHeroSvg: "", platform: "",
    agents: { install: [], cleanup: [], active: [] }, shortcuts: [],
  };
  let step = 0;
  // agentIds with an in-flight connect/disconnect action, so we can show a
  // scoped busy state and block double-clicks.
  const busy = new Set();
  const selected = { install: new Set(), cleanup: new Set() };
  const knownSelectableIds = { install: new Set(), cleanup: new Set() };
  let agentNotice = null;
  let shortcutRecordingActionId = null;
  let shortcutRecordingPartial = [];
  let shortcutRecordingError = "";
  let shortcutSavingActionId = null;
  let shortcutFeedback = null;
  let startupError = null;
  let agentBatchDepth = 0;
  let pendingAgentBatchState = null;
  let renderedStepKey = null;
  let renderedLang = null;
  let activeStepHeading = null;
  let agentsView = null;
  let shortcutsView = null;
  let focusRegistry = new Map();

  const shortcutActions = window.ClawdShortcutActions || {};
  const languagePickerApi = window.ClawdLanguagePicker || {};
  let languagePickerControl = null;

  // Native language names — never translated, so a user who can't read the
  // current UI language can still find their own.
  const LANG_LABELS = {
    en: "English", zh: "简体中文", "zh-TW": "繁體中文", ko: "한국어", ja: "日本語",
    "pt-BR": "Português (Brasil)",
    es: "Español",
  };

  // Fallback mark only used if main couldn't read the icon file.
  const FALLBACK_ICON =
    '<span class="hero-fallback" aria-hidden="true">&lt;&gt;</span>';

  function i18n(key, fallback) {
    const v = STATE.i18n && STATE.i18n[key];
    return (typeof v === "string" && v.length) ? v : fallback;
  }

  function formatTemplate(text, values) {
    let out = String(text || "");
    const repl = values || {};
    for (const k of Object.keys(repl)) {
      out = out.replace(new RegExp("\\{" + k + "\\}", "g"), String(repl[k]));
    }
    return out;
  }

  function el(tag, props, ...kids) {
    const n = document.createElement(tag);
    const p = props || {};
    for (const k of Object.keys(p)) {
      const v = p[k];
      if (v == null) continue;
      if (k === "class") n.className = v;
      else if (k === "html") n.innerHTML = v;
      else if (k.slice(0, 2) === "on" && typeof v === "function") n.addEventListener(k.slice(2).toLowerCase(), v);
      else {
        n.setAttribute(k, v);
        if (k === "disabled") n.disabled = true;
        if (k === "checked") n.checked = true;
        if (k === "data-focus-key" && v) focusRegistry.set(String(v), n);
      }
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      n.appendChild(typeof kid === "string" ? document.createTextNode(kid) : kid);
    }
    return n;
  }

  function setElementDisabled(node, disabled) {
    if (!node) return;
    const next = !!disabled;
    node.disabled = next;
    if (next) {
      if (typeof node.setAttribute === "function") node.setAttribute("disabled", "");
    } else if (typeof node.removeAttribute === "function") {
      node.removeAttribute("disabled");
    } else if (node.attributes && Object.prototype.hasOwnProperty.call(node.attributes, "disabled")) {
      delete node.attributes.disabled;
    }
  }

  function setLiveRegion(node, baseClass, text, tone) {
    if (!node) return;
    const message = text ? String(text) : "";
    const isError = tone === "error" && !!message;
    node.className = baseClass + (tone && message ? " " + tone : "");
    node.setAttribute("role", isError ? "alert" : "status");
    node.setAttribute("aria-live", isError ? "assertive" : "polite");
    node.setAttribute("aria-atomic", "true");
    node.textContent = message;
  }

  function isElementDisabled(node) {
    if (!node) return true;
    if (node.disabled === true) return true;
    if (typeof node.getAttribute === "function" && node.getAttribute("disabled") != null) return true;
    return false;
  }

  function focusNode(node) {
    if (!node || typeof node.focus !== "function") return false;
    if (node.isConnected === false) return false;
    if (isElementDisabled(node)) return false;
    try { node.focus({ preventScroll: true }); } catch (_) { node.focus(); }
    return true;
  }

  function captureActiveFocusKey() {
    const active = document && document.activeElement;
    if (!active || active === document.body) return null;
    if (typeof active.getAttribute === "function") {
      return active.getAttribute("data-focus-key") || active.getAttribute("data-settings-focus-key") || null;
    }
    return null;
  }

  function lookupFocusNode(key) {
    if (!key) return null;
    const registered = focusRegistry.get(key);
    if (registered && registered.isConnected !== false) return registered;
    if (typeof document.querySelector === "function") {
      try {
        return document.querySelector('[data-focus-key="' + key.replace(/"/g, '\\"') + '"]');
      } catch (_) {
        return null;
      }
    }
    return null;
  }

  function restoreFocusByKey(primaryKey, fallbacks) {
    const candidates = [];
    if (primaryKey) candidates.push(primaryKey);
    if (Array.isArray(fallbacks)) {
      for (const fb of fallbacks) {
        if (fb && !candidates.includes(fb)) candidates.push(fb);
      }
    }
    for (const key of candidates) {
      const node = lookupFocusNode(key);
      if (focusNode(node)) return true;
    }
    return focusNode(activeStepHeading);
  }

  function stepHeadingNode(text) {
    const heading = el("h1", { class: "step-title", tabindex: "-1" }, text);
    activeStepHeading = heading;
    return heading;
  }

  function agentLabel(a) { return (a && (a.label || a.agentId)) || ""; }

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

  function setStep(n) {
    const nextStep = Math.max(0, Math.min(STEPS.length - 1, n));
    if (nextStep !== step) {
      shortcutRecordingActionId = null;
      shortcutRecordingPartial = [];
      shortcutRecordingError = "";
    }
    step = nextStep;
    render({ focusStepHeading: true });
    const body = document.getElementById("body");
    if (body) body.scrollTop = 0;
  }

  function finish() { try { if (api.finish) api.finish(); } catch (_) {} }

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
    return (list || [])
      .map((a) => a && a.agentId)
      .filter((id) => id && selected[kind].has(id));
  }

  function setAgentNotice(kind, tone, key, fallback, values) {
    const text = formatTemplate(i18n(key, fallback), values);
    agentNotice = { kind, tone, text };
  }

  function localizeAgentError(message, kind) {
    if (message === "uninstall not wired") {
      return i18n("tutorialAgentsUninstallUnavailable", "Disconnecting tools is currently unavailable.");
    }
    if (message === "install not wired") {
      return i18n("tutorialAgentsInstallUnavailable", "Enabling tools is currently unavailable.");
    }
    if (kind === "cleanup" && !api.uninstallAgent) {
      return i18n("tutorialAgentsUninstallUnavailable", "Disconnecting tools is currently unavailable.");
    }
    if (kind !== "cleanup" && !api.installAgent) {
      return i18n("tutorialAgentsInstallUnavailable", "Enabling tools is currently unavailable.");
    }
    return i18n("tutorialActionFailedGeneric", "Please try again or adjust this in Settings.");
  }

  function patchAgentsView() {
    if (renderedStepKey !== "agents" || !agentsView) return false;
    setLiveRegion(
      agentsView.noticeEl,
      "ag-notice",
      agentNotice && agentNotice.text ? agentNotice.text : "",
      agentNotice ? agentNotice.tone : "",
    );
    for (const [kind, panelRef] of agentsView.panels.entries()) {
      const entries = kind === "cleanup" ? STATE.agents.cleanup : STATE.agents.install;
      const count = selectedIds(kind).length;
      const isBusy = (entries || []).some((a) => a && busy.has(a.agentId));
      panelRef.actionBtn.textContent = isBusy ? panelRef.busyLabel : panelRef.actionLabel;
      setElementDisabled(panelRef.actionBtn, isBusy || count === 0);
      for (const [id, rowRef] of panelRef.rows.entries()) {
        const rowBusy = busy.has(id);
        setElementDisabled(rowRef.checkbox, rowBusy);
        rowRef.checkbox.checked = selected[kind].has(id);
        rowRef.busyEl.textContent = rowBusy ? i18n("tutorialWorking", "Working…") : "";
      }
    }
    return true;
  }

  async function runAgentBatch(kind) {
    const ids = selectedIds(kind);
    if (!ids.length) {
      setAgentNotice(kind, "warn", "tutorialAgentsSelectNone", "Select at least one item first.");
      if (!patchAgentsView()) render();
      return;
    }
    if (ids.some((id) => busy.has(id))) return;

    const triggerFocusKey = captureActiveFocusKey() || ("ag-action:" + kind);
    agentNotice = null;
    for (const id of ids) busy.add(id);
    agentBatchDepth += 1;
    if (!patchAgentsView()) render();

    let ok = 0;
    let failed = 0;
    let firstError = "";
    try {
      for (const id of ids) {
        let result = null;
        try {
          result = kind === "cleanup"
            ? (api.uninstallAgent ? await api.uninstallAgent(id) : { status: "error", message: "uninstall not wired" })
            : (api.installAgent ? await api.installAgent(id) : { status: "error", message: "install not wired" });
        } catch (err) {
          console.warn("tutorial: agent batch action failed:", err && err.message);
          result = { status: "error", message: "" };
        }
        if (result && result.status === "ok") {
          ok++;
        } else {
          failed++;
          if (!firstError) firstError = localizeAgentError(result && result.message, kind);
        }
      }
      if (failed > 0) {
        setAgentNotice(kind, "error", "tutorialAgentsActionFailed",
          "Could not update every selected item: {message}",
          { message: firstError || localizeAgentError("", kind) });
      } else if (kind === "cleanup") {
        setAgentNotice(kind, "ok", "tutorialAgentsCleanupDone",
          "Done. The selected Clawd connections were disconnected.", { count: ok });
      } else {
        setAgentNotice(kind, "ok", "tutorialAgentsInstallDone",
          "Done. Clawd is listening to the selected tools.", { count: ok });
      }
    } finally {
      agentBatchDepth = Math.max(0, agentBatchDepth - 1);
      for (const id of ids) busy.delete(id);
      if (agentBatchDepth === 0 && pendingAgentBatchState) {
        STATE = pendingAgentBatchState;
        pendingAgentBatchState = null;
        reconcileSelection("install", STATE.agents.install);
        reconcileSelection("cleanup", STATE.agents.cleanup);
        render({
          restoreFocusKey: triggerFocusKey,
          focusFallbacks: ["ag-action:" + kind],
        });
      } else if (!patchAgentsView()) {
        render({
          restoreFocusKey: triggerFocusKey,
          focusFallbacks: ["ag-action:" + kind],
        });
      } else {
        restoreFocusByKey(triggerFocusKey, ["ag-action:" + kind]);
      }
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
    const langs = (STATE.langs && STATE.langs.length) ? STATE.langs : ["en"];
    const row = el("div", { class: "lang-picker" });
    row.appendChild(el("span", { class: "lang-label" }, i18n("tutorialWelcomeLangLabel", "Language")));
    if (typeof languagePickerApi.createLanguagePicker !== "function") {
      throw new Error("language-picker.js failed to load before tutorial-renderer.js");
    }
    languagePickerControl = languagePickerApi.createLanguagePicker({
      value: STATE.lang,
      options: langs.map((code) => ({ value: code, label: LANG_LABELS[code] || code })),
      ariaLabel: i18n("tutorialWelcomeLangLabel", "Language"),
      focusKey: "welcome-lang",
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
    const pickerEl = languagePickerControl.element;
    const trigger = pickerEl && typeof pickerEl.querySelector === "function"
      ? pickerEl.querySelector(".language-picker-trigger")
      : (pickerEl && pickerEl.children && pickerEl.children[0]);
    if (trigger && typeof trigger.setAttribute === "function") {
      trigger.setAttribute("data-focus-key", "welcome-lang");
      focusRegistry.set("welcome-lang", trigger);
    }
    row.appendChild(pickerEl);
    return row;
  }

  function renderWelcome() {
    const wrap = el("div", { class: "welcome" });
    wrap.appendChild(heroNode("hero-art hero-lg"));
    wrap.appendChild(stepHeadingNode(i18n("tutorialWelcomeTitle", "Welcome to Clawd on Desk")));
    wrap.appendChild(el("p", { class: "step-sub" }, i18n("tutorialWelcomeBody",
      "Clawd follows the AI tools you choose, then reacts on your desktop when they work, wait for approval, or finish.")));
    wrap.appendChild(renderLangPicker());
    return wrap;
  }

  function inlineLink(label, onClick, focusKey) {
    return el("button", {
      type: "button",
      class: "inline-link",
      "data-focus-key": focusKey || null,
      onclick: onClick,
    }, label);
  }

  function statusBadge(kind) {
    if (kind === "active") return el("span", { class: "ag-tag ok" }, i18n("tutorialAgentsActiveTag", "On"));
    if (kind === "install") return el("span", { class: "ag-tag info" }, i18n("tutorialAgentsInstallTag", "Found"));
    return el("span", { class: "ag-tag warn" }, i18n("tutorialAgentsCleanupTag", "Tool not found"));
  }

  function rowDesc(kind) {
    if (kind === "active") return i18n("tutorialAgentsActiveRowDesc", "Clawd can listen when this tool sends activity.");
    if (kind === "install") return i18n("tutorialAgentsInstallRowDesc", "Found on this computer. Let Clawd follow its activity.");
    return i18n("tutorialAgentsCleanupRowDesc", "A Clawd connection exists, but the tool was not found.");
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

  function selectableAgentRow(a, kind, panelRows) {
    const id = a.agentId;
    const isBusy = busy.has(id);
    const checkbox = el("input", {
      type: "checkbox",
      class: "ag-check",
      "data-focus-key": "ag-check:" + kind + ":" + id,
      checked: selected[kind].has(id) ? "" : null,
      disabled: isBusy ? "" : null,
      onchange: (e) => {
        if (e.target.checked) selected[kind].add(id);
        else selected[kind].delete(id);
        agentNotice = null;
        if (!patchAgentsView()) render();
      },
    });
    const busyEl = el("span", {
      class: "ag-row-busy",
      role: "status",
      "aria-live": "polite",
    }, isBusy ? i18n("tutorialWorking", "Working…") : "");
    if (panelRows) panelRows.set(id, { checkbox, busyEl });
    const row = el("label", { class: "ag-row selectable " + kind },
      checkbox,
      agentAvatar(a, kind),
      el("span", { class: "ag-main" },
        el("span", { class: "ag-titleline" },
          el("span", { class: "ag-name" }, agentLabel(a)),
          statusBadge(kind)),
        el("span", { class: "ag-desc" }, rowDesc(kind))),
      busyEl);
    return row;
  }

  function activeAgentRow(a) {
    return el("div", { class: "ag-row active" },
      el("span", { class: "ag-ok", "aria-hidden": "true", html: "&#10003;" }),
      agentAvatar(a, "active"),
      el("span", { class: "ag-main" },
        el("span", { class: "ag-titleline" },
          el("span", { class: "ag-name" }, agentLabel(a)),
          statusBadge("active")),
        el("span", { class: "ag-desc" }, rowDesc("active"))));
  }

  function createAgentNoticeNode() {
    const node = el("div", { class: "ag-notice" });
    setLiveRegion(
      node,
      "ag-notice",
      agentNotice && agentNotice.text ? agentNotice.text : "",
      agentNotice ? agentNotice.tone : "",
    );
    return node;
  }

  function actionPanel(kind, entries, labelKey, labelFb, descKey, descFb, actionKey, actionFb, busyFb) {
    const count = selectedIds(kind).length;
    const isBusy = entries.some((a) => a && busy.has(a.agentId));
    const actionLabel = i18n(actionKey, actionFb);
    const actionBtn = el("button", {
      type: "button",
      class: "ag-panel-action " + kind,
      "data-focus-key": "ag-action:" + kind,
      disabled: (isBusy || count === 0) ? "" : null,
      onclick: () => runAgentBatch(kind),
    }, isBusy ? busyFb : actionLabel);
    const panelRows = new Map();
    if (agentsView) {
      agentsView.panels.set(kind, {
        actionBtn,
        actionLabel,
        busyLabel: busyFb,
        rows: panelRows,
      });
    }
    const panel = el("section", { class: "ag-panel " + kind },
      el("div", { class: "ag-panel-head" },
        el("div", { class: "ag-panel-copy" },
          el("h2", { class: "ag-panel-title" }, i18n(labelKey, labelFb)),
          el("p", { class: "ag-panel-desc" }, i18n(descKey, descFb))),
        actionBtn));
    for (const a of entries) panel.appendChild(selectableAgentRow(a, kind, panelRows));
    return panel;
  }

  function renderAgents() {
    const ag = STATE.agents;
    const wrap = el("div", {});
    const noticeEl = createAgentNoticeNode();
    agentsView = { noticeEl, panels: new Map() };
    wrap.appendChild(stepHeadingNode(i18n("tutorialAgentsTitle", "Let Clawd follow your AI tools")));
    wrap.appendChild(el("p", { class: "step-sub" }, i18n("tutorialAgentsSub",
      "This only changes Clawd's connection. It won't install or remove the tools themselves.")));
    wrap.appendChild(noticeEl);

    const hasAny = ag.active.length || ag.install.length || ag.cleanup.length;
    if (!hasAny) {
      wrap.appendChild(el("div", { class: "empty-note" },
        i18n("tutorialAgentsEmpty", "No agents detected yet. You can connect them anytime in Settings → AI Coding Tools.")));
      wrap.appendChild(el("div", { style: "margin-top:12px" },
        inlineLink(i18n("tutorialAgentsOpenSettings", "Open Settings → AI Coding Tools"),
          () => api.openSettingsTab && api.openSettingsTab("agents"),
          "agents-open-settings")));
      return wrap;
    }

    // Actionable recommendations first (enable, then cleanup), confirmation last.
    if (ag.install.length) {
      wrap.appendChild(actionPanel("install", ag.install,
        "tutorialAgentsInstallLabel", "Recommended to enable",
        "tutorialAgentsInstallDesc", "Clawd found these tools on this computer. Select the ones it should follow.",
        "tutorialAgentsInstallAction", "Enable selected",
        i18n("tutorialAgentsInstallingSelected", "Enabling…")));
    }
    if (ag.cleanup.length) {
      wrap.appendChild(actionPanel("cleanup", ag.cleanup,
        "tutorialAgentsCleanupLabel", "Recommended cleanup",
        "tutorialAgentsCleanupDesc", "These Clawd connections still exist, but the tools were not found. Disconnect the ones you no longer use.",
        "tutorialAgentsCleanupAction", "Disconnect selected",
        i18n("tutorialAgentsDisconnectingSelected", "Disconnecting…")));
    }
    if (ag.active.length) {
      const panel = el("section", { class: "ag-panel active" },
        el("div", { class: "ag-panel-head" },
          el("div", { class: "ag-panel-copy" },
            el("h2", { class: "ag-panel-title" }, i18n("tutorialAgentsActiveLabel", "Already on")),
            el("p", { class: "ag-panel-desc" }, i18n("tutorialAgentsActiveDesc", "Clawd is set up to listen to these tools.")))));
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
    return (STATE.shortcuts && STATE.shortcuts.length)
      ? STATE.shortcuts
      : defaultEditableShortcuts();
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
    if (!message) return i18n("tutorialShortcutSaveFailed", "Could not update that shortcut. Please try again.");
    const conflictMatch = /^conflict: already bound to (.+)$/.exec(message);
    if (conflictMatch) {
      const otherId = conflictMatch[1];
      return i18n("shortcutErrorConflict", "Conflict with {other}. Try another key.")
        .replace("{other}", shortcutLabel(otherId, otherId));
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
    if (message.includes("unregister of old accelerator failed") || message.includes("system conflict")) {
      return i18n("shortcutErrorSystemConflict", "Already in use by system or another app.");
    }
    if (message === "register shortcut not wired" || message === "reset shortcut not wired") {
      return i18n("tutorialShortcutUnavailable", "Shortcut settings are currently unavailable.");
    }
    return i18n("tutorialShortcutSaveFailed", "Could not update that shortcut. Please try again.");
  }

  function computeEditableShortcutState(item) {
    const actionId = item.id;
    const isRecording = shortcutRecordingActionId === actionId;
    const isSaving = shortcutSavingActionId === actionId;
    const anyRecording = !!shortcutRecordingActionId;
    let valueText = formatShortcutValue(item.accelerator);
    let statusText = "";
    let tone = "";

    if (isRecording) {
      valueText = shortcutRecordingPartial.length && shortcutActions.formatAcceleratorPartial
        ? shortcutActions.formatAcceleratorPartial(shortcutRecordingPartial, { isMac: isMac() })
        : i18n("shortcutRecordingHint", "Press keys (Esc)");
      statusText = isSaving
        ? i18n("tutorialShortcutChecking", "Checking…")
        : (shortcutRecordingError || i18n("tutorialShortcutRecordingHelp", "Press a new shortcut. Esc cancels."));
      tone = shortcutRecordingError ? "error" : "recording";
    } else if (shortcutFeedback && shortcutFeedback.actionId === actionId) {
      statusText = shortcutFeedback.text;
      tone = shortcutFeedback.tone;
    }

    const isDefault = shortcutActions.acceleratorsConflict
      ? shortcutActions.acceleratorsConflict(
        item.accelerator,
        item.defaultAccelerator,
        { isMac: isMac() }
      )
      : item.accelerator === item.defaultAccelerator;

    return { actionId, isRecording, isSaving, anyRecording, valueText, statusText, tone, isDefault };
  }

  function patchShortcutsView(preferredFocusKey, focusFallbacks) {
    if (renderedStepKey !== "shortcuts" || !shortcutsView) return false;
    const items = editableShortcuts();
    if (items.length !== shortcutsView.rows.size) return false;
    for (const item of items) {
      const rowRef = shortcutsView.rows.get(item.id);
      if (!rowRef) return false;
      const vm = computeEditableShortcutState(item);
      rowRef.rowEl.className = "sc-row editable" + (vm.isRecording ? " recording" : "");
      setLiveRegion(rowRef.statusEl, "sc-status", vm.statusText, vm.tone);
      rowRef.valueEl.textContent = vm.valueText;
      setElementDisabled(rowRef.editBtn, vm.anyRecording || !!shortcutSavingActionId);
      setElementDisabled(rowRef.resetBtn, vm.anyRecording || !!shortcutSavingActionId || vm.isDefault);
    }
    if (preferredFocusKey) {
      restoreFocusByKey(preferredFocusKey, focusFallbacks);
    }
    return true;
  }

  function updateShortcutsUI(preferredFocusKey, focusFallbacks) {
    if (!patchShortcutsView(preferredFocusKey, focusFallbacks)) {
      render({ restoreFocusKey: preferredFocusKey, focusFallbacks });
    }
  }

  function finishShortcutRecording() {
    const prevActionId = shortcutRecordingActionId;
    shortcutRecordingActionId = null;
    shortcutRecordingPartial = [];
    shortcutRecordingError = "";
    updateShortcutsUI(prevActionId ? "sc-edit:" + prevActionId : null);
  }

  function beginShortcutRecording(actionId) {
    if (shortcutSavingActionId) return;
    shortcutRecordingActionId = actionId;
    shortcutRecordingPartial = [];
    shortcutRecordingError = "";
    shortcutFeedback = null;
    updateShortcutsUI("sc-row:" + actionId);
  }

  async function handleShortcutCommit(actionId, accelerator) {
    if (!api.registerShortcut) {
      shortcutRecordingError = i18n("tutorialShortcutUnavailable", "Shortcut settings are currently unavailable.");
      updateShortcutsUI("sc-row:" + actionId);
      return;
    }
    shortcutSavingActionId = actionId;
    shortcutRecordingError = "";
    updateShortcutsUI("sc-row:" + actionId);
    let saved = false;
    try {
      const result = await api.registerShortcut({ actionId, accelerator });
      if (result && result.status === "ok") {
        saved = true;
        shortcutFeedback = {
          actionId,
          tone: "ok",
          text: i18n("shortcutToastSaved", "Saved."),
        };
        shortcutRecordingActionId = null;
        shortcutRecordingPartial = [];
        shortcutRecordingError = "";
        return;
      }
      shortcutRecordingError = translateShortcutError(result && result.message);
    } catch (err) {
      console.warn("tutorial: registerShortcut failed:", err && err.message);
      shortcutRecordingError = i18n("tutorialShortcutSaveFailed", "Could not update that shortcut. Please try again.");
    } finally {
      shortcutSavingActionId = null;
      updateShortcutsUI(saved ? "sc-edit:" + actionId : "sc-row:" + actionId, ["sc-edit:" + actionId]);
    }
  }

  function handleShortcutRecordKey(event) {
    if (!shortcutRecordingActionId) return;
    event.preventDefault();
    event.stopPropagation();
    if (shortcutSavingActionId) return;
    if (!shortcutActions.buildAcceleratorFromEvent) {
      shortcutRecordingError = i18n("tutorialShortcutRecorderUnavailable", "Shortcut recording is currently unavailable.");
      updateShortcutsUI("sc-row:" + shortcutRecordingActionId);
      return;
    }
    const built = shortcutActions.buildAcceleratorFromEvent(event, { isMac: isMac() });
    if (!built) return;
    if (built.action === "pending") {
      shortcutRecordingPartial = Array.isArray(built.modifiers) ? built.modifiers : [];
      shortcutRecordingError = "";
      updateShortcutsUI("sc-row:" + shortcutRecordingActionId);
      return;
    }
    if (built.action === "cancel") {
      finishShortcutRecording();
      return;
    }
    if (built.action === "reject") {
      shortcutRecordingPartial = [];
      shortcutRecordingError = translateShortcutError(built.reason);
      updateShortcutsUI("sc-row:" + shortcutRecordingActionId);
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
    updateShortcutsUI("sc-row:" + actionId);
    try {
      const result = await api.resetShortcut({ actionId });
      if (result && result.status === "ok") {
        shortcutFeedback = {
          actionId,
          tone: "ok",
          text: i18n("shortcutToastSaved", "Saved."),
        };
      } else {
        shortcutFeedback = {
          actionId,
          tone: "error",
          text: translateShortcutError(result && result.message),
        };
      }
    } catch (err) {
      console.warn("tutorial: resetShortcut failed:", err && err.message);
      shortcutFeedback = {
        actionId,
        tone: "error",
        text: i18n("tutorialShortcutSaveFailed", "Could not update that shortcut. Please try again."),
      };
    } finally {
      shortcutSavingActionId = null;
      updateShortcutsUI("sc-reset:" + actionId, ["sc-edit:" + actionId]);
    }
  }

  function shortcutValueNode(text) {
    return el("span", { class: "shortcut-value-pill" }, text);
  }

  function fixedKeyNode(keysText) {
    const keys = el("span", { class: "keys fixed-keys" });
    for (const part of String(keysText || "").split(/\s*\/\s*/).filter(Boolean)) {
      keys.appendChild(el("span", { class: "kbd" }, part));
    }
    return keys;
  }

  function renderEditableShortcutRow(item) {
    const vm = computeEditableShortcutState(item);
    const statusEl = el("span", { class: "sc-status" });
    setLiveRegion(statusEl, "sc-status", vm.statusText, vm.tone);
    const valueEl = shortcutValueNode(vm.valueText);
    const editBtn = el("button", {
      type: "button",
      class: "sc-btn",
      "data-focus-key": "sc-edit:" + vm.actionId,
      disabled: vm.anyRecording || shortcutSavingActionId ? "" : null,
      onclick: () => beginShortcutRecording(vm.actionId),
    }, i18n("shortcutRecordButton", "Change"));
    const resetBtn = el("button", {
      type: "button",
      class: "sc-btn",
      "data-focus-key": "sc-reset:" + vm.actionId,
      disabled: vm.anyRecording || shortcutSavingActionId || vm.isDefault ? "" : null,
      onclick: () => resetShortcut(vm.actionId),
    }, i18n("shortcutResetButton", "Reset"));
    const rowEl = el("div", {
      class: "sc-row editable" + (vm.isRecording ? " recording" : ""),
      tabindex: "-1",
      "data-focus-key": "sc-row:" + vm.actionId,
      "data-shortcut-action-id": vm.actionId,
    },
      el("span", { class: "sc-copy" },
        el("span", { class: "sc-name" }, item.label || shortcutLabel(vm.actionId, vm.actionId)),
        statusEl),
      valueEl,
      el("span", { class: "sc-actions" }, editBtn, resetBtn));
    if (shortcutsView) {
      shortcutsView.rows.set(vm.actionId, { rowEl, statusEl, valueEl, editBtn, resetBtn });
    }
    return rowEl;
  }

  function fixedShortcuts() {
    return [
      { key: "shortcutLabelBubbleNextOption", fallback: "Next approval option", keys: "Tab / ↓" },
      { key: "shortcutLabelBubblePrevOption", fallback: "Previous approval option", keys: "Shift+Tab / ↑" },
      { key: "shortcutLabelBubbleToggleOption", fallback: "Toggle selected option", keys: "Space" },
      { key: "shortcutLabelBubbleSubmit", fallback: "Submit approval choice", keys: "Enter" },
      { key: "shortcutLabelPetReveal", fallback: "Bring Clawd forward", keys: i18n("tutorialShortcutClickPet", "Click pet") },
      {
        key: "shortcutLabelOpenDashboard",
        fallback: "Open session dashboard",
        keys: isMac() ? "⌘ + Click pet" : "Ctrl + Click pet",
      },
    ];
  }

  function renderFixedShortcutRow(item) {
    return el("div", { class: "sc-row fixed" },
      el("span", { class: "sc-copy" },
        el("span", { class: "sc-name" }, i18n(item.key, item.fallback))),
      fixedKeyNode(item.keys));
  }

  function renderShortcutSection(titleKey, titleFb, descKey, descFb, children) {
    return el("section", { class: "shortcut-section" },
      el("div", { class: "shortcut-section-head" },
        el("h2", { class: "shortcut-section-title" }, i18n(titleKey, titleFb)),
        el("p", { class: "shortcut-section-desc" }, i18n(descKey, descFb))),
      children);
  }

  function renderShortcuts() {
    const wrap = el("div", {});
    shortcutsView = { rows: new Map() };
    wrap.appendChild(stepHeadingNode(i18n("tutorialShortcutsTitle", "Set your shortcuts")));
    wrap.appendChild(el("p", { class: "step-sub" }, i18n("tutorialShortcutsSub",
      "Change the shortcuts you will actually use. Built-in keys are listed below for reference.")));

    wrap.appendChild(renderShortcutSection(
      "tutorialShortcutsEditableTitle", "Can change now",
      "tutorialShortcutsEditableDesc", "Pick the shortcuts you want. Clawd checks conflicts when you save.",
      editableShortcuts().map(renderEditableShortcutRow)));
    wrap.appendChild(renderShortcutSection(
      "tutorialShortcutsFixedTitle", "Built in",
      "tutorialShortcutsFixedDesc", "These keys and gestures work as-is, so there is nothing to configure.",
      fixedShortcuts().map(renderFixedShortcutRow)));
    wrap.appendChild(el("div", { class: "hint" }, i18n("tutorialShortcutsHint",
      "You can always click the bubble with the mouse too. Shortcuts are just there when you want to stay in the keyboard.")));
    return wrap;
  }

  function featureCard(titleKey, titleFb, descKey, descFb, plat, extraClass) {
    const card = el("div", { class: "fcard" + (extraClass ? " " + extraClass : "") },
      el("h2", {}, i18n(titleKey, titleFb)),
      el("p", {}, i18n(descKey, descFb)));
    if (plat) card.appendChild(el("span", { class: "plat" }, plat));
    return card;
  }

  function renderFeatures() {
    const wrap = el("div", {});
    wrap.appendChild(stepHeadingNode(i18n("tutorialFeaturesTitle", "Useful things to try later")));
    wrap.appendChild(el("p", { class: "step-sub" }, i18n("tutorialFeaturesSub",
      "Nothing here is required for setup. These are handy once Clawd is running.")));
    const platformStarter = isMac()
      ? featureCard("tutorialFeatureDashboard", "Session dashboard",
        "tutorialFeatureDashboardDesc", "See live sessions, aliases, and recent activity in one place.")
      : featureCard("tutorialFeatureDrag", "Drop a project folder",
        "tutorialFeatureDragDesc", "Drop a folder on Clawd to open a terminal in that directory.",
        i18n("tutorialFeatureDragPlatform", "Windows / Linux"));
    const grid = el("div", { class: "features" },
      platformStarter,
      featureCard("tutorialFeatureThemes", "Themes and mini mode",
        "tutorialFeatureThemesDesc", "Switch character themes, or tuck Clawd against a screen edge."),
      featureCard("tutorialFeatureMobile", "Phone / Telegram approval",
        "tutorialFeatureMobileDesc", "Handle permission requests from your phone when you are away."),
      featureCard("tutorialFeatureAuto", "Auto-approve requests",
        "tutorialFeatureAutoDesc", "Enable only when you fully trust the agent; every request is allowed automatically.", null, "advanced"),
    );
    wrap.appendChild(grid);
    return wrap;
  }

  function renderDone() {
    const wrap = el("div", { class: "done" });
    wrap.appendChild(heroNode("hero-art hero-sm hero-svg", "done"));
    wrap.appendChild(stepHeadingNode(i18n("tutorialDoneTitle", "You're all set")));
    wrap.appendChild(el("p", { class: "step-sub" }, i18n("tutorialDoneBody",
      "Start a connected AI tool and Clawd will react on your desktop. You can reopen this guide from Settings → General.")));
    wrap.appendChild(el("div", { style: "margin-top:14px" },
      inlineLink(i18n("tutorialDoneOpenSettings", "Open Settings"),
        () => api.openSettingsTab && api.openSettingsTab("general"),
        "done-open-settings")));
    return wrap;
  }

  function renderStartupError() {
    const wrap = el("div", { class: "startup-error-wrap" });
    wrap.appendChild(stepHeadingNode(i18n("tutorialLoadErrorTitle", "Couldn't load setup")));
    wrap.appendChild(el("div", {
      class: "startup-error",
      role: "alert",
      "aria-live": "assertive",
      "aria-atomic": "true",
    }, i18n("tutorialLoadErrorBody", "Could not load the setup wizard. Please try again.")));
    const retrying = !!(startupError && startupError.retrying);
    wrap.appendChild(el("div", { class: "startup-error-actions" },
      el("button", {
        type: "button",
        class: "btn btn-primary startup-error-retry",
        "data-focus-key": "startup-retry",
        disabled: retrying ? "" : null,
        onclick: () => loadInitialState({ isRetry: true }),
      }, retrying ? i18n("tutorialRetrying", "Retrying…") : i18n("tutorialRetry", "Retry"))));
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
    host.appendChild(el("span", { class: "step-count", "aria-hidden": "true" }, (step + 1) + " / " + STEPS.length));
    const progressLabel = i18n("tutorialProgressLabel", "Setup progress");
    const progressValueText = formatTemplate(
      i18n("tutorialProgressValueText", "Step {current} of {total}"),
      { current: step + 1, total: STEPS.length },
    );
    const track = el("div", {
      class: "step-track",
      role: "progressbar",
      "aria-label": progressLabel,
      "aria-valuemin": "1",
      "aria-valuemax": String(STEPS.length),
      "aria-valuenow": String(step + 1),
      "aria-valuetext": progressValueText,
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
    return i18n("tutorialContinue", "Continue");
  }

  function onPrimary() {
    if (STEPS[step] === "done") { finish(); return; }
    setStep(step + 1);
  }

  function renderFooter() {
    const host = document.getElementById("footer");
    host.textContent = "";
    if (startupError) {
      host.appendChild(el("span", { class: "spacer" }));
      host.appendChild(el("button", {
        type: "button",
        class: "btn btn-ghost",
        "data-focus-key": "footer-skip",
        onclick: finish,
      }, i18n("tutorialSkip", "Skip tutorial")));
      return;
    }
    if (step > 0) {
      host.appendChild(el("button", {
        type: "button",
        class: "btn",
        "data-focus-key": "footer-back",
        onclick: () => setStep(step - 1),
      }, i18n("tutorialBack", "Back")));
    }
    host.appendChild(el("span", { class: "spacer" }));
    if (STEPS[step] !== "done") {
      host.appendChild(el("button", {
        type: "button",
        class: "btn btn-ghost",
        "data-focus-key": "footer-skip",
        onclick: finish,
      }, i18n("tutorialSkip", "Skip tutorial")));
    }
    host.appendChild(el("button", {
      type: "button",
      class: "btn btn-primary",
      "data-focus-key": "footer-primary",
      onclick: onPrimary,
    }, primaryLabel()));
  }

  function render(options) {
    const opts = options || {};
    const savedFocusKey = opts.focusStepHeading
      ? null
      : (opts.restoreFocusKey !== undefined ? opts.restoreFocusKey : captureActiveFocusKey());
    if (languagePickerControl && typeof languagePickerControl.dispose === "function") {
      languagePickerControl.dispose();
      languagePickerControl = null;
    }
    focusRegistry = new Map();
    activeStepHeading = null;
    agentsView = null;
    shortcutsView = null;

    document.title = i18n("tutorialWindowTitle", "Welcome to Clawd on Desk");
    renderSteps();
    const body = document.getElementById("body");
    if (startupError) {
      renderedStepKey = "error";
      renderedLang = STATE.lang;
      body.className = "body step-error";
      body.textContent = "";
      body.appendChild(renderStartupError());
    } else {
      renderedStepKey = STEPS[step];
      renderedLang = STATE.lang;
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
    }
    renderFooter();

    if (opts.focusStepHeading) {
      focusNode(activeStepHeading);
    } else if (savedFocusKey) {
      restoreFocusByKey(savedFocusKey, opts.focusFallbacks);
    }
  }

  function adopt(s) {
    const normalized = normalizeState(s);
    startupError = null;
    if (agentBatchDepth > 0) {
      pendingAgentBatchState = normalized;
      return;
    }
    const prevLang = renderedLang;
    STATE = normalized;
    reconcileSelection("install", STATE.agents.install);
    reconcileSelection("cleanup", STATE.agents.cleanup);
    if (renderedStepKey === "shortcuts" && prevLang === STATE.lang && patchShortcutsView()) {
      return;
    }
    render();
  }

  function loadInitialState(options) {
    const isRetry = !!(options && options.isRetry);
    if (!api.getState) {
      startupError = null;
      render();
      return Promise.resolve();
    }
    if (isRetry && startupError) {
      startupError = { retrying: true };
      render({ restoreFocusKey: "startup-retry" });
    }
    return Promise.resolve()
      .then(() => api.getState())
      .then((s) => {
        if (!s || typeof s !== "object") {
          throw new Error("empty tutorial state");
        }
        adopt(s);
        if (isRetry) focusNode(activeStepHeading);
      })
      .catch((err) => {
        console.warn("tutorial: getState failed:", err && err.message);
        startupError = { retrying: false };
        render(isRetry ? { restoreFocusKey: "startup-retry" } : { focusStepHeading: true });
      });
  }

  document.addEventListener("keydown", handleShortcutRecordKey, true);
  window.addEventListener("blur", () => {
    if (shortcutRecordingActionId) finishShortcutRecording();
  });
  document.addEventListener("mousedown", (event) => {
    if (!shortcutRecordingActionId) return;
    const target = event.target;
    const row = target && typeof target.closest === "function"
      ? target.closest("[data-shortcut-action-id]")
      : null;
    if (row && row.getAttribute("data-shortcut-action-id") === shortcutRecordingActionId) return;
    finishShortcutRecording();
  });

  if (api.onState) api.onState((s) => adopt(s));
  loadInitialState();
})();
